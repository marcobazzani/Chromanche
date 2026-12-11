# Chromanche — Chrome Extension

Companion to the Chromanche MCP server. This extension receives tool calls from the local server over a loopback WebSocket and executes them in Chrome (read DOM, click, type, screenshot, etc.). Its side panel lets you chat with the connected MCP client sessions from the browser.

**Install (unpacked):**

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Click "Load unpacked" and select this folder.
4. Click the Chromanche toolbar icon to open the side panel. Pairing with the MCP server is automatic; if the server runs in WSL (or you set `CHROMANCHE_TOKEN` / `CHROMANCHE_PORT`), enter the port and token under Settings (⚙) → "Advanced — override pairing".

See https://github.com/marcobazzani/Chromanche for the full setup including the local MCP server.

Privacy: [`PRIVACY.md`](./PRIVACY.md) — no telemetry, loopback only.
