import { describe, expect, it, vi } from "vitest";
import { becomeLeaderWithRetry } from "../src/leader-retry.js";

function addrInUse(): NodeJS.ErrnoException {
  const err = new Error("listen EADDRINUSE") as NodeJS.ErrnoException;
  err.code = "EADDRINUSE";
  return err;
}

describe("becomeLeaderWithRetry", () => {
  it("returns the result immediately when the first attempt succeeds", async () => {
    const run = vi.fn().mockResolvedValue("bound");
    const outcome = await becomeLeaderWithRetry(run, { retries: 5, delayMs: 0 });
    expect(outcome).toEqual({ leader: true, result: "bound" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("retries through transient EADDRINUSE and succeeds once the port frees up", async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(addrInUse())
      .mockRejectedValueOnce(addrInUse())
      .mockResolvedValueOnce("bound");
    const outcome = await becomeLeaderWithRetry(run, { retries: 5, delayMs: 0 });
    expect(outcome).toEqual({ leader: true, result: "bound" });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("gives up and reports non-leader once the retry budget is exhausted", async () => {
    const run = vi.fn().mockRejectedValue(addrInUse());
    const outcome = await becomeLeaderWithRetry(run, { retries: 3, delayMs: 0 });
    expect(outcome).toEqual({ leader: false });
    // Initial attempt + 3 retries.
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("propagates errors that are not EADDRINUSE without retrying", async () => {
    const boom = new Error("boom");
    const run = vi.fn().mockRejectedValue(boom);
    await expect(becomeLeaderWithRetry(run, { retries: 5, delayMs: 0 })).rejects.toBe(boom);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
