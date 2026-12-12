import {
  folderName,
  type ChatMessage,
  type ChatModel,
  type ChatPart,
  type ChatProvider,
  type ChatSessionDetails,
  type ChatSessionInfo,
  type ChatSessionState,
  type HubFeature,
  type OpenCodeStatus,
} from "@chromanche/shared";

/**
 * Side-panel state as a pure reducer, so the chat logic is testable in node
 * without a DOM or chrome.* APIs.
 */

export type ConnStatus = "unknown" | "connecting" | "open" | "authed" | "closed" | "badToken";

type LiveBuffer = { sessionId: string; createdAt: number; parts: Record<number, string> };

export interface PanelState {
  connection: ConnStatus;
  sessions: ChatSessionInfo[];
  /** null until the hub answered the first listing. */
  opencode: OpenCodeStatus | null;
  /** What the hub supports (chat.hubInfo): [] for a hub too old to say; null until it answered. */
  features: string[] | null;
  selectedId: string | null;
  /** Per session: the transcript as OpenCode last reported it. */
  messages: Record<string, ChatMessage[]>;
  /** Text streamed so far, per assistant message and text part. */
  live: Record<string, LiveBuffer>;
  /** Reasoning streamed so far, likewise. */
  liveReasoning: Record<string, LiveBuffer>;
  /** Per session: its model, and the questions and permission requests it waits on. */
  details: Record<string, ChatSessionDetails>;
  /** Messages the panel sent that the transcript doesn't show yet. */
  pending: Record<string, ChatMessage[]>;
  /** Replies that arrived for sessions other than the selected one. */
  unseen: Record<string, number>;
}

export type PanelAction =
  | { type: "connection"; status: ConnStatus }
  | { type: "features"; features: string[] }
  | { type: "sessions"; sessions: ChatSessionInfo[]; opencode: OpenCodeStatus; preferredId?: string | null }
  | { type: "select"; sessionId: string | null }
  | { type: "messages"; sessionId: string; messages: ChatMessage[] }
  | { type: "details"; sessionId: string; details: ChatSessionDetails }
  | { type: "delta"; sessionId: string; messageId: string; ordinal: number; delta: string; at: number }
  | { type: "reasoning"; sessionId: string; messageId: string; ordinal: number; delta: string; at: number }
  | { type: "sent"; message: ChatMessage };

export const initialPanelState: PanelState = {
  connection: "unknown",
  sessions: [],
  opencode: null,
  features: null,
  selectedId: null,
  messages: {},
  live: {},
  liveReasoning: {},
  details: {},
  pending: {},
  unseen: {},
};

export function hasFeature(state: PanelState, feature: HubFeature): boolean {
  return state.features?.includes(feature) ?? false;
}

export function toConnStatus(raw: unknown): ConnStatus {
  return raw === "connecting" || raw === "open" || raw === "authed" || raw === "closed" || raw === "badToken"
    ? raw
    : "unknown";
}

/**
 * Which session to show: the preferred one if it's still listed, else a busy
 * OpenCode session, else the most recently active OpenCode session, else any.
 */
export function pickDefaultSession(sessions: ChatSessionInfo[], preferredId?: string | null): string | null {
  if (preferredId && sessions.some((s) => s.sessionId === preferredId)) return preferredId;
  const chat = sessions.filter((s) => s.kind === "opencode");
  const busy = chat.find((s) => s.state === "busy" || s.state === "waiting" || s.state === "retrying");
  if (busy) return busy.sessionId;
  const recent = [...chat].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return recent?.sessionId ?? sessions[0]?.sessionId ?? null;
}

function pick<T>(rec: Record<string, T>, keep: (key: string, value: T) => boolean): Record<string, T> {
  return Object.fromEntries(Object.entries(rec).filter(([k, v]) => keep(k, v))) as Record<string, T>;
}

export function reduce(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case "connection":
      return { ...state, connection: action.status };

    case "features":
      return { ...state, features: action.features };

    case "sessions": {
      const ids = new Set(action.sessions.map((s) => s.sessionId));
      const selectedId =
        state.selectedId && ids.has(state.selectedId)
          ? state.selectedId
          : pickDefaultSession(action.sessions, action.preferredId ?? state.selectedId);
      return {
        ...state,
        sessions: action.sessions,
        opencode: action.opencode,
        selectedId,
        messages: pick(state.messages, (id) => ids.has(id)),
        live: pick(state.live, (_id, l) => ids.has(l.sessionId)),
        liveReasoning: pick(state.liveReasoning, (_id, l) => ids.has(l.sessionId)),
        details: pick(state.details, (id) => ids.has(id)),
        pending: pick(state.pending, (id) => ids.has(id)),
        unseen: pick(state.unseen, (id) => ids.has(id)),
      };
    }

    case "select": {
      const unseen = { ...state.unseen };
      if (action.sessionId) delete unseen[action.sessionId];
      return { ...state, selectedId: action.sessionId, unseen };
    }

    case "messages": {
      const { sessionId, messages } = action;
      const ids = new Set(messages.map((m) => m.messageId));
      const finished = new Set(messages.filter((m) => !m.streaming).map((m) => m.messageId));
      const pending = (state.pending[sessionId] ?? []).filter((m) => !ids.has(m.messageId));
      return {
        ...state,
        messages: { ...state.messages, [sessionId]: messages },
        live: pick(state.live, (id) => !finished.has(id)),
        liveReasoning: pick(state.liveReasoning, (id) => !finished.has(id)),
        pending: { ...state.pending, [sessionId]: pending },
      };
    }

    case "details":
      return { ...state, details: { ...state.details, [action.sessionId]: action.details } };

    case "delta":
    case "reasoning": {
      const key = action.type === "delta" ? "live" : "liveReasoning";
      const buffers = state[key];
      const prev = buffers[action.messageId];
      const parts = { ...(prev?.parts ?? {}) };
      parts[action.ordinal] = (parts[action.ordinal] ?? "") + action.delta;
      const known =
        !!state.live[action.messageId] ||
        !!state.liveReasoning[action.messageId] ||
        (state.messages[action.sessionId] ?? []).some((m) => m.messageId === action.messageId);
      const unseen = { ...state.unseen };
      if (!known && action.sessionId !== state.selectedId) unseen[action.sessionId] = (unseen[action.sessionId] ?? 0) + 1;
      return {
        ...state,
        [key]: { ...buffers, [action.messageId]: { sessionId: action.sessionId, createdAt: prev?.createdAt ?? action.at, parts } },
        unseen,
      };
    }

    case "sent": {
      const list = state.pending[action.message.sessionId] ?? [];
      return { ...state, pending: { ...state.pending, [action.message.sessionId]: [...list, action.message] } };
    }
  }
}

/**
 * Fold the newest few messages (what a live update fetches) into the
 * transcript on screen: they replace their older copies and are appended;
 * shown messages after the first overlap that OpenCode no longer reports
 * (e.g. after a revert) are dropped; earlier ones are kept. Returns null when
 * the two don't overlap — messages may be missing in between, so the whole
 * window has to be fetched again.
 */
export function mergeTranscript(shown: ChatMessage[], newest: ChatMessage[]): ChatMessage[] | null {
  const ids = new Set(newest.map((m) => m.messageId));
  const overlap = shown.findIndex((m) => ids.has(m.messageId));
  if (overlap < 0) return null;
  return [...shown.slice(0, overlap), ...newest];
}

function segments(parts: Record<number, string>): string[] {
  return Object.keys(parts)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => parts[k]!);
}

function liveText(parts: Record<number, string>): string {
  return segments(parts)
    .map((t) => t.trim())
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Streamed text or reasoning folded into a step's parts: the n-th streamed
 * segment of a kind goes to the n-th part of that kind (when it's longer than
 * what the transcript has), extra ones are appended.
 */
function withLive(parts: ChatPart[], kind: "text" | "reasoning", live: LiveBuffer | undefined): ChatPart[] {
  if (!live) return parts;
  const out = [...parts];
  const slots = out.flatMap((p, i) => (p.type === kind ? [i] : []));
  segments(live.parts).forEach((text, n) => {
    const at = slots[n];
    if (at === undefined) {
      out.push(kind === "reasoning" ? { type: "reasoning", text, streaming: true } : { type: "text", text });
      return;
    }
    const p = out[at] as Extract<ChatPart, { type: "text" | "reasoning" }>;
    if (text.length > p.text.length) out[at] = p.type === "reasoning" ? { ...p, text, streaming: true } : { ...p, text };
  });
  return out;
}

/** The transcript to draw: OpenCode's, with streamed text and reasoning, and not-yet-confirmed sends merged in. */
export function visibleMessages(state: PanelState, sessionId: string): ChatMessage[] {
  const base = state.messages[sessionId] ?? [];
  const shown = base.map((m) => {
    if (!m.streaming) return m;
    const live = state.live[m.messageId];
    const reasoning = state.liveReasoning[m.messageId];
    let out = m;
    if (live) {
      const text = liveText(live.parts);
      if (text.length > m.text.length) out = { ...out, text, activity: false };
    }
    if (m.parts && (live || reasoning)) out = { ...out, parts: withLive(withLive(m.parts, "reasoning", reasoning), "text", live) };
    return out;
  });
  const ids = new Set(base.map((m) => m.messageId));
  const extra: ChatMessage[] = [...(state.pending[sessionId] ?? []).filter((m) => !ids.has(m.messageId))];
  const liveOnly = new Set(
    [...Object.entries(state.live), ...Object.entries(state.liveReasoning)]
      .filter(([messageId, l]) => l.sessionId === sessionId && !ids.has(messageId))
      .map(([messageId]) => messageId),
  );
  for (const messageId of liveOnly) {
    const live = state.live[messageId];
    const reasoning = state.liveReasoning[messageId];
    const msg: ChatMessage = {
      messageId,
      sessionId,
      role: "assistant",
      text: live ? liveText(live.parts) : "",
      createdAt: Math.min(live?.createdAt ?? Infinity, reasoning?.createdAt ?? Infinity),
      streaming: true,
    };
    if (reasoning) msg.parts = withLive(withLive([], "reasoning", reasoning), "text", live);
    extra.push(msg);
  }
  return [...shown, ...extra.sort((a, b) => a.createdAt - b.createdAt)];
}

export function selectedSession(state: PanelState): ChatSessionInfo | undefined {
  return state.sessions.find((s) => s.sessionId === state.selectedId);
}

/** Only OpenCode sessions can be chatted with. */
export function canSend(state: PanelState): boolean {
  const s = selectedSession(state);
  return state.connection === "authed" && s?.kind === "opencode" && state.opencode?.state === "ok";
}

const STATE_LABELS: Record<ChatSessionState, string> = {
  idle: "idle",
  busy: "working…",
  retrying: "retrying…",
  waiting: "waiting for you",
  unsupported: "browser only",
};

export function stateLabel(state: ChatSessionState): string {
  return STATE_LABELS[state];
}

/** "Fix the cart page — working… · 1 new" */
export function sessionOptionLabel(s: ChatSessionInfo, unseen = 0): string {
  const extras = [stateLabel(s.state)];
  if (unseen > 0) extras.push(`${unseen} new`);
  return `${s.title} — ${extras.join(" · ")}`;
}

export interface SessionGroup {
  label: string;
  sessions: ChatSessionInfo[];
}

/** OpenCode sessions grouped by folder, then the other agents. */
export function groupSessions(sessions: ChatSessionInfo[]): SessionGroup[] {
  const groups: SessionGroup[] = [];
  const byFolder = new Map<string, ChatSessionInfo[]>();
  for (const s of sessions.filter((x) => x.kind === "opencode")) {
    const key = s.directory ?? "";
    byFolder.set(key, [...(byFolder.get(key) ?? []), s]);
  }
  for (const [dir, list] of [...byFolder.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    groups.push({ label: `OpenCode · ${folderName(dir) ?? "sessions"}`, sessions: list });
  }
  const others = sessions.filter((x) => x.kind === "agent");
  if (others.length) groups.push({ label: "Other agents (browser only)", sessions: others });
  return groups;
}

export function connectionLabel(status: ConnStatus): string {
  switch (status) {
    case "authed":
      return "Connected";
    case "connecting":
    case "open":
      return "Connecting…";
    case "badToken":
      return "Pairing failed";
    case "closed":
      return "Not connected";
    default:
      return "Starting…";
  }
}

export interface Banner {
  tone: "info" | "ok" | "busy" | "warn";
  text: string;
  action?: { id: "stop" | "open-settings"; label: string };
}

/** What the banner above the transcript says for the current state. */
export function bannerFor(state: PanelState): Banner | null {
  if (state.connection === "badToken") {
    return {
      tone: "warn",
      text: "The MCP server rejected this extension's token. Check the pairing in Settings.",
      action: { id: "open-settings", label: "Open settings" },
    };
  }
  if (state.connection !== "authed") {
    return {
      tone: "warn",
      text: "Not connected to the Chromanche MCP server. Start an agent that has Chromanche registered (OpenCode, Claude Code, Codex…) — it starts the server.",
    };
  }
  const oc = state.opencode;
  const s = selectedSession(state);
  if (s?.kind === "agent") {
    return {
      tone: "info",
      text: `Chat works with OpenCode sessions only. ${s.title} is connected and can drive this browser — talk to it in its own window.`,
    };
  }
  if (oc && oc.state !== "ok") {
    return {
      tone: "warn",
      text: `Chat needs OpenCode: ${oc.message ?? "its local service isn't reachable."} Browser control keeps working for every connected agent.`,
    };
  }
  if (!s) {
    if (!oc) return null;
    return oc.directories.length === 0
      ? { tone: "info", text: "No OpenCode session has Chromanche connected yet. Start OpenCode in a project and its sessions show up here." }
      : { tone: "info", text: "No OpenCode sessions here yet — click ＋ to start one." };
  }
  switch (s.state) {
    case "busy":
      return { tone: "busy", text: "OpenCode is working… Messages you send now are added to the running task.", action: { id: "stop", label: "Stop" } };
    case "retrying":
      return { tone: "busy", text: "OpenCode is retrying a failed model call…", action: { id: "stop", label: "Stop" } };
    case "waiting": {
      const d = state.details[s.sessionId];
      if (d && (d.forms.length > 0 || d.permissions.length > 0)) {
        return { tone: "warn", text: "OpenCode is waiting for your answer — see below." };
      }
      return { tone: "warn", text: "OpenCode is waiting for you to answer it in OpenCode." };
    }
    default:
      return null;
  }
}

/* ---------------- model picker ---------------- */

export interface ModelGroup {
  provider: string;
  models: ChatModel[];
}

/**
 * Models matching every word of `query` (in their name, id or provider),
 * grouped by provider, at most `limit` of them.
 */
export function filterModels(models: ChatModel[], providers: ChatProvider[], query: string, limit = 80): { groups: ModelGroup[]; more: number } {
  const names = new Map(providers.map((p) => [p.providerId, p.name] as const));
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = models.filter((m) => {
    const hay = `${m.name} ${m.modelId} ${names.get(m.providerId) ?? m.providerId}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const groups: ModelGroup[] = [];
  for (const m of matches.slice(0, limit)) {
    const provider = names.get(m.providerId) ?? m.providerId;
    const g = groups.at(-1);
    if (g && g.provider === provider) g.models.push(m);
    else groups.push({ provider, models: [m] });
  }
  return { groups, more: Math.max(0, matches.length - limit) };
}

/** "Claude Opus 5.5 (EU) · max", or the model id until its name is known. */
export function modelLabel(details: ChatSessionDetails | undefined): string {
  const m = details?.model;
  if (!m) return "Model";
  const name = details.modelName ?? m.modelId;
  return m.variant ? `${name} · ${m.variant}` : name;
}
