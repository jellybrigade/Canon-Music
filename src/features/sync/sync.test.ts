/**
 * Coverage for `src/lib/sync.ts` against the real migrated schema.
 *
 * The whole point of this file is the delete paths. `syncLibrary` reads complete whether or
 * not a prune runs, so an upsert-only sync looks healthy forever while diverging from the
 * server (see known-issues.md, "A sync that only upserts diverges from its source"). Every
 * prune, prune refusal and local-column carve-out below pins one clause of that entry.
 *
 * Wiring: `sync.ts`, `tagIssues.ts` and `tagNormalize.ts` all reach the DB through the same
 * `getDb()` specifier, so one mock covers all three and the tag scan / vocab rebuild run real
 * SQL against the real schema. Only the network boundary (`./navidrome`) and the keychain
 * (via the Tauri `invoke` mock) are faked.
 */
import type Database from "@tauri-apps/plugin-sql";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NavidromeAlbum, NavidromeStarred, NavidromeTrack } from "../../clients/navidrome";
import type { NavidromePlaylist } from "../../clients/navidromePlaylists";
import { remappedTrackIdTables } from "../../db/trackIdTables";
import { noteLoveWrite } from "../../store/loveWrites";
import { onInvoke, resetTauriMocks } from "../../test/mocks/tauri";
import { invokeArgs, invokeCount } from "../../test/perf";
import { createMigratedTestDb, type FakeDatabase } from "../../test/sqlite";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test/mocks/tauri")).coreModule);

const holder: { db: FakeDatabase | null } = { db: null };
vi.mock("../../db", () => ({ getDb: async () => holder.db }));

vi.mock("../../clients/navidrome", () => ({
  fetchAllAlbums: vi.fn(),
  fetchAlbumTracks: vi.fn(),
  fetchStarred2: vi.fn(),
  fetchAndStoreOpenSubsonicExtensions: vi.fn(),
  fetchScanStatus: vi.fn(),
  songExists: vi.fn(),
}));
vi.mock("../../clients/navidromePlaylists", () => ({
  fetchPlaylists: vi.fn(),
  fetchPlaylistTracks: vi.fn(),
}));

import {
  fetchAlbumTracks,
  fetchAllAlbums,
  fetchAndStoreOpenSubsonicExtensions,
  fetchScanStatus,
  fetchStarred2,
  songExists,
} from "../../clients/navidrome";
import { fetchPlaylists, fetchPlaylistTracks } from "../../clients/navidromePlaylists";
import { TransportStalledError } from "../../lib/transportHealth";
import { album, CRED, OTHER, SRV, server, track } from "../../test/navidromeFixtures";
import { subscribeLibrarySyncRequests } from "./librarySyncRequests";
import type { SyncProgress } from "./sync";
import { syncLibrary } from "./sync";
import { purgeServer, purgeStrandedServers } from "./syncPrune";
import { repairAlbumTrackIds, syncAlbumTracks, UNINDEXED_ALBUMS_SQL } from "./syncTracks";
import { clearSyncWatermark } from "./syncWatermark";
import { subscribeTrackIdRemaps } from "./trackIdRemapEvents";
import type { TrackIdRemap } from "./trackRemap";

const mAllAlbums = vi.mocked(fetchAllAlbums);
const mAlbumTracks = vi.mocked(fetchAlbumTracks);
const mStarred = vi.mocked(fetchStarred2);
const mPlaylists = vi.mocked(fetchPlaylists);
const mPlaylistTracks = vi.mocked(fetchPlaylistTracks);
const mExtensions = vi.mocked(fetchAndStoreOpenSubsonicExtensions);
const mScanStatus = vi.mocked(fetchScanStatus);
const mSongExists = vi.mocked(songExists);

// `dbBatch.ts`'s and `sync.ts`'s signatures only ask for the execute/select surface the
// plugin's Database provides, which FakeDatabase already implements.
function asDb(db: FakeDatabase): Database {
  return db as unknown as Database;
}

/** Point the album-list and per-album track mocks at one canned library. */
function serveLibrary(albums: NavidromeAlbum[], tracksByAlbumId: Record<string, NavidromeTrack[]>): void {
  mAllAlbums.mockResolvedValue(albums);
  mAlbumTracks.mockImplementation(async (_url, _user, _cred, albumId) => tracksByAlbumId[albumId] ?? []);
}

function db(): FakeDatabase {
  if (!holder.db) throw new Error("test db not initialized");
  return holder.db;
}

async function count(table: string, where = "", params: unknown[] = []): Promise<number> {
  const rows = await db().select<{ c: number }[]>(`SELECT COUNT(*) AS c FROM ${table} ${where}`, params);
  return rows[0]?.c ?? 0;
}

async function ids(sql: string, params: unknown[] = []): Promise<string[]> {
  const rows = await db().select<{ id: string }[]>(sql, params);
  return rows.map((r) => r.id);
}

type LovedReplace = { serverId: string; albumIds: string[]; trackIds: string[]; keptIds: string[] };

/** Stands in for the `replace_loved` Rust command (tested in library_write/loved.rs): writes only the difference. */
function replaceLovedStandIn(args: unknown): boolean {
  const { serverId, albumIds, trackIds, keptIds } = (args as { replace: LovedReplace }).replace;
  let changed = false;
  for (const [table, column, wanted] of [
    ["loved_albums", "album_id", albumIds],
    ["loved_tracks", "track_id", trackIds],
  ] as const) {
    const existing = (
      db()
        .raw.prepare(`SELECT ${column} AS id FROM ${table} WHERE ${column} >= ? AND ${column} < ?`)
        .all(`${serverId}:`, `${serverId};`) as { id: string }[]
    ).map((row) => row.id);
    for (const id of existing.filter((id) => !wanted.includes(id) && !keptIds.includes(id))) {
      db().raw.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(id);
      changed = true;
    }
    for (const id of new Set(wanted.filter((id) => !existing.includes(id) && !keptIds.includes(id)))) {
      db().raw.prepare(`INSERT OR IGNORE INTO ${table} (${column}) VALUES (?)`).run(id);
      changed = true;
    }
  }
  return changed;
}

beforeEach(async () => {
  resetTauriMocks();
  vi.clearAllMocks();
  holder.db = await createMigratedTestDb();
  onInvoke("replace_loved", replaceLovedStandIn);
  mStarred.mockResolvedValue({} as NavidromeStarred);
  mPlaylists.mockResolvedValue([]);
  mPlaylistTracks.mockResolvedValue([]);
  mExtensions.mockResolvedValue(undefined as never);
  // Most tests are about what the sync writes, not about how it decides to skip: an
  // unreadable scan status plus ids that still resolve is the "nothing to see here" setup.
  mScanStatus.mockRejectedValue(new Error("not an admin"));
  mSongExists.mockResolvedValue(true);
  serveLibrary([], {});
});

// ---------------------------------------------------------------------------
// purgeServer: the delete itself is one Rust transaction (library_write/server_purge.rs)
// ---------------------------------------------------------------------------

/** Seed one server's rows in the tables `purgeStrandedServers` looks through. */
function seedServerRows(d: FakeDatabase, serverId: string): void {
  const al = `${serverId}:al-1`;
  const tr = `${serverId}:tr-1`;
  d.raw.exec(`
    INSERT INTO albums (id, server_id, server_type, name, artist) VALUES ('${al}', '${serverId}', 'navidrome', 'A', 'Artist');
    INSERT INTO tracks (id, server_id, server_type, title, album_id) VALUES ('${tr}', '${serverId}', 'navidrome', 'T', '${al}');
    INSERT INTO artists (id, server_id, server_type, name) VALUES ('${serverId}-ar', '${serverId}', 'navidrome', 'Artist');
    INSERT INTO playlists (id, server_id, name) VALUES ('${serverId}:pl-1', '${serverId}', 'P');
    INSERT INTO pinned_albums (album_id, server_id, pinned_at) VALUES ('${al}', '${serverId}', 1);
    INSERT INTO recent_tracks (track_id, server_id, opened_at) VALUES ('${tr}', '${serverId}', 1);
  `);
}

function purgedServers(): string[] {
  return invokeArgs("purge_server").map((args) => (args as { serverId: string }).serverId);
}

describe("purgeServer", () => {
  it("removes the server and every per-server setting in one call", async () => {
    await purgeServer(SRV);
    expect(invokeArgs("purge_server")).toEqual([
      {
        serverId: SRV,
        settingsKeys: [
          `server.opensub_extensions.${SRV}`,
          `server.for_you_locked.${SRV}`,
          `server.track_pass_pending.${SRV}`,
        ],
      },
    ]);
  });
});

describe("purgeStrandedServers", () => {
  it("purges only the server the servers table no longer lists", async () => {
    seedServerRows(db(), SRV);
    db().raw.exec(
      `INSERT INTO servers (id, type, url, display_name, username) VALUES ('${OTHER}', 'navidrome', 'http://b', 'B', 'u')`,
    );
    seedServerRows(db(), OTHER);
    expect(await purgeStrandedServers(asDb(db()))).toEqual([SRV]);
    expect(purgedServers()).toEqual([SRV]);
  });

  it("finds a server stranded in tracks alone, after its albums already went", async () => {
    seedServerRows(db(), SRV);
    db().raw.exec(`DELETE FROM albums; DELETE FROM artists; DELETE FROM playlists; DELETE FROM pinned_albums;`);
    db().raw.exec(`DELETE FROM recent_tracks;`);
    expect(await purgeStrandedServers(asDb(db()))).toEqual([SRV]);
  });

  it("finds a server stranded only in its pins and recents", async () => {
    db().raw.exec(`
      INSERT INTO pinned_artists (server_id, artist_name, pinned_at) VALUES ('${SRV}', 'Artist', 1);
      INSERT INTO recent_artists (server_id, artist_name, opened_at) VALUES ('${OTHER}', 'Artist', 1);
    `);
    expect((await purgeStrandedServers(asDb(db()))).sort()).toEqual([SRV, OTHER].sort());
  });

  it("finds a server stranded only in its scrobble history", async () => {
    db().raw.exec(`INSERT INTO scrobble_history (track_id, timestamp) VALUES ('${SRV}:tr-1', 1)`);
    expect(await purgeStrandedServers(asDb(db()))).toEqual([SRV]);
    expect(purgedServers()).toEqual([SRV]);
  });

  it("purges nothing and reads once while every server is still registered", async () => {
    db().raw.exec(
      `INSERT INTO servers (id, type, url, display_name, username) VALUES ('${SRV}', 'navidrome', 'http://a', 'A', 'u')`,
    );
    seedServerRows(db(), SRV);
    db().executeCount = 0;
    db().selectCount = 0;
    expect(await purgeStrandedServers(asDb(db()))).toEqual([]);
    expect(invokeCount("purge_server")).toBe(0);
    expect(db().executeCount).toBe(0);
    expect(db().selectCount).toBe(1);
  });

  it("runs clean on an empty database", async () => {
    await expect(purgeStrandedServers(asDb(db()))).resolves.toEqual([]);
  });

  it("takes both of two stranded servers", async () => {
    seedServerRows(db(), SRV);
    seedServerRows(db(), OTHER);
    expect((await purgeStrandedServers(asDb(db()))).sort()).toEqual([SRV, OTHER].sort());
    expect(purgedServers().sort()).toEqual([SRV, OTHER].sort());
  });
});

// ---------------------------------------------------------------------------
// syncLibrary
// ---------------------------------------------------------------------------

describe("syncLibrary initial sync", () => {
  it("writes albums, tracks, artists and playlists on a first run", async () => {
    serveLibrary([album("al-1"), album("al-2", { artist: "Artist Two" })], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
      "al-2": [track("t3", "al-2")],
    });
    mPlaylists.mockResolvedValue([{ id: "pl-1", name: "Mix", songCount: 1 } as NavidromePlaylist]);
    mPlaylistTracks.mockResolvedValue([track("t1", "al-1")]);

    const result = await syncLibrary(server(), CRED);

    expect(await ids("SELECT id FROM albums ORDER BY id")).toEqual([`${SRV}:al-1`, `${SRV}:al-2`]);
    expect(await count("tracks")).toBe(3);
    expect(await count("tracks_fts")).toBe(3);
    const artists = await db().select<{ name: string; album_count: number }[]>(
      "SELECT name, album_count FROM artists ORDER BY name",
    );
    expect(artists).toEqual([
      { name: "Artist One", album_count: 1 },
      { name: "Artist Two", album_count: 1 },
    ]);
    expect(await count("playlists")).toBe(1);
    expect(await count("playlist_tracks")).toBe(1);
    expect(result).toMatchObject({ failedAlbums: 0, skippedAlbums: 0, prunedAlbums: 0, prunedTracks: 0 });
    expect(result.changed).toEqual({ albums: true, tracks: true, artists: true, loved: false, playlists: true });
  });

  it("writes a track_tags row only for tracks that carry a genre", async () => {
    serveLibrary([album("al-1")], {
      "al-1": [track("t1", "al-1", { genre: "Rock" }), track("t2", "al-1", { genre: "" })],
    });
    await syncLibrary(server(), CRED);
    const tags = await db().select<{ track_id: string }[]>("SELECT track_id FROM track_tags");
    expect(tags.map((r) => r.track_id)).toEqual([`${SRV}:t1`]);
  });

  it("resolves release_type from releaseTypes first, then releaseType, then null", async () => {
    serveLibrary(
      [
        album("al-1", { releaseTypes: ["ep", "album"] }),
        album("al-2", { releaseTypes: [], releaseType: "album" }),
        album("al-3"),
      ],
      {},
    );
    await syncLibrary(server(), CRED);
    const rows = await db().select<{ id: string; release_type: string | null }[]>(
      "SELECT id, release_type FROM albums ORDER BY id",
    );
    expect(rows.map((r) => r.release_type)).toEqual(["ep", "album", null]);
  });

  it("keeps the MusicBrainz release the files are tagged with, fills it in once tagged, drops a malformed one", async () => {
    const tagged = "0d1c6a4e-6f8b-4b7f-9a52-3c1e2f6b7a10";
    serveLibrary([album("al-1", { musicBrainzId: "" }), album("al-2")], {});
    await syncLibrary(server(), CRED);

    serveLibrary([album("al-1", { musicBrainzId: tagged }), album("al-2", { musicBrainzId: "../artist/x" })], {});
    await syncLibrary(server(), CRED);

    const rows = await db().select<{ mb_release_id: string | null }[]>("SELECT mb_release_id FROM albums ORDER BY id");
    expect(rows.map((r) => r.mb_release_id)).toEqual([tagged, null]);
  });

  it("keeps the release date the files are tagged with, to the day or month they name", async () => {
    serveLibrary(
      [
        album("al-1", { releaseDate: { year: 2026, month: 10, day: 30 } }),
        album("al-2", { releaseDate: { year: 2026, month: 3 } }),
        album("al-3", { releaseDate: { year: 2026 } }),
        album("al-4", { releaseDate: {} }),
        album("al-5"),
      ],
      {},
    );
    await syncLibrary(server(), CRED);
    const rows = await db().select<{ release_date: string | null }[]>("SELECT release_date FROM albums ORDER BY id");
    expect(rows.map((r) => r.release_date)).toEqual(["2026-10-30", "2026-03", "2026", null, null]);
  });

  it("keeps the original release date the files are tagged with, apart from the edition's", async () => {
    serveLibrary(
      [
        album("al-1", {
          releaseDate: { year: 2026, month: 5, day: 1 },
          originalReleaseDate: { year: 1959, month: 8, day: 17 },
        }),
        album("al-2", { originalReleaseDate: { year: 1959 } }),
        album("al-3", { originalReleaseDate: {} }),
        album("al-4"),
      ],
      {},
    );
    await syncLibrary(server(), CRED);
    const rows = await db().select<{ release_date: string | null; original_release_date: string | null }[]>(
      "SELECT release_date, original_release_date FROM albums ORDER BY id",
    );
    expect(rows).toEqual([
      { release_date: "2026-05-01", original_release_date: "1959-08-17" },
      { release_date: null, original_release_date: "1959" },
      { release_date: null, original_release_date: null },
      { release_date: null, original_release_date: null },
    ]);
  });

  it("passes a null alt_url to the fetches as undefined, not null", async () => {
    serveLibrary([album("al-1")], { "al-1": [] });
    await syncLibrary(server(), CRED);
    expect(mAllAlbums.mock.calls[0]?.[3]).toBeUndefined();
  });

  it("uses the credential it was handed rather than reading one", async () => {
    serveLibrary([album("al-1")], { "al-1": [] });
    await syncLibrary(server(), { type: "md5", token: "tok", salt: "sal" });
    expect(mAllAlbums.mock.calls[0]?.[2]).toEqual({ type: "md5", token: "tok", salt: "sal" });
    expect(invokeCount("get_credential")).toBe(0);
  });

  it("does not fail the sync when extension discovery rejects", async () => {
    mExtensions.mockRejectedValue(new Error("offline"));
    serveLibrary([album("al-1")], { "al-1": [] });
    await expect(syncLibrary(server(), CRED)).resolves.toBeDefined();
  });
});

describe("syncLibrary idempotence", () => {
  it("writes nothing at all on a second sync with unchanged data", async () => {
    serveLibrary([album("al-1"), album("al-2")], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
      "al-2": [track("t3", "al-2"), track("t4", "al-2")],
    });
    mPlaylists.mockResolvedValue([{ id: "pl-1", name: "Mix", songCount: 1 } as NavidromePlaylist]);
    mPlaylistTracks.mockResolvedValue([track("t1", "al-1")]);
    mStarred.mockResolvedValue({ song: [{ id: "t1" }], album: [{ id: "al-1" }] });

    await syncLibrary(server(), CRED);
    db().executeCount = 0;
    const second = await syncLibrary(server(), CRED);

    // Zero executes also proves scanForIssues and rebuildTagVocabCache stayed out: both are
    // whole-table sweeps gated on albumsChanged || tracksChanged.
    expect(db().executeCount).toBe(0);
    expect(second.changed).toEqual({ albums: false, tracks: false, artists: false, loved: false, playlists: false });
  });

  it("writes nothing on a second sync over unchanged release dates, and rewrites a changed original date", async () => {
    const dated = (original: number) =>
      album("al-1", { releaseDate: { year: 2026, month: 5 }, originalReleaseDate: { year: original } });
    serveLibrary([dated(1959)], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    db().executeCount = 0;
    expect((await syncLibrary(server(), CRED)).changed.albums).toBe(false);
    expect(db().executeCount).toBe(0);

    serveLibrary([dated(1958)], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    expect((await syncLibrary(server(), CRED)).changed.albums).toBe(true);
    const rows = await db().select<{ original_release_date: string }[]>("SELECT original_release_date FROM albums");
    expect(rows).toEqual([{ original_release_date: "1958" }]);
  });

  it("treats a SQLite integer year and an API string year as the same value", async () => {
    serveLibrary([album("al-1", { year: 2020 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    serveLibrary([album("al-1", { year: "2020" as unknown as number })], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
    });
    db().executeCount = 0;
    expect((await syncLibrary(server(), CRED)).changed.albums).toBe(false);
    expect(db().executeCount).toBe(0);
  });

  it("treats a stored null artist and an empty-string artist as the same value", async () => {
    serveLibrary([album("al-1", { artist: "" })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    db().raw.exec(`UPDATE albums SET artist = NULL WHERE id = '${SRV}:al-1'`);
    db().executeCount = 0;
    expect((await syncLibrary(server(), CRED)).changed.albums).toBe(false);
  });

  it("rewrites the album row when a compared column really moved", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    serveLibrary([album("al-1", { name: "Renamed" })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    const second = await syncLibrary(server(), CRED);
    expect(second.changed.albums).toBe(true);
    const rows = await db().select<{ name: string }[]>("SELECT name FROM albums");
    expect(rows[0]?.name).toBe("Renamed");
  });

  it("rebuilds the FTS row for a renamed album even when no track was fetched", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    serveLibrary([album("al-1", { name: "Renamed" })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    mAlbumTracks.mockClear();
    await syncLibrary(server(), CRED);
    // The skip heuristic held (no track fetch), but the FTS row carries the album name.
    expect(mAlbumTracks).not.toHaveBeenCalled();
    const fts = await db().select<{ album: string }[]>("SELECT album FROM tracks_fts LIMIT 1");
    expect(fts[0]?.album).toBe("Renamed");
  });

  it("indexes tracks an interrupted sync stored without their FTS rows", async () => {
    serveLibrary([album("al-1"), album("al-2", { songCount: 1 })], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
      "al-2": [track("t3", "al-2")],
    });
    await syncLibrary(server(), CRED);
    // What quitting mid-pass leaves: tracks stored, the FTS rebuild at the end never reached.
    await db().execute("DELETE FROM tracks_fts WHERE id IN (?, ?)", [`${SRV}:t1`, `${SRV}:t2`]);
    mAlbumTracks.mockClear();
    const select = vi.spyOn(db(), "select");

    await syncLibrary(server(), CRED);

    // Positive control for the probes below that assert this lookup is skipped.
    expect(select.mock.calls.filter(([sql]) => sql === UNINDEXED_ALBUMS_SQL)).toHaveLength(1);

    expect(mAlbumTracks).not.toHaveBeenCalled();
    expect(await ids("SELECT id FROM tracks_fts ORDER BY id")).toEqual([`${SRV}:t1`, `${SRV}:t2`, `${SRV}:t3`]);
  });

  it("indexes a renamed album's new name before the track pass starts", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);
    mAllAlbums.mockResolvedValue([album("al-1", { name: "Renamed" }), album("al-2")]);
    // The new album's fetch never returns, as if the app quit during the track pass.
    mAlbumTracks.mockImplementation(() => new Promise(() => {}));
    mAlbumTracks.mockClear();

    void syncLibrary(server(), CRED);

    await vi.waitFor(() => expect(mAlbumTracks).toHaveBeenCalled());
    const fts = await db().select<{ album: string }[]>("SELECT album FROM tracks_fts");
    expect(fts.map((row) => row.album)).toEqual(["Renamed"]);
  });

  it("does not read the FTS index for missing rows when its count matches the tracks", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);
    const select = vi.spyOn(db(), "select");

    await syncLibrary(server(), CRED);

    expect(select.mock.calls.filter(([sql]) => sql === UNINDEXED_ALBUMS_SQL)).toHaveLength(0);
  });

  it("does not rescan the index every sync for a track with no album row to index it under", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);
    db().raw.exec("PRAGMA foreign_keys = OFF");
    db()
      .raw.prepare("INSERT INTO tracks (id, server_id, server_type, album_id, title) VALUES (?, ?, ?, ?, ?)")
      .run(`${SRV}:orphan`, SRV, "navidrome", `${SRV}:gone`, "Orphan");
    const select = vi.spyOn(db(), "select");

    await syncLibrary(server(), CRED);

    expect(select.mock.calls.filter(([sql]) => sql === UNINDEXED_ALBUMS_SQL)).toHaveLength(0);
  });

  it("does not rebuild the artists table when only a non-artist column changed", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    serveLibrary([album("al-1", { name: "Renamed" })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    const second = await syncLibrary(server(), CRED);
    expect(second.changed.artists).toBe(false);
  });
});

describe("syncLibrary album prune", () => {
  async function seedTwoAlbums(): Promise<void> {
    serveLibrary([album("al-1"), album("al-2")], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
      "al-2": [track("t3", "al-2"), track("t4", "al-2")],
    });
    await syncLibrary(server(), CRED);
  }

  it("deletes an album the server no longer lists, with its tracks and derived rows", async () => {
    await seedTwoAlbums();
    db().raw.exec(`
      INSERT INTO loved_albums (album_id) VALUES ('${SRV}:al-2');
      INSERT INTO loved_tracks (track_id) VALUES ('${SRV}:t3');
      INSERT INTO album_genres (album_id, canonical_id, relation, name) VALUES ('${SRV}:al-2', 'rock', 'direct', 'Rock');
      INSERT INTO album_unresolved_genres (album_id, raw_value, source) VALUES ('${SRV}:al-2', 'weird', 'server');
      INSERT INTO lyrics (track_id, plain, source, fetched_at) VALUES ('${SRV}:t3', 'la', 'lrclib', '2026-01-01');
      INSERT INTO waveform_cache (track_id, peaks_json, created_at) VALUES ('${SRV}:t3', '[]', 1);
      INSERT INTO album_covers (album_id, data_url, cached_at) VALUES ('${SRV}:al-2', 'data:x', 1);
      INSERT INTO album_release_lookups (album_id, server_id, source, looked_up_name, status, checked_at) VALUES ('${SRV}:al-2', '${SRV}', 'deezer', 'A', 'none', 1);
      INSERT INTO album_discogs (album_id, server_id, looked_up_name, status, checked_at) VALUES ('${SRV}:al-2', '${SRV}', 'A', 'none', 1);
      INSERT INTO pinned_albums (album_id, server_id, pinned_at) VALUES ('${SRV}:al-2', '${SRV}', 1);
      INSERT INTO recent_albums (album_id, server_id, opened_at) VALUES ('${SRV}:al-2', '${SRV}', 1);
      INSERT INTO recent_tracks (track_id, server_id, opened_at) VALUES ('${SRV}:t3', '${SRV}', 1);
    `);

    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    const result = await syncLibrary(server(), CRED);

    expect(result.prunedAlbums).toBe(1);
    expect(await ids("SELECT id FROM albums")).toEqual([`${SRV}:al-1`]);
    expect(await count("tracks", "WHERE album_id = ?", [`${SRV}:al-2`])).toBe(0);
    expect(await count("tracks_fts", "WHERE id LIKE '%t3'")).toBe(0);
    const albumKeyed: [string, string][] = [
      ["loved_albums", "album_id"],
      ["album_genres", "album_id"],
      ["album_unresolved_genres", "album_id"],
      ["album_covers", "album_id"],
      ["album_release_lookups", "album_id"],
      ["album_discogs", "album_id"],
      ["pinned_albums", "album_id"],
      ["recent_albums", "album_id"],
    ];
    for (const [table, column] of albumKeyed) {
      expect({ table, rows: await count(table, `WHERE ${column} = '${SRV}:al-2'`) }).toEqual({ table, rows: 0 });
    }
    for (const table of ["loved_tracks", "lyrics", "waveform_cache", "recent_tracks"]) {
      expect({ table, rows: await count(table, `WHERE track_id = '${SRV}:t3'`) }).toEqual({ table, rows: 0 });
    }
    // Losing albums can drop an artist or move an album_count, so the derived table is dirty.
    expect(result.changed).toMatchObject({ albums: true, tracks: true, artists: true });
  });

  it("drops a pinned or recent artist once the server lists none of their albums", async () => {
    serveLibrary([album("al-1"), album("al-2", { artist: "Artist Two" })], {
      "al-1": [track("t1", "al-1")],
      "al-2": [track("t3", "al-2")],
    });
    await syncLibrary(server(), CRED);
    db().raw.exec(`
      INSERT INTO pinned_artists (server_id, artist_name, pinned_at) VALUES
        ('${SRV}', 'Artist One', 1), ('${SRV}', 'Artist Two', 1), ('${OTHER}', 'Artist Two', 1);
      INSERT INTO recent_artists (server_id, artist_name, opened_at) VALUES
        ('${SRV}', 'Artist One', 1), ('${SRV}', 'Artist Two', 1), ('${OTHER}', 'Artist Two', 1);
    `);

    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);

    const rows = await db().select<{ server_id: string; artist_name: string }[]>(
      "SELECT server_id, artist_name FROM pinned_artists ORDER BY server_id, artist_name",
    );
    expect(rows).toEqual([
      { server_id: SRV, artist_name: "Artist One" },
      { server_id: OTHER, artist_name: "Artist Two" },
    ]);
    expect(
      await db().select<{ server_id: string; artist_name: string }[]>(
        "SELECT server_id, artist_name FROM recent_artists ORDER BY server_id, artist_name",
      ),
    ).toEqual(rows);
  });

  it("keeps a pinned or recent artist who appears only on tracks when the artists are rebuilt", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1", { artist: "Guest Only" })] });
    await syncLibrary(server(), CRED);
    db().raw.exec(`
      INSERT INTO pinned_artists (server_id, artist_name, pinned_at) VALUES ('${SRV}', 'Guest Only', 1);
      INSERT INTO recent_artists (server_id, artist_name, opened_at) VALUES ('${SRV}', 'Guest Only', 1);
    `);

    serveLibrary([album("al-1"), album("al-2", { artist: "Artist Two" })], {
      "al-1": [track("t1", "al-1", { artist: "Guest Only" })],
      "al-2": [track("t3", "al-2")],
    });
    const result = await syncLibrary(server(), CRED);

    expect(result.changed.artists).toBe(true);
    expect([await count("pinned_artists"), await count("recent_artists")]).toEqual([1, 1]);
  });

  it("carries a pin to the album the server relists under a new id", async () => {
    await seedTwoAlbums();
    db().raw.exec(`INSERT INTO pinned_albums (album_id, server_id, pinned_at) VALUES ('${SRV}:al-2', '${SRV}', 7)`);

    serveLibrary([album("al-1"), album("al-2b", { name: "Album al-2" })], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
      "al-2b": [track("t3b", "al-2b"), track("t4b", "al-2b")],
    });
    await syncLibrary(server(), CRED);

    expect(await db().select("SELECT album_id, server_id, pinned_at FROM pinned_albums")).toEqual([
      { album_id: `${SRV}:al-2b`, server_id: SRV, pinned_at: 7 },
    ]);
  });

  it("carries an artist pin across a change in the name's capitalisation", async () => {
    serveLibrary([album("al-1", { artist: "The band" })], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);
    db().raw.exec(`INSERT INTO pinned_artists (server_id, artist_name, pinned_at) VALUES ('${SRV}', 'The band', 7)`);

    serveLibrary([album("al-1", { artist: "The Band" })], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);

    expect(await db().select("SELECT server_id, artist_name, pinned_at FROM pinned_artists")).toEqual([
      { server_id: SRV, artist_name: "The Band", pinned_at: 7 },
    ]);
  });

  it("keeps user-authored rows for a pruned album", async () => {
    await seedTwoAlbums();
    db().raw.exec(`
      INSERT INTO album_identity (album_id, mb_release_group_id) VALUES ('${SRV}:al-2', 'mbid');
      INSERT INTO album_user_genres (album_id, canonical_id, name) VALUES ('${SRV}:al-2', 'rock', 'Rock');
      INSERT INTO album_genre_exclusions (album_id, canonical_id) VALUES ('${SRV}:al-2', 'pop');
      INSERT INTO scrobble_queue (track_id, title, artist, timestamp) VALUES ('${SRV}:t3', 'T', 'A', 1);
      INSERT INTO scrobble_history (track_id, timestamp) VALUES ('${SRV}:t3', 1);
    `);
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    for (const table of [
      "album_identity",
      "album_user_genres",
      "album_genre_exclusions",
      "scrobble_queue",
      "scrobble_history",
    ]) {
      expect({ table, rows: await count(table) }).toEqual({ table, rows: 1 });
    }
  });

  it("refuses to prune when the server returns an empty album list", async () => {
    await seedTwoAlbums();
    serveLibrary([], {});
    const result = await syncLibrary(server(), CRED);
    expect(result.prunedAlbums).toBe(0);
    expect(await count("albums")).toBe(2);
    expect(await count("tracks")).toBe(4);
    expect(result.changed.albums).toBe(false);
  });

  it("never reaches the prune when the album list fetch threw", async () => {
    await seedTwoAlbums();
    // `fetchAllAlbums` throws on any failed page rather than returning a short list, so a
    // partial list can never be handed to the prune. The prune's safety depends on that.
    mAllAlbums.mockRejectedValue(new Error("getAlbumList2 returned 500"));
    db().executeCount = 0;
    await expect(syncLibrary(server(), CRED)).rejects.toThrow(/500/);
    expect(db().executeCount).toBe(0);
    expect(await count("albums")).toBe(2);
  });

  it("never treats another server's albums as stale", async () => {
    await seedTwoAlbums();
    db().raw.exec(
      `INSERT INTO albums (id, server_id, server_type, name) VALUES ('${OTHER}:al-9', '${OTHER}', 'navidrome', 'Other')`,
    );
    serveLibrary([album("al-1"), album("al-2")], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
      "al-2": [track("t3", "al-2"), track("t4", "al-2")],
    });
    const result = await syncLibrary(server(), CRED);
    expect(result.prunedAlbums).toBe(0);
    expect(await count("albums", "WHERE server_id = ?", [OTHER])).toBe(1);
  });

  it("scopes the artists rebuild to its own server", async () => {
    db().raw.exec(
      `INSERT INTO artists (id, server_id, server_type, name, album_count) VALUES ('x', '${OTHER}', 'navidrome', 'Other Artist', 4)`,
    );
    serveLibrary([album("al-1")], { "al-1": [] });
    await syncLibrary(server(), CRED);
    expect(await count("artists", "WHERE server_id = ?", [OTHER])).toBe(1);
  });

  it("excludes albums with no artist from the derived artists table", async () => {
    serveLibrary([album("al-1", { artist: "" }), album("al-2", { artist: "Real" })], {});
    await syncLibrary(server(), CRED);
    const rows = await db().select<{ name: string }[]>("SELECT name FROM artists");
    expect(rows.map((r) => r.name)).toEqual(["Real"]);
  });
});

describe("syncLibrary per-album track prune", () => {
  async function seedAlbumWithTracks(trackIds: string[]): Promise<void> {
    serveLibrary([album("al-1", { songCount: trackIds.length })], {
      "al-1": trackIds.map((id) => track(id, "al-1")),
    });
    await syncLibrary(server(), CRED);
  }

  it("removes tracks the album no longer contains, with their derived rows", async () => {
    await seedAlbumWithTracks(["t1", "t2", "t3"]);
    db().raw.exec(
      `INSERT INTO lyrics (track_id, plain, source, fetched_at) VALUES ('${SRV}:t3', 'la', 'lrclib', '2026-01-01')`,
    );

    serveLibrary([album("al-1", { songCount: 2, created: "2026-02-02T00:00:00Z" })], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
    });
    const result = await syncLibrary(server(), CRED);

    expect(result.prunedTracks).toBe(1);
    expect(await ids("SELECT id FROM tracks ORDER BY id")).toEqual([`${SRV}:t1`, `${SRV}:t2`]);
    expect(await count("lyrics")).toBe(0);
    expect(await count("track_tags", "WHERE track_id = ?", [`${SRV}:t3`])).toBe(0);
  });

  it("prunes nothing when the album fetch came back empty", async () => {
    await seedAlbumWithTracks(["t1", "t2", "t3"]);
    // An album that returned no tracks is far more likely a server hiccup than a genuinely
    // empty album, and `NOT IN ()` cannot be expressed anyway.
    serveLibrary([album("al-1", { songCount: 0, created: "2026-02-02T00:00:00Z" })], { "al-1": [] });
    const result = await syncLibrary(server(), CRED);
    expect(result.prunedTracks).toBe(0);
    expect(await count("tracks")).toBe(3);
  });

  // The bound-parameter ceiling either side of `SQLITE_MAX_VARIABLES - 1` is pinned in
  // `sync.pruneCeiling.test.ts`, which stubs the constant small - asserting that boundary
  // against the real 32000 costs ~5s per case for nothing the assertion reads.

  it("only queries for stale tracks on an album that already had rows", async () => {
    const seen: string[] = [];
    const realSelect = db().select.bind(db());
    db().select = (async (sql: string, params?: unknown[]) => {
      seen.push(sql);
      return realSelect(sql, params);
    }) as FakeDatabase["select"];

    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    // First sync: nothing to prune, so the round trip would be wasted once per album.
    expect(seen.filter((s) => /NOT IN/.test(s))).toHaveLength(0);

    seen.length = 0;
    serveLibrary([album("al-1", { created: "2026-02-02T00:00:00Z" })], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
    });
    await syncLibrary(server(), CRED);
    expect(seen.filter((s) => /NOT IN/.test(s))).toHaveLength(1);
  });
});

describe("syncLibrary track id remap", () => {
  /**
   * Stands in for the `remap_track_ids` Rust command. A reimplementation, not the real
   * statements: `src-tauri/src/library_write/track_remap.rs` owns those and its own tests pin the table
   * state, including the rollback this double cannot model. It exists so these tests can read
   * back a mirror that actually carried the rows.
   */
  function applyNativeRemap(remaps: { oldId: string; newId: string }[]): number {
    let moved = 0;
    for (const { oldId, newId } of remaps) {
      for (const { table, column } of remappedTrackIdTables()) {
        db().raw.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(newId, oldId);
      }
      moved += db().raw.prepare("UPDATE OR IGNORE tracks SET id = ? WHERE id = ?").run(newId, oldId).changes;
    }
    return moved;
  }

  function armRemap(): { calls: { oldId: string; newId: string }[][] } {
    const calls: { oldId: string; newId: string }[][] = [];
    onInvoke("remap_track_ids", (args) => {
      const { remaps } = args as { remaps: { oldId: string; newId: string }[] };
      calls.push(remaps);
      return applyNativeRemap(remaps);
    });
    return { calls };
  }

  async function seedOneTrack(): Promise<void> {
    serveLibrary([album("al-1", { songCount: 1 })], { "al-1": [track("t1", "al-1", { path: "/m/1.flac" })] });
    await syncLibrary(server(), CRED);
    db().raw.exec(`
      INSERT INTO lyrics (track_id, plain, source, fetched_at) VALUES ('${SRV}:t1', 'la', 'lrclib', '2026-01-01');
      INSERT INTO scrobble_history (track_id, timestamp) VALUES ('${SRV}:t1', 1);
      INSERT INTO waveform_cache (track_id, peaks_json, created_at) VALUES ('${SRV}:t1', '[]', 1);
    `);
  }

  /** The album row is byte-identical across an id rewrite, so only `created` moves the skip. */
  function serveRenamed(newTrackId: string, path = "/m/1.flac"): void {
    serveLibrary([album("al-1", { songCount: 1, created: "2026-02-02T00:00:00Z" })], {
      "al-1": [track(newTrackId, "al-1", { path })],
    });
  }

  it("carries the user's rows onto a track id the server rewrote", async () => {
    await seedOneTrack();
    armRemap();

    serveRenamed("t1-rewritten");
    const result = await syncLibrary(server(), CRED);

    expect(result.remappedTracks).toBe(1);
    expect(await ids("SELECT id FROM tracks")).toEqual([`${SRV}:t1-rewritten`]);
    for (const table of ["lyrics", "scrobble_history", "waveform_cache"]) {
      expect({ table, rows: await count(table, "WHERE track_id = ?", [`${SRV}:t1-rewritten`]) }).toEqual({
        table,
        rows: 1,
      });
    }
    // The old row was carried, not deleted and rewritten, so the prune finds nothing stale.
    expect(result.prunedTracks).toBe(0);
  });

  it("asks the native side once, with every renamed track of the album", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" }), track("t2", "al-1", { path: "/m/2.flac" })],
    });
    await syncLibrary(server(), CRED);
    const { calls } = armRemap();

    serveLibrary([album("al-1", { songCount: 2, created: "2026-02-02T00:00:00Z" })], {
      "al-1": [track("t1-new", "al-1", { path: "/m/1.flac" }), track("t2-new", "al-1", { path: "/m/2.flac" })],
    });
    await syncLibrary(server(), CRED);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      { oldId: `${SRV}:t1`, newId: `${SRV}:t1-new` },
      { oldId: `${SRV}:t2`, newId: `${SRV}:t2-new` },
    ]);
  });

  /** Stands in for `carry_track_rows`: keyed rows move, the old track row stays for the prune. */
  function armCarry(): { calls: { oldId: string; newId: string }[][] } {
    const calls: { oldId: string; newId: string }[][] = [];
    onInvoke("carry_track_rows", (args) => {
      const { remaps } = args as { remaps: { oldId: string; newId: string }[] };
      calls.push(remaps);
      for (const { oldId, newId } of remaps) {
        for (const { table, column } of remappedTrackIdTables()) {
          db().raw.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(newId, oldId);
        }
      }
      return remaps.length;
    });
    return { calls };
  }

  it("carries a track whose id and album both changed, when the old album is gone", async () => {
    await seedOneTrack();
    armRemap();
    const { calls } = armCarry();
    const heard: (readonly TrackIdRemap[])[] = [];
    const unsubscribe = subscribeTrackIdRemaps((remaps) => heard.push(remaps));

    serveLibrary([album("al-2", { songCount: 1 })], { "al-2": [track("t1-new", "al-2", { path: "/m/1.flac" })] });
    const result = await syncLibrary(server(), CRED);
    unsubscribe();

    expect(calls).toEqual([[{ oldId: `${SRV}:t1`, newId: `${SRV}:t1-new` }]]);
    expect(result.remappedTracks).toBe(1);
    expect(await ids("SELECT id FROM tracks")).toEqual([`${SRV}:t1-new`]);
    expect(await ids("SELECT track_id AS id FROM lyrics")).toEqual([`${SRV}:t1-new`]);
    expect(heard).toEqual([[{ oldId: `${SRV}:t1`, newId: `${SRV}:t1-new` }]]);
  });

  it("carries a track that moved to another listed album under a new id", async () => {
    serveLibrary([album("al-1", { songCount: 2 }), album("al-2", { songCount: 1 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" }), track("t2", "al-1", { path: "/m/2.flac" })],
      "al-2": [track("t3", "al-2", { path: "/m/3.flac" })],
    });
    await syncLibrary(server(), CRED);
    db().raw.exec(
      `INSERT INTO lyrics (track_id, plain, source, fetched_at) VALUES ('${SRV}:t2', 'la', 'lrclib', '2026-01-01')`,
    );
    armRemap();
    const { calls } = armCarry();

    serveLibrary([album("al-1", { songCount: 1 }), album("al-2", { songCount: 2 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" })],
      "al-2": [track("t3", "al-2", { path: "/m/3.flac" }), track("t2-new", "al-2", { path: "/m/2.flac" })],
    });
    await syncLibrary(server(), CRED);

    expect(calls).toEqual([[{ oldId: `${SRV}:t2`, newId: `${SRV}:t2-new` }]]);
    expect(await ids("SELECT id FROM tracks ORDER BY id")).toEqual([`${SRV}:t1`, `${SRV}:t2-new`, `${SRV}:t3`]);
    expect(await ids("SELECT track_id AS id FROM lyrics")).toEqual([`${SRV}:t2-new`]);
  });

  it("keeps a track that moved to a later album under the same id", async () => {
    serveLibrary([album("al-1", { songCount: 2 }), album("al-2", { songCount: 1 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" }), track("t2", "al-1", { path: "/m/2.flac" })],
      "al-2": [track("t3", "al-2", { path: "/m/3.flac" })],
    });
    await syncLibrary(server(), CRED);
    db().raw.exec(
      `INSERT INTO lyrics (track_id, plain, source, fetched_at) VALUES ('${SRV}:t2', 'la', 'lrclib', '2026-01-01')`,
    );

    serveLibrary([album("al-1", { songCount: 1 }), album("al-2", { songCount: 2 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" })],
      "al-2": [track("t3", "al-2", { path: "/m/3.flac" }), track("t2", "al-2", { path: "/m/2.flac" })],
    });
    const result = await syncLibrary(server(), CRED);

    expect(await ids("SELECT id FROM tracks ORDER BY id")).toEqual([`${SRV}:t1`, `${SRV}:t2`, `${SRV}:t3`]);
    expect(await ids(`SELECT album_id AS id FROM tracks WHERE id = '${SRV}:t2'`)).toEqual([`${SRV}:al-2`]);
    expect(await ids("SELECT track_id AS id FROM lyrics")).toEqual([`${SRV}:t2`]);
    expect(result.prunedTracks).toBe(0);
  });

  it("asks nothing across albums when no track changed both id and album", async () => {
    await seedOneTrack();
    const { calls } = armCarry();

    serveLibrary([album("al-1", { songCount: 2, created: "2026-02-02T00:00:00Z" })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" }), track("t9", "al-1", { path: "/m/9.flac" })],
    });
    await syncLibrary(server(), CRED);

    expect(calls).toEqual([]);
  });

  it("tells the player which tracks moved, so a queue holding the old ids still plays", async () => {
    await seedOneTrack();
    armRemap();
    const heard: (readonly TrackIdRemap[])[] = [];
    const unsubscribe = subscribeTrackIdRemaps((remaps) => heard.push(remaps));

    serveRenamed("t1-rewritten");
    await syncLibrary(server(), CRED);
    unsubscribe();

    expect(heard).toEqual([[{ oldId: `${SRV}:t1`, newId: `${SRV}:t1-rewritten` }]]);
  });

  it("never asks when every mirrored id still resolves", async () => {
    await seedOneTrack();
    const { calls } = armRemap();
    const heard: (readonly TrackIdRemap[])[] = [];
    const unsubscribe = subscribeTrackIdRemaps((remaps) => heard.push(remaps));

    serveLibrary([album("al-1", { songCount: 1, created: "2026-02-02T00:00:00Z" })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" })],
    });
    await syncLibrary(server(), CRED);
    unsubscribe();

    expect(calls).toHaveLength(0);
    expect(heard).toEqual([]);
    expect(invokeCount("remap_track_ids")).toBe(0);
  });

  it("leaves a genuinely deleted track to the prune", async () => {
    await seedOneTrack();
    const { calls } = armRemap();

    serveRenamed("t9", "/m/9.flac");
    const result = await syncLibrary(server(), CRED);

    expect(calls).toHaveLength(0);
    expect(result.remappedTracks).toBe(0);
    expect(result.prunedTracks).toBe(1);
    expect(await count("lyrics")).toBe(0);
  });

  it("leaves no search row behind under the id the server stopped using", async () => {
    await seedOneTrack();
    armRemap();

    serveRenamed("t1-rewritten");
    await syncLibrary(server(), CRED);

    // The track row was renamed, not deleted, so nothing else can ever reach the old FTS
    // row again: a search pool full of orphans joins back to no track at all.
    expect(await ids("SELECT id FROM tracks_fts ORDER BY id")).toEqual([`${SRV}:t1-rewritten`]);
  });

  it("keeps syncing when the native carry fails, leaving the rows to the prune", async () => {
    await seedOneTrack();
    onInvoke("remap_track_ids", () => {
      throw new Error("db locked");
    });

    serveRenamed("t1-rewritten");
    const result = await syncLibrary(server(), CRED);

    expect(result.remappedTracks).toBe(0);
    expect(result.prunedTracks).toBe(1);
    expect(await ids("SELECT id FROM tracks")).toEqual([`${SRV}:t1-rewritten`]);
  });
});

describe("clearSyncWatermark", () => {
  function seedServerRow(serverId: string): void {
    db().raw.exec(
      `INSERT INTO servers (id, type, url, display_name, username) VALUES ('${serverId}', 'navidrome', 'http://music.local', 'Music', 'user')`,
    );
  }

  it("forgets the server identity, so the next sync reads every album's tracks", async () => {
    seedServerRow(SRV);
    serveLibrary([album("al-1", { songCount: 1 })], { "al-1": [track("t1", "al-1", { path: "/m/1.flac" })] });
    mScanStatus.mockResolvedValue({ serverVersion: "0.64.0", lastScan: "2026-09-01T00:00:00Z", songCount: 1 });
    await syncLibrary(server(), CRED);
    expect(
      (
        await db().select<{ server_version: string | null }[]>("SELECT server_version FROM servers WHERE id = ?", [SRV])
      )[0]?.server_version,
    ).toBe("0.64.0");

    await clearSyncWatermark(asDb(db()), SRV);

    const [row] = await db().select<
      { last_scan_at: string | null; server_version: string | null; song_count: number | null }[]
    >("SELECT last_scan_at, server_version, song_count FROM servers WHERE id = ?", [SRV]);
    expect(row).toEqual({ last_scan_at: null, server_version: null, song_count: null });
  });

  it("leaves another server's watermark alone", async () => {
    seedServerRow(SRV);
    seedServerRow(OTHER);
    db().raw.exec(`UPDATE servers SET server_version = '0.63.0' WHERE id = '${OTHER}'`);

    await clearSyncWatermark(asDb(db()), SRV);

    const [row] = await db().select<{ server_version: string | null }[]>(
      "SELECT server_version FROM servers WHERE id = ?",
      [OTHER],
    );
    expect(row?.server_version).toBe("0.63.0");
  });

  it("forgets which albums the last pass read, for this server only", async () => {
    seedServerRow(SRV);
    serveLibrary([album("al-1", { songCount: 1 })], { "al-1": [track("t1", "al-1", { path: "/m/1.flac" })] });
    mScanStatus.mockResolvedValue({ serverVersion: "0.64.0", lastScan: "2026-09-01T00:00:00Z", songCount: 1 });
    await syncLibrary(server(), CRED);
    db().raw.exec(
      `INSERT INTO albums (id, server_id, server_type, name, tracks_read_scan) VALUES ('${OTHER}:al-9', '${OTHER}', 'navidrome', 'Other', 'kept')`,
    );

    await clearSyncWatermark(asDb(db()), SRV);

    const rows = await db().select<{ id: string; tracks_read_scan: string | null }[]>(
      "SELECT id, tracks_read_scan FROM albums ORDER BY id",
    );
    expect(rows).toEqual([
      { id: `${SRV}:al-1`, tracks_read_scan: null },
      { id: `${OTHER}:al-9`, tracks_read_scan: "kept" },
    ]);
  });
});

describe("syncLibrary forced track pass", () => {
  async function seedUnchangedLibrary(): Promise<void> {
    serveLibrary([album("al-1", { songCount: 1 })], { "al-1": [track("t1", "al-1", { path: "/m/1.flac" })] });
    await syncLibrary(server(), CRED);
    mAlbumTracks.mockClear();
  }

  it("reads every album again when the user asked for it, even with no scan status to compare", async () => {
    await seedUnchangedLibrary();

    const result = await syncLibrary(server(), CRED, undefined, { forceTrackPass: true });

    expect(result.skippedAlbums).toBe(0);
    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
  });

  it("still skips an unchanged album when nobody asked", async () => {
    await seedUnchangedLibrary();

    const result = await syncLibrary(server(), CRED);

    expect(result.skippedAlbums).toBe(1);
    expect(mAlbumTracks).not.toHaveBeenCalled();
  });

  it("spends no probe requests on a pass it is already going to make", async () => {
    await seedUnchangedLibrary();
    mSongExists.mockClear();

    await syncLibrary(server(), CRED, undefined, { forceTrackPass: true });

    expect(mSongExists).not.toHaveBeenCalled();
  });
});

describe("repairAlbumTrackIds", () => {
  function applyNativeRemap(remaps: { oldId: string; newId: string }[]): number {
    let moved = 0;
    for (const { oldId, newId } of remaps) {
      for (const { table, column } of remappedTrackIdTables()) {
        db().raw.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`).run(newId, oldId);
      }
      moved += db().raw.prepare("UPDATE OR IGNORE tracks SET id = ? WHERE id = ?").run(newId, oldId).changes;
    }
    return moved;
  }

  async function seedAlbum(): Promise<void> {
    serveLibrary([album("al-1", { songCount: 2 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" }), track("t2", "al-1", { path: "/m/2.flac" })],
    });
    await syncLibrary(server(), CRED);
    onInvoke("remap_track_ids", (args) =>
      applyNativeRemap((args as { remaps: { oldId: string; newId: string }[] }).remaps),
    );
  }

  it("re-resolves the album and reports which ids moved", async () => {
    await seedAlbum();
    db().raw.exec(
      `INSERT INTO lyrics (track_id, plain, source, fetched_at) VALUES ('${SRV}:t1', 'la', 'lrclib', '2026-01-01')`,
    );
    mAlbumTracks.mockResolvedValue([
      track("t1-new", "al-1", { path: "/m/1.flac" }),
      track("t2", "al-1", { path: "/m/2.flac" }),
    ]);

    const remaps = await repairAlbumTrackIds(server(), CRED, `${SRV}:al-1`);

    expect(remaps).toEqual([{ oldId: `${SRV}:t1`, newId: `${SRV}:t1-new` }]);
    expect(await ids("SELECT id FROM tracks ORDER BY id")).toEqual([`${SRV}:t1-new`, `${SRV}:t2`]);
    expect(await count("lyrics", "WHERE track_id = ?", [`${SRV}:t1-new`])).toBe(1);
  });

  it("keeps the repaired album searchable under its new ids", async () => {
    await seedAlbum();
    mAlbumTracks.mockResolvedValue([
      track("t1-new", "al-1", { path: "/m/1.flac" }),
      track("t2", "al-1", { path: "/m/2.flac" }),
    ]);

    await repairAlbumTrackIds(server(), CRED, `${SRV}:al-1`);

    expect(await ids("SELECT id FROM tracks_fts ORDER BY id")).toEqual([`${SRV}:t1-new`, `${SRV}:t2`]);
  });

  it("drops a track the album really lost, rather than leaving it unplayable", async () => {
    await seedAlbum();
    mAlbumTracks.mockResolvedValue([track("t2", "al-1", { path: "/m/2.flac" })]);

    const remaps = await repairAlbumTrackIds(server(), CRED, `${SRV}:al-1`);

    expect(remaps).toEqual([]);
    expect(await ids("SELECT id FROM tracks")).toEqual([`${SRV}:t2`]);
  });

  it("reports nothing and writes no remap when the album is already right", async () => {
    await seedAlbum();
    const before = invokeCount("remap_track_ids");
    mAlbumTracks.mockResolvedValue([
      track("t1", "al-1", { path: "/m/1.flac" }),
      track("t2", "al-1", { path: "/m/2.flac" }),
    ]);

    expect(await repairAlbumTrackIds(server(), CRED, `${SRV}:al-1`)).toEqual([]);
    expect(invokeCount("remap_track_ids")).toBe(before);
  });

  it("refuses to prune when the album fetch comes back empty", async () => {
    await seedAlbum();
    mAlbumTracks.mockResolvedValue([]);

    expect(await repairAlbumTrackIds(server(), CRED, `${SRV}:al-1`)).toEqual([]);
    expect(await count("tracks")).toBe(2);
  });
});

describe("syncLibrary track upsert", () => {
  it("keeps the enrichment stamp on a track the track pass rewrites", async () => {
    serveLibrary([album("al-1", { songCount: 1 })], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);
    db().raw.exec(`UPDATE tracks SET tags_enriched_at = 1700 WHERE id = '${SRV}:t1'`);

    serveLibrary([album("al-1", { songCount: 1, created: "2026-02-02T00:00:00Z" })], {
      "al-1": [track("t1", "al-1")],
    });
    await syncLibrary(server(), CRED);

    const rows = await db().select<{ tags_enriched_at: number | null }[]>(
      "SELECT tags_enriched_at FROM tracks WHERE id = ?",
      [`${SRV}:t1`],
    );
    expect(rows[0]?.tags_enriched_at).toBe(1700);
  });

  it("leaves no track needing enrichment after a second track pass over unchanged tracks", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1")],
    });
    await syncLibrary(server(), CRED);
    db().raw.exec(`UPDATE tracks SET tags_enriched_at = 1700 WHERE album_id = '${SRV}:al-1'`);

    // Every later sync that touches this album re-runs the track pass; each one that
    // clears the stamp costs a full Last.fm enrichment round for the whole album.
    for (const created of ["2026-02-02T00:00:00Z", "2026-03-03T00:00:00Z"]) {
      serveLibrary([album("al-1", { songCount: 2, created })], {
        "al-1": [track("t1", "al-1"), track("t2", "al-1")],
      });
      await syncLibrary(server(), CRED);
    }

    expect(await count("tracks", "WHERE tags_enriched_at IS NULL")).toBe(0);
  });

  it("still writes the server-owned columns the track pass fetched", async () => {
    serveLibrary([album("al-1", { songCount: 1 })], { "al-1": [track("t1", "al-1", { title: "Old" })] });
    await syncLibrary(server(), CRED);

    serveLibrary([album("al-1", { songCount: 1, created: "2026-02-02T00:00:00Z" })], {
      "al-1": [track("t1", "al-1", { title: "New", playCount: 7 })],
    });
    await syncLibrary(server(), CRED);

    const rows = await db().select<{ title: string; play_count: number }[]>(
      "SELECT title, play_count FROM tracks WHERE id = ?",
      [`${SRV}:t1`],
    );
    expect(rows[0]).toEqual({ title: "New", play_count: 7 });
  });

  it("mirrors the server's last-played stamp, which counts plays from every client", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], {
      "al-1": [track("t1", "al-1", { played: "2026-09-09T08:59:52Z", playCount: 4 }), track("t2", "al-1")],
    });
    await syncLibrary(server(), CRED);

    const rows = await db().select<{ id: string; played_at: string | null }[]>(
      "SELECT id, played_at FROM tracks ORDER BY id",
    );
    expect(rows).toEqual([
      { id: `${SRV}:t1`, played_at: "2026-09-09T08:59:52Z" },
      { id: `${SRV}:t2`, played_at: null },
    ]);
  });
});

describe("syncLibrary track-skip heuristic", () => {
  it("skips an album whose created stamp and track count both match", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    mAlbumTracks.mockClear();
    const second = await syncLibrary(server(), CRED);
    expect(mAlbumTracks).not.toHaveBeenCalled();
    expect(second.skippedAlbums).toBe(1);
  });

  it("re-fetches when the stored track count is one short of songCount", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    db().raw.exec(`DELETE FROM tracks WHERE id = '${SRV}:t2'`);
    mAlbumTracks.mockClear();
    const second = await syncLibrary(server(), CRED);
    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
    expect(second.skippedAlbums).toBe(0);
  });

  it("does not wedge into re-fetching forever after a server-side track deletion", async () => {
    // The bug this pins: without the per-album prune the stored count stays permanently above
    // songCount, the skip test can never match again, and the album is re-fetched on every
    // sync forever, dragging the FTS rebuild and the tag scans with it.
    serveLibrary([album("al-1", { songCount: 3 })], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1"), track("t3", "al-1")],
    });
    await syncLibrary(server(), CRED);

    const shrunk = album("al-1", { songCount: 2, created: "2026-02-02T00:00:00Z" });
    serveLibrary([shrunk], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    const second = await syncLibrary(server(), CRED);
    expect(second.prunedTracks).toBe(1);

    mAlbumTracks.mockClear();
    const third = await syncLibrary(server(), CRED);
    expect(mAlbumTracks).not.toHaveBeenCalled();
    expect(third.skippedAlbums).toBe(1);
  });

  it("never skips an album whose stored created stamp is null", async () => {
    serveLibrary([album("al-1", { created: undefined })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    mAlbumTracks.mockClear();
    await syncLibrary(server(), CRED);
    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
  });

  it("skips on the created stamp alone when the server omits songCount", async () => {
    serveLibrary([album("al-1", { songCount: undefined })], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);
    db().raw.exec(`DELETE FROM tracks WHERE id = '${SRV}:t1'`);
    mAlbumTracks.mockClear();
    const second = await syncLibrary(server(), CRED);
    // No songCount means no count comparison is possible, so a track deletion goes unnoticed
    // until the album's `created` stamp moves.
    expect(mAlbumTracks).not.toHaveBeenCalled();
    expect(second.skippedAlbums).toBe(1);
  });
});

describe("syncLibrary skip evidence", () => {
  /** The `servers` row every real sync has, and the watermark columns hang off. */
  function seedServerRow(): void {
    db().raw.exec(
      `INSERT INTO servers (id, type, url, display_name, username) VALUES ('${SRV}', 'navidrome', 'http://music.local', 'Music', 'user')`,
    );
  }

  async function storedWatermark(): Promise<
    | {
        last_scan_at: string | null;
        server_version: string | null;
        song_count: number | null;
      }
    | undefined
  > {
    const rows = await db().select<
      { last_scan_at: string | null; server_version: string | null; song_count: number | null }[]
    >("SELECT last_scan_at, server_version, song_count FROM servers WHERE id = ?", [SRV]);
    return rows[0];
  }

  const STATUS = { lastScan: "2026-09-13T03:00:26Z", songCount: 2, serverVersion: "0.64.0" };

  it("checks three mirrored ids against the server before trusting the skip", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);

    mSongExists.mockClear();
    mAlbumTracks.mockClear();
    db().executeCount = 0;
    const second = await syncLibrary(server(), CRED);

    // Two tracks in the mirror, so the sample is short of the three it asked for.
    expect(mSongExists).toHaveBeenCalledTimes(2);
    expect(mAlbumTracks).not.toHaveBeenCalled();
    expect(second.skippedAlbums).toBe(1);
    // The probe is three reads and no writes: an idle sync stays at zero.
    expect(db().executeCount).toBe(0);
  });

  it("samples no more than three ids however large the mirror is", async () => {
    serveLibrary([album("al-1", { songCount: 5 })], {
      "al-1": ["t1", "t2", "t3", "t4", "t5"].map((id) => track(id, "al-1")),
    });
    await syncLibrary(server(), CRED);
    mSongExists.mockClear();
    await syncLibrary(server(), CRED);
    expect(mSongExists).toHaveBeenCalledTimes(3);
  });

  it("runs every album's track pass when one sampled id is gone from the server", async () => {
    // Navidrome 0.64 rewrote track ids while leaving album rows byte-identical, so the
    // per-album skip matched for the whole library and the mirror could never heal.
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);

    mSongExists.mockResolvedValueOnce(false);
    serveLibrary([album("al-1", { songCount: 2 })], {
      "al-1": [track("new1", "al-1"), track("new2", "al-1")],
    });
    mAlbumTracks.mockClear();
    const second = await syncLibrary(server(), CRED);

    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
    expect(second.skippedAlbums).toBe(0);
    expect(await ids("SELECT id FROM tracks ORDER BY id")).toEqual([`${SRV}:new1`, `${SRV}:new2`]);
  });

  it("keeps skipping when the probe itself could not reach the server", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);

    // A transport failure says nothing about the id. Reading it as a miss would turn every
    // offline moment into a full pass over the whole library.
    mSongExists.mockResolvedValue(null);
    mAlbumTracks.mockClear();
    const second = await syncLibrary(server(), CRED);
    expect(mAlbumTracks).not.toHaveBeenCalled();
    expect(second.skippedAlbums).toBe(1);
  });

  it("probes nothing on a first sync, when there is no mirrored id to probe", async () => {
    serveLibrary([album("al-1", { songCount: 1 })], { "al-1": [track("t1", "al-1")] });
    await syncLibrary(server(), CRED);
    expect(mSongExists).not.toHaveBeenCalled();
  });

  it("writes nothing on an idle sync whose scan status is unchanged", async () => {
    seedServerRow();
    mScanStatus.mockResolvedValue(STATUS);
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    expect(await storedWatermark()).toEqual({
      last_scan_at: STATUS.lastScan,
      server_version: STATUS.serverVersion,
      song_count: STATUS.songCount,
    });

    db().executeCount = 0;
    const second = await syncLibrary(server(), CRED);
    expect(db().executeCount).toBe(0);
    expect(second.skippedAlbums).toBe(1);
  });

  it("runs every track pass on a server version bump, with album rows byte-identical", async () => {
    seedServerRow();
    mScanStatus.mockResolvedValue(STATUS);
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);

    mScanStatus.mockResolvedValue({ ...STATUS, serverVersion: "0.65.0" });
    mAlbumTracks.mockClear();
    mSongExists.mockClear();
    const second = await syncLibrary(server(), CRED);

    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
    expect(second.skippedAlbums).toBe(0);
    // A pass that is already forced has nothing left to learn from the probe.
    expect(mSongExists).not.toHaveBeenCalled();
    expect((await storedWatermark())?.server_version).toBe("0.65.0");
  });

  it("runs every track pass when the scan stamp moved and the album rows did not", async () => {
    seedServerRow();
    mScanStatus.mockResolvedValue(STATUS);
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);

    mScanStatus.mockResolvedValue({ ...STATUS, lastScan: "2026-09-14T03:00:00Z" });
    mAlbumTracks.mockClear();
    expect((await syncLibrary(server(), CRED)).skippedAlbums).toBe(0);
    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
  });

  it("forces a track pass for a library mirrored before the watermark existed", async () => {
    // The upgrade path: rows written by an older build carry no watermark at all, which is
    // the state every install hit by the id migration is in.
    seedServerRow();
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    expect((await storedWatermark())?.server_version).toBeNull();

    mScanStatus.mockResolvedValue(STATUS);
    mAlbumTracks.mockClear();
    expect((await syncLibrary(server(), CRED)).skippedAlbums).toBe(0);
    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
  });

  describe("an interrupted track pass", () => {
    const LIBRARY = Array.from({ length: 10 }, (_, i) => album(`al-${i}`, { songCount: 1 }));

    /** A pass under STATUS that reads three albums and then hits the failure limit. */
    async function interruptedPass(): Promise<void> {
      seedServerRow();
      mScanStatus.mockResolvedValue(STATUS);
      mAllAlbums.mockResolvedValue(LIBRARY);
      let call = 0;
      mAlbumTracks.mockImplementation(async (_u, _n, _c, albumId) => {
        if (++call > 3) throw new Error("timed out");
        return [track(`t-${albumId}`, albumId)];
      });
      expect((await syncLibrary(server(), CRED)).albumTracksIncomplete).toBe(true);
      mAlbumTracks.mockReset();
      mAlbumTracks.mockImplementation(async (_u, _n, _c, albumId) => [track(`t-${albumId}`, albumId)]);
    }

    it("picks up where it stopped instead of starting over", async () => {
      await interruptedPass();

      const second = await syncLibrary(server(), CRED);

      expect(mAlbumTracks).toHaveBeenCalledTimes(7);
      expect(second.skippedAlbums).toBe(3);
      // The resumed half completes the pass, so the watermark may finally move.
      expect((await storedWatermark())?.last_scan_at).toBe(STATUS.lastScan);
    });

    it("writes each album's progress in one statement per pass, not one per album", async () => {
      await interruptedPass();
      const writesBefore = db().queryLog.length;

      await syncLibrary(server(), CRED);

      const progressWrites = db()
        .queryLog.slice(writesBefore)
        .filter((q) => q.kind === "execute" && q.sql.includes("tracks_read_scan"));
      expect(progressWrites.length).toBe(1);
    });

    it("starts over when the server identity moved since the interruption", async () => {
      await interruptedPass();
      mScanStatus.mockResolvedValue({ ...STATUS, lastScan: "2026-09-14T03:00:00Z" });

      await syncLibrary(server(), CRED);

      expect(mAlbumTracks).toHaveBeenCalledTimes(10);
    });

    it("still reads every album when the user asks for a resync", async () => {
      await interruptedPass();

      await syncLibrary(server(), CRED, undefined, { forceTrackPass: true });

      expect(mAlbumTracks).toHaveBeenCalledTimes(10);
    });

    it("repeats an interrupted resync over the albums it never reached", async () => {
      await interruptedPass();
      await syncLibrary(server(), CRED);

      // The forced sync forgets the watermark itself: a separate clear before it could land
      // while another sync ran, which then wrote the watermark back and lost the resync.
      let call = 0;
      mAlbumTracks.mockReset();
      mAlbumTracks.mockImplementation(async (_u, _n, _c, albumId) => {
        if (++call > 3) throw new Error("timed out");
        return [track(`t-${albumId}`, albumId)];
      });
      expect((await syncLibrary(server(), CRED, undefined, { forceTrackPass: true })).albumTracksIncomplete).toBe(true);
      mAlbumTracks.mockReset();
      mAlbumTracks.mockImplementation(async (_u, _n, _c, albumId) => [track(`t-${albumId}`, albumId)]);

      // Stamps from the pass before the resync must not pass for the resync's own progress.
      await syncLibrary(server(), CRED);

      expect(mAlbumTracks).toHaveBeenCalledTimes(7);
    });

    it("finishes an id-probe pass that stopped early without a scan status, whatever the next probe hits", async () => {
      // A non-admin user: no scan status, so only the probe of three random ids can force a pass.
      mScanStatus.mockRejectedValue(new Error("not an admin"));
      mAllAlbums.mockResolvedValue(LIBRARY);
      mAlbumTracks.mockImplementation(async (_u, _n, _c, albumId) => [track(`t-${albumId}`, albumId)]);
      await syncLibrary(server(), CRED);
      mSongExists.mockResolvedValue(false);
      let call = 0;
      mAlbumTracks.mockReset();
      mAlbumTracks.mockImplementation(async (_u, _n, _c, albumId) => {
        if (++call > 3) throw new Error("timed out");
        return [track(`t-${albumId}`, albumId)];
      });
      expect((await syncLibrary(server(), CRED)).albumTracksIncomplete).toBe(true);
      mSongExists.mockResolvedValue(true);
      mAlbumTracks.mockReset();
      mAlbumTracks.mockImplementation(async (_u, _n, _c, albumId) => [track(`t-${albumId}`, albumId)]);

      await syncLibrary(server(), CRED);
      expect(mAlbumTracks).toHaveBeenCalledTimes(10);

      mAlbumTracks.mockClear();
      await syncLibrary(server(), CRED);
      expect(mAlbumTracks).not.toHaveBeenCalled();
    });

    it("forgets a finished track pass even when a later stage of the same sync fails", async () => {
      mScanStatus.mockRejectedValue(new Error("not an admin"));
      mAllAlbums.mockResolvedValue(LIBRARY);
      mAlbumTracks.mockImplementation(async (_u, _n, _c, albumId) => [track(`t-${albumId}`, albumId)]);
      await syncLibrary(server(), CRED);
      mSongExists.mockResolvedValue(false);
      onInvoke("replace_loved", () => {
        throw new Error("database is locked");
      });
      await expect(syncLibrary(server(), CRED)).rejects.toThrow("database is locked");
      mSongExists.mockResolvedValue(true);
      onInvoke("replace_loved", replaceLovedStandIn);
      mAlbumTracks.mockClear();

      await syncLibrary(server(), CRED);

      expect(mAlbumTracks).not.toHaveBeenCalled();
    });

    it("does not let progress stand in for the id probe after a completed pass", async () => {
      await interruptedPass();
      await syncLibrary(server(), CRED);
      mAlbumTracks.mockClear();

      // Same identity, every album carries its stamp, and the ids still stopped resolving:
      // the stamp says when an album was read, not that the ids read then are still good.
      mSongExists.mockResolvedValue(false);
      await syncLibrary(server(), CRED);

      expect(mAlbumTracks).toHaveBeenCalledTimes(10);
    });
  });

  it("keeps the stored watermark when the scan status cannot be read", async () => {
    seedServerRow();
    mScanStatus.mockResolvedValue(STATUS);
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);

    mScanStatus.mockRejectedValue(new Error("not an admin"));
    await syncLibrary(server(), CRED);
    expect(await storedWatermark()).toEqual({
      last_scan_at: STATUS.lastScan,
      server_version: STATUS.serverVersion,
      song_count: STATUS.songCount,
    });
  });

  it("does not move the watermark on a pass that lost an album to a failure", async () => {
    seedServerRow();
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);

    // Storing it here would tell the next sync this album was read when it was not, and the
    // evidence that it still needs reading is exactly what the watermark would have erased.
    mScanStatus.mockResolvedValue(STATUS);
    mAlbumTracks.mockRejectedValue(new Error("offline"));
    const second = await syncLibrary(server(), CRED);
    expect(second.failedAlbums).toBe(1);
    expect((await storedWatermark())?.server_version).toBeNull();
  });
});

describe("syncLibrary album track failures", () => {
  function libraryOf(n: number): NavidromeAlbum[] {
    return Array.from({ length: n }, (_, i) => album(`al-${i}`, { songCount: 1 }));
  }

  it("gives up on the album pass after five consecutive failures", async () => {
    mAllAlbums.mockResolvedValue(libraryOf(10));
    mAlbumTracks.mockRejectedValue(new Error("timeout"));
    const result = await syncLibrary(server(), CRED);
    expect(mAlbumTracks).toHaveBeenCalledTimes(5);
    expect(result.failedAlbums).toBe(5);
    expect(result.albumTracksIncomplete).toBe(true);
  });

  it("stops on an open breaker without counting its refusals as album failures", async () => {
    mAllAlbums.mockResolvedValue(libraryOf(10));
    let call = 0;
    mAlbumTracks.mockImplementation(async () => {
      call++;
      if (call <= 2) throw new Error("getAlbum failed after 3 attempts: timed out after 12000ms");
      throw new TransportStalledError("getAlbum not attempted: Requests to x are timing out.");
    });
    const result = await syncLibrary(server(), CRED);
    // The refusal costs no time and names no album, so one is enough to stop, and it is
    // not the fifth failure that would have blamed three albums the server never saw.
    expect(mAlbumTracks).toHaveBeenCalledTimes(3);
    expect(result.failedAlbums).toBe(2);
    expect(result.albumTracksIncomplete).toBe(true);
  });

  it("keeps going after four consecutive failures", async () => {
    mAllAlbums.mockResolvedValue(libraryOf(10));
    let call = 0;
    mAlbumTracks.mockImplementation(async () => {
      call++;
      if (call <= 4) throw new Error("timeout");
      return [track(`t${call}`, `al-${call}`)];
    });
    const result = await syncLibrary(server(), CRED);
    expect(mAlbumTracks).toHaveBeenCalledTimes(10);
    expect(result.failedAlbums).toBe(4);
    expect(result.albumTracksIncomplete).toBe(false);
  });

  it("resets the failure run on any success, so scattered failures never trip the limit", async () => {
    mAllAlbums.mockResolvedValue(libraryOf(8));
    const outcomes = [false, false, true, false, false, false, false, true];
    let call = 0;
    mAlbumTracks.mockImplementation(async () => {
      const ok = outcomes[call++];
      if (!ok) throw new Error("timeout");
      return [track(`t${call}`, `al-${call}`)];
    });
    const result = await syncLibrary(server(), CRED);
    // Six failures total, never five in a row: a naive `failedAlbums >= 5` breaks here.
    expect(result.failedAlbums).toBe(6);
    expect(result.albumTracksIncomplete).toBe(false);
    expect(mAlbumTracks).toHaveBeenCalledTimes(8);
  });

  it("leaves an album's existing tracks alone when its fetch fails", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    serveLibrary([album("al-1", { songCount: 2, created: "2026-02-02T00:00:00Z" })], {});
    mAlbumTracks.mockRejectedValue(new Error("timeout"));
    const second = await syncLibrary(server(), CRED);
    expect(second.failedAlbums).toBe(1);
    expect(await count("tracks")).toBe(2);
  });

  it("reports progress against the number of albums that actually need tracks", async () => {
    mAllAlbums.mockResolvedValue(libraryOf(3));
    mAlbumTracks.mockResolvedValue([]);
    const progress: { done: number; total: number }[] = [];
    await syncLibrary(server(), CRED, (p) => progress.push(p));
    expect(progress[0]).toEqual({ done: 0, total: 3 });
    expect(progress[1]).toEqual({ done: 1, total: 3 });
  });

  it("runs without a progress callback", async () => {
    mAllAlbums.mockResolvedValue(libraryOf(2));
    mAlbumTracks.mockResolvedValue([]);
    await expect(syncLibrary(server(), CRED)).resolves.toBeDefined();
  });
});

describe("syncLibrary album progress reporting", () => {
  function libraryOf(n: number): NavidromeAlbum[] {
    return Array.from({ length: n }, (_, i) => album(`al-${i}`, { songCount: 1 }));
  }

  /** Every tick one run emits, in order. */
  async function ticksFor(albums: NavidromeAlbum[]): Promise<SyncProgress[]> {
    mAllAlbums.mockResolvedValue(albums);
    const ticks: SyncProgress[] = [];
    await syncLibrary(server(), CRED, (p) => ticks.push(p));
    return ticks;
  }

  it("finishes on the total rather than the last multiple of the notify interval", async () => {
    mAlbumTracks.mockResolvedValue([]);
    const ticks = await ticksFor(libraryOf(3));
    expect(ticks[ticks.length - 1]).toEqual({ done: 3, total: 3 });
  });

  it("leaves the bar short of the total when the album pass gives up early", async () => {
    mAlbumTracks.mockRejectedValue(new Error("timeout"));
    const ticks = await ticksFor(libraryOf(6));
    // Five attempts then the consecutive-failure break: a bar stuck at 5/6 is the
    // signal `albumTracksIncomplete` carries, so it must not be rounded up to 6.
    expect(ticks[ticks.length - 1]).toEqual({ done: 5, total: 6 });
  });

  it("says the pass has started when the album rows are unchanged and only tracks are missing", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    await db().execute("DELETE FROM tracks WHERE id = ?", [`${SRV}:t2`]);

    mAlbumTracks.mockResolvedValue([track("t1", "al-1"), track("t2", "al-1")]);
    const ticks = await ticksFor([album("al-1", { songCount: 2 })]);
    expect(ticks[0]).toEqual({ done: 0, total: 1 });
  });

  it("does not repeat the last interval tick when the album count divides evenly", async () => {
    mAlbumTracks.mockResolvedValue([]);
    const ticks = await ticksFor(libraryOf(25));
    // Start, the first fetch, and the 25th: the final report is the 25th itself.
    expect(ticks).toEqual([
      { done: 0, total: 25 },
      { done: 1, total: 25 },
      { done: 25, total: 25 },
    ]);
  });
});

describe("syncLibrary loved stage", () => {
  it("shows server hearts on a first sync before any album's tracks are read", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    mStarred.mockResolvedValue({ song: [{ id: "t1" }], album: [{ id: "al-1" }] });
    const onLovedWritten = vi.fn();
    let heartsAtFirstTrackRead: string[] | null = null;
    mAlbumTracks.mockImplementation(async () => {
      expect(onLovedWritten).toHaveBeenCalledTimes(1);
      heartsAtFirstTrackRead = await ids("SELECT track_id AS id FROM loved_tracks");
      return [track("t1", "al-1")];
    });

    const result = await syncLibrary(server(), CRED, undefined, { onLovedWritten });

    expect(heartsAtFirstTrackRead).toEqual([`${SRV}:t1`]);
    expect(result.failedAlbums).toBe(0);
    // Reported at the end too, since albums of loved tracks are only known once the tracks are stored.
    expect(result.changed.loved).toBe(true);
  });

  it("still gets the hearts at the end when the early read on a first sync fails", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    mStarred.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ song: [{ id: "t1" }] });

    const result = await syncLibrary(server(), CRED);

    expect(result.skippedStages).toEqual([]);
    expect(await ids("SELECT track_id AS id FROM loved_tracks")).toEqual([`${SRV}:t1`]);
  });

  it("finishes a first sync when checking for stored hearts fails", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    mStarred.mockResolvedValue({ song: [{ id: "t1" }] });
    const select = db().select.bind(db());
    vi.spyOn(db(), "select").mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes("hasHearts")) throw new Error("database is locked");
      return select(sql, params) as never;
    });

    await syncLibrary(server(), CRED);

    expect(await ids("SELECT track_id AS id FROM loved_tracks")).toEqual([`${SRV}:t1`]);
  });

  it("keeps stored hearts in place until the track pass is done", async () => {
    // After a server rewrote its ids, the starred list names tracks the pass has yet to carry over.
    db().raw.exec(`INSERT INTO loved_tracks (track_id) VALUES ('${SRV}:old')`);
    serveLibrary([album("al-1")], {});
    mStarred.mockResolvedValue({ song: [{ id: "new" }] });
    mAlbumTracks.mockImplementation(async () => {
      expect(mStarred).not.toHaveBeenCalled();
      return [track("new", "al-1")];
    });

    const result = await syncLibrary(server(), CRED);

    expect(result.failedAlbums).toBe(0);
    expect(await ids("SELECT track_id AS id FROM loved_tracks")).toEqual([`${SRV}:new`]);
  });

  it("reaches equality again on a starred id with no local track row", async () => {
    // The write inserts every starred id the server reported; a read scoped by a join to
    // tracks could never see the orphan, so the counts never matched and both loved tables
    // were rewritten on every 5-minute tick forever.
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    mStarred.mockResolvedValue({ song: [{ id: "t1" }, { id: "gone" }], album: [] });
    await syncLibrary(server(), CRED);
    expect(await count("loved_tracks")).toBe(2);

    const second = await syncLibrary(server(), CRED);
    expect(second.changed.loved).toBe(false);
    db().executeCount = 0;
    const third = await syncLibrary(server(), CRED);
    expect(third.changed.loved).toBe(false);
    expect(db().executeCount).toBe(0);
  });

  it("rewrites loved state when the server's starred set really moved", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    mStarred.mockResolvedValue({ song: [{ id: "t1" }] });
    await syncLibrary(server(), CRED);
    mStarred.mockResolvedValue({ song: [{ id: "t2" }] });
    const second = await syncLibrary(server(), CRED);
    expect(second.changed.loved).toBe(true);
    expect(await ids("SELECT track_id AS id FROM loved_tracks")).toEqual([`${SRV}:t2`]);
  });

  it("detects an equal-sized but disjoint starred set", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    mStarred.mockResolvedValue({ album: [{ id: "al-1" }] });
    await syncLibrary(server(), CRED);
    mStarred.mockResolvedValue({ album: [{ id: "al-9" }] });
    const second = await syncLibrary(server(), CRED);
    expect(second.changed.loved).toBe(true);
    expect(await ids("SELECT album_id AS id FROM loved_albums")).toEqual([`${SRV}:al-9`]);
  });

  it("does not delete another server's loved rows", async () => {
    db().raw.exec(`INSERT INTO loved_tracks (track_id) VALUES ('${OTHER}:t9')`);
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    mStarred.mockResolvedValue({ song: [{ id: "t1" }] });
    await syncLibrary(server(), CRED);
    expect(await count("loved_tracks", "WHERE track_id = ?", [`${OTHER}:t9`])).toBe(1);
  });

  it("does not delete a sibling server whose id differs only at a LIKE wildcard", async () => {
    // `srv_a` and `srv-a` differ only where the underscore sits, and `_` is a single-character
    // wildcard, so an unescaped `<id>:%` prefix matches both. The loved DELETEs are scoped by
    // exactly that prefix, so the sibling's user-authored rows were the thing destroyed.
    const WILD = "srv_a";
    db().raw.exec(`INSERT INTO loved_tracks (track_id) VALUES ('srv-a:t9')`);
    db().raw.exec(`INSERT INTO loved_albums (album_id) VALUES ('srv-a:al-9')`);
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    mStarred.mockResolvedValue({ song: [{ id: "t1" }], album: [] });

    await syncLibrary(server(WILD), CRED);

    expect(await count("loved_tracks", "WHERE track_id = ?", ["srv-a:t9"])).toBe(1);
    expect(await count("loved_albums", "WHERE album_id = ?", ["srv-a:al-9"])).toBe(1);
    // Positive control: the wildcard server's own row was still written, so the assertions
    // above are not passing against a sync that did nothing.
    expect(await count("loved_tracks", "WHERE track_id = ?", [`${WILD}:t1`])).toBe(1);
  });

  it("keeps a heart toggled while the starred list was being fetched", async () => {
    db().raw.exec(`INSERT INTO loved_tracks (track_id) VALUES ('${SRV}:t1')`);
    mStarred.mockImplementation(async () => {
      noteLoveWrite(`${SRV}:t2`);
      db().raw.exec(`INSERT INTO loved_tracks (track_id) VALUES ('${SRV}:t2')`);
      return { song: [{ id: "t1" }] };
    });
    await syncLibrary(server(), CRED);
    expect(await ids("SELECT track_id AS id FROM loved_tracks ORDER BY track_id")).toEqual([`${SRV}:t1`, `${SRV}:t2`]);
  });

  it("keeps stored loved state and reports the stage when the starred fetch fails", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    mStarred.mockResolvedValue({ song: [{ id: "t1" }] });
    await syncLibrary(server(), CRED);

    mStarred.mockRejectedValue(new Error("offline"));
    const second = await syncLibrary(server(), CRED);
    expect(second.skippedStages).toContain("loved");
    expect(second.changed.loved).toBe(false);
    expect(await count("loved_tracks")).toBe(1);
  });
});

describe("syncLibrary playlist stage", () => {
  const pl = (id: string, overrides: Partial<NavidromePlaylist> = {}): NavidromePlaylist => ({
    id,
    name: `Playlist ${id}`,
    songCount: 1,
    ...overrides,
  });

  async function seedPlaylists(): Promise<void> {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    mPlaylists.mockResolvedValue([pl("pl-1"), pl("pl-2")]);
    mPlaylistTracks.mockImplementation(async (_u, _n, _c, id) =>
      id === "pl-1" ? [track("t1", "al-1")] : [track("t2", "al-1")],
    );
    await syncLibrary(server(), CRED);
  }

  it("keeps Canon-owned playlist columns across a refresh that changed the name", async () => {
    // The server payload knows nothing about is_smart / rules_json / custom_cover_data, so a
    // DELETE-then-INSERT silently turned a smart playlist into an ordinary one.
    await seedPlaylists();
    db().raw.exec(
      `UPDATE playlists SET is_smart = 1, rules_json = '{"r":1}', custom_cover_data = 'data:png' WHERE id = '${SRV}:pl-1'`,
    );
    mPlaylists.mockResolvedValue([pl("pl-1", { name: "Renamed" }), pl("pl-2")]);
    const second = await syncLibrary(server(), CRED);

    expect(second.changed.playlists).toBe(true);
    const rows = await db().select<
      { name: string; is_smart: number; rules_json: string | null; custom_cover_data: string | null }[]
    >("SELECT name, is_smart, rules_json, custom_cover_data FROM playlists WHERE id = ?", [`${SRV}:pl-1`]);
    expect(rows[0]).toEqual({ name: "Renamed", is_smart: 1, rules_json: '{"r":1}', custom_cover_data: "data:png" });
  });

  it("rewrites track rows only for the playlist whose ordered list moved", async () => {
    await seedPlaylists();
    const deletes: string[] = [];
    const realExecute = db().execute.bind(db());
    db().execute = (async (sql: string, params?: unknown[]) => {
      if (/DELETE FROM playlist_tracks WHERE playlist_id = \?/.test(sql)) deletes.push(String(params?.[0]));
      return realExecute(sql, params);
    }) as FakeDatabase["execute"];

    mPlaylistTracks.mockImplementation(async (_u, _n, _c, id) =>
      id === "pl-1" ? [track("t1", "al-1")] : [track("t2", "al-1"), track("t1", "al-1")],
    );
    mPlaylists.mockResolvedValue([pl("pl-1"), pl("pl-2", { songCount: 2 })]);
    await syncLibrary(server(), CRED);

    expect(deletes).toEqual([`${SRV}:pl-2`]);
  });

  it("writes contiguous positions after a mid-list removal", async () => {
    serveLibrary([album("al-1")], {
      "al-1": [track("t1", "al-1"), track("t2", "al-1"), track("t3", "al-1")],
    });
    mPlaylists.mockResolvedValue([pl("pl-1", { songCount: 3 })]);
    mPlaylistTracks.mockResolvedValue([track("t1", "al-1"), track("t2", "al-1"), track("t3", "al-1")]);
    await syncLibrary(server(), CRED);

    mPlaylists.mockResolvedValue([pl("pl-1", { songCount: 2 })]);
    mPlaylistTracks.mockResolvedValue([track("t1", "al-1"), track("t3", "al-1")]);
    await syncLibrary(server(), CRED);

    // `position` doubles as the remote Subsonic index, so a hole makes the next removal
    // delete the wrong remote track.
    const rows = await db().select<{ track_id: string; position: number }[]>(
      "SELECT track_id, position FROM playlist_tracks ORDER BY position",
    );
    expect(rows).toEqual([
      { track_id: `${SRV}:t1`, position: 0 },
      { track_id: `${SRV}:t3`, position: 1 },
    ]);
  });

  it("closes the position hole an album prune punched in a playlist", async () => {
    // The album prune deletes the playlist_tracks rows of every track it drops, but not the
    // positions of the rows around them. The server drops the same track from the playlist,
    // so the ordered id lists match on both sides and every change gate here used to say
    // "nothing moved" - leaving 0, 2 stored where the server has 0, 1. `position` is the
    // songIndexToRemove PlaylistDetail sends, so the next removal deletes the wrong track.
    serveLibrary([album("al-1"), album("al-2")], {
      "al-1": [track("t1", "al-1"), track("t3", "al-1")],
      "al-2": [track("t2", "al-2")],
    });
    mPlaylists.mockResolvedValue([pl("pl-1", { songCount: 3 })]);
    mPlaylistTracks.mockResolvedValue([track("t1", "al-1"), track("t2", "al-2"), track("t3", "al-1")]);
    await syncLibrary(server(), CRED);
    expect(await ids("SELECT track_id AS id FROM playlist_tracks ORDER BY position")).toEqual([
      `${SRV}:t1`,
      `${SRV}:t2`,
      `${SRV}:t3`,
    ]);

    // al-2 is gone server side. Everything the playlist gates compare - name, comment,
    // cover, the reported song count and the ordered id list - reads identical afterwards.
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1"), track("t3", "al-1")] });
    mPlaylists.mockResolvedValue([pl("pl-1", { songCount: 3 })]);
    mPlaylistTracks.mockResolvedValue([track("t1", "al-1"), track("t3", "al-1")]);
    await syncLibrary(server(), CRED);

    const rows = await db().select<{ track_id: string; position: number }[]>(
      "SELECT track_id, position FROM playlist_tracks ORDER BY position",
    );
    expect(rows).toEqual([
      { track_id: `${SRV}:t1`, position: 0 },
      { track_id: `${SRV}:t3`, position: 1 },
    ]);
  });

  it("prunes a playlist the server no longer lists, with its tracks and resume row", async () => {
    await seedPlaylists();
    db().raw.exec(
      `INSERT INTO playlist_resume (playlist_id, last_track_id, track_position) VALUES ('${SRV}:pl-2', '${SRV}:t2', 1)`,
    );
    mPlaylists.mockResolvedValue([pl("pl-1")]);
    await syncLibrary(server(), CRED);
    expect(await ids("SELECT id FROM playlists")).toEqual([`${SRV}:pl-1`]);
    expect(await count("playlist_tracks", "WHERE playlist_id = ?", [`${SRV}:pl-2`])).toBe(0);
    expect(await count("playlist_resume")).toBe(0);
  });

  it("keeps stored playlists and reports the stage when the listing fetch fails", async () => {
    await seedPlaylists();
    mPlaylists.mockRejectedValue(new Error("offline"));
    const second = await syncLibrary(server(), CRED);
    expect(second.skippedStages).toContain("playlists");
    expect(second.changed.playlists).toBe(false);
    expect(await count("playlists")).toBe(2);
    expect(await count("playlist_tracks")).toBe(2);
  });

  it("blocks every playlist write when one playlist's track fetch fails", async () => {
    await seedPlaylists();
    mPlaylists.mockResolvedValue([pl("pl-1", { name: "Renamed" }), pl("pl-2")]);
    mPlaylistTracks.mockImplementation(async (_u, _n, _c, id) => {
      if (id === "pl-2") throw new Error("offline");
      return [track("t1", "al-1")];
    });
    const second = await syncLibrary(server(), CRED);

    // An incomplete picture must not reach the prune: pl-2 would be erased outright.
    expect(second.failedPlaylists).toBe(1);
    expect(second.changed.playlists).toBe(false);
    // The blocked write is the same one the listing failure reports, so it owes the
    // caller the same stage: otherwise this is indistinguishable from "nothing changed".
    expect(second.skippedStages).toEqual(["playlists"]);
    const rows = await db().select<{ name: string }[]>("SELECT name FROM playlists ORDER BY id");
    expect(rows.map((r) => r.name)).toEqual(["Playlist pl-1", "Playlist pl-2"]);
  });

  it("reports a paused connection as a skipped stage, not as failed playlists", async () => {
    await seedPlaylists();
    mPlaylists.mockResolvedValue([pl("pl-1"), pl("pl-2")]);
    mPlaylistTracks.mockRejectedValue(new TransportStalledError("getPlaylist not attempted"));
    const second = await syncLibrary(server(), CRED);

    expect(second.failedPlaylists).toBe(0);
    expect(second.skippedStages).toEqual(["playlists"]);
    expect(second.changed.playlists).toBe(false);
  });

  it("does not see another server's playlists", async () => {
    db().raw.exec(`
      INSERT INTO playlists (id, server_id, name) VALUES ('${OTHER}:pl-9', '${OTHER}', 'Other');
      INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES ('${OTHER}:pl-9', '${OTHER}:t9', 0);
    `);
    await seedPlaylists();
    expect(await count("playlists", "WHERE server_id = ?", [OTHER])).toBe(1);
    expect(await count("playlist_tracks", "WHERE playlist_id = ?", [`${OTHER}:pl-9`])).toBe(1);
  });

  it("reports both skipped stages when loved and playlists both fail", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    mStarred.mockRejectedValue(new Error("offline"));
    mPlaylists.mockRejectedValue(new Error("offline"));
    const result = await syncLibrary(server(), CRED);
    expect(result.skippedStages).toEqual(["loved", "playlists"]);
  });
});

describe("syncAlbumTracks", () => {
  it("strips the server prefix from the album id, including ids containing a colon", async () => {
    mAlbumTracks.mockResolvedValue([track("t1", "al:1")]);
    await syncAlbumTracks(server(), { type: "apikey", apiKey: "k" }, `${SRV}:al:1`);
    expect(mAlbumTracks.mock.calls[0]?.[3]).toBe("al:1");
  });

  /** Library sync requests heard while `body` runs. */
  async function syncRequestsDuring(body: () => Promise<void>): Promise<string[]> {
    const heard: string[] = [];
    const unsubscribe = subscribeLibrarySyncRequests((serverId) => heard.push(serverId));
    try {
      await body();
    } finally {
      unsubscribe();
    }
    return heard;
  }

  it("leaves a track the album no longer lists to a library sync, which can tell a move from a delete", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    mAlbumTracks.mockResolvedValue([track("t1", "al-1")]);

    const requests = await syncRequestsDuring(() => syncAlbumTracks(server(), CRED, `${SRV}:al-1`));

    expect(requests).toEqual([SRV]);
    expect(await ids("SELECT id FROM tracks ORDER BY id")).toEqual([`${SRV}:t1`, `${SRV}:t2`]);
  });

  it("asks for no library sync when the album lists every stored track", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    mAlbumTracks.mockResolvedValue([track("t1", "al-1"), track("t2", "al-1")]);

    expect(await syncRequestsDuring(() => syncAlbumTracks(server(), CRED, `${SRV}:al-1`))).toEqual([]);
  });

  it("asks for no library sync when the server lists no tracks for the album", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], { "al-1": [track("t1", "al-1"), track("t2", "al-1")] });
    await syncLibrary(server(), CRED);
    mAlbumTracks.mockResolvedValue([]);

    expect(await syncRequestsDuring(() => syncAlbumTracks(server(), CRED, `${SRV}:al-1`))).toEqual([]);
  });

  it("drops the track on the library sync that follows, carrying it if it moved album", async () => {
    serveLibrary([album("al-1", { songCount: 2 }), album("al-2", { songCount: 1 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" }), track("t2", "al-1", { path: "/m/2.flac" })],
      "al-2": [track("t3", "al-2", { path: "/m/3.flac" })],
    });
    await syncLibrary(server(), CRED);
    onInvoke("carry_track_rows", (args) => (args as { remaps: unknown[] }).remaps.length);
    mAlbumTracks.mockResolvedValue([track("t1", "al-1", { path: "/m/1.flac" })]);
    await syncAlbumTracks(server(), CRED, `${SRV}:al-1`);

    serveLibrary([album("al-1", { songCount: 1 }), album("al-2", { songCount: 2 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" })],
      "al-2": [track("t3", "al-2", { path: "/m/3.flac" }), track("t2-new", "al-2", { path: "/m/2.flac" })],
    });
    const heard: (readonly TrackIdRemap[])[] = [];
    const unsubscribe = subscribeTrackIdRemaps((remaps) => heard.push(remaps));
    await syncLibrary(server(), CRED);
    unsubscribe();

    expect(heard).toContainEqual([{ oldId: `${SRV}:t2`, newId: `${SRV}:t2-new` }]);
    expect(await ids("SELECT id FROM tracks ORDER BY id")).toEqual([`${SRV}:t1`, `${SRV}:t2-new`, `${SRV}:t3`]);
  });

  it("carries a track the server renamed instead of listing it twice", async () => {
    serveLibrary([album("al-1", { songCount: 2 })], {
      "al-1": [track("t1", "al-1", { path: "/m/1.flac" }), track("t2", "al-1", { path: "/m/2.flac" })],
    });
    await syncLibrary(server(), CRED);
    onInvoke("remap_track_ids", (args) => {
      for (const { oldId, newId } of (args as { remaps: { oldId: string; newId: string }[] }).remaps) {
        db().raw.prepare("UPDATE OR IGNORE tracks SET id = ? WHERE id = ?").run(newId, oldId);
      }
      return 1;
    });
    mAlbumTracks.mockResolvedValue([
      track("t1-new", "al-1", { path: "/m/1.flac" }),
      track("t2", "al-1", { path: "/m/2.flac" }),
    ]);

    const heard: (readonly TrackIdRemap[])[] = [];
    const unsubscribe = subscribeTrackIdRemaps((remaps) => heard.push(remaps));

    await syncAlbumTracks(server(), CRED, `${SRV}:al-1`);
    unsubscribe();

    expect(await ids("SELECT id FROM tracks ORDER BY id")).toEqual([`${SRV}:t1-new`, `${SRV}:t2`]);
    expect(await ids("SELECT id FROM tracks_fts ORDER BY id")).toEqual([`${SRV}:t1-new`, `${SRV}:t2`]);
    // The old row is gone now, so a queue still holding its id could never be repaired later.
    expect(heard).toEqual([[{ oldId: `${SRV}:t1`, newId: `${SRV}:t1-new` }]]);
  });

  it("stores replay gain sub-fields individually and defaults play_count to zero", async () => {
    mAlbumTracks.mockResolvedValue([track("t1", "al-1", { replayGain: { trackGain: -3 } }), track("t2", "al-1", {})]);
    await syncAlbumTracks(server(), { type: "apikey", apiKey: "k" }, `${SRV}:al-1`);
    const rows = await db().select<
      {
        id: string;
        replay_gain_track_gain: number | null;
        replay_gain_album_gain: number | null;
        play_count: number;
      }[]
    >("SELECT id, replay_gain_track_gain, replay_gain_album_gain, play_count FROM tracks ORDER BY id");
    expect(rows).toEqual([
      { id: `${SRV}:t1`, replay_gain_track_gain: -3, replay_gain_album_gain: null, play_count: 0 },
      { id: `${SRV}:t2`, replay_gain_track_gain: null, replay_gain_album_gain: null, play_count: 0 },
    ]);
  });
});

describe("file genre lists", () => {
  const genres = (...names: string[]) => names.map((name) => ({ name }));

  async function serverGenres(trackId: string): Promise<{ raw_value: string; position: number }[]> {
    return db().select(
      "SELECT raw_value, position FROM track_tags WHERE track_id = ? AND source = 'server' ORDER BY position",
      [`${SRV}:${trackId}`],
    );
  }

  /** Counts every write to track_tags, so "nothing changed" is checked on that table alone. */
  function countTrackTagWrites(): () => number {
    db().raw.exec(`
      CREATE TEMP TABLE tag_writes (n INTEGER NOT NULL);
      INSERT INTO tag_writes VALUES (0);
      CREATE TEMP TRIGGER tag_writes_ins AFTER INSERT ON track_tags BEGIN UPDATE tag_writes SET n = n + 1; END;
      CREATE TEMP TRIGGER tag_writes_upd AFTER UPDATE ON track_tags BEGIN UPDATE tag_writes SET n = n + 1; END;
      CREATE TEMP TRIGGER tag_writes_del AFTER DELETE ON track_tags BEGIN UPDATE tag_writes SET n = n + 1; END;
    `);
    return () => (db().raw.prepare("SELECT n FROM tag_writes").get() as { n: number }).n;
  }

  it("stores every genre the server lists, in its order", async () => {
    const nevermind = genres("Grunge", "Alternative Rock", "Rock", "Classic Rock", "Hard Rock");
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1", { genre: "Grunge", genres: nevermind })] });
    await syncLibrary(server(), CRED);
    expect(await serverGenres("t1")).toEqual([
      { raw_value: "Grunge", position: 0 },
      { raw_value: "Alternative Rock", position: 1 },
      { raw_value: "Rock", position: 2 },
      { raw_value: "Classic Rock", position: 3 },
      { raw_value: "Hard Rock", position: 4 },
    ]);
  });

  it("falls back to the single genre when the server sends no list, and drops blanks and repeats", async () => {
    serveLibrary([album("al-1")], {
      "al-1": [
        track("t1", "al-1", { genre: "Jazz" }),
        track("t2", "al-1", { genre: "Soul", genres: genres("Soul", " ", "Soul", "Funk") }),
      ],
    });
    await syncLibrary(server(), CRED);
    expect(await serverGenres("t1")).toEqual([{ raw_value: "Jazz", position: 0 }]);
    expect(await serverGenres("t2")).toEqual([
      { raw_value: "Soul", position: 0 },
      { raw_value: "Funk", position: 1 },
    ]);
  });

  it("keeps the single genre when the server sends an empty list", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1", { genre: "Jazz", genres: [] })] });
    await syncLibrary(server(), CRED);
    expect(await serverGenres("t1")).toEqual([{ raw_value: "Jazz", position: 0 }]);
  });

  it("skips a malformed genre entry instead of failing the album", async () => {
    const malformed = [null, { name: 7 }, { name: "Grunge" }] as unknown as { name: string }[];
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1", { genre: "Grunge", genres: malformed })] });
    await syncLibrary(server(), CRED);
    expect(await serverGenres("t1")).toEqual([{ raw_value: "Grunge", position: 0 }]);
  });

  it("leaves exactly the new list after a re-sync, keeping a mapped genre's mapping", async () => {
    mAlbumTracks.mockResolvedValue([track("t1", "al-1", { genre: "Rock", genres: genres("Rock", "Pop") })]);
    await syncAlbumTracks(server(), CRED, `${SRV}:al-1`);
    await db().execute("UPDATE track_tags SET canonical_id = 'pop' WHERE raw_value = 'Pop'");

    mAlbumTracks.mockResolvedValue([track("t1", "al-1", { genre: "Pop", genres: genres("Pop", "Synthpop") })]);
    await syncAlbumTracks(server(), CRED, `${SRV}:al-1`);

    expect(await serverGenres("t1")).toEqual([
      { raw_value: "Pop", position: 0 },
      { raw_value: "Synthpop", position: 1 },
    ]);
    const mapped = await db().select<{ canonical_id: string | null }[]>(
      "SELECT canonical_id FROM track_tags WHERE raw_value = 'Pop'",
    );
    expect(mapped).toEqual([{ canonical_id: "pop" }]);
  });

  it("leaves other sources' rows alone when the file list changes", async () => {
    mAlbumTracks.mockResolvedValue([track("t1", "al-1", { genre: "Rock" })]);
    await syncAlbumTracks(server(), CRED, `${SRV}:al-1`);
    await db().execute(
      `INSERT INTO track_tags (track_id, kind, raw_value, source) VALUES ('${SRV}:t1', 'genre', 'Rock', 'lastfm')`,
    );
    mAlbumTracks.mockResolvedValue([track("t1", "al-1", { genre: "Pop" })]);
    await syncAlbumTracks(server(), CRED, `${SRV}:al-1`);
    expect(await count("track_tags", "WHERE source = 'lastfm'")).toBe(1);
  });

  it("writes no genre row and leaves the album's genres fresh when the list is unchanged", async () => {
    serveLibrary([album("al-1")], {
      "al-1": [track("t1", "al-1", { genre: "Rock", genres: genres("Rock", "Pop") })],
    });
    await syncLibrary(server(), CRED);
    await db().execute("UPDATE albums SET computed_at = 1000, normalized_tags_json = '{\"computed_at\":1000}'");
    const writes = countTrackTagWrites();

    mAlbumTracks.mockResolvedValue([track("t1", "al-1", { genre: "Rock", genres: genres("Rock", "Pop") })]);
    await syncAlbumTracks(server(), CRED, `${SRV}:al-1`);

    expect(writes()).toBe(0);
    const albums = await db().select<{ computed_at: number }[]>("SELECT computed_at FROM albums");
    expect(albums).toEqual([{ computed_at: 1000 }]);
  });

  it("marks the album's genres due when a track's list changes, keeping what is shown until then", async () => {
    serveLibrary([album("al-1"), album("al-2")], {
      "al-1": [track("t1", "al-1", { genre: "Rock" })],
      "al-2": [track("t2", "al-2", { genre: "Jazz" })],
    });
    await syncLibrary(server(), CRED);
    await db().execute(
      'UPDATE albums SET computed_at = 1000, normalized_tags_json = \'{"genres":[],"computed_at":1000}\'',
    );

    mAlbumTracks.mockResolvedValue([track("t1", "al-1", { genre: "Rock", genres: genres("Rock", "Pop") })]);
    await syncAlbumTracks(server(), CRED, `${SRV}:al-1`);

    const albums = await db().select<{ id: string; computed_at: number | null; json: string }[]>(
      "SELECT id, computed_at, normalized_tags_json AS json FROM albums ORDER BY id",
    );
    expect(albums).toEqual([
      { id: `${SRV}:al-1`, computed_at: null, json: '{"genres":[],"computed_at":0}' },
      { id: `${SRV}:al-2`, computed_at: 1000, json: '{"genres":[],"computed_at":1000}' },
    ]);
  });
});

describe("syncLibrary cancellation", () => {
  it("writes nothing when stopped before the album list arrives", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    const controller = new AbortController();
    controller.abort();

    await expect(syncLibrary(server(), CRED, undefined, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(await count("albums")).toBe(0);
    expect(mAlbumTracks).not.toHaveBeenCalled();
  });

  it("stops between albums once stopped and leaves the later stages alone", async () => {
    const controller = new AbortController();
    mAllAlbums.mockResolvedValue([album("al-1"), album("al-2")]);
    mAlbumTracks.mockImplementation(async (_url, _user, _cred, albumId) => {
      controller.abort();
      return [track(`t-${albumId}`, albumId)];
    });

    await expect(syncLibrary(server(), CRED, undefined, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
    expect(await count("tracks")).toBe(1);
    expect(await count("tracks_fts")).toBe(1);
    expect(await count("artists")).toBe(1);
    // The first sync's early read, made before the stop; the late one never runs.
    expect(mStarred).toHaveBeenCalledTimes(1);
    expect(mPlaylists).not.toHaveBeenCalled();
  });

  it("hands the stop to the album list and album track requests", async () => {
    serveLibrary([album("al-1")], { "al-1": [track("t1", "al-1")] });
    const controller = new AbortController();

    await syncLibrary(server(), CRED, undefined, { signal: controller.signal });

    expect(mAllAlbums.mock.calls[0]?.[4]).toBe(controller.signal);
    expect(mAlbumTracks.mock.calls[0]?.[5]).toBe(controller.signal);
  });

  it("does not count a stopped album request as a failed album", async () => {
    const controller = new AbortController();
    mAllAlbums.mockResolvedValue([album("al-1"), album("al-2")]);
    mAlbumTracks.mockImplementation(async () => {
      controller.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    });

    await expect(syncLibrary(server(), CRED, undefined, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
  });
});
