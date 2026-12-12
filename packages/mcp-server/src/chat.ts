import {
  agentLabel,
  type ChatMessage,
  type ChatModel,
  type ChatModelRef,
  type ChatPermissionDecision,
  type ChatProvider,
  type ChatSessionDetails,
  type ChatSessionInfo,
  type ChatSessionState,
  type OpenCodeStatus,
  type ServerEvent,
} from "@chromanche/shared";
import { isOpenCode, type AgentInfo, type AgentRegistry } from "./agents.js";
import {
  OpenCodeError,
  toChatForm,
  toChatMessages,
  toChatModels,
  toChatPermission,
  type OcEvent,
  type OcSession,
  type OpenCodeClient,
} from "./opencode.js";

/**
 * The side panel's chat, backed by OpenCode's local service.
 *
 * Lists the OpenCode sessions in folders where OpenCode runs Chromanche, plus
 * every other connected MCP client (shown as browser-only: MCP can't start an
 * idle agent's turn, so they can't be chatted with). Messages from the panel
 * go straight into the OpenCode session; OpenCode's event stream drives live
 * text and reasoning (chat.delta, chat.reasoning), transcript refreshes
 * (chat.updated), the session list (chat.sessions), and the session's model,
 * questions and permission requests (chat.session).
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
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.model.selected",
  "session.agent.selected",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
] as const;

const TRANSCRIPT_EVENTS = new Set([
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.step.ended",
  "session.step.failed",
  "session.text.ended",
  "session.reasoning.ended",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.model.selected",
  "session.agent.selected",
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
  "form.created",
  "form.replied",
  "form.cancelled",
]);

/** What chat.getSession returns changed. */
const DETAIL_EVENTS = new Set([
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "session.model.selected",
  "session.agent.selected",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

export interface ChatServiceOptions {
  agents: AgentRegistry;
  opencode: OpenCodeClient;
  emit: (ev: ServerEvent) => void;
  /** Most recent OpenCode sessions listed per folder. */
  sessionsPerDirectory?: number;
  /** Coalescing window for session-list refreshes. */
  refreshDelayMs?: number;
  /** Coalescing window for per-session transcript and details refreshes. */
  updateDelayMs?: number;
  /** How long a folder's model list is reused. */
  modelCacheMs?: number;
  now?: () => number;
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

/** Pending permission requests or questions, by session. */
class Pending {
  private bySession = new Map<string, Set<string>>();
  has(sessionId: string): boolean {
    return (this.bySession.get(sessionId)?.size ?? 0) > 0;
  }
  set(sessionId: string, ids: string[]): void {
    if (ids.length) this.bySession.set(sessionId, new Set(ids));
    else this.bySession.delete(sessionId);
  }
  add(sessionId: string, id: string): void {
    const set = this.bySession.get(sessionId) ?? new Set<string>();
    set.add(id);
    this.bySession.set(sessionId, set);
  }
  remove(sessionId: string, id: string): void {
    const set = this.bySession.get(sessionId);
    if (!set) return;
    set.delete(id);
    if (set.size === 0) this.bySession.delete(sessionId);
  }
  clearSession(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
  clear(): void {
    this.bySession.clear();
  }
}

export class ChatService {
  private following = false;
  private subscription?: { close(): void };
  private connected = false;
  private retrying = new Set<string>();
  private permissions = new Pending();
  private forms = new Pending();
  /** sessionId → folder, from the last listing (gates which sessions the panel may touch). */
  private known = new Map<string, string>();
  private refreshTimer?: ReturnType<typeof setTimeout> | undefined;
  private updateTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private detailTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private modelCache = new Map<string, { at: number; value: Promise<{ models: ChatModel[]; providers: ChatProvider[] }> }>();
  private lastSignature = "";
  private closed = false;
  private readonly perDirectory: number;
  private readonly refreshDelayMs: number;
  private readonly updateDelayMs: number;
  private readonly modelCacheMs: number;
  private readonly now: () => number;
  private readonly unsubscribeAgents: () => void;

  constructor(private readonly opts: ChatServiceOptions) {
    this.perDirectory = opts.sessionsPerDirectory ?? 12;
    this.refreshDelayMs = opts.refreshDelayMs ?? 250;
    this.updateDelayMs = opts.updateDelayMs ?? 200;
    this.modelCacheMs = opts.modelCacheMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
    this.unsubscribeAgents = opts.agents.onChange(() => this.scheduleRefresh());
  }

  /* ---------------- panel requests ---------------- */

  async listSessions(): Promise<ChatSessionList> {
    this.follow();
    const list = await this.compute();
    this.lastSignature = JSON.stringify(list);
    return list;
  }

  async getMessages(sessionId: string, limit: number, detail = false): Promise<ChatMessage[]> {
    await this.requireChatSession(sessionId);
    return toChatMessages(sessionId, await this.call(() => this.opts.opencode.messages(sessionId, limit)), { detail });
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

  /** The session's model, and the questions and permission requests it's waiting on. */
  async details(sessionId: string): Promise<ChatSessionDetails> {
    const dir = await this.requireChatSession(sessionId);
    const oc = this.opts.opencode;
    const [session, forms, permissions] = await this.call(() =>
      Promise.all([oc.getSession(sessionId), oc.forms(sessionId), oc.permissions(sessionId)]),
    );
    this.forms.set(sessionId, forms.map((f) => f.id));
    this.permissions.set(sessionId, permissions.map((p) => p.id));
    const out: ChatSessionDetails = { forms: forms.map(toChatForm), permissions: permissions.map(toChatPermission) };
    if (session.agent) out.agent = session.agent;
    if (session.model?.id && session.model.providerID) {
      const model: ChatModelRef = { providerId: session.model.providerID, modelId: session.model.id };
      if (session.model.variant) model.variant = session.model.variant;
      out.model = model;
      const known = await this.modelsIn(dir).catch(() => undefined);
      const name = known?.models.find((m) => m.providerId === model.providerId && m.modelId === model.modelId)?.name;
      if (name) out.modelName = name;
    }
    return out;
  }

  async replyForm(sessionId: string, formId: string, answer: Record<string, unknown>): Promise<void> {
    await this.requireChatSession(sessionId);
    await this.call(() => this.opts.opencode.replyForm(sessionId, formId, answer));
    this.forms.remove(sessionId, formId);
    this.changedInteraction(sessionId);
  }

  async cancelForm(sessionId: string, formId: string): Promise<void> {
    await this.requireChatSession(sessionId);
    await this.call(() => this.opts.opencode.cancelForm(sessionId, formId));
    this.forms.remove(sessionId, formId);
    this.changedInteraction(sessionId);
  }

  async replyPermission(sessionId: string, requestId: string, decision: ChatPermissionDecision, message?: string): Promise<void> {
    await this.requireChatSession(sessionId);
    await this.call(() => this.opts.opencode.replyPermission(sessionId, requestId, decision, message));
    this.permissions.remove(sessionId, requestId);
    this.changedInteraction(sessionId);
  }

  async listModels(sessionId: string): Promise<{ models: ChatModel[]; providers: ChatProvider[] }> {
    return this.modelsIn(await this.requireChatSession(sessionId));
  }

  async setModel(sessionId: string, model: ChatModelRef): Promise<void> {
    await this.requireChatSession(sessionId);
    const ref: { id: string; providerID: string; variant?: string } = { id: model.modelId, providerID: model.providerId };
    if (model.variant) ref.variant = model.variant;
    await this.call(() => this.opts.opencode.setModel(sessionId, ref));
    this.scheduleDetails(sessionId);
  }

  close(): void {
    this.closed = true;
    this.unsubscribeAgents();
    this.subscription?.close();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    for (const t of [...this.updateTimers.values(), ...this.detailTimers.values()]) clearTimeout(t);
    this.updateTimers.clear();
    this.detailTimers.clear();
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
        await this.seedPending(all.filter((s) => active.has(s.id)).map((s) => s.id));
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
    if (this.permissions.has(sessionId) || this.forms.has(sessionId)) return "waiting";
    if (this.retrying.has(sessionId)) return "retrying";
    return active.has(sessionId) ? "busy" : "idle";
  }

  /** Permission requests and questions raised before we were following events. */
  private async seedPending(activeIds: string[]): Promise<void> {
    if (this.connected) return;
    await Promise.all(
      activeIds.map(async (id) => {
        const [permissions, forms] = await Promise.all([
          this.opts.opencode.permissions(id).catch(() => undefined),
          this.opts.opencode.forms(id).catch(() => undefined),
        ]);
        if (permissions) this.permissions.set(id, permissions.map((p) => p.id));
        if (forms) this.forms.set(id, forms.map((f) => f.id));
      }),
    );
  }

  private modelsIn(directory: string): Promise<{ models: ChatModel[]; providers: ChatProvider[] }> {
    const cached = this.modelCache.get(directory);
    if (cached && this.now() - cached.at < this.modelCacheMs) return cached.value;
    const oc = this.opts.opencode;
    const value = this.call(async () => {
      const [models, providers] = await Promise.all([oc.models(directory), oc.providers(directory)]);
      return toChatModels(models, providers);
    });
    this.modelCache.set(directory, { at: this.now(), value });
    value.catch(() => {
      if (this.modelCache.get(directory)?.value === value) this.modelCache.delete(directory);
    });
    return value;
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
        for (const id of this.known.keys()) {
          this.scheduleUpdated(id);
          this.scheduleDetails(id);
        }
      },
      onDisconnected: () => {
        if (!this.connected) return;
        this.connected = false;
        this.retrying.clear();
        this.permissions.clear();
        this.forms.clear();
        this.scheduleRefresh();
      },
    });
  }

  private onEvent(ev: OcEvent): void {
    const data = ev.data ?? {};
    const form = ev.type === "form.created" ? (data.form as { id?: unknown; sessionID?: unknown } | undefined) : undefined;
    const rawSession = form ? form.sessionID : data.sessionID;
    const sessionId = typeof rawSession === "string" ? rawSession : undefined;
    if (!sessionId) return;
    const dir = ev.location?.directory;
    if (dir && !this.opts.agents.openCodeDirectories().includes(dir)) return;

    switch (ev.type) {
      case "session.text.delta":
      case "session.reasoning.delta": {
        const messageId = data.assistantMessageID;
        if (typeof messageId !== "string" || typeof data.delta !== "string") return;
        if (!this.known.has(sessionId) && !dir) return;
        this.opts.emit({
          type: "event",
          event: ev.type === "session.text.delta" ? "chat.delta" : "chat.reasoning",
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
        this.permissions.clearSession(sessionId);
        this.forms.clearSession(sessionId);
        break;
      case "permission.asked":
        if (typeof data.id === "string") this.permissions.add(sessionId, data.id);
        break;
      case "permission.replied":
        if (typeof data.requestID === "string") this.permissions.remove(sessionId, data.requestID);
        break;
      case "form.created":
        if (typeof form?.id === "string") this.forms.add(sessionId, form.id);
        break;
      case "form.replied":
      case "form.cancelled":
        if (typeof data.id === "string") this.forms.remove(sessionId, data.id);
        break;
    }
    if (TRANSCRIPT_EVENTS.has(ev.type)) this.scheduleUpdated(sessionId);
    if (LIST_EVENTS.has(ev.type)) this.scheduleRefresh();
    if (DETAIL_EVENTS.has(ev.type)) this.scheduleDetails(sessionId);
  }

  /** A question or permission request was answered from the panel. */
  private changedInteraction(sessionId: string): void {
    this.scheduleDetails(sessionId);
    this.scheduleRefresh();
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
    this.schedule(this.updateTimers, sessionId, "chat.updated");
  }

  private scheduleDetails(sessionId: string): void {
    this.schedule(this.detailTimers, sessionId, "chat.session");
  }

  private schedule(timers: Map<string, ReturnType<typeof setTimeout>>, sessionId: string, event: "chat.updated" | "chat.session"): void {
    if (!this.following || this.closed || timers.has(sessionId)) return;
    timers.set(
      sessionId,
      setTimeout(() => {
        timers.delete(sessionId);
        if (!this.closed) this.opts.emit({ type: "event", event, data: { sessionId } });
      }, this.updateDelayMs),
    );
  }

  /* ---------------- guards ---------------- */

  /** Only OpenCode sessions in folders where OpenCode runs Chromanche can be chatted with. Returns the folder. */
  private async requireChatSession(sessionId: string): Promise<string> {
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
    return dir;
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
