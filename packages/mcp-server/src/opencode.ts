import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "@chromanche/shared";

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

export interface OcSession {
  id: string;
  title?: string;
  parentID?: string;
  location: { directory: string };
  time: { created: number; updated: number; archived?: number };
}

export type OcContentPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text?: string }
  | { type: "tool"; id?: string; name?: string };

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
}

export type OcMessage = OcUserMessage | OcAssistantMessage | { type: string; id: string; time?: { created: number } };

export interface OcEvent {
  type: string;
  location?: { directory?: string };
  data?: Record<string, unknown>;
}

/* ---------------- pure mapping ---------------- */

/**
 * OpenCode messages → side-panel messages. Assistant text parts become the
 * reply; a step that only ran tools becomes an `activity` line naming them;
 * reasoning, shell, compaction and other bookkeeping messages are left out.
 */
export function toChatMessages(sessionId: string, messages: OcMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const createdAt = m.time?.created ?? 0;
    if (m.type === "user") {
      const text = (m as OcUserMessage).text ?? "";
      if (text.trim()) out.push({ messageId: m.id, sessionId, role: "user", text, createdAt });
      continue;
    }
    if (m.type !== "assistant") continue;
    const a = m as OcAssistantMessage;
    const content = a.content ?? [];
    const streaming = a.time.completed === undefined;
    const text = content
      .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof (p as { text?: unknown }).text === "string")
      .map((p) => p.text)
      .join("\n\n")
      .trim();
    const msg: ChatMessage = { messageId: a.id, sessionId, role: "assistant", text, createdAt };
    if (!text) {
      const tools = [...new Set(content.filter((p) => p.type === "tool").map((p) => (p as { name?: string }).name || "tool"))];
      if (tools.length) {
        msg.text = tools.join(" · ");
        msg.activity = true;
      } else if (!streaming) {
        continue; // reasoning-only or empty step
      }
    }
    if (streaming) msg.streaming = true;
    out.push(msg);
  }
  return out;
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

  async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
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
      return (await res.json()) as T;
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

  async pendingPermissionIds(sessionId: string): Promise<string[]> {
    const r = await this.request<{ data: Array<{ id: string }> }>("GET", `/api/session/${encodeURIComponent(sessionId)}/permission`);
    return (r.data ?? []).map((p) => p.id);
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
