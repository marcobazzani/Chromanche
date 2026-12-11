import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { ServerEventSchema, type ServerEvent } from "@chromanche/shared";
import { BridgeServer } from "../src/bridge.js";
import type { ChatHub } from "../src/chat-hub.js";
import { startHub } from "../src/hub.js";

/**
 * Side-panel chat end-to-end over the real hub wiring (startHub — the same
 * code runLeader uses):
 *
 *   fake extension ──WS hello──────────┐ chat.* requests / chat.* events
 *                                      ├──▶ BridgeServer ── ChatHub
 *   agent A, agent B ──WS proxy hello──┘     │
 *                                            └─ buildMcpServer per proxy (tools + prompts)
 */

const TOKEN = "chat-test-token";

interface McpPeer {
  rpc<T = any>(method: string, params?: unknown): Promise<T>;
  notify(method: string, params?: unknown): void;
  callTool<T = any>(name: string, args?: Record<string, unknown>): Promise<T>;
  close(): void;
  ws: WebSocket;
}

/** An agent session as a follower proxy sees it: MCP JSON-RPC wrapped in mcp-request frames. */
async function connectAgent(
  port: number,
  identity: { sessionId: string; cwd: string; pid: number },
  clientName: string,
): Promise<McpPeer> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((r) => ws.once("open", () => r()));
  ws.send(JSON.stringify({ type: "mcp-proxy-hello", token: TOKEN, ...identity }));
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type !== "mcp-response" || frame.msg?.id === undefined) return;
    const p = pending.get(frame.msg.id);
    if (!p) return;
    pending.delete(frame.msg.id);
    if (frame.msg.error) p.reject(new Error(frame.msg.error.message));
    else p.resolve(frame.msg.result);
  });
  const peer: McpPeer = {
    ws,
    rpc: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ type: "mcp-request", msg: { jsonrpc: "2.0", id, method, params } }));
      }),
    notify: (method, params = {}) => {
      ws.send(JSON.stringify({ type: "mcp-request", msg: { jsonrpc: "2.0", method, params } }));
    },
    callTool: async (name, args = {}) => {
      const r = await peer.rpc<{ content: Array<{ type: string; text: string }>; isError?: boolean }>("tools/call", {
        name,
        arguments: args,
      });
      return JSON.parse(r.content[0]!.text);
    },
    close: () => ws.close(),
  };
  await peer.rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: clientName, version: "9.9.9" },
  });
  peer.notify("notifications/initialized");
  return peer;
}

interface FakeExtension {
  ws: WebSocket;
  events: ServerEvent[];
  call<T = any>(method: string, params?: unknown): Promise<T>;
  close(): void;
}

/** The Chrome extension's side of the socket: hello, then chat.* requests while collecting pushed events. */
async function connectExtension(bridge: BridgeServer, port: number, profile: string): Promise<FakeExtension> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const events: ServerEvent[] = [];
  const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error & { code?: number }) => void }>();
  let nextId = 1;
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === "event") {
      events.push(ServerEventSchema.parse(msg));
      return;
    }
    if (msg.method) {
      // Tool calls to the extension aren't part of these tests; answer generically.
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
    else p.resolve(msg.result);
  });
  await new Promise<void>((r) => ws.once("open", () => r()));
  ws.send(JSON.stringify({ type: "hello", token: TOKEN, profile, label: profile }));
  await vi.waitFor(() => {
    if (!bridge.listProfiles().some((p) => p.tag === profile)) throw new Error("extension not authed yet");
  });
  return {
    ws,
    events,
    call: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = `c${nextId++}`;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      }),
    close: () => ws.close(),
  };
}

const lastSessions = (ext: FakeExtension) =>
  [...ext.events].reverse().find((e): e is Extract<ServerEvent, { event: "chat.sessions" }> => e.event === "chat.sessions")
    ?.data.sessions ?? [];

describe("side-panel chat end-to-end (hub ↔ fake extension ↔ MCP agents)", () => {
  let bridge: BridgeServer;
  let hub: ChatHub;
  let port: number;
  const open: Array<{ close(): void }> = [];

  beforeEach(async () => {
    bridge = new BridgeServer({ token: TOKEN, timeoutMs: 2_000 });
    port = await bridge.listen(0);
    hub = startHub(bridge, { chat: { sweepIntervalMs: 0 } });
  });

  afterEach(async () => {
    for (const c of open.splice(0)) c.close();
    hub.close();
    await bridge.close();
  });

  it("lists connected agents by client and folder, chats both ways, and streams updates to the panel", async () => {
    const ext = await connectExtension(bridge, port, "work");
    open.push(ext);
    const agent = await connectAgent(port, { sessionId: "mcp-agent-a", cwd: "/Users/me/shop", pid: 4242 }, "claude-code");
    open.push(agent);

    // The panel sees the agent's session, labelled from its MCP clientInfo.
    await vi.waitFor(async () => {
      const { sessions } = await ext.call("chat.listSessions", {});
      expect(sessions).toEqual([
        expect.objectContaining({
          sessionId: "mcp-agent-a",
          title: "Claude Code · shop",
          clientName: "claude-code",
          cwd: "/Users/me/shop",
          pid: 4242,
          state: "idle",
        }),
      ]);
    });

    // The agent starts listening; the panel is told.
    const waiting = agent.callTool("chat_wait", { timeoutMs: 5_000 });
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "mcp-agent-a")?.state).toBe("listening"));

    // The user types in the panel; the agent's chat_wait returns it.
    const sent = await ext.call("chat.sendMessage", { sessionId: "mcp-agent-a", text: "What's on my screen?" });
    expect(sent.message).toMatchObject({ role: "user", status: "delivered" });
    const got = await waiting;
    expect(got).toMatchObject({ sessionId: "mcp-agent-a", timedOut: false });
    expect(got.messages.map((m: any) => m.text)).toEqual(["What's on my screen?"]);

    // Progress + final answer show up in the panel as pushed events.
    await agent.callTool("chat_reply", { text: "Looking…", done: false });
    const reply = await agent.callTool("chat_reply", { text: "A shopping cart with 3 items." });
    expect(reply).toMatchObject({ ok: true, sessionId: "mcp-agent-a", queuedUserCount: 0 });
    await vi.waitFor(() => {
      const texts = ext.events
        .filter((e): e is Extract<ServerEvent, { event: "chat.message" }> => e.event === "chat.message")
        .filter((e) => e.data.message.role === "assistant")
        .map((e) => [e.data.message.text, e.data.message.interim ?? false]);
      expect(texts).toEqual([["Looking…", true], ["A shopping cart with 3 items.", false]]);
    });

    const { messages } = await ext.call("chat.getMessages", { sessionId: "mcp-agent-a" });
    expect(messages.map((m: any) => m.role)).toEqual(["user", "assistant", "assistant"]);
  });

  it("keeps several agents' chats apart", async () => {
    const ext = await connectExtension(bridge, port, "work");
    open.push(ext);
    const a = await connectAgent(port, { sessionId: "mcp-a", cwd: "/w/frontend", pid: 1 }, "claude-code");
    const b = await connectAgent(port, { sessionId: "mcp-b", cwd: "/w/backend", pid: 2 }, "opencode");
    open.push(a, b);

    const waitA = a.callTool("chat_wait", { timeoutMs: 5_000 });
    const waitB = b.callTool("chat_wait", { timeoutMs: 5_000 });
    await vi.waitFor(() =>
      expect(lastSessions(ext).filter((s) => s.state === "listening").map((s) => s.sessionId).sort()).toEqual(["mcp-a", "mcp-b"]),
    );
    await ext.call("chat.sendMessage", { sessionId: "mcp-b", text: "for backend" });
    await ext.call("chat.sendMessage", { sessionId: "mcp-a", text: "for frontend" });
    expect((await waitA).messages.map((m: any) => m.text)).toEqual(["for frontend"]);
    expect((await waitB).messages.map((m: any) => m.text)).toEqual(["for backend"]);

    const listA = await a.callTool("chat_list_sessions");
    expect(listA.sessions.map((s: any) => [s.title, s.isSelf])).toEqual([
      ["Claude Code · frontend", true],
      ["OpenCode · backend", false],
    ]);
    // One agent can't answer into another's session.
    const denied = await a.rpc("tools/call", { name: "chat_reply", arguments: { sessionId: "mcp-b", text: "hijack" } }).catch((e) => e);
    expect(String(denied?.message ?? denied)).toMatch(/belongs to another agent/);
  });

  it('a chat started with "+ New" in the panel is picked up by an agent waiting on next_unclaimed', async () => {
    const ext = await connectExtension(bridge, port, "work");
    open.push(ext);
    const agent = await connectAgent(port, { sessionId: "mcp-a", cwd: "/w/notes", pid: 3 }, "codex-mcp-client");
    open.push(agent);

    const waiting = agent.callTool("chat_wait", { sessionId: "next_unclaimed", timeoutMs: 5_000 });
    const { session } = await ext.call("chat.createSession", {});
    expect(session).toMatchObject({ kind: "browser", title: "New chat" });
    await vi.waitFor(() =>
      expect(lastSessions(ext).find((s) => s.sessionId === session.sessionId)).toMatchObject({ state: "listening", clientName: "codex-mcp-client" }),
    );

    await ext.call("chat.sendMessage", { sessionId: session.sessionId, text: "Draft a reply to the open email" });
    const got = await waiting;
    expect(got.sessionId).toBe(session.sessionId);
    expect(got.messages.map((m: any) => m.text)).toEqual(["Draft a reply to the open email"]);

    await agent.callTool("chat_reply", { text: "Here's a draft." });
    const { messages } = await ext.call("chat.getMessages", { sessionId: session.sessionId });
    expect(messages.map((m: any) => [m.role, m.text])).toEqual([
      ["system", "Codex · notes joined this chat."],
      ["user", "Draft a reply to the open email"],
      ["assistant", "Here's a draft."],
    ]);
    // The first message became the chat's title.
    const { sessions } = await ext.call("chat.listSessions", {});
    expect(sessions.find((s: any) => s.sessionId === session.sessionId).title).toBe("Draft a reply to the open email");
  });

  it("shows an agent as disconnected when its MCP session goes away", async () => {
    const ext = await connectExtension(bridge, port, "work");
    open.push(ext);
    const agent = await connectAgent(port, { sessionId: "mcp-a", cwd: "/w/x", pid: 5 }, "claude-code");
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "mcp-a")?.state).toBe("idle"));
    agent.close();
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "mcp-a")?.state).toBe("disconnected"));
    const err = await ext.call("chat.sendMessage", { sessionId: "mcp-a", text: "hello?" }).catch((e) => e);
    expect(err.message).toMatch(/ended/);
    expect((await ext.call("chat.listSessions", {})).sessions).toEqual([]);
  });

  it("rejects malformed panel requests with JSON-RPC error codes", async () => {
    const ext = await connectExtension(bridge, port, "work");
    open.push(ext);
    await expect(ext.call("chat.sendMessage", { sessionId: "x" })).rejects.toMatchObject({ code: -32602 });
    await expect(ext.call("chat.bogus", {})).rejects.toMatchObject({ code: -32601 });
  });

  it("pushes events to every connected Chrome profile", async () => {
    const work = await connectExtension(bridge, port, "work");
    const personal = await connectExtension(bridge, port, "personal");
    open.push(work, personal);
    const { session } = await work.call("chat.createSession", { title: "Shared" });
    await vi.waitFor(() => {
      expect(lastSessions(work).map((s) => s.sessionId)).toContain(session.sessionId);
      expect(lastSessions(personal).map((s) => s.sessionId)).toContain(session.sessionId);
    });
  });

  it("serves the chat prompt and lists the chat tools", async () => {
    const agent = await connectAgent(port, { sessionId: "mcp-a", cwd: "/w/x", pid: 6 }, "claude-code");
    open.push(agent);
    const init = await agent.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } });
    expect(init.capabilities).toMatchObject({ tools: {}, prompts: {} });

    const { prompts } = await agent.rpc("prompts/list");
    expect(prompts.map((p: any) => p.name)).toEqual(["chat"]);
    const prompt = await agent.rpc("prompts/get", { name: "chat", arguments: { session: "new" } });
    expect(prompt.messages[0].content.text).toContain('chat_wait with sessionId "next_unclaimed"');

    const { tools } = await agent.rpc("tools/list");
    const names = tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["chat_list_sessions", "chat_wait", "chat_reply"]));
    // Chat tools are hub-scoped: no `profile` argument.
    const wait = tools.find((t: any) => t.name === "chat_wait");
    expect(Object.keys(wait.inputSchema.properties)).toEqual(["sessionId", "afterSeq", "timeoutMs"]);
  });

  it("a client cancelling chat_wait (notifications/cancelled) releases the wait", async () => {
    const ext = await connectExtension(bridge, port, "work");
    open.push(ext);
    const agent = await connectAgent(port, { sessionId: "mcp-a", cwd: "/w/x", pid: 7 }, "claude-code");
    open.push(agent);
    // Raw request so we know its id for the cancellation.
    agent.ws.send(JSON.stringify({ type: "mcp-request", msg: { jsonrpc: "2.0", id: 777, method: "tools/call", params: { name: "chat_wait", arguments: { timeoutMs: 10_000 } } } }));
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "mcp-a")?.state).toBe("listening"));
    agent.notify("notifications/cancelled", { requestId: 777, reason: "user pressed Esc" });
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "mcp-a")?.state).toBe("idle"));
    // The message stays queued for the next chat_wait instead of vanishing into the cancelled one.
    const sent = await ext.call("chat.sendMessage", { sessionId: "mcp-a", text: "later" });
    expect(sent.message.status).toBe("queued");
  });
});
