import { HUB_METHODS, type HubMethodName, type ServerEvent } from "@chromanche/shared";
import {
  HUB_CALL_MESSAGE,
  PANEL_PORT_NAME,
  type HubCallMessage,
  type HubCallResponse,
  type PanelPush,
} from "./sidepanel/messages.js";

export interface SidePanelHostOptions {
  /** Forward a hub call over the extension's WebSocket (WsClient.call). */
  call: (method: HubMethodName, params: unknown) => Promise<unknown>;
  /** This extension's id (chrome.runtime.id). */
  extensionId: string;
  /** "chrome-extension://<id>" — only our own pages may talk to the host. */
  extensionOrigin: string;
}

function isHubCall(msg: unknown): msg is HubCallMessage {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { type?: unknown }).type === HUB_CALL_MESSAGE &&
    typeof (msg as { method?: unknown }).method === "string"
  );
}

/**
 * Service-worker side of the side panel: relays the panel's hub calls to the
 * MCP server and fans the server's pushed events out to every open panel.
 *
 * Only extension pages are trusted. Scripts we inject into web pages run in
 * an isolated world that can also reach chrome.runtime, so a sender whose
 * origin isn't the extension's (e.g. a page we are driving) is refused —
 * page content must never be able to post chat messages to the agent.
 */
export class SidePanelHost {
  private ports = new Set<chrome.runtime.Port>();

  constructor(private opts: SidePanelHostOptions) {}

  /** Register with chrome.runtime.onConnect / onMessage. */
  listen(): void {
    chrome.runtime.onConnect.addListener(this.onConnect);
    chrome.runtime.onMessage.addListener(this.onMessage);
  }

  /** Number of panels currently listening for events. */
  get panelCount(): number {
    return this.ports.size;
  }

  broadcast(event: ServerEvent): void {
    const push: PanelPush = { type: "event", event };
    for (const port of [...this.ports]) {
      try {
        port.postMessage(push);
      } catch {
        this.ports.delete(port);
      }
    }
  }

  readonly onConnect = (port: chrome.runtime.Port): void => {
    if (port.name !== PANEL_PORT_NAME) return;
    if (!this.trusted(port.sender)) {
      port.disconnect();
      return;
    }
    this.ports.add(port);
    port.onDisconnect.addListener(() => this.ports.delete(port));
  };

  readonly onMessage = (
    msg: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (r: HubCallResponse) => void,
  ): boolean => {
    if (!isHubCall(msg)) return false; // not ours
    if (!this.trusted(sender)) {
      sendResponse({ ok: false, error: "forbidden: only Chromanche's own pages can use the side-panel chat" });
      return false;
    }
    if (!Object.prototype.hasOwnProperty.call(HUB_METHODS, msg.method)) {
      sendResponse({ ok: false, error: `unknown hub method ${msg.method}`, code: -32601 });
      return false;
    }
    this.opts.call(msg.method, msg.params).then(
      (result) => sendResponse({ ok: true, result }),
      (err: unknown) => {
        const code = (err as { code?: unknown } | undefined)?.code;
        const resp: HubCallResponse = { ok: false, error: err instanceof Error ? err.message : String(err) };
        if (typeof code === "number") resp.code = code;
        sendResponse(resp);
      },
    );
    return true; // answer asynchronously
  };

  private trusted(sender: chrome.runtime.MessageSender | undefined): boolean {
    if (!sender || sender.id !== this.opts.extensionId) return false;
    if (sender.origin !== undefined) return sender.origin === this.opts.extensionOrigin;
    return typeof sender.url === "string" && sender.url.startsWith(`${this.opts.extensionOrigin}/`);
  }
}
