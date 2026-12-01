export const MB_MAX_ATTEMPTS = 3;
export const MB_RETRY_BASE_DELAY_MS = 2000;
/** A Retry-After longer than this would hold the Identify dialog for minutes; past it the lookup fails and is tried again later. */
export const MAX_RETRY_AFTER_MS = 10_000;

const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

/** A failure MusicBrainz or the network may not repeat: busy, rate limited, timed out or unreachable. */
export function isTransientMbFailure(e: unknown): boolean {
  // Read off the error, not `instanceof MusicBrainzError`: the client imports this module.
  if (e instanceof Error && "status" in e && typeof e.status === "number") return TRANSIENT_STATUSES.has(e.status);
  if (e instanceof TypeError) return true;
  if (e instanceof DOMException) return e.name === "AbortError";
  // The native client rejects a failed send with this bare string; a diagnosed cause (untrusted
  // certificate, failed lookup) replaces it and won't change on a retry.
  return typeof e === "string" && e.startsWith("error sending request");
}

/** Retry-After as seconds or an HTTP date; `null` when absent, unreadable or already past. */
export function parseRetryAfterMs(header: string | null, nowMs: number): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number.parseFloat(trimmed) * 1000;
  // An HTTP date always names its weekday and month; Date.parse reads bare "-2" as a year.
  const at = /[a-z]/i.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
  if (Number.isNaN(at) || at <= nowMs) return null;
  return at - nowMs;
}

/** Wait before retry number `attempt` (1-based): doubling backoff, or the server's Retry-After if longer, capped. */
export function mbRetryDelayMs(attempt: number, retryAfterMs: number | null): number {
  const backoff = MB_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  return Math.min(Math.max(backoff, retryAfterMs ?? 0), MAX_RETRY_AFTER_MS);
}
