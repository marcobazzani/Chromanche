import { describe, expect, it } from "vitest";
import { AgentRegistry, isOpenCode, mintAgentId } from "../src/agents.js";
import { agentSession, openCodeSession } from "../src/chat.js";
import { noteClientInfo, type ProxyIdentity } from "../src/proxy.js";
import { ChatSessionInfoSchema, ProxyHelloSchema } from "@chromanche/shared";

const flush = () => new Promise<void>((r) => queueMicrotask(r));

describe("AgentRegistry (connected MCP clients)", () => {
  it("lists connected clients with what initialize told us", () => {
    const reg = new AgentRegistry(() => 1000);
    const a = reg.connect({ sessionId: "mcp-a", cwd: "/w/shop", pid: 42 });
    expect(reg.list()).toEqual([{ id: "mcp-a", cwd: "/w/shop", pid: 42, connectedAt: 1000 }]);
    a.setClientInfo({ name: "claude-code", version: "2.1.0" });
    expect(reg.list()[0]).toMatchObject({ clientName: "claude-code", clientVersion: "2.1.0" });
    a.disconnect();
    expect(reg.list()).toEqual([]);
  });

  it("mints ids for older proxies and rejects malformed ones", () => {
    const reg = new AgentRegistry();
    expect(reg.connect({}).id).toMatch(/^mcp-[0-9a-f]{12}$/);
    expect(reg.connect({ sessionId: "has spaces" }).id).toMatch(/^mcp-/);
    expect(mintAgentId()).not.toBe(mintAgentId());
  });

  it("takes clientInfo from the hello when the client initialized against an earlier hub", () => {
    const reg = new AgentRegistry();
    const a = reg.connect({ sessionId: "mcp-a", cwd: "/w", clientName: "opencode", clientVersion: "2.4.4" });
    expect(reg.list()[0]).toMatchObject({ clientName: "opencode", clientVersion: "2.4.4" });
    // A server that never saw initialize reports nothing — that mustn't erase it.
    a.setClientInfo(undefined);
    expect(reg.openCodeDirectories()).toEqual(["/w"]);
  });

  it("a reconnect with the same id replaces the old entry; the stale handle can't remove it", () => {
    const reg = new AgentRegistry();
    const first = reg.connect({ sessionId: "mcp-a", cwd: "/old" });
    const second = reg.connect({ sessionId: "mcp-a", cwd: "/new" });
    first.disconnect();
    first.setClientInfo({ name: "opencode" });
    expect(reg.list()).toEqual([expect.objectContaining({ id: "mcp-a", cwd: "/new" })]);
    expect(reg.list()[0]!.clientName).toBeUndefined();
    second.disconnect();
    expect(reg.list()).toEqual([]);
  });

  it("knows the folders where OpenCode runs Chromanche", () => {
    const reg = new AgentRegistry();
    reg.connect({ sessionId: "1", cwd: "/w/shop" }).setClientInfo({ name: "opencode", version: "2.4.4" });
    reg.connect({ sessionId: "2", cwd: "/w/api" }).setClientInfo({ name: "opencode" });
    reg.connect({ sessionId: "3", cwd: "/w/shop" }).setClientInfo({ name: "opencode" });
    reg.connect({ sessionId: "4", cwd: "/w/other" }).setClientInfo({ name: "claude-code" });
    reg.connect({ sessionId: "5", cwd: "/w/pending" }); // not initialized yet
    expect(reg.openCodeDirectories()).toEqual(["/w/api", "/w/shop"]);
  });

  it("notifies listeners once per tick of changes", async () => {
    const reg = new AgentRegistry();
    let calls = 0;
    reg.onChange(() => calls++);
    const a = reg.connect({ sessionId: "a" });
    a.setClientInfo({ name: "opencode" });
    reg.connect({ sessionId: "b" });
    await flush();
    expect(calls).toBe(1);
    a.setClientInfo({ name: "opencode" }); // no change
    await flush();
    expect(calls).toBe(1);
  });

  it("isOpenCode matches OpenCode's MCP client name only", () => {
    expect(isOpenCode("opencode")).toBe(true);
    expect(isOpenCode("OpenCode")).toBe(true);
    expect(isOpenCode("claude-code")).toBe(false);
    expect(isOpenCode("my-opencode-fork")).toBe(false);
    expect(isOpenCode(undefined)).toBe(false);
  });

  it("a proxy remembers the clientInfo of the initialize it forwards (for its hello to a later hub)", () => {
    const identity: ProxyIdentity = { sessionId: "mcp-a", cwd: "/w", pid: 1 };
    noteClientInfo(identity, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(identity.clientName).toBeUndefined();
    noteClientInfo(identity, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "opencode", version: "2.4.4" } } });
    expect(identity).toMatchObject({ clientName: "opencode", clientVersion: "2.4.4" });
    expect(ProxyHelloSchema.parse({ type: "mcp-proxy-hello", token: "tokentoken", ...identity })).toMatchObject({ clientName: "opencode" });
    noteClientInfo(undefined, { jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
  });
});

describe("side-panel session entries", () => {
  it("other MCP clients show up as browser-only agents", () => {
    const s = agentSession({ id: "mcp-1", clientName: "claude-code", cwd: "/Users/me/shop", connectedAt: 5 });
    expect(s).toEqual({
      sessionId: "mcp-1",
      kind: "agent",
      title: "Claude Code · shop",
      state: "unsupported",
      clientName: "claude-code",
      directory: "/Users/me/shop",
      updatedAt: 5,
    });
    expect(ChatSessionInfoSchema.parse(s)).toEqual(s);
  });

  it("OpenCode sessions keep their title and folder", () => {
    const s = openCodeSession({ id: "ses_1", title: "  Fix login  ", location: { directory: "/w/shop" }, time: { created: 1, updated: 9 } }, "busy");
    expect(s).toEqual({ sessionId: "ses_1", kind: "opencode", title: "Fix login", state: "busy", clientName: "opencode", directory: "/w/shop", updatedAt: 9 });
    expect(openCodeSession({ id: "ses_2", location: { directory: "/w" }, time: { created: 1, updated: 1 } }, "idle").title).toBe("Untitled session");
  });
});
