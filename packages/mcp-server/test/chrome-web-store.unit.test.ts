import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
// Release helper for the Chrome Web Store. Plain .mjs, no types — vitest
// transpiles and runs it directly.
// @ts-expect-error — no type declarations for the .mjs helper
import { ChromeWebStore, checkApiBase, compareVersions, decide, DeferredError, publishRelease, storeManifest, validateStoreManifest } from "../../../scripts/lib/chrome-web-store.mjs";

const ITEM = "abcdefghijklmnopabcdefghijklmnop";
const PUBLISHER = "1b2c3d4e-0000-4000-8000-123456789abc";

const manifest = (over: Record<string, unknown> = {}) => ({
  manifest_version: 3,
  name: "Chromanche",
  version: "0.15.0",
  description: "Drive Chrome from a local agent.",
  icons: { "128": "icons/icon-128.png" },
  ...over,
});

const status = (over: Record<string, unknown> = {}) => ({ name: `publishers/${PUBLISHER}/items/${ITEM}`, itemId: ITEM, ...over });
const revision = (state: string, ...versions: string[]) => ({
  state,
  distributionChannels: versions.map((crxVersion) => ({ crxVersion, deployPercentage: 100 })),
});

describe("store package manifest", () => {
  it("drops the unpacked-only fields (the ID-pinning key) and keeps the rest", () => {
    const m = manifest({ key: "MIIB…", version_name: "0.15.0-dev+abc1234", update_url: "https://x", permissions: ["tabs"] });
    expect(storeManifest(m)).toEqual(manifest({ permissions: ["tabs"] }));
  });

  it("catches what the store would reject", () => {
    expect(validateStoreManifest(manifest(), { version: "0.15.0" })).toEqual([]);
    expect(validateStoreManifest(manifest(), { version: "0.15.1" })).toEqual(["manifest version 0.15.0 doesn't match the release (0.15.1)"]);
    expect(validateStoreManifest(manifest({ version: "0.15.0-rc.1" }))).toEqual(['version "0.15.0-rc.1" must be 1 to 4 dot-separated integers']);
    expect(validateStoreManifest(manifest({ key: "MIIB" }))).toEqual(['"key" isn\'t allowed in a store package']);
    expect(validateStoreManifest(manifest({ description: "x".repeat(133) }))).toEqual([
      "description must be at most 132 characters (it's the store summary)",
    ]);
    expect(validateStoreManifest(manifest({ icons: { "48": "a.png" }, manifest_version: 2 }))).toEqual([
      "manifest_version must be 3",
      'icons["128"] is required (the store icon)',
    ]);
  });

  it("the extension's real manifest is a valid store package once the key is dropped", () => {
    const real = JSON.parse(readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));
    expect(validateStoreManifest(storeManifest(real), { version: real.version })).toEqual([]);
    // Minimum permissions: nothing the extension doesn't use (the store rejects unused ones).
    expect(real.permissions).not.toContain("identity");
  });
});

describe("what to do with a release, given the store's status", () => {
  it("compares versions numerically", () => {
    expect(compareVersions("0.15.0", "0.9.9")).toBe(1);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.14.10", "0.15")).toBe(-1);
  });

  it("uploads a newer version; skips one the store already has (re-runs are harmless)", () => {
    expect(decide(status(), "0.15.0")).toEqual({ action: "upload" });
    expect(decide(status({ publishedItemRevisionStatus: revision("PUBLISHED", "0.14.0") }), "0.15.0")).toEqual({ action: "upload" });
    expect(decide(status({ publishedItemRevisionStatus: revision("PUBLISHED", "0.15.0") }), "0.15.0")).toMatchObject({ action: "skip" });
    expect(decide(status({ submittedItemRevisionStatus: revision("PENDING_REVIEW", "0.15.0") }), "0.15.0")).toEqual({
      action: "skip",
      reason: "0.15.0 is already submitted (PENDING_REVIEW)",
    });
  });

  it("re-submits a version whose review was rejected or cancelled", () => {
    expect(decide(status({ submittedItemRevisionStatus: revision("REJECTED", "0.15.0") }), "0.15.0")).toEqual({ action: "upload" });
    expect(decide(status({ submittedItemRevisionStatus: revision("CANCELLED", "0.15.0") }), "0.15.1")).toEqual({ action: "upload" });
  });

  it("defers while another version is in review; refuses an older version and a taken-down item", () => {
    expect(decide(status({ publishedItemRevisionStatus: revision("PUBLISHED", "0.16.0") }), "0.15.0")).toEqual({
      action: "refuse",
      reason: "the store already has 0.16.0, newer than 0.15.0",
    });
    expect(decide(status({ submittedItemRevisionStatus: revision("PENDING_REVIEW", "0.15.0") }), "0.15.1")).toMatchObject({
      action: "defer",
      reason: expect.stringMatching(/^0\.15\.0 is waiting for review; publish or cancel it in the developer dashboard/),
    });
    expect(decide(status({ submittedItemRevisionStatus: revision("STAGED", "0.15.0") }), "0.15.1")).toMatchObject({
      action: "defer",
      reason: expect.stringMatching(/is approved and staged/),
    });
    expect(decide(status({ takenDown: true }), "0.15.0")).toMatchObject({ action: "refuse" });
  });
});

describe("Chrome Web Store API v2 client", () => {
  function stubFetch(responses: Array<{ status?: number; body: unknown }>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = responses.shift() ?? { body: {} };
      return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 });
    });
    return { fetch, calls };
  }

  it("only sends the token to Google (or a loopback fake)", () => {
    expect(checkApiBase("https://chromewebstore.googleapis.com/")).toBe("https://chromewebstore.googleapis.com");
    expect(checkApiBase("http://127.0.0.1:4567")).toBe("http://127.0.0.1:4567");
    expect(() => checkApiBase("https://evil.example")).toThrow(/refusing to send credentials to https:\/\/evil\.example/);
    expect(() => checkApiBase("http://chromewebstore.googleapis.com")).toThrow(/refusing/);
  });

  it("calls fetchStatus, upload and publish on the v2 endpoints with the bearer token", async () => {
    const { fetch, calls } = stubFetch([{ body: status() }, { body: { uploadState: "SUCCEEDED", crxVersion: "0.15.0" } }, { body: { state: "PENDING_REVIEW" } }]);
    const store = new ChromeWebStore({ publisherId: PUBLISHER, itemId: ITEM, accessToken: "ya29.token", fetch });
    await store.fetchStatus();
    await store.upload(Buffer.from("PK zip"));
    await store.publish("STAGED_PUBLISH");
    const item = `publishers/${PUBLISHER}/items/${ITEM}`;
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", `https://chromewebstore.googleapis.com/v2/${item}:fetchStatus`],
      ["POST", `https://chromewebstore.googleapis.com/upload/v2/${item}:upload`],
      ["POST", `https://chromewebstore.googleapis.com/v2/${item}:publish`],
    ]);
    expect(calls.every((c) => (c.init.headers as Record<string, string>).authorization === "Bearer ya29.token")).toBe(true);
    expect((calls[1]!.init.headers as Record<string, string>)["content-type"]).toBe("application/zip");
    expect(calls[2]!.init.body).toBe(JSON.stringify({ publishType: "STAGED_PUBLISH" }));
  });

  it("reports Google's error message, and rejects IDs that can't be extension IDs", async () => {
    const { fetch } = stubFetch([{ status: 403, body: { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } } }]);
    const store = new ChromeWebStore({ publisherId: PUBLISHER, itemId: ITEM, accessToken: "t", fetch });
    await expect(store.fetchStatus()).rejects.toThrow("Chrome Web Store status check failed (HTTP 403): The caller does not have permission");
    expect(() => new ChromeWebStore({ publisherId: PUBLISHER, itemId: "not-an-id", accessToken: "t" })).toThrow(/isn't a Chrome extension ID/);
    expect(() => new ChromeWebStore({ publisherId: "", itemId: ITEM, accessToken: "t" })).toThrow(/missing publisherId/);
  });
});

describe("publishing a release", () => {
  function fakeStore(statuses: unknown[], upload: unknown = { uploadState: "SUCCEEDED", crxVersion: "0.15.0" }) {
    return {
      name: `publishers/${PUBLISHER}/items/${ITEM}`,
      fetchStatus: vi.fn(async () => statuses.shift() ?? status()),
      upload: vi.fn(async () => upload),
      publish: vi.fn(async () => ({ state: "PENDING_REVIEW", warningInfo: { warnings: [{ reason: "DEPRECATED_API", description: "x is deprecated" }] } })),
    };
  }
  const zipPath = new URL("../package.json", import.meta.url).pathname; // any file: the bytes are opaque here

  it("uploads, then submits for review", async () => {
    const store = fakeStore([status({ publishedItemRevisionStatus: revision("PUBLISHED", "0.14.0") })]);
    const lines: string[] = [];
    const r = await publishRelease({ store, zipPath, version: "0.15.0", log: (l: string) => lines.push(l) });
    expect(r).toEqual({ action: "submitted", state: "PENDING_REVIEW" });
    expect(store.upload).toHaveBeenCalledWith(readFileSync(zipPath));
    expect(store.publish).toHaveBeenCalledWith("DEFAULT_PUBLISH");
    expect(lines).toEqual([
      `Store item ${ITEM}: published 0.14.0; submitted none.`,
      expect.stringMatching(/^Uploading 0\.15\.0 \(\d+ bytes\)…$/),
      "Warning: DEPRECATED_API: x is deprecated",
      "Submitted 0.15.0 for review: PENDING_REVIEW.",
    ]);
  });

  it("waits for an upload the store processes asynchronously", async () => {
    const store = fakeStore([status(), status({ lastAsyncUploadState: "IN_PROGRESS" }), status({ lastAsyncUploadState: "SUCCEEDED" })], { uploadState: "IN_PROGRESS" });
    const sleep = vi.fn(async () => {});
    await expect(publishRelease({ store, zipPath, version: "0.15.0", log: () => {}, sleep })).resolves.toMatchObject({ action: "submitted" });
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("stops on a failed or stuck upload, or a package with another version", async () => {
    await expect(publishRelease({ store: fakeStore([status()], { uploadState: "FAILED" }), zipPath, version: "0.15.0", log: () => {} })).rejects.toThrow(
      /didn't accept the upload \(state FAILED\)/,
    );
    const stuck = fakeStore([status()], { uploadState: "IN_PROGRESS" });
    stuck.fetchStatus.mockResolvedValue(status({ lastAsyncUploadState: "IN_PROGRESS" }));
    await expect(publishRelease({ store: stuck, zipPath, version: "0.15.0", log: () => {}, sleep: async () => {}, pollAttempts: 3, pollIntervalMs: 10 })).rejects.toThrow(
      /still processing the upload/,
    );
    const other = fakeStore([status()], { uploadState: "SUCCEEDED", crxVersion: "0.14.9" });
    await expect(publishRelease({ store: other, zipPath, version: "0.15.0", log: () => {} })).rejects.toThrow(/read version 0\.14\.9/);
    expect(other.publish).not.toHaveBeenCalled();
  });

  it("explains an item the store is still reviewing (fetchStatus doesn't always show it) as deferred, not failed", async () => {
    const store = fakeStore([status()]);
    store.upload.mockRejectedValue(new Error("Chrome Web Store upload failed (HTTP 400): You may not edit or publish an item that is in review."));
    const run = publishRelease({ store, zipPath, version: "0.15.1", log: () => {} });
    await expect(run).rejects.toBeInstanceOf(DeferredError);
    await expect(run).rejects.toThrow(
      /^the store is still reviewing a submission of this item, so it can't take 0\.15\.1 yet; nothing was uploaded\. Re-run this job once the review is over/,
    );
    expect(store.publish).not.toHaveBeenCalled();
    // Reported by fetchStatus: deferred before uploading anything.
    const pending = fakeStore([status({ submittedItemRevisionStatus: revision("PENDING_REVIEW", "0.15.0") })]);
    await expect(publishRelease({ store: pending, zipPath, version: "0.15.1", log: () => {} })).rejects.toBeInstanceOf(DeferredError);
    expect(pending.upload).not.toHaveBeenCalled();
    // Other upload errors stay failures.
    const broken = fakeStore([status()]);
    broken.upload.mockRejectedValue(new Error("Chrome Web Store upload failed (HTTP 400): Manifest is invalid"));
    await expect(publishRelease({ store: broken, zipPath, version: "0.15.1", log: () => {} })).rejects.not.toBeInstanceOf(DeferredError);
  });

  it("skips what the store already has, refuses what it can't take, and a dry run changes nothing", async () => {
    const already = fakeStore([status({ submittedItemRevisionStatus: revision("PENDING_REVIEW", "0.15.0") })]);
    await expect(publishRelease({ store: already, zipPath, version: "0.15.0", log: () => {} })).resolves.toMatchObject({ action: "skipped" });
    const newer = fakeStore([status({ publishedItemRevisionStatus: revision("PUBLISHED", "0.16.0") })]);
    await expect(publishRelease({ store: newer, zipPath, version: "0.15.0", log: () => {} })).rejects.toThrow("Not uploading 0.15.0: the store already has 0.16.0, newer than 0.15.0.");
    const dry = fakeStore([status()]);
    await expect(publishRelease({ store: dry, zipPath, version: "0.15.0", dryRun: true, log: () => {} })).resolves.toEqual({ action: "dry-run" });
    const draft = fakeStore([status()]);
    await expect(publishRelease({ store: draft, zipPath, version: "0.15.0", submit: false, log: () => {} })).resolves.toEqual({ action: "uploaded" });
    for (const s of [already, newer, dry]) expect(s.upload).not.toHaveBeenCalled();
    expect(draft.publish).not.toHaveBeenCalled();
    expect(dry.publish).not.toHaveBeenCalled();
  });
});
