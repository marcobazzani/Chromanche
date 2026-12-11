import { randomBytes } from "node:crypto";
import {
  agentLabel,
  CHAT_NEXT_UNCLAIMED,
  type ChatAgentSessionInfo,
  type ChatMessage,
  type ChatMessageRole,
  type ChatSessionInfo,
  type ChatSessionKind,
  type ChatSessionState,
  type ServerEvent,
} from "@chromanche/shared";

/**
 * Chat between the Chrome side panel and connected MCP client sessions.
 *
 * Lives in the leader (hub) process, in memory only. Every MCP client session
 * attached to the hub — the leader's own stdio session and each follower
 * proxy — gets a chat session of kind "mcp". The user can also start chats
 * from the side panel ("+ New", kind "browser") that any agent attaches to by
 * waiting on them.
 *
 * MCP has no way to wake an idle agent, so delivery is pull-based: the agent
 * blocks in chat_wait, the user's message resolves it, the agent answers with
 * chat_reply and waits again. Messages typed while nobody waits queue up.
 */

export interface ChatHubOptions {
  now?: () => number;
  /** Oldest messages beyond this are dropped, per session. */
  maxMessagesPerSession?: number;
  /** "+ New" chats that may be open at once. */
  maxBrowserSessions?: number;
  /** How long a disconnected MCP session stays listed, with its transcript. */
  disconnectedTtlMs?: number;
  /** How often expired sessions are swept. 0 disables the timer (call sweep()). */
  sweepIntervalMs?: number;
}

export interface ChatConnectionMeta {
  /** Stable id from the MCP server process; minted when missing (older proxies). */
  sessionId?: string | undefined;
  cwd?: string | undefined;
  pid?: number | undefined;
}

export interface ChatWaitRequest {
  sessionId?: string | undefined;
  afterSeq?: number | undefined;
  timeoutMs: number;
}

export interface ChatWaitResult {
  ok: true;
  sessionId: string;
  timedOut: boolean;
  messages: ChatMessage[];
  lastSeq: number;
}

export interface ChatReplyRequest {
  sessionId?: string | undefined;
  text: string;
  done: boolean;
}

export interface ChatReplyResult {
  ok: true;
  sessionId: string;
  messageId: string;
  seq: number;
  queuedUserCount: number;
}

/** One MCP client session's handle on the hub. */
export interface ChatConnection {
  readonly sessionId: string;
  /** MCP clientInfo from initialize (e.g. {name: "claude-code"}). */
  setClientInfo(info: { name?: string; version?: string } | undefined): void;
  listSessions(opts?: { includeDisconnected?: boolean }): ChatAgentSessionInfo[];
  wait(req: ChatWaitRequest, signal?: AbortSignal): Promise<ChatWaitResult>;
  reply(req: ChatReplyRequest): ChatReplyResult;
  disconnect(): void;
}

type WaitOutcome = { messages: ChatMessage[] } | { timedOut: true } | { error: Error };

interface Waiter {
  connId: string;
  afterSeq: number | undefined;
  settle: (outcome: WaitOutcome) => void;
}

interface ClaimWaiter {
  connId: string;
  settle: (session: Session | null, error?: Error) => void;
}

interface Session {
  id: string;
  kind: ChatSessionKind;
  /** Browser chats: set at creation, or derived from the first message. */
  title?: string;
  connectedAt: number;
  lastActivityAt: number;
  messages: ChatMessage[];
  nextSeq: number;
  waiters: Waiter[];
  /** The agent took messages and hasn't finished its turn. */
  busy: boolean;
  /** Browser chats: the connection attached to it. Always a live connection. */
  boundTo?: string | undefined;
}

interface Connection {
  /** Same as its own session's id. */
  id: string;
  generation: number;
  live: boolean;
  clientName?: string;
  clientVersion?: string;
  cwd?: string;
  pid?: number;
  disconnectedAt?: number;
  /** Session chat_wait / chat_reply use when no sessionId is passed. */
  bound: string;
}

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_BROWSER_TITLE = "New chat";

export function mintChatId(prefix: "mcp" | "web" | "msg"): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

/** First line of the user's first message, as the title of a "+ New" chat. */
export function deriveTitle(text: string): string | undefined {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
  if (!line) return undefined;
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
}

export class ChatHub {
  private sessions = new Map<string, Session>();
  private connections = new Map<string, Connection>();
  private claimWaiters: ClaimWaiter[] = [];
  private listeners = new Set<(ev: ServerEvent) => void>();
  private sessionsEventQueued = false;
  private closed = false;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private readonly now: () => number;
  private readonly maxMessages: number;
  private readonly maxBrowserSessions: number;
  private readonly disconnectedTtlMs: number;

  constructor(opts: ChatHubOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.maxMessages = opts.maxMessagesPerSession ?? 500;
    this.maxBrowserSessions = opts.maxBrowserSessions ?? 20;
    this.disconnectedTtlMs = opts.disconnectedTtlMs ?? 30 * 60_000;
    const sweepMs = opts.sweepIntervalMs ?? 60_000;
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => this.sweep(), sweepMs);
      this.sweepTimer.unref?.();
    }
  }

  /** Subscribe to chat.sessions / chat.message events. Returns an unsubscribe function. */
  onEvent(listener: (ev: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /* ---------------- MCP client sessions ---------------- */

  connect(meta: ChatConnectionMeta = {}): ChatConnection {
    this.assertOpen();
    let id = meta.sessionId && SESSION_ID_RE.test(meta.sessionId) ? meta.sessionId : mintChatId("mcp");
    // Never let an MCP session take over a "+ New" chat's id.
    if (this.sessions.get(id)?.kind === "browser") id = mintChatId("mcp");

    let conn = this.connections.get(id);
    if (conn?.live) {
      // The same MCP server process reconnected before we saw its old socket
      // close (e.g. a proxy's WebSocket dropped and came back). The new one wins.
      this.dropConnection(conn, "replaced by a newer connection from the same MCP session");
    }
    const t = this.now();
    if (!conn) {
      conn = { id, generation: 0, live: false, bound: id };
      this.connections.set(id, conn);
    }
    conn.generation += 1;
    conn.live = true;
    conn.bound = id;
    delete conn.disconnectedAt;
    if (meta.cwd) conn.cwd = meta.cwd;
    if (meta.pid) conn.pid = meta.pid;

    const own = this.sessions.get(id);
    if (own) {
      own.lastActivityAt = t;
      own.busy = false;
    } else {
      this.sessions.set(id, this.newSession(id, "mcp", t));
    }
    this.queueSessionsEvent();
    return this.handleFor(conn, conn.generation);
  }

  /* ---------------- Side panel (extension) API ---------------- */

  listSessions(opts: { includeDisconnected?: boolean } = {}): ChatSessionInfo[] {
    return this.sortedSessions(opts.includeDisconnected ?? false).map((s) => this.toInfo(s));
  }

  createSession(opts: { title?: string | undefined } = {}): ChatSessionInfo {
    this.assertOpen();
    const browserCount = [...this.sessions.values()].filter((s) => s.kind === "browser").length;
    if (browserCount >= this.maxBrowserSessions) {
      throw new Error(`too many open chats (${browserCount}) — close one first`);
    }
    const t = this.now();
    const s = this.newSession(mintChatId("web"), "browser", t);
    const title = opts.title?.trim();
    if (title) s.title = title;
    this.sessions.set(s.id, s);

    // An agent already waiting with sessionId "next_unclaimed" attaches at once.
    while (this.claimWaiters.length > 0) {
      const claimer = this.claimWaiters.shift()!;
      const conn = this.connections.get(claimer.connId);
      if (!conn?.live) continue;
      this.bind(conn, s);
      claimer.settle(s);
      break;
    }
    this.queueSessionsEvent();
    return this.toInfo(s);
  }

  deleteSession(sessionId: string): void {
    this.assertOpen();
    const s = this.requireSession(sessionId);
    if (s.kind === "mcp") {
      if (this.connections.get(s.id)?.live) {
        throw new Error("this session belongs to a connected agent; it is removed when the agent's MCP session ends");
      }
      this.sessions.delete(s.id);
      this.connections.delete(s.id);
    } else {
      for (const w of [...s.waiters]) w.settle({ error: new Error("the user closed this chat in the Chromanche side panel") });
      if (s.boundTo) {
        const conn = this.connections.get(s.boundTo);
        if (conn && conn.bound === s.id) conn.bound = conn.id;
      }
      this.sessions.delete(s.id);
    }
    this.queueSessionsEvent();
  }

  getMessages(
    sessionId: string,
    opts: { afterSeq?: number | undefined; limit?: number | undefined } = {},
  ): { session: ChatSessionInfo; messages: ChatMessage[] } {
    const s = this.requireSession(sessionId);
    const limit = opts.limit ?? 200;
    const messages =
      opts.afterSeq !== undefined
        ? s.messages.filter((m) => m.seq > opts.afterSeq!).slice(0, limit)
        : s.messages.slice(-limit);
    return { session: this.toInfo(s), messages: messages.map(copy) };
  }

  sendUserMessage(sessionId: string, text: string): { session: ChatSessionInfo; message: ChatMessage } {
    this.assertOpen();
    const s = this.requireSession(sessionId);
    if (this.stateOf(s) === "disconnected") {
      throw new Error("this agent's session has ended — pick another session or start a new chat");
    }
    if (s.kind === "browser" && !s.title) {
      const title = deriveTitle(text);
      if (title) s.title = title;
    }
    const msg = this.append(s, "user", text, { status: "queued" });
    const changed = this.deliver(s);
    this.emitMessage(s, msg);
    for (const m of changed) if (m !== msg) this.emitMessage(s, m);
    this.queueSessionsEvent();
    return { session: this.toInfo(s), message: copy(msg) };
  }

  /** Drop MCP sessions that have been disconnected for longer than the TTL. */
  sweep(): void {
    if (this.closed) return;
    const cutoff = this.now() - this.disconnectedTtlMs;
    let removed = false;
    for (const conn of [...this.connections.values()]) {
      if (!conn.live && conn.disconnectedAt !== undefined && conn.disconnectedAt <= cutoff) {
        this.connections.delete(conn.id);
        this.sessions.delete(conn.id);
        removed = true;
      }
    }
    if (removed) this.queueSessionsEvent();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    const err = new Error("the Chromanche hub is shutting down");
    for (const s of this.sessions.values()) for (const w of [...s.waiters]) w.settle({ error: err });
    for (const c of this.claimWaiters.splice(0)) c.settle(null, err);
    this.listeners.clear();
  }

  /* ---------------- agent side ---------------- */

  private handleFor(conn: Connection, generation: number): ChatConnection {
    const current = (): Connection => {
      if (this.closed) throw new Error("the Chromanche hub is shutting down");
      if (conn.generation !== generation || !conn.live) {
        throw new Error("this MCP session is no longer attached to the Chromanche hub");
      }
      return conn;
    };
    return {
      sessionId: conn.id,
      setClientInfo: (info) => {
        if (conn.generation !== generation || !conn.live || !info) return;
        const name = info.name?.trim();
        const version = info.version?.trim();
        if (name === conn.clientName && version === conn.clientVersion) return;
        if (name) conn.clientName = name;
        if (version) conn.clientVersion = version;
        this.queueSessionsEvent();
      },
      listSessions: (opts = {}) => {
        const c = current();
        return this.sortedSessions(opts.includeDisconnected ?? false).map((s) => ({
          ...this.toInfo(s),
          isSelf: s.id === c.bound,
        }));
      },
      wait: async (req, signal) => this.wait(current(), req, signal),
      reply: (req) => this.reply(current(), req),
      disconnect: () => {
        if (conn.generation !== generation || !conn.live) return;
        this.dropConnection(conn, "the MCP session disconnected");
      },
    };
  }

  private async wait(conn: Connection, req: ChatWaitRequest, signal?: AbortSignal): Promise<ChatWaitResult> {
    // One outstanding chat_wait per MCP session: the newest wins. A client that
    // gave up on an earlier call (its own tool timeout) must not leave a stale
    // waiter behind that swallows the next message.
    this.supersedeWaiters(conn.id);

    let timeoutMs = req.timeoutMs;
    let s: Session;
    if (req.sessionId === CHAT_NEXT_UNCLAIMED) {
      const candidate = this.oldestUnclaimed();
      if (candidate) {
        this.bind(conn, candidate);
        s = candidate;
      } else {
        const started = this.now();
        const claimed = timeoutMs > 0 ? await this.awaitClaim(conn, timeoutMs, signal) : null;
        if (!claimed) {
          return { ok: true, sessionId: CHAT_NEXT_UNCLAIMED, timedOut: true, messages: [], lastSeq: 0 };
        }
        s = claimed;
        timeoutMs = Math.max(0, timeoutMs - (this.now() - started));
      }
    } else {
      s = this.resolveTarget(conn, req.sessionId);
    }
    return this.waitOn(conn, s, req.afterSeq, timeoutMs, signal);
  }

  private waitOn(
    conn: Connection,
    s: Session,
    afterSeq: number | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ChatWaitResult> {
    // Coming back for more means the previous turn is over.
    s.busy = false;
    const pending = this.pendingFor(s, afterSeq);
    if (pending.length > 0 || timeoutMs === 0) {
      const changed = this.markDelivered(s, pending);
      if (pending.length > 0) s.busy = true;
      for (const m of changed) this.emitMessage(s, m);
      this.queueSessionsEvent();
      return Promise.resolve(this.waitResult(s, pending, pending.length === 0));
    }
    if (signal?.aborted) return Promise.reject(new Error("chat_wait was cancelled"));

    return new Promise<ChatWaitResult>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => waiter.settle({ timedOut: true }), timeoutMs);
      const onAbort = () => waiter.settle({ error: new Error("chat_wait was cancelled") });
      const waiter: Waiter = {
        connId: conn.id,
        afterSeq,
        settle: (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const i = s.waiters.indexOf(waiter);
          if (i >= 0) s.waiters.splice(i, 1);
          this.queueSessionsEvent();
          if ("error" in outcome) reject(outcome.error);
          else if ("timedOut" in outcome) resolve(this.waitResult(s, [], true));
          else resolve(this.waitResult(s, outcome.messages, false));
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      s.waiters.push(waiter);
      s.lastActivityAt = this.now();
      this.queueSessionsEvent();
    });
  }

  private awaitClaim(conn: Connection, timeoutMs: number, signal?: AbortSignal): Promise<Session | null> {
    if (signal?.aborted) return Promise.reject(new Error("chat_wait was cancelled"));
    return new Promise<Session | null>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => claimer.settle(null), timeoutMs);
      const onAbort = () => claimer.settle(null, new Error("chat_wait was cancelled"));
      const claimer: ClaimWaiter = {
        connId: conn.id,
        settle: (session, error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const i = this.claimWaiters.indexOf(claimer);
          if (i >= 0) this.claimWaiters.splice(i, 1);
          if (error) reject(error);
          else resolve(session);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.claimWaiters.push(claimer);
    });
  }

  private reply(conn: Connection, req: ChatReplyRequest): ChatReplyResult {
    if (req.sessionId === CHAT_NEXT_UNCLAIMED) {
      throw new Error('pass the sessionId that chat_wait returned, not "next_unclaimed"');
    }
    const s = this.resolveTarget(conn, req.sessionId);
    const msg = this.append(s, "assistant", req.text, req.done ? {} : { interim: true });
    s.busy = !req.done;
    this.emitMessage(s, msg);
    this.queueSessionsEvent();
    return {
      ok: true,
      sessionId: s.id,
      messageId: msg.messageId,
      seq: msg.seq,
      queuedUserCount: this.queuedCount(s),
    };
  }

  /** The session a connection may use for sessionId (or its current binding), binding it when allowed. */
  private resolveTarget(conn: Connection, sessionId: string | undefined): Session {
    if (sessionId === undefined) {
      const bound = this.sessions.get(conn.bound);
      if (bound) return bound;
      conn.bound = conn.id;
      return this.sessions.get(conn.id)!;
    }
    const s = this.sessions.get(sessionId);
    if (!s) {
      throw new Error(`unknown chat session "${sessionId}" — call chat_list_sessions to see the available ones`);
    }
    if (s.kind === "mcp" && s.id !== conn.id) {
      throw new Error(
        `session "${sessionId}" belongs to another agent (${this.toInfo(s).title}); use your own session or a chat started with "+ New"`,
      );
    }
    if (s.kind === "browser" && s.boundTo && s.boundTo !== conn.id) {
      const other = this.sessions.get(s.boundTo);
      throw new Error(
        `chat "${this.toInfo(s).title}" is attached to another agent${other ? ` (${this.toInfo(other).title})` : ""}`,
      );
    }
    this.bind(conn, s);
    return s;
  }

  /** Make `s` the connection's current session, detaching it from a previous "+ New" chat. */
  private bind(conn: Connection, s: Session): void {
    if (conn.bound !== s.id) {
      const prev = this.sessions.get(conn.bound);
      if (prev && prev.kind === "browser" && prev.boundTo === conn.id) {
        this.detach(prev, conn, "left this chat");
      }
      conn.bound = s.id;
    }
    if (s.kind === "browser" && s.boundTo !== conn.id) {
      s.boundTo = conn.id;
      s.busy = false;
      const sys = this.append(s, "system", `${this.agentLabel(conn)} joined this chat.`);
      this.emitMessage(s, sys);
    }
    this.queueSessionsEvent();
  }

  private detach(s: Session, conn: Connection, what: string): void {
    for (const w of [...s.waiters]) {
      if (w.connId === conn.id) w.settle({ timedOut: true });
    }
    s.boundTo = undefined;
    s.busy = false;
    const sys = this.append(s, "system", `${this.agentLabel(conn)} ${what}.`);
    this.emitMessage(s, sys);
  }

  private dropConnection(conn: Connection, reason: string): void {
    conn.live = false;
    conn.disconnectedAt = this.now();
    const err = new Error(reason);
    for (const s of this.sessions.values()) {
      for (const w of [...s.waiters]) if (w.connId === conn.id) w.settle({ error: err });
      if (s.kind === "browser" && s.boundTo === conn.id) this.detach(s, conn, "disconnected");
    }
    for (const c of [...this.claimWaiters]) if (c.connId === conn.id) c.settle(null, err);
    const own = this.sessions.get(conn.id);
    if (own) own.busy = false;
    conn.bound = conn.id;
    this.queueSessionsEvent();
  }

  private supersedeWaiters(connId: string): void {
    for (const s of this.sessions.values()) {
      for (const w of [...s.waiters]) if (w.connId === connId) w.settle({ timedOut: true });
    }
    for (const c of [...this.claimWaiters]) if (c.connId === connId) c.settle(null);
  }

  /* ---------------- message plumbing ---------------- */

  /** Hand queued messages to the newest waiter, if any. Returns messages whose status changed. */
  private deliver(s: Session): ChatMessage[] {
    const waiter = s.waiters[s.waiters.length - 1];
    if (!waiter) return [];
    const pending = this.pendingFor(s, waiter.afterSeq);
    if (pending.length === 0) return [];
    const changed = this.markDelivered(s, pending);
    s.busy = true;
    waiter.settle({ messages: pending.map(copy) });
    return changed;
  }

  private pendingFor(s: Session, afterSeq: number | undefined): ChatMessage[] {
    return s.messages.filter(
      (m) => m.role === "user" && (afterSeq === undefined ? m.status === "queued" : m.seq > afterSeq),
    );
  }

  private markDelivered(s: Session, messages: ChatMessage[]): ChatMessage[] {
    const changed: ChatMessage[] = [];
    for (const m of messages) {
      if (m.status !== "delivered") {
        m.status = "delivered";
        changed.push(m);
      }
    }
    if (changed.length > 0) s.lastActivityAt = this.now();
    return changed;
  }

  private append(
    s: Session,
    role: ChatMessageRole,
    text: string,
    extra: Pick<ChatMessage, "status" | "interim"> = {},
  ): ChatMessage {
    const t = this.now();
    const msg: ChatMessage = {
      messageId: mintChatId("msg"),
      sessionId: s.id,
      seq: s.nextSeq++,
      role,
      text,
      createdAt: t,
      ...extra,
    };
    s.messages.push(msg);
    if (s.messages.length > this.maxMessages) s.messages.splice(0, s.messages.length - this.maxMessages);
    s.lastActivityAt = t;
    return msg;
  }

  private waitResult(s: Session, messages: ChatMessage[], timedOut: boolean): ChatWaitResult {
    return { ok: true, sessionId: s.id, timedOut, messages: messages.map(copy), lastSeq: s.nextSeq - 1 };
  }

  /* ---------------- views ---------------- */

  private stateOf(s: Session): ChatSessionState {
    if (s.kind === "mcp") {
      if (!this.connections.get(s.id)?.live) return "disconnected";
    } else if (!s.boundTo) {
      return "waiting_for_agent";
    }
    if (s.waiters.length > 0) return "listening";
    if (s.busy) return "busy";
    return "idle";
  }

  private toInfo(s: Session): ChatSessionInfo {
    const agent = this.connections.get(s.kind === "mcp" ? s.id : s.boundTo ?? "");
    const info: ChatSessionInfo = {
      sessionId: s.id,
      title: s.kind === "mcp" ? this.agentLabel(agent) : s.title ?? DEFAULT_BROWSER_TITLE,
      kind: s.kind,
      state: this.stateOf(s),
      connectedAt: s.connectedAt,
      lastActivityAt: s.lastActivityAt,
      queuedCount: this.queuedCount(s),
      messageCount: s.messages.length,
    };
    if (agent?.clientName) info.clientName = agent.clientName;
    if (agent?.clientVersion) info.clientVersion = agent.clientVersion;
    if (agent?.cwd) info.cwd = agent.cwd;
    if (agent?.pid) info.pid = agent.pid;
    return info;
  }

  /** "Claude Code · my-project" */
  private agentLabel(conn: Connection | undefined): string {
    return agentLabel({ clientName: conn?.clientName, cwd: conn?.cwd, pid: conn?.pid });
  }

  private queuedCount(s: Session): number {
    return s.messages.filter((m) => m.role === "user" && m.status === "queued").length;
  }

  private sortedSessions(includeDisconnected: boolean): Session[] {
    const list = [...this.sessions.values()].filter(
      (s) => includeDisconnected || this.stateOf(s) !== "disconnected",
    );
    const rank = (s: Session) => (this.stateOf(s) === "disconnected" ? 1 : 0);
    return list.sort((a, b) => rank(a) - rank(b) || a.connectedAt - b.connectedAt || a.id.localeCompare(b.id));
  }

  private oldestUnclaimed(): Session | undefined {
    return [...this.sessions.values()]
      .filter((s) => s.kind === "browser" && !s.boundTo)
      .sort((a, b) => a.connectedAt - b.connectedAt)[0];
  }

  private requireSession(sessionId: string): Session {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown chat session "${sessionId}"`);
    return s;
  }

  private newSession(id: string, kind: ChatSessionKind, t: number): Session {
    return { id, kind, connectedAt: t, lastActivityAt: t, messages: [], nextSeq: 1, waiters: [], busy: false };
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("the Chromanche hub is shutting down");
  }

  /* ---------------- events ---------------- */

  private emit(ev: ServerEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(ev);
      } catch (err) {
        console.error("[chromanche] chat event listener failed:", err);
      }
    }
  }

  private emitMessage(s: Session, m: ChatMessage): void {
    if (this.closed) return;
    this.emit({ type: "event", event: "chat.message", data: { session: this.toInfo(s), message: copy(m) } });
  }

  /** Coalesced: many state changes in one tick produce one chat.sessions event. */
  private queueSessionsEvent(): void {
    if (this.sessionsEventQueued || this.closed) return;
    this.sessionsEventQueued = true;
    queueMicrotask(() => {
      this.sessionsEventQueued = false;
      if (this.closed) return;
      this.emit({ type: "event", event: "chat.sessions", data: { sessions: this.listSessions({ includeDisconnected: true }) } });
    });
  }
}

function copy(m: ChatMessage): ChatMessage {
  return { ...m };
}
