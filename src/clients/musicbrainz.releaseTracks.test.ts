import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../lib/rateLimiter", () => ({ makeRateLimiter: () => async () => {} }));

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { lookupRelease } from "./musicbrainz";

const respond = (body: unknown) => vi.mocked(tauriFetch).mockImplementation(async () => Response.json(body));

afterEach(() => {
  vi.clearAllMocks();
});

describe("lookupRelease tracklist", () => {
  it("reads every disc's tracks with their position, title and length in the same request", async () => {
    respond({
      id: "rel-1",
      title: "Album",
      media: [
        {
          position: 1,
          "track-count": 2,
          tracks: [
            { position: 1, title: "Airbag", length: 284000 },
            { position: 2, title: "Paranoid Android", length: null },
          ],
        },
        { position: 2, "track-count": 1, tracks: [{ position: 1, title: "Lucky", length: 259500 }] },
      ],
    });

    const release = await lookupRelease("rel-1");

    expect(release.tracks).toEqual([
      { disc: 1, position: 1, title: "Airbag", lengthSeconds: 284 },
      { disc: 1, position: 2, title: "Paranoid Android", lengthSeconds: null },
      { disc: 2, position: 1, title: "Lucky", lengthSeconds: 260 },
    ]);
    expect(tauriFetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(tauriFetch).mock.calls[0]?.[0])).toContain("recordings");
  });

  it("reports no tracklist when MusicBrainz lists no media, not an empty one", async () => {
    respond({ id: "rel-1", title: "Album" });

    expect((await lookupRelease("rel-1")).tracks).toBeNull();
  });
});
