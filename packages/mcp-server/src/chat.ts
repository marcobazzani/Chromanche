import {
  agentLabel,
  type ChatMessage,
  type ChatSessionInfo,
  type ChatSessionState,
  type OpenCodeStatus,
  type ServerEvent,
} from "@chromanche/shared";
import { isOpenCode, type AgentInfo, type AgentRegistry } from "./agents.js";
import { OpenCodeError, toChatMessages, type OcEvent, type OcSession, type OpenCodeClient } from "./opencode.js";

/**
 * The side panel's chat, backed by OpenCode's local service.
 *
 * Lists the OpenCode sessions in folders where OpenCode runs Chromanche, plus
 * every other connected MCP client (shown as browser-only: MCP can't start an
 * idle agent's turn, so they can't be chatted with). Messages from the panel
 * go straight into the OpenCode session; OpenCode's event stream drives live
 * text (chat.delta), transcript refreshes (chat.updated) and the session list
 * (chat.sessions).
 *
 * Nothing talks to OpenCode until a panel asks for the session list.
 */

/** OpenCode events the panel cares about. */
export const OPENCODE_EVENT_TYPES = [
  "session.created",
  "session.renamed",
  "session.deleted",
  "session.archived",
  "session.unarchived",
  "session.status",
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.step.ended",
  "session.step.failed",
  "session.text.delta",
  "session.text.ended",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "permission.asked",
  "permission.replied",
] as const;

const TRANSCRIPT_EVENTS = new Set([
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.step.ended",
  "session.step.failed",
  "session.text.ended",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

const LIST_EVENTS = new Set([
  "session.created",
  "session.renamed",
  "session.deleted",
  "session.archived",
  "session.unarchived",
  "session.status",
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
]);

export interface ChatServiceOptions {
  agents: AgentRegistry;
  opencode: OpenCodeClient;
  emit: (ev: ServerEvent) => void;
  /** Most recent OpenCode sessions listed per folder. */
  sessionsPerDirectory?: number;
  /** Coalescing window for session-list refreshes. */
  refreshDelayMs?: number;
  /** Coalescing window for per-session transcript refreshes. */
  updateDelayMs?: number;
}

export interface ChatSessionList {
  sessions: ChatSessionInfo[];
  opencode: OpenCodeStatus;
}

export function agentSession(a: AgentInfo): ChatSessionInfo {
  const s: ChatSessionInfo = {
    sessionId: a.id,
    kind: "agent",
    title: agentLabel(a),
    state: "unsupported",
    updatedAt: a.connectedAt,
  };
  if (a.clientName) s.clientName = a.clientName;
  if (a.cwd) s.directory = a.cwd;
  return s;
}

export function openCodeSession(s: OcSession, state: ChatSessionState): ChatSessionInfo {
  return {
    sessionId: s.id,
    kind: "opencode",
    title: s.title?.trim() || "Untitled session",
    state,
    clientName: "opencode",
    directory: s.location.directory,
    updatedAt: s.time.updated,
  };
}

export class ChatService {
  private following = false;
  private subscription?: { close(): void };
  private connected = false;
  private retrying = new Set<string>();
  private permissions = new Map<string, Set<string>>();
  /** sessionId → folder, from the last listing (gates which sessions the panel may touch). */
  private known = new Map<string, string>();
  private refreshTimer?: ReturnType<typeof setTimeout> | undefined;
  private updateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastSignature = "";
  private closed = false;
  private readonly perDirectory: number;
  private readonly refreshDelayMs: number;
  private readonly updateDelayMs: number;
  private readonly unsubscribeAgents: () => void;

  constructor(private readonly opts: ChatServiceOptions) {
    this.perDirectory = opts.sessionsPerDirectory ?? 12;
    this.refreshDelayMs = opts.refreshDelayMs ?? 250;
    this.updateDelayMs = opts.updateDelayMs ?? 200;
    this.unsubscribeAgents = opts.agents.onChange(() => this.scheduleRefresh());
  }

  /* ---------------- panel requests ---------------- */

  async listSessions(): Promise<ChatSessionList> {
    this.follow();
    const list = await this.compute();
    this.lastSignature = JSON.stringify(list);
    return list;
  }

  async getMessages(sessionId: string, limit: number): Promise<ChatMessage[]> {
    await this.requireChatSession(sessionId);
    return toChatMessages(sessionId, await this.call(() => this.opts.opencode.messages(sessionId, limit)));
  }

  async sendMessage(sessionId: string, text: string): Promise<string> {
    await this.requireChatSession(sessionId);
    const id = await this.call(() => this.opts.opencode.prompt(sessionId, text));
    this.scheduleUpdated(sessionId);
    this.scheduleRefresh();
    return id;
  }

  async createSession(directory: string): Promise<ChatSessionInfo> {
    if (!this.opts.agents.openCodeDirectories().includes(directory)) {
      throw new Error(`OpenCode doesn't have Chromanche connected in ${directory}`);
    }
    const s = await this.call(() => this.opts.opencode.createSession(directory));
    this.known.set(s.id, s.location.directory);
    this.scheduleRefresh();
    return openCodeSession(s, "idle");
  }

  async stop(sessionId: string): Promise<boolean> {
    await this.requireChatSession(sessionId);
    return this.call(() => this.opts.opencode.interrupt(sessionId));
  }

  close(): void {
    this.closed = true;
    this.unsubscribeAgents();
    this.subscription?.close();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    for (const t of this.updateTimers.values()) clearTimeout(t);
    this.updateTimers.clear();
  }

  /* ---------------- listing ---------------- */

  private async compute(): Promise<ChatSessionList> {
    const agents = this.opts.agents.list();
    const directories = this.opts.agents.openCodeDirectories();
    const others = agents.filter((a) => a.clientName && !isOpenCode(a.clientName)).map(agentSession);

    let opencode: OpenCodeStatus;
    let sessions: ChatSessionInfo[] = [];
    try {
      if (directories.length === 0) {
        await this.opts.opencode.info();
      } else {
        const [lists, active] = await Promise.all([
          Promise.all(directories.map((d) => this.opts.opencode.listSessions(d, this.perDirectory))),
          this.opts.opencode.activeSessionIds(),
        ]);
        const all = lists.flat().filter((s) => !s.parentID && !s.time.archived);
        await this.seedPermissions(all.filter((s) => active.has(s.id)).map((s) => s.id));
        this.known = new Map(all.map((s) => [s.id, s.location.directory]));
        sessions = all
          .map((s) => openCodeSession(s, this.stateOf(s.id, active)))
          .sort((a, b) => b.updatedAt - a.updatedAt);
      }
      opencode = { state: "ok", directories };
    } catch (err) {
      const e = err instanceof OpenCodeError ? err : new OpenCodeError("error", String((err as Error)?.message ?? err));
      opencode = { state: e.kind, message: e.message, directories };
      this.known.clear();
    }
    return { sessions: [...sessions, ...others], opencode };
  }

  private stateOf(sessionId: string, active: Set<string>): ChatSessionState {
    if (this.permissions.get(sessionId)?.size) return "waiting";
    if (this.retrying.has(sessionId)) return "retrying";
    return active.has(sessionId) ? "busy" : "idle";
  }

  /** Permission prompts raised before we were following events. */
  private async seedPermissions(activeIds: string[]): Promise<void> {
    if (this.connected) return;
    await Promise.all(
      activeIds.map(async (id) => {
        try {
          const ids = await this.opts.opencode.pendingPermissionIds(id);
          if (ids.length) this.permissions.set(id, new Set(ids));
        } catch {
          /* best effort */
        }
      }),
    );
  }

  /* ---------------- live updates ---------------- */

  private follow(): void {
    if (this.following || this.closed) return;
    this.following = true;
    this.subscription = this.opts.opencode.subscribe([...OPENCODE_EVENT_TYPES], {
      onEvent: (ev) => this.onEvent(ev),
      onConnected: () => {
        this.connected = true;
        // Events may have been missed while disconnected.
        this.scheduleRefresh();
        for (const id of this.known.keys()) this.scheduleUpdated(id);
      },
      onDisconnected: () => {
        if (!this.connected) return;
        this.connected = false;
        this.retrying.clear();
        this.permissions.clear();
        this.scheduleRefresh();
      },
    });
  }

  private onEvent(ev: OcEvent): void {
    const data = ev.data ?? {};
    const sessionId = typeof data.sessionID === "string" ? data.sessionID : undefined;
    if (!sessionId) return;
    const dir = ev.location?.directory;
    if (dir && !this.opts.agents.openCodeDirectories().includes(dir)) return;

    switch (ev.type) {
      case "session.text.delta": {
        const messageId = data.assistantMessageID;
        if (typeof messageId !== "string" || typeof data.delta !== "string") return;
        if (!this.known.has(sessionId) && !dir) return;
        this.opts.emit({
          type: "event",
          event: "chat.delta",
          data: { sessionId, messageId, ordinal: typeof data.ordinal === "number" ? data.ordinal : 0, delta: data.delta },
        });
        return;
      }
      case "session.status": {
        const status = (data.status as { type?: string } | undefined)?.type;
        if (status === "retry") this.retrying.add(sessionId);
        else this.retrying.delete(sessionId);
        break;
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        this.retrying.delete(sessionId);
        this.permissions.delete(sessionId);
        break;
      case "permission.asked": {
        if (typeof data.id !== "string") break;
        const set = this.permissions.get(sessionId) ?? new Set<string>();
        set.add(data.id);
        this.permissions.set(sessionId, set);
        break;
      }
      case "permission.replied": {
        const set = this.permissions.get(sessionId);
        if (set && typeof data.requestID === "string") set.delete(data.requestID);
        if (set?.size === 0) this.permissions.delete(sessionId);
        break;
      }
    }
    if (TRANSCRIPT_EVENTS.has(ev.type)) this.scheduleUpdated(sessionId);
    if (LIST_EVENTS.has(ev.type)) this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (!this.following || this.closed || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.compute().then((list) => {
        if (this.closed) return;
        const signature = JSON.stringify(list);
        if (signature === this.lastSignature) return;
        this.lastSignature = signature;
        this.opts.emit({ type: "event", event: "chat.sessions", data: list });
      });
    }, this.refreshDelayMs);
  }

  private scheduleUpdated(sessionId: string): void {
    if (!this.following || this.closed || this.updateTimers.has(sessionId)) return;
    this.updateTimers.set(
      sessionId,
      setTimeout(() => {
        this.updateTimers.delete(sessionId);
        if (!this.closed) this.opts.emit({ type: "event", event: "chat.updated", data: { sessionId } });
      }, this.updateDelayMs),
    );
  }

  /* ---------------- guards ---------------- */

  /** Only OpenCode sessions in folders where OpenCode runs Chromanche can be chatted with. */
  private async requireChatSession(sessionId: string): Promise<void> {
    const agent = this.opts.agents.list().find((a) => a.id === sessionId);
    if (agent) {
      throw new Error(
        `Chat works with OpenCode sessions only — ${agentLabel(agent)} can still drive the browser, but there's no way to send it messages.`,
      );
    }
    const directories = this.opts.agents.openCodeDirectories();
    let dir = this.known.get(sessionId);
    if (!dir) {
      const s = await this.call(() => this.opts.opencode.getSession(sessionId));
      dir = s.location.directory;
      this.known.set(sessionId, dir);
    }
    if (!directories.includes(dir)) {
      throw new Error("This OpenCode session isn't in a folder where OpenCode has Chromanche connected.");
    }
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof OpenCodeError) throw new Error(err.message);
      throw err;
    }
  }
}
