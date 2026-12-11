import { randomBytes } from "node:crypto";

/**
 * The MCP client sessions ("harnesses") attached to the hub: the leader's own
 * stdio session and each follower proxy. The side panel uses this to tell
 * OpenCode (chat works) from other clients (browser control only), and to
 * know in which folders OpenCode runs Chromanche.
 */

export interface AgentInfo {
  /** Stable per MCP server process; survives a follower taking over as leader. */
  id: string;
  /** From MCP initialize; undefined until the client has initialized. */
  clientName?: string;
  clientVersion?: string;
  cwd?: string;
  pid?: number;
  connectedAt: number;
}

export interface AgentHandle {
  readonly id: string;
  /** MCP clientInfo from initialize (e.g. {name: "opencode"}). */
  setClientInfo(info: { name?: string; version?: string } | undefined): void;
  disconnect(): void;
}

export interface AgentMeta {
  /** Sent by the MCP server process; minted when missing (older proxies). */
  sessionId?: string | undefined;
  cwd?: string | undefined;
  pid?: number | undefined;
  /** Known up front when the client initialized against an earlier hub. */
  clientName?: string | undefined;
  clientVersion?: string | undefined;
}

const AGENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function mintAgentId(): string {
  return `mcp-${randomBytes(6).toString("hex")}`;
}

/** OpenCode's MCP client identifies itself as "opencode". */
export function isOpenCode(clientName: string | undefined): boolean {
  return !!clientName && /^opencode\b/i.test(clientName.trim());
}

export class AgentRegistry {
  private agents = new Map<string, AgentInfo & { generation: number }>();
  private listeners = new Set<() => void>();
  private changeQueued = false;

  constructor(private readonly now: () => number = Date.now) {}

  connect(meta: AgentMeta = {}): AgentHandle {
    const id = meta.sessionId && AGENT_ID_RE.test(meta.sessionId) ? meta.sessionId : mintAgentId();
    // The same MCP server process reconnected (e.g. its proxy socket dropped
    // and came back) before we saw the old socket close: the new one wins.
    const generation = (this.agents.get(id)?.generation ?? 0) + 1;
    const entry: AgentInfo & { generation: number } = { id, connectedAt: this.now(), generation };
    if (meta.cwd) entry.cwd = meta.cwd;
    if (meta.pid) entry.pid = meta.pid;
    if (meta.clientName?.trim()) entry.clientName = meta.clientName.trim();
    if (meta.clientVersion?.trim()) entry.clientVersion = meta.clientVersion.trim();
    this.agents.set(id, entry);
    this.changed();

    const current = () => {
      const e = this.agents.get(id);
      return e && e.generation === generation ? e : undefined;
    };
    return {
      id,
      setClientInfo: (info) => {
        const e = current();
        const name = info?.name?.trim();
        const version = info?.version?.trim();
        if (!e || !info || (name === e.clientName && version === e.clientVersion)) return;
        if (name) e.clientName = name;
        if (version) e.clientVersion = version;
        this.changed();
      },
      disconnect: () => {
        if (!current()) return;
        this.agents.delete(id);
        this.changed();
      },
    };
  }

  list(): AgentInfo[] {
    return [...this.agents.values()]
      .map(({ generation: _g, ...info }) => info)
      .sort((a, b) => a.connectedAt - b.connectedAt || a.id.localeCompare(b.id));
  }

  /** Folders where an OpenCode session has Chromanche connected. */
  openCodeDirectories(): string[] {
    return [...new Set(this.list().filter((a) => isOpenCode(a.clientName) && a.cwd).map((a) => a.cwd!))].sort();
  }

  /** Called (coalesced, once per tick) whenever agents connect, initialize or leave. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    if (this.changeQueued) return;
    this.changeQueued = true;
    queueMicrotask(() => {
      this.changeQueued = false;
      for (const l of [...this.listeners]) {
        try {
          l();
        } catch (err) {
          console.error("[chromanche] agent listener failed:", err);
        }
      }
    });
  }
}
