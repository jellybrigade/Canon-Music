import { makeRateLimiter } from "./rateLimiter";

export interface HostBudget {
  /** Token bucket: spaces this host's requests one interval apart. */
  limit: () => Promise<void>;
  /** Monotonic ms (`performance.now()`) until which every worker must hold off this host; set via `holdOffHost`. */
  cooldownUntil: number;
}

export function makeHostBudget(intervalMs: number): HostBudget {
  return { limit: makeRateLimiter(intervalMs), cooldownUntil: 0 };
}

/** Holds every request to this host off for `ms`, never shortening a longer cooldown already running. */
export function holdOffHost(budget: HostBudget, ms: number): void {
  budget.cooldownUntil = Math.max(budget.cooldownUntil, performance.now() + ms);
}

// Re-checks after the interval wait: a 429 can start a cooldown while this request is queued.
export async function awaitHostBudget(budget: HostBudget): Promise<void> {
  for (;;) {
    const cooldown = budget.cooldownUntil - performance.now();
    if (cooldown > 0) await new Promise((r) => setTimeout(r, cooldown));
    await budget.limit();
    if (budget.cooldownUntil <= performance.now()) return;
  }
}
