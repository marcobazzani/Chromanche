import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ChatForm,
  ChatFormField,
  ChatMessage,
  ChatModel,
  ChatPart,
  ChatPermission,
  ChatPermissionDecision,
  ChatProvider,
  ChatToolStatus,
} from "@chromanche/shared";

/**
 * Client for OpenCode's local background service — the one the TUI itself
 * talks to. It advertises its loopback URL and password in
 * $XDG_STATE_HOME/opencode/service.json (default ~/.local/state). Used by the
 * side panel to chat with OpenCode sessions: list them, read their
 * transcript, send a prompt, follow the live event stream.
 *
 * Only ever talks to 127.0.0.1 / localhost: a service file pointing anywhere
 * else is refused, so the MCP server makes no outbound network calls.
 */

export type OpenCodeErrorKind = "unavailable" | "error";

export class OpenCodeError extends Error {
  constructor(public readonly kind: OpenCodeErrorKind, message: string, public readonly status?: number) {
    super(message);
  }
}

export interface OpenCodeService {
  url: string;
  authorization?: string;
}

/** Where OpenCode's background service advertises itself (OpenCode follows XDG). */
export function openCodeServiceFile(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const state = env.XDG_STATE_HOME?.trim() ? env.XDG_STATE_HOME : join(home, ".local", "state");
  return join(state, "opencode", "service.json");
}

export function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

export function readOpenCodeService(file: string): OpenCodeService {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new OpenCodeError("unavailable", "OpenCode's background service isn't running (start OpenCode).");
  }
  let parsed: { url?: unknown; password?: unknown; username?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    throw new OpenCodeError("error", `couldn't read OpenCode's service file ${file}`);
  }
  if (typeof parsed.url !== "string" || !isLoopbackHttpUrl(parsed.url)) {
    throw new OpenCodeError("error", "OpenCode's service isn't on 127.0.0.1 — Chromanche only talks to local services.");
  }
  const service: OpenCodeService = { url: parsed.url.replace(/\/+$/, "") };
  if (typeof parsed.password === "string" && parsed.password) {
    const user = typeof parsed.username === "string" && parsed.username ? parsed.username : "opencode";
    service.authorization = `Basic ${Buffer.from(`${user}:${parsed.password}`).toString("base64")}`;
  }
  return service;
}

/* ---------------- OpenCode API shapes (the parts we use) ---------------- */

export interface OcModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface OcSession {
  id: string;
  title?: string;
  parentID?: string;
  agent?: string;
  model?: OcModelRef;
  location: { directory: string };
  time: { created: number; updated: number; archived?: number };
}

export interface OcStructuredError {
  type?: string;
  message?: string;
}

export interface OcToolContent {
  type: string;
  text?: string;
  uri?: string;
  name?: string | null;
}

export interface OcToolState {
  status: "streaming" | "running" | "completed" | "error";
  /** A string while the model is still writing it. */
  input?: unknown;
  content?: OcToolContent[];
  error?: OcStructuredError;
}

export type OcContentPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text?: string; time?: { created: number; completed?: number } }
  | { type: "tool"; id?: string; name?: string; state?: OcToolState };

export interface OcUserMessage {
  type: "user";
  id: string;
  time: { created: number };
  text: string;
}

export interface OcAssistantMessage {
  type: "assistant";
  id: string;
  time: { created: number; completed?: number };
  content?: OcContentPart[];
  error?: OcStructuredError;
}

export type OcMessage =
  | OcUserMessage
  | OcAssistantMessage
  | { type: "model-switched"; id: string; time: { created: number }; model?: OcModelRef }
  | { type: "agent-switched"; id: string; time: { created: number }; agent?: string }
  | { type: "idle"; id: string; time: { created: number }; outcome?: string; error?: OcStructuredError }
  | { type: string; id: string; time?: { created: number } };

export interface OcFormOption {
  value: string;
  label: string;
  description?: string;
}

export interface OcFormField {
  key: string;
  type: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  options?: OcFormOption[];
  custom?: boolean;
  placeholder?: string;
  default?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  minItems?: number;
  maxItems?: number;
  url?: string;
  when?: Array<{ key: string; op: string; value: unknown }>;
}

export interface OcForm {
  id: string;
  sessionID: string;
  title: string;
  fields: OcFormField[];
}

export interface OcPermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources?: string[];
  message?: string;
}

export interface OcModel {
  id: string;
  providerID: string;
  name: string;
  type?: string;
  status?: string;
  enabled?: boolean;
  variants?: Array<{ id: string }>;
}

export interface OcProvider {
  id: string;
  name: string;
}

export interface OcEvent {
  type: string;
  location?: { directory?: string };
  data?: Record<string, unknown>;
}

/* ---------------- pure mapping ---------------- */

/** Caps on what one transcript part carries to the panel (the rest stays in OpenCode). */
export const PART_LIMITS = { reasoning: 4_000, input: 1_500, output: 2_000, title: 120 } as const;

function capped(text: string, max: number): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: `${text.slice(0, max)}…`, truncated: true };
}

function oneLine(text: string, max: number = PART_LIMITS.title): string {
  return capped(text.replace(/\s+/g, " ").trim(), max).text;
}

const TITLE_KEYS = ["description", "command", "filePath", "path", "url", "pattern", "query", "prompt", "name"];

/** One line saying what a tool call does: its command, file, URL… */
export function toolTitle(name: string, input: unknown): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const o = input as Record<string, unknown>;
  if (name === "question" && Array.isArray(o.questions)) {
    const q = o.questions.find((x): x is { question: string } => typeof (x as { question?: unknown })?.question === "string");
    if (q) return oneLine(q.question);
  }
  for (const key of TITLE_KEYS) {
    const v = o[key];
    if (typeof v === "string" && v.trim()) return oneLine(v);
  }
  if (typeof o.code === "string" && o.code.trim()) return oneLine(o.code.trim().split("\n")[0]!);
  const first = Object.values(o).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return first ? oneLine(first) : undefined;
}

const TOOL_STATUS: Record<OcToolState["status"], ChatToolStatus> = {
  streaming: "pending",
  running: "running",
  completed: "completed",
  error: "error",
};

function toolPart(p: Extract<OcContentPart, { type: "tool" }>, index: number): ChatPart {
  const state = p.state;
  const name = p.name || "tool";
  const part: Extract<ChatPart, { type: "tool" }> = {
    type: "tool",
    callId: p.id || `tool-${index}`,
    name,
    status: state ? TOOL_STATUS[state.status] ?? "running" : "running",
  };
  let truncated = false;
  const title = toolTitle(name, state?.input);
  if (title) part.title = title;
  if (state?.input !== undefined) {
    const raw = typeof state.input === "string" ? state.input : JSON.stringify(state.input, null, 2);
    if (raw && raw !== "{}") {
      const c = capped(raw, PART_LIMITS.input);
      part.input = c.text;
      truncated ||= c.truncated;
    }
  }
  const output = (state?.content ?? [])
    .map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}: ${c.name || c.uri || ""}]`))
    .filter(Boolean)
    .join("\n");
  if (output) {
    const c = capped(output, PART_LIMITS.output);
    part.output = c.text;
    truncated ||= c.truncated;
  }
  if (state?.status === "error") part.error = state.error?.message || "failed";
  if (truncated) part.truncated = true;
  return part;
}

/** An assistant step's content, in order: one part per content part (so OpenCode's ordinals line up). */
export function toChatParts(a: OcAssistantMessage): ChatPart[] {
  const parts: ChatPart[] = (a.content ?? []).map((p, i): ChatPart => {
    if (p.type === "text") return { type: "text", text: (p as { text?: string }).text ?? "" };
    if (p.type === "reasoning") {
      const c = capped(p.text ?? "", PART_LIMITS.reasoning);
      const part: Extract<ChatPart, { type: "reasoning" }> = { type: "reasoning", text: c.text };
      if (p.time && p.time.completed === undefined && a.time.completed === undefined) part.streaming = true;
      if (c.truncated) part.truncated = true;
      return part;
    }
    return toolPart(p as Extract<OcContentPart, { type: "tool" }>, i);
  });
  if (a.error?.message) parts.push({ type: "error", message: a.error.message });
  return parts;
}

function modelLabel(m: OcModelRef | undefined): string {
  if (!m?.id) return "another model";
  return m.variant ? `${m.id} · ${m.variant}` : m.id;
}

/** model-switched, agent-switched, and runs that failed or were stopped, as notice lines. */
function toNotice(sessionId: string, m: OcMessage): ChatMessage | undefined {
  const base = { messageId: m.id, sessionId, role: "notice" as const, createdAt: m.time?.created ?? 0 };
  switch (m.type) {
    case "model-switched":
      return { ...base, text: `Model: ${modelLabel((m as { model?: OcModelRef }).model)}`, tone: "info" };
    case "agent-switched": {
      const agent = (m as { agent?: string }).agent;
      return agent ? { ...base, text: `Agent: ${agent}`, tone: "info" } : undefined;
    }
    case "idle": {
      const { outcome, error } = m as { outcome?: string; error?: OcStructuredError };
      if (outcome === "failed") return { ...base, text: `The run failed${error?.message ? `: ${error.message}` : "."}`, tone: "error" };
      if (outcome === "interrupted") return { ...base, text: "Stopped.", tone: "info" };
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * OpenCode messages → side-panel messages. Assistant text parts become the
 * reply; a step that only ran tools becomes an `activity` line naming them;
 * reasoning, shell, compaction and other bookkeeping messages are left out.
 *
 * With `detail`, assistant steps also carry their parts (reasoning, tool calls
 * with input and output, errors), reasoning-only steps are kept, and model or
 * agent switches and failed or stopped runs come as notices.
 */
export function toChatMessages(sessionId: string, messages: OcMessage[], opts: { detail?: boolean } = {}): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const createdAt = m.time?.created ?? 0;
    if (m.type === "user") {
      const text = (m as OcUserMessage).text ?? "";
      if (text.trim()) out.push({ messageId: m.id, sessionId, role: "user", text, createdAt });
      continue;
    }
    if (m.type !== "assistant") {
      const notice = opts.detail ? toNotice(sessionId, m) : undefined;
      if (notice) out.push(notice);
      continue;
    }
    const a = m as OcAssistantMessage;
    const content = a.content ?? [];
    const streaming = a.time.completed === undefined;
    const text = content
      .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof (p as { text?: unknown }).text === "string")
      .map((p) => p.text)
      .join("\n\n")
      .trim();
    const msg: ChatMessage = { messageId: a.id, sessionId, role: "assistant", text, createdAt };
    const parts = opts.detail ? toChatParts(a) : [];
    const hasParts = parts.some((p) => p.type !== "text" || p.text.trim() !== "");
    if (!text) {
      const tools = [...new Set(content.filter((p) => p.type === "tool").map((p) => (p as { name?: string }).name || "tool"))];
      if (tools.length) {
        msg.text = tools.join(" · ");
        msg.activity = true;
      } else if (!streaming && !hasParts) {
        continue; // reasoning-only or empty step (kept with detail: its reasoning shows)
      }
    }
    if (streaming) msg.streaming = true;
    if (opts.detail) msg.parts = parts;
    out.push(msg);
  }
  return out;
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

const FIELD_TYPES = new Set(["string", "number", "integer", "boolean", "multiselect", "external"]);

export function toChatForm(f: OcForm): ChatForm {
  const fields: ChatFormField[] = [];
  for (const x of f.fields ?? []) {
    if (!FIELD_TYPES.has(x.type)) continue;
    const field: ChatFormField = { key: x.key, type: x.type as ChatFormField["type"] };
    if (x.title) field.title = x.title;
    if (x.description) field.description = x.description;
    if (x.required) field.required = true;
    if (x.hidden) field.hidden = true;
    if (x.options?.length) {
      field.options = x.options.map((o) => (o.description ? { value: o.value, label: o.label, description: o.description } : { value: o.value, label: o.label }));
    }
    if (x.custom) field.custom = true;
    if (x.placeholder) field.placeholder = x.placeholder;
    const d = x.default;
    if (field.type === "number" || field.type === "integer") {
      if (finiteNumber(d) !== undefined) field.default = d as number;
    } else if (field.type === "boolean") {
      if (typeof d === "boolean") field.default = d;
    } else if (field.type === "multiselect") {
      if (Array.isArray(d) && d.every((v) => typeof v === "string")) field.default = d as string[];
    } else if (typeof d === "string") {
      field.default = d;
    }
    const min = finiteNumber(x.minimum);
    const max = finiteNumber(x.maximum);
    if (min !== undefined) field.minimum = min;
    if (max !== undefined) field.maximum = max;
    if (typeof x.minItems === "number") field.minItems = x.minItems;
    if (typeof x.maxItems === "number") field.maxItems = x.maxItems;
    if (x.url) field.url = x.url;
    const when = (x.when ?? []).filter(
      (w) => (w.op === "eq" || w.op === "neq") && (typeof w.value === "string" || typeof w.value === "boolean" || finiteNumber(w.value) !== undefined),
    );
    if (when.length) field.when = when.map((w) => ({ key: w.key, op: w.op as "eq" | "neq", value: w.value as string | number | boolean }));
    fields.push(field);
  }
  return { formId: f.id, title: f.title ?? "", fields };
}

export function toChatPermission(p: OcPermissionRequest): ChatPermission {
  const out: ChatPermission = { requestId: p.id, action: p.action, resources: p.resources ?? [] };
  if (p.message) out.message = p.message;
  return out;
}

/** Chat models the panel can switch to, by provider then name. */
export function toChatModels(models: OcModel[], providers: OcProvider[]): { models: ChatModel[]; providers: ChatProvider[] } {
  const usable = models.filter((m) => m.enabled !== false && m.status !== "deprecated" && (m.type === undefined || m.type === "chat"));
  const used = new Set(usable.map((m) => m.providerID));
  const providerName = new Map(providers.map((p) => [p.id, p.name] as const));
  return {
    models: usable
      .map((m) => ({ providerId: m.providerID, modelId: m.id, name: m.name || m.id, variants: (m.variants ?? []).map((v) => v.id) }))
      .sort((a, b) => a.providerId.localeCompare(b.providerId) || a.name.localeCompare(b.name)),
    providers: [...used].sort().map((id) => ({ providerId: id, name: providerName.get(id) ?? id })),
  };
}

/** Parse a chunk stream of Server-Sent Events into `data:` payloads. Returns the unconsumed remainder. */
export function parseSseFrames(buffer: string): { frames: string[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n\n");
  const rest = parts.pop() ?? "";
  const frames: string[] = [];
  for (const part of parts) {
    const data = part
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data) frames.push(data);
  }
  return { frames, rest };
}

/* ---------------- HTTP client ---------------- */

/** OpenCode's `location[directory]` query parameter. */
function locationQuery(directory: string): string {
  return new URLSearchParams({ "location[directory]": directory }).toString();
}

export interface OpenCodeClientOptions {
  serviceFile?: string;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}

export interface EventSubscription {
  close(): void;
}

export class OpenCodeClient {
  private service?: OpenCodeService;
  private readonly file: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: OpenCodeClientOptions = {}) {
    this.file = opts.serviceFile ?? openCodeServiceFile();
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.requestTimeoutMs ?? 10_000;
  }

  /** The service from OpenCode's service file, re-read when `fresh` (OpenCode restarted: new port/password). */
  private resolve(fresh: boolean): OpenCodeService {
    if (!this.service || fresh) this.service = readOpenCodeService(this.file);
    return this.service;
  }

  private headers(service: OpenCodeService, json: boolean): Record<string, string> {
    const h: Record<string, string> = { accept: json ? "application/json" : "text/event-stream" };
    if (service.authorization) h.authorization = service.authorization;
    return h;
  }

  async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const service = this.resolve(attempt > 0);
      let res: Response;
      try {
        res = await this.fetchImpl(`${service.url}${path}`, {
          method,
          headers: { ...this.headers(service, true), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt === 0) continue; // the service may have restarted on another port
        const timedOut = (err as { name?: string } | undefined)?.name === "TimeoutError";
        throw new OpenCodeError(
          timedOut ? "error" : "unavailable",
          timedOut ? `OpenCode didn't answer ${method} ${path} in time.` : "OpenCode's background service isn't reachable (is OpenCode running?).",
        );
      }
      if (res.status === 401 && attempt === 0) continue; // password rotated with a restart
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        let message = `OpenCode answered ${res.status} to ${method} ${path}`;
        try {
          const j = JSON.parse(detail) as { message?: string; error?: { message?: string } };
          const m = j.message ?? j.error?.message;
          if (m) message += `: ${m}`;
        } catch {
          if (detail) message += `: ${detail.slice(0, 200)}`;
        }
        if (res.status === 404 && path.startsWith("/api/")) message += " (Chromanche needs OpenCode 2.x)";
        throw new OpenCodeError("error", message, res.status);
      }
      if (res.status === 204) return undefined as T;
      const raw = await res.text();
      return (raw ? JSON.parse(raw) : undefined) as T;
    }
  }

  async info(): Promise<{ version?: string }> {
    return this.request("GET", "/api/info");
  }

  async listSessions(directory: string, limit: number): Promise<OcSession[]> {
    const q = new URLSearchParams({ directory, parentID: "null", archived: "false", order: "desc", limit: String(limit) });
    const r = await this.request<{ data: OcSession[] }>("GET", `/api/session?${q}`);
    return r.data ?? [];
  }

  async getSession(sessionId: string): Promise<OcSession> {
    const r = await this.request<{ data: OcSession }>("GET", `/api/session/${encodeURIComponent(sessionId)}`);
    return r.data;
  }

  async activeSessionIds(): Promise<Set<string>> {
    const r = await this.request<{ data: Record<string, unknown> }>("GET", "/api/session/active");
    return new Set(Object.keys(r.data ?? {}));
  }

  async permissions(sessionId: string): Promise<OcPermissionRequest[]> {
    const r = await this.request<{ data: OcPermissionRequest[] }>("GET", `/api/session/${encodeURIComponent(sessionId)}/permission`);
    return r.data ?? [];
  }

  async pendingPermissionIds(sessionId: string): Promise<string[]> {
    return (await this.permissions(sessionId)).map((p) => p.id);
  }

  async replyPermission(sessionId: string, requestId: string, decision: ChatPermissionDecision, message?: string): Promise<void> {
    await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      message ? { decision, message } : { decision },
    );
  }

  /** Questions (forms) the session is waiting on. */
  async forms(sessionId: string): Promise<OcForm[]> {
    const r = await this.request<{ data: OcForm[] }>("GET", `/api/session/${encodeURIComponent(sessionId)}/form`);
    return r.data ?? [];
  }

  async replyForm(sessionId: string, formId: string, answer: Record<string, unknown>): Promise<void> {
    await this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`, { answer });
  }

  async cancelForm(sessionId: string, formId: string): Promise<void> {
    await this.request("DELETE", `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}`);
  }

  /** Models available in a folder (its config can add providers). */
  async models(directory: string): Promise<OcModel[]> {
    const r = await this.request<{ data: OcModel[] }>("GET", `/api/model?${locationQuery(directory)}`);
    return r.data ?? [];
  }

  async providers(directory: string): Promise<OcProvider[]> {
    const r = await this.request<{ data: OcProvider[] }>("GET", `/api/provider?${locationQuery(directory)}`);
    return r.data ?? [];
  }

  /** Switch the session's model; its next step uses it. */
  async setModel(sessionId: string, model: OcModelRef): Promise<void> {
    await this.request("POST", `/api/session/${encodeURIComponent(sessionId)}/model`, { model });
  }

  /** The most recent `limit` messages, oldest first. */
  async messages(sessionId: string, limit: number): Promise<OcMessage[]> {
    const q = new URLSearchParams({ limit: String(limit), order: "desc" });
    const r = await this.request<{ data: OcMessage[] }>("GET", `/api/session/${encodeURIComponent(sessionId)}/message?${q}`);
    return [...(r.data ?? [])].reverse();
  }

  /** Send a user message; the agent starts (or picks it up before its next model call). Returns the message id. */
  async prompt(sessionId: string, text: string): Promise<string> {
    const r = await this.request<{ data: { id: string } }>("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text });
    return r.data.id;
  }

  async createSession(directory: string): Promise<OcSession> {
    const r = await this.request<{ data: OcSession }>("POST", "/api/session", { location: { directory } });
    return r.data;
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const r = await this.request<{ interrupted?: boolean }>("POST", `/api/session/${encodeURIComponent(sessionId)}/interrupt`);
    return !!r?.interrupted;
  }

  /**
   * Follow OpenCode's event stream, reconnecting with backoff (and re-reading
   * the service file, in case OpenCode restarted) until closed.
   */
  subscribe(
    types: string[],
    handlers: { onEvent: (ev: OcEvent) => void; onConnected?: () => void; onDisconnected?: (err: OpenCodeError) => void },
  ): EventSubscription {
    let closed = false;
    let attempt = 0;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async () => {
      if (closed) return;
      controller = new AbortController();
      try {
        const service = this.resolve(true);
        const q = new URLSearchParams();
        for (const t of types) q.append("types", t);
        const res = await this.fetchImpl(`${service.url}/api/event?${q}`, {
          headers: this.headers(service, false),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new OpenCodeError("error", `OpenCode's event stream answered ${res.status}`, res.status);
        attempt = 0;
        handlers.onConnected?.();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { frames, rest } = parseSseFrames(buffer);
          buffer = rest;
          for (const frame of frames) {
            let ev: OcEvent;
            try {
              ev = JSON.parse(frame) as OcEvent;
            } catch {
              continue;
            }
            try {
              handlers.onEvent(ev);
            } catch (err) {
              console.error("[chromanche] OpenCode event handler failed:", err);
            }
          }
        }
        throw new OpenCodeError("unavailable", "OpenCode closed its event stream.");
      } catch (err) {
        if (closed) return;
        handlers.onDisconnected?.(
          err instanceof OpenCodeError ? err : new OpenCodeError("unavailable", "OpenCode's background service isn't reachable (is OpenCode running?)."),
        );
        const delay = Math.min(1_000 * 2 ** attempt++, 30_000);
        timer = setTimeout(() => void run(), delay);
      }
    };
    void run();

    return {
      close: () => {
        closed = true;
        if (timer) clearTimeout(timer);
        controller?.abort();
      },
    };
  }
}
