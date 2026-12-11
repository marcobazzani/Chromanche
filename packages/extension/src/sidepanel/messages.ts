import type { HubMethodName, ServerEvent } from "@chromanche/shared";

/**
 * Messages between the side panel page and the service worker. Only the
 * service worker holds the WebSocket to the MCP server, so the panel asks it
 * to make hub calls and listens on a port for the events the hub pushes.
 */

/** Port the side panel opens to receive pushed events. */
export const PANEL_PORT_NAME = "chromanche-sidepanel";

export const HUB_CALL_MESSAGE = "chromanche/hub-call";

export interface HubCallMessage {
  type: typeof HUB_CALL_MESSAGE;
  method: HubMethodName;
  params: unknown;
}

export type HubCallResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: string; code?: number };

/** Service worker → panel, over the port. */
export type PanelPush = { type: "event"; event: ServerEvent };
