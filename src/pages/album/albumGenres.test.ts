import { describe, expect, it } from "vitest";
import type { NormalizedTags } from "../../features/tags/lib/tagNormalize";
import { buildDisplayGenres, groupGenresBySource } from "./albumGenres";

describe("groupGenresBySource", () => {
  it("gives Discogs styles their own group beside MusicBrainz", () => {
    const groups = groupGenresBySource([
      { id: "dream-pop", name: "Dream Pop", source: "musicbrainz" },
      { id: "shoegaze", name: "Shoegaze", source: "discogs" },
    ]);

    expect(groups.musicbrainz.map((g) => g.id)).toEqual(["dream-pop"]);
    expect(groups.discogs.map((g) => g.id)).toEqual(["shoegaze"]);
    expect(groups.unsourced).toEqual([]);
    expect(groups.multiSource).toBe(true);
  });

  it("files a genre with no source apart", () => {
    const groups = groupGenresBySource([{ id: "shoegaze", name: "Shoegaze" }]);

    expect(groups.unsourced.map((g) => g.id)).toEqual(["shoegaze"]);
    expect(groups.multiSource).toBe(false);
  });
});

describe("buildDisplayGenres", () => {
  const sceneOnly: NormalizedTags = {
    genres: [],
    descriptors: [],
    scenes: [{ id: "east-coast-hip-hop", name: "East Coast Hip Hop", source: "file", confidence: 1 }],
    computed_at: 1,
  };
  const mappings = new Map([
    ["East Coast Hip Hop", "East Coast Hip Hop"],
    ["east coast hip hop", "East Coast Hip Hop"],
  ]);
  const tracks = [{ genre: "East Coast Hip Hop" }, { genre: "east coast hip hop" }, { genre: "East Coast Hip Hop" }];

  it("shows no genre chip for a normalized album whose only match is a scene", () => {
    expect(buildDisplayGenres(sceneOnly, tracks, mappings)).toEqual([]);
  });

  it("drops a raw tag whose mapped name is already a scene chip", () => {
    const withRawGenre: NormalizedTags = {
      ...sceneOnly,
      genres: [{ id: null, name: "east coast hip hop", source: "file", confidence: 1 }],
    };

    expect(buildDisplayGenres(withRawGenre, tracks, mappings)).toEqual([]);
  });

  it("falls back to file genres for an unnormalized album, one chip per spelling group", () => {
    expect(buildDisplayGenres(null, tracks, mappings)).toEqual([{ id: null, name: "East Coast Hip Hop" }]);
  });
});
