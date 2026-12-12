import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatFormSchema, ChatMessageSchema } from "@chromanche/shared";
import {
  isLoopbackHttpUrl,
  OpenCodeError,
  openCodeServiceFile,
  PART_LIMITS,
  parseSseFrames,
  readOpenCodeService,
  toChatForm,
  toChatMessages,
  toChatModels,
  toChatParts,
  toChatPermission,
  toolTitle,
  type OcMessage,
} from "../src/opencode.js";

describe("OpenCode service discovery", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "chromanche-oc-unit-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("follows XDG_STATE_HOME, defaulting to ~/.local/state", () => {
    expect(openCodeServiceFile({}, "/home/me")).toBe("/home/me/.local/state/opencode/service.json");
    expect(openCodeServiceFile({ XDG_STATE_HOME: "/x/state" }, "/home/me")).toBe("/x/state/opencode/service.json");
    expect(openCodeServiceFile({ XDG_STATE_HOME: "  " }, "/home/me")).toBe("/home/me/.local/state/opencode/service.json");
  });

  it("only accepts plain-http loopback URLs", () => {
    expect(isLoopbackHttpUrl("http://127.0.0.1:49374")).toBe(true);
    expect(isLoopbackHttpUrl("http://localhost:4096/")).toBe(true);
    expect(isLoopbackHttpUrl("http://[::1]:4096")).toBe(true);
    expect(isLoopbackHttpUrl("https://127.0.0.1:4096")).toBe(false);
    expect(isLoopbackHttpUrl("http://192.168.1.5:4096")).toBe(false);
    expect(isLoopbackHttpUrl("http://127.0.0.1.evil.example:4096")).toBe(false);
    expect(isLoopbackHttpUrl("not a url")).toBe(false);
  });

  it("reads the URL and turns the password into basic auth", () => {
    const file = join(dir, "service.json");
    writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:49374/", password: "s3cret", pid: 1 }));
    expect(readOpenCodeService(file)).toEqual({
      url: "http://127.0.0.1:49374",
      authorization: `Basic ${Buffer.from("opencode:s3cret").toString("base64")}`,
    });
    writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:1" }));
    expect(readOpenCodeService(file)).toEqual({ url: "http://127.0.0.1:1" });
  });

  it("reports a missing service as unavailable and refuses non-local services", () => {
    expect(() => readOpenCodeService(join(dir, "nope.json"))).toThrow(OpenCodeError);
    try {
      readOpenCodeService(join(dir, "nope.json"));
    } catch (e) {
      expect((e as OpenCodeError).kind).toBe("unavailable");
    }
    const file = join(dir, "service.json");
    writeFileSync(file, JSON.stringify({ url: "http://attacker.example:80", password: "x" }));
    expect(() => readOpenCodeService(file)).toThrow(/only talks to local services/);
    writeFileSync(file, "{not json");
    expect(() => readOpenCodeService(file)).toThrow(/couldn't read/);
  });
});

describe("OpenCode → side-panel messages", () => {
  const msgs: OcMessage[] = [
    { type: "user", id: "msg_1", time: { created: 1 }, text: "What's on this page?" },
    { type: "assistant", id: "msg_2", time: { created: 2, completed: 3 }, content: [{ type: "reasoning", text: "hmm" }, { type: "tool", id: "t1", name: "chromanche_page_snapshot" }, { type: "tool", id: "t2", name: "chromanche_page_snapshot" }, { type: "tool", id: "t3", name: "read" }] },
    { type: "assistant", id: "msg_3", time: { created: 4, completed: 5 }, content: [{ type: "text", text: "A pricing page." }, { type: "text", text: "Three plans." }] },
    { type: "assistant", id: "msg_4", time: { created: 6, completed: 7 }, content: [{ type: "reasoning", text: "only thinking" }] },
    { type: "shell", id: "msg_5", time: { created: 8 } },
    { type: "user", id: "msg_6", time: { created: 9 }, text: "   " },
    { type: "assistant", id: "msg_7", time: { created: 10 }, content: [{ type: "text", text: "Writing" }] },
    { type: "assistant", id: "msg_8", time: { created: 11 }, content: [] },
  ];

  it("keeps user text, assistant replies, tool-only steps as activity, and marks unfinished replies", () => {
    const out = toChatMessages("ses_1", msgs);
    expect(out).toEqual([
      { messageId: "msg_1", sessionId: "ses_1", role: "user", text: "What's on this page?", createdAt: 1 },
      { messageId: "msg_2", sessionId: "ses_1", role: "assistant", text: "chromanche_page_snapshot · read", createdAt: 2, activity: true },
      { messageId: "msg_3", sessionId: "ses_1", role: "assistant", text: "A pricing page.\n\nThree plans.", createdAt: 4 },
      { messageId: "msg_7", sessionId: "ses_1", role: "assistant", text: "Writing", createdAt: 10, streaming: true },
      { messageId: "msg_8", sessionId: "ses_1", role: "assistant", text: "", createdAt: 11, streaming: true },
    ]);
    for (const m of out) expect(ChatMessageSchema.parse(m)).toEqual(m);
  });

  it("with detail: each step's reasoning, tool calls (input, output, status) and errors in order, plus notices", () => {
    const longOutput = "x".repeat(PART_LIMITS.output + 50);
    const detailed: OcMessage[] = [
      { type: "user", id: "u1", time: { created: 1 }, text: "Check the cart" },
      {
        type: "assistant",
        id: "a1",
        time: { created: 2, completed: 3 },
        content: [
          { type: "reasoning", text: "The total is off by a cent.", time: { created: 2, completed: 2 } },
          { type: "tool", id: "call_1", name: "shell", state: { status: "completed", input: { command: "pnpm test", timeout: 600 }, content: [{ type: "text", text: longOutput }] } },
          { type: "tool", id: "call_2", name: "edit", state: { status: "error", input: { path: "cart.ts", oldString: "a", newString: "b" }, error: { type: "x", message: "oldString not found" } } },
          { type: "tool", id: "call_3", name: "read", state: { status: "running", input: { path: "cart.ts" } } },
          { type: "tool", id: "call_4", name: "question", state: { status: "streaming", input: '{"questions":[{"quest' } },
        ],
      },
      { type: "assistant", id: "a2", time: { created: 4, completed: 5 }, content: [{ type: "reasoning", text: "Only thinking here." }] },
      { type: "assistant", id: "a3", time: { created: 6, completed: 7 }, content: [{ type: "text", text: "" }], error: { type: "provider.content-filter", message: "Provider blocked the response" } },
      { type: "model-switched", id: "n1", time: { created: 8 }, model: { id: "claude-opus", providerID: "amazon-bedrock", variant: "max" } },
      { type: "agent-switched", id: "n2", time: { created: 9 }, agent: "plan" },
      { type: "idle", id: "n3", time: { created: 10 }, outcome: "failed", error: { message: "Provider blocked the response" } },
      { type: "idle", id: "n4", time: { created: 11 }, outcome: "interrupted" },
      { type: "idle", id: "n5", time: { created: 12 }, outcome: "succeeded" },
      { type: "assistant", id: "a4", time: { created: 13 }, content: [{ type: "reasoning", text: "Thinking still", time: { created: 13 } }] },
    ];
    const out = toChatMessages("ses_1", detailed, { detail: true });
    expect(out.map((m) => [m.messageId, m.role])).toEqual([
      ["u1", "user"],
      ["a1", "assistant"],
      ["a2", "assistant"],
      ["a3", "assistant"],
      ["n1", "notice"],
      ["n2", "notice"],
      ["n3", "notice"],
      ["n4", "notice"],
      ["a4", "assistant"],
    ]);
    const a1 = out[1]!;
    expect(a1).toMatchObject({ text: "shell · edit · read · question", activity: true });
    expect(a1.parts).toEqual([
      { type: "reasoning", text: "The total is off by a cent." },
      {
        type: "tool",
        callId: "call_1",
        name: "shell",
        status: "completed",
        title: "pnpm test",
        input: JSON.stringify({ command: "pnpm test", timeout: 600 }, null, 2),
        output: `${"x".repeat(PART_LIMITS.output)}…`,
        truncated: true,
      },
      { type: "tool", callId: "call_2", name: "edit", status: "error", title: "cart.ts", input: JSON.stringify({ path: "cart.ts", oldString: "a", newString: "b" }, null, 2), error: "oldString not found" },
      { type: "tool", callId: "call_3", name: "read", status: "running", title: "cart.ts", input: JSON.stringify({ path: "cart.ts" }, null, 2) },
      { type: "tool", callId: "call_4", name: "question", status: "pending", input: '{"questions":[{"quest' },
    ]);
    expect(out[2]!.parts).toEqual([{ type: "reasoning", text: "Only thinking here." }]);
    expect(out[3]!.parts).toEqual([{ type: "text", text: "" }, { type: "error", message: "Provider blocked the response" }]);
    expect(out.slice(4, 8).map((m) => [m.text, m.tone])).toEqual([
      ["Model: claude-opus · max", "info"],
      ["Agent: plan", "info"],
      ["The run failed: Provider blocked the response", "error"],
      ["Stopped.", "info"],
    ]);
    expect(out[8]).toMatchObject({ streaming: true, parts: [{ type: "reasoning", text: "Thinking still", streaming: true }] });
    for (const m of out) expect(ChatMessageSchema.parse(m)).toEqual(m);
    // Without detail, old panels get exactly what they always did.
    expect(toChatMessages("ses_1", detailed).every((m) => m.role !== "notice" && m.parts === undefined)).toBe(true);
  });

  it("caps long reasoning and tool input, keeping the part order OpenCode's ordinals point at", () => {
    const parts = toChatParts({
      type: "assistant",
      id: "a",
      time: { created: 1, completed: 2 },
      content: [
        { type: "reasoning", text: "r".repeat(PART_LIMITS.reasoning + 1) },
        { type: "text", text: "Answer" },
        { type: "tool", id: "t", name: "write", state: { status: "completed", input: { path: "big.txt", content: "y".repeat(PART_LIMITS.input) }, content: [{ type: "file", uri: "file:///big.txt", name: "big.txt" }] } },
      ],
    });
    expect(parts.map((p) => p.type)).toEqual(["reasoning", "text", "tool"]);
    expect(parts[0]).toEqual({ type: "reasoning", text: `${"r".repeat(PART_LIMITS.reasoning)}…`, truncated: true });
    expect(parts[2]).toMatchObject({ title: "big.txt", output: "[file: big.txt]", truncated: true });
    expect((parts[2] as { input: string }).input).toHaveLength(PART_LIMITS.input + 1);
  });

  it("titles tool calls by what they act on", () => {
    expect(toolTitle("shell", { command: "pnpm -r build", description: "Build everything" })).toBe("Build everything");
    expect(toolTitle("read", { filePath: "/w/a.ts" })).toBe("/w/a.ts");
    expect(toolTitle("webfetch", { url: "https://example.com", format: "markdown" })).toBe("https://example.com");
    expect(toolTitle("question", { questions: [{ header: "H", question: "Which  branch\n now?" }] })).toBe("Which branch now?");
    expect(toolTitle("execute", { code: "const r = await search({});\nreturn r;" })).toBe("const r = await search({});");
    expect(toolTitle("chromanche_page_click", { tabId: 3, uid: "e12" })).toBe("e12");
    expect(toolTitle("x", { n: 1 })).toBeUndefined();
    expect(toolTitle("x", "partial json")).toBeUndefined();
    expect(toolTitle("shell", { command: "a ".repeat(200) })!.length).toBeLessThanOrEqual(PART_LIMITS.title + 1);
  });
});

describe("OpenCode questions, permission requests and models → panel shapes", () => {
  it("maps forms, keeping the field kinds the panel can show and dropping non-finite numbers", () => {
    const form = toChatForm({
      id: "frm_1",
      sessionID: "ses_1",
      title: "Where to push",
      fields: [
        { key: "target", type: "string", title: "Which branch?", required: true, custom: true, options: [{ value: "main", label: "main", description: "publishes dev-latest" }, { value: "develop", label: "develop" }] },
        { key: "extras", type: "multiselect", options: [{ value: "tag", label: "Tag" }], default: ["tag"], minItems: 0, maxItems: 2 },
        { key: "count", type: "integer", minimum: 1, maximum: "Infinity", default: "NaN" },
        { key: "go", type: "boolean", default: true, when: [{ key: "target", op: "eq", value: "main" }, { key: "x", op: "gt", value: 1 }] },
        { key: "login", type: "external", url: "https://example.com/oauth", title: "Sign in" },
        { key: "weird", type: "date" },
      ],
    });
    expect(form).toEqual({
      formId: "frm_1",
      title: "Where to push",
      fields: [
        { key: "target", type: "string", title: "Which branch?", required: true, custom: true, options: [{ value: "main", label: "main", description: "publishes dev-latest" }, { value: "develop", label: "develop" }] },
        { key: "extras", type: "multiselect", options: [{ value: "tag", label: "Tag" }], default: ["tag"], minItems: 0, maxItems: 2 },
        { key: "count", type: "integer", minimum: 1 },
        { key: "go", type: "boolean", default: true, when: [{ key: "target", op: "eq", value: "main" }] },
        { key: "login", type: "external", title: "Sign in", url: "https://example.com/oauth" },
      ],
    });
    expect(ChatFormSchema.parse(form)).toEqual(form);
  });

  it("maps permission requests", () => {
    expect(toChatPermission({ id: "per_1", sessionID: "ses_1", action: "bash", resources: ["rm -rf build"], message: "Clean up" })).toEqual({
      requestId: "per_1",
      action: "bash",
      resources: ["rm -rf build"],
      message: "Clean up",
    });
    expect(toChatPermission({ id: "per_2", sessionID: "ses_1", action: "webfetch" })).toEqual({ requestId: "per_2", action: "webfetch", resources: [] });
  });

  it("lists usable chat models by provider, with provider names", () => {
    const { models, providers } = toChatModels(
      [
        { id: "gpt-b", providerID: "openai", name: "B model", type: "chat", status: "active", enabled: true, variants: [{ id: "low" }, { id: "high" }] },
        { id: "gpt-a", providerID: "openai", name: "A model", status: "beta", enabled: true },
        { id: "old", providerID: "openai", name: "Old", status: "deprecated", enabled: true },
        { id: "off", providerID: "openai", name: "Off", enabled: false },
        { id: "tts", providerID: "openai", name: "Voice", type: "voice" },
        { id: "claude", providerID: "amazon-bedrock", name: "Claude", variants: [] },
      ],
      [{ id: "openai", name: "OpenAI" }, { id: "amazon-bedrock", name: "Generali LLM Gateway (Bedrock)" }, { id: "unused", name: "Unused" }],
    );
    expect(models).toEqual([
      { providerId: "amazon-bedrock", modelId: "claude", name: "Claude", variants: [] },
      { providerId: "openai", modelId: "gpt-a", name: "A model", variants: [] },
      { providerId: "openai", modelId: "gpt-b", name: "B model", variants: ["low", "high"] },
    ]);
    expect(providers).toEqual([
      { providerId: "amazon-bedrock", name: "Generali LLM Gateway (Bedrock)" },
      { providerId: "openai", name: "OpenAI" },
    ]);
  });
});

describe("server-sent events parsing", () => {
  it("extracts data payloads, skips comments, and keeps a partial frame for later", () => {
    const { frames, rest } = parseSseFrames('data: {"a":1}\n\n: heartbeat\n\ndata: {"b":\ndata: 2}\n\nid: 7\ndata: {"c"');
    expect(frames).toEqual(['{"a":1}', '{"b":\n2}']);
    expect(rest).toBe('id: 7\ndata: {"c"');
    expect(parseSseFrames('data: {"x":1}\r\n\r\n').frames).toEqual(['{"x":1}']);
  });
});
