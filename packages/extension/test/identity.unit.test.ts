import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProfileIdentity } from "../src/lib/identity.js";

function stubStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]])),
        set: async (items: Record<string, unknown>) => Object.assign(data, items),
      },
    },
  };
  return data;
}

describe("per-profile identity (no identity permission)", () => {
  beforeEach(() => stubStorage());
  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it("mints a random p- tag on first run and keeps it", async () => {
    const data = stubStorage();
    const first = await getProfileIdentity();
    expect(first.profile).toMatch(/^p-[0-9a-f]{16}$/);
    expect(data.profileTag).toBe(first.profile);
    expect(first).toEqual({ profile: first.profile, label: first.profile.slice(0, 12), userLabel: undefined });
    expect((await getProfileIdentity()).profile).toBe(first.profile);
  });

  it("the user's label wins over the tag prefix", async () => {
    stubStorage({ profileTag: "p-0123456789abcdef", profileLabel: "  Work profile  " });
    expect(await getProfileIdentity()).toEqual({ profile: "p-0123456789abcdef", label: "Work profile", userLabel: "Work profile" });
  });

  it("never asks Chrome for the signed-in account", async () => {
    stubStorage();
    const getProfileUserInfo = vi.fn((cb: (i: { email: string; id: string }) => void) => cb({ email: "me@example.com", id: "1234567890123456789" }));
    (globalThis as any).chrome.identity = { getProfileUserInfo };
    const identity = await getProfileIdentity();
    expect(identity.profile).toMatch(/^p-/);
    expect(JSON.stringify(identity)).not.toContain("me@example.com");
    expect(getProfileUserInfo).not.toHaveBeenCalled();
  });
});
