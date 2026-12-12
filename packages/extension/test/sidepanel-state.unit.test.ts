import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatSessionInfo, OpenCodeStatus } from "@chromanche/shared";
import {
  bannerFor,
  canSend,
  connectionLabel,
  filterModels,
  groupSessions,
  hasFeature,
  initialPanelState,
  mergeTranscript,
  modelLabel,
  pickDefaultSession,
  reduce,
  sessionOptionLabel,
  toConnStatus,
  visibleMessages,
  type PanelState,
} from "../src/sidepanel/state.js";

const OK: OpenCodeStatus = { state: "ok", directories: ["/w/shop"] };

function oc(over: Partial<ChatSessionInfo> & { sessionId: string }): ChatSessionInfo {
  return { kind: "opencode", title: "Fix the cart", state: "idle", clientName: "opencode", directory: "/w/shop", updatedAt: 1, ...over };
}
function agent(over: Partial<ChatSessionInfo> & { sessionId: string }): ChatSessionInfo {
  return { kind: "agent", title: "Claude Code · api", state: "unsupported", clientName: "claude-code", directory: "/w/api", updatedAt: 1, ...over };
}
function msg(over: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return { sessionId: "ses_a", role: "user", text: "hi", createdAt: 1, ...over };
}

const authed = (sessions: ChatSessionInfo[] = [], opencode: OpenCodeStatus = OK, preferredId?: string): PanelState =>
  reduce({ ...initialPanelState, connection: "authed" }, { type: "sessions", sessions, opencode, preferredId: preferredId ?? null });

describe("side panel reducer", () => {
  it("defaults to a busy OpenCode session, else the most recently active one — never an agent first", () => {
    const a = oc({ sessionId: "a", updatedAt: 10 });
    const b = oc({ sessionId: "b", updatedAt: 20 });
    const busy = oc({ sessionId: "c", state: "busy", updatedAt: 5 });
    const other = agent({ sessionId: "mcp-1", updatedAt: 99 });
    expect(pickDefaultSession([other, a, b])).toBe("b");
    expect(pickDefaultSession([a, b, busy])).toBe("c");
    expect(pickDefaultSession([a, b], "a")).toBe("a");
    expect(pickDefaultSession([a, b], "gone")).toBe("b");
    expect(pickDefaultSession([other])).toBe("mcp-1");
    expect(pickDefaultSession([])).toBeNull();
  });

  it("keeps the selection across list updates and forgets data of sessions that left", () => {
    const a = oc({ sessionId: "a" });
    const b = oc({ sessionId: "b", updatedAt: 50 });
    let s = authed([a, b], OK, "a");
    expect(s.selectedId).toBe("a");
    s = reduce(s, { type: "messages", sessionId: "a", messages: [msg({ messageId: "m1", sessionId: "a" })] });
    s = reduce(s, { type: "sessions", sessions: [a, { ...b, state: "busy" }], opencode: OK });
    expect(s.selectedId).toBe("a");
    s = reduce(s, { type: "sessions", sessions: [b], opencode: OK });
    expect(s.selectedId).toBe("b");
    expect(s.messages.a).toBeUndefined();
  });

  it("streams deltas into a reply the transcript doesn't have yet, then lets the transcript take over", () => {
    let s = authed([oc({ sessionId: "ses_a" })], OK, "ses_a");
    s = reduce(s, { type: "messages", sessionId: "ses_a", messages: [msg({ messageId: "u1", text: "why?" })] });
    s = reduce(s, { type: "delta", sessionId: "ses_a", messageId: "r1", ordinal: 0, delta: "Because ", at: 5 });
    s = reduce(s, { type: "delta", sessionId: "ses_a", messageId: "r1", ordinal: 0, delta: "rounding.", at: 6 });
    expect(visibleMessages(s, "ses_a").map((m) => [m.messageId, m.text, m.streaming ?? false])).toEqual([
      ["u1", "why?", false],
      ["r1", "Because rounding.", true],
    ]);
    // A refresh mid-stream shows less text than we've streamed: keep the streamed text.
    s = reduce(s, { type: "messages", sessionId: "ses_a", messages: [msg({ messageId: "u1", text: "why?" }), msg({ messageId: "r1", role: "assistant", text: "Because", streaming: true, createdAt: 5 })] });
    expect(visibleMessages(s, "ses_a")[1]!.text).toBe("Because rounding.");
    // The finished transcript wins and the live buffer is dropped.
    s = reduce(s, { type: "messages", sessionId: "ses_a", messages: [msg({ messageId: "u1", text: "why?" }), msg({ messageId: "r1", role: "assistant", text: "Because of rounding.", createdAt: 5 })] });
    expect(s.live.r1).toBeUndefined();
    expect(visibleMessages(s, "ses_a")[1]).toMatchObject({ text: "Because of rounding." });
  });

  it("joins multi-part streamed text in part order", () => {
    let s = authed([oc({ sessionId: "ses_a" })], OK, "ses_a");
    s = reduce(s, { type: "delta", sessionId: "ses_a", messageId: "r1", ordinal: 1, delta: "Second.", at: 1 });
    s = reduce(s, { type: "delta", sessionId: "ses_a", messageId: "r1", ordinal: 0, delta: "First.", at: 1 });
    expect(visibleMessages(s, "ses_a")[0]!.text).toBe("First.\n\nSecond.");
  });

  it("shows a sent message right away until the transcript confirms it", () => {
    let s = authed([oc({ sessionId: "ses_a" })], OK, "ses_a");
    s = reduce(s, { type: "sent", message: msg({ messageId: "u9", text: "go", createdAt: 9 }) });
    expect(visibleMessages(s, "ses_a").map((m) => m.messageId)).toEqual(["u9"]);
    s = reduce(s, { type: "messages", sessionId: "ses_a", messages: [msg({ messageId: "u9", text: "go", createdAt: 9 })] });
    expect(s.pending.ses_a).toEqual([]);
    expect(visibleMessages(s, "ses_a").map((m) => m.messageId)).toEqual(["u9"]);
  });

  it("counts new replies in sessions you aren't looking at", () => {
    let s = authed([oc({ sessionId: "a" }), oc({ sessionId: "b" })], OK, "a");
    s = reduce(s, { type: "delta", sessionId: "b", messageId: "r1", ordinal: 0, delta: "x", at: 1 });
    s = reduce(s, { type: "delta", sessionId: "b", messageId: "r1", ordinal: 0, delta: "y", at: 1 });
    s = reduce(s, { type: "delta", sessionId: "a", messageId: "r2", ordinal: 0, delta: "z", at: 1 });
    expect(s.unseen).toEqual({ b: 1 });
    s = reduce(s, { type: "select", sessionId: "b" });
    expect(s.unseen).toEqual({});
  });

  it("can send only to OpenCode sessions, while connected and while OpenCode is reachable", () => {
    expect(canSend(authed([oc({ sessionId: "a" })]))).toBe(true);
    expect(canSend(authed([oc({ sessionId: "a", state: "busy" })]))).toBe(true);
    expect(canSend(authed([agent({ sessionId: "mcp-1" })]))).toBe(false);
    expect(canSend(authed([oc({ sessionId: "a" })], { state: "unavailable", directories: [] }))).toBe(false);
    expect(canSend({ ...authed([oc({ sessionId: "a" })]), connection: "closed" })).toBe(false);
  });
});

describe("live transcript updates (newest messages merged into what's shown)", () => {
  const ids = (list: ChatMessage[] | null) => list?.map((m) => m.messageId) ?? null;
  const shown = [
    msg({ messageId: "u1", text: "why?" }),
    msg({ messageId: "a1", role: "assistant", text: "Let me look." }),
    msg({ messageId: "u2", text: "and the tax?" }),
    msg({ messageId: "a2", role: "assistant", text: "Check", streaming: true }),
  ];

  it("newer copies replace shown ones, new messages are appended, older ones are kept", () => {
    const merged = mergeTranscript(shown, [
      msg({ messageId: "u2", text: "and the tax?" }),
      msg({ messageId: "a2", role: "assistant", text: "Checking the tax rules." }),
      msg({ messageId: "a3", role: "assistant", text: "chromanche_page_snapshot", activity: true }),
    ]);
    expect(ids(merged)).toEqual(["u1", "a1", "u2", "a2", "a3"]);
    expect(merged![3]).toEqual(msg({ messageId: "a2", role: "assistant", text: "Checking the tax rules." }));
  });

  it("drops shown messages OpenCode no longer reports after the overlap (a revert)", () => {
    expect(ids(mergeTranscript(shown, [shown[0]!, shown[1]!]))).toEqual(["u1", "a1"]);
  });

  it("asks for the whole window when the newest messages don't line up with what's shown", () => {
    expect(mergeTranscript(shown, [msg({ messageId: "u7" }), msg({ messageId: "a7", role: "assistant" })])).toBeNull();
    expect(mergeTranscript(shown, [])).toBeNull();
    expect(mergeTranscript([], [msg({ messageId: "u1" })])).toBeNull();
  });

  it("a merged update confirms sends and ends the live stream like a full one", () => {
    let s = authed([oc({ sessionId: "ses_a" })], OK, "ses_a");
    s = reduce(s, { type: "messages", sessionId: "ses_a", messages: shown });
    s = reduce(s, { type: "delta", sessionId: "ses_a", messageId: "a2", ordinal: 0, delta: "Checking the tax", at: 5 });
    s = reduce(s, { type: "sent", message: msg({ messageId: "u3", text: "thanks", createdAt: 9 }) });
    const merged = mergeTranscript(s.messages.ses_a!, [
      msg({ messageId: "a2", role: "assistant", text: "Checking the tax rules." }),
      msg({ messageId: "u3", text: "thanks", createdAt: 9 }),
    ])!;
    s = reduce(s, { type: "messages", sessionId: "ses_a", messages: merged });
    expect(s.live.a2).toBeUndefined();
    expect(s.pending.ses_a).toEqual([]);
    expect(visibleMessages(s, "ses_a").map((m) => [m.messageId, m.text])).toEqual([
      ["u1", "why?"],
      ["a1", "Let me look."],
      ["u2", "and the tax?"],
      ["a2", "Checking the tax rules."],
      ["u3", "thanks"],
    ]);
  });
});

describe("steps in detail: live reasoning and text folded into the step's parts", () => {
  it("streams reasoning, then text, into a step the transcript already has", () => {
    let s = authed([oc({ sessionId: "ses_a" })], OK, "ses_a");
    s = reduce(s, { type: "features", features: ["details", "questions", "models"] });
    expect(hasFeature(s, "details")).toBe(true);
    expect(hasFeature(s, "permissions")).toBe(false);
    s = reduce(s, {
      type: "messages",
      sessionId: "ses_a",
      messages: [
        msg({ messageId: "a1", role: "assistant", text: "", streaming: true, parts: [{ type: "reasoning", text: "Let", streaming: true }, { type: "tool", callId: "c1", name: "read", status: "completed", title: "cart.ts" }] }),
      ],
    });
    s = reduce(s, { type: "reasoning", sessionId: "ses_a", messageId: "a1", ordinal: 0, delta: "Let me check the cart.", at: 2 });
    s = reduce(s, { type: "delta", sessionId: "ses_a", messageId: "a1", ordinal: 2, delta: "It rounds per line.", at: 3 });
    const [a1] = visibleMessages(s, "ses_a");
    expect(a1!.parts).toEqual([
      { type: "reasoning", text: "Let me check the cart.", streaming: true },
      { type: "tool", callId: "c1", name: "read", status: "completed", title: "cart.ts" },
      { type: "text", text: "It rounds per line." },
    ]);
    expect(a1!.text).toBe("It rounds per line.");
    // The finished step from OpenCode replaces both live buffers.
    s = reduce(s, { type: "messages", sessionId: "ses_a", messages: [msg({ messageId: "a1", role: "assistant", text: "Done", parts: [{ type: "text", text: "Done" }] })] });
    expect(s.live.a1).toBeUndefined();
    expect(s.liveReasoning.a1).toBeUndefined();
  });

  it("a step only streaming so far shows its reasoning before its text", () => {
    let s = authed([oc({ sessionId: "ses_a" })], OK, "ses_a");
    s = reduce(s, { type: "reasoning", sessionId: "ses_a", messageId: "r1", ordinal: 0, delta: "Hmm", at: 5 });
    s = reduce(s, { type: "delta", sessionId: "ses_a", messageId: "r1", ordinal: 1, delta: "Answer", at: 6 });
    expect(visibleMessages(s, "ses_a")).toEqual([
      { messageId: "r1", sessionId: "ses_a", role: "assistant", text: "Answer", createdAt: 5, streaming: true, parts: [{ type: "reasoning", text: "Hmm", streaming: true }, { type: "text", text: "Answer" }] },
    ]);
  });

  it("keeps details per session, dropping those of sessions that left", () => {
    let s = authed([oc({ sessionId: "a" }), oc({ sessionId: "b" })], OK, "a");
    s = reduce(s, { type: "details", sessionId: "b", details: { forms: [], permissions: [{ requestId: "p", action: "bash", resources: [] }] } });
    expect(s.details.b?.permissions).toHaveLength(1);
    s = reduce(s, { type: "sessions", sessions: [oc({ sessionId: "a" })], opencode: OK });
    expect(s.details.b).toBeUndefined();
  });
});

describe("model picker", () => {
  const providers = [{ providerId: "amazon-bedrock", name: "Generali LLM Gateway (Bedrock)" }, { providerId: "openai", name: "OpenAI" }];
  const models = [
    { providerId: "amazon-bedrock", modelId: "eu.anthropic.claude-opus-5-5", name: "Claude Opus 5.5 (EU)", variants: ["high", "max"] },
    { providerId: "amazon-bedrock", modelId: "eu.anthropic.claude-sonnet-5-5", name: "Claude Sonnet 5.5 (EU)", variants: [] },
    { providerId: "openai", modelId: "gpt-6.3-astra", name: "GPT-6.3 Astra", variants: ["low", "high"] },
  ];

  it("filters on every word across name, id and provider, grouped by provider", () => {
    expect(filterModels(models, providers, "").groups.map((g) => [g.provider, g.models.length])).toEqual([
      ["Generali LLM Gateway (Bedrock)", 2],
      ["OpenAI", 1],
    ]);
    expect(filterModels(models, providers, "opus").groups.flatMap((g) => g.models.map((m) => m.modelId))).toEqual(["eu.anthropic.claude-opus-5-5"]);
    expect(filterModels(models, providers, "bedrock sonnet").groups.flatMap((g) => g.models.map((m) => m.name))).toEqual(["Claude Sonnet 5.5 (EU)"]);
    expect(filterModels(models, providers, "gemini").groups).toEqual([]);
    expect(filterModels(models, providers, "", 1)).toMatchObject({ more: 2, groups: [{ models: [{ modelId: "eu.anthropic.claude-opus-5-5" }] }] });
  });

  it("labels the current model with its effort", () => {
    expect(modelLabel(undefined)).toBe("Model");
    expect(modelLabel({ forms: [], permissions: [], model: { providerId: "openai", modelId: "gpt-6.3-astra" } })).toBe("gpt-6.3-astra");
    expect(modelLabel({ forms: [], permissions: [], model: { providerId: "x", modelId: "y", variant: "max" }, modelName: "Claude Opus" })).toBe("Claude Opus · max");
  });
});

describe("side panel labels, groups and banners", () => {
  it("labels sessions with their state and unseen replies", () => {
    expect(sessionOptionLabel(oc({ sessionId: "a", state: "busy" }))).toBe("Fix the cart — working…");
    expect(sessionOptionLabel(oc({ sessionId: "a", state: "waiting" }), 2)).toBe("Fix the cart — waiting for you · 2 new");
    expect(sessionOptionLabel(agent({ sessionId: "mcp-1" }))).toBe("Claude Code · api — browser only");
  });

  it("groups OpenCode sessions by folder, other agents last", () => {
    const groups = groupSessions([
      agent({ sessionId: "mcp-1" }),
      oc({ sessionId: "a", directory: "/w/shop" }),
      oc({ sessionId: "b", directory: "/w/api" }),
      oc({ sessionId: "c", directory: "/w/shop" }),
    ]);
    expect(groups.map((g) => [g.label, g.sessions.map((s) => s.sessionId)])).toEqual([
      ["OpenCode · api", ["b"]],
      ["OpenCode · shop", ["a", "c"]],
      ["Other agents (browser only)", ["mcp-1"]],
    ]);
  });

  it("maps the service worker's connection status", () => {
    expect(toConnStatus("authed")).toBe("authed");
    expect(toConnStatus("weird")).toBe("unknown");
    expect(connectionLabel("badToken")).toBe("Pairing failed");
  });

  it("explains a missing or rejected connection", () => {
    expect(bannerFor({ ...initialPanelState, connection: "closed" })).toMatchObject({ tone: "warn", text: expect.stringMatching(/Not connected/) });
    expect(bannerFor({ ...initialPanelState, connection: "badToken" })).toMatchObject({ action: { id: "open-settings" } });
  });

  it("tells you chat needs OpenCode when you pick another agent, but that it still drives the browser", () => {
    const s = authed([agent({ sessionId: "mcp-1" })], { state: "ok", directories: [] });
    expect(bannerFor(s)).toEqual({
      tone: "info",
      text: "Chat works with OpenCode sessions only. Claude Code · api is connected and can drive this browser — talk to it in its own window.",
    });
  });

  it("explains when OpenCode isn't running or has no session with Chromanche yet", () => {
    expect(bannerFor(authed([], { state: "unavailable", message: "OpenCode's background service isn't running (start OpenCode).", directories: [] }))).toMatchObject({
      tone: "warn",
      text: expect.stringMatching(/^Chat needs OpenCode: OpenCode's background service isn't running/),
    });
    expect(bannerFor(authed([], { state: "ok", directories: [] }))!.text).toMatch(/No OpenCode session has Chromanche connected yet/);
    expect(bannerFor(authed([], OK))!.text).toMatch(/click ＋ to start one/);
  });

  it("shows working / retrying with a Stop button, and what OpenCode is waiting for", () => {
    expect(bannerFor(authed([oc({ sessionId: "a", state: "busy" })]))).toMatchObject({ tone: "busy", action: { id: "stop", label: "Stop" } });
    expect(bannerFor(authed([oc({ sessionId: "a", state: "retrying" })]))).toMatchObject({ action: { id: "stop" } });
    const waiting = authed([oc({ sessionId: "a", state: "waiting" })]);
    // A hub that can't show the question: answer it in OpenCode.
    expect(bannerFor(waiting)).toEqual({ tone: "warn", text: "OpenCode is waiting for you to answer it in OpenCode." });
    const asked = reduce(waiting, { type: "details", sessionId: "a", details: { forms: [{ formId: "f", title: "Q", fields: [] }], permissions: [] } });
    expect(bannerFor(asked)).toEqual({ tone: "warn", text: "OpenCode is waiting for your answer — see below." });
    expect(bannerFor(authed([oc({ sessionId: "a" })]))).toBeNull();
  });
});
