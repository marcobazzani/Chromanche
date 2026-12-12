import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

/**
 * Drives scripts/chrome-web-store.mjs as the release workflow does: packages
 * a built extension for the store (real zip/unzip), and uploads + submits it
 * against a fake Chrome Web Store API v2 on 127.0.0.1 — asserting the exact
 * requests, and that the access token never shows up in the output.
 */

const SCRIPT = fileURLToPath(new URL("../../../scripts/chrome-web-store.mjs", import.meta.url));
const REAL_DIST = fileURLToPath(new URL("../../extension/dist", import.meta.url));
const ITEM = "abcdefghijklmnopabcdefghijklmnop";
const PUBLISHER = "1b2c3d4e-0000-4000-8000-123456789abc";
const TOKEN = "ya29.fake-access-token-never-printed";

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

const zipEntries = (zip: string) =>
  execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .sort();
const zipManifest = (zip: string) => JSON.parse(execFileSync("unzip", ["-p", zip, "manifest.json"], { encoding: "utf8" }));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chromanche-cws-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fakeDist(manifest: Record<string, unknown>): string {
  const dist = join(dir, "dist");
  mkdirSync(join(dist, "icons"), { recursive: true });
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "icons", "icon-128.png"), "png");
  writeFileSync(join(dist, "assets", "background.js"), "console.log(1)");
  writeFileSync(join(dist, ".DS_Store"), "junk");
  writeFileSync(join(dist, "manifest.json"), JSON.stringify(manifest));
  return dist;
}

const MANIFEST = {
  manifest_version: 3,
  key: "MIIBIjANBgkqh-pinned-unpacked-id",
  name: "Chromanche",
  version: "1.2.3",
  description: "Test build",
  icons: { "128": "icons/icon-128.png" },
};

describe("chrome-web-store.mjs package", () => {
  it("zips the build with manifest.json at the root and without the ID-pinning key", async () => {
    const out = join(dir, "store.zip");
    const r = await run(["package", fakeDist(MANIFEST), out, "--version", "1.2.3"]);
    expect(r).toMatchObject({ code: 0, stdout: "store.zip: Chromanche 1.2.3, ready for the Chrome Web Store.\n" });
    expect(zipEntries(out)).toEqual(["assets/", "assets/background.js", "icons/", "icons/icon-128.png", "manifest.json"]);
    const { key: _key, ...rest } = MANIFEST;
    expect(zipManifest(out)).toEqual(rest);
  });

  it("refuses a build whose version isn't the release's, or that the store would reject", async () => {
    const out = join(dir, "store.zip");
    const r = await run(["package", fakeDist({ ...MANIFEST, description: "x".repeat(140) }), out, "--version", "1.2.4"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("manifest version 1.2.3 doesn't match the release (1.2.4)");
    expect(r.stderr).toContain("description must be at most 132 characters");
    expect(existsSync(out)).toBe(false);
  });

  it.runIf(existsSync(join(REAL_DIST, "manifest.json")))("packages the real extension build", async () => {
    const source = JSON.parse(readFileSync(join(REAL_DIST, "manifest.json"), "utf8"));
    const out = join(dir, "chromanche.zip");
    const r = await run(["package", REAL_DIST, out, "--version", source.version]);
    expect(r.code).toBe(0);
    const m = zipManifest(out);
    expect(m).not.toHaveProperty("key");
    expect(m.side_panel).toEqual({ default_path: "src/sidepanel/index.html" });
    expect(zipEntries(out)).toContain("icons/icon-128.png");
  });
});

interface Recorded {
  method: string;
  path: string;
  authorization?: string;
  contentType?: string;
  body: Buffer;
}

describe("chrome-web-store.mjs publish (against a fake Chrome Web Store API)", () => {
  let server: Server;
  let base: string;
  let requests: Recorded[];
  let status: Record<string, unknown>;
  let failStatusWith: { code: number; message: string } | undefined;
  let inReview: boolean;

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const path = req.url ?? "";
      requests.push({
        method: req.method ?? "",
        path,
        body: Buffer.concat(chunks),
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        ...(req.headers["content-type"] ? { contentType: req.headers["content-type"] } : {}),
      });
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: 401, message: "Request had invalid authentication credentials." } });
      const item = `publishers/${PUBLISHER}/items/${ITEM}`;
      if (req.method === "GET" && path === `/v2/${item}:fetchStatus`) {
        if (failStatusWith) return send(failStatusWith.code, { error: failStatusWith });
        return send(200, { name: item, itemId: ITEM, ...status });
      }
      if (req.method === "POST" && path === `/upload/v2/${item}:upload`) {
        if (inReview) return send(400, { error: { code: 400, message: "You may not edit or publish an item that is in review.", status: "INVALID_ARGUMENT" } });
        return send(200, { name: item, itemId: ITEM, crxVersion: "1.2.3", uploadState: "SUCCEEDED" });
      }
      if (req.method === "POST" && path === `/v2/${item}:publish`) return send(200, { name: item, itemId: ITEM, state: "PENDING_REVIEW" });
      return send(404, { error: { code: 404, message: `no route ${req.method} ${path}` } });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    requests = [];
    status = { publishedItemRevisionStatus: { state: "PUBLISHED", distributionChannels: [{ crxVersion: "1.2.2", deployPercentage: 100 }] } };
    failStatusWith = undefined;
    inReview = false;
  });

  async function storeZip(): Promise<string> {
    const out = join(dir, "store.zip");
    expect((await run(["package", fakeDist(MANIFEST), out])).code).toBe(0);
    return out;
  }
  const env = () => ({ CWS_ACCESS_TOKEN: TOKEN, CWS_PUBLISHER_ID: PUBLISHER, CWS_EXTENSION_ID: ITEM, CWS_API_BASE: base });

  it("uploads the package and submits it for review", async () => {
    const zip = await storeZip();
    const r = await run(["publish", zip], env());
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Store item ${ITEM}: published 1.2.2; submitted none.`);
    expect(r.stdout).toContain("Submitted 1.2.3 for review: PENDING_REVIEW.");
    const item = `publishers/${PUBLISHER}/items/${ITEM}`;
    expect(requests.map((q) => `${q.method} ${q.path}`)).toEqual([
      `GET /v2/${item}:fetchStatus`,
      `POST /upload/v2/${item}:upload`,
      `POST /v2/${item}:publish`,
    ]);
    expect(requests[1]!.contentType).toBe("application/zip");
    expect(requests[1]!.body.equals(readFileSync(zip))).toBe(true);
    expect(JSON.parse(requests[2]!.body.toString())).toEqual({ publishType: "DEFAULT_PUBLISH" });
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
  });

  it("is a no-op when the store already has the version (re-running a release)", async () => {
    status = { submittedItemRevisionStatus: { state: "PENDING_REVIEW", distributionChannels: [{ crxVersion: "1.2.3" }] } };
    const r = await run(["publish", await storeZip()], env());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Nothing to do: 1.2.3 is already submitted (PENDING_REVIEW).");
    expect(requests.map((q) => q.method)).toEqual(["GET"]);
  });

  it("a dry run only reads the status; STAGED_PUBLISH is passed through", async () => {
    const zip = await storeZip();
    const dry = await run(["publish", zip, "--dry-run"], env());
    expect(dry).toMatchObject({ code: 0, stdout: expect.stringContaining("Dry run: would upload 1.2.3 and submit it for review.") });
    expect(requests.map((q) => q.method)).toEqual(["GET"]);
    requests = [];
    expect((await run(["publish", zip], { ...env(), CWS_PUBLISH_TYPE: "STAGED_PUBLISH" })).code).toBe(0);
    expect(JSON.parse(requests.at(-1)!.body.toString())).toEqual({ publishType: "STAGED_PUBLISH" });
  });

  it("an item still in review: says so, uploads nothing more, submits nothing, and exits 3 (deferred, not failed)", async () => {
    inReview = true;
    const r = await run(["publish", await storeZip()], env());
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("the store is still reviewing a submission of this item, so it can't take 1.2.3 yet; nothing was uploaded.");
    expect(requests.map((q) => q.method)).toEqual(["GET", "POST"]);
    expect(requests.some((q) => q.path.endsWith(":publish"))).toBe(false);
  });

  it("fails with Google's message when access is denied, and never prints the token", async () => {
    failStatusWith = { code: 403, message: "The caller does not have permission" };
    const r = await run(["publish", await storeZip()], env());
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("chrome-web-store: Chrome Web Store status check failed (HTTP 403): The caller does not have permission\n");
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
  });

  it("refuses to send the token anywhere but Google, and says which settings are missing", async () => {
    const zip = await storeZip();
    const elsewhere = await run(["publish", zip], { ...env(), CWS_API_BASE: "https://example.com" });
    expect(elsewhere).toMatchObject({ code: 1, stderr: "chrome-web-store: refusing to send credentials to https://example.com\n" });
    const missing = await run(["publish", zip], { CWS_ACCESS_TOKEN: TOKEN });
    expect(missing).toMatchObject({ code: 1, stderr: "chrome-web-store: set CWS_PUBLISHER_ID, CWS_EXTENSION_ID\n" });
    expect(requests).toEqual([]);
  });
});
