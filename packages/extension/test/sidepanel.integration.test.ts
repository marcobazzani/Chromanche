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
    oc.addSession({
      id: "ses_cart",
      title: "Fix the cart page",
      directory: HERE_DIR,
      updated: Date.now(),
      model: { id: "claude-opus", providerID: "amazon-bedrock", variant: "max" },
    });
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

  it("the icons are round: transparent corners, solid emblem, at every size Chrome uses", async () => {
    const manifest = await sw.evaluate(() => {
      const m = chrome.runtime.getManifest() as { icons?: Record<string, string>; action?: { default_icon?: Record<string, string> } };
      return { icons: m.icons, action: m.action?.default_icon };
    });
    expect(manifest.icons).toEqual({ "16": "icons/icon-16.png", "32": "icons/icon-32.png", "48": "icons/icon-48.png", "128": "icons/icon-128.png" });
    expect(manifest.action).toEqual({ "16": "icons/icon-16.png", "32": "icons/icon-32.png" });
    for (const [size, path] of Object.entries(manifest.icons!)) {
      const px = await panel.evaluate(async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        const alpha = (x: number, y: number) => ctx.getImageData(x, y, 1, 1).data[3];
        const n = img.naturalWidth;
        return { width: n, height: img.naturalHeight, corners: [alpha(0, 0), alpha(n - 1, 0), alpha(0, n - 1), alpha(n - 1, n - 1)], centre: alpha(n >> 1, n >> 1) };
      }, `chrome-extension://${extId}/${path}`);
      expect(px, `icon ${size}`).toEqual({ width: Number(size), height: Number(size), corners: [0, 0, 0, 0], centre: 255 });
    }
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
    // The tool step is a row naming the tool (expandable, see below).
    await expect(panel.textContent(".part.tool .tool-name")).resolves.toBe("chromanche_page_snapshot");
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

  it("tool calls and reasoning expand to show what the agent did, like the TUI", async () => {
    oc.onPrompt = (sessionId) =>
      void oc.reply(sessionId, "The discount is rounded per line.", {
        reasoning: "The total is a cent off; check how the discount is rounded.",
        tools: [
          { name: "shell", input: { command: "pnpm test cart" }, output: "1 failing: rounds per line" },
          { name: "edit", input: { path: "src/cart.ts" }, error: "oldString not found" },
        ],
      });
    await panel.fill("#input", "Find the rounding bug");
    await panel.press("#input", "Enter");
    await panel.waitForSelector('.part.tool .tool-title:has-text("pnpm test cart")', { timeout: 15_000 });
    await panel.waitForSelector('.msg-assistant .bubble:has-text("The discount is rounded per line.")', { timeout: 15_000 });

    const shell = panel.locator("details.part.tool", { hasText: "pnpm test cart" });
    expect(await shell.getAttribute("data-status")).toBe("completed");
    expect(await shell.evaluate((d) => (d as HTMLDetailsElement).open)).toBe(false);
    await shell.locator("summary").click();
    await expect(shell.locator(".part-pre").allTextContents()).resolves.toEqual([JSON.stringify({ command: "pnpm test cart" }, null, 2), "1 failing: rounds per line"]);

    const failed = panel.locator("details.part.tool", { hasText: "src/cart.ts" });
    expect(await failed.getAttribute("data-status")).toBe("error");
    await failed.locator("summary").click();
    await expect(failed.locator(".part-error").textContent()).resolves.toBe("oldString not found");

    const thought = panel.locator("details.part.reasoning").last();
    await expect(thought.locator(".preview").textContent()).resolves.toContain("The total is a cent off");
    await thought.locator("summary").click();
    await expect(thought.locator(".reasoning-text").textContent()).resolves.toBe("The total is a cent off; check how the discount is rounded.");

    // Rows stay open as the transcript redraws (another update arrives).
    oc.emit("session.step.ended", { sessionID: "ses_cart", assistantMessageID: "msg_none", finish: "stop" });
    await new Promise((r) => setTimeout(r, 800));
    expect(await shell.evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
  }, 60_000);

  it("a question from the agent shows in the panel, and the answer goes to OpenCode", async () => {
    const form = oc.ask("ses_cart", {
      title: "Where should I push?",
      fields: [
        {
          key: "target",
          type: "string",
          title: "Which branch?",
          required: true,
          custom: true,
          options: [
            { value: "main", label: "Push to main", description: "CI publishes dev-latest" },
            { value: "develop", label: "Create develop" },
          ],
        },
      ],
    });
    await panel.waitForSelector(".card.question", { timeout: 10_000 });
    await waitUntil(async () => (await bannerText(panel)).includes("waiting for your answer"), "the waiting banner");
    const card = panel.locator(".card.question");
    await expect(card.locator(".card-title").textContent()).resolves.toBe("Where should I push?");
    await expect(card.locator(".choice-label").allTextContents()).resolves.toEqual(["Push to main", "Create develop", "Other"]);
    await expect(card.locator(".choice-desc").first().textContent()).resolves.toBe("CI publishes dev-latest");

    // Nothing picked: the panel says so and sends nothing.
    await card.locator("button.answer").click();
    await expect(card.locator(".field-error").textContent()).resolves.toBe("Required.");
    expect(oc.formReplies).toEqual([]);

    await card.locator(".choice", { hasText: "Create develop" }).click();
    await card.locator("button.answer").click();
    await waitUntil(async () => oc.formReplies.length === 1, "the answer to reach OpenCode");
    expect(oc.formReplies).toEqual([{ sessionId: "ses_cart", formId: form.id, answer: { target: "develop" } }]);
    await waitUntil(async () => !(await panel.isVisible(".card.question")), "the question to go away");
  }, 30_000);

  it("a permission request shows what it's for, and is answered from the panel", async () => {
    const req = oc.askPermission("ses_cart", { action: "bash", resources: ["rm -rf build"], message: "Clean the build folder" });
    await panel.waitForSelector(".card.permission", { timeout: 10_000 });
    const card = panel.locator(".card.permission");
    await expect(card.locator(".card-title").textContent()).resolves.toBe("OpenCode asks permission to use bash");
    await expect(card.locator(".resources code").allTextContents()).resolves.toEqual(["rm -rf build"]);
    await card.locator('button[data-decision="once"]').click();
    await waitUntil(async () => oc.permissionReplies.length === 1, "the decision to reach OpenCode");
    expect(oc.permissionReplies).toEqual([{ sessionId: "ses_cart", requestId: req.id, decision: "once" }]);
    await waitUntil(async () => !(await panel.isVisible(".card.permission")), "the request to go away");
  }, 30_000);

  it("the model chip shows the session's model and switches it, keeping a supported effort", async () => {
    await waitUntil(async () => (await panel.textContent("#model")) === "Claude Opus (EU)", "the current model");
    await waitUntil(async () => (await panel.isVisible("#variant")) && (await panel.inputValue("#variant")) === "max", "its effort");
    await expect(panel.$$eval("#variant option", (os) => os.map((o) => o.textContent))).resolves.toEqual(["default effort", "high", "max"]);

    await panel.click("#model");
    await panel.waitForSelector("#model-menu:not([hidden]) .model-item", { timeout: 10_000 });
    await expect(panel.$$eval("#model-list .model-group", (gs) => gs.map((g) => g.textContent))).resolves.toEqual(["Generali LLM Gateway (Bedrock)", "OpenAI"]);
    expect(await panel.$$eval("#model-list .model-name", (ns) => ns.map((n) => n.textContent))).not.toContain("GPT Old"); // deprecated
    await panel.fill("#model-search", "astra");
    await expect(panel.$$eval("#model-list .model-name", (ns) => ns.map((n) => n.textContent))).resolves.toEqual(["GPT Astra"]);
    await panel.click('.model-item[data-model-id="gpt-astra"]');
    await waitUntil(async () => oc.modelSwitches.length === 1, "the switch to reach OpenCode");
    // "max" isn't one of GPT Astra's efforts, so the switch drops it.
    expect(oc.modelSwitches[0]).toEqual({ sessionId: "ses_cart", model: { id: "gpt-astra", providerID: "openai" } });
    await waitUntil(async () => (await panel.textContent("#model")) === "GPT Astra", "the chip to follow");
    expect(await panel.isVisible("#model-menu")).toBe(false);

    await panel.selectOption("#variant", "high");
    await waitUntil(async () => oc.modelSwitches.length === 2, "the effort to reach OpenCode");
    expect(oc.modelSwitches[1]).toEqual({ sessionId: "ses_cart", model: { id: "gpt-astra", providerID: "openai", variant: "high" } });
    // The switch shows in the transcript too.
    await panel.waitForSelector('.notice:has-text("Model: gpt-astra · high")', { timeout: 10_000 });
  }, 40_000);

  it("keeps the newest messages in view as banners come and go, unless you scrolled up to read", async () => {
    await panel.setViewportSize({ width: 400, height: 520 });
    const atBottom = () => panel.$eval("#messages", (b) => b.scrollHeight - b.scrollTop - b.clientHeight <= 2);
    const scrollable = () => panel.$eval("#messages", (b) => b.scrollHeight > b.clientHeight);
    try {
      oc.onPrompt = (sessionId) => void oc.reply(sessionId, "A long answer, written slowly enough to watch.", { chunks: 12, delayMs: 120 });
      await panel.fill("#input", "One more thing");
      await panel.press("#input", "Enter");
      // The working banner shrinks the transcript: the new message must not slip out of view.
      await waitUntil(async () => (await bannerText(panel)).includes("OpenCode is working"), "the working banner");
      expect(await scrollable()).toBe(true);
      await waitUntil(atBottom, "the newest message in view");

      // Reading older messages: updates don't yank the view back down.
      await panel.$eval("#messages", (b) => {
        b.scrollTop = 0;
        b.dispatchEvent(new Event("scroll"));
      });
      await waitUntil(async () => !(await panel.isVisible("#banner")), "the reply to finish", 15_000);
      expect(await panel.$eval("#messages", (b) => b.scrollTop)).toBe(0);
    } finally {
      await panel.setViewportSize({ width: 1280, height: 720 });
    }
  }, 40_000);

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
