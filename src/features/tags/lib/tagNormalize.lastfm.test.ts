import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("../../../clients/lastfm", () => ({ fetchAlbumTags: vi.fn(), fetchArtistGenreTags: vi.fn() }));
vi.mock("./canonicalize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./canonicalize")>();
  return { ...actual, getCanonTree: vi.fn() };
});

import { fetchAlbumTags, fetchArtistGenreTags } from "../../../clients/lastfm";
import { getDb } from "../../../db";
import { armReplaceAlbumGenres } from "../../../test/albumGenreWrite";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { type CanonTree, getCanonTree, type TreeNode } from "./canonicalize";
import { normalizeAlbum } from "./tagNormalize";

const ALBUM_ID = "srv-a:alb";
const EARLIER = 1_700_000_000;

const shoegaze: TreeNode = {
  id: "shoegaze",
  name: "Shoegaze",
  type: "genre",
  canonical_key: "shoegaze",
  parents: [],
  sections: ["genres"],
};

function treeOf(nodes: TreeNode[]): CanonTree {
  const byKey = new Map(nodes.map((n) => [n.canonical_key, n]));
  return {
    nodes,
    byKey,
    byId: new Map(nodes.map((n) => [n.id, n])),
    nodesByKind: new Map([["genre", nodes]]),
    byKindAndKey: new Map([["genre", byKey]]),
  };
}

let db: FakeDatabase;

beforeEach(async () => {
  db = await createMigratedTestDb();
  armReplaceAlbumGenres(db);
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(getCanonTree).mockResolvedValue(treeOf([shoegaze]));
  db.raw
    .prepare(
      `INSERT INTO albums (id, server_id, server_type, name, artist, computed_at)
       VALUES (?, 'srv-a', 'navidrome', 'Souvlaki', 'Slowdive', ?)`,
    )
    .run(ALBUM_ID, EARLIER);
  db.raw
    .prepare(
      `INSERT INTO tracks (id, server_id, server_type, title, artist, album_id)
       VALUES ('srv-a:t1', 'srv-a', 'navidrome', 'Alison', 'Slowdive', ?)`,
    )
    .run(ALBUM_ID);
  db.raw
    .prepare(
      "INSERT INTO track_tags (track_id, kind, raw_value, source) VALUES ('srv-a:t1', 'genre', 'shoegaze', 'lastfm')",
    )
    .run();
});

afterEach(() => {
  vi.clearAllMocks();
});

function albumGenreIds(): string[] {
  return (
    db.raw.prepare("SELECT canonical_id FROM album_genres WHERE album_id = ? ORDER BY canonical_id").all(ALBUM_ID) as {
      canonical_id: string;
    }[]
  ).map((r) => r.canonical_id);
}

function storedComputedAt(): number | null {
  return (db.raw.prepare("SELECT computed_at FROM albums WHERE id = ?").get(ALBUM_ID) as { computed_at: number | null })
    .computed_at;
}

describe("normalizeAlbum when Last.fm doesn't answer", () => {
  it("keeps the album's earlier Last.fm genres and leaves it due for another try", async () => {
    vi.mocked(fetchAlbumTags).mockRejectedValue(new Error("Last.fm album.getTopTags returned 503"));

    const result = await normalizeAlbum(ALBUM_ID);

    expect(albumGenreIds()).toEqual(["shoegaze"]);
    expect(storedComputedAt()).toBe(EARLIER);
    expect(result.computed_at).toBe(EARLIER);
    expect(fetchArtistGenreTags).not.toHaveBeenCalled();
  });

  it("stamps the album when Last.fm answers with no tags", async () => {
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
    vi.mocked(fetchArtistGenreTags).mockResolvedValue([]);

    await normalizeAlbum(ALBUM_ID);

    expect(storedComputedAt()).toBeGreaterThan(EARLIER);
  });

  it("leaves the album due when the artist tag fallback fails", async () => {
    db.raw.prepare("DELETE FROM track_tags").run();
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
    vi.mocked(fetchArtistGenreTags).mockRejectedValue(new Error("Last.fm artist.getTopTags returned 503"));

    await normalizeAlbum(ALBUM_ID);

    expect(storedComputedAt()).toBe(EARLIER);
  });
});

describe("normalizeAlbum reading back the tags it stored", () => {
  it("reports a Last.fm-only tag as Last.fm's on every run, never as a file genre", async () => {
    db.raw.prepare("DELETE FROM track_tags").run();
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: ["shoegaze"], moods: [] });

    const first = await normalizeAlbum(ALBUM_ID);
    const second = await normalizeAlbum(ALBUM_ID);

    const shown = [{ id: "shoegaze", name: "Shoegaze", source: "lastfm", confidence: 0.8 }];
    expect(first.genres).toEqual(shown);
    expect(second.genres).toEqual(shown);
  });

  it("keeps the album's earlier Last.fm genres and stamps it when there is no Last.fm key to ask with", async () => {
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [], isUnasked: true });
    vi.mocked(fetchArtistGenreTags).mockResolvedValue([]);

    const result = await normalizeAlbum(ALBUM_ID);

    expect(result.genres.map(({ id, source }) => ({ id, source }))).toEqual([{ id: "shoegaze", source: "lastfm" }]);
    expect(storedComputedAt()).toBeGreaterThan(EARLIER);
  });

  it("keeps the album's earlier Last.fm genres when the artist tag fallback fails", async () => {
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
    vi.mocked(fetchArtistGenreTags).mockRejectedValue(new Error("Last.fm artist.getTopTags returned 503"));

    await normalizeAlbum(ALBUM_ID);

    expect(albumGenreIds()).toEqual(["shoegaze"]);
    expect(storedComputedAt()).toBe(EARLIER);
  });
});

describe("normalizeAlbum when a source drops a tag", () => {
  function storeTag(rawValue: string, source: string) {
    db.raw
      .prepare("INSERT INTO track_tags (track_id, kind, raw_value, source) VALUES ('srv-a:t1', 'genre', ?, ?)")
      .run(rawValue, source);
  }
  const storedTags = () => db.raw.prepare("SELECT raw_value, source FROM track_tags ORDER BY source, raw_value").all();

  it("forgets it, leaving file and per-track tags alone", async () => {
    storeTag("dream pop", "lastfm");
    storeTag("noise", "musicbrainz");
    storeTag("indie rock", "discogs");
    storeTag("british", "musicbrainz-folksonomy");
    storeTag("rock", "server");
    storeTag("ethereal", "lastfm-track");
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: ["shoegaze"], moods: [] });

    await normalizeAlbum(ALBUM_ID);

    expect(storedTags()).toEqual([
      { raw_value: "shoegaze", source: "lastfm" },
      { raw_value: "ethereal", source: "lastfm-track" },
      { raw_value: "rock", source: "server" },
    ]);
  });

  it("keeps the stored Last.fm tags while Last.fm doesn't answer", async () => {
    storeTag("dream pop", "lastfm");
    vi.mocked(fetchAlbumTags).mockRejectedValue(new Error("Last.fm album.getTopTags returned 503"));

    await normalizeAlbum(ALBUM_ID);

    expect(storedTags()).toEqual([
      { raw_value: "dream pop", source: "lastfm" },
      { raw_value: "shoegaze", source: "lastfm" },
    ]);
  });

  it("writes no tag rows on a second run over unchanged tags", async () => {
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: ["shoegaze", "dream pop"], moods: [] });
    await normalizeAlbum(ALBUM_ID);
    db.queryLog.length = 0;

    await normalizeAlbum(ALBUM_ID);

    expect(db.queryLog.filter((q) => /^(INSERT|DELETE)\b.*\btrack_tags\b/s.test(q.sql))).toEqual([]);
  });
});

describe("normalizeAlbum with a tag naming the artist", () => {
  const swing: TreeNode = { ...shoegaze, id: "swing", name: "Swing", canonical_key: "swing" };

  it("is no genre of the album and is not stored as one of its tags", async () => {
    db.raw.prepare("UPDATE albums SET name = 'Ten Summoner''s Tales', artist = 'Sting'").run();
    db.raw.prepare("UPDATE tracks SET title = 'Shape of My Heart', artist = 'Sting'").run();
    db.raw.prepare("DELETE FROM track_tags").run();
    vi.mocked(getCanonTree).mockResolvedValue(treeOf([shoegaze, swing]));
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: ["sting", "shoegaze"], moods: [] });

    await normalizeAlbum(ALBUM_ID);

    expect(albumGenreIds()).toEqual(["shoegaze"]);
    expect(db.raw.prepare("SELECT raw_value FROM track_tags ORDER BY raw_value").all()).toEqual([
      { raw_value: "shoegaze" },
    ]);
  });

  it("drops the artist's name from the artist tag fallback too", async () => {
    db.raw.prepare("UPDATE albums SET artist = 'Sting'").run();
    db.raw.prepare("DELETE FROM track_tags").run();
    vi.mocked(getCanonTree).mockResolvedValue(treeOf([shoegaze, swing]));
    vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
    vi.mocked(fetchArtistGenreTags).mockResolvedValue(["Sting"]);

    await normalizeAlbum(ALBUM_ID);

    expect(albumGenreIds()).toEqual([]);
  });
});
