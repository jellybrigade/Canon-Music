import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../lib/rateLimiter", () => ({ makeRateLimiter: () => async () => {} }));
vi.mock("../lib/mbRetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/mbRetry")>()),
  mbRetryDelayMs: vi.fn(() => 0),
}));

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { MB_MAX_ATTEMPTS, mbRetryDelayMs } from "../lib/mbRetry";
import { lookupRelease, MusicBrainzError } from "./musicbrainz";

const releaseBody = JSON.stringify({ id: "rel-1", title: "Album", "release-group": { id: "rg-1" } });
const ok = () => new Response(releaseBody, { status: 200 });

afterEach(() => {
  vi.clearAllMocks();
});

describe("MusicBrainz requests", () => {
  it("retries a busy MusicBrainz and a failed send, then answers", async () => {
    vi.mocked(tauriFetch)
      .mockResolvedValueOnce(new Response("", { status: 503, headers: { "Retry-After": "4" } }))
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockImplementationOnce(async () => ok());

    const release = await lookupRelease("rel-1");

    expect(release.releaseGroupId).toBe("rg-1");
    expect(tauriFetch).toHaveBeenCalledTimes(3);
    expect(mbRetryDelayMs).toHaveBeenNthCalledWith(1, 1, 4000);
    expect(mbRetryDelayMs).toHaveBeenNthCalledWith(2, 2, null);
  });

  it("gives up after the last attempt with the last failure", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () => new Response("", { status: 502 }));

    await expect(lookupRelease("rel-1")).rejects.toMatchObject({ status: 502 });
    expect(tauriFetch).toHaveBeenCalledTimes(MB_MAX_ATTEMPTS);
  });

  it("answers an unknown id at once, without retrying", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () => new Response("", { status: 404 }));

    await expect(lookupRelease("rel-1")).rejects.toBeInstanceOf(MusicBrainzError);
    expect(tauriFetch).toHaveBeenCalledTimes(1);
  });
});
