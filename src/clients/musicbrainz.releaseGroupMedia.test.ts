import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../lib/rateLimiter", () => ({ makeRateLimiter: () => async () => {} }));

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { lookupReleaseGroup } from "./musicbrainz";

const respond = (body: unknown) => vi.mocked(tauriFetch).mockImplementation(async () => Response.json(body));

afterEach(() => {
  vi.clearAllMocks();
});

describe("lookupReleaseGroup release track counts", () => {
  it("reads each release's track count across every disc in the group's own request", async () => {
    respond({
      id: "rg-1",
      title: "Album",
      releases: [
        { id: "cd", title: "Album", media: [{ "track-count": 12 }] },
        { id: "deluxe", title: "Album", media: [{ "track-count": 12 }, { "track-count": 15 }] },
      ],
    });

    const detail = await lookupReleaseGroup("rg-1");

    expect(detail.releases.map((r) => [r.id, r.trackCount])).toEqual([
      ["cd", 12],
      ["deluxe", 27],
    ]);
    expect(tauriFetch).toHaveBeenCalledTimes(1);
    expect(new URL(String(vi.mocked(tauriFetch).mock.calls[0]?.[0])).searchParams.get("inc")?.split("+")).toContain(
      "media",
    );
  });

  it("reports an unknown track count when MusicBrainz lists no media", async () => {
    respond({ id: "rg-1", title: "Album", releases: [{ id: "bare", title: "Album" }] });

    expect((await lookupReleaseGroup("rg-1")).releases[0]?.trackCount).toBeNull();
  });
});
