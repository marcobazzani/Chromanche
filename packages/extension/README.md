# Chromanche — Chrome Extension

Companion to the Chromanche MCP server. This extension receives tool calls from the local server over a loopback WebSocket and executes them in Chrome (read DOM, click, type, screenshot, etc.). Its side panel lets you chat with OpenCode sessions from the browser.

**Install from the Chrome Web Store:** https://chromewebstore.google.com/detail/chromanche/bgpheimgaccicccalceommkncnhagmmd

**Or install unpacked** (developer mode; dev-channel builds only come this way):

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Click "Load unpacked" and select the built extension: `packages/extension/dist` (after `pnpm -r build`), or `~/.chromanche/extension` if you used the installer. This source folder itself can't be loaded: its manifest points at TypeScript files.

Use one or the other in a Chrome profile, not both: the two have different extension IDs, so both would connect.

Then click the Chromanche toolbar icon to open the side panel. Pairing with the MCP server is automatic; if the server runs in WSL (or you set `CHROMANCHE_TOKEN` / `CHROMANCHE_PORT`), enter the port and token under Settings (⚙) → "Advanced — override pairing".

See https://github.com/marcobazzani/Chromanche for the full setup including the local MCP server.

Privacy: [`PRIVACY.md`](./PRIVACY.md) — no telemetry, loopback only.
