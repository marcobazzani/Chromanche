/**
 * Retry wrapper around "try to become the leader" for a transient EADDRINUSE.
 *
 * MCP clients (Claude Code, OpenCode, ...) sometimes recycle this process —
 * stop the old one, start a fresh one — as part of their own session
 * lifecycle. The old leader releases the port within milliseconds of being
 * asked to shut down, but if the replacement's first bind attempt lands in
 * that exact instant, it loses the race once and EADDRINUSE sends it down
 * the proxy path. Nothing else ever rebinds the port afterwards (the old
 * process is gone, the new one already decided "proxy"), so it spends its
 * whole reconnect budget failing to reach a hub that no longer exists and
 * exits with a misleading "hub unavailable" error. A handful of quick
 * retries absorb that race instead of requiring a human to notice and
 * restart it.
 *
 * Returns true once `run` resolves (we're the leader), false once the retry
 * budget is exhausted while every attempt still saw EADDRINUSE (someone
 * else is really holding the port — fall back to proxy). Any other error
 * from `run` propagates immediately.
 */
export async function becomeLeaderWithRetry<T>(
  run: () => Promise<T>,
  { retries = 8, delayMs = 250 }: { retries?: number; delayMs?: number } = {},
): Promise<{ leader: true; result: T } | { leader: false }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await run();
      return { leader: true, result };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EADDRINUSE") throw err;
      if (attempt >= retries) return { leader: false };
      await new Promise<void>((r) => setTimeout(r, delayMs));
    }
  }
}
