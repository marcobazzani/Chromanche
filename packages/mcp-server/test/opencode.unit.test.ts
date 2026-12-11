import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatMessageSchema } from "@chromanche/shared";
import {
  isLoopbackHttpUrl,
  OpenCodeError,
  openCodeServiceFile,
  parseSseFrames,
  readOpenCodeService,
  toChatMessages,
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
});

describe("server-sent events parsing", () => {
  it("extracts data payloads, skips comments, and keeps a partial frame for later", () => {
    const { frames, rest } = parseSseFrames('data: {"a":1}\n\n: heartbeat\n\ndata: {"b":\ndata: 2}\n\nid: 7\ndata: {"c"');
    expect(frames).toEqual(['{"a":1}', '{"b":\n2}']);
    expect(rest).toBe('id: 7\ndata: {"c"');
    expect(parseSseFrames('data: {"x":1}\r\n\r\n').frames).toEqual(['{"x":1}']);
  });
});
