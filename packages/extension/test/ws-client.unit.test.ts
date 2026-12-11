import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextBackoffMs, ServerCallError, WsClient } from "../src/ws-client.js";
import { Dispatcher } from "../src/dispatcher.js";

describe("nextBackoffMs", () => {
  it("grows exponentially and caps at 30s", () => {
    expect(nextBackoffMs(0)).toBe(500);
    expect(nextBackoffMs(1)).toBe(1000);
    expect(nextBackoffMs(2)).toBe(2000);
    expect(nextBackoffMs(10)).toBe(30000);
  });
});

describe("WsClient reconnect timer hygiene", () => {
  const sockets: FakeWebSocket[] = [];

  class FakeWebSocket {
    static OPEN = 1;
    readyState = 0;
    listeners: Record<string, ((ev: any) => void)[]> = {};
    sent: string[] = [];
    constructor(public url: string) {
      sockets.push(this);
    }
    addEventListener(type: string, cb: (ev: any) => void) {
      (this.listeners[type] ||= []).push(cb);
    }
    dispatch(type: string, ev: any) {
      for (const cb of this.listeners[type] ?? []) cb(ev);
    }
    send(s: string) { this.sent.push(s); }
    close() { this.readyState = 3; this.dispatch("close", { code: 1006 }); }
  }

  beforeEach(() => {
    sockets.length = 0;
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("ping() sends a {type:'ping'} frame when the socket is OPEN", async () => {
    const client = new WsClient(
      { url: "ws://127.0.0.1:0", getToken: async () => "tokentoken", onStatus: () => {} },
      new Dispatcher()
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets[0]!;
    ws.readyState = 1; // OPEN
    ws.dispatch("open", {});
    client.ping();
    expect(ws.sent).toContainEqual(JSON.stringify({ type: "ping" }));
  });

  it("does not open a second socket when start() is called while a reconnect is pending", async () => {
    const client = new WsClient(
      { url: "ws://127.0.0.1:0", getToken: async () => "tokentoken", onStatus: () => {} },
      new Dispatcher()
    );
    client.start();
    // flush the microtask that awaits getToken(), and the constructor that pushes the first FakeWebSocket
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets.length).toBe(1);

    // Simulate a drop → schedules reconnect timer
    sockets[0]!.dispatch("close", { code: 1006 });

    // Call stop() then start() while the reconnect timer is still pending
    client.stop();
    client.start();
    await vi.advanceTimersByTimeAsync(0);

    // Before the fix: advancing past the backoff would open a duplicate socket.
    await vi.advanceTimersByTimeAsync(2000);
    // After start(), one new socket opens — but no duplicate should fire.
    expect(sockets.length).toBe(2);
  });

  // Regression: the service worker calls start() at module load AND from
  // runtime.onInstalled/onStartup while the first connect() is still awaiting
  // getToken(). Two parallel connect loops then kept closing each other's live
  // socket, failing in-flight tool calls with "extension disconnected".
  it("start() while a connect is in flight does not spawn a second connection loop", async () => {
    let releaseToken!: (t: string) => void;
    const tokenGate = new Promise<string>((r) => { releaseToken = r; });
    const client = new WsClient(
      { url: "ws://127.0.0.1:0", getToken: () => tokenGate, onStatus: () => {} },
      new Dispatcher()
    );
    client.start();
    client.start(); // e.g. onInstalled firing during the first connect
    releaseToken("tokentoken");
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets.length).toBe(1);
    const ws = sockets[0]!;
    ws.readyState = 1;
    ws.dispatch("open", {});
    // A further start() with a live socket is a no-op.
    client.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets.length).toBe(1);
    expect(ws.readyState).toBe(1); // never closed behind our back
  });

  it("a dropped connection is re-established by exactly one reconnect loop", async () => {
    const client = new WsClient(
      { url: "ws://127.0.0.1:0", getToken: async () => "tokentoken", onStatus: () => {} },
      new Dispatcher()
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.dispatch("close", { code: 1006 });
    client.start(); // racing start during the backoff → immediate reconnect, timer cleared
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets.length).toBe(2);
    sockets[1]!.readyState = 1;
    sockets[1]!.dispatch("open", {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets.length).toBe(2);
  });

  it("stop() then start() (pairing change) replaces the socket without a stray reconnect", async () => {
    const client = new WsClient(
      { url: "ws://127.0.0.1:0", getToken: async () => "tokentoken", onStatus: () => {} },
      new Dispatcher()
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.readyState = 1;
    sockets[0]!.dispatch("open", {});
    client.stop();
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets.length).toBe(2);
    sockets[1]!.readyState = 1;
    sockets[1]!.dispatch("open", {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets.length).toBe(2);
    expect(sockets[1]!.readyState).toBe(1);
  });
});

describe("WsClient bidirectional RPC + server events", () => {
  const sockets: FakeWebSocket[] = [];

  class FakeWebSocket {
    static OPEN = 1;
    readyState = 0;
    listeners: Record<string, ((ev: any) => void)[]> = {};
    sent: string[] = [];
    constructor(public url: string) {
      sockets.push(this);
    }
    addEventListener(type: string, cb: (ev: any) => void) {
      (this.listeners[type] ||= []).push(cb);
    }
    dispatch(type: string, ev: any) {
      for (const cb of this.listeners[type] ?? []) cb(ev);
    }
    /** Deliver a frame from the "server". */
    receive(frame: unknown) {
      this.dispatch("message", { data: JSON.stringify(frame) });
    }
    send(s: string) { this.sent.push(s); }
    sentFrames(): any[] { return this.sent.map((s) => JSON.parse(s)); }
    close() { this.readyState = 3; this.dispatch("close", { code: 1006 }); }
  }

  beforeEach(() => {
    sockets.length = 0;
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function openClient(extra: Partial<ConstructorParameters<typeof WsClient>[0]> = {}, dispatcher = new Dispatcher()) {
    const client = new WsClient(
      { url: "ws://127.0.0.1:0", getToken: async () => "tokentoken", onStatus: () => {}, ...extra },
      dispatcher,
    );
    client.start();
    await vi.advanceTimersByTimeAsync(0);
    const ws = sockets.at(-1)!;
    ws.readyState = 1;
    ws.dispatch("open", {});
    return { client, ws };
  }

  it("call() rejects right away when not connected", async () => {
    const client = new WsClient({ url: "ws://127.0.0.1:0", getToken: async () => "tokentoken", onStatus: () => {} }, new Dispatcher());
    expect(client.isReady()).toBe(false);
    await expect(client.call("chat.listSessions", {})).rejects.toThrow(/not connected/);
  });

  it("call() sends a JSON-RPC request after the hello and resolves with the matching response", async () => {
    const { client, ws } = await openClient();
    expect(client.isReady()).toBe(true);
    const p = client.call("chat.listSessions", { includeDisconnected: true });
    const frames = ws.sentFrames();
    expect(frames[0]).toMatchObject({ type: "hello" });
    const req = frames[1];
    expect(req).toMatchObject({ jsonrpc: "2.0", method: "chat.listSessions", params: { includeDisconnected: true } });
    expect(typeof req.id).toBe("string");
    ws.receive({ jsonrpc: "2.0", id: req.id, result: { sessions: [] } });
    await expect(p).resolves.toEqual({ sessions: [] });
  });

  it("concurrent calls resolve independently, out of order", async () => {
    const { client, ws } = await openClient();
    const a = client.call("chat.getMessages", { sessionId: "a" });
    const b = client.call("chat.getMessages", { sessionId: "b" });
    const [, reqA, reqB] = ws.sentFrames();
    ws.receive({ jsonrpc: "2.0", id: reqB.id, result: "B" });
    ws.receive({ jsonrpc: "2.0", id: reqA.id, result: "A" });
    await expect(a).resolves.toBe("A");
    await expect(b).resolves.toBe("B");
  });

  it("rejects with the server's error message and code", async () => {
    const { client, ws } = await openClient();
    const p = client.call("chat.sendMessage", {});
    const req = ws.sentFrames()[1];
    ws.receive({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "invalid params" } });
    await expect(p).rejects.toMatchObject({ message: "invalid params", code: -32602 });
    expect((await p.catch((e) => e)) instanceof ServerCallError).toBe(true);
  });

  it("times out with a hint when the server never answers (e.g. an older server)", async () => {
    const { client } = await openClient({ callTimeoutMs: 1_000 });
    const p = client.call("chat.listSessions", {});
    const assertion = expect(p).rejects.toThrow(/did not answer chat.listSessions within 1s/);
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
  });

  it("a dropped socket fails in-flight calls instead of leaving them hanging", async () => {
    const { client, ws } = await openClient();
    const p = client.call("chat.listSessions", {});
    ws.close();
    await expect(p).rejects.toThrow(/closed/);
    expect(client.isReady()).toBe(false);
  });

  it("forwards schema-valid event frames to onEvent and drops malformed ones", async () => {
    const events: unknown[] = [];
    const { ws } = await openClient({ onEvent: (e) => events.push(e) });
    const ev = { type: "event", event: "chat.sessions", data: { sessions: [] } };
    ws.receive(ev);
    ws.receive({ type: "event", event: "chat.bogus", data: {} });
    ws.receive({ type: "event", event: "chat.sessions" });
    expect(events).toEqual([ev]);
  });

  it("still answers the server's tool calls while its own calls are pending", async () => {
    const dispatcher = new Dispatcher();
    dispatcher.register("tabs.list", async () => [{ tabId: 1 }]);
    const { client, ws } = await openClient({}, dispatcher);
    const mine = client.call("chat.listSessions", {});
    // Server → extension request reusing a numeric id; must not touch our call.
    ws.receive({ jsonrpc: "2.0", id: 1, method: "tabs.list", params: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.sentFrames().at(-1)).toEqual({ jsonrpc: "2.0", id: 1, result: [{ tabId: 1 }] });
    const req = ws.sentFrames()[1];
    ws.receive({ jsonrpc: "2.0", id: req.id, result: { sessions: [] } });
    await expect(mine).resolves.toEqual({ sessions: [] });
  });

  it("stop() rejects pending calls (pairing change)", async () => {
    const { client } = await openClient();
    const p = client.call("chat.listSessions", {});
    client.stop();
    await expect(p).rejects.toThrow(/reset/);
  });

  it("ignores responses for unknown ids", async () => {
    const { client, ws } = await openClient();
    const p = client.call("chat.listSessions", {});
    ws.receive({ jsonrpc: "2.0", id: "x999", result: "stray" });
    const req = ws.sentFrames()[1];
    ws.receive({ jsonrpc: "2.0", id: req.id, result: "mine" });
    await expect(p).resolves.toBe("mine");
  });
});
