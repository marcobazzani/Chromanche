import { describe, expect, it, vi } from "vitest";
import { HUB_FEATURES, HUB_METHODS } from "@chromanche/shared";
import type { ChatService } from "../src/chat.js";
import { createHubRpcHandler, HubRpcError } from "../src/chat-rpc.js";
import { SERVER_VERSION } from "../src/server.js";

const session = {
  sessionId: "ses_1",
  kind: "opencode" as const,
  title: "Fix login",
  state: "idle" as const,
  clientName: "opencode",
  directory: "/w/shop",
  updatedAt: 1,
};

const details = {
  model: { providerId: "amazon-bedrock", modelId: "claude-opus", variant: "max" },
  modelName: "Claude Opus",
  forms: [{ formId: "frm_1", title: "Pick one", fields: [{ key: "q", type: "string" as const, options: [{ value: "a", label: "A" }] }] }],
  permissions: [{ requestId: "per_1", action: "bash", resources: ["npm test"] }],
};

function stubChat() {
  return {
    listSessions: vi.fn(async () => ({ sessions: [session], opencode: { state: "ok" as const, directories: ["/w/shop"] } })),
    getMessages: vi.fn(async () => [{ messageId: "m1", sessionId: "ses_1", role: "user" as const, text: "hi", createdAt: 1 }]),
    sendMessage: vi.fn(async () => "msg_9"),
    createSession: vi.fn(async () => session),
    stop: vi.fn(async () => true),
    details: vi.fn(async () => details),
    replyForm: vi.fn(async () => {}),
    cancelForm: vi.fn(async () => {}),
    replyPermission: vi.fn(async () => {}),
    listModels: vi.fn(async () => ({ models: [{ providerId: "openai", modelId: "gpt", name: "GPT", variants: ["high"] }], providers: [{ providerId: "openai", name: "OpenAI" }] })),
    setModel: vi.fn(async () => {}),
  };
}

describe("hub RPC handler (side panel → hub)", () => {
  it("routes each HUB_METHOD to the chat service and returns schema-valid results", async () => {
    const chat = stubChat();
    const call = createHubRpcHandler(chat as unknown as ChatService);

    await expect(call("chat.hubInfo", {})).resolves.toEqual({ version: SERVER_VERSION, features: [...HUB_FEATURES] });

    const list = await call("chat.listSessions", {});
    expect(HUB_METHODS["chat.listSessions"].result.parse(list)).toEqual(list);

    await expect(call("chat.getMessages", { sessionId: "ses_1" })).resolves.toEqual({ messages: [expect.objectContaining({ text: "hi" })] });
    expect(chat.getMessages).toHaveBeenCalledWith("ses_1", 80, false);
    await call("chat.getMessages", { sessionId: "ses_1", limit: 12, detail: true });
    expect(chat.getMessages).toHaveBeenLastCalledWith("ses_1", 12, true);

    await expect(call("chat.sendMessage", { sessionId: "ses_1", text: "go" })).resolves.toEqual({ messageId: "msg_9" });
    expect(chat.sendMessage).toHaveBeenCalledWith("ses_1", "go");

    await expect(call("chat.createSession", { directory: "/w/shop" })).resolves.toEqual({ session });
    expect(chat.createSession).toHaveBeenCalledWith("/w/shop");

    await expect(call("chat.stop", { sessionId: "ses_1" })).resolves.toEqual({ stopped: true });

    await expect(call("chat.getSession", { sessionId: "ses_1" })).resolves.toEqual(details);
    expect(chat.details).toHaveBeenCalledWith("ses_1");

    await expect(call("chat.replyForm", { sessionId: "ses_1", formId: "frm_1", answer: { q: "a" } })).resolves.toEqual({ ok: true });
    expect(chat.replyForm).toHaveBeenCalledWith("ses_1", "frm_1", { q: "a" });
    await expect(call("chat.cancelForm", { sessionId: "ses_1", formId: "frm_1" })).resolves.toEqual({ ok: true });
    expect(chat.cancelForm).toHaveBeenCalledWith("ses_1", "frm_1");

    await expect(call("chat.replyPermission", { sessionId: "ses_1", requestId: "per_1", decision: "once" })).resolves.toEqual({ ok: true });
    expect(chat.replyPermission).toHaveBeenCalledWith("ses_1", "per_1", "once", undefined);
    await call("chat.replyPermission", { sessionId: "ses_1", requestId: "per_1", decision: "reject", message: "not now" });
    expect(chat.replyPermission).toHaveBeenLastCalledWith("ses_1", "per_1", "reject", "not now");

    await expect(call("chat.listModels", { sessionId: "ses_1" })).resolves.toMatchObject({ models: [{ modelId: "gpt" }] });
    await expect(call("chat.setModel", { sessionId: "ses_1", model: { providerId: "openai", modelId: "gpt", variant: "high" } })).resolves.toEqual({ ok: true });
    expect(chat.setModel).toHaveBeenCalledWith("ses_1", { providerId: "openai", modelId: "gpt", variant: "high" });
  });

  it("rejects unknown methods with -32601 and bad params with -32602, before touching the service", async () => {
    const chat = stubChat();
    const call = createHubRpcHandler(chat as unknown as ChatService);
    await expect(call("chat.nope", {})).rejects.toMatchObject({ code: -32601 });
    await expect(call("tabs.list", {})).rejects.toBeInstanceOf(HubRpcError);
    await expect(call("chat.sendMessage", { sessionId: "ses_1" })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringMatching(/invalid params for chat.sendMessage: text/),
    });
    await expect(call("chat.getMessages", { sessionId: "ses_1", limit: 9999 })).rejects.toMatchObject({ code: -32602 });
    await expect(call("chat.listSessions", { includeDisconnected: true })).rejects.toMatchObject({ code: -32602 });
    await expect(call("chat.replyPermission", { sessionId: "ses_1", requestId: "per_1", decision: "yes" })).rejects.toMatchObject({ code: -32602 });
    await expect(call("chat.replyForm", { sessionId: "ses_1", formId: "frm_1", answer: { q: { deep: 1 } } })).rejects.toMatchObject({ code: -32602 });
    await expect(call("chat.setModel", { sessionId: "ses_1", model: { providerId: "openai" } })).rejects.toMatchObject({ code: -32602 });
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(chat.replyPermission).not.toHaveBeenCalled();
    expect(chat.replyForm).not.toHaveBeenCalled();
    expect(chat.setModel).not.toHaveBeenCalled();
  });

  it("passes service errors through and refuses malformed results", async () => {
    const chat = stubChat();
    chat.sendMessage.mockRejectedValueOnce(new Error("Chat works with OpenCode sessions only"));
    const call = createHubRpcHandler(chat as unknown as ChatService);
    await expect(call("chat.sendMessage", { sessionId: "mcp-1", text: "hi" })).rejects.toThrow(/OpenCode sessions only/);
    chat.stop.mockResolvedValueOnce("yes" as unknown as boolean);
    await expect(call("chat.stop", { sessionId: "ses_1" })).rejects.toThrow();
  });
});
