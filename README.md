# Chromanche — self-hosted "Agent in Chrome"

<p align="center">
  <img src="packages/extension/icons/icon-128.png" alt="Chromanche logo" width="128" height="128">
</p>

[![CI](https://github.com/marcobazzani/Chromanche/actions/workflows/ci.yml/badge.svg)](https://github.com/marcobazzani/Chromanche/actions/workflows/ci.yml)

Lets any MCP-capable coding agent drive your real, logged-in Chrome through a local MCP server + MV3 extension. Works with Claude Code, Codex, OpenCode, GitHub Copilot CLI, and other MCP clients. Chromanche itself sends nothing off your machine (no telemetry; the MCP server binds `127.0.0.1` only): page content goes only to the agent you run and, from there, to the LLM provider you configured in it.

## What you get

MCP tools exposed over stdio, relayed to the extension over a localhost WebSocket. Current set (v0.16.0, 31 tools):

- **Tabs:** `tabs_list`, `tabs_create`, `tabs_close`, `tabs_activate`
- **Navigation & read:** `page_navigate`, `page_snapshot` (uid-annotated a11y tree / text / dom, optional bounds; `since:"last"` returns only changed lines since the tab's previous snapshot — a token/speed saver on heavy pages), `page_screenshot` (captures the named tab, not whichever one the user is looking at — a background tab that doesn't render a frame returns an error pointing to `tabs_activate`; scaled to fit vision models, and the pixel positions you read off it go straight to `page_click_xy`; optional `clip` to zoom into a region)
- **Interact:** `page_click`, `page_click_xy` (vision-driven coordinate click, optional double-click), `page_type`, `page_paste` (clipboard write + ⌘V/Ctrl+V, verified; replaces the user's clipboard, so only when a paste is wanted), `page_focus` (loud focus reset for SPAs that grab focus), `page_focus_state` (inspect current focus), `page_hover`, `page_press_key`, `page_scroll` (js or real-wheel mode for virtualized grids), `page_fill_form`, `page_select`, `page_upload_file`, `page_drag`, `page_handle_dialog`. `page_click`/`page_type` auto-wait for the target to be actionable (visible/stable/enabled) — pass `force: true` to skip. `page_type`, `page_press_key`, `page_click_xy` and `page_paste` report where focus settled once the page applied the input, including any suggestion list, menu or dialog the action opened; `page_type` also drops an inline auto-completion so the field holds exactly what was typed. Keyboard shortcuts take `ControlOrMeta` (⌘ on macOS, Ctrl on Windows/Linux).
- **Wait:** `page_wait` (uid/selector/text/function/response/loadstate — the antidote to racing async SPAs; `text` waits for visible page text like "Payment complete" to appear/disappear; response mode is observational and doesn't claim the tab), `page_wait_for_download` (observe the user's real download completing — never redirects, never enumerates history)
- **Batch:** `page_batch` — run several tools sequentially in one MCP round-trip (click → type → screenshot, fill multi-step forms, write a whole grid row). Aborts on first error by default; pass `stopOnError: false` to collect per-step errors.
- **Network / JS:** `page_fetch`, `page_eval_js` (optional `frame`: the focused frame or a URL pattern, including cross-origin iframes), `console_read`, `network_read`, `network_get_request` (headers + body of one buffered request — drill into a failed Office365/Graph call; observational, never claims)
- **Multi-profile:** `chromanche_list_profiles` + optional `profile` field on every tool
- **Session:** `session_release`

The default `page_snapshot` mode returns a **CDP accessibility tree with stable uids** — each interactive element gets a `[uid]` you pass directly to click/type/hover. No CSS selector guessing. Set `includeBounds=true` to add `bbox=x,y,w,h` for accessible nodes when you need stronger visual positioning. The interaction tools (all but `page_focus_state` and `page_handle_dialog`) and `page_wait` accept `includeSnapshot=true` to get an updated tree in the response, reducing round-trips.

**Multi-profile (v0.6.0+):** install the extension in multiple Chrome profiles — each mints a random tag (`p-…`) on first run and keeps it in that profile's extension storage, so it stays stable. Connected profiles appear in `chromanche_list_profiles`; pass `profile: "<tag>"` on any tool call to target a specific one. When exactly one profile is connected, the `profile` field is optional (auto-routes). When multiple are connected and the field is omitted, the tool returns a structured error with the list. Each Chrome profile can set a human-readable label in the side panel's Settings (⚙).

**Zero-config pairing (v0.5.0+):** the MCP server and the extension both derive the same WebSocket port and auth token from `sha256(timezone + platform + salt)`. No copy-paste, no port config (except under WSL, see below). Set `CHROMANCHE_TOKEN` / `CHROMANCHE_PORT` on the server and paste matching values into the side panel's Settings (⚙) → **Advanced — override pairing** if you need to override. Because a web page could compute the derived token too, the server also refuses WebSocket connections that come from a web page: only browser-extension origins (`chrome-extension://…`) and local processes, which send no origin, may connect.

**Note on concurrent MCP sessions:** one session becomes the local WebSocket leader; concurrent sessions that hit the same derived port join it through the built-in proxy path. This lets multiple MCP clients or client sessions share the same connected extension without manual port changes.

Every interactive tool auto-claims its target tab: the tab is put into a distinct orange **"Agent"** tab group and gets an amber pulsing border + "Agent is using this tab" pill — so you always know when an MCP client is driving.

## Chat from the side panel (OpenCode)

Click the Chromanche toolbar icon to open its side panel. It lists the [OpenCode](https://opencode.ai) sessions of every folder where OpenCode runs Chromanche, with their history, and lets you type to one from the browser: the message goes straight into the session (the TUI shows it live), the agent starts at once — or, if it's busy, picks it up before its next step — and its reply streams back into the panel. **Stop** interrupts a running session, **＋** starts a new one in that folder. Nothing polls and the agent calls no extra tools: the panel talks to OpenCode's own local service (`127.0.0.1`, found through `~/.local/state/opencode/service.json`) through the Chromanche MCP server.

As in the TUI, the transcript shows the agent's reasoning and every tool call — click one to see its input and output, or why it failed — plus model switches and runs that failed or were stopped. When the agent stops to ask you something (its `question` tool) or needs permission (to run a command, edit a file…), the panel shows it and you answer there: pick an option or type your own, **Allow once** / **Always allow** / **Reject**. The model chip under the message box switches the session's model and reasoning effort, from the models OpenCode has for that folder.

Other MCP clients connected to Chromanche (Claude Code, Codex, Copilot CLI, …) are listed as **browser only**: they drive the browser exactly as before, but can't be chatted with — MCP gives a server no way to start an idle agent's turn, and only OpenCode exposes one.

What you type goes to the OpenCode session and from there to whichever LLM backend it uses — the same as typing in its terminal. Chromanche keeps no chat history of its own.

The extension (updated by Chrome) and the MCP server (updated by the installer) can be on different versions: an older server still chats, without the reasoning, tool details, questions, permissions and model switching; re-run the installer to get them.

## Requirements

- Node 20+. If it's missing or older, the installer downloads the official Node.js 22 build into `~/.chromanche/node` (no sudo, SHA-256 checked, not added to your PATH) and points the MCP registrations at it.
- `curl` and `tar` for the installer (`unzip` is used when present, but not required), and `jq` to register OpenCode and GitHub Copilot CLI (without it the installer prints the config snippet to add by hand)
- A Chromium-based browser (Chrome, Edge, Brave, Arc) — 116+
- Claude Code, Codex, OpenCode, GitHub Copilot CLI, or another MCP-capable client

## Quickstart (users)

One command — downloads the latest release, registers the MCP server with supported MCP clients when their CLIs are present, and prints the Chrome steps:

```bash
curl -fsSL https://raw.githubusercontent.com/marcobazzani/Chromanche/main/scripts/install.sh | bash
```

Then add the extension to Chrome from the [Chrome Web Store](https://chromewebstore.google.com/detail/chromanche/bgpheimgaccicccalceommkncnhagmmd), or load the installer's copy unpacked; use one or the other in a Chrome profile, not both. No token paste — pairing happens automatically the first time your MCP client launches the server. The dev channel (`install-dev.sh`) builds aren't on the store: load those unpacked.

**Windows (agent in WSL, Chrome on Windows):** run the installer inside WSL. It registers the MCP server with the CLIs installed in WSL; add the extension from the Chrome Web Store link above (or load the copy the installer puts in `%USERPROFILE%\.chromanche\extension`). Automatic pairing is off under WSL (WSL and Chrome on Windows often see different timezones), so pair once by hand: click the Chromanche toolbar icon, open Settings (⚙) → **Advanced — override pairing** and enter port `48765` and the token the installer printed (it's also in `~/.chromanche/token` inside WSL; it stays the same across re-installs). The server still binds `127.0.0.1` only; Chrome reaches it through WSL2's localhost forwarding (on by default) or mirrored networking.

- **Nothing connects?** Tools return the pairing steps while no extension is connected. Check that the side panel's Settings say port `48765` and the token matches `cat ~/.chromanche/token`, then that `Test-NetConnection 127.0.0.1 -Port 48765` succeeds in PowerShell (if not, check `localhostForwarding` in `%UserProfile%\.wslconfig`).
- **Chromium inside WSL (WSLg) instead?** Same pairing steps, in that browser's Chromanche side panel.

**Windows without WSL:** the installer doesn't run there, so do it by hand — from [Releases](https://github.com/marcobazzani/Chromanche/releases) download `chromanche-mcp-server-vX.Y.Z.tgz`, unpack it into `%USERPROFILE%\.chromanche\mcp-server`, then register `node %USERPROFILE%\.chromanche\mcp-server\dist\index.cjs` as a stdio MCP server in your client (for Claude Code the installer runs `claude mcp add chromanche --scope user -- node <that file>`). Get the extension from the Chrome Web Store link above, or unzip `chromanche-extension-vX.Y.Z.zip` (not the `-chrome-web-store` one) into `%USERPROFILE%\.chromanche\extension` and load that folder unpacked.

**Uninstall:** removes Chromanche and legacy BrowserUse MCP registrations and installed files (remove the extension itself from `chrome://extensions`).
```bash
curl -fsSL https://raw.githubusercontent.com/marcobazzani/Chromanche/main/scripts/uninstall.sh | bash
```

## Known limitations

- Side-panel chat works with OpenCode 2.x sessions only; other MCP clients appear there as browser-only.
- Chrome doesn't let extensions script or debug `chrome://` pages or the Chrome Web Store, so the tools that read or act on the page fail there with Chrome's own error (e.g. "The extensions gallery cannot be scripted."). The tab still joins the orange "Agent" group and the toolbar icon gets an orange dot, but there's no border; on sites with particularly aggressive CSP the border may be missing too.
