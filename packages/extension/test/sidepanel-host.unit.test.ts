import { describe, expect, it, vi } from "vitest";
import { SidePanelHost } from "../src/sidepanel-host.js";
import { HUB_CALL_MESSAGE, PANEL_PORT_NAME } from "../src/sidepanel/messages.js";

const EXT_ID = "abcdefghijklmnop";
const ORIGIN = `chrome-extension://${EXT_ID}`;
const PANEL_SENDER = { id: EXT_ID, origin: ORIGIN, url: `${ORIGIN}/src/sidepanel/index.html` } as chrome.runtime.MessageSender;

function fakePort(name: string, sender: chrome.runtime.MessageSender | undefined) {
  const onDisconnect: Array<() => void> = [];
  return {
    name,
    sender,
    posted: [] as unknown[],
    disconnected: false,
    postMessage(m: unknown) { this.posted.push(m); },
    disconnect() { this.disconnected = true; },
    onDisconnect: { addListener: (cb: () => void) => onDisconnect.push(cb) },
    fireDisconnect() { for (const cb of onDisconnect) cb(); },
  };
}

function host(call = vi.fn(async (_m: string, _p: unknown): Promise<unknown> => ({ sessions: [] }))) {
  return { call, host: new SidePanelHost({ call: call as any, extensionId: EXT_ID, extensionOrigin: ORIGIN }) };
}

function ask(h: SidePanelHost, msg: unknown, sender: chrome.runtime.MessageSender) {
  return new Promise<{ async: boolean; response: any }>((resolve) => {
    let asyncResult = false;
    const responded = new Promise<any>((r) => {
      asyncResult = h.onMessage(msg, sender, r);
    });
    void responded.then((response) => resolve({ async: asyncResult, response }));
  });
}

describe("SidePanelHost (service worker side of the side panel)", () => {
  it("relays a panel's hub call over the WebSocket and answers asynchronously", async () => {
    const { host: h, call } = host();
    const { async, response } = await ask(h, { type: HUB_CALL_MESSAGE, method: "chat.listSessions", params: { includeDisconnected: true } }, PANEL_SENDER);
    expect(async).toBe(true);
    expect(call).toHaveBeenCalledWith("chat.listSessions", { includeDisconnected: true });
    expect(response).toEqual({ ok: true, result: { sessions: [] } });
  });

  it("passes server errors (with codes) back to the panel", async () => {
    const { host: h } = host(vi.fn(async () => {
      throw Object.assign(new Error("invalid params"), { code: -32602 });
    }));
    const { response } = await ask(h, { type: HUB_CALL_MESSAGE, method: "chat.sendMessage", params: {} }, PANEL_SENDER);
    expect(response).toEqual({ ok: false, error: "invalid params", code: -32602 });
  });

  it("refuses senders that aren't Chromanche's own pages (e.g. scripts injected into a web page)", async () => {
    const { host: h, call } = host();
    const injected = { id: EXT_ID, origin: "https://evil.example", url: "https://evil.example/", tab: { id: 3 } } as unknown as chrome.runtime.MessageSender;
    const other = { id: "someotherextension", origin: "chrome-extension://someotherextension" } as chrome.runtime.MessageSender;
    for (const sender of [injected, other]) {
      const { response } = await ask(h, { type: HUB_CALL_MESSAGE, method: "chat.sendMessage", params: { sessionId: "a", text: "x" } }, sender);
      expect(response).toMatchObject({ ok: false, error: expect.stringMatching(/forbidden/) });
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("accepts an extension page without sender.origin by checking its URL", async () => {
    const { host: h, call } = host();
    const legacy = { id: EXT_ID, url: `${ORIGIN}/src/sidepanel/index.html` } as chrome.runtime.MessageSender;
    const sneaky = { id: EXT_ID, url: `${ORIGIN}.evil.example/x` } as chrome.runtime.MessageSender;
    await ask(h, { type: HUB_CALL_MESSAGE, method: "chat.listSessions", params: {} }, legacy);
    expect(call).toHaveBeenCalledTimes(1);
    const { response } = await ask(h, { type: HUB_CALL_MESSAGE, method: "chat.listSessions", params: {} }, sneaky);
    expect(response.ok).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("rejects methods outside HUB_METHODS without touching the socket", async () => {
    const { host: h, call } = host();
    const { response } = await ask(h, { type: HUB_CALL_MESSAGE, method: "tabs.close", params: { tabId: 1 } }, PANEL_SENDER);
    expect(response).toMatchObject({ ok: false, code: -32601 });
    expect(call).not.toHaveBeenCalled();
  });

  it("ignores runtime messages that aren't hub calls", () => {
    const { host: h } = host();
    const sendResponse = vi.fn();
    expect(h.onMessage({ type: "something-else" }, PANEL_SENDER, sendResponse)).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it("broadcasts pushed events to every open panel and forgets closed ones", () => {
    const { host: h } = host();
    const p1 = fakePort(PANEL_PORT_NAME, PANEL_SENDER);
    const p2 = fakePort(PANEL_PORT_NAME, PANEL_SENDER);
    h.onConnect(p1 as unknown as chrome.runtime.Port);
    h.onConnect(p2 as unknown as chrome.runtime.Port);
    expect(h.panelCount).toBe(2);
    const event = { type: "event" as const, event: "chat.sessions" as const, data: { sessions: [] } };
    h.broadcast(event);
    expect(p1.posted).toEqual([{ type: "event", event }]);
    expect(p2.posted).toEqual([{ type: "event", event }]);
    p1.fireDisconnect();
    expect(h.panelCount).toBe(1);
  });

  it("drops ports from untrusted senders or with another name", () => {
    const { host: h } = host();
    const untrusted = fakePort(PANEL_PORT_NAME, { id: EXT_ID, origin: "https://evil.example" } as chrome.runtime.MessageSender);
    h.onConnect(untrusted as unknown as chrome.runtime.Port);
    expect(untrusted.disconnected).toBe(true);
    h.onConnect(fakePort("other-port", PANEL_SENDER) as unknown as chrome.runtime.Port);
    expect(h.panelCount).toBe(0);
  });
});
