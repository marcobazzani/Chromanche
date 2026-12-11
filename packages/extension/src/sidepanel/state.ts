import {
  folderName,
  type ChatMessage,
  type ChatSessionInfo,
  type ChatSessionState,
  type OpenCodeStatus,
} from "@chromanche/shared";

/**
 * Side-panel state as a pure reducer, so the chat logic is testable in node
 * without a DOM or chrome.* APIs.
 */

export type ConnStatus = "unknown" | "connecting" | "open" | "authed" | "closed" | "badToken";

export interface PanelState {
  connection: ConnStatus;
  sessions: ChatSessionInfo[];
  /** null until the hub answered the first listing. */
  opencode: OpenCodeStatus | null;
  selectedId: string | null;
  /** Per session: the transcript as OpenCode last reported it. */
  messages: Record<string, ChatMessage[]>;
  /** Text streamed so far, per assistant message and text part. */
  live: Record<string, { sessionId: string; createdAt: number; parts: Record<number, string> }>;
  /** Messages the panel sent that the transcript doesn't show yet. */
  pending: Record<string, ChatMessage[]>;
  /** Replies that arrived for sessions other than the selected one. */
  unseen: Record<string, number>;
}

export type PanelAction =
  | { type: "connection"; status: ConnStatus }
  | { type: "sessions"; sessions: ChatSessionInfo[]; opencode: OpenCodeStatus; preferredId?: string | null }
  | { type: "select"; sessionId: string | null }
  | { type: "messages"; sessionId: string; messages: ChatMessage[] }
  | { type: "delta"; sessionId: string; messageId: string; ordinal: number; delta: string; at: number }
  | { type: "sent"; message: ChatMessage };

export const initialPanelState: PanelState = {
  connection: "unknown",
  sessions: [],
  opencode: null,
  selectedId: null,
  messages: {},
  live: {},
  pending: {},
  unseen: {},
};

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
        pending: { ...state.pending, [sessionId]: pending },
      };
    }

    case "delta": {
      const prev = state.live[action.messageId];
      const parts = { ...(prev?.parts ?? {}) };
      parts[action.ordinal] = (parts[action.ordinal] ?? "") + action.delta;
      const known = !!prev || (state.messages[action.sessionId] ?? []).some((m) => m.messageId === action.messageId);
      const unseen = { ...state.unseen };
      if (!known && action.sessionId !== state.selectedId) unseen[action.sessionId] = (unseen[action.sessionId] ?? 0) + 1;
      return {
        ...state,
        live: { ...state.live, [action.messageId]: { sessionId: action.sessionId, createdAt: prev?.createdAt ?? action.at, parts } },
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

function liveText(parts: Record<number, string>): string {
  return Object.keys(parts)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => parts[k]!.trim())
    .filter(Boolean)
    .join("\n\n");
}

/** The transcript to draw: OpenCode's, with streamed text and not-yet-confirmed sends merged in. */
export function visibleMessages(state: PanelState, sessionId: string): ChatMessage[] {
  const base = state.messages[sessionId] ?? [];
  const shown = base.map((m) => {
    const live = state.live[m.messageId];
    if (!live || !m.streaming) return m;
    const text = liveText(live.parts);
    return text.length > m.text.length ? { ...m, text, activity: false } : m;
  });
  const ids = new Set(base.map((m) => m.messageId));
  const extra: ChatMessage[] = [...(state.pending[sessionId] ?? []).filter((m) => !ids.has(m.messageId))];
  for (const [messageId, live] of Object.entries(state.live)) {
    if (live.sessionId !== sessionId || ids.has(messageId)) continue;
    extra.push({ messageId, sessionId, role: "assistant", text: liveText(live.parts), createdAt: live.createdAt, streaming: true });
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
  waiting: "needs your approval",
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
    case "waiting":
      return { tone: "warn", text: "OpenCode is waiting for you to approve a permission request — answer it in OpenCode." };
    default:
      return null;
  }
}
