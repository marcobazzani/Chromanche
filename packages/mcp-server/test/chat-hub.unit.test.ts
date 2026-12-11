import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatAgentSessionInfoSchema,
  ChatReplyResultSchema,
  ChatSessionInfoSchema,
  ChatWaitResultSchema,
  ServerEventSchema,
  type ServerEvent,
} from "@chromanche/shared";
import { ChatHub, deriveTitle } from "../src/chat-hub.js";

const flush = () => new Promise<void>((r) => queueMicrotask(r));

function newHub(opts: ConstructorParameters<typeof ChatHub>[0] = {}) {
  const hub = new ChatHub({ sweepIntervalMs: 0, ...opts });
  const events: ServerEvent[] = [];
  hub.onEvent((ev) => events.push(ev));
  return { hub, events };
}

function sessionsEvents(events: ServerEvent[]) {
  return events.filter((e): e is Extract<ServerEvent, { event: "chat.sessions" }> => e.event === "chat.sessions");
}
function messageEvents(events: ServerEvent[]) {
  return events.filter((e): e is Extract<ServerEvent, { event: "chat.message" }> => e.event === "chat.message");
}

describe("ChatHub: MCP sessions", () => {
  let hub: ChatHub;
  let events: ServerEvent[];
  beforeEach(() => ({ hub, events } = newHub()));
  afterEach(() => hub.close());

  it("lists a connected MCP session, labelled by client name and folder once initialize ran", async () => {
    const a = hub.connect({ sessionId: "mcp-a", cwd: "/Users/me/projects/shop", pid: 4242 });
    expect(hub.listSessions()).toEqual([
      expect.objectContaining({ sessionId: "mcp-a", kind: "mcp", state: "idle", title: "Agent · shop", cwd: "/Users/me/projects/shop", pid: 4242 }),
    ]);
    a.setClientInfo({ name: "claude-code", version: "2.1.0" });
    const [s] = hub.listSessions();
    expect(s).toMatchObject({ title: "Claude Code · shop", clientName: "claude-code", clientVersion: "2.1.0" });
    expect(ChatSessionInfoSchema.parse(s)).toEqual(s);

    await flush();
    const last = sessionsEvents(events).at(-1)!;
    expect(ServerEventSchema.parse(last)).toEqual(last);
    expect(last.data.sessions[0]!.title).toBe("Claude Code · shop");
  });

  it("mints an id for proxies that don't send one and never reuses a + New chat's id", () => {
    const anon = hub.connect({});
    expect(anon.sessionId).toMatch(/^mcp-[0-9a-f]{12}$/);
    const web = hub.createSession();
    const squatter = hub.connect({ sessionId: web.sessionId });
    expect(squatter.sessionId).not.toBe(web.sessionId);
    expect(hub.connect({ sessionId: "bad id with spaces" }).sessionId).toMatch(/^mcp-/);
  });

  it("queues messages typed while the agent isn't listening; chat_wait hands them out and marks them delivered", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const sent = hub.sendUserMessage("mcp-a", "summarize my open tabs");
    expect(sent.message).toMatchObject({ role: "user", status: "queued", seq: 1 });
    expect(sent.session).toMatchObject({ state: "idle", queuedCount: 1 });

    const r = await a.wait({ timeoutMs: 5_000 });
    expect(ChatWaitResultSchema.parse(r)).toEqual(r);
    expect(r).toMatchObject({ ok: true, sessionId: "mcp-a", timedOut: false, lastSeq: 1 });
    expect(r.messages).toEqual([expect.objectContaining({ text: "summarize my open tabs", status: "delivered" })]);
    expect(hub.listSessions()[0]).toMatchObject({ state: "busy", queuedCount: 0 });

    // The side panel learns the message was picked up.
    const delivered = messageEvents(events).filter((e) => e.data.message.messageId === sent.message.messageId);
    expect(delivered.map((e) => e.data.message.status)).toEqual(["queued", "delivered"]);
  });

  it("chat_wait blocks until the user sends a message (state: listening)", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const pending = a.wait({ timeoutMs: 5_000 });
    expect(hub.listSessions()[0]!.state).toBe("listening");

    const sent = hub.sendUserMessage("mcp-a", "hello agent");
    // Delivered synchronously: the side panel sees it as delivered right away.
    expect(sent.message.status).toBe("delivered");
    const r = await pending;
    expect(r.timedOut).toBe(false);
    expect(r.messages.map((m) => m.text)).toEqual(["hello agent"]);
    expect(hub.listSessions()[0]!.state).toBe("busy");
  });

  it("chat_reply posts to the side panel; done=false keeps the session busy, done=true ends the turn", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    hub.sendUserMessage("mcp-a", "do the thing");
    await a.wait({ timeoutMs: 0 });

    const interim = a.reply({ text: "Working on it…", done: false });
    expect(ChatReplyResultSchema.parse(interim)).toEqual(interim);
    expect(hub.listSessions()[0]!.state).toBe("busy");

    hub.sendUserMessage("mcp-a", "also check the footer");
    const final = a.reply({ text: "Done.", done: true });
    expect(final).toMatchObject({ ok: true, sessionId: "mcp-a", queuedUserCount: 1 });
    expect(hub.listSessions()[0]!.state).toBe("idle");

    const { messages } = hub.getMessages("mcp-a");
    expect(messages.map((m) => [m.role, m.text, m.interim ?? false])).toEqual([
      ["user", "do the thing", false],
      ["assistant", "Working on it…", true],
      ["user", "also check the footer", false],
      ["assistant", "Done.", false],
    ]);
    expect(messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  it("times out with {timedOut: true} and no messages", async () => {
    vi.useFakeTimers();
    try {
      const a = hub.connect({ sessionId: "mcp-a" });
      const pending = a.wait({ timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toMatchObject({ timedOut: true, messages: [], sessionId: "mcp-a" });
      expect(hub.listSessions()[0]!.state).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("timeoutMs=0 polls without blocking", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    await expect(a.wait({ timeoutMs: 0 })).resolves.toMatchObject({ timedOut: true, messages: [] });
  });

  it("a cancelled chat_wait leaves later messages queued for the next one", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const ac = new AbortController();
    const pending = a.wait({ timeoutMs: 5_000 }, ac.signal);
    ac.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(hub.listSessions()[0]!.state).toBe("idle");

    const sent = hub.sendUserMessage("mcp-a", "still there?");
    expect(sent.message.status).toBe("queued");
    const r = await a.wait({ timeoutMs: 0 });
    expect(r.messages.map((m) => m.text)).toEqual(["still there?"]);
  });

  it("the newest chat_wait wins: an older one (e.g. abandoned by a client timeout) resolves as timed out", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const stale = a.wait({ timeoutMs: 5_000 });
    const fresh = a.wait({ timeoutMs: 5_000 });
    await expect(stale).resolves.toMatchObject({ timedOut: true, messages: [] });
    hub.sendUserMessage("mcp-a", "ping");
    await expect(fresh).resolves.toMatchObject({ timedOut: false, messages: [expect.objectContaining({ text: "ping" })] });
  });

  it("afterSeq re-reads messages that were already handed out (at-least-once)", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    hub.sendUserMessage("mcp-a", "first");
    const r1 = await a.wait({ timeoutMs: 0 });
    expect(r1.messages.map((m) => m.text)).toEqual(["first"]);
    // The agent never saw r1 (say its client dropped the response): resume from 0.
    const again = await a.wait({ afterSeq: 0, timeoutMs: 0 });
    expect(again.messages.map((m) => m.text)).toEqual(["first"]);
    // Resuming from lastSeq yields nothing new.
    await expect(a.wait({ afterSeq: r1.lastSeq, timeoutMs: 0 })).resolves.toMatchObject({ timedOut: true, messages: [] });
  });

  it("an agent can't read or answer another agent's session", async () => {
    hub.connect({ sessionId: "mcp-a" });
    const b = hub.connect({ sessionId: "mcp-b" });
    await expect(b.wait({ sessionId: "mcp-a", timeoutMs: 0 })).rejects.toThrow(/belongs to another agent/);
    expect(() => b.reply({ sessionId: "mcp-a", text: "hi", done: true })).toThrow(/belongs to another agent/);
    await expect(b.wait({ sessionId: "nope", timeoutMs: 0 })).rejects.toThrow(/unknown chat session/);
  });

  it("chat_list_sessions marks the caller's current session with isSelf", () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    hub.connect({ sessionId: "mcp-b" });
    const list = a.listSessions();
    expect(list.map((s) => [s.sessionId, s.isSelf])).toEqual([["mcp-a", true], ["mcp-b", false]]);
    for (const s of list) expect(ChatAgentSessionInfoSchema.parse(s)).toEqual(s);
  });

  it("on disconnect: the pending chat_wait fails, the session shows disconnected and refuses new messages", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const pending = a.wait({ timeoutMs: 5_000 });
    a.disconnect();
    await expect(pending).rejects.toThrow(/disconnected/);
    expect(hub.listSessions()).toEqual([]);
    expect(hub.listSessions({ includeDisconnected: true })[0]!.state).toBe("disconnected");
    expect(() => hub.sendUserMessage("mcp-a", "hello?")).toThrow(/ended/);
    await expect(a.wait({ timeoutMs: 0 })).rejects.toThrow(/no longer attached/);
  });

  it("a reconnect with the same sessionId revives the session and keeps its transcript", async () => {
    const a = hub.connect({ sessionId: "mcp-a", cwd: "/w/app" });
    hub.sendUserMessage("mcp-a", "one");
    await a.wait({ timeoutMs: 0 });
    a.disconnect();

    const again = hub.connect({ sessionId: "mcp-a" });
    expect(hub.listSessions()[0]).toMatchObject({ sessionId: "mcp-a", state: "idle", messageCount: 1, cwd: "/w/app" });
    hub.sendUserMessage("mcp-a", "two");
    await expect(again.wait({ timeoutMs: 0 })).resolves.toMatchObject({ messages: [expect.objectContaining({ text: "two", seq: 2 })] });
  });

  it("a second live connection with the same sessionId replaces the first", async () => {
    const first = hub.connect({ sessionId: "mcp-a" });
    const pending = first.wait({ timeoutMs: 5_000 });
    const second = hub.connect({ sessionId: "mcp-a" });
    await expect(pending).rejects.toThrow(/replaced/);
    expect(() => first.reply({ text: "x", done: true })).toThrow(/no longer attached/);
    // A late disconnect from the replaced handle must not take the new one down.
    first.disconnect();
    expect(hub.listSessions()[0]!.state).toBe("idle");
    expect(second.reply({ text: "still here", done: true }).ok).toBe(true);
  });

  it("sweep() drops sessions that stayed disconnected past the TTL", () => {
    let t = 1_000;
    const { hub: h } = newHub({ now: () => t, disconnectedTtlMs: 60_000 });
    try {
      h.connect({ sessionId: "mcp-a" }).disconnect();
      t += 59_000;
      h.sweep();
      expect(h.listSessions({ includeDisconnected: true })).toHaveLength(1);
      t += 2_000;
      h.sweep();
      expect(h.listSessions({ includeDisconnected: true })).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("deleting a live agent's session is refused; a disconnected one can be removed", () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    expect(() => hub.deleteSession("mcp-a")).toThrow(/connected agent/);
    a.disconnect();
    hub.deleteSession("mcp-a");
    expect(hub.listSessions({ includeDisconnected: true })).toEqual([]);
  });

  it("caps the transcript per session, dropping the oldest messages", () => {
    const { hub: h } = newHub({ maxMessagesPerSession: 3 });
    try {
      h.connect({ sessionId: "mcp-a" });
      for (const text of ["1", "2", "3", "4", "5"]) h.sendUserMessage("mcp-a", text);
      expect(h.getMessages("mcp-a").messages.map((m) => m.text)).toEqual(["3", "4", "5"]);
    } finally {
      h.close();
    }
  });

  it("coalesces state changes made in one tick into a single chat.sessions event", async () => {
    hub.connect({ sessionId: "mcp-a" });
    hub.connect({ sessionId: "mcp-b" });
    hub.createSession();
    expect(sessionsEvents(events)).toHaveLength(0);
    await flush();
    expect(sessionsEvents(events)).toHaveLength(1);
    expect(sessionsEvents(events)[0]!.data.sessions).toHaveLength(3);
  });

  it("close() fails pending waits and stops emitting", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const pending = a.wait({ timeoutMs: 5_000 });
    hub.close();
    await expect(pending).rejects.toThrow(/shutting down/);
    expect(() => hub.createSession()).toThrow(/shutting down/);
  });
});

describe("ChatHub: + New chats from the side panel", () => {
  let hub: ChatHub;
  let events: ServerEvent[];
  beforeEach(() => ({ hub, events } = newHub()));
  afterEach(() => hub.close());

  it("a new chat waits for an agent; its first message becomes its title", () => {
    const s = hub.createSession();
    expect(s).toMatchObject({ kind: "browser", state: "waiting_for_agent", title: "New chat", sessionId: expect.stringMatching(/^web-/) });
    const sent = hub.sendUserMessage(s.sessionId, "Compare the prices on these two tabs\nand pick the cheaper one");
    expect(sent.message.status).toBe("queued");
    expect(sent.session).toMatchObject({ title: "Compare the prices on these two tabs", queuedCount: 1 });
    expect(hub.createSession({ title: "  Bug triage  " }).title).toBe("Bug triage");
  });

  it('chat_wait with "next_unclaimed" attaches the oldest unclaimed chat and delivers its queue', async () => {
    const a = hub.connect({ sessionId: "mcp-a", cwd: "/w/shop" });
    a.setClientInfo({ name: "opencode" });
    const first = hub.createSession();
    hub.createSession();
    hub.sendUserMessage(first.sessionId, "hi");

    const r = await a.wait({ sessionId: "next_unclaimed", timeoutMs: 1_000 });
    expect(r).toMatchObject({ sessionId: first.sessionId, timedOut: false, messages: [expect.objectContaining({ text: "hi" })] });

    const info = hub.listSessions().find((s) => s.sessionId === first.sessionId)!;
    expect(info).toMatchObject({ state: "busy", clientName: "opencode", cwd: "/w/shop" });
    // The transcript records who joined.
    expect(hub.getMessages(first.sessionId).messages.map((m) => [m.role, m.text])).toContainEqual([
      "system",
      "OpenCode · shop joined this chat.",
    ]);
    // Replies without a sessionId go to the attached chat; isSelf follows it.
    expect(a.reply({ text: "hello!", done: true }).sessionId).toBe(first.sessionId);
    expect(a.listSessions().find((s) => s.isSelf)!.sessionId).toBe(first.sessionId);
  });

  it('"next_unclaimed" with no chat yet waits for one; "+ New" attaches it immediately', async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const pending = a.wait({ sessionId: "next_unclaimed", timeoutMs: 5_000 });
    await flush();
    const s = hub.createSession();
    // Attached synchronously: the panel can show the agent right away.
    expect(hub.listSessions().find((x) => x.sessionId === s.sessionId)!.state).not.toBe("waiting_for_agent");
    await flush();
    expect(hub.listSessions().find((x) => x.sessionId === s.sessionId)!.state).toBe("listening");
    hub.sendUserMessage(s.sessionId, "go");
    await expect(pending).resolves.toMatchObject({ sessionId: s.sessionId, messages: [expect.objectContaining({ text: "go" })] });
  });

  it('"next_unclaimed" times out as {sessionId: "next_unclaimed", timedOut: true}', async () => {
    vi.useFakeTimers();
    try {
      const a = hub.connect({ sessionId: "mcp-a" });
      const pending = a.wait({ sessionId: "next_unclaimed", timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toEqual({ ok: true, sessionId: "next_unclaimed", timedOut: true, messages: [], lastSeq: 0 });
      // And a "+ New" made afterwards isn't grabbed by the expired wait.
      const s = hub.createSession();
      expect(hub.listSessions().find((x) => x.sessionId === s.sessionId)!.state).toBe("waiting_for_agent");
    } finally {
      vi.useRealTimers();
    }
  });

  it("only one agent can be attached to a chat", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const b = hub.connect({ sessionId: "mcp-b" });
    const s = hub.createSession();
    await a.wait({ sessionId: s.sessionId, timeoutMs: 0 });
    await expect(b.wait({ sessionId: s.sessionId, timeoutMs: 0 })).rejects.toThrow(/attached to another agent/);
  });

  it("switching to another session detaches the agent from the chat it was in", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const s = hub.createSession();
    await a.wait({ sessionId: s.sessionId, timeoutMs: 0 });
    await a.wait({ sessionId: "mcp-a", timeoutMs: 0 });
    expect(hub.listSessions().find((x) => x.sessionId === s.sessionId)!.state).toBe("waiting_for_agent");
    expect(hub.getMessages(s.sessionId).messages.at(-1)).toMatchObject({ role: "system", text: "Agent left this chat." });
  });

  it("when the attached agent disconnects the chat waits for a new one, transcript intact", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const s = hub.createSession();
    hub.sendUserMessage(s.sessionId, "q1");
    await a.wait({ sessionId: s.sessionId, timeoutMs: 0 });
    a.disconnect();
    const info = hub.listSessions().find((x) => x.sessionId === s.sessionId)!;
    expect(info.state).toBe("waiting_for_agent");
    expect(info.clientName).toBeUndefined();
    expect(hub.getMessages(s.sessionId).messages.at(-1)).toMatchObject({ role: "system", text: "Agent disconnected." });
    // Another agent can pick it up.
    const b = hub.connect({ sessionId: "mcp-b" });
    hub.sendUserMessage(s.sessionId, "q2");
    await expect(b.wait({ sessionId: "next_unclaimed", timeoutMs: 0 })).resolves.toMatchObject({
      sessionId: s.sessionId,
      messages: [expect.objectContaining({ text: "q2" })],
    });
  });

  it("closing a chat in the side panel fails the attached agent's chat_wait", async () => {
    const a = hub.connect({ sessionId: "mcp-a" });
    const s = hub.createSession();
    await a.wait({ sessionId: s.sessionId, timeoutMs: 0 });
    const pending = a.wait({ timeoutMs: 5_000 });
    hub.deleteSession(s.sessionId);
    await expect(pending).rejects.toThrow(/closed this chat/);
    // The agent falls back to its own session.
    expect(a.reply({ text: "ok", done: true }).sessionId).toBe("mcp-a");
  });

  it("limits how many + New chats can be open", () => {
    const { hub: h } = newHub({ maxBrowserSessions: 2 });
    try {
      h.createSession();
      h.createSession();
      expect(() => h.createSession()).toThrow(/too many open chats/);
    } finally {
      h.close();
    }
  });

  it("every emitted event matches the wire schema", async () => {
    const a = hub.connect({ sessionId: "mcp-a", cwd: "/w/x", pid: 7 });
    a.setClientInfo({ name: "claude-code", version: "1" });
    const s = hub.createSession();
    hub.sendUserMessage(s.sessionId, "hello");
    await a.wait({ sessionId: "next_unclaimed", timeoutMs: 0 });
    a.reply({ text: "hi", done: false });
    a.reply({ text: "done", done: true });
    await flush();
    expect(events.length).toBeGreaterThan(3);
    for (const ev of events) expect(ServerEventSchema.parse(ev)).toEqual(ev);
  });
});

describe("chat-hub helpers", () => {
  it("deriveTitle uses the first non-empty line, truncated", () => {
    expect(deriveTitle("\n  Find flights to Rome \nthanks")).toBe("Find flights to Rome");
    expect(deriveTitle("x".repeat(60))).toBe(`${"x".repeat(47)}…`);
    expect(deriveTitle("   \n ")).toBeUndefined();
  });
});
