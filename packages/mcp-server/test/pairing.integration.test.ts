import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { build, type Options } from "tsup";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { derivePairing } from "@chromanche/shared";
import tsupConfig from "../tsup.config.js";
import { WSL_PORT, WSL_TOKEN_RE, isWsl } from "../src/wsl.js";
import { FakeOpenCode } from "./fake-opencode.js";

/**
 * Spawns the real MCP server binary (built from the current sources, so a
 * stale dist/ can't mask a regression) the way an MCP client does, with a
 * minimal, explicit environment, then plays the extension over the real
 * WebSocket with the credentials a user would use.
 *
 * WSL is simulated with WSL_DISTRO_NAME, which only takes effect on Linux
 * (isWsl() short-circuits elsewhere), so the WSL cases run in CI (Ubuntu)
 * and are skipped on macOS dev machines.
 *
 * TZ is pinned to an exotic zone so derived ports can never collide with a
 * live Chromanche instance on the developer's machine.
 */
const TZ = "Antarctica/Troll";
const PKG_DIR = fileURLToPath(new URL("..", import.meta.url));

let buildDir: string;
let entry: string;

beforeAll(async () => {
  buildDir = mkdtempSync(join(tmpdir(), "chromanche-pairing-build-"));
  await build({
    ...(tsupConfig as Options),
    entry: [join(PKG_DIR, "src", "index.ts")],
    outDir: buildDir,
    outExtension: () => ({ js: ".cjs" }),
    dts: false,
    clean: false,
    silent: true,
    config: false,
  });
  entry = join(buildDir, "index.cjs");
}, 60_000);

afterAll(() => {
  rmSync(buildDir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/** Also the pre-flight check: fail loudly rather than talk to a stranger on our port. */
async function waitPortFree(port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await portIsFree(port))) {
    if (Date.now() > deadline) throw new Error(`port ${port} is still in use; cannot run pairing test hermetically`);
    await sleep(50);
  }
}

const newHome = () => mkdtempSync(join(tmpdir(), "chromanche-pairing-home-"));
const tokenFile = (home: string) => join(home, ".chromanche", "token");

interface Spawned {
  client: Client;
  stderr: () => string;
  close: () => Promise<void>;
}

async function spawnServer(
  port: number,
  home: string,
  extraEnv: Record<string, string> = {},
  clientName = "pairing-test",
): Promise<Spawned> {
  await waitPortFree(port);
  // Deliberately minimal, like MCP clients that whitelist env vars. No
  // CHROMANCHE_* or WSL_* leaks in from the developer's shell.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TZ,
    ...extraEnv,
  };
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" });
  const client = new Client({ name: clientName, version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
  let buf = "";
  // Paused-mode stream: anything written before this listener is buffered, not lost.
  transport.stderr?.on("data", (d: Buffer) => {
    buf += d.toString();
  });
  return {
    client,
    stderr: () => buf,
    close: async () => {
      await client.close();
      // The SDK's close() doesn't wait for the child to exit; the next test
      // may reuse this port, so wait until the server has really let go.
      await waitPortFree(port);
    },
  };
}

async function connectExtension(port: number, token: string, profile: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "hello", token, profile, label: profile }));
  return ws;
}

async function listProfileTags(client: Client): Promise<string[]> {
  const r = await client.callTool({ name: "chromanche_list_profiles", arguments: {} });
  const content = r.content as Array<{ type: string; text: string }>;
  return (JSON.parse(content[0]!.text) as Array<{ tag: string }>).map((p) => p.tag);
}

/** A JSON-RPC request from the "extension" to the hub (what the side panel does through the service worker). */
function extensionCall<T = any>(ws: WebSocket, method: string, params: unknown): Promise<T> {
  const id = `c${Math.random().toString(16).slice(2)}`;
  return new Promise<T>((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id !== id) return;
      ws.off("message", onMessage);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result as T);
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

const WAIT = { timeout: 5000, interval: 50 };
const WSL_ENV = { WSL_DISTRO_NAME: "Ubuntu-Test" };

describe.runIf(process.platform === "linux")("pairing under WSL (simulated on Linux)", () => {
  it("listens on the fixed port with a random token; pasting it into the extension pairs", async () => {
    const home = newHome();
    const s = await spawnServer(WSL_PORT, home, WSL_ENV);
    try {
      await vi.waitFor(() => expect(s.stderr()).toContain(`leader on ws://127.0.0.1:${WSL_PORT}.`), WAIT);
      expect(s.stderr()).toContain(`(wsl; file: ${tokenFile(home)})`);
      expect(s.stderr()).toContain(`[chromanche] click the Chromanche toolbar icon in Chrome to open its side panel, open Settings (⚙), expand "Advanced — override pairing", set Port to ${WSL_PORT}`);
      const token = readFileSync(tokenFile(home), "utf8");
      expect(token).toMatch(WSL_TOKEN_RE);
      expect(statSync(tokenFile(home)).mode & 0o777).toBe(0o600);

      // What the user does in the side panel's pairing settings: port + token from ~/.chromanche/token.
      const ws = await connectExtension(WSL_PORT, token, "win-chrome");
      try {
        await vi.waitFor(async () => expect(await listProfileTags(s.client)).toEqual(["win-chrome"]), WAIT);
      } finally {
        ws.close();
      }
    } finally {
      await s.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects the timezone-derived token a not-yet-paired extension would send", async () => {
    const home = newHome();
    const s = await spawnServer(WSL_PORT, home, WSL_ENV);
    try {
      const derived = await derivePairing({ timezone: TZ, platform: "win" });
      const ws = await connectExtension(WSL_PORT, derived.token, "unpaired");
      const code = await new Promise<number>((r) => ws.once("close", (c) => r(c)));
      expect(code).toBe(4003);
      expect(await listProfileTags(s.client)).toEqual([]);
    } finally {
      await s.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps the same token across restarts, so the extension never has to be re-paired", async () => {
    const home = newHome();
    try {
      const first = await spawnServer(WSL_PORT, home, WSL_ENV);
      const token = readFileSync(tokenFile(home), "utf8");
      await first.close();

      const second = await spawnServer(WSL_PORT, home, WSL_ENV);
      try {
        expect(readFileSync(tokenFile(home), "utf8")).toBe(token);
        const ws = await connectExtension(WSL_PORT, token, "win-chrome");
        try {
          await vi.waitFor(async () => expect(await listProfileTags(second.client)).toEqual(["win-chrome"]), WAIT);
        } finally {
          ws.close();
        }
      } finally {
        await second.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("replaces a legacy derived token file from an earlier version", async () => {
    const home = newHome();
    mkdirSync(join(home, ".chromanche"), { recursive: true });
    writeFileSync(tokenFile(home), "2fe10176".repeat(8));
    const s = await spawnServer(WSL_PORT, home, WSL_ENV);
    try {
      expect(readFileSync(tokenFile(home), "utf8")).toMatch(WSL_TOKEN_RE);
    } finally {
      await s.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("while nothing is connected, tool calls return the pairing steps (but never the token)", async () => {
    const home = newHome();
    const s = await spawnServer(WSL_PORT, home, WSL_ENV);
    try {
      const token = readFileSync(tokenFile(home), "utf8");
      let message = "";
      try {
        const r = await s.client.callTool({ name: "tabs_list", arguments: {} });
        message = JSON.stringify(r);
      } catch (err) {
        message = String((err as Error).message);
      }
      expect(message).toContain("no extension connected");
      expect(message).toContain(`set Port to ${WSL_PORT}`);
      expect(message).toContain(`cat ${tokenFile(home)}`);
      expect(message).not.toContain(token);
    } finally {
      await s.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("CHROMANCHE_PORT / CHROMANCHE_TOKEN still override under WSL", async () => {
    const home = newHome();
    const port = WSL_PORT + 1;
    const s = await spawnServer(port, home, { ...WSL_ENV, CHROMANCHE_PORT: String(port), CHROMANCHE_TOKEN: "explicit-token-123" });
    try {
      await vi.waitFor(() => expect(s.stderr()).toContain(`leader on ws://127.0.0.1:${port}.`), WAIT);
      expect(s.stderr()).toContain("(explicit; file:");
      expect(s.stderr()).toContain(`set Port to ${port}`);
      const ws = await connectExtension(port, "explicit-token-123", "env-paired");
      try {
        await vi.waitFor(async () => expect(await listProfileTags(s.client)).toEqual(["env-paired"]), WAIT);
      } finally {
        ws.close();
      }
    } finally {
      await s.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
});

// On a real WSL dev box the kernel string marks us as WSL even with a clean env.
describe.runIf(!isWsl())("pairing outside WSL stays automatic", () => {
  it("derives port + token from timezone + platform, exactly what the extension computes", async () => {
    const expected = await derivePairing({ timezone: TZ, platform: process.platform });
    const home = newHome();
    const s = await spawnServer(expected.port, home);
    try {
      await vi.waitFor(() => expect(s.stderr()).toContain(`leader on ws://127.0.0.1:${expected.port}.`), WAIT);
      expect(s.stderr()).toContain("(derived; file:");
      expect(s.stderr()).not.toContain("paired by hand");
      expect(readFileSync(tokenFile(home), "utf8")).toBe(expected.token);
      const ws = await connectExtension(expected.port, expected.token, "auto-paired");
      try {
        await vi.waitFor(async () => expect(await listProfileTags(s.client)).toEqual(["auto-paired"]), WAIT);
      } finally {
        ws.close();
      }
    } finally {
      await s.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  it("a tool call with no extension gives the plain error, without WSL steps", async () => {
    const expected = await derivePairing({ timezone: TZ, platform: process.platform });
    const home = newHome();
    const s = await spawnServer(expected.port, home);
    try {
      let message = "";
      try {
        message = JSON.stringify(await s.client.callTool({ name: "tabs_list", arguments: {} }));
      } catch (err) {
        message = String((err as Error).message);
      }
      expect(message).toContain("no extension connected");
      expect(message).not.toContain("Advanced");
    } finally {
      await s.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  // Regression: a follower proxy whose hub exits used to be stranded. Nothing
  // rebinds the port after the hub is gone, so the proxy burned its whole
  // reconnect budget and exited with "hub ... has been unavailable for too
  // long" — the error MCP clients showed. The proxy must take over as leader.
  it("a follower proxy takes over as leader when its hub exits, and keeps serving tools", async () => {
    const expected = await derivePairing({ timezone: TZ, platform: process.platform });
    const home = newHome();
    const hub = await spawnServer(expected.port, home);
    await vi.waitFor(() => expect(hub.stderr()).toContain("leader on"), WAIT);

    const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TZ };
    const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" });
    const follower = new Client({ name: "follower", version: "0.0.0" }, { capabilities: {} });
    let followerErr = "";
    try {
      await follower.connect(transport);
      transport.stderr?.on("data", (d: Buffer) => { followerErr += d.toString(); });
      await vi.waitFor(() => expect(followerErr).toContain("Joining as proxy"), { timeout: 10_000, interval: 50 });
      expect(await listProfileTags(follower)).toEqual([]);

      // Not hub.close(): that waits for the port to be free, and the follower grabs it.
      await hub.client.close();
      await vi.waitFor(() => expect(followerErr).toContain("took over as leader"), { timeout: 15_000, interval: 100 });
      expect(await listProfileTags(follower)).toEqual([]);
      expect(followerErr).not.toContain("unavailable for too long");

      // And it is a real hub now: an extension can pair with it.
      const ws = await connectExtension(expected.port, expected.token, "after-takeover");
      try {
        await vi.waitFor(async () => expect(await listProfileTags(follower)).toEqual(["after-takeover"]), WAIT);
      } finally {
        ws.close();
      }
    } finally {
      await follower.close();
      await waitPortFree(expected.port);
      rmSync(home, { recursive: true, force: true });
    }
  }, 40_000);

  // Regression: MCP clients (Claude Code, OpenCode, ...) sometimes recycle
  // this process as part of their own session lifecycle — stop the old one,
  // start a fresh one. If the replacement's very first bind attempt lands
  // in the instant the old leader is still releasing the port, it used to
  // take that one EADDRINUSE as "someone else is the real leader" and
  // commit to proxy mode for good — even though nothing was left to proxy
  // to, since the "leader" was mid-exit. It would then spend its whole
  // reconnect budget failing to reach a hub that no longer existed and give
  // up with a misleading "hub unavailable" error, instead of just binding
  // the now-free port itself.
  it("retries past a transient EADDRINUSE from a leader mid-shutdown instead of becoming a dead-end proxy", async () => {
    const expected = await derivePairing({ timezone: TZ, platform: process.platform });
    const home = newHome();

    // Stand-in for the old process: holds the port, then lets go shortly
    // after — well inside the new process's retry budget (8 * 250ms = 2s)
    // but comfortably longer than the new process needs to start and make
    // its first bind attempt.
    const occupier = createServer();
    await new Promise<void>((resolve, reject) => {
      occupier.once("error", reject);
      occupier.listen(expected.port, "127.0.0.1", () => resolve());
    });
    let released = false;
    const releaseTimer = setTimeout(() => { released = true; occupier.close(); }, 1000);

    // Spawn without the usual waitPortFree preflight: the whole point is to
    // start while the port is still held.
    const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TZ };
    const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" });
    const client = new Client({ name: "pairing-test", version: "0.0.0" }, { capabilities: {} });
    let stderrBuf = "";

    try {
      await client.connect(transport);
      // Paused-mode stream: anything written before this listener is buffered, not lost.
      transport.stderr?.on("data", (d: Buffer) => { stderrBuf += d.toString(); });
      await vi.waitFor(
        () => expect(stderrBuf).toContain(`leader on ws://127.0.0.1:${expected.port}.`),
        { timeout: 10_000, interval: 50 },
      );
      // The retry has to have actually been exercised, not skated past it.
      expect(released).toBe(true);
      expect(stderrBuf).not.toContain("Joining as proxy");
    } finally {
      clearTimeout(releaseTimer);
      try { occupier.close(); } catch { /* already closed */ }
      await client.close();
      await waitPortFree(expected.port);
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
});

describe.runIf(!isWsl())("side panel across real MCP server processes", () => {
  type Listed = {
    sessions: Array<{ sessionId: string; kind: string; title: string; clientName?: string; directory?: string; state: string }>;
    opencode: { state: string; directories: string[] };
  };

  // Real binaries: the follower announces itself through proxy.ts's hello and
  // keeps its id when it takes over as leader.
  it("lists leader and follower harnesses as browser-only agents, and keeps the follower's id across takeover", async () => {
    const expected = await derivePairing({ timezone: TZ, platform: process.platform });
    const home = newHome();
    const hub = await spawnServer(expected.port, home);
    await vi.waitFor(() => expect(hub.stderr()).toContain("leader on"), WAIT);

    const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TZ };
    const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "pipe" });
    const follower = new Client({ name: "follower-agent", version: "1.2.3" }, { capabilities: {} });
    let followerErr = "";
    let ws: WebSocket | undefined;
    try {
      await follower.connect(transport);
      transport.stderr?.on("data", (d: Buffer) => { followerErr += d.toString(); });
      await vi.waitFor(() => expect(followerErr).toContain("Joining as proxy"), { timeout: 10_000, interval: 50 });

      ws = await connectExtension(expected.port, expected.token, "panel");
      let listed: Listed = { sessions: [], opencode: { state: "", directories: [] } };
      await vi.waitFor(async () => {
        listed = await extensionCall<Listed>(ws!, "chat.listSessions", {});
        expect(listed.sessions.map((s) => s.clientName).sort()).toEqual(["follower-agent", "pairing-test"]);
      }, WAIT);
      // No OpenCode service in this HOME: the panel says so, and lists the clients as browser-only.
      expect(listed.opencode).toMatchObject({ state: "unavailable", directories: [] });
      const mine = listed.sessions.find((s) => s.clientName === "follower-agent")!;
      expect(mine).toMatchObject({
        kind: "agent",
        state: "unsupported",
        directory: process.cwd(),
        title: `follower-agent · ${basename(process.cwd())}`,
      });
      expect(mine.sessionId).toMatch(/^mcp-[0-9a-f]{12}$/);
      await expect(extensionCall(ws, "chat.sendMessage", { sessionId: mine.sessionId, text: "hi" })).rejects.toThrow(/OpenCode sessions only/);

      // The leader exits; the follower becomes the hub under the same id.
      ws.close();
      await hub.client.close();
      await vi.waitFor(() => expect(followerErr).toContain("took over as leader"), { timeout: 15_000, interval: 100 });
      ws = await connectExtension(expected.port, expected.token, "panel");
      await vi.waitFor(async () => {
        const { sessions } = await extensionCall<Listed>(ws!, "chat.listSessions", {});
        expect(sessions.map((s) => s.sessionId)).toEqual([mine.sessionId]);
      }, WAIT);
    } finally {
      ws?.close();
      await follower.close();
      await waitPortFree(expected.port);
      rmSync(home, { recursive: true, force: true });
    }
  }, 40_000);

  // The built binary finds OpenCode's service through XDG_STATE_HOME, lists the
  // OpenCode sessions of the folder it was started in, and relays a panel
  // message into one, streaming the reply back.
  it("an OpenCode client's sessions can be chatted with through the real binary", async () => {
    const expected = await derivePairing({ timezone: TZ, platform: process.platform });
    const home = newHome();
    const oc = await FakeOpenCode.start();
    oc.addSession({ id: "ses_here", title: "Work in this folder", directory: process.cwd() });
    oc.addSession({ id: "ses_there", title: "Another folder", directory: "/somewhere/else" });
    oc.onPrompt = (sessionId) => void oc.reply(sessionId, "Done, all green.", { chunks: 2 });
    const s = await spawnServer(expected.port, home, { XDG_STATE_HOME: oc.stateDir }, "opencode");
    let ws: WebSocket | undefined;
    try {
      ws = await connectExtension(expected.port, expected.token, "panel");
      const events: Array<{ event: string; data: any }> = [];
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "event") events.push(msg);
      });
      let listed: Listed = { sessions: [], opencode: { state: "", directories: [] } };
      await vi.waitFor(async () => {
        listed = await extensionCall<Listed>(ws!, "chat.listSessions", {});
        expect(listed.sessions.map((x) => x.sessionId)).toEqual(["ses_here"]);
      }, WAIT);
      expect(listed.opencode).toEqual({ state: "ok", directories: [process.cwd()] });

      await vi.waitFor(() => expect(oc.streamCount).toBe(1), WAIT);
      await extensionCall(ws, "chat.sendMessage", { sessionId: "ses_here", text: "run the tests" });
      expect(oc.prompts).toEqual([{ sessionId: "ses_here", text: "run the tests" }]);
      await vi.waitFor(() => {
        expect(events.filter((e) => e.event === "chat.delta").map((e) => e.data.delta).join("")).toBe("Done, all green.");
      }, WAIT);
      await vi.waitFor(async () => {
        const { messages } = await extensionCall<{ messages: Array<{ role: string; text: string }> }>(ws!, "chat.getMessages", { sessionId: "ses_here" });
        expect(messages.map((m) => [m.role, m.text])).toEqual([["user", "run the tests"], ["assistant", "Done, all green."]]);
      }, WAIT);
      // OpenCode's password only ever goes to OpenCode.
      expect(s.stderr()).not.toContain(oc.password);
    } finally {
      ws?.close();
      await s.close();
      await oc.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }, 40_000);
});
