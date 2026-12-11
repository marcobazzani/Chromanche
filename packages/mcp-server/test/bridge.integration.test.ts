import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { BridgeServer, isAllowedOrigin } from "../src/bridge.js";

describe("BridgeServer integration", () => {
  let server: BridgeServer;
  let port: number;

  beforeEach(async () => {
    server = new BridgeServer({ token: "secret-token", timeoutMs: 1000 });
    port = await server.listen(0); // 0 = random free port
  });

  afterEach(async () => {
    await server.close();
  });

  it("rejects a client that sends wrong token", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "hello", token: "WRONG" }));
    await new Promise<void>((r) => ws.once("close", () => r()));
    expect(ws.readyState).toBe(WebSocket.CLOSED);
  });

  it("accepts auth and round-trips a method call", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "hello", token: "secret-token" }));

    ws.on("message", (raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "tabs.list") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: [] }));
      }
    });

    await vi.waitFor(() => {
      if (!server.isConnected()) throw new Error("not authed yet");
    });
    const result = await server.call("tabs.list", {});
    expect(result).toEqual([]);
    ws.close();
  });

  it("errors when no extension is connected", async () => {
    await expect(server.call("tabs.list", {})).rejects.toThrow(/no extension connected/i);
  });

  it("routes calls to the correct profile when multiple extensions are connected", async () => {
    // Two "extensions" with distinct profile tags.
    const wsA = new WebSocket(`ws://127.0.0.1:${port}`);
    const wsB = new WebSocket(`ws://127.0.0.1:${port}`);
    await Promise.all([
      new Promise<void>((r) => wsA.once("open", () => r())),
      new Promise<void>((r) => wsB.once("open", () => r())),
    ]);
    wsA.send(JSON.stringify({ type: "hello", token: "secret-token", profile: "work", label: "Work" }));
    wsB.send(JSON.stringify({ type: "hello", token: "secret-token", profile: "personal", label: "Personal" }));

    wsA.on("message", (raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method) wsA.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { from: "A" } }));
    });
    wsB.on("message", (raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method) wsB.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { from: "B" } }));
    });

    await vi.waitFor(() => {
      if (server.listProfiles().length < 2) throw new Error("not both authed yet");
    });

    expect(server.listProfiles().map((p) => p.tag).sort()).toEqual(["personal", "work"]);

    const resA = await server.call("tabs.list", {}, "work");
    const resB = await server.call("tabs.list", {}, "personal");
    expect(resA).toEqual({ from: "A" });
    expect(resB).toEqual({ from: "B" });

    // Ambiguous call with no profile should throw a structured message.
    await expect(server.call("tabs.list", {})).rejects.toThrow(/multiple profiles connected/i);

    wsA.close(); wsB.close();
  });

  it("anonymous hello (no profile field) uses 'default' tag — backwards compat", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "hello", token: "secret-token" }));  // no profile
    ws.on("message", (raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method) ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }));
    });
    await vi.waitFor(() => { if (!server.isConnected()) throw new Error("not authed"); });
    expect(server.listProfiles()[0]!.tag).toBe("default");
    const r = await server.call("tabs.list", {});
    expect(r).toEqual({ ok: true });
    ws.close();
  });

  it("evicts prior connection with the same profile tag (takeover)", async () => {
    const wsA = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => wsA.once("open", () => r()));
    wsA.send(JSON.stringify({ type: "hello", token: "secret-token", profile: "work" }));
    await vi.waitFor(() => { if (!server.isConnected()) throw new Error("A not authed"); });

    const wsB = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => wsB.once("open", () => r()));
    wsB.send(JSON.stringify({ type: "hello", token: "secret-token", profile: "work" }));

    // A should get its socket closed by the server (close code 4010 = "replaced").
    await new Promise<void>((r) => wsA.once("close", () => r()));
    expect(wsA.readyState).toBe(WebSocket.CLOSED);

    // B is now the authoritative "work" connection.
    wsB.on("message", (raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method) wsB.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { from: "B" } }));
    });
    await vi.waitFor(() => { if (!server.isConnected()) throw new Error("B not authed"); });
    const r = await server.call("tabs.list", {}, "work");
    expect(r).toEqual({ from: "B" });
    wsB.close();
  });

  it("accepts an mcp-proxy-hello and hands off to the registered handler", async () => {
    const handoff = vi.fn();
    server.setProxyHandler((ws) => handoff(ws));

    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "mcp-proxy-hello", token: "secret-token" }));

    await vi.waitFor(() => expect(handoff).toHaveBeenCalledTimes(1));
    const [receivedWs] = handoff.mock.calls[0]!;
    expect(receivedWs.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it("closes an mcp-proxy-hello with wrong token (4003)", async () => {
    server.setProxyHandler(() => { /* would be invoked on success */ });
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "mcp-proxy-hello", token: "WRONG" }));
    const code = await new Promise<number>((r) => ws.once("close", (c) => r(c)));
    expect(code).toBe(4003);
  });

  it("closes an mcp-proxy-hello (4011) when no handler is registered", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "mcp-proxy-hello", token: "secret-token" }));
    const code = await new Promise<number>((r) => ws.once("close", (c) => r(c)));
    expect(code).toBe(4011);
  });

  it("after proxy handoff the socket is not in the extensions map", async () => {
    let handedOffWs: WebSocket | undefined;
    server.setProxyHandler((ws) => { handedOffWs = ws as unknown as WebSocket; });

    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "mcp-proxy-hello", token: "secret-token" }));
    await vi.waitFor(() => expect(handedOffWs).toBeDefined());

    expect(server.listProfiles()).toEqual([]);
    expect(server.isConnected()).toBe(false);
    ws.close();
  });

  it("regular extension hello still works after a failed proxy hello on a different socket", async () => {
    const bad = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => bad.once("open", () => r()));
    bad.send(JSON.stringify({ type: "mcp-proxy-hello", token: "WRONG" }));
    await new Promise<void>((r) => bad.once("close", () => r()));

    const good = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => good.once("open", () => r()));
    good.send(JSON.stringify({ type: "hello", token: "secret-token", profile: "work" }));
    good.on("message", (raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method) good.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }));
    });
    await vi.waitFor(() => { if (!server.isConnected()) throw new Error("not authed"); });
    const r = await server.call("tabs.list", {}, "work");
    expect(r).toEqual({ ok: true });
    good.close();
  });

  it("ignores {type:'ping'} frames after auth without breaking pending calls", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "hello", token: "secret-token" }));
    await vi.waitFor(() => { if (!server.isConnected()) throw new Error("not authed"); });

    // Fire a ping BEFORE the call — must not affect the pending RPC.
    ws.send(JSON.stringify({ type: "ping" }));

    ws.on("message", (raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "tabs.list") {
        // Another ping in the middle of handling — server must ignore.
        ws.send(JSON.stringify({ type: "ping" }));
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: [] }));
      }
    });

    const result = await server.call("tabs.list", {});
    expect(result).toEqual([]);
    ws.close();
  });

  // Regression: a leader shutting down while follower MCP proxies were
  // connected never finished close() — wss.close() waits for every client —
  // so the process lingered as a hub without an extension, keeping the
  // followers attached to it instead of letting them reconnect elsewhere.
  it("close() completes and drops follower proxy sockets even while they stay open", async () => {
    server.setProxyHandler(() => { /* follower keeps its socket open */ });
    const follower = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => follower.once("open", () => r()));
    follower.send(JSON.stringify({ type: "mcp-proxy-hello", token: "secret-token" }));
    const followerClosed = new Promise<void>((r) => follower.once("close", () => r()));
    await new Promise((r) => setTimeout(r, 50));

    const closed = server.close().then(() => "closed" as const);
    const winner = await Promise.race([closed, new Promise((r) => setTimeout(() => r("hung"), 2_000))]);
    expect(winner).toBe("closed");
    await followerClosed;
    expect(follower.readyState).toBe(WebSocket.CLOSED);
  });

  // --- extension → hub requests and hub → extension events (side-panel chat) ---

  async function connectExtension(profile: string): Promise<{ ws: WebSocket; frames: any[] }> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const frames: any[] = [];
    ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "hello", token: "secret-token", profile, label: profile }));
    await vi.waitFor(() => {
      if (!server.listProfiles().some((p) => p.tag === profile)) throw new Error(`${profile} not authed`);
    });
    return { ws, frames };
  }

  it("hands the proxy hello's session metadata to the proxy handler", async () => {
    const handoff = vi.fn();
    server.setProxyHandler((_ws, hello) => handoff(hello));
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ type: "mcp-proxy-hello", token: "secret-token", sessionId: "mcp-1", cwd: "/w/app", pid: 99 }));
    await vi.waitFor(() => expect(handoff).toHaveBeenCalledTimes(1));
    expect(handoff.mock.calls[0]![0]).toEqual({ type: "mcp-proxy-hello", token: "secret-token", sessionId: "mcp-1", cwd: "/w/app", pid: 99 });
    ws.close();
  });

  it("answers JSON-RPC requests from an authenticated extension via the request handler", async () => {
    const seen: Array<{ method: string; params: unknown; profile: string }> = [];
    server.setRequestHandler(async (method, params, from) => {
      seen.push({ method, params, profile: from.profile });
      return { echoed: params };
    });
    const { ws, frames } = await connectExtension("work");
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "c1", method: "chat.listSessions", params: { includeDisconnected: true } }));
    await vi.waitFor(() => expect(frames.find((f) => f.id === "c1")).toBeDefined());
    expect(frames.find((f) => f.id === "c1")).toEqual({ jsonrpc: "2.0", id: "c1", result: { echoed: { includeDisconnected: true } } });
    expect(seen).toEqual([{ method: "chat.listSessions", params: { includeDisconnected: true }, profile: "work" }]);
    ws.close();
  });

  it("returns handler errors (with their code) and method-not-found when no handler is set", async () => {
    const { ws, frames } = await connectExtension("work");
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "c1", method: "chat.listSessions", params: {} }));
    await vi.waitFor(() => expect(frames.find((f) => f.id === "c1")).toBeDefined());
    expect(frames.find((f) => f.id === "c1").error.code).toBe(-32601);

    server.setRequestHandler(async () => {
      throw Object.assign(new Error("bad params"), { code: -32602 });
    });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "c2", method: "chat.sendMessage", params: {} }));
    await vi.waitFor(() => expect(frames.find((f) => f.id === "c2")).toBeDefined());
    expect(frames.find((f) => f.id === "c2")).toEqual({ jsonrpc: "2.0", id: "c2", error: { code: -32602, message: "bad params" } });

    server.setRequestHandler(async () => {
      throw new Error("plain failure");
    });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: "c3", method: "chat.sendMessage", params: {} }));
    await vi.waitFor(() => expect(frames.find((f) => f.id === "c3")).toBeDefined());
    expect(frames.find((f) => f.id === "c3").error).toEqual({ code: -32000, message: "plain failure" });
    ws.close();
  });

  it("extension requests and responses to server calls share the socket without cross-talk", async () => {
    let releaseHub!: () => void;
    server.setRequestHandler(() => new Promise((r) => { releaseHub = () => r({ from: "hub" }); }));
    const { ws, frames } = await connectExtension("work");
    // The extension answers our tool call only after sending its own request.
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "tabs.list") {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "chat.listSessions", params: {} }));
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: [{ tabId: 3 }] }));
      }
    });
    const toolResult = await server.call("tabs.list", {}, "work");
    expect(toolResult).toEqual([{ tabId: 3 }]);
    // Same numeric id (1) in the other direction is a separate id space.
    releaseHub();
    await vi.waitFor(() => expect(frames.find((f) => f.id === 1 && "result" in f)).toBeDefined());
    expect(frames.find((f) => f.id === 1 && "result" in f).result).toEqual({ from: "hub" });
    ws.close();
  });

  it("broadcastEvent pushes schema-checked event frames to every connected profile", async () => {
    const a = await connectExtension("work");
    const b = await connectExtension("personal");
    const ev = {
      type: "event" as const,
      event: "chat.sessions" as const,
      data: {
        sessions: [{
          sessionId: "mcp-1", title: "Claude Code · app", kind: "agent" as const, state: "unsupported" as const,
          clientName: "claude-code", directory: "/w/app", updatedAt: 1,
        }],
        opencode: { state: "unavailable" as const, directories: [] },
      },
    };
    server.broadcastEvent(ev);
    await vi.waitFor(() => {
      expect(a.frames).toContainEqual(ev);
      expect(b.frames).toContainEqual(ev);
    });
    expect(() => server.broadcastEvent({ type: "event", event: "chat.nope" } as any)).toThrow();
    a.ws.close(); b.ws.close();
  });

  it("ignores requests from a socket that never authenticated", async () => {
    const handler = vi.fn(async () => ({}));
    server.setRequestHandler(handler);
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "chat.listSessions", params: {} }));
    const code = await new Promise<number>((r) => ws.once("close", (c) => r(c)));
    expect(code).toBe(4003);
    expect(handler).not.toHaveBeenCalled();
  });

  // Web pages can compute the derived pairing token (timezone + OS), so the
  // token alone can't keep them out: the handshake's Origin must.
  it("refuses WebSocket handshakes from web pages, before any token is checked", async () => {
    const handoff = vi.fn();
    server.setProxyHandler(() => handoff());
    for (const origin of ["https://evil.example", "http://localhost:3000", "null", "file://"]) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
      const status = await new Promise<number | string>((resolve) => {
        ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.once("open", () => resolve("opened"));
        ws.once("error", () => resolve("error"));
      });
      expect(status, origin).toBe(401);
    }
    expect(handoff).not.toHaveBeenCalled();
    expect(server.isConnected()).toBe(false);
  });

  it("accepts the Chrome extension's origin and origin-less local clients", async () => {
    const ext = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" });
    await new Promise<void>((r) => ext.once("open", () => r()));
    ext.send(JSON.stringify({ type: "hello", token: "secret-token", profile: "work" }));
    await vi.waitFor(() => { if (!server.isConnected()) throw new Error("not authed"); });
    ext.close();

    const local = new WebSocket(`ws://127.0.0.1:${port}`);
    await expect(new Promise<void>((r, j) => { local.once("open", () => r()); local.once("error", j); })).resolves.toBeUndefined();
    local.close();

    const bogusExt = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "chrome-extension://not-an-extension-id" });
    const status = await new Promise<number | string>((resolve) => {
      bogusExt.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      bogusExt.once("open", () => resolve("opened"));
    });
    expect(status).toBe(401);
  });
});

describe("isAllowedOrigin", () => {
  it("allows no origin and Chromium extension origins only", () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin("chrome-extension://abcdefghijklmnopabcdefghijklmnop")).toBe(true);
    expect(isAllowedOrigin("chrome-extension://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP")).toBe(false);
    expect(isAllowedOrigin("https://example.com")).toBe(false);
    expect(isAllowedOrigin("null")).toBe(false);
    expect(isAllowedOrigin("")).toBe(false);
  });
});
