import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";

/**
 * Side panel ↔ real MCP server in a real Chromium: the packaged extension,
 * the built MCP server binary (spawned over stdio by the MCP SDK client, which
 * plays the agent), and the side panel page itself.
 *
 * Playwright can't click Chrome's side-panel UI, so the panel's page is opened
 * in a tab — same document, same chrome.runtime messaging to the service
 * worker. The manifest/behaviour that makes the toolbar icon open it is
 * asserted separately.
 */

const here = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(here, "../dist");
const serverEntry = resolve(here, "../../mcp-server/dist/index.cjs");

const SHOULD_RUN = process.env.CHROMANCHE_E2E === "1";
const describeE2E = SHOULD_RUN ? describe : describe.skip;

const PORT = "59351"; // distinct from other e2e tests
const TOKEN = randomBytes(24).toString("hex");
const CLIENT_NAME = "chromanche-e2e-agent";

type McpClient = {
  callTool: (req: { name: string; arguments: unknown }, schema?: unknown, opts?: { timeout?: number }) => Promise<{ content: Array<{ text: string }> }>;
  close: () => Promise<void>;
};

async function setExtensionStorage(sw: Worker, data: Record<string, unknown>) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await sw.evaluate(async (payload) => {
        if (typeof chrome === "undefined" || !chrome.storage?.local) throw new Error("chrome.storage unavailable");
        await chrome.storage.local.set(payload);
      }, data);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("timed out waiting for chrome.storage.local in extension SW");
}

async function waitForAuthed(sw: Worker, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await sw
      .evaluate(async () => (await chrome.storage.local.get("status")).status as string | undefined)
      .catch(() => undefined);
    if (status === "authed") return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("extension did not reach status=authed in time");
}

const tool = async (client: McpClient, name: string, args: Record<string, unknown> = {}) =>
  JSON.parse((await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })).content[0]!.text);

async function sessionOptions(page: Page): Promise<string[]> {
  return page.$$eval("#session option", (opts) => opts.map((o) => o.textContent ?? ""));
}

/**
 * Poll from the test side. page.waitForFunction can't be used on extension
 * pages: it re-evaluates its predicate with eval(), which the extension CSP
 * (script-src 'self') blocks once it has to poll.
 */
async function waitUntil(check: () => Promise<boolean>, what: string, timeout = 10_000): Promise<void> {
  await vi.waitFor(
    async () => {
      if (!(await check())) throw new Error(`timed out waiting for: ${what}`);
    },
    { timeout, interval: 100 },
  );
}

const bannerText = (page: Page) => page.$eval("#banner", (b) => b.textContent ?? "");

describeE2E("side panel: chat with connected MCP sessions in real Chromium", () => {
  let ctx: BrowserContext;
  let sw: Worker;
  let extId: string;
  let agent: McpClient;
  let panel: Page;

  beforeAll(async () => {
    if (!existsSync(extDir)) throw new Error(`extension not built: ${extDir}`);
    if (!existsSync(serverEntry)) throw new Error(`server not built: ${serverEntry}`);

    ctx = await chromium.launchPersistentContext("", {
      headless: false,
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
    });
    sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
    extId = new URL(sw.url()).host;
    await setExtensionStorage(sw, { token: TOKEN, port: Number(PORT) });

    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: CLIENT_NAME, version: "1.0.0" }, { capabilities: {} });
    await client.connect(
      new StdioClientTransport({
        command: "node",
        args: [serverEntry],
        env: { ...process.env, CHROMANCHE_PORT: PORT, CHROMANCHE_TOKEN: TOKEN },
      }),
    );
    agent = client as unknown as McpClient;
    await waitForAuthed(sw);

    panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/src/sidepanel/index.html`);
  }, 60_000);

  afterAll(async () => {
    await agent?.close().catch(() => {});
    await ctx?.close().catch(() => {});
  });

  it("the toolbar icon opens the side panel (manifest + panel behaviour), with no popup left", async () => {
    const info = await sw.evaluate(async () => ({
      sidePanelPath: (chrome.runtime.getManifest() as { side_panel?: { default_path?: string } }).side_panel?.default_path,
      popup: chrome.runtime.getManifest().action?.default_popup,
      behavior: await chrome.sidePanel.getPanelBehavior(),
      hasPermission: await chrome.permissions.contains({ permissions: ["sidePanel"] }),
    }));
    expect(info.sidePanelPath).toBe("src/sidepanel/index.html");
    expect(info.popup).toBeUndefined();
    expect(info.behavior.openPanelOnActionClick).toBe(true);
    expect(info.hasPermission).toBe(true);
  }, 20_000);

  it("lists the connected agent session, labelled by its MCP client", async () => {
    await panel.waitForSelector('#conn[data-status="authed"]', { timeout: 10_000 });
    await waitUntil(
      async () => (await sessionOptions(panel)).some((o) => o.startsWith(`${CLIENT_NAME} · `)),
      "the agent's session in the picker",
    );
    const options = await sessionOptions(panel);
    expect(options.some((o) => o.startsWith(`${CLIENT_NAME} · `) && o.includes("not listening"))).toBe(true);
    // Not listening yet: the banner explains how to start the chat loop.
    await expect(bannerText(panel)).resolves.toContain("/mcp__chromanche__chat");
    // Settings and error toast stay out of the way until needed (really hidden, not just [hidden]).
    expect(await panel.isVisible("#settings")).toBe(false);
    expect(await panel.isVisible("#toast")).toBe(false);
    expect(await panel.isVisible("#banner")).toBe(true);
  }, 20_000);

  it("a message typed in the panel reaches chat_wait, and chat_reply shows up in the panel", async () => {
    const waiting = tool(agent, "chat_wait", { timeoutMs: 30_000 });
    await waitUntil(
      async () => (await sessionOptions(panel)).some((o) => / — listening/.test(o)),
      "the session to show as listening",
    );
    await panel.fill("#input", "What tabs do I have open?");
    await panel.press("#input", "Enter");

    const got = await waiting;
    expect(got.timedOut).toBe(false);
    expect(got.messages.map((m: { text: string }) => m.text)).toEqual(["What tabs do I have open?"]);
    await panel.waitForSelector('.msg-user .meta:has-text("delivered")', { timeout: 10_000 });

    await tool(agent, "chat_reply", { text: "Checking…", done: false });
    await tool(agent, "chat_reply", { text: "You have **2** tabs open: `example.com` and this panel." });
    await panel.waitForSelector(".msg-assistant:not(.interim) .bubble strong", { timeout: 10_000 });
    const reply = await panel.$eval(".msg-assistant:not(.interim) .bubble", (b) => ({
      text: b.textContent,
      strong: b.querySelector("strong")?.textContent,
      code: b.querySelector("code")?.textContent,
    }));
    expect(reply).toEqual({ text: "You have 2 tabs open: example.com and this panel.", strong: "2", code: "example.com" });
    await expect(panel.$$eval(".msg-assistant.interim", (els) => els.length)).resolves.toBe(1);
  }, 60_000);

  it('"+ New" starts a chat an agent joins with sessionId "next_unclaimed"', async () => {
    await panel.click("#new-chat");
    await waitUntil(async () => (await bannerText(panel)).includes("No agent has joined"), "the + New banner");
    await expect(bannerText(panel)).resolves.toContain("/mcp__chromanche__chat new");

    // Queue a message before any agent has joined.
    await panel.fill("#input", "Summarize this page");
    await panel.click("#send");
    await panel.waitForSelector('.msg-user .meta:has-text("queued")', { timeout: 10_000 });

    const got = await tool(agent, "chat_wait", { sessionId: "next_unclaimed", timeoutMs: 10_000 });
    expect(got.sessionId).toMatch(/^web-/);
    expect(got.messages.map((m: { text: string }) => m.text)).toEqual(["Summarize this page"]);
    await tool(agent, "chat_reply", { text: "It's the Chromanche side panel." });

    await panel.waitForSelector('.msg-assistant .bubble:has-text("It\'s the Chromanche side panel.")', { timeout: 10_000 });
    await expect(panel.textContent(".msg-system")).resolves.toMatch(new RegExp(`${CLIENT_NAME} · .* joined this chat\\.`));
    // The chat took its title from the first message.
    expect((await sessionOptions(panel)).some((o) => o.startsWith("Summarize this page —"))).toBe(true);
  }, 60_000);

  it("pages the extension drives can't post into the chat (only extension pages are trusted)", async () => {
    const page = await ctx.newPage();
    await page.goto("https://example.com/");
    const tabId = await sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: "https://example.com/*" });
      return tabs[0]!.id!;
    });
    const result = await sw.evaluate(async (id) => {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: id },
        func: () => chrome.runtime.sendMessage({ type: "chromanche/hub-call", method: "chat.listSessions", params: {} }),
      });
      return r?.result as { ok: boolean; error?: string };
    }, tabId);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/forbidden/) });
    await page.close();
  }, 30_000);

  it("the settings drawer keeps the pairing override from the old popup", async () => {
    await panel.click("#toggle-settings");
    await panel.waitForSelector("#settings:not([hidden])");
    expect(await panel.isVisible("#settings")).toBe(true);
    await waitUntil(
      async () => (await panel.$eval("#pairing", (p) => p.textContent ?? "")).includes(`port ${PORT}`),
      "the pairing line",
    );
    await expect(panel.textContent("#advanced summary")).resolves.toBe("Advanced — override pairing");
    await expect(panel.inputValue("#port")).resolves.toBe(PORT);
    await expect(panel.textContent("#status-line")).resolves.toBe("Status: Connected");
    await panel.click("#toggle-settings");
    expect(await panel.isVisible("#settings")).toBe(false);
  }, 20_000);
});
