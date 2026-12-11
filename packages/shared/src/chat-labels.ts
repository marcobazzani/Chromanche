/**
 * Display helpers for side-panel chat sessions, shared by the hub (session
 * titles) and the side panel (banners), so both name agents the same way.
 */

const KNOWN_CLIENTS: Record<string, string> = {
  "claude-code": "Claude Code",
  "claude-ai": "Claude",
  opencode: "OpenCode",
  codex: "Codex",
  "codex-mcp-client": "Codex",
  "github-copilot-cli": "Copilot CLI",
  "copilot-cli": "Copilot CLI",
  cursor: "Cursor",
  "cursor-vscode": "Cursor",
  "gemini-cli": "Gemini CLI",
};

/** "claude-code" → "Claude Code"; unknown MCP client names pass through. */
export function prettyClientName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  return KNOWN_CLIENTS[name.toLowerCase()] ?? name;
}

/** Last segment of a POSIX or Windows path ("/Users/me/shop" → "shop"). */
export function folderName(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? cwd;
}

/** "Claude Code · shop" — who an agent is and where it runs. */
export function agentLabel(agent: { clientName?: string | undefined; cwd?: string | undefined; pid?: number | undefined }): string {
  const client = prettyClientName(agent.clientName) ?? "Agent";
  const where = folderName(agent.cwd) ?? (agent.pid ? `pid ${agent.pid}` : undefined);
  return where ? `${client} · ${where}` : client;
}
