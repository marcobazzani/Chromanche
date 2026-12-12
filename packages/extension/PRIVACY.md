# Chromanche — Privacy Policy

**TL;DR: No data leaves your machine via this extension.** It only talks to the Chromanche server on your own computer (`127.0.0.1`), and only on behalf of the AI agent you run.

## What Chromanche does

Chromanche is a Chrome MV3 extension that connects to a local-loopback WebSocket server (`ws://127.0.0.1:<port>`) run by a process on your own computer. That local process exposes an MCP (Model Context Protocol) server over stdio, which MCP-capable clients (OpenCode, Claude Code, Codex, …) can use to drive Chrome — open tabs, read page content, click, type, inspect logs. The extension's side panel lets you chat with OpenCode sessions from the browser.

## What data Chromanche handles

When your agent asks for it, and only in the tabs it's working in, the extension reads and passes to the local Chromanche server:

- **Website content** — page text and structure (an accessibility tree), screenshots, form field values, and the results of expressions the agent evaluates in the page.
- **Web browsing activity** — the titles and URLs of your open tabs, and the console messages and network requests of tabs the agent inspects.
- **Downloads** — the name, location and state of files a page downloads during the agent's task.

It does this only in response to a request from the local server, never in the background, and keeps none of it: the data goes to the agent you run, which uses it for the task you gave it.

## What data Chromanche collects, transmits, or stores

- **Nothing is sent off-device by this extension.** The extension's only outbound connection is to `127.0.0.1` (your own machine). It does not contact any author-controlled server, analytics provider, CDN, or telemetry endpoint. The author receives no data at all.
- **No third-party SDKs are bundled.** The build output contains only this project's code, the Zod runtime, and Chrome's built-in extension APIs.
- **Local storage** (`chrome.storage.local`) is used to remember the auth token and port you configured in the side panel's settings, a random per-profile id and the label you give it, the most recent connection status, and which chat the side panel last showed. These values never leave your machine.
- **Side-panel chat messages** go over the same loopback WebSocket to the local MCP server, which hands them to the OpenCode session you picked through OpenCode's own local service on `127.0.0.1` (it reads that service's address and password from OpenCode's `service.json`, and refuses any non-local address). So do your answers to the agent's questions, your permission decisions, and model switches. The panel shows the session's transcript — including the agent's reasoning and its tool calls' inputs and outputs — as OpenCode reports it. Neither the extension nor the MCP server stores chat history; OpenCode keeps the session as it always does.
- **LLM traffic is not handled by this extension.** If you use OpenCode, Claude Code or any other MCP client with Chromanche, the LLM provider that client is configured to use will see the instructions you give it and the page content your agent reads — including messages you type in the side panel to an OpenCode session — and that traffic flows between the client and the provider directly, not through this extension.

## Permissions explained

- `tabs`, `tabGroups` — read the list of your open tabs, create/close/activate them, and group the tabs the agent is driving under an orange "Agent" group so you can always see which tabs are being controlled.
- `scripting` — inject the extension's own bundled scripts into the tab the agent works in, to read the DOM, click elements, type into inputs, and draw the amber activity overlay.
- `debugger` — attach Chrome's DevTools Protocol to the tab the agent works in, to read the accessibility tree, take screenshots, send real mouse and keyboard input, evaluate JavaScript, read console messages and network activity, and handle dialogs and file inputs. Chrome displays a warning banner ("Chromanche started debugging this browser") whenever this is active, so you always have visibility.
- `storage` — remember the local auth token, the configured port, the profile id and label, the connection status, and the side panel's last selected chat.
- `alarms` — fire a 25-second keepalive ping so Chrome doesn't park the service worker between agent operations.
- `downloads` — let the agent wait for a file a page downloads during its task, and report its name, location and state.
- `sidePanel` — show the Chromanche side panel (connection status, settings, and chat with OpenCode sessions) when you click the toolbar icon.
- `host_permissions: <all_urls>` — required so the extension can act on whichever page you ask the agent to drive. The extension does not automatically inject into any page; scripts are only injected in response to an explicit tool call from the local MCP server.

## What leaves your computer

- LLM requests made by your MCP client (e.g. OpenCode or Claude Code) go to whichever provider you've configured there — the extension does not see or intermediate those. Page content your agent reads, and side-panel chat messages, become part of those requests once the agent uses them.
- No other outbound network traffic originates from this extension.

## Limited Use

Chromanche's use of information received through Chrome's extension APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), including its Limited Use requirements. The data is used only to carry out what your agent was asked to do in the browser; it is not sold, not used for advertising or creditworthiness, not transferred to the author or any third party, and no human reads it.

## Contact

Issues, questions: https://github.com/marcobazzani/Chromanche/issues
