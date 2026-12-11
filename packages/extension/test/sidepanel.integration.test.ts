import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { FakeOpenCode } from "../../mcp-server/test/fake-opencode.js";

/**
 * Side panel ↔ real MCP server in a real Chromium, chatting with an OpenCode
 * session. The packaged extension, the built MCP server binary (spawned over
 * stdio by MCP SDK clients — one identifying as OpenCode, one as Claude
 * Code), and a fake OpenCode service the server finds via XDG_STATE_HOME.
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
const HERE_DIR = process.cwd(); // the spawned servers' cwd: where "OpenCode" runs Chromanche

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

async function spawnAgent(name: string, xdgState: string): Promise<McpClient> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name, version: "1.0.0" }, { capabilities: {} });
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [serverEntry],
      env: { ...process.env, CHROMANCHE_PORT: PORT, CHROMANCHE_TOKEN: TOKEN, XDG_STATE_HOME: xdgState } as Record<string, string>,
    }),
  );
  return client as unknown as McpClient;
}

async function sessionOptions(page: Page): Promise<string[]> {
  return page.$$eval("#session option", (opts) => opts.map((o) => o.textContent ?? ""));
}

async function sessionGroups(page: Page): Promise<string[]> {
  return page.$$eval("#session optgroup", (groups) => groups.map((g) => (g as HTMLOptGroupElement).label));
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

describeE2E("side panel: chat with OpenCode sessions in real Chromium", () => {
  let ctx: BrowserContext;
  let sw: Worker;
  let extId: string;
  let oc: FakeOpenCode;
  let opencodeAgent: McpClient;
  let claudeAgent: McpClient;
  let panel: Page;

  beforeAll(async () => {
    if (!existsSync(extDir)) throw new Error(`extension not built: ${extDir}`);
    if (!existsSync(serverEntry)) throw new Error(`server not built: ${serverEntry}`);

    oc = await FakeOpenCode.start();
    oc.addSession({ id: "ses_older", title: "Earlier work", directory: HERE_DIR, updated: Date.now() - 60_000 });
    oc.addSession({ id: "ses_cart", title: "Fix the cart page", directory: HERE_DIR, updated: Date.now() });
    oc.addSession({ id: "ses_elsewhere", title: "Unrelated folder", directory: "/somewhere/else" });

    ctx = await chromium.launchPersistentContext("", {
      headless: false,
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
    });
    sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
    extId = new URL(sw.url()).host;
    await setExtensionStorage(sw, { token: TOKEN, port: Number(PORT) });

    opencodeAgent = await spawnAgent("opencode", oc.stateDir); // leader
    await waitForAuthed(sw);
    claudeAgent = await spawnAgent("claude-code", oc.stateDir); // follower proxy

    panel = await ctx.newPage();
    await panel.goto(`chrome-extension://${extId}/src/sidepanel/index.html`);
  }, 60_000);

  afterAll(async () => {
    await claudeAgent?.close().catch(() => {});
    await opencodeAgent?.close().catch(() => {});
    await ctx?.close().catch(() => {});
    await oc?.stop().catch(() => {});
  });

  it("the toolbar icon opens the side panel (manifest + panel behaviour), with no popup left", async () => {
    const info = await sw.evaluate(async () => ({
      sidePanelPath: (chrome.runtime.getManifest() as { side_panel?: { default_path?: string } }).side_panel?.default_path,
      popup: chrome.runtime.getManifest().action?.default_popup,
      behavior: await chrome.sidePanel.getPanelBehavior(),
      hasPermission: await chrome.permissions.contains({ permissions: ["sidePanel"] }),
      permissions: chrome.runtime.getManifest().permissions,
    }));
    expect(info.sidePanelPath).toBe("src/sidepanel/index.html");
    expect(info.popup).toBeUndefined();
    expect(info.behavior.openPanelOnActionClick).toBe(true);
    expect(info.hasPermission).toBe(true);
    // Exactly what the Chrome Web Store listing justifies (store/listing.md, PRIVACY.md): update those with this.
    expect(info.permissions).toEqual(["tabs", "tabGroups", "scripting", "debugger", "storage", "alarms", "downloads", "sidePanel"]);
  }, 20_000);

  it("lists this folder's OpenCode sessions, and Claude Code as a browser-only agent", async () => {
    await panel.waitForSelector('#conn[data-status="authed"]', { timeout: 10_000 });
    await waitUntil(async () => (await sessionOptions(panel)).some((o) => o.startsWith("Claude Code · ")), "both agents in the picker");
    const folder = HERE_DIR.split("/").pop();
    expect(await sessionGroups(panel)).toEqual([`OpenCode · ${folder}`, "Other agents (browser only)"]);
    const options = await sessionOptions(panel);
    expect(options).toEqual([
      "Fix the cart page — idle",
      "Earlier work — idle",
      `Claude Code · ${folder} — browser only`,
    ]);
    // The most recent OpenCode session is selected; settings and toast stay out of the way.
    expect(await panel.$eval("#session", (s) => (s as HTMLSelectElement).value)).toBe("ses_cart");
    expect(await panel.isVisible("#settings")).toBe(false);
    expect(await panel.isVisible("#toast")).toBe(false);
    expect(await panel.isEnabled("#input")).toBe(true);
  }, 20_000);

  it("a message typed in the panel goes into the OpenCode session, and the reply streams back", async () => {
    oc.onPrompt = (sessionId) =>
      void oc.reply(sessionId, "You have **2** items; the total is off by `€0.01` (rounding).", {
        tools: ["chromanche_page_snapshot"],
        chunks: 5,
        delayMs: 60,
      });
    await panel.fill("#input", "Why is the cart total wrong?");
    await panel.press("#input", "Enter");

    await waitUntil(async () => oc.prompts.length === 1, "the prompt to reach OpenCode");
    expect(oc.prompts).toEqual([{ sessionId: "ses_cart", text: "Why is the cart total wrong?" }]);
    await panel.waitForSelector('.msg-user .bubble:has-text("Why is the cart total wrong?")', { timeout: 10_000 });
    // While the agent works the banner offers Stop.
    await waitUntil(async () => (await bannerText(panel)).includes("OpenCode is working"), "the working banner");

    await panel.waitForSelector(".msg-assistant:not(.activity):not(.streaming) .bubble strong", { timeout: 15_000 });
    const reply = await panel.$eval(".msg-assistant:not(.activity) .bubble", (b) => ({
      text: b.textContent,
      strong: b.querySelector("strong")?.textContent,
      code: b.querySelector("code")?.textContent,
    }));
    expect(reply).toEqual({ text: "You have 2 items; the total is off by €0.01 (rounding).", strong: "2", code: "€0.01" });
    await expect(panel.textContent(".msg.activity")).resolves.toBe("⚙ chromanche_page_snapshot");
    await waitUntil(async () => !(await panel.isVisible("#banner")), "the working banner to go away");
    // Selecting the session loaded its whole window; live updates fetched only the newest messages.
    const limits = oc.messageFetches.filter((f) => f.sessionId === "ses_cart").map((f) => f.limit);
    expect(limits[0]).toBe(80);
    expect(limits).toContain(12);
  }, 60_000);

  it("Stop interrupts a busy OpenCode session", async () => {
    const before = oc.messageFetches.length;
    oc.onPrompt = (sessionId) => void oc.reply(sessionId, "This takes a while to write out completely.", { chunks: 20, delayMs: 400 });
    await panel.fill("#input", "Write something long");
    await panel.press("#input", "Enter");
    await panel.waitForSelector('#banner button[data-action="stop"]', { timeout: 10_000 });
    await panel.click('#banner button[data-action="stop"]');
    await waitUntil(async () => oc.interrupts.includes("ses_cart"), "the interrupt to reach OpenCode");
    // With the transcript already on screen, every live update is a small fetch merged into it.
    const fetched = () => oc.messageFetches.slice(before).filter((f) => f.sessionId === "ses_cart").map((f) => f.limit);
    await waitUntil(async () => fetched().length > 0, "a live transcript update");
    expect(fetched().every((l) => l === 12)).toBe(true);
    await panel.waitForSelector('.msg-user .bubble:has-text("Write something long")', { timeout: 10_000 });
    expect(await panel.$$eval(".msg-user", (els) => els.length)).toBe(2);
  }, 30_000);

  it("other agents can't be chatted with, but keep driving the browser", async () => {
    const claudeId = await panel.$eval("#session", (s) =>
      Array.from((s as HTMLSelectElement).options).find((o) => o.textContent?.startsWith("Claude Code"))!.value,
    );
    await panel.selectOption("#session", claudeId);
    await waitUntil(async () => (await bannerText(panel)).includes("Chat works with OpenCode sessions only"), "the OpenCode-only notice");
    expect(await panel.isEnabled("#input")).toBe(false);
    await expect(panel.getAttribute("#input", "placeholder")).resolves.toBe("Chat works with OpenCode sessions only");

    const tabs = JSON.parse((await claudeAgent.callTool({ name: "tabs_list", arguments: {} })).content[0]!.text);
    expect(tabs.some((t: { url: string }) => t.url.startsWith(`chrome-extension://${extId}/`))).toBe(true);
  }, 30_000);

  it('"+ New" starts a real OpenCode session in this folder', async () => {
    await panel.click("#new-chat");
    await waitUntil(async () => oc.createdIn.length === 1, "the session to be created");
    expect(oc.createdIn).toEqual([HERE_DIR]);
    await waitUntil(
      async () => (await panel.$eval("#session", (s) => (s as HTMLSelectElement).selectedOptions[0]?.textContent ?? "")).startsWith("Untitled session"),
      "the new session to be selected",
    );
    await expect(panel.textContent("#messages .empty")).resolves.toMatch(/^No messages yet/);
    expect(await panel.isEnabled("#input")).toBe(true);
  }, 30_000);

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
        func: () => chrome.runtime.sendMessage({ type: "chromanche/hub-call", method: "chat.sendMessage", params: { sessionId: "ses_cart", text: "pwned" } }),
      });
      return r?.result as { ok: boolean; error?: string };
    }, tabId);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/forbidden/) });
    expect(oc.prompts.map((p) => p.text)).not.toContain("pwned");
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
