import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { BridgeServer } from "./bridge.js";
import type { ChatConnection } from "./chat-hub.js";
import { buildChatPrompt, CHAT_PROMPT, CHAT_PROMPT_NAME } from "./chat-prompt.js";
import { buildTools, type ToolCallExtra } from "./tools.js";

export const SERVER_NAME = "chromanche";
export const SERVER_VERSION = "0.14.0";

export interface McpServerDeps {
  bridge: BridgeServer;
  /** This MCP session's handle on the hub's side-panel chat. */
  chat: ChatConnection;
  /** Appended to "no extension connected" errors (under WSL: how to pair by hand). */
  notConnectedHelp?: string | undefined;
}

type ToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> };

/** A fresh MCP Server wired to our tools and prompts. One per stdio or proxy session. */
export function buildMcpServer({ bridge, chat, notConnectedHelp }: McpServerDeps): Server {
  const tools = buildTools(bridge, { notConnectedHelp, chat });
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, prompts: {} } },
  );

  // The side panel labels sessions by MCP client ("Claude Code · my-project").
  const syncClientInfo = () => chat.setClientInfo(server.getClientVersion());
  server.oninitialized = syncClientInfo;
  server.onclose = () => chat.disconnect();

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: zodToJsonSchema(t.inputSchema) as Record<string, unknown>,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    syncClientInfo();
    const t = (tools as Record<string, (typeof tools)[keyof typeof tools]>)[req.params.name];
    if (!t) throw new Error(`unknown tool ${req.params.name}`);
    const handler = t.handler as (p: unknown, extra?: ToolCallExtra) => Promise<ToolResult>;
    return handler(req.params.arguments ?? {}, { signal: extra.signal });
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [CHAT_PROMPT],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    if (req.params.name !== CHAT_PROMPT_NAME) throw new Error(`unknown prompt ${req.params.name}`);
    return buildChatPrompt(req.params.arguments?.session);
  });

  return server;
}
