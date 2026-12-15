# Chrome Web Store listing

Everything the developer dashboard asks for, in one place. The images in this
folder are rendered from the real extension UI by
`test/store-assets.render.test.ts` (see its header to regenerate them).

## Package

Upload `chromanche-extension-vX.Y.Z-chrome-web-store.zip` from the GitHub
release (it's the regular build without the manifest `key`). After the first
version, releases upload it automatically — see `docs/chrome-web-store.md`.

## Store listing tab

**Title and summary** come from the package (`name`, `description`).

**Description**

```
Chromanche connects the AI agent on your computer — OpenCode, Claude Code, Codex, GitHub Copilot CLI or any other MCP client — to the Chrome you already use, with your logins, tabs and extensions. Ask it to check a bug in your web app, fill in a form or pull numbers from a dashboard, and it works in real tabs while you watch.

HOW IT WORKS
Chromanche pairs with a small local program, the Chromanche MCP server, that your MCP client starts. The agent can then:
• list, open, switch and close tabs
• read pages as an accessibility tree with stable element ids, and take screenshots
• click, type, paste, select, drag, upload files and fill forms with real input events
• wait for elements, text or downloads, and read console messages and network requests
• handle dialogs and work inside iframes

YOU ALWAYS SEE WHAT IT DOES
Tabs the agent works in go into an orange "Agent" tab group and get an amber border with an "Agent is using this tab" badge. Chrome also shows its debugging banner while the agent is attached.

CHAT FROM THE SIDE PANEL
Click the toolbar icon to open the side panel, pick one of your OpenCode sessions and type: the message goes straight into the session, the agent starts, and its reply streams back. As in OpenCode's terminal, you see its reasoning and every tool call (click one for its input and output), answer the questions it asks and the permissions it needs, and switch its model. Stop it with one click, or start a new session. Other MCP clients show up as browser-only.

PRIVATE BY DESIGN
• The extension only talks to 127.0.0.1, the Chromanche server on your own machine. No servers of ours, no analytics, no telemetry.
• Connections are authenticated with a pairing token, and web pages can't connect.
• Page content goes only to the agent you run, and from there to the AI provider you configured in it.

SETUP
1. Run the installer from https://github.com/marcobazzani/Chromanche (macOS, Linux, or Windows with WSL). It registers the MCP server with the agents it finds.
2. Install this extension. Pairing is automatic.
3. Ask your agent to use the browser.

Source code and issues: https://github.com/marcobazzani/Chromanche
```

- **Category:** Developer Tools
- **Language:** English
- **Store icon (128×128):** upload `icons/icon-128.png` here. It is a separate upload — the store does *not* take it from the package — so re-upload it whenever the icon changes
- **Screenshots (1280×800):** `screenshot-1-chat.png`, `screenshot-2-working.png`
- **Small promo tile (440×280):** `promo-small-440x280.png`
- **Marquee promo tile (1400×560):** `promo-marquee-1400x560.png`
- **Homepage URL:** https://github.com/marcobazzani/Chromanche
- **Support URL:** https://github.com/marcobazzani/Chromanche/issues
- **Mature content:** no

## Privacy tab

**Single purpose**

```
Chromanche lets the user's own AI agent (an MCP client running on their computer, such as OpenCode or Claude Code) operate their Chrome browser — read and act on the tabs it is asked to work in — over a local, loopback-only connection, with a side panel to see and chat with that agent.
```

**Permission justifications**

| Permission | Justification |
|---|---|
| `tabs` | The agent lists the user's open tabs (titles and URLs) to find the one it was asked to work in, and opens, switches to and closes tabs while doing a task. |
| `tabGroups` | Tabs the agent is driving are put into a dedicated orange "Agent" tab group, so the user can always see which tabs are being controlled. |
| `scripting` | Injects the extension's own bundled scripts into the tab the agent works in: the activity overlay (amber border and "Agent is using this tab" badge) and helpers that read the page, click, and type into fields. Nothing is injected into tabs the agent wasn't asked to use. |
| `debugger` | Attaches the Chrome DevTools Protocol to the tab the agent works in, to read the page's accessibility tree, take screenshots, send real mouse and keyboard input, read console messages and network requests, handle JavaScript dialogs, set files on file inputs and evaluate expressions. Chrome shows its "started debugging this browser" banner whenever it is attached. |
| `storage` | Stores, locally: the pairing settings the user can override (port and token), a random per-profile id and the label the user gives it, the connection status, and the side panel's last selected session. |
| `alarms` | A 25-second keep-alive alarm so Chrome doesn't suspend the service worker, and drop the connection to the local server, in the middle of an agent's task. |
| `downloads` | Lets the agent wait for a file a page downloads during its task (for example an exported report) and tells it the file's name, location and state. |
| `sidePanel` | The toolbar icon opens the Chromanche side panel: connection status, settings, and chat with the user's OpenCode sessions (their transcript, the questions and permission requests they're waiting on, their model). |
| Host permission `<all_urls>` | The agent works on whichever website the user asks it to (typically their own logged-in web apps), so the sites can't be known in advance. Scripts are injected and the debugger attached only in tabs the agent is asked to act on, never automatically. |

**Remote code** (the dashboard didn't ask in Dec 2026; kept in case it does
again): Yes, I am using remote code.

```
All of the extension's own code is in the package; it never downloads or runs code in its own context. One developer tool, page_eval_js, lets the user's local AI agent evaluate a JavaScript expression in a web page it was asked to work on, through the Chrome DevTools Protocol (chrome.debugger, Runtime.evaluate), like typing it into the DevTools console. The expression comes from the user's own MCP client over an authenticated loopback connection (127.0.0.1), never from a remote server, and runs only in that page, not in the extension.
```

**Data usage — what the extension handles:** Website content; Web browsing
activity; User activity (network requests of tabs the agent inspects). It
handles them only on the user's agent's request and sends them only to the
local server — see `PRIVACY.md`.

**Data usage — certifications** (the publisher ticks these):

- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL:** https://github.com/marcobazzani/Chromanche/blob/main/packages/extension/PRIVACY.md

## Test instructions tab

No credentials. Additional instructions (500 characters max):

```
Chromanche is driven by its local MCP server; without it the side panel shows "Not connected" (expected). To test on macOS/Linux: run curl -fsSL https://raw.githubusercontent.com/marcobazzani/Chromanche/main/scripts/install.sh | bash, then ask an MCP client it registered (OpenCode, Claude Code): "open https://example.com in a new tab and tell me the title". The tab joins the orange Agent group with an amber border. Docs: github.com/marcobazzani/Chromanche
```

## Distribution tab

- **Payments:** free
- **Visibility:** public (it was unlisted until v0.16.1). The link is
  https://chromewebstore.google.com/detail/chromanche/bgpheimgaccicccalceommkncnhagmmd
  (the installer, the READMEs and the MCP server's "no extension connected"
  error link to it; the URL lives in `packages/shared/src/links.ts` and
  `scripts/install.sh`)
- **Regions:** all
