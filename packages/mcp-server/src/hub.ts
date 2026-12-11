import type { BridgeServer } from "./bridge.js";
import { ChatHub, type ChatHubOptions } from "./chat-hub.js";
import { createHubRpcHandler } from "./chat-rpc.js";
import { buildMcpServer } from "./server.js";
import { WebSocketServerTransport } from "./ws-transport.js";

export interface HubOptions {
  /** Appended to "no extension connected" errors (under WSL: how to pair by hand). */
  notConnectedHelp?: string | undefined;
  chat?: ChatHubOptions;
}

/**
 * Leader wiring around a listening bridge: the side-panel chat hub answers the
 * extension's chat.* requests and pushes its events to every Chrome profile,
 * and each follower proxy gets its own MCP Server bound to its chat session.
 */
export function startHub(bridge: BridgeServer, opts: HubOptions = {}): ChatHub {
  const hub = new ChatHub(opts.chat);
  bridge.setRequestHandler(createHubRpcHandler(hub));
  hub.onEvent((ev) => bridge.broadcastEvent(ev));

  bridge.setProxyHandler((ws, hello) => {
    const chat = hub.connect({ sessionId: hello.sessionId, cwd: hello.cwd, pid: hello.pid });
    const server = buildMcpServer({ bridge, chat, notConnectedHelp: opts.notConnectedHelp });
    const transport = new WebSocketServerTransport(ws);
    server.connect(transport).catch((err) =>
      console.error("[chromanche] proxy server connect error:", err),
    );
    console.error("[chromanche] accepted a follower MCP proxy connection.");
  });
  return hub;
}
