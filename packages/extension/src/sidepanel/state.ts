import {
  agentLabel,
  type ChatMessage,
  type ChatSessionInfo,
  type ChatSessionState,
} from "@chromanche/shared";

/**
 * Side-panel state as a pure reducer, so the chat logic is testable in node
 * without a DOM or chrome.* APIs.
 */

export type ConnStatus = "unknown" | "connecting" | "open" | "authed" | "closed" | "badToken";

export interface PanelState {
  connection: ConnStatus;
  sessions: ChatSessionInfo[];
  selectedId: string | null;
  /** Per session, ordered by seq, one entry per messageId. */
  messages: Record<string, ChatMessage[]>;
  /** Assistant messages that arrived for sessions other than the selected one. */
  unseen: Record<string, number>;
}

export type PanelAction =
  | { type: "connection"; status: ConnStatus }
  | { type: "sessions"; sessions: ChatSessionInfo[]; preferredId?: string | null }
  | { type: "select"; sessionId: string | null }
  | { type: "messages"; sessionId: string; messages: ChatMessage[] }
  | { type: "message"; session: ChatSessionInfo; message: ChatMessage }
  | { type: "removed"; sessionId: string };

export const initialPanelState: PanelState = {
  connection: "unknown",
  sessions: [],
  selectedId: null,
  messages: {},
  unseen: {},
};

export function toConnStatus(raw: unknown): ConnStatus {
  return raw === "connecting" || raw === "open" || raw === "authed" || raw === "closed" || raw === "badToken"
    ? raw
    : "unknown";
}

/** Merge messages by messageId (newer copy wins — e.g. queued → delivered), ordered by seq. */
export function upsertMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map(existing.map((m) => [m.messageId, m]));
  for (const m of incoming) byId.set(m.messageId, m);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Which session to show: the preferred one if it still exists, else one whose
 * agent is listening, else the most recently active live one, else any.
 */
export function pickDefaultSession(sessions: ChatSessionInfo[], preferredId?: string | null): string | null {
  if (preferredId && sessions.some((s) => s.sessionId === preferredId)) return preferredId;
  const live = sessions.filter((s) => s.state !== "disconnected");
  const listening = live.find((s) => s.state === "listening");
  if (listening) return listening.sessionId;
  const recent = [...live].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
  return recent?.sessionId ?? sessions[0]?.sessionId ?? null;
}

export function reduce(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case "connection":
      return { ...state, connection: action.status };

    case "sessions": {
      const ids = new Set(action.sessions.map((s) => s.sessionId));
      const keep = <T>(rec: Record<string, T>) =>
        Object.fromEntries(Object.entries(rec).filter(([id]) => ids.has(id))) as Record<string, T>;
      const selectedId =
        state.selectedId && ids.has(state.selectedId)
          ? state.selectedId
          : pickDefaultSession(action.sessions, action.preferredId ?? state.selectedId);
      return {
        ...state,
        sessions: action.sessions,
        selectedId,
        messages: keep(state.messages),
        unseen: keep(state.unseen),
      };
    }

    case "select": {
      const unseen = { ...state.unseen };
      if (action.sessionId) delete unseen[action.sessionId];
      return { ...state, selectedId: action.sessionId, unseen };
    }

    case "messages": {
      const current = state.messages[action.sessionId] ?? [];
      return {
        ...state,
        messages: { ...state.messages, [action.sessionId]: upsertMessages(current, action.messages) },
      };
    }

    case "message": {
      const { session, message } = action;
      const exists = state.sessions.some((s) => s.sessionId === session.sessionId);
      const sessions = exists
        ? state.sessions.map((s) => (s.sessionId === session.sessionId ? session : s))
        : [...state.sessions, session];
      const current = state.messages[session.sessionId] ?? [];
      const isNew = !current.some((m) => m.messageId === message.messageId);
      const unseen = { ...state.unseen };
      if (isNew && message.role === "assistant" && session.sessionId !== state.selectedId) {
        unseen[session.sessionId] = (unseen[session.sessionId] ?? 0) + 1;
      }
      return {
        ...state,
        sessions,
        selectedId: state.selectedId ?? session.sessionId,
        messages: { ...state.messages, [session.sessionId]: upsertMessages(current, [message]) },
        unseen,
      };
    }

    case "removed": {
      const sessions = state.sessions.filter((s) => s.sessionId !== action.sessionId);
      const messages = { ...state.messages };
      const unseen = { ...state.unseen };
      delete messages[action.sessionId];
      delete unseen[action.sessionId];
      const selectedId = state.selectedId === action.sessionId ? pickDefaultSession(sessions) : state.selectedId;
      return { ...state, sessions, messages, unseen, selectedId };
    }
  }
}

export function selectedSession(state: PanelState): ChatSessionInfo | undefined {
  return state.sessions.find((s) => s.sessionId === state.selectedId);
}

export function canSend(state: PanelState): boolean {
  const s = selectedSession(state);
  return state.connection === "authed" && !!s && s.state !== "disconnected";
}

const STATE_LABELS: Record<ChatSessionState, string> = {
  idle: "not listening",
  listening: "listening",
  busy: "working…",
  waiting_for_agent: "no agent yet",
  disconnected: "ended",
};

export function stateLabel(state: ChatSessionState): string {
  return STATE_LABELS[state];
}

/** "Claude Code · shop — listening · 2 queued" */
export function sessionOptionLabel(s: ChatSessionInfo, unseen = 0): string {
  const extras = [stateLabel(s.state)];
  if (s.queuedCount > 0) extras.push(`${s.queuedCount} queued`);
  if (unseen > 0) extras.push(`${unseen} new`);
  return `${s.title} — ${extras.join(" · ")}`;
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

export interface BannerCommand {
  client: string;
  command: string;
}

export interface Banner {
  tone: "info" | "ok" | "busy" | "warn";
  text: string;
  /** Slash commands that start the chat loop in common MCP clients. */
  commands?: BannerCommand[];
  /** A phrase that works with any agent. */
  ask?: string;
  action?: { id: "close-chat" | "remove-session" | "open-settings"; label: string };
}

/** Slash commands for the "chat" MCP prompt, assuming Chromanche is registered as "chromanche". */
export function chatCommands(arg?: string): BannerCommand[] {
  const suffix = arg ? ` ${arg}` : "";
  return [
    { client: "Claude Code", command: `/mcp__chromanche__chat${suffix}` },
    { client: "OpenCode", command: `/chromanche:chat${suffix}` },
  ];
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
      text: "Not connected to the Chromanche MCP server. Start an agent that has Chromanche registered (Claude Code, OpenCode, Codex…) — it starts the server.",
    };
  }
  const s = selectedSession(state);
  if (!s) {
    return {
      tone: "info",
      text: "No agent sessions yet. Start an MCP client with Chromanche, or click ＋ to open a chat any agent can join.",
    };
  }
  const agent = s.kind === "mcp" ? s.title : s.clientName || s.cwd ? agentLabel(s) : undefined;
  switch (s.state) {
    case "listening":
      return { tone: "ok", text: `${agent ?? "The agent"} is listening — messages go straight to it.` };
    case "busy":
      return { tone: "busy", text: `${agent ?? "The agent"} is working…` };
    case "idle":
      return {
        tone: "info",
        text: `${agent ?? "The agent"} isn't listening, so messages wait in a queue. Start the chat loop in the agent:`,
        commands: chatCommands(s.kind === "browser" ? s.sessionId : undefined),
        ask: "Listen for my messages in the Chromanche side panel.",
        ...(s.kind === "browser" ? { action: { id: "close-chat" as const, label: "Close chat" } } : {}),
      };
    case "waiting_for_agent":
      return {
        tone: "info",
        text: "No agent has joined this chat yet. Messages wait until one does. In any agent with Chromanche:",
        commands: chatCommands("new"),
        ask: "Join my new chat in the Chromanche side panel.",
        action: { id: "close-chat", label: "Close chat" },
      };
    case "disconnected":
      return {
        tone: "warn",
        text: "This agent session has ended. Its messages stay here for a while.",
        action: { id: "remove-session", label: "Remove" },
      };
  }
}
