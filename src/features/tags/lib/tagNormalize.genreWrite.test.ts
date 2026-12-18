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
import { resetTauriMocks } from "../../../test/mocks/tauri";
import { invokeArgs } from "../../../test/perf";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { type CanonTree, getCanonTree, type TreeNode } from "./canonicalize";
import { normalizeAlbum } from "./tagNormalize";

const ALBUM_ID = "srv-a:alb";

const rock: TreeNode = {
  id: "rock",
  name: "Rock",
  type: "genre",
  canonical_key: "rock",
  parents: [],
  sections: ["genres"],
};

const grunge: TreeNode = {
  id: "grunge",
  name: "Grunge",
  type: "genre",
  canonical_key: "grunge",
  parents: ["rock"],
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
  resetTauriMocks();
  db = await createMigratedTestDb();
  armReplaceAlbumGenres(db);
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(getCanonTree).mockResolvedValue(treeOf([rock, grunge]));
  vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
  vi.mocked(fetchArtistGenreTags).mockResolvedValue([]);
  db.raw.exec(`
    INSERT INTO albums (id, server_id, server_type, name, artist)
      VALUES ('${ALBUM_ID}', 'srv-a', 'navidrome', 'Bleach', 'Nirvana');
    INSERT INTO tracks (id, server_id, server_type, title, artist, album_id)
      VALUES ('srv-a:t1', 'srv-a', 'navidrome', 'Blew', 'Nirvana', '${ALBUM_ID}');
    INSERT INTO track_tags (track_id, kind, raw_value, source, position) VALUES
      ('srv-a:t1', 'genre', 'Grunge', 'server', 0),
      ('srv-a:t1', 'genre', 'Sludgy Noise', 'server', 1);
  `);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("normalizeAlbum writing the album's genres", () => {
  it("replaces the genre rows and stored tags in one native transaction, never through the pool", async () => {
    await normalizeAlbum(ALBUM_ID);

    const poolWrites = db.queryLog.filter(
      (entry) =>
        entry.kind === "execute" && /album_genres|album_unresolved_genres|normalized_tags_json/.test(entry.sql),
    );
    expect(poolWrites).toEqual([]);
    const writes = invokeArgs("replace_album_genres");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      write: {
        albumId: ALBUM_ID,
        genres: [
          { canonicalId: "grunge", relation: "direct", name: "Grunge" },
          { canonicalId: "rock", relation: "ancestor", name: "Rock" },
          { canonicalId: expect.stringMatching(/^raw:/), relation: "direct", name: "Sludgy Noise" },
        ],
        unresolved: [{ rawValue: "Sludgy Noise", source: "file" }],
      },
    });
  });

  it("leaves the rows the transaction wrote readable afterwards", async () => {
    const tags = await normalizeAlbum(ALBUM_ID);

    const genreIds = db.raw
      .prepare("SELECT canonical_id FROM album_genres WHERE album_id = ? AND canonical_id NOT LIKE 'raw:%' ORDER BY 1")
      .all(ALBUM_ID);
    const stored = db.raw.prepare("SELECT normalized_tags_json FROM albums WHERE id = ?").get(ALBUM_ID) as {
      normalized_tags_json: string;
    };
    expect(genreIds).toEqual([{ canonical_id: "grunge" }, { canonical_id: "rock" }]);
    expect(JSON.parse(stored.normalized_tags_json)).toEqual(tags);
  });
});
