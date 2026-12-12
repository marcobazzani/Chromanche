// Chrome Web Store packaging and publishing (Chrome Web Store API v2), used by
// the release workflow. No dependencies: Node's fetch, plus the zip/unzip
// CLIs that GitHub's runners and macOS ship.
//
// The store package differs from the unpacked one in a single way: no
// manifest "key". That key pins the unpacked extension's ID; the store
// refuses it on an item's first upload and manages the item's key itself
// afterwards.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const CWS_API = "https://chromewebstore.googleapis.com";
export const PUBLISH_TYPES = ["DEFAULT_PUBLISH", "STAGED_PUBLISH"];

const VERSION_RE = /^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){0,3}$/;

/* ---------------- packaging ---------------- */

/** The manifest as the store wants it: no unpacked-only fields. */
export function storeManifest(manifest) {
  const { key: _key, version_name: _versionName, update_url: _updateUrl, ...rest } = manifest;
  return rest;
}

/** What the store would reject the package for, caught before uploading. */
export function validateStoreManifest(manifest, { version } = {}) {
  const problems = [];
  if (manifest.manifest_version !== 3) problems.push("manifest_version must be 3");
  if (typeof manifest.version !== "string" || !VERSION_RE.test(manifest.version)) {
    problems.push(`version "${manifest.version}" must be 1 to 4 dot-separated integers`);
  } else if (version && manifest.version !== version) {
    problems.push(`manifest version ${manifest.version} doesn't match the release (${version})`);
  }
  if (typeof manifest.name !== "string" || !manifest.name.trim() || manifest.name.length > 75) {
    problems.push("name must be 1 to 75 characters");
  }
  if (typeof manifest.description !== "string" || manifest.description.length > 132) {
    problems.push("description must be at most 132 characters (it's the store summary)");
  }
  if (!manifest.icons?.["128"]) problems.push('icons["128"] is required (the store icon)');
  for (const field of ["key", "update_url"]) {
    if (field in manifest) problems.push(`"${field}" isn't allowed in a store package`);
  }
  return problems;
}

/** Zip a built extension for the store: manifest.json at the root, no "key". */
export function packageForStore({ distDir, outZip, version }) {
  const manifest = storeManifest(JSON.parse(readFileSync(join(distDir, "manifest.json"), "utf8")));
  const problems = validateStoreManifest(manifest, { version });
  const icon = manifest.icons?.["128"];
  if (icon && !existsSync(join(distDir, icon))) problems.push(`the 128px icon ${icon} is missing from ${distDir}`);
  if (problems.length) throw new Error(`Not a valid Chrome Web Store package:\n  - ${problems.join("\n  - ")}`);

  const stage = mkdtempSync(join(tmpdir(), "chromanche-cws-"));
  try {
    cpSync(distDir, stage, { recursive: true });
    writeFileSync(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const out = resolve(outZip);
    rmSync(out, { force: true });
    execFileSync("zip", ["-r", "-X", "-q", out, ".", "-x", "*.DS_Store"], { cwd: stage });
    return { zip: out, manifest };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function readZipManifest(zipPath) {
  return JSON.parse(execFileSync("unzip", ["-p", zipPath, "manifest.json"], { encoding: "utf8" }));
}

/* ---------------- store status ---------------- */

/**
 * The store can't take this version yet — another one is still in review.
 * Not a failure of the release: the CLI exits with DEFERRED_EXIT_CODE and the
 * workflow turns that into a warning.
 */
export class DeferredError extends Error {
  constructor(message) {
    super(message);
    this.name = "DeferredError";
  }
}

export const DEFERRED_EXIT_CODE = 3;

export function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

function versionsOf(revision) {
  return (revision?.distributionChannels ?? []).map((c) => c.crxVersion).filter((v) => typeof v === "string");
}

/**
 * What to do with `version` given the item's fetchStatus: skip when the store
 * already has it published or submitted (so re-running a release is
 * harmless), defer while another version is in review, refuse when it has
 * something newer or the item was taken down, upload otherwise.
 */
export function decide(status, version) {
  if (status?.takenDown) {
    return { action: "refuse", reason: "the item was taken down for a policy violation (see the developer dashboard)" };
  }
  const submitted = status?.submittedItemRevisionStatus;
  const submittedVersions = versionsOf(submitted);
  const publishedVersions = versionsOf(status?.publishedItemRevisionStatus);
  if (submittedVersions.includes(version) && submitted?.state !== "REJECTED" && submitted?.state !== "CANCELLED") {
    return { action: "skip", reason: `${version} is already submitted (${submitted.state ?? "unknown state"})` };
  }
  if (publishedVersions.includes(version)) return { action: "skip", reason: `${version} is already published` };
  const newest = [...publishedVersions, ...submittedVersions].sort(compareVersions).at(-1);
  if (newest && compareVersions(version, newest) < 0) {
    return { action: "refuse", reason: `the store already has ${newest}, newer than ${version}` };
  }
  if (submitted?.state === "PENDING_REVIEW" || submitted?.state === "STAGED") {
    const what = submitted.state === "STAGED" ? "is approved and staged" : "is waiting for review";
    return {
      action: "defer",
      reason: `${submittedVersions.join(", ") || "another version"} ${what}; publish or cancel it in the developer dashboard, then re-run`,
    };
  }
  return { action: "upload" };
}

/* ---------------- API client ---------------- */

/** The token only ever goes to Google, or to a loopback fake in tests. */
export function checkApiBase(base) {
  const url = new URL(base);
  const loopback = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (!loopback && url.origin !== CWS_API) throw new Error(`refusing to send credentials to ${url.origin}`);
  return url.origin;
}

export class ChromeWebStore {
  constructor({ publisherId, itemId, accessToken, apiBase = CWS_API, fetch: fetchImpl = globalThis.fetch }) {
    for (const [name, value] of Object.entries({ publisherId, itemId, accessToken })) {
      if (!value) throw new Error(`missing ${name}`);
    }
    if (!/^[a-p]{32}$/.test(itemId)) throw new Error(`"${itemId}" isn't a Chrome extension ID (32 letters a-p)`);
    this.name = `publishers/${encodeURIComponent(publisherId)}/items/${itemId}`;
    this.base = checkApiBase(apiBase);
    this.token = accessToken;
    this.fetch = fetchImpl;
  }

  async call(method, path, what, { body, contentType } = {}) {
    const res = await this.fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(contentType ? { "content-type": contentType } : {}) },
      ...(body !== undefined ? { body } : {}),
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const detail = json?.error?.message ?? text.slice(0, 300);
      throw new Error(`Chrome Web Store ${what} failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`);
    }
    if (json === undefined) throw new Error(`Chrome Web Store ${what} returned something that isn't JSON`);
    return json;
  }

  fetchStatus() {
    return this.call("GET", `/v2/${this.name}:fetchStatus`, "status check");
  }

  upload(zipBytes) {
    return this.call("POST", `/upload/v2/${this.name}:upload`, "upload", { body: zipBytes, contentType: "application/zip" });
  }

  publish(publishType = "DEFAULT_PUBLISH") {
    return this.call("POST", `/v2/${this.name}:publish`, "submission", {
      body: JSON.stringify({ publishType }),
      contentType: "application/json",
    });
  }
}

/* ---------------- the release step ---------------- */

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Upload `zipPath` (version `version`) and submit it for review — unless the
 * store already has it. `dryRun` only reads the item's status.
 */
export async function publishRelease({
  store,
  zipPath,
  version,
  publishType = "DEFAULT_PUBLISH",
  submit = true,
  dryRun = false,
  pollIntervalMs = 5_000,
  pollAttempts = 60,
  log = console.log,
  sleep = sleepMs,
}) {
  if (!PUBLISH_TYPES.includes(publishType)) throw new Error(`publish type must be one of ${PUBLISH_TYPES.join(", ")}`);
  const status = await store.fetchStatus();
  const live = versionsOf(status.publishedItemRevisionStatus).join(", ") || "none";
  const pending = status.submittedItemRevisionStatus
    ? `${versionsOf(status.submittedItemRevisionStatus).join(", ") || "?"} (${status.submittedItemRevisionStatus.state})`
    : "none";
  log(`Store item ${status.itemId ?? store.name}: published ${live}; submitted ${pending}.`);
  if (status.warned) log("Warning: the item has a policy warning; check the developer dashboard.");

  const decision = decide(status, version);
  if (decision.action === "skip") {
    log(`Nothing to do: ${decision.reason}.`);
    return { action: "skipped", reason: decision.reason };
  }
  if (decision.action === "refuse") throw new Error(`Not uploading ${version}: ${decision.reason}.`);
  if (decision.action === "defer") throw new DeferredError(`Not uploading ${version} yet: ${decision.reason}.`);
  if (dryRun) {
    log(`Dry run: would upload ${version}${submit ? " and submit it for review" : ""}.`);
    return { action: "dry-run" };
  }

  const bytes = readFileSync(zipPath);
  log(`Uploading ${version} (${bytes.length} bytes)…`);
  let uploaded;
  try {
    uploaded = await store.upload(bytes);
  } catch (err) {
    // fetchStatus doesn't always report a submission made in the dashboard
    // (the item's first one never shows), so this is where it surfaces.
    if (/in review/i.test(err.message)) {
      throw new DeferredError(
        `the store is still reviewing a submission of this item, so it can't take ${version} yet; nothing was uploaded. ` +
          "Re-run this job once the review is over (or after cancelling it in the developer dashboard)",
      );
    }
    throw err;
  }
  let state = uploaded.uploadState;
  for (let i = 0; state === "IN_PROGRESS" && i < pollAttempts; i++) {
    await sleep(pollIntervalMs);
    state = (await store.fetchStatus()).lastAsyncUploadState;
  }
  if (state !== "SUCCEEDED") {
    throw new Error(
      state === "IN_PROGRESS"
        ? `the store was still processing the upload after ${Math.round((pollAttempts * pollIntervalMs) / 1000)}s; check the developer dashboard`
        : `the store didn't accept the upload (state ${state ?? "unknown"}); check the developer dashboard`,
    );
  }
  if (uploaded.crxVersion && uploaded.crxVersion !== version) {
    throw new Error(`the store read version ${uploaded.crxVersion} from the package, expected ${version}`);
  }
  if (!submit) {
    log(`Uploaded ${version}; not submitted for review.`);
    return { action: "uploaded" };
  }

  const submitted = await store.publish(publishType);
  for (const w of submitted.warningInfo?.warnings ?? []) log(`Warning: ${w.reason}: ${w.description}`);
  log(`Submitted ${version} for review: ${submitted.state ?? "unknown state"}.`);
  return { action: "submitted", state: submitted.state };
}
