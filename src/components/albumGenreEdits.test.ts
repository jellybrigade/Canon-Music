import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test/mocks/tauri")).coreModule);
vi.mock("../db", () => ({ getDb: vi.fn() }));
vi.mock("../clients/lastfm", () => ({ fetchAlbumTags: vi.fn(), fetchArtistGenreTags: vi.fn() }));
vi.mock("../features/tags/lib/canonicalize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../features/tags/lib/canonicalize")>();
  return { ...actual, getCanonTree: vi.fn() };
});

import { fetchAlbumTags, fetchArtistGenreTags } from "../clients/lastfm";
import { getDb } from "../db";
import { type CanonTree, getCanonTree, type TreeNode } from "../features/tags/lib/canonicalize";
import { normalizeAlbum } from "../features/tags/lib/tagNormalize";
import { applyAlbumGenreWrite, armReplaceAlbumGenres } from "../test/albumGenreWrite";
import { onInvoke } from "../test/mocks/tauri";
import { createMigratedTestDb, type FakeDatabase } from "../test/sqlite";
import { addAlbumGenre, excludeAlbumGenre, removeAlbumGenre } from "./albumGenreEdits";

const ALBUM_ID = "srv-a:alb";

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
  vi.mocked(fetchAlbumTags).mockResolvedValue({ genres: [], moods: [] });
  vi.mocked(fetchArtistGenreTags).mockResolvedValue([]);
  db.raw
    .prepare(
      `INSERT INTO albums (id, server_id, server_type, name, artist, computed_at)
       VALUES (?, 'srv-a', 'navidrome', 'Souvlaki', 'Slowdive', 1700000000)`,
    )
    .run(ALBUM_ID);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function albumGenreIds(): string[] {
  return (
    db.raw.prepare("SELECT canonical_id FROM album_genres WHERE album_id = ? ORDER BY canonical_id").all(ALBUM_ID) as {
      canonical_id: string;
    }[]
  ).map((r) => r.canonical_id);
}

describe("album genre edits", () => {
  it("lists the album under a genre added after it was excluded", async () => {
    await excludeAlbumGenre({ albumId: ALBUM_ID, canonicalId: "shoegaze" });

    await addAlbumGenre({ albumId: ALBUM_ID, canonicalId: "shoegaze", name: "Shoegaze" });

    expect(albumGenreIds()).toEqual(["shoegaze"]);
  });

  it("drops a removed genre from the album", async () => {
    await addAlbumGenre({ albumId: ALBUM_ID, canonicalId: "shoegaze", name: "Shoegaze" });

    await removeAlbumGenre({ albumId: ALBUM_ID, canonicalId: "shoegaze" });

    expect(albumGenreIds()).toEqual([]);
  });

  it("applies an edit made while a normalize of the album is already running", async () => {
    let releaseRunningNormalize = () => {};
    let reachedWrite = () => {};
    const runningNormalizeAtWrite = new Promise<void>((resolve) => {
      reachedWrite = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRunningNormalize = resolve;
    });
    let isFirstGenreWrite = true;
    onInvoke("replace_album_genres", async (args) => {
      if (isFirstGenreWrite) {
        isFirstGenreWrite = false;
        reachedWrite();
        await gate;
      }
      applyAlbumGenreWrite(db, args);
    });

    const running = normalizeAlbum(ALBUM_ID);
    await runningNormalizeAtWrite;
    const edit = addAlbumGenre({ albumId: ALBUM_ID, canonicalId: "shoegaze", name: "Shoegaze" });
    releaseRunningNormalize();
    await Promise.all([running, edit]);

    expect(albumGenreIds()).toEqual(["shoegaze"]);
  });
});
