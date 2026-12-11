import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { BridgeServer } from "./bridge.js";
import { mintChatId } from "./chat-hub.js";
import { loadConfig, type Config } from "./config.js";
import { startHub } from "./hub.js";
import { runProxy, type ProxyIdentity } from "./proxy.js";
import { becomeLeaderWithRetry } from "./leader-retry.js";
import { buildMcpServer } from "./server.js";

/** Leader role: bind the port, host extensions + proxies, speak stdio MCP to parent Claude Code. */
async function runLeader(
  cfg: Config,
  identity: ProxyIdentity,
  beforeStdio?: () => JSONRPCMessage[],
): Promise<void> {
  const bridge = new BridgeServer({ token: cfg.token, timeoutMs: cfg.timeoutMs });
  await bridge.listen(cfg.port);
  console.error(
    `[chromanche] leader on ws://127.0.0.1:${cfg.port}. Token: ${cfg.token.slice(0, 8)}... (${cfg.pairingMode}; file: ${cfg.tokenFile})`,
  );
  if (cfg.pairingHelp) {
    for (const line of cfg.pairingHelp.split("\n")) console.error(`[chromanche] ${line}`);
  }

  // Side-panel chat + follower Claude Code sessions (WS proxy handshake).
  const hub = startHub(bridge, { notConnectedHelp: cfg.pairingHelp });

  // Host this session's own stdio MCP as usual.
  const inherited = beforeStdio?.() ?? [];
  const chat = hub.connect(identity);
  const server = buildMcpServer({ bridge, chat, notConnectedHelp: cfg.pairingHelp });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  for (const msg of inherited) transport.onmessage?.(msg);

  const shutdown = () => {
    hub.close();
    bridge.close().catch((err) => console.error("[chromanche] close error:", err))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  const cfg = await loadConfig();
  const flags = new Set(process.argv.slice(2));
  // Identifies this MCP client session in the side panel — kept when a
  // follower takes over as leader, so its chat session keeps its id.
  const identity: ProxyIdentity = { sessionId: mintChatId("mcp"), cwd: process.cwd(), pid: process.pid };

  // Explicit proxy mode: never bind, just join whoever's the leader.
  if (flags.has("--proxy")) {
    await runProxy(cfg, { identity });
    return;
  }

  // Default: try to become leader, retrying through a transient EADDRINUSE.
  // If the port is still taken once the retries run out, a real leader is
  // live — join it as proxy.
  const attempt = await becomeLeaderWithRetry(() => runLeader(cfg, identity));
  if (attempt.leader) return;
  console.error(
    `[chromanche] port ${cfg.port} still in use after retrying — another Claude Code session is the leader. Joining as proxy.`,
  );
  await runProxy(cfg, {
    identity,
    takeover: async (stopProxy) => {
      try {
        await runLeader(cfg, identity, stopProxy);
        console.error("[chromanche] hub went away — took over as leader.");
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE") return false;
        throw err;
      }
    },
  });
}

main().catch((err) => {
  console.error("[chromanche] fatal:", err);
  process.exit(1);
});
