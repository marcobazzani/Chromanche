import { describe, expect, it } from "vitest";
import { agentLabel, folderName, prettyClientName } from "../src/chat-labels.js";

describe("chat labels", () => {
  it("prettyClientName maps well-known MCP clients and passes others through", () => {
    expect(prettyClientName("claude-code")).toBe("Claude Code");
    expect(prettyClientName("OpenCode")).toBe("OpenCode");
    expect(prettyClientName("codex-mcp-client")).toBe("Codex");
    expect(prettyClientName("my-client")).toBe("my-client");
    expect(prettyClientName(undefined)).toBeUndefined();
    expect(prettyClientName("")).toBeUndefined();
  });

  it("folderName takes the last path segment of POSIX and Windows paths", () => {
    expect(folderName("/Users/me/projects/shop")).toBe("shop");
    expect(folderName("/Users/me/projects/shop/")).toBe("shop");
    expect(folderName("C:\\Users\\me\\repo")).toBe("repo");
    expect(folderName("/")).toBe("/");
    expect(folderName(undefined)).toBeUndefined();
  });

  it("agentLabel combines client and folder, falling back to the pid", () => {
    expect(agentLabel({ clientName: "claude-code", cwd: "/w/shop" })).toBe("Claude Code · shop");
    expect(agentLabel({ cwd: "/w/shop" })).toBe("Agent · shop");
    expect(agentLabel({ clientName: "opencode", pid: 42 })).toBe("OpenCode · pid 42");
    expect(agentLabel({})).toBe("Agent");
  });
});
