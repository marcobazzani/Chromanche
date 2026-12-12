import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for OpenCode's local background service, speaking the parts of
 * its HTTP API Chromanche uses (sessions, messages, prompt, interrupt,
 * questions (forms), permission requests, models, the SSE event stream) with
 * the same shapes and basic auth. It writes its own service.json under a temp
 * XDG_STATE_HOME, so nothing touches a real OpenCode install.
 */

export interface FakeModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface FakeSession {
  id: string;
  title?: string;
  parentID?: string;
  directory: string;
  created: number;
  updated: number;
  archived?: number;
  agent?: string;
  model?: FakeModelRef;
}

export type FakeToolState =
  | { status: "streaming"; input: string }
  | { status: "running"; input: Record<string, unknown>; metadata: Record<string, unknown> }
  | { status: "completed"; input: Record<string, unknown>; content: Array<{ type: "text"; text: string }>; metadata: Record<string, unknown> }
  | { status: "error"; input: Record<string, unknown>; error: { type: string; message: string } };

type Part =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string; time?: { created: number; completed?: number } }
  | { type: "tool"; id: string; name: string; state?: FakeToolState; time?: { created: number } };

export type FakeMessage =
  | { type: "user"; id: string; time: { created: number }; text: string }
  | { type: "assistant"; id: string; time: { created: number; completed?: number }; content: Part[]; error?: { type: string; message: string } }
  | { type: "model-switched"; id: string; time: { created: number }; model: FakeModelRef }
  | { type: "idle"; id: string; time: { created: number }; outcome: "succeeded" | "failed" | "interrupted"; error?: { type: string; message: string } };

export interface FakeFormField {
  key: string;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external";
  title?: string;
  description?: string;
  required?: boolean;
  options?: Array<{ value: string; label: string; description?: string }>;
  custom?: boolean;
  default?: unknown;
}

export interface FakeForm {
  id: string;
  sessionID: string;
  title: string;
  fields: FakeFormField[];
}

export interface FakePermission {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
}

export interface FakeToolCall {
  name: string;
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
}

export const FAKE_MODELS = [
  { id: "claude-opus", providerID: "amazon-bedrock", name: "Claude Opus (EU)", type: "chat", status: "active", enabled: true, variants: [{ id: "high" }, { id: "max" }] },
  { id: "claude-sonnet", providerID: "amazon-bedrock", name: "Claude Sonnet (EU)", type: "chat", status: "active", enabled: true, variants: [] },
  { id: "gpt-astra", providerID: "openai", name: "GPT Astra", type: "chat", status: "active", enabled: true, variants: [{ id: "low" }, { id: "high" }] },
  { id: "gpt-old", providerID: "openai", name: "GPT Old", type: "chat", status: "deprecated", enabled: true, variants: [] },
];
export const FAKE_PROVIDERS = [
  { id: "amazon-bedrock", name: "Generali LLM Gateway (Bedrock)" },
  { id: "openai", name: "OpenAI" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FakeOpenCode {
  readonly password = "fake-opencode-password";
  readonly stateDir: string;
  readonly serviceFile: string;
  url = "";
  sessions = new Map<string, FakeSession>();
  messages = new Map<string, FakeMessage[]>();
  active = new Set<string>();
  /** Pending permission requests, by session. */
  permissions = new Map<string, FakePermission[]>();
  /** Pending questions, by session. */
  forms = new Map<string, FakeForm[]>();
  prompts: Array<{ sessionId: string; text: string }> = [];
  createdIn: string[] = [];
  interrupts: string[] = [];
  requests: string[] = [];
  /** Every transcript read, with the `limit` asked for. */
  messageFetches: Array<{ sessionId: string; limit: number }> = [];
  formReplies: Array<{ sessionId: string; formId: string; answer: unknown }> = [];
  formCancels: Array<{ sessionId: string; formId: string }> = [];
  permissionReplies: Array<{ sessionId: string; requestId: string; decision: string; message?: string }> = [];
  modelSwitches: Array<{ sessionId: string; model: FakeModelRef }> = [];
  /** `location[directory]` of each model / provider listing. */
  modelListings: string[] = [];
  /** Test hook: what the "agent" does when a prompt arrives. */
  onPrompt?: (sessionId: string, text: string) => void;
  private server: Server;
  private streams = new Set<{ res: ServerResponse; types: Set<string> }>();
  private seq = 0;

  private constructor() {
    this.stateDir = mkdtempSync(join(tmpdir(), "chromanche-fake-opencode-"));
    mkdirSync(join(this.stateDir, "opencode"), { recursive: true });
    this.serviceFile = join(this.stateDir, "opencode", "service.json");
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  static async start(): Promise<FakeOpenCode> {
    const f = new FakeOpenCode();
    await new Promise<void>((r) => f.server.listen(0, "127.0.0.1", r));
    f.url = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
    f.writeServiceFile();
    return f;
  }

  writeServiceFile(extra: Record<string, unknown> = {}): void {
    writeFileSync(this.serviceFile, JSON.stringify({ id: "fake", version: "2.4.4", url: this.url, pid: process.pid, password: this.password, ...extra }));
  }

  async stop(): Promise<void> {
    for (const s of this.streams) s.res.destroy();
    this.streams.clear();
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server.close(() => r()));
    rmSync(this.stateDir, { recursive: true, force: true });
  }

  /** Drop every open event stream (as if OpenCode restarted). */
  dropStreams(): void {
    for (const s of this.streams) s.res.destroy();
    this.streams.clear();
  }

  get streamCount(): number {
    return this.streams.size;
  }

  nextId(prefix: string): string {
    return `${prefix}_fake${String(++this.seq).padStart(6, "0")}`;
  }

  addSession(s: Partial<FakeSession> & { directory: string }): FakeSession {
    const now = Date.now();
    const session: FakeSession = { id: s.id ?? this.nextId("ses"), created: now, updated: now, ...s };
    this.sessions.set(session.id, session);
    this.messages.set(session.id, this.messages.get(session.id) ?? []);
    return session;
  }

  addMessage(sessionId: string, m: FakeMessage): void {
    const list = this.messages.get(sessionId) ?? [];
    list.push(m);
    this.messages.set(sessionId, list);
    const s = this.sessions.get(sessionId);
    if (s) s.updated = Date.now();
  }

  emit(type: string, data: Record<string, unknown>, directory?: string): void {
    const ev: Record<string, unknown> = { id: this.nextId("evt"), created: Date.now(), type, data };
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : (data.form as { sessionID?: string } | undefined)?.sessionID;
    const dir = directory ?? (sessionID ? this.sessions.get(sessionID)?.directory : undefined);
    if (dir) ev.location = { directory: dir };
    const frame = `data: ${JSON.stringify(ev)}\n\n`;
    for (const s of this.streams) {
      if (s.types.size === 0 || s.types.has(type)) s.res.write(frame);
    }
  }

  /** The agent stops to ask (OpenCode's question tool): a pending form, announced like OpenCode does. */
  ask(sessionId: string, form: Omit<FakeForm, "id" | "sessionID"> & { id?: string }): FakeForm {
    const f: FakeForm = { id: form.id ?? this.nextId("frm"), sessionID: sessionId, title: form.title, fields: form.fields };
    this.forms.set(sessionId, [...(this.forms.get(sessionId) ?? []), f]);
    this.active.add(sessionId);
    this.emit("form.created", { form: f });
    return f;
  }

  /** The agent needs permission for something. */
  askPermission(sessionId: string, p: Omit<FakePermission, "id" | "sessionID"> & { id?: string }): FakePermission {
    const req: FakePermission = { id: p.id ?? this.nextId("per"), sessionID: sessionId, action: p.action, resources: p.resources, ...(p.message ? { message: p.message } : {}) };
    this.permissions.set(sessionId, [...(this.permissions.get(sessionId) ?? []), req]);
    this.active.add(sessionId);
    this.emit("permission.asked", { ...req });
    return req;
  }

  /**
   * The agent answers: optional reasoning (streamed), optional tool calls
   * (with inputs and outputs), then streamed text, then the turn ends.
   */
  async reply(
    sessionId: string,
    text: string,
    opts: { chunks?: number; tools?: Array<string | FakeToolCall>; reasoning?: string; delayMs?: number } = {},
  ): Promise<string> {
    const delay = opts.delayMs ?? 15;
    this.active.add(sessionId);
    this.emit("session.execution.started", { sessionID: sessionId });
    this.emit("session.status", { sessionID: sessionId, status: { type: "busy" } });
    if (opts.tools?.length) {
      const toolMsg = this.nextId("msg");
      const now = Date.now();
      const content: Part[] = [];
      if (opts.reasoning) content.push({ type: "reasoning", text: opts.reasoning, time: { created: now, completed: now } });
      for (const t of opts.tools) {
        const call = typeof t === "string" ? { name: t } : t;
        const input = call.input ?? {};
        const state: FakeToolState = call.error
          ? { status: "error", input, error: { type: "tool", message: call.error } }
          : { status: "completed", input, content: [{ type: "text", text: call.output ?? "ok" }], metadata: {} };
        content.push({ type: "tool", id: this.nextId("call"), name: call.name, state, time: { created: now } });
      }
      this.addMessage(sessionId, { type: "assistant", id: toolMsg, time: { created: now, completed: now }, content });
      if (opts.reasoning) {
        this.emit("session.reasoning.delta", { sessionID: sessionId, assistantMessageID: toolMsg, ordinal: 0, delta: opts.reasoning });
        this.emit("session.reasoning.ended", { sessionID: sessionId, assistantMessageID: toolMsg, ordinal: 0, text: opts.reasoning });
      }
      this.emit("session.tool.called", { sessionID: sessionId, assistantMessageID: toolMsg });
      this.emit("session.step.ended", { sessionID: sessionId, assistantMessageID: toolMsg, finish: "tool-calls" });
      await sleep(delay);
    }
    const id = this.nextId("msg");
    const msg: FakeMessage = { type: "assistant", id, time: { created: Date.now() }, content: [{ type: "text", text: "" }] };
    this.addMessage(sessionId, msg);
    const n = Math.max(1, opts.chunks ?? 3);
    const size = Math.ceil(text.length / n);
    for (let i = 0; i < text.length; i += size) {
      const delta = text.slice(i, i + size);
      (msg.content[0] as { text: string }).text += delta;
      this.emit("session.text.delta", { sessionID: sessionId, assistantMessageID: id, ordinal: 0, delta });
      await sleep(delay);
    }
    msg.time.completed = Date.now();
    this.emit("session.text.ended", { sessionID: sessionId, assistantMessageID: id, ordinal: 0, text });
    this.emit("session.step.ended", { sessionID: sessionId, assistantMessageID: id, finish: "stop" });
    this.active.delete(sessionId);
    this.emit("session.execution.succeeded", { sessionID: sessionId });
    this.emit("session.status", { sessionID: sessionId, status: { type: "idle" } });
    return id;
  }

  private sessionJson(s: FakeSession) {
    const out: Record<string, unknown> = {
      id: s.id,
      projectID: "prj_fake",
      cost: 0,
      tokens: { input: 0, output: 0 },
      time: { created: s.created, updated: s.updated, ...(s.archived ? { archived: s.archived } : {}) },
      location: { directory: s.directory },
    };
    if (s.title) out.title = s.title;
    if (s.parentID) out.parentID = s.parentID;
    if (s.agent) out.agent = s.agent;
    if (s.model) out.model = s.model;
    return out;
  }

  private async body(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : {};
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private noContent(res: ServerResponse): void {
    res.writeHead(204);
    res.end();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    this.requests.push(`${req.method} ${url.pathname}`);
    const expected = `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}`;
    if (req.headers.authorization !== expected) return this.send(res, 401, { message: "unauthorized" });

    const p = url.pathname;
    let m: RegExpMatchArray | null;
    if (req.method === "GET" && p === "/api/info") return this.send(res, 200, { version: "2.4.4-fake", urls: [this.url] });

    if (req.method === "GET" && p === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ id: this.nextId("evt"), type: "server.connected", data: { stream: "fake" } })}\n\n`);
      const entry = { res, types: new Set(url.searchParams.getAll("types")) };
      this.streams.add(entry);
      req.on("close", () => this.streams.delete(entry));
      return;
    }

    if (req.method === "GET" && (p === "/api/model" || p === "/api/provider")) {
      const directory = url.searchParams.get("location[directory]") ?? "";
      this.modelListings.push(directory);
      return this.send(res, 200, { location: { directory }, data: p === "/api/model" ? FAKE_MODELS : FAKE_PROVIDERS });
    }

    if (req.method === "GET" && p === "/api/session") {
      const dir = url.searchParams.get("directory");
      const roots = url.searchParams.get("parentID") === "null";
      const notArchived = url.searchParams.get("archived") === "false";
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const list = [...this.sessions.values()]
        .filter((s) => (!dir || s.directory === dir) && (!roots || !s.parentID) && (!notArchived || !s.archived))
        .sort((a, b) => b.updated - a.updated)
        .slice(0, limit)
        .map((s) => this.sessionJson(s));
      return this.send(res, 200, { data: list, cursor: {} });
    }

    if (req.method === "POST" && p === "/api/session") {
      const b = await this.body(req);
      const directory = b?.location?.directory;
      if (typeof directory !== "string") return this.send(res, 400, { message: "location.directory required" });
      this.createdIn.push(directory);
      const s = this.addSession({ directory });
      this.emit("session.created", { sessionID: s.id, projectID: "prj_fake", location: { directory }, slug: "fake", version: "2" });
      return this.send(res, 200, { data: this.sessionJson(s) });
    }

    if (req.method === "GET" && p === "/api/session/active") {
      return this.send(res, 200, { data: Object.fromEntries([...this.active].map((id) => [id, { type: "running" }])) });
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)$/)) && req.method === "GET") {
      const s = this.sessions.get(decodeURIComponent(m[1]!));
      return s ? this.send(res, 200, { data: this.sessionJson(s) }) : this.send(res, 404, { message: "session not found" });
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)\/message$/)) && req.method === "GET") {
      const id = decodeURIComponent(m[1]!);
      if (!this.sessions.has(id)) return this.send(res, 404, { message: "session not found" });
      const limit = Number(url.searchParams.get("limit") ?? 50);
      this.messageFetches.push({ sessionId: id, limit });
      const list = [...(this.messages.get(id) ?? [])].reverse().slice(0, limit);
      return this.send(res, 200, { data: list, cursor: {} });
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)\/permission$/)) && req.method === "GET") {
      return this.send(res, 200, { data: this.permissions.get(decodeURIComponent(m[1]!)) ?? [] });
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/)) && req.method === "POST") {
      const sessionId = decodeURIComponent(m[1]!);
      const requestId = decodeURIComponent(m[2]!);
      const pending = this.permissions.get(sessionId) ?? [];
      if (!pending.some((x) => x.id === requestId)) return this.send(res, 404, { message: "permission request not found" });
      const b = await this.body(req);
      this.permissionReplies.push({ sessionId, requestId, decision: b.decision, ...(b.message ? { message: b.message } : {}) });
      this.permissions.set(sessionId, pending.filter((x) => x.id !== requestId));
      this.emit("permission.replied", { sessionID: sessionId, requestID: requestId, reply: b.decision });
      return this.noContent(res);
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)\/form$/)) && req.method === "GET") {
      return this.send(res, 200, { data: this.forms.get(decodeURIComponent(m[1]!)) ?? [] });
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)\/form\/([^/]+)(\/reply)?$/)) && (req.method === "POST" || req.method === "DELETE")) {
      const sessionId = decodeURIComponent(m[1]!);
      const formId = decodeURIComponent(m[2]!);
      const reply = m[3] === "/reply";
      if ((reply && req.method !== "POST") || (!reply && req.method !== "DELETE")) return this.send(res, 405, { message: "method not allowed" });
      const pending = this.forms.get(sessionId) ?? [];
      if (!pending.some((f) => f.id === formId)) return this.send(res, 404, { message: "form not found" });
      this.forms.set(sessionId, pending.filter((f) => f.id !== formId));
      if (reply) {
        const b = await this.body(req);
        this.formReplies.push({ sessionId, formId, answer: b.answer });
        this.emit("form.replied", { id: formId, sessionID: sessionId, answer: b.answer });
      } else {
        this.formCancels.push({ sessionId, formId });
        this.emit("form.cancelled", { id: formId, sessionID: sessionId });
      }
      return this.noContent(res);
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)\/model$/)) && req.method === "POST") {
      const s = this.sessions.get(decodeURIComponent(m[1]!));
      if (!s) return this.send(res, 404, { message: "session not found" });
      const b = await this.body(req);
      const model = b?.model as FakeModelRef | undefined;
      if (!model || typeof model.id !== "string" || typeof model.providerID !== "string") return this.send(res, 400, { message: "model required" });
      const previous = s.model;
      s.model = model;
      this.modelSwitches.push({ sessionId: s.id, model });
      this.addMessage(s.id, { type: "model-switched", id: this.nextId("msg"), time: { created: Date.now() }, model });
      this.emit("session.model.selected", { sessionID: s.id, model, ...(previous ? { previous } : {}) });
      return this.noContent(res);
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)\/prompt$/)) && req.method === "POST") {
      const id = decodeURIComponent(m[1]!);
      if (!this.sessions.has(id)) return this.send(res, 404, { message: "session not found" });
      const b = await this.body(req);
      const text = String(b?.text ?? "");
      this.prompts.push({ sessionId: id, text });
      const msgId = this.nextId("msg");
      const created = Date.now();
      this.addMessage(id, { type: "user", id: msgId, time: { created }, text });
      this.emit("session.inbox.delivered", { sessionID: id, inboxID: msgId });
      this.send(res, 200, { data: { id: msgId, sessionID: id, time: { created }, type: "user", payload: { text }, delivery: "steer" } });
      queueMicrotask(() => this.onPrompt?.(id, text));
      return;
    }

    if ((m = p.match(/^\/api\/session\/([^/]+)\/interrupt$/)) && req.method === "POST") {
      const id = decodeURIComponent(m[1]!);
      const interrupted = this.active.delete(id);
      this.interrupts.push(id);
      if (interrupted) this.emit("session.execution.interrupted", { sessionID: id, reason: "user" });
      return this.send(res, 200, { interrupted });
    }

    return this.send(res, 404, { message: `no route ${req.method} ${p}` });
  }
}
