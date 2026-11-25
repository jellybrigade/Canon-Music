import { describe, expect, it } from "vitest";
import { MusicBrainzError } from "../clients/musicbrainz";
import {
  isTransientMbFailure,
  MAX_RETRY_AFTER_MS,
  MB_RETRY_BASE_DELAY_MS,
  mbRetryDelayMs,
  parseRetryAfterMs,
} from "./mbRetry";

describe("isTransientMbFailure", () => {
  it("retries a busy or rate-limiting MusicBrainz and a failed transport", () => {
    for (const status of [429, 502, 503, 504]) {
      expect(isTransientMbFailure(new MusicBrainzError("release/x", status)), String(status)).toBe(true);
    }
    expect(isTransientMbFailure(new TypeError("Load failed"))).toBe(true);
    expect(isTransientMbFailure(new DOMException("timed out after 12s", "AbortError"))).toBe(true);
    expect(isTransientMbFailure("error sending request for url (https://musicbrainz.org/ws/2/)")).toBe(true);
  });

  it("answers an unknown id, a bad request and an unreadable body at once", () => {
    for (const status of [400, 401, 404, 500]) {
      expect(isTransientMbFailure(new MusicBrainzError("release/x", status)), String(status)).toBe(false);
    }
    expect(isTransientMbFailure(new SyntaxError("Unexpected token"))).toBe(false);
    expect(isTransientMbFailure("The server's certificate isn't trusted by this computer")).toBe(false);
  });
});

describe("parseRetryAfterMs", () => {
  it("reads seconds and an HTTP date", () => {
    expect(parseRetryAfterMs("3", 0)).toBe(3000);
    expect(parseRetryAfterMs(new Date(10_000).toUTCString(), 4000)).toBe(6000);
  });

  it("ignores a missing, unreadable or past value", () => {
    expect(parseRetryAfterMs(null, 0)).toBeNull();
    expect(parseRetryAfterMs("soon", 0)).toBeNull();
    expect(parseRetryAfterMs("-2", 0)).toBeNull();
    expect(parseRetryAfterMs(new Date(1000).toUTCString(), 5000)).toBeNull();
  });
});

describe("mbRetryDelayMs", () => {
  it("doubles per attempt", () => {
    expect(mbRetryDelayMs(1, null)).toBe(MB_RETRY_BASE_DELAY_MS);
    expect(mbRetryDelayMs(2, null)).toBe(MB_RETRY_BASE_DELAY_MS * 2);
  });

  it("waits as long as the server asks, but no longer than the cap", () => {
    expect(mbRetryDelayMs(1, MB_RETRY_BASE_DELAY_MS * 3)).toBe(MB_RETRY_BASE_DELAY_MS * 3);
    expect(mbRetryDelayMs(1, 60 * 60 * 1000)).toBe(MAX_RETRY_AFTER_MS);
  });
});
