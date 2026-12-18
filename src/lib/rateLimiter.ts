// Monotonic clock: a wall clock set back would hold every call for the size of the jump.
export function makeRateLimiter(intervalMs: number): () => Promise<void> {
  let lastRequestAt = Number.NEGATIVE_INFINITY;
  return async function rateLimit(): Promise<void> {
    const now = performance.now();
    const wait = intervalMs - (now - lastRequestAt);
    lastRequestAt = now + Math.max(0, wait);
    if (wait > 0) await new Promise<void>((r) => setTimeout(r, wait));
  };
}
