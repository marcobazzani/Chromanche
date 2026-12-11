import { ZodError, type z } from "zod";
import { HUB_METHODS, type HubMethodName } from "@chromanche/shared";
import type { ChatHub } from "./chat-hub.js";

/** JSON-RPC error with a code, surfaced as-is in the response to the extension. */
export class HubRpcError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
  }
}

export type HubRpcHandler = (method: string, params: unknown) => Promise<unknown>;

type HubHandlers = {
  [M in HubMethodName]: (
    params: z.output<(typeof HUB_METHODS)[M]["params"]>,
  ) => z.input<(typeof HUB_METHODS)[M]["result"]>;
};

function isHubMethod(method: string): method is HubMethodName {
  return Object.prototype.hasOwnProperty.call(HUB_METHODS, method);
}

function describeZodError(err: ZodError): string {
  return err.issues.map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`).join("; ");
}

/**
 * Answers the requests the extension sends on behalf of the side panel
 * (HUB_METHODS). Params and results are validated against the shared schemas
 * in both directions.
 */
export function createHubRpcHandler(hub: ChatHub): HubRpcHandler {
  const handlers: HubHandlers = {
    "chat.listSessions": (p) => ({ sessions: hub.listSessions(p) }),
    "chat.createSession": (p) => ({ session: hub.createSession(p) }),
    "chat.deleteSession": (p) => {
      hub.deleteSession(p.sessionId);
      return { ok: true };
    },
    "chat.getMessages": (p) => hub.getMessages(p.sessionId, { afterSeq: p.afterSeq, limit: p.limit }),
    "chat.sendMessage": (p) => hub.sendUserMessage(p.sessionId, p.text),
  };

  return async (method, rawParams) => {
    if (!isHubMethod(method)) throw new HubRpcError(-32601, `method not found: ${method}`);
    const spec = HUB_METHODS[method];
    let params: unknown;
    try {
      params = spec.params.parse(rawParams ?? {});
    } catch (err) {
      if (err instanceof ZodError) throw new HubRpcError(-32602, `invalid params for ${method}: ${describeZodError(err)}`);
      throw err;
    }
    const result = (handlers[method] as (p: unknown) => unknown)(params);
    return spec.result.parse(result);
  };
}
