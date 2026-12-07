import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../lib/rateLimiter", () => ({ makeRateLimiter: () => async () => {} }));

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { searchReleaseGroups } from "./musicbrainz";

function respondWith(releaseGroup: Record<string, unknown>) {
  vi.mocked(tauriFetch).mockImplementation(
    async () =>
      new Response(JSON.stringify({ "release-groups": [{ id: "rg-1", title: "Sun", score: 100, ...releaseGroup }] }), {
        status: 200,
      }),
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("searchReleaseGroups", () => {
  it("names every credited artist, not only the first", async () => {
    respondWith({
      "artist-credit": [
        { name: "Ski Aggu", joinphrase: " & ", artist: { id: "mbid-ski", name: "Ski Aggu" } },
        { name: "Filow", artist: { id: "mbid-filow", name: "Filow" } },
      ],
    });

    const [hit] = await searchReleaseGroups("Filow", "Sun");

    expect(hit?.artistName).toBe("Ski Aggu & Filow");
    expect(hit?.artistMbid).toBe("mbid-ski");
  });

  it("leaves the artist blank when MusicBrainz credits nobody, instead of echoing the search", async () => {
    respondWith({});

    const [hit] = await searchReleaseGroups("Filow", "Sun");

    expect(hit?.artistName).toBe("");
  });

  it("keeps the secondary types", async () => {
    respondWith({ "primary-type": "Album", "secondary-types": ["Live", "Compilation"] });

    const [hit] = await searchReleaseGroups("Filow", "Sun");

    expect(hit?.secondaryTypes).toEqual(["Live", "Compilation"]);
  });
});

describe("searchReleaseGroups query", () => {
  const queries = () => vi.mocked(tauriFetch).mock.calls.map(([url]) => new URL(String(url)).searchParams.get("query"));

  function respondWithHits(...hitCounts: number[]) {
    for (const count of hitCounts) {
      const hits = Array.from({ length: count }, (_, i) => ({ id: `rg-${i}`, title: "Sun", score: 100 - i }));
      vi.mocked(tauriFetch).mockImplementationOnce(
        async () => new Response(JSON.stringify({ "release-groups": hits }), { status: 200 }),
      );
    }
  }

  it("requires title and artist, and only ranks groups first released within a year of the local one higher", async () => {
    respondWithHits(1);

    await searchReleaseGroups("Weezer", "Weezer", 2008);

    expect(queries()).toEqual([`+releasegroup:"Weezer" +artist:"Weezer" firstreleasedate:[2007 TO 2009-12-31]`]);
  });

  it("asks for no year when the local one is unknown", async () => {
    respondWithHits(1);

    await searchReleaseGroups("Weezer", "Weezer", null);

    expect(queries()).toEqual([`+releasegroup:"Weezer" +artist:"Weezer"`]);
  });

  it("falls back to the title alone, ranking groups that share a word of the artist first", async () => {
    respondWithHits(0, 3);

    const hits = await searchReleaseGroups("Simon and Garfunkel", "Greatest Hits", 1972);

    expect(queries()).toEqual([
      `+releasegroup:"Greatest Hits" +artist:"Simon and Garfunkel" firstreleasedate:[1971 TO 1973-12-31]`,
      `+releasegroup:"Greatest Hits" artist:(simon OR and OR garfunkel) firstreleasedate:[1971 TO 1973-12-31]`,
    ]);
    expect(hits).toHaveLength(3);
  });

  it("escapes query syntax in artist words and drops words with no letter or digit", async () => {
    respondWithHits(0, 0);

    await searchReleaseGroups("AC/DC & Friends: OR NOT", "Live", null);

    expect(queries()[1]).toBe(`+releasegroup:"Live" artist:(ac\\/dc OR friends\\: OR or OR not)`);
  });

  it("searches the title alone with no artist words to rank by", async () => {
    respondWithHits(0, 0);

    await searchReleaseGroups("", "Live", null);

    expect(queries()[1]).toBe(`+releasegroup:"Live"`);
  });
});
