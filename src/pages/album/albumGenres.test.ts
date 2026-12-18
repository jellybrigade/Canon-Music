import type Database from "@tauri-apps/plugin-sql";
import { describe, expect, it } from "vitest";
import type { NormalizedTags } from "../../features/tags/lib/tagNormalize";
import { createMigratedTestDb } from "../../test/sqlite";
import { buildDisplayGenres, groupGenresBySource, rawSourcesTitle, readTrackTagGenreRows } from "./albumGenres";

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

describe("readTrackTagGenreRows", () => {
  it("lists a track's file genres in the file's order, before other sources", async () => {
    const db = await createMigratedTestDb();
    db.raw.exec(`
      INSERT INTO albums (id, server_id, server_type, name) VALUES ('al', 'srv-a', 'navidrome', 'Nevermind');
      INSERT INTO tracks (id, server_id, server_type, title, album_id) VALUES ('t1', 'srv-a', 'navidrome', 'Breed', 'al');
      INSERT INTO track_tags (track_id, kind, raw_value, source, position) VALUES
        ('t1', 'genre', 'Alternative Rock', 'lastfm-track', NULL),
        ('t1', 'genre', 'Rock', 'server', 2),
        ('t1', 'genre', 'Alternative Rock', 'server', 1),
        ('t1', 'genre', 'Grunge', 'server', 0);
    `);

    const rows = await readTrackTagGenreRows(db as unknown as Database, "al");

    expect(rows.map((row) => `${row.source}:${row.raw_value}`)).toEqual([
      "server:Grunge",
      "server:Alternative Rock",
      "server:Rock",
      "lastfm-track:Alternative Rock",
    ]);
  });
});

describe("rawSourcesTitle", () => {
  const rawSources = new Map([
    [
      "shoegaze",
      [
        { raw_value: "Shoegaze", source: "server" },
        { raw_value: "shoegaze", source: "lastfm" },
      ],
    ],
  ]);

  it("names each tag spelling behind a genre and where it came from, file tags as file", () => {
    expect(rawSourcesTitle(rawSources, "shoegaze")).toBe('"Shoegaze" (file), "shoegaze" (lastfm)');
  });

  it("has no title for a genre with no stored tags, or no id", () => {
    expect(rawSourcesTitle(rawSources, "dream-pop")).toBeUndefined();
    expect(rawSourcesTitle(rawSources, null)).toBeUndefined();
  });
});
