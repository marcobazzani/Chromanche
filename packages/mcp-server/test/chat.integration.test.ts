import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { ServerEventSchema, type ChatSessionInfo, type ServerEvent } from "@chromanche/shared";
import { BridgeServer } from "../src/bridge.js";
import { startHub, type Hub } from "../src/hub.js";
import { FakeOpenCode } from "./fake-opencode.js";

/**
 * Side-panel chat end-to-end over the real hub wiring (startHub — what
 * runLeader uses), a fake extension, a fake OpenCode service and two MCP
 * clients attached as follower proxies:
 *
 *   fake extension ──WS hello── chat.* requests / chat.* events ─┐
 *   OpenCode agent  ─┐                                           ├─ BridgeServer ── hub ── OpenCode service (HTTP + SSE)
 *   Claude Code     ─┴─ WS proxy hello ── MCP (browser tools) ───┘
 */

const TOKEN = "chat-test-token";
const SHOP = "/Users/me/shop";

interface McpPeer {
  rpc<T = any>(method: string, params?: unknown): Promise<T>;
  callTool<T = any>(name: string, args?: Record<string, unknown>): Promise<T>;
  close(): void;
}

/** An MCP client session attached the way a follower proxy does (MCP JSON-RPC in mcp-request frames). */
async function connectAgent(port: number, identity: { sessionId: string; cwd: string; pid: number }, clientName: string): Promise<McpPeer> {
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
    rpc: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ type: "mcp-request", msg: { jsonrpc: "2.0", id, method, params } }));
      }),
    callTool: async (name, args = {}) => {
      const r = await peer.rpc<{ content: Array<{ text: string }> }>("tools/call", { name, arguments: args });
      return JSON.parse(r.content[0]!.text);
    },
    close: () => ws.close(),
  };
  await peer.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: clientName, version: "1.0.0" } });
  ws.send(JSON.stringify({ type: "mcp-request", msg: { jsonrpc: "2.0", method: "notifications/initialized", params: {} } }));
  return peer;
}

interface FakeExtension {
  events: ServerEvent[];
  toolCalls: string[];
  call<T = any>(method: string, params?: unknown): Promise<T>;
  close(): void;
}

/** The Chrome extension's side: hello, answers tool calls, makes chat.* calls, collects pushed events. */
async function connectExtension(bridge: BridgeServer, port: number, profile: string): Promise<FakeExtension> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const events: ServerEvent[] = [];
  const toolCalls: string[] = [];
  const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error & { code?: number }) => void }>();
  let nextId = 1;
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === "event") {
      events.push(ServerEventSchema.parse(msg));
      return;
    }
    if (msg.method) {
      toolCalls.push(msg.method);
      const result = msg.method === "tabs.list" ? [{ tabId: 1, url: "https://shop.example/cart", title: "Cart", active: true }] : { ok: true };
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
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
    events,
    toolCalls,
    call: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = `c${nextId++}`;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      }),
    close: () => ws.close(),
  };
}

const lastSessions = (ext: FakeExtension): ChatSessionInfo[] =>
  [...ext.events].reverse().find((e): e is Extract<ServerEvent, { event: "chat.sessions" }> => e.event === "chat.sessions")?.data.sessions ?? [];

describe("side-panel chat with OpenCode end-to-end (hub ↔ fake extension ↔ fake OpenCode ↔ agents)", () => {
  let bridge: BridgeServer;
  let hub: Hub;
  let port: number;
  let oc: FakeOpenCode;
  const open: Array<{ close(): void }> = [];

  beforeEach(async () => {
    oc = await FakeOpenCode.start();
    bridge = new BridgeServer({ token: TOKEN, timeoutMs: 2_000 });
    port = await bridge.listen(0);
    hub = startHub(bridge, { opencode: { serviceFile: oc.serviceFile }, chat: { refreshDelayMs: 20, updateDelayMs: 20 } });
  });

  afterEach(async () => {
    for (const c of open.splice(0)) c.close();
    hub.close();
    await bridge.close();
    await oc.stop();
  });

  async function setup() {
    const ext = await connectExtension(bridge, port, "work");
    const opencodeAgent = await connectAgent(port, { sessionId: "mcp-oc", cwd: SHOP, pid: 11 }, "opencode");
    const claude = await connectAgent(port, { sessionId: "mcp-claude", cwd: "/Users/me/api", pid: 22 }, "claude-code");
    open.push(ext, opencodeAgent, claude);
    return { ext, opencodeAgent, claude };
  }

  it("lists OpenCode sessions from folders where OpenCode runs Chromanche, and other agents as browser-only", async () => {
    oc.addSession({ id: "ses_cart", title: "Fix the cart page", directory: SHOP, updated: 20 });
    oc.addSession({ id: "ses_old", title: "Older work", directory: SHOP, updated: 10 });
    oc.addSession({ id: "ses_elsewhere", title: "Unrelated project", directory: "/Users/me/other", updated: 30 });
    oc.active.add("ses_cart");
    const { ext } = await setup();

    await vi.waitFor(async () => {
      const r = await ext.call("chat.listSessions", {});
      expect(r.opencode).toEqual({ state: "ok", directories: [SHOP] });
      expect(r.sessions.map((s: ChatSessionInfo) => [s.sessionId, s.kind, s.state, s.title])).toEqual([
        ["ses_cart", "opencode", "busy", "Fix the cart page"],
        ["ses_old", "opencode", "idle", "Older work"],
        ["mcp-claude", "agent", "unsupported", "Claude Code · api"],
      ]);
    });
  });

  it("a panel message goes straight into the OpenCode session; the reply streams back and the transcript updates", async () => {
    oc.addSession({ id: "ses_cart", title: "Fix the cart page", directory: SHOP });
    oc.onPrompt = (sessionId) => void oc.reply(sessionId, "The cart total is wrong because of rounding.", { tools: ["chromanche_page_snapshot"], chunks: 4 });
    const { ext } = await setup();
    await ext.call("chat.listSessions", {}); // the panel opens: the hub starts following OpenCode
    await vi.waitFor(() => expect(oc.streamCount).toBe(1));

    const sent = await ext.call("chat.sendMessage", { sessionId: "ses_cart", text: "Why is the total wrong?" });
    expect(sent.messageId).toMatch(/^msg_/);
    expect(oc.prompts).toEqual([{ sessionId: "ses_cart", text: "Why is the total wrong?" }]);

    // Live text, then a refresh signal, then the final transcript.
    await vi.waitFor(() => {
      const deltas = ext.events.filter((e): e is Extract<ServerEvent, { event: "chat.delta" }> => e.event === "chat.delta");
      expect(deltas.map((d) => d.data.delta).join("")).toBe("The cart total is wrong because of rounding.");
    });
    await vi.waitFor(() => expect(ext.events.some((e) => e.event === "chat.updated" && e.data.sessionId === "ses_cart")).toBe(true));
    await vi.waitFor(async () => {
      const { messages } = await ext.call("chat.getMessages", { sessionId: "ses_cart" });
      expect(messages.map((m: any) => [m.role, m.text, m.activity ?? false, m.streaming ?? false])).toEqual([
        ["user", "Why is the total wrong?", false, false],
        ["assistant", "chromanche_page_snapshot", true, false],
        ["assistant", "The cart total is wrong because of rounding.", false, false],
      ]);
    });
    // The session went busy and back to idle.
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "ses_cart")?.state).toBe("idle"));
    expect(ext.events.some((e) => e.event === "chat.sessions" && e.data.sessions.some((s) => s.sessionId === "ses_cart" && s.state === "busy"))).toBe(true);

    // A live update asks OpenCode for just the newest messages.
    const { messages: newest } = await ext.call("chat.getMessages", { sessionId: "ses_cart", limit: 2 });
    expect(newest.map((m: any) => m.text)).toEqual(["chromanche_page_snapshot", "The cart total is wrong because of rounding."]);
    expect(oc.messageFetches.at(-1)).toEqual({ sessionId: "ses_cart", limit: 2 });
    expect(oc.messageFetches.filter((f) => f.limit !== 2).every((f) => f.limit === 80)).toBe(true);
  });

  it("shows when OpenCode waits for a permission answer, and when it's retrying", async () => {
    oc.addSession({ id: "ses_cart", title: "Cart", directory: SHOP });
    const { ext } = await setup();
    await ext.call("chat.listSessions", {});
    await vi.waitFor(() => expect(oc.streamCount).toBe(1));
    oc.active.add("ses_cart");
    oc.emit("permission.asked", { id: "per_1", sessionID: "ses_cart", action: "bash", resources: ["rm -rf build"] });
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "ses_cart")?.state).toBe("waiting"));
    oc.emit("permission.replied", { sessionID: "ses_cart", requestID: "per_1", reply: "once" });
    oc.emit("session.status", { sessionID: "ses_cart", status: { type: "retry", attempt: 1, message: "rate limited", next: 0 } });
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "ses_cart")?.state).toBe("retrying"));
    oc.active.delete("ses_cart");
    oc.emit("session.execution.succeeded", { sessionID: "ses_cart" });
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "ses_cart")?.state).toBe("idle"));
  });

  it("refuses to chat with non-OpenCode agents, while their browser tools keep working", async () => {
    const { ext, claude } = await setup();
    await expect(ext.call("chat.sendMessage", { sessionId: "mcp-claude", text: "hi" })).rejects.toThrow(
      /Chat works with OpenCode sessions only — Claude Code · api can still drive the browser/,
    );
    await expect(ext.call("chat.getMessages", { sessionId: "mcp-claude" })).rejects.toThrow(/OpenCode sessions only/);
    // The regular harness → browser path is untouched.
    await expect(claude.callTool("tabs_list")).resolves.toEqual([{ tabId: 1, url: "https://shop.example/cart", title: "Cart", active: true }]);
    expect(ext.toolCalls).toContain("tabs.list");
    expect(oc.prompts).toEqual([]);
  });

  it("only touches sessions in folders where OpenCode runs Chromanche", async () => {
    oc.addSession({ id: "ses_elsewhere", directory: "/Users/me/other" });
    const { ext } = await setup();
    await expect(ext.call("chat.sendMessage", { sessionId: "ses_elsewhere", text: "hi" })).rejects.toThrow(/isn't in a folder/);
    await expect(ext.call("chat.createSession", { directory: "/Users/me/other" })).rejects.toThrow(/doesn't have Chromanche connected/);
    expect(oc.prompts).toEqual([]);
    expect(oc.createdIn).toEqual([]);
  });

  it('"+ New" creates a real OpenCode session in that folder, and Stop interrupts a busy one', async () => {
    const { ext } = await setup();
    await ext.call("chat.listSessions", {});
    const { session } = await ext.call("chat.createSession", { directory: SHOP });
    expect(session).toMatchObject({ kind: "opencode", directory: SHOP, state: "idle", title: "Untitled session" });
    expect(oc.createdIn).toEqual([SHOP]);
    await vi.waitFor(() => expect(lastSessions(ext).map((s) => s.sessionId)).toContain(session.sessionId));

    oc.active.add(session.sessionId);
    await expect(ext.call("chat.stop", { sessionId: session.sessionId })).resolves.toEqual({ stopped: true });
    expect(oc.interrupts).toEqual([session.sessionId]);
  });

  it("still lists agents and explains when OpenCode isn't running", async () => {
    await oc.stop();
    const { ext } = await setup();
    const r = await ext.call("chat.listSessions", {});
    expect(r.opencode).toMatchObject({ state: "unavailable", directories: [SHOP], message: expect.stringMatching(/OpenCode/) });
    expect(r.sessions.map((s: ChatSessionInfo) => s.sessionId)).toEqual(["mcp-claude"]);
    oc = await FakeOpenCode.start(); // for afterEach
  });

  it("agents leaving update the panel's list", async () => {
    oc.addSession({ id: "ses_cart", title: "Cart", directory: SHOP });
    const { ext, opencodeAgent, claude } = await setup();
    await ext.call("chat.listSessions", {});
    claude.close();
    await vi.waitFor(() => expect(lastSessions(ext).map((s) => s.sessionId)).toEqual(["ses_cart"]));
    opencodeAgent.close();
    await vi.waitFor(() => {
      const ev = [...ext.events].reverse().find((e) => e.event === "chat.sessions") as Extract<ServerEvent, { event: "chat.sessions" }>;
      expect(ev.data.sessions).toEqual([]);
      expect(ev.data.opencode.directories).toEqual([]);
    });
  });

  it("rejects malformed panel requests with JSON-RPC error codes", async () => {
    const { ext } = await setup();
    await expect(ext.call("chat.sendMessage", { sessionId: "x" })).rejects.toMatchObject({ code: -32602 });
    await expect(ext.call("chat.bogus", {})).rejects.toMatchObject({ code: -32601 });
  });

  it("MCP clients get only the browser tools — no chat tools or prompts", async () => {
    const { opencodeAgent } = await setup();
    const { tools } = await opencodeAgent.rpc("tools/list");
    const names: string[] = tools.map((t: { name: string }) => t.name);
    expect(names).toContain("tabs_list");
    expect(names.filter((n) => n.startsWith("chat_"))).toEqual([]);
    await expect(opencodeAgent.rpc("prompts/list")).rejects.toThrow();
  });

  it("says what it supports, so newer panels can tell an older hub apart", async () => {
    const { ext } = await setup();
    await expect(ext.call("chat.hubInfo", {})).resolves.toEqual({ version: expect.stringMatching(/^\d+\.\d+\.\d+/), features: ["details", "questions", "permissions", "models"] });
  });

  it("detail transcripts carry reasoning (also streamed live) and tool calls with input and output; plain ones don't", async () => {
    oc.addSession({ id: "ses_cart", title: "Cart", directory: SHOP });
    oc.onPrompt = (sessionId) =>
      void oc.reply(sessionId, "Rounding per line.", {
        reasoning: "The total is a cent off.",
        tools: [{ name: "shell", input: { command: "pnpm test" }, output: "1 failed" }, { name: "edit", input: { path: "cart.ts" }, error: "oldString not found" }],
      });
    const { ext } = await setup();
    await ext.call("chat.listSessions", {});
    await vi.waitFor(() => expect(oc.streamCount).toBe(1));
    await ext.call("chat.sendMessage", { sessionId: "ses_cart", text: "Why?" });
    await vi.waitFor(() =>
      expect(ext.events.find((e) => e.event === "chat.reasoning")).toMatchObject({ data: { sessionId: "ses_cart", ordinal: 0, delta: "The total is a cent off." } }),
    );
    await vi.waitFor(async () => {
      const { messages } = await ext.call("chat.getMessages", { sessionId: "ses_cart", detail: true });
      expect(messages.map((m: any) => m.role)).toEqual(["user", "assistant", "assistant"]);
      expect(messages[1].parts).toEqual([
        { type: "reasoning", text: "The total is a cent off." },
        { type: "tool", callId: expect.any(String), name: "shell", status: "completed", title: "pnpm test", input: JSON.stringify({ command: "pnpm test" }, null, 2), output: "1 failed" },
        { type: "tool", callId: expect.any(String), name: "edit", status: "error", title: "cart.ts", input: JSON.stringify({ path: "cart.ts" }, null, 2), error: "oldString not found" },
      ]);
      expect(messages[2]).toMatchObject({ text: "Rounding per line.", parts: [{ type: "text", text: "Rounding per line." }] });
    });
    // A panel that doesn't ask for detail (an older extension) gets the old shapes.
    const { messages: plain } = await ext.call("chat.getMessages", { sessionId: "ses_cart" });
    expect(plain.every((m: any) => m.parts === undefined)).toBe(true);
    expect(plain[1]).toMatchObject({ activity: true, text: "shell · edit" });
  });

  it("questions the agent asks reach the panel, and the panel's answer reaches OpenCode", async () => {
    oc.addSession({ id: "ses_cart", title: "Cart", directory: SHOP });
    const { ext } = await setup();
    await ext.call("chat.listSessions", {});
    await vi.waitFor(() => expect(oc.streamCount).toBe(1));

    const form = oc.ask("ses_cart", {
      title: "Where to push",
      fields: [{ key: "target", type: "string", title: "Which branch?", required: true, custom: true, options: [{ value: "main", label: "main", description: "CI publishes it" }, { value: "develop", label: "develop" }] }],
    });
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "ses_cart")?.state).toBe("waiting"));
    expect(ext.events.some((e) => e.event === "chat.session" && e.data.sessionId === "ses_cart")).toBe(true);
    const details = await ext.call("chat.getSession", { sessionId: "ses_cart" });
    expect(details.forms).toEqual([
      { formId: form.id, title: "Where to push", fields: [{ key: "target", type: "string", title: "Which branch?", required: true, custom: true, options: [{ value: "main", label: "main", description: "CI publishes it" }, { value: "develop", label: "develop" }] }] },
    ]);

    await expect(ext.call("chat.replyForm", { sessionId: "ses_cart", formId: form.id, answer: { target: "develop" } })).resolves.toEqual({ ok: true });
    expect(oc.formReplies).toEqual([{ sessionId: "ses_cart", formId: form.id, answer: { target: "develop" } }]);
    await vi.waitFor(async () => expect((await ext.call("chat.getSession", { sessionId: "ses_cart" })).forms).toEqual([]));

    // Dismissing one cancels it in OpenCode.
    const second = oc.ask("ses_cart", { title: "Sure?", fields: [{ key: "ok", type: "boolean" }] });
    await expect(ext.call("chat.cancelForm", { sessionId: "ses_cart", formId: second.id })).resolves.toEqual({ ok: true });
    expect(oc.formCancels).toEqual([{ sessionId: "ses_cart", formId: second.id }]);
    // Answering something that's gone surfaces OpenCode's error.
    await expect(ext.call("chat.replyForm", { sessionId: "ses_cart", formId: second.id, answer: { ok: true } })).rejects.toThrow(/form not found/);
  });

  it("permission requests show what they're for, and are answered from the panel", async () => {
    oc.addSession({ id: "ses_cart", title: "Cart", directory: SHOP });
    const { ext } = await setup();
    await ext.call("chat.listSessions", {});
    await vi.waitFor(() => expect(oc.streamCount).toBe(1));
    const req = oc.askPermission("ses_cart", { action: "bash", resources: ["rm -rf build"], message: "Clean the build folder" });
    await vi.waitFor(() => expect(lastSessions(ext).find((s) => s.sessionId === "ses_cart")?.state).toBe("waiting"));
    expect((await ext.call("chat.getSession", { sessionId: "ses_cart" })).permissions).toEqual([
      { requestId: req.id, action: "bash", resources: ["rm -rf build"], message: "Clean the build folder" },
    ]);
    await expect(ext.call("chat.replyPermission", { sessionId: "ses_cart", requestId: req.id, decision: "reject", message: "not now" })).resolves.toEqual({ ok: true });
    expect(oc.permissionReplies).toEqual([{ sessionId: "ses_cart", requestId: req.id, decision: "reject", message: "not now" }]);
    await vi.waitFor(() => expect(ext.events.filter((e) => e.event === "chat.session" && e.data.sessionId === "ses_cart").length).toBeGreaterThanOrEqual(2));
  });

  it("lists the folder's chat models and switches the session's model", async () => {
    oc.addSession({ id: "ses_cart", title: "Cart", directory: SHOP, model: { id: "claude-opus", providerID: "amazon-bedrock", variant: "max" } });
    const { ext } = await setup();
    await ext.call("chat.listSessions", {});
    await vi.waitFor(() => expect(oc.streamCount).toBe(1));

    await expect(ext.call("chat.getSession", { sessionId: "ses_cart" })).resolves.toMatchObject({
      model: { providerId: "amazon-bedrock", modelId: "claude-opus", variant: "max" },
      modelName: "Claude Opus (EU)",
      forms: [],
      permissions: [],
    });
    const { models, providers } = await ext.call("chat.listModels", { sessionId: "ses_cart" });
    expect(models.map((m: any) => `${m.providerId}/${m.modelId}:${m.variants.join("+")}`)).toEqual([
      "amazon-bedrock/claude-opus:high+max",
      "amazon-bedrock/claude-sonnet:",
      "openai/gpt-astra:low+high",
    ]);
    expect(providers).toEqual([{ providerId: "amazon-bedrock", name: "Generali LLM Gateway (Bedrock)" }, { providerId: "openai", name: "OpenAI" }]);
    expect(oc.modelListings).toContain(SHOP);
    // Cached per folder.
    const listings = oc.modelListings.length;
    await ext.call("chat.listModels", { sessionId: "ses_cart" });
    expect(oc.modelListings.length).toBe(listings);

    await expect(ext.call("chat.setModel", { sessionId: "ses_cart", model: { providerId: "openai", modelId: "gpt-astra", variant: "high" } })).resolves.toEqual({ ok: true });
    expect(oc.modelSwitches).toEqual([{ sessionId: "ses_cart", model: { id: "gpt-astra", providerID: "openai", variant: "high" } }]);
    await vi.waitFor(() => expect(ext.events.some((e) => e.event === "chat.session" && e.data.sessionId === "ses_cart")).toBe(true));
    await expect(ext.call("chat.getSession", { sessionId: "ses_cart" })).resolves.toMatchObject({ model: { modelId: "gpt-astra", variant: "high" }, modelName: "GPT Astra" });
    const { messages } = await ext.call("chat.getMessages", { sessionId: "ses_cart", detail: true });
    expect(messages.at(-1)).toMatchObject({ role: "notice", text: "Model: gpt-astra · high" });
  });

  it("the new requests refuse sessions outside folders where OpenCode runs Chromanche, and other agents", async () => {
    oc.addSession({ id: "ses_elsewhere", directory: "/Users/me/other" });
    const { ext } = await setup();
    for (const [method, params] of [
      ["chat.getSession", { sessionId: "ses_elsewhere" }],
      ["chat.replyForm", { sessionId: "ses_elsewhere", formId: "frm_x", answer: {} }],
      ["chat.replyPermission", { sessionId: "ses_elsewhere", requestId: "per_x", decision: "always" }],
      ["chat.setModel", { sessionId: "ses_elsewhere", model: { providerId: "openai", modelId: "gpt-astra" } }],
      ["chat.listModels", { sessionId: "mcp-claude" }],
    ] as const) {
      await expect(ext.call(method, params)).rejects.toThrow(/isn't in a folder|OpenCode sessions only/);
    }
    expect(oc.permissionReplies).toEqual([]);
    expect(oc.modelSwitches).toEqual([]);
  });
});
