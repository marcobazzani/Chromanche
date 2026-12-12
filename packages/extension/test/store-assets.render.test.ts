import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { FakeOpenCode } from "../../mcp-server/test/fake-opencode.js";

/**
 * Renders the Chrome Web Store listing images into store/ from the real
 * extension UI: the packaged extension in Chromium, the built MCP server
 * (spawned as OpenCode and Claude Code clients), a fake OpenCode service and
 * a demo shop page the agent drives. Not part of CI — regenerate with:
 *
 *   pnpm -r build && CHROMANCHE_STORE_ASSETS=1 pnpm -F @chromanche/extension exec vitest run test/store-assets.render.test.ts
 */

const here = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(here, "../dist");
const serverEntry = resolve(here, "../../mcp-server/dist/index.cjs");
const storeDir = resolve(here, "../store");
const icon = readFileSync(resolve(here, "../icons/icon-128.png")).toString("base64");

const PORT = "59371";
const TOKEN = randomBytes(24).toString("hex");

type McpClient = {
  callTool: (req: { name: string; arguments: unknown }) => Promise<{ content: Array<{ text: string }> }>;
  close: () => Promise<void>;
};

async function spawnAgent(name: string, cwd: string, xdgState: string): Promise<McpClient> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name, version: "1.0.0" }, { capabilities: {} });
  await client.connect(
    new StdioClientTransport({
      command: "sh",
      args: ["-c", 'cd "$1" && exec node "$2"', "sh", cwd, serverEntry],
      env: { ...process.env, CHROMANCHE_PORT: PORT, CHROMANCHE_TOKEN: TOKEN, XDG_STATE_HOME: xdgState } as Record<string, string>,
    }),
  );
  return client as unknown as McpClient;
}

async function waitUntil(check: () => Promise<boolean>, what: string, timeout = 15_000): Promise<void> {
  await vi.waitFor(
    async () => {
      if (!(await check())) throw new Error(`timed out waiting for: ${what}`);
    },
    { timeout, interval: 100 },
  );
}

const png = (buf: Buffer) => `data:image/png;base64,${buf.toString("base64")}`;

/** The page on the left, the side panel on the right — as Chrome lays them out. */
async function composite(canvas: Page, pageShot: Buffer, panelShot: Buffer, out: string): Promise<void> {
  await canvas.setViewportSize({ width: 1280, height: 800 });
  await canvas.setContent(`<!doctype html><body style="margin:0;width:1280px;height:800px;display:flex;overflow:hidden">
    <img src="${png(pageShot)}" style="width:880px;height:800px;display:block">
    <div style="width:1px;background:#c9d1d9"></div>
    <img src="${png(panelShot)}" style="width:399px;height:800px;display:block;object-fit:cover;object-position:left top">
  </body>`);
  await canvas.screenshot({ path: out });
}

const describeAssets = process.env.CHROMANCHE_STORE_ASSETS === "1" ? describe : describe.skip;

describeAssets("Chrome Web Store listing images", () => {
  let ctx: BrowserContext;
  let sw: Worker;
  let oc: FakeOpenCode;
  let shopDir: string;
  let site: Server;
  const agents: McpClient[] = [];
  let demo: Page;
  let panel: Page;
  let canvas: Page;

  beforeAll(async () => {
    if (!existsSync(extDir) || !existsSync(serverEntry)) throw new Error("build first: pnpm -r build");
    mkdirSync(storeDir, { recursive: true });
    // Real path: the spawned server's cwd is resolved (macOS's /var → /private/var).
    shopDir = join(realpathSync(mkdtempSync(join(tmpdir(), "chromanche-store-"))), "shop");
    mkdirSync(shopDir);

    oc = await FakeOpenCode.start();
    const now = Date.now();
    oc.addSession({
      id: "ses_cart",
      title: "Fix the cart total rounding",
      directory: shopDir,
      updated: now,
      model: { id: "claude-opus", providerID: "amazon-bedrock", variant: "max" },
    });
    oc.addSession({ id: "ses_smoke", title: "Add a checkout smoke test", directory: shopDir, updated: now - 3_600_000 });
    oc.addSession({ id: "ses_login", title: "Investigate the flaky login", directory: shopDir, updated: now - 86_400_000 });
    const t = now - 5 * 60_000;
    oc.addMessage("ses_cart", { type: "user", id: "msg_a1", time: { created: t }, text: "The cart total looks a cent off — can you check why?" });
    oc.addMessage("ses_cart", {
      type: "assistant",
      id: "msg_a2",
      time: { created: t + 4_000, completed: t + 9_000 },
      content: [
        { type: "reasoning", text: "The total looks a cent off. I'll read the cart, then compute the 15% member discount per line and on the subtotal.", time: { created: t + 4_000, completed: t + 5_000 } },
        {
          type: "tool",
          id: "tool_1",
          name: "chromanche_page_snapshot",
          state: { status: "completed", input: { tabId: 7 }, content: [{ type: "text", text: '- heading "Your cart"\n- text "Total €53.94"' }], metadata: {} },
        },
        {
          type: "tool",
          id: "tool_2",
          name: "chromanche_page_eval_js",
          state: {
            status: "completed",
            input: { expression: "[...document.querySelectorAll('.price')].map((e) => e.textContent)" },
            content: [{ type: "text", text: '["€38.97","€24.50"]' }],
            metadata: {},
          },
        },
      ],
    });
    oc.addMessage("ses_cart", {
      type: "assistant",
      id: "msg_a3",
      time: { created: t + 10_000, completed: t + 16_000 },
      content: [
        {
          type: "text",
          text:
            "Found it: the 15% member discount is rounded **per line** instead of on the subtotal.\n\n" +
            "15% of €38.97 rounds to €5.85 and 15% of €24.50 to €3.68, so the page takes off `€9.53` instead of `€9.52` and shows **€53.94** instead of **€53.95**.\n\n" +
            "The fix is in `applyDiscount()`: discount the subtotal, then round once.",
        },
      ],
    });

    site = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(storeDir, "demo-cart.html")));
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/cart`;

    ctx = await chromium.launchPersistentContext("", {
      headless: false,
      colorScheme: "light",
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
    });
    sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
    const extId = new URL(sw.url()).host;
    await waitUntil(async () => sw.evaluate(() => typeof chrome !== "undefined" && !!chrome.storage?.local).catch(() => false), "extension storage");
    await sw.evaluate((p) => chrome.storage.local.set(p), { token: TOKEN, port: Number(PORT), profileLabel: "Personal" });

    agents.push(await spawnAgent("opencode", shopDir, oc.stateDir));
    await waitUntil(async () => (await sw.evaluate(async () => (await chrome.storage.local.get("status")).status)) === "authed", "pairing");
    agents.push(await spawnAgent("claude-code", shopDir, oc.stateDir));

    // The agent opens the shop in a tab it drives: tab group, amber border, badge.
    const opened = ctx.waitForEvent("page");
    await agents[0]!.callTool({ name: "tabs_create", arguments: { url: siteUrl } });
    demo = await opened;
    await demo.setViewportSize({ width: 880, height: 800 });
    await demo.waitForLoadState("load");
    await waitUntil(async () => (await demo.evaluate(() => document.querySelectorAll("*").length)) > 0, "the shop page");

    panel = await ctx.newPage();
    await panel.setViewportSize({ width: 400, height: 800 });
    await panel.goto(`chrome-extension://${extId}/src/sidepanel/index.html`);
    canvas = await ctx.newPage();
  }, 90_000);

  afterAll(async () => {
    for (const a of agents) await a.close().catch(() => {});
    await ctx?.close().catch(() => {});
    await oc?.stop().catch(() => {});
    await new Promise<void>((r) => (site ? site.close(() => r()) : r()));
    if (shopDir) rmSync(dirname(shopDir), { recursive: true, force: true });
  });

  it("1 — chatting with an OpenCode session while it works on the page", async () => {
    await panel.waitForSelector(".msg-assistant .bubble strong", { timeout: 15_000 });
    await panel.waitForSelector("#model:not([hidden])", { timeout: 15_000 });
    // Show what a tool call holds.
    await panel.locator("details.part.tool", { hasText: "chromanche_page_eval_js" }).locator("summary").click();
    await demo.bringToFront();
    await new Promise((r) => setTimeout(r, 600)); // let the overlay's border settle
    const pageShot = await demo.screenshot();
    await panel.bringToFront();
    await composite(canvas, pageShot, await panel.screenshot(), join(storeDir, "screenshot-1-chat.png"));
  }, 60_000);

  it("2 — a follow-up streams in while the agent is busy (Stop is one click away)", async () => {
    oc.onPrompt = (sessionId) =>
      void oc.reply(sessionId, "On it — moving the rounding into `applyDiscount()` so it runs once on the subtotal, then adding a test with these two items that expects €53.95. I'll re-check this page when the build is ready.", {
        reasoning: "Fix: discount the subtotal, round once. Then a regression test with the socks and the cap.",
        tools: [
          { name: "read", input: { filePath: "src/cart.ts" }, output: "export function applyDiscount(lines, rate) { … }" },
          { name: "edit", input: { path: "src/cart.ts" }, output: "Edited src/cart.ts" },
        ],
        chunks: 40,
        delayMs: 250,
      });
    await panel.bringToFront();
    await panel.fill("#input", "Fix it and add a test for this case");
    await panel.press("#input", "Enter");
    await panel.waitForSelector('#banner button[data-action="stop"]', { timeout: 10_000 });
    await waitUntil(async () => ((await panel.textContent(".msg-assistant.streaming .bubble")) ?? "").length > 120, "some streamed text", 20_000);
    const panelShot = await panel.screenshot();
    await demo.bringToFront();
    await composite(canvas, await demo.screenshot(), panelShot, join(storeDir, "screenshot-2-working.png"));
  }, 60_000);

  it("3 — promotional tiles", async () => {
    const tile = (w: number, h: number, body: string) => `<!doctype html><body style="margin:0;width:${w}px;height:${h}px;overflow:hidden;
      font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;
      background:radial-gradient(circle at 20% 30%,#1c8a86 0%,#0f5c5f 55%,#0b3f44 100%);color:#fff">${body}</body>`;
    const logo = (size: number) =>
      `<img src="data:image/png;base64,${icon}" style="width:${size}px;height:${size}px;filter:drop-shadow(0 0 6px rgba(255,255,255,.18)) drop-shadow(0 10px 24px rgba(0,0,0,.35))">`;

    await canvas.setViewportSize({ width: 440, height: 280 });
    await canvas.setContent(
      tile(440, 280, `<div style="height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px">
        ${logo(112)}<div style="font-size:38px;font-weight:800;letter-spacing:.5px">Chromanche</div></div>`),
    );
    await canvas.screenshot({ path: join(storeDir, "promo-small-440x280.png") });

    const shot = readFileSync(join(storeDir, "screenshot-1-chat.png")).toString("base64");
    await canvas.setViewportSize({ width: 1400, height: 560 });
    await canvas.setContent(
      tile(1400, 560, `<div style="height:100%;display:flex;align-items:center;gap:56px;padding:0 70px;box-sizing:border-box">
        <div style="display:flex;flex-direction:column;gap:22px;min-width:420px">
          ${logo(132)}
          <div style="font-size:60px;font-weight:800;letter-spacing:.5px;line-height:1">Chromanche</div>
          <div style="font-size:26px;opacity:.9;line-height:1.3">Your local AI agent,<br>in the browser you already use.</div>
        </div>
        <img src="data:image/png;base64,${shot}" style="width:760px;border-radius:14px;box-shadow:0 20px 50px rgba(0,0,0,.45);border:6px solid rgba(255,255,255,.14)">
      </div>`),
    );
    await canvas.screenshot({ path: join(storeDir, "promo-marquee-1400x560.png") });
    for (const f of ["screenshot-1-chat.png", "screenshot-2-working.png", "promo-small-440x280.png", "promo-marquee-1400x560.png"]) {
      expect(existsSync(join(storeDir, f))).toBe(true);
    }
  }, 60_000);
});
