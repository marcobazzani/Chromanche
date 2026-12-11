import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { OpenCodeClient, type OcEvent } from "../src/opencode.js";
import { FakeOpenCode } from "./fake-opencode.js";

describe("OpenCodeClient against a running (fake) OpenCode service", () => {
  let oc: FakeOpenCode;
  let client: OpenCodeClient;

  beforeEach(async () => {
    oc = await FakeOpenCode.start();
    client = new OpenCodeClient({ serviceFile: oc.serviceFile, requestTimeoutMs: 2_000 });
  });
  afterEach(async () => {
    await oc.stop();
  });

  it("lists a folder's root sessions newest first, with auth from service.json", async () => {
    oc.addSession({ id: "ses_old", title: "Old", directory: "/w/shop", updated: 1 });
    oc.addSession({ id: "ses_new", title: "New", directory: "/w/shop", updated: 5 });
    oc.addSession({ id: "ses_child", directory: "/w/shop", parentID: "ses_new", updated: 9 });
    oc.addSession({ id: "ses_gone", directory: "/w/shop", archived: 3, updated: 8 });
    oc.addSession({ id: "ses_else", directory: "/w/elsewhere", updated: 7 });
    const sessions = await client.listSessions("/w/shop", 10);
    expect(sessions.map((s) => s.id)).toEqual(["ses_new", "ses_old"]);
    expect(sessions[0]).toMatchObject({ title: "New", location: { directory: "/w/shop" } });
  });

  it("reads transcripts oldest first, sends prompts, creates sessions and interrupts", async () => {
    oc.addSession({ id: "ses_1", directory: "/w/shop" });
    oc.addMessage("ses_1", { type: "user", id: "msg_a", time: { created: 1 }, text: "first" });
    oc.addMessage("ses_1", { type: "assistant", id: "msg_b", time: { created: 2, completed: 3 }, content: [{ type: "text", text: "second" }] });
    expect((await client.messages("ses_1", 10)).map((m) => m.id)).toEqual(["msg_a", "msg_b"]);
    expect((await client.messages("ses_1", 1)).map((m) => m.id)).toEqual(["msg_b"]);

    const id = await client.prompt("ses_1", "do it");
    expect(id).toMatch(/^msg_/);
    expect(oc.prompts).toEqual([{ sessionId: "ses_1", text: "do it" }]);

    const created = await client.createSession("/w/shop");
    expect(created.location.directory).toBe("/w/shop");
    expect(oc.createdIn).toEqual(["/w/shop"]);

    oc.active.add("ses_1");
    expect(await client.activeSessionIds()).toEqual(new Set(["ses_1"]));
    expect(await client.interrupt("ses_1")).toBe(true);
    expect(await client.interrupt("ses_1")).toBe(false);
  });

  it("surfaces OpenCode errors with their status", async () => {
    await expect(client.getSession("ses_missing")).rejects.toMatchObject({ kind: "error", status: 404, message: expect.stringMatching(/session not found/) });
  });

  it("re-reads service.json when OpenCode restarted with a new password", async () => {
    await client.info();
    (oc as unknown as { password: string }).password = "rotated";
    oc.writeServiceFile({ password: "rotated" });
    await expect(client.info()).resolves.toMatchObject({ version: "2.4.4-fake" });
  });

  it("reports OpenCode as unavailable when nothing runs", async () => {
    const none = new OpenCodeClient({ serviceFile: join(oc.stateDir, "missing.json") });
    await expect(none.info()).rejects.toMatchObject({ kind: "unavailable" });
    oc.writeServiceFile({ url: "http://127.0.0.1:9" });
    await expect(client.info()).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("follows the event stream, filtered by type, and reconnects when it drops", async () => {
    const events: OcEvent[] = [];
    let connects = 0;
    const sub = client.subscribe(["session.status", "session.text.delta"], {
      onEvent: (ev) => events.push(ev),
      onConnected: () => connects++,
    });
    try {
      await vi.waitFor(() => expect(oc.streamCount).toBe(1));
      oc.addSession({ id: "ses_1", directory: "/w/shop" });
      oc.emit("session.status", { sessionID: "ses_1", status: { type: "busy" } });
      oc.emit("session.idle", { sessionID: "ses_1" }); // filtered out by the server
      oc.emit("session.text.delta", { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "Hel" });
      await vi.waitFor(() => expect(events.map((e) => e.type)).toEqual(["server.connected", "session.status", "session.text.delta"]));
      expect(events[1]).toMatchObject({ location: { directory: "/w/shop" }, data: { status: { type: "busy" } } });

      oc.dropStreams();
      await vi.waitFor(() => expect(connects).toBe(2), { timeout: 5_000 });
      oc.emit("session.status", { sessionID: "ses_1", status: { type: "idle" } });
      await vi.waitFor(() => expect(events.filter((e) => e.type === "session.status")).toHaveLength(2));
    } finally {
      sub.close();
    }
  });
});
