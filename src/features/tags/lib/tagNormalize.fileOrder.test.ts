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

const ALBUM_ID = "srv-a:nevermind";

function genre(id: string, name: string): TreeNode {
  return { id, name, type: "genre", canonical_key: name.toLowerCase(), parents: [], sections: ["genres"] };
}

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
  vi.mocked(getCanonTree).mockResolvedValue(
    treeOf([genre("rock", "Rock"), genre("alternative-rock", "Alternative Rock"), genre("grunge", "Grunge")]),
  );
  vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
  vi.mocked(fetchArtistGenreTags).mockResolvedValue([]);
  db.raw.exec(`
    INSERT INTO albums (id, server_id, server_type, name, artist)
      VALUES ('${ALBUM_ID}', 'srv-a', 'navidrome', 'Nevermind', 'Nirvana');
    INSERT INTO tracks (id, server_id, server_type, title, artist, album_id) VALUES
      ('srv-a:t1', 'srv-a', 'navidrome', 'Breed', 'Nirvana', '${ALBUM_ID}'),
      ('srv-a:t2', 'srv-a', 'navidrome', 'Lithium', 'Nirvana', '${ALBUM_ID}');
  `);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("normalizeAlbum with a file genre list", () => {
  it("shows the file's genres in the file's order, each later one weighted less", async () => {
    // Stored out of order, so neither insertion nor name order can pass for the file's.
    db.raw.exec(`
      INSERT INTO track_tags (track_id, kind, raw_value, source, position) VALUES
        ('srv-a:t1', 'genre', 'Rock', 'server', 2),
        ('srv-a:t2', 'genre', 'Rock', 'server', 2),
        ('srv-a:t1', 'genre', 'Alternative Rock', 'server', 1),
        ('srv-a:t2', 'genre', 'Alternative Rock', 'server', 1),
        ('srv-a:t1', 'genre', 'Grunge', 'server', 0),
        ('srv-a:t2', 'genre', 'Grunge', 'server', 0);
    `);

    const tags = await normalizeAlbum(ALBUM_ID);

    expect(tags.genres.map(({ name, confidence }) => ({ name, confidence }))).toEqual([
      { name: "Grunge", confidence: 1 },
      { name: "Alternative Rock", confidence: 0.75 },
      { name: "Rock", confidence: 0.5625 },
    ]);
  });

  it("ranks a genre first on most of the album's tracks above one first on fewer", async () => {
    db.raw.exec(`
      INSERT INTO track_tags (track_id, kind, raw_value, source, position) VALUES
        ('srv-a:t1', 'genre', 'Rock', 'server', 0),
        ('srv-a:t1', 'genre', 'Grunge', 'server', 1),
        ('srv-a:t2', 'genre', 'Grunge', 'server', 0);
    `);

    const tags = await normalizeAlbum(ALBUM_ID);

    expect(tags.genres.map((tag) => tag.name)).toEqual(["Grunge", "Rock"]);
  });
});
