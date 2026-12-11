import { describe, expect, it } from "vitest";
import { parseInlines, parseRichText } from "../src/sidepanel/richtext.js";
import { parseOverride } from "../src/sidepanel/settings.js";

describe("side panel rich text (agent replies)", () => {
  it("keeps plain text as a single text block", () => {
    expect(parseRichText("Hello\nworld")).toEqual([{ type: "text", inlines: [{ type: "text", text: "Hello\nworld" }] }]);
  });

  it("splits fenced code blocks out, with their language", () => {
    const blocks = parseRichText("Run this:\n```bash\nnpm test\n```\nThen check.");
    expect(blocks).toEqual([
      { type: "text", inlines: [{ type: "text", text: "Run this:" }] },
      { type: "code", lang: "bash", text: "npm test" },
      { type: "text", inlines: [{ type: "text", text: "Then check." }] },
    ]);
  });

  it("treats an unterminated fence as code to the end", () => {
    expect(parseRichText("```\nstill typing")).toEqual([{ type: "code", lang: "", text: "still typing" }]);
  });

  it("parses `inline code` and **bold**, leaving other markup literal", () => {
    expect(parseInlines("Use `page_click` on **Save** — not <b>this</b> or [a](javascript:x)")).toEqual([
      { type: "text", text: "Use " },
      { type: "code", text: "page_click" },
      { type: "text", text: " on " },
      { type: "bold", text: "Save" },
      { type: "text", text: " — not <b>this</b> or [a](javascript:x)" },
    ]);
    expect(parseInlines("a ** b ** c")).toEqual([{ type: "text", text: "a " }, { type: "bold", text: " b " }, { type: "text", text: " c" }]);
    expect(parseInlines("2 * 3 * 4")).toEqual([{ type: "text", text: "2 * 3 * 4" }]);
  });
});

describe("side panel pairing override validation", () => {
  it("accepts a port and/or a long enough token", () => {
    expect(parseOverride("", "48765")).toEqual({ updates: { port: 48765 } });
    expect(parseOverride(" wsl_abcdef12 ", "")).toEqual({ updates: { token: "wsl_abcdef12" } });
    expect(parseOverride("wsl_abcdef12", "48765")).toEqual({ updates: { token: "wsl_abcdef12", port: 48765 } });
  });

  it("rejects bad ports, short tokens and empty forms", () => {
    expect(parseOverride("", "70000")).toEqual({ error: expect.stringMatching(/Port/) });
    expect(parseOverride("", "12.5")).toEqual({ error: expect.stringMatching(/Port/) });
    expect(parseOverride("short", "")).toEqual({ error: expect.stringMatching(/too short/) });
    expect(parseOverride(" ", " ")).toEqual({ error: expect.stringMatching(/Nothing to save/) });
  });
});
