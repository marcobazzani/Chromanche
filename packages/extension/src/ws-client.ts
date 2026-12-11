import type { Dispatcher } from "./dispatcher.js";
import {
  RpcRequestSchema,
  RpcResponseSchema,
  ServerEventSchema,
  type RpcResponse,
  type ServerEvent,
} from "@chromanche/shared";

export function nextBackoffMs(attempt: number): number {
  return Math.min(500 * 2 ** attempt, 30_000);
}

export type WsStatus = "connecting" | "open" | "authed" | "closed" | "badToken";

export interface WsClientOptions {
  url: string | (() => Promise<string>);
  getToken: () => Promise<string | null>;
  /** Optional — returns the profile tag + human label to send in the hello frame. */
  getIdentity?: () => Promise<{ profile: string; label: string } | null>;
  onStatus: (status: WsStatus) => void;
  /** Event frames the server pushes (side-panel chat updates). */
  onEvent?: (event: ServerEvent) => void;
  /** How long call() waits for the server's answer. Default 15s. */
  callTimeoutMs?: number;
}

/** Error from a call() to the server, with the JSON-RPC error code when there is one. */
export class ServerCallError extends Error {
  constructor(message: string, public readonly code?: number) {
    super(message);
  }
}

interface PendingCall {
  ws: WebSocket;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Single-connection WebSocket client with reconnect.
 *
 * Both directions share the socket: the server sends JSON-RPC requests (tool
 * calls) that the dispatcher answers, and call() sends requests to the server
 * (the side panel's chat methods) whose responses come back on the same
 * socket. The server also pushes {type: "event"} frames.
 *
 * Invariant: at most ONE connection attempt / reconnect loop is alive. The
 * service worker calls start() several times during startup (module load,
 * runtime.onInstalled / onStartup, a pairing change in storage) while
 * connect() is async; without single-flighting, parallel loops would each
 * schedule reconnects and periodically close the live socket — dropping
 * in-flight tool calls with "extension disconnected".
 */
export class WsClient {
  private ws?: WebSocket | undefined;
  private attempt = 0;
  private closedByUs = false;
  private reconnectTimer?: ReturnType<typeof setTimeout> | undefined;
  private pendingIdentity: { profile: string; label: string } | null = null;
  /** Bumped by every connect()/stop(); an in-flight connect() whose generation is stale aborts. */
  private generation = 0;
  /** True while connect() is between its first await and creating the socket. */
  private connecting = false;
  /** The hello went out on the current socket. */
  private authed = false;
  private calls = new Map<string, PendingCall>();
  private callSeq = 0;

  constructor(private opts: WsClientOptions, private dispatcher: Dispatcher) {}

  /**
   * Connect unless a connection is already open or being established.
   * After stop() (closedByUs) it always reconnects — that's how pairing
   * changes take effect.
   */
  start() {
    this.clearReconnectTimer();
    if (!this.closedByUs && (this.connecting || this.socketAlive())) return;
    this.closedByUs = false;
    void this.connect();
  }

  ping(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ type: "ping" })); } catch { /* ignore */ }
    }
  }

  /** True once the hello went out on an open socket (calls can be sent). */
  isReady(): boolean {
    return this.authed && !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /** Send a JSON-RPC request to the server and wait for its answer. */
  call<T = unknown>(method: string, params: unknown, timeoutMs = this.opts.callTimeoutMs ?? 15_000): Promise<T> {
    const ws = this.ws;
    if (!ws || !this.isReady()) {
      return Promise.reject(new ServerCallError("not connected to the Chromanche MCP server"));
    }
    const id = `x${++this.callSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new ServerCallError(
          `the Chromanche MCP server did not answer ${method} within ${Math.round(timeoutMs / 1000)}s — it may be an older version without side-panel chat`,
        ));
      }, timeoutMs);
      this.calls.set(id, { ws, resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch {
        clearTimeout(timer);
        this.calls.delete(id);
        reject(new ServerCallError("not connected to the Chromanche MCP server"));
      }
    });
  }

  stop() {
    this.closedByUs = true;
    this.clearReconnectTimer();
    this.generation++; // abort any in-flight connect()
    this.connecting = false;
    // Disown BEFORE closing: the close event arrives asynchronously — after a
    // following start() may already have reset closedByUs — and must not be
    // mistaken for a drop of the active socket (that would spawn a stray
    // reconnect loop).
    const ws = this.ws;
    this.ws = undefined;
    this.authed = false;
    if (ws) this.failCalls(ws, "connection to the Chromanche MCP server was reset");
    try { ws?.close(); } catch { /* ignore */ }
  }

  private socketAlive(): boolean {
    return !!this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING);
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private scheduleReconnect() {
    this.clearReconnectTimer();
    const delay = nextBackoffMs(this.attempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delay);
  }

  private failCalls(ws: WebSocket, reason: string) {
    for (const [id, c] of this.calls) {
      if (c.ws !== ws) continue;
      clearTimeout(c.timer);
      this.calls.delete(id);
      c.reject(new ServerCallError(reason));
    }
  }

  private settleCall(resp: RpcResponse) {
    const c = this.calls.get(String(resp.id));
    if (!c) return; // unknown or timed-out id → drop
    clearTimeout(c.timer);
    this.calls.delete(String(resp.id));
    if (resp.error) c.reject(new ServerCallError(resp.error.message, resp.error.code));
    else c.resolve(resp.result);
  }

  private async connect() {
    const gen = ++this.generation;
    this.connecting = true;
    try {
      const token = await this.opts.getToken();
      if (gen !== this.generation) return;
      if (!token) {
        this.opts.onStatus("badToken");
        return;
      }
      const identity = this.opts.getIdentity
        ? await this.opts.getIdentity().catch(() => null)
        : null;
      if (gen !== this.generation) return;
      this.pendingIdentity = identity;
      const url = typeof this.opts.url === "function" ? await this.opts.url() : this.opts.url;
      if (gen !== this.generation) return;
      // A lingering socket from an older generation: disown, then close, so
      // its close handler sees this.ws !== ws and skips reconnect-scheduling.
      if (this.ws) {
        const stale = this.ws;
        this.ws = undefined;
        this.authed = false;
        this.failCalls(stale, "connection to the Chromanche MCP server was reset");
        try { stale.close(); } catch { /* ignore */ }
      }
      this.opts.onStatus("connecting");
      const ws = new WebSocket(url);
      this.ws = ws;
      this.attach(ws, token);
    } finally {
      if (gen === this.generation) this.connecting = false;
    }
  }

  private attach(ws: WebSocket, token: string) {
    // All listeners capture `ws` locally so a late event from a stale socket
    // can't act on the replacement socket.
    ws.addEventListener("open", () => {
      if (this.ws !== ws) return; // stale socket — ignore
      if (ws.readyState !== WebSocket.OPEN) return;
      this.opts.onStatus("open");
      const hello: { type: "hello"; token: string; profile?: string; label?: string } = {
        type: "hello",
        token,
      };
      if (this.pendingIdentity) {
        hello.profile = this.pendingIdentity.profile;
        hello.label = this.pendingIdentity.label;
      }
      try {
        ws.send(JSON.stringify(hello));
      } catch {
        // racing close → let the close handler drive reconnect
        return;
      }
      this.authed = true;
      this.opts.onStatus("authed");
      this.attempt = 0;
    });
    ws.addEventListener("message", async (ev) => {
      if (this.ws !== ws) return;
      let parsed: unknown;
      try { parsed = JSON.parse(ev.data as string); } catch { return; }
      if (typeof parsed !== "object" || parsed === null) return;
      // Server push (side-panel chat updates).
      if ((parsed as { type?: unknown }).type === "event") {
        const event = ServerEventSchema.safeParse(parsed);
        if (event.success) {
          try { this.opts.onEvent?.(event.data); } catch { /* a listener bug must not kill the socket */ }
        }
        return;
      }
      // A request from the server: a tool call for the dispatcher.
      if ("method" in parsed) {
        const req = RpcRequestSchema.safeParse(parsed);
        if (!req.success) return;
        const resp = await this.dispatcher.handle(req.data);
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify(resp)); } catch { /* ignore */ }
        }
        return;
      }
      // Otherwise: the answer to one of our call()s.
      const resp = RpcResponseSchema.safeParse(parsed);
      if (resp.success) this.settleCall(resp.data);
    });
    ws.addEventListener("close", (ev) => {
      // Only the active socket's close drives reconnect.
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.authed = false;
      this.failCalls(ws, "connection to the Chromanche MCP server closed");
      this.opts.onStatus(ev.code === 4003 ? "badToken" : "closed");
      if (this.closedByUs) return;
      this.scheduleReconnect();
    });
    ws.addEventListener("error", () => { /* swallow; close will follow */ });
  }
}
