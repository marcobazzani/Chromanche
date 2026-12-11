import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { AgentHandle } from "./agents.js";
import type { BridgeServer } from "./bridge.js";
import { buildTools } from "./tools.js";

export const SERVER_NAME = "chromanche";
export const SERVER_VERSION = "0.14.0";

export interface McpServerDeps {
  bridge: BridgeServer;
  /** This MCP session in the hub's registry of connected clients. */
  agent: AgentHandle;
  /** Appended to "no extension connected" errors (under WSL: how to pair by hand). */
  notConnectedHelp?: string | undefined;
}

type ToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> };

/** A fresh MCP Server wired to our tool set. One per stdio or proxy session. */
export function buildMcpServer({ bridge, agent, notConnectedHelp }: McpServerDeps): Server {
  const tools = buildTools(bridge, { notConnectedHelp });
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  // The side panel tells OpenCode (chat works) from other clients by clientInfo.
  const syncClientInfo = () => agent.setClientInfo(server.getClientVersion());
  server.oninitialized = syncClientInfo;
  server.onclose = () => agent.disconnect();

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: zodToJsonSchema(t.inputSchema) as Record<string, unknown>,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    syncClientInfo();
    const t = (tools as Record<string, (typeof tools)[keyof typeof tools]>)[req.params.name];
    if (!t) throw new Error(`unknown tool ${req.params.name}`);
    return (t.handler as (p: unknown) => Promise<ToolResult>)(req.params.arguments ?? {});
  });

  return server;
}
