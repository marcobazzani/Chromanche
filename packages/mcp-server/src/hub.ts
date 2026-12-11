import { AgentRegistry } from "./agents.js";
import type { BridgeServer } from "./bridge.js";
import { ChatService, type ChatServiceOptions } from "./chat.js";
import { createHubRpcHandler } from "./chat-rpc.js";
import { OpenCodeClient, type OpenCodeClientOptions } from "./opencode.js";
import { buildMcpServer } from "./server.js";
import { WebSocketServerTransport } from "./ws-transport.js";

export interface HubOptions {
  /** Appended to "no extension connected" errors (under WSL: how to pair by hand). */
  notConnectedHelp?: string | undefined;
  opencode?: OpenCodeClientOptions;
  chat?: Partial<Pick<ChatServiceOptions, "sessionsPerDirectory" | "refreshDelayMs" | "updateDelayMs">>;
}

export interface Hub {
  agents: AgentRegistry;
  chat: ChatService;
  close(): void;
}

/**
 * Leader wiring around a listening bridge: tracks which MCP clients are
 * attached (every follower proxy gets its own MCP Server), and answers the
 * side panel's chat requests through OpenCode's local service, pushing the
 * resulting events to every Chrome profile.
 */
export function startHub(bridge: BridgeServer, opts: HubOptions = {}): Hub {
  const agents = new AgentRegistry();
  const chat = new ChatService({
    agents,
    opencode: new OpenCodeClient(opts.opencode),
    emit: (ev) => bridge.broadcastEvent(ev),
    ...opts.chat,
  });
  bridge.setRequestHandler(createHubRpcHandler(chat));

  bridge.setProxyHandler((ws, hello) => {
    const agent = agents.connect({
      sessionId: hello.sessionId,
      cwd: hello.cwd,
      pid: hello.pid,
      clientName: hello.clientName,
      clientVersion: hello.clientVersion,
    });
    const server = buildMcpServer({ bridge, agent, notConnectedHelp: opts.notConnectedHelp });
    const transport = new WebSocketServerTransport(ws);
    server.connect(transport).catch((err) =>
      console.error("[chromanche] proxy server connect error:", err),
    );
    console.error("[chromanche] accepted a follower MCP proxy connection.");
  });
  return { agents, chat, close: () => chat.close() };
}
