import { ZodError, type z } from "zod";
import { HUB_FEATURES, HUB_METHODS, type HubMethodName } from "@chromanche/shared";
import type { ChatService } from "./chat.js";
import { SERVER_VERSION } from "./server.js";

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
  ) => Promise<z.input<(typeof HUB_METHODS)[M]["result"]>>;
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
export function createHubRpcHandler(chat: ChatService): HubRpcHandler {
  const handlers: HubHandlers = {
    "chat.hubInfo": async () => ({ version: SERVER_VERSION, features: [...HUB_FEATURES] }),
    "chat.listSessions": () => chat.listSessions(),
    "chat.getMessages": async (p) => ({ messages: await chat.getMessages(p.sessionId, p.limit, p.detail) }),
    "chat.sendMessage": async (p) => ({ messageId: await chat.sendMessage(p.sessionId, p.text) }),
    "chat.createSession": async (p) => ({ session: await chat.createSession(p.directory) }),
    "chat.stop": async (p) => ({ stopped: await chat.stop(p.sessionId) }),
    "chat.getSession": (p) => chat.details(p.sessionId),
    "chat.replyForm": async (p) => {
      await chat.replyForm(p.sessionId, p.formId, p.answer);
      return { ok: true as const };
    },
    "chat.cancelForm": async (p) => {
      await chat.cancelForm(p.sessionId, p.formId);
      return { ok: true as const };
    },
    "chat.replyPermission": async (p) => {
      await chat.replyPermission(p.sessionId, p.requestId, p.decision, p.message);
      return { ok: true as const };
    },
    "chat.listModels": (p) => chat.listModels(p.sessionId),
    "chat.setModel": async (p) => {
      await chat.setModel(p.sessionId, p.model);
      return { ok: true as const };
    },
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
    const result = await (handlers[method] as (p: unknown) => Promise<unknown>)(params);
    return spec.result.parse(result);
  };
}
