import { Dispatcher } from "./dispatcher.js";
import { WsClient } from "./ws-client.js";
import { registerHandlers } from "./handlers/index.js";
import { resolvePairing } from "./lib/pairing.js";
import { getProfileIdentity } from "./lib/identity.js";
import { SidePanelHost } from "./sidepanel-host.js";

const dispatcher = new Dispatcher();
registerHandlers(dispatcher);

async function getToken(): Promise<string | null> {
  const { token } = await resolvePairing();
  return token;
}

async function getServerUrl(): Promise<string> {
  const { port } = await resolvePairing();
  return `ws://127.0.0.1:${port}`;
}

async function getIdentity(): Promise<{ profile: string; label: string } | null> {
  try {
    const { profile, label } = await getProfileIdentity();
    return { profile, label };
  } catch {
    return null;
  }
}

// The side panel (chat with connected agents) talks to the MCP server through
// this service worker, which owns the only WebSocket.
const panels = new SidePanelHost({
  call: (method, params) => client.call(method, params),
  extensionId: chrome.runtime.id,
  extensionOrigin: chrome.runtime.getURL("").replace(/\/$/, ""),
});
panels.listen();

const client = new WsClient(
  {
    url: getServerUrl,
    getToken,
    getIdentity,
    onStatus: (status) => chrome.storage.local.set({ status }),
    onEvent: (event) => panels.broadcast(event),
  },
  dispatcher
);
client.start();

// Clicking the toolbar icon opens the side panel.
chrome.sidePanel
  ?.setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error("[chromanche] sidePanel.setPanelBehavior failed:", err));

chrome.runtime.onStartup.addListener(() => client.start());
chrome.runtime.onInstalled.addListener(() => client.start());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.token || changes.port || changes.profileLabel) {
    client.stop();
    client.start();
  }
});

// Keep the MV3 service worker warm: Chrome parks it after ~30s idle.
chrome.alarms.create("chromanche-keepalive", { periodInMinutes: 25 / 60 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "chromanche-keepalive") client.ping();
});
