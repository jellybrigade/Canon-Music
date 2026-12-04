import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db", () => ({ getDb: vi.fn() }));

import { getDb } from "../../../db";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { loadGenreSeedTracks } from "./genreSeed";

let db: FakeDatabase;

function seedAlbum(serverId: string, albumId: string, relation: "direct" | "ancestor"): void {
  db.raw
    .prepare("INSERT INTO albums (id, server_id, server_type, name, artist) VALUES (?, ?, 'navidrome', ?, 'Artist')")
    .run(albumId, serverId, albumId);
  db.raw
    .prepare(
      "INSERT INTO tracks (id, server_id, server_type, title, artist, album_id) VALUES (?, ?, 'navidrome', 'Song', 'Artist', ?)",
    )
    .run(`${albumId}-t`, serverId, albumId);
  db.raw
    .prepare("INSERT INTO album_genres (album_id, canonical_id, relation, name) VALUES (?, 'shoegaze', ?, 'Shoegaze')")
    .run(albumId, relation);
}

beforeEach(async () => {
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as never);
});

describe("loadGenreSeedTracks", () => {
  it("only returns tracks from the requested server", async () => {
    seedAlbum("srv-a", "srv-a:al1", "direct");
    seedAlbum("srv-b", "srv-b:al2", "direct");
    const rows = await loadGenreSeedTracks({
      serverId: "srv-a",
      canonicalId: "shoegaze",
      isDirectOnly: false,
      limit: 10,
    });
    expect(rows.map((row) => row.id)).toEqual(["srv-a:al1-t"]);
  });

  it("skips ancestor tags when asked for direct matches", async () => {
    seedAlbum("srv-a", "srv-a:al1", "direct");
    seedAlbum("srv-a", "srv-a:al2", "ancestor");
    const direct = await loadGenreSeedTracks({
      serverId: "srv-a",
      canonicalId: "shoegaze",
      isDirectOnly: true,
      limit: 10,
    });
    expect(direct.map((row) => row.id)).toEqual(["srv-a:al1-t"]);
    const all = await loadGenreSeedTracks({
      serverId: "srv-a",
      canonicalId: "shoegaze",
      isDirectOnly: false,
      limit: 10,
    });
    expect(all).toHaveLength(2);
  });

  it("reads no more tracks than asked for, so a broad genre stays cheap", async () => {
    for (let i = 0; i < 5; i++) seedAlbum("srv-a", `srv-a:al${i}`, "direct");
    const rows = await loadGenreSeedTracks({
      serverId: "srv-a",
      canonicalId: "shoegaze",
      isDirectOnly: false,
      limit: 3,
    });
    expect(rows).toHaveLength(3);
  });

  it("has no unbounded form", () => {
    const unbounded = () =>
      // @ts-expect-error a read without a limit shipped every track under Rock to fill a 100-track queue
      loadGenreSeedTracks({ serverId: "srv-a", canonicalId: "shoegaze", isDirectOnly: false });
    expect(typeof unbounded).toBe("function");
  });
});
