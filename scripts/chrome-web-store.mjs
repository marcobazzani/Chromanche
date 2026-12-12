#!/usr/bin/env node
// Chrome Web Store release steps (see docs/chrome-web-store.md).
//
//   node scripts/chrome-web-store.mjs package <dist-dir> <out.zip> [--version X.Y.Z]
//       Zip a built extension the way the store wants it (no manifest "key").
//   node scripts/chrome-web-store.mjs status
//       Show what the store has (checks the credentials and IDs).
//   node scripts/chrome-web-store.mjs publish <store.zip> [--dry-run] [--no-submit]
//       Upload the package and submit it for review, unless the store already
//       has that version. --dry-run only checks; --no-submit uploads a draft.
//       Exits 3 when the store is still reviewing another version (try later).
//
// publish/status read CWS_ACCESS_TOKEN (scope .../auth/chromewebstore),
// CWS_PUBLISHER_ID and CWS_EXTENSION_ID; CWS_PUBLISH_TYPE=STAGED_PUBLISH holds
// an approved version until it's published from the dashboard.

import { basename } from "node:path";
import { ChromeWebStore, DEFERRED_EXIT_CODE, DeferredError, packageForStore, publishRelease, readZipManifest } from "./lib/chrome-web-store.mjs";

function store() {
  const env = process.env;
  const missing = ["CWS_ACCESS_TOKEN", "CWS_PUBLISHER_ID", "CWS_EXTENSION_ID"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`set ${missing.join(", ")}`);
  return new ChromeWebStore({
    accessToken: env.CWS_ACCESS_TOKEN,
    publisherId: env.CWS_PUBLISHER_ID,
    itemId: env.CWS_EXTENSION_ID,
    ...(env.CWS_API_BASE ? { apiBase: env.CWS_API_BASE } : {}),
  });
}

async function main(argv) {
  const [command, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--") && a !== "--version"));
  const versionAt = rest.indexOf("--version");
  const version = versionAt >= 0 ? rest[versionAt + 1] : undefined;
  const args = rest.filter((a, i) => !a.startsWith("--") && !(versionAt >= 0 && i === versionAt + 1));

  switch (command) {
    case "package": {
      const [distDir, outZip] = args;
      if (!distDir || !outZip) throw new Error("usage: package <dist-dir> <out.zip> [--version X.Y.Z]");
      const { zip, manifest } = packageForStore({ distDir, outZip, version });
      console.log(`${basename(zip)}: ${manifest.name} ${manifest.version}, ready for the Chrome Web Store.`);
      return;
    }
    case "status": {
      const s = await store().fetchStatus();
      console.log(JSON.stringify(s, null, 2));
      return;
    }
    case "publish": {
      const [zipPath] = args;
      if (!zipPath) throw new Error("usage: publish <store.zip> [--dry-run] [--no-submit]");
      const manifest = readZipManifest(zipPath);
      await publishRelease({
        store: store(),
        zipPath,
        version: manifest.version,
        publishType: process.env.CWS_PUBLISH_TYPE || "DEFAULT_PUBLISH",
        submit: !flags.has("--no-submit"),
        dryRun: flags.has("--dry-run"),
      });
      return;
    }
    default:
      throw new Error("usage: chrome-web-store.mjs package|status|publish … (see the header of this file)");
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`chrome-web-store: ${err.message}`);
  // Another version still in review: nothing wrong with this one, it just has to wait.
  process.exit(err instanceof DeferredError ? DEFERRED_EXIT_CODE : 1);
});
