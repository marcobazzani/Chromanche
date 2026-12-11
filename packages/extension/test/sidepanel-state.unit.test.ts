import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatSessionInfo } from "@chromanche/shared";
import {
  bannerFor,
  canSend,
  chatCommands,
  connectionLabel,
  initialPanelState,
  pickDefaultSession,
  reduce,
  sessionOptionLabel,
  toConnStatus,
  upsertMessages,
  type PanelState,
} from "../src/sidepanel/state.js";

function session(over: Partial<ChatSessionInfo> & { sessionId: string }): ChatSessionInfo {
  return {
    title: "Claude Code · shop",
    kind: "mcp",
    state: "idle",
    connectedAt: 1,
    lastActivityAt: 1,
    queuedCount: 0,
    messageCount: 0,
    ...over,
  };
}

function msg(over: Partial<ChatMessage> & { messageId: string; seq: number }): ChatMessage {
  return { sessionId: "mcp-a", role: "user", text: "hi", createdAt: 1, ...over };
}

const authed = (over: Partial<PanelState> = {}): PanelState => ({ ...initialPanelState, connection: "authed", ...over });

describe("side panel reducer", () => {
  it("selects the listening session by default, else the most recently active live one", () => {
    const a = session({ sessionId: "a", lastActivityAt: 10 });
    const b = session({ sessionId: "b", lastActivityAt: 20 });
    const c = session({ sessionId: "c", state: "listening", lastActivityAt: 5 });
    const ended = session({ sessionId: "z", state: "disconnected", lastActivityAt: 99 });
    expect(pickDefaultSession([a, b, ended])).toBe("b");
    expect(pickDefaultSession([a, b, c])).toBe("c");
    expect(pickDefaultSession([a, b], "a")).toBe("a");
    expect(pickDefaultSession([a, b], "gone")).toBe("b");
    expect(pickDefaultSession([ended])).toBe("z");
    expect(pickDefaultSession([])).toBeNull();
  });

  it("keeps the selection across session updates and honours the remembered one on first load", () => {
    const a = session({ sessionId: "a" });
    const b = session({ sessionId: "b", lastActivityAt: 50 });
    let s = reduce(authed(), { type: "sessions", sessions: [a, b], preferredId: "a" });
    expect(s.selectedId).toBe("a");
    s = reduce(s, { type: "sessions", sessions: [a, { ...b, state: "listening" }] });
    expect(s.selectedId).toBe("a");
  });

  it("falls back to another session when the selected one disappears, and forgets its messages", () => {
    const a = session({ sessionId: "a" });
    const b = session({ sessionId: "b" });
    let s = reduce(authed(), { type: "sessions", sessions: [a, b], preferredId: "a" });
    s = reduce(s, { type: "messages", sessionId: "a", messages: [msg({ messageId: "m1", seq: 1, sessionId: "a" })] });
    s = reduce(s, { type: "sessions", sessions: [b] });
    expect(s.selectedId).toBe("b");
    expect(s.messages.a).toBeUndefined();
  });

  it("upserts messages by id (queued → delivered) and keeps them ordered by seq", () => {
    const queued = msg({ messageId: "m1", seq: 1, status: "queued" });
    const reply = msg({ messageId: "m2", seq: 2, role: "assistant", text: "hello" });
    const merged = upsertMessages([reply], [queued]);
    expect(merged.map((m) => m.messageId)).toEqual(["m1", "m2"]);
    const delivered = upsertMessages(merged, [{ ...queued, status: "delivered" }]);
    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.status).toBe("delivered");
  });

  it("a pushed message updates its session and counts unseen replies in other sessions", () => {
    const a = session({ sessionId: "a" });
    const b = session({ sessionId: "b" });
    let s = reduce(authed(), { type: "sessions", sessions: [a, b], preferredId: "a" });
    const replyB = msg({ messageId: "r1", seq: 2, sessionId: "b", role: "assistant", text: "done" });
    s = reduce(s, { type: "message", session: { ...b, state: "idle", messageCount: 2 }, message: replyB });
    expect(s.unseen.b).toBe(1);
    expect(s.sessions.find((x) => x.sessionId === "b")!.messageCount).toBe(2);
    // The same message again (e.g. after a re-fetch) doesn't count twice.
    s = reduce(s, { type: "message", session: b, message: replyB });
    expect(s.unseen.b).toBe(1);
    // A reply in the selected session isn't "unseen".
    s = reduce(s, { type: "message", session: a, message: msg({ messageId: "r2", seq: 1, sessionId: "a", role: "assistant" }) });
    expect(s.unseen.a).toBeUndefined();
    // Selecting clears the badge.
    s = reduce(s, { type: "select", sessionId: "b" });
    expect(s.unseen.b).toBeUndefined();
  });

  it("a pushed message for a brand-new session adds it", () => {
    const fresh = session({ sessionId: "web-1", kind: "browser", title: "New chat", state: "waiting_for_agent" });
    const s = reduce(authed(), { type: "message", session: fresh, message: msg({ messageId: "m", seq: 1, sessionId: "web-1" }) });
    expect(s.sessions.map((x) => x.sessionId)).toEqual(["web-1"]);
    expect(s.selectedId).toBe("web-1");
    expect(s.messages["web-1"]).toHaveLength(1);
  });

  it("removing the selected session selects another", () => {
    const a = session({ sessionId: "a" });
    const b = session({ sessionId: "b" });
    let s = reduce(authed(), { type: "sessions", sessions: [a, b], preferredId: "a" });
    s = reduce(s, { type: "removed", sessionId: "a" });
    expect(s.sessions.map((x) => x.sessionId)).toEqual(["b"]);
    expect(s.selectedId).toBe("b");
  });

  it("can only send while connected to a live session", () => {
    const a = session({ sessionId: "a" });
    const s = reduce(authed(), { type: "sessions", sessions: [a] });
    expect(canSend(s)).toBe(true);
    expect(canSend({ ...s, connection: "closed" })).toBe(false);
    expect(canSend(reduce(s, { type: "sessions", sessions: [{ ...a, state: "disconnected" }] }))).toBe(false);
    expect(canSend(authed())).toBe(false);
    // Queuing for an agent that isn't listening yet is allowed.
    expect(canSend(reduce(authed(), { type: "sessions", sessions: [session({ sessionId: "w", kind: "browser", state: "waiting_for_agent" })] }))).toBe(true);
  });
});

describe("side panel labels and banners", () => {
  it("labels sessions with their state, queue and unseen replies", () => {
    expect(sessionOptionLabel(session({ sessionId: "a", state: "listening" }))).toBe("Claude Code · shop — listening");
    expect(sessionOptionLabel(session({ sessionId: "a", queuedCount: 2 }), 1)).toBe("Claude Code · shop — not listening · 2 queued · 1 new");
    expect(sessionOptionLabel(session({ sessionId: "w", kind: "browser", title: "New chat", state: "waiting_for_agent" }))).toBe("New chat — no agent yet");
  });

  it("maps the service worker's connection status", () => {
    expect(toConnStatus("authed")).toBe("authed");
    expect(toConnStatus("weird")).toBe("unknown");
    expect(toConnStatus(undefined)).toBe("unknown");
    expect(connectionLabel("authed")).toBe("Connected");
    expect(connectionLabel("badToken")).toBe("Pairing failed");
  });

  it("explains a missing or rejected connection", () => {
    expect(bannerFor({ ...initialPanelState, connection: "closed" })).toMatchObject({ tone: "warn", text: expect.stringMatching(/Not connected/) });
    expect(bannerFor({ ...initialPanelState, connection: "badToken" })).toMatchObject({ action: { id: "open-settings" } });
    expect(bannerFor(authed())).toMatchObject({ tone: "info", text: expect.stringMatching(/No agent sessions yet/) });
  });

  it("tells the user how to start the chat loop when the agent isn't listening", () => {
    const s = reduce(authed(), { type: "sessions", sessions: [session({ sessionId: "a" })] });
    const b = bannerFor(s)!;
    expect(b.text).toMatch(/Claude Code · shop isn't listening/);
    expect(b.commands).toEqual([
      { client: "Claude Code", command: "/mcp__chromanche__chat" },
      { client: "OpenCode", command: "/chromanche:chat" },
    ]);
    expect(b.ask).toMatch(/Chromanche side panel/);
    expect(b.action).toBeUndefined();
  });

  it("shows listening / working states for the selected agent", () => {
    const listening = reduce(authed(), { type: "sessions", sessions: [session({ sessionId: "a", state: "listening" })] });
    expect(bannerFor(listening)).toMatchObject({ tone: "ok", text: expect.stringMatching(/is listening/) });
    const busy = reduce(authed(), { type: "sessions", sessions: [session({ sessionId: "a", state: "busy" })] });
    expect(bannerFor(busy)).toMatchObject({ tone: "busy", text: expect.stringMatching(/working/) });
  });

  it("a + New chat explains how an agent joins, names the agent once attached, and can be closed", () => {
    const waiting = reduce(authed(), {
      type: "sessions",
      sessions: [session({ sessionId: "web-1", kind: "browser", title: "New chat", state: "waiting_for_agent" })],
    });
    expect(bannerFor(waiting)).toMatchObject({
      commands: chatCommands("new"),
      action: { id: "close-chat" },
    });
    const attached = reduce(authed(), {
      type: "sessions",
      sessions: [session({ sessionId: "web-1", kind: "browser", title: "Bug triage", state: "listening", clientName: "opencode", cwd: "/w/api" })],
    });
    expect(bannerFor(attached)!.text).toBe("OpenCode · api is listening — messages go straight to it.");
    const idle = reduce(authed(), {
      type: "sessions",
      sessions: [session({ sessionId: "web-1", kind: "browser", title: "Bug triage", state: "idle", clientName: "opencode", cwd: "/w/api" })],
    });
    expect(bannerFor(idle)).toMatchObject({ commands: chatCommands("web-1"), action: { id: "close-chat" } });
  });

  it("an ended session can be removed", () => {
    const s = reduce(authed(), { type: "sessions", sessions: [session({ sessionId: "a", state: "disconnected" })] });
    expect(bannerFor(s)).toMatchObject({ tone: "warn", action: { id: "remove-session" } });
  });
});
