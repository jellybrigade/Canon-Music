/**
 * The quick refresh (`newAlbumsOnly`): the user pressed a refresh button and wants the album
 * the server just got, not a re-read of the whole library. Same wiring as `sync.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NavidromeAlbum, NavidromeStarred, NavidromeTrack } from "../../clients/navidrome";
import { onInvoke, resetTauriMocks } from "../../test/mocks/tauri";
import { createMigratedTestDb, type FakeDatabase } from "../../test/sqlite";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test/mocks/tauri")).coreModule);

const holder: { db: FakeDatabase | null } = { db: null };
vi.mock("../../db", () => ({ getDb: async () => holder.db }));

vi.mock("../../clients/navidrome", () => ({
  fetchAllAlbums: vi.fn(),
  fetchNewAlbumsUntilKnown: vi.fn(),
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
  fetchNewAlbumsUntilKnown,
  fetchScanStatus,
  fetchStarred2,
  songExists,
} from "../../clients/navidrome";
import { fetchPlaylists } from "../../clients/navidromePlaylists";
import { album, CRED, SRV, server, track } from "../../test/navidromeFixtures";
import { syncLibrary } from "./sync";

const mAllAlbums = vi.mocked(fetchAllAlbums);
const mNewAlbums = vi.mocked(fetchNewAlbumsUntilKnown);
const mAlbumTracks = vi.mocked(fetchAlbumTracks);
const mStarred = vi.mocked(fetchStarred2);
const mPlaylists = vi.mocked(fetchPlaylists);
const mScanStatus = vi.mocked(fetchScanStatus);
const mSongExists = vi.mocked(songExists);

function db(): FakeDatabase {
  if (!holder.db) throw new Error("test db not initialized");
  return holder.db;
}

async function albumIds(): Promise<string[]> {
  const rows = await db().select<{ id: string }[]>("SELECT id FROM albums ORDER BY id");
  return rows.map((r) => r.id);
}

/** What the server lists newest first: `mNewAlbums` stops at the first album the caller already stores. */
function serveNewest(listed: NavidromeAlbum[], tracksByAlbumId: Record<string, NavidromeTrack[]>): void {
  mNewAlbums.mockImplementation(async (_url, _user, _cred, isKnown) => {
    const fresh: NavidromeAlbum[] = [];
    for (const listedAlbum of listed) {
      if (isKnown(listedAlbum.id)) break;
      fresh.push(listedAlbum);
    }
    return fresh;
  });
  mAlbumTracks.mockImplementation(async (_url, _user, _cred, albumId) => tracksByAlbumId[albumId] ?? []);
}

beforeEach(async () => {
  resetTauriMocks();
  vi.clearAllMocks();
  holder.db = await createMigratedTestDb();
  mStarred.mockResolvedValue({} as NavidromeStarred);
  mPlaylists.mockResolvedValue([]);
  vi.mocked(fetchAndStoreOpenSubsonicExtensions).mockResolvedValue(undefined as never);
  mScanStatus.mockResolvedValue({ serverVersion: "0.64.0", lastScan: "2026-12-07T10:59:00Z", songCount: 3 });
  mSongExists.mockResolvedValue(true);
  onInvoke("noop", () => undefined);
  // A library already mirrored by an earlier full sync.
  mAllAlbums.mockResolvedValue([album("al-old", { songCount: 1 })]);
  mAlbumTracks.mockResolvedValue([track("t-old", "al-old")]);
  await syncLibrary(server(), CRED);
  vi.clearAllMocks();
  mScanStatus.mockResolvedValue({ serverVersion: "0.64.0", lastScan: "2026-12-07T11:30:00Z", songCount: 5 });
  mSongExists.mockResolvedValue(true);
  mPlaylists.mockResolvedValue([]);
  mStarred.mockResolvedValue({} as NavidromeStarred);
});

describe("syncLibrary newAlbumsOnly", () => {
  it("adds the albums newer than the newest stored one, with their tracks", async () => {
    serveNewest([album("al-new", { songCount: 1 }), album("al-old", { songCount: 1 })], {
      "al-new": [track("t-new", "al-new")],
    });

    const result = await syncLibrary(server(), CRED, undefined, { newAlbumsOnly: true });

    expect(await albumIds()).toEqual([`${SRV}:al-new`, `${SRV}:al-old`]);
    const tracks = await db().select<{ id: string }[]>("SELECT id FROM tracks WHERE album_id = ?", [`${SRV}:al-new`]);
    expect(tracks).toHaveLength(1);
    expect(result.changed).toMatchObject({ albums: true, tracks: true, artists: true });
  });

  it("reads tracks only for the new albums, never the whole list or the scan status", async () => {
    serveNewest([album("al-new", { songCount: 1 }), album("al-old", { songCount: 1 })], {
      "al-new": [track("t-new", "al-new")],
    });

    await syncLibrary(server(), CRED, undefined, { newAlbumsOnly: true });

    expect(mAllAlbums).not.toHaveBeenCalled();
    expect(mScanStatus).not.toHaveBeenCalled();
    expect(mSongExists).not.toHaveBeenCalled();
    expect(mAlbumTracks).toHaveBeenCalledTimes(1);
    expect(mAlbumTracks.mock.calls[0]?.[3]).toBe("al-new");
  });

  it("keeps a stored album the newest list doesn't hold", async () => {
    db().raw.exec(
      `INSERT INTO albums (id, server_id, server_type, name, artist) VALUES ('${SRV}:al-far', '${SRV}', 'navidrome', 'Far', 'Artist One')`,
    );
    serveNewest([album("al-new", { songCount: 1 }), album("al-old", { songCount: 1 })], {
      "al-new": [track("t-new", "al-new")],
    });

    const result = await syncLibrary(server(), CRED, undefined, { newAlbumsOnly: true });

    expect(await albumIds()).toEqual([`${SRV}:al-far`, `${SRV}:al-new`, `${SRV}:al-old`]);
    expect(result.prunedAlbums).toBe(0);
  });

  it("leaves the stored scan watermark for the next full sync to move", async () => {
    serveNewest([album("al-new", { songCount: 1 }), album("al-old", { songCount: 1 })], {
      "al-new": [track("t-new", "al-new")],
    });
    const before = await db().select<{ last_scan_at: string | null; song_count: number | null }[]>(
      "SELECT last_scan_at, song_count FROM servers WHERE id = ?",
      [SRV],
    );

    await syncLibrary(server(), CRED, undefined, { newAlbumsOnly: true });

    const after = await db().select<{ last_scan_at: string | null; song_count: number | null }[]>(
      "SELECT last_scan_at, song_count FROM servers WHERE id = ?",
      [SRV],
    );
    expect(after).toEqual(before);
  });

  it("changes nothing and fetches no tracks when the newest album is already stored", async () => {
    serveNewest([album("al-old", { songCount: 1 })], {});

    const result = await syncLibrary(server(), CRED, undefined, { newAlbumsOnly: true });

    expect(mAlbumTracks).not.toHaveBeenCalled();
    expect(result.changed).toEqual({ albums: false, tracks: false, artists: false, loved: false, playlists: false });
  });

  it("skips the loved and playlist passes", async () => {
    serveNewest([album("al-old", { songCount: 1 })], {});

    await syncLibrary(server(), CRED, undefined, { newAlbumsOnly: true });

    expect(mStarred).not.toHaveBeenCalled();
    expect(mPlaylists).not.toHaveBeenCalled();
  });

  it("runs a full sync when a resync is forced too", async () => {
    mAllAlbums.mockResolvedValue([album("al-old", { songCount: 1 })]);
    mAlbumTracks.mockResolvedValue([track("t-old", "al-old")]);

    await syncLibrary(server(), CRED, undefined, { newAlbumsOnly: true, forceTrackPass: true });

    expect(mNewAlbums).not.toHaveBeenCalled();
    expect(mAllAlbums).toHaveBeenCalledTimes(1);
  });
});
