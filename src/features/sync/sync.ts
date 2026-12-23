import type Database from "@tauri-apps/plugin-sql";
import {
  fetchAlbumTracks,
  fetchAllAlbums,
  fetchAndStoreOpenSubsonicExtensions,
  fetchNewAlbumsUntilKnown,
  fetchScanStatus,
  type NavidromeAlbum,
  type NavidromeScanStatus,
} from "../../clients/navidrome";
import type { NavidromeCredential } from "../../clients/navidromeUrls";
import { getDb } from "../../db";
import { executeBatched, SQLITE_MAX_VARIABLES } from "../../lib/dbBatch";
import { artistInLibrarySql } from "../../lib/libraryArtists";
import { isMbid } from "../../lib/mbid";
import { releaseDateText } from "../../lib/releaseDate";
import { TransportStalledError } from "../../lib/transportHealth";
import type { Server } from "../../types/server";
import { scanForIssues } from "../tags/lib/tagIssues";
import { rebuildTagVocabCache } from "../tags/lib/tagNormalize";
import { syncFirstLoved, syncLoved } from "./syncLoved";
import { syncPlaylists } from "./syncPlaylists";
import { carryPinnedArtistCase, deleteTracksByIds, pruneAlbums, staleAlbumTracks, tracksOfAlbums } from "./syncPrune";
import { carryAcrossAlbums, healTracksFts, rebuildTracksFts, writeAlbumTracks } from "./syncTracks";
import {
  clearSyncWatermark,
  isTrackPassPending,
  markTrackPassPending,
  mirroredTrackIdsStillResolve,
  type ServerWatermark,
  sameValue,
  scanIdentity,
  watermarkMoved,
} from "./syncWatermark";
import type { FetchedTrackIdentity, MirroredTrackRow } from "./trackRemap";

// Navidrome passes the files' tag through; anything else would end up in a MusicBrainz URL path.

const BATCH_NOTIFY_INTERVAL = 25;

// Which domains a sync actually wrote to, so callers bump only the affected session stores
// instead of invalidating every cached table on every auto-sync tick.
export interface SyncChanges {
  albums: boolean;
  tracks: boolean;
  artists: boolean;
  loved: boolean;
  playlists: boolean;
}

/** How far the album track pass has got, for in-run UI. */
export interface SyncProgress {
  done: number;
  total: number;
}

/** What the caller knows that the sync's own evidence cannot tell it. */
export interface SyncOptions {
  /** Read every album's tracks whatever the watermark and the probe say. */
  forceTrackPass?: boolean;
  /** Add only the albums the server lists newer than the newest one already stored: no prune,
   *  no track re-read of known albums, no loved or playlist pass. The full sync still owns those. */
  newAlbumsOnly?: boolean;
  /** Stops the run between stages and albums, e.g. when the user switches server. */
  signal?: AbortSignal;
  /** A first sync stored the server's hearts, long before the run itself ends. */
  onLovedWritten?: () => void;
}

// Every column the upsert writes, so an unchanged album can skip the write and stay out of the change flags.
type StoredAlbumRow = {
  id: string;
  server_type: string;
  name: string;
  artist: string | null;
  year: number | null;
  artwork_url: string | null;
  navidrome_created: string | null;
  play_count: number | null;
  played_at: string | null;
  release_type: string | null;
  mb_release_id: string | null;
  release_date: string | null;
  original_release_date: string | null;
  tracks_read_scan: string | null;
};

/** The server's stored albums and track counts, read in bulk instead of per album. */
async function readStoredAlbums(db: Database, serverId: string) {
  const [rows, trackCountRows] = await Promise.all([
    db.select<StoredAlbumRow[]>(
      `SELECT id, server_type, name, artist, year, artwork_url, navidrome_created, play_count, played_at, release_type, mb_release_id, release_date, original_release_date, tracks_read_scan
       FROM albums WHERE server_id = ?`,
      [serverId],
    ),
    db.select<{ album_id: string; c: number }[]>(
      "SELECT album_id, COUNT(*) AS c FROM tracks WHERE server_id = ? GROUP BY album_id",
      [serverId],
    ),
  ]);
  return {
    rows,
    byId: new Map(rows.map((r) => [r.id, r])),
    trackCountById: new Map(trackCountRows.map((r) => [r.album_id, r.c])),
  };
}

function stopIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException("Sync stopped", "AbortError");
}

export async function syncLibrary(
  server: Server,
  credential: NavidromeCredential,
  onAlbumBatch?: (progress: SyncProgress) => void,
  options?: SyncOptions,
): Promise<{
  failedAlbums: number;
  failedPlaylists: number;
  skippedAlbums: number;
  /** Albums and tracks dropped because the server no longer has them. */
  prunedAlbums: number;
  prunedTracks: number;
  /** Tracks whose id the server rewrote, carried onto the new id instead of pruned. */
  remappedTracks: number;
  /** True when the album track pass gave up early on a run of failures, so some
   *  albums still hold stale or missing tracks until the next sync. */
  albumTracksIncomplete: boolean;
  /** Stages skipped because their fetch failed, e.g. "loved" or "playlists". Stored data
   *  for those stages is left untouched rather than half-written. */
  skippedStages: string[];
  changed: SyncChanges;
}> {
  const altUrl = server.alt_url ?? undefined;
  const signal = options?.signal;
  stopIfAborted(signal);
  const skippedStages: string[] = [];
  // Deliberately not awaited: extension discovery is advisory. It still needs its own
  // catch, or a transient network failure surfaces as an unhandled rejection.
  fetchAndStoreOpenSubsonicExtensions(server.url, server.username, credential, server.id, altUrl).catch(
    (err: unknown) => {
      console.error("sync: failed to fetch OpenSubsonic extensions:", err);
    },
  );

  const db = await getDb();
  let stored = await readStoredAlbums(db, server.id);
  // A quick run needs a stored library to stop at: an empty one is a first sync.
  let isQuick = options?.newAlbumsOnly === true && options.forceTrackPass !== true && stored.rows.length > 0;
  let albums: NavidromeAlbum[] = [];
  let scanStatus: NavidromeScanStatus | null = null;

  if (isQuick) {
    // A stored album missing tracks counts as new, so a run that failed or was stopped after
    // writing its album rows is finished by the next one.
    const walk = await fetchNewAlbumsUntilKnown({
      baseUrl: server.url,
      username: server.username,
      credential,
      altUrl,
      signal,
      isKnown: (album) => {
        const albumDbId = `${server.id}:${album.id}`;
        if (!stored.byId.has(albumDbId)) return false;
        return album.songCount === undefined || stored.trackCountById.get(albumDbId) === album.songCount;
      },
    });
    albums = walk.albums;
    // No listed album is stored: the server rewrote its ids, which only a full run can carry and prune.
    if (!walk.sawKnown) isQuick = false;
  }
  if (!isQuick) {
    // Fatal by design: without the album list there is no sync to run. Scan status is
    // survivable (some deployments restrict it to admins); its failure falls through to the id probe, not "nothing changed".
    [albums, scanStatus] = await Promise.all([
      fetchAllAlbums(server.url, server.username, credential, altUrl, signal),
      fetchScanStatus(server.url, server.username, credential, altUrl).catch((err: unknown) => {
        console.error("sync: failed to read the server scan status, falling back to the id probe:", err);
        return null;
      }),
    ]);
    // After the list: rows written while a long list fetch ran must count as stored.
    stored = await readStoredAlbums(db, server.id);
  }
  const existingAlbumRows = stored.rows;
  const existingAlbumById = stored.byId;
  const trackCountByAlbumId = stored.trackCountById;

  stopIfAborted(signal);
  // Inside the run, not before it: a clear made while another sync ran was written back by
  // that sync's own watermark, losing the resync. Cleared up front so an interrupted resync
  // leaves the next sync to finish it.
  if (options?.forceTrackPass === true) await clearSyncWatermark(db, server.id);

  // Decide once, before the album loop, whether anything may be skipped at all. A server
  // version bump is exactly when a migration rewrites ids, and a scan stamp or song count
  // that moved means rows were rewritten under album metadata that can look unchanged.
  const storedWatermark = (
    await db.select<ServerWatermark[]>("SELECT last_scan_at, server_version, song_count FROM servers WHERE id = ?", [
      server.id,
    ])
  )[0];
  const serverIdentityMoved = watermarkMoved(storedWatermark, scanStatus);
  // The caller's flag comes first, not a cleared watermark: `watermarkMoved` reads "no scan
  // status" as "no evidence", which would flatten an explicit resync into the same skipped sync.
  const passIdentity = scanStatus === null ? null : scanIdentity(scanStatus);
  // Only a pass forced by the identity alone may resume. An explicit resync is a request to
  // read everything, and a failed id probe under an unchanged identity is evidence against
  // albums already stamped with that identity.
  const resumable = serverIdentityMoved && options?.forceTrackPass !== true && passIdentity !== null;
  const wasTrackPassPending = !isQuick && (await isTrackPassPending(db, server.id));
  const forceTrackPass =
    options?.forceTrackPass === true ||
    serverIdentityMoved ||
    wasTrackPassPending ||
    (!isQuick && !(await mirroredTrackIdsStillResolve(db, server, credential, altUrl)));
  // Marked before the loop, so a stop or crash anywhere in it leaves the mark for the next sync.
  if (forceTrackPass && !isQuick && !wasTrackPassPending) await markTrackPassPending(db, server.id, true);
  let failedAlbums = 0;
  let skippedAlbums = 0;

  const albumUpsertParams: unknown[][] = [];
  const albumsNeedingTracks: {
    album: (typeof albums)[number];
    albumDbId: string;
    existingTrackCount: number;
  }[] = [];
  // Artists is a derived table (GROUP BY artist over albums), FTS carries the
  // album name - so each only needs rebuilding when its own input moved. FTS is
  // rebuilt per album rather than per server, so collect which albums moved.
  let artistsDirty = false;
  const ftsDirtyAlbumIds = new Set<string>();
  const renamedAlbumIds: string[] = [];

  for (const album of albums) {
    const albumDbId = `${server.id}:${album.id}`;
    const existing = existingAlbumById.get(albumDbId);
    const existingCreated = existing?.navidrome_created ?? null;
    const existingTrackCount = trackCountByAlbumId.get(albumDbId) ?? 0;
    const albumUnchanged =
      existing !== undefined &&
      existingCreated !== null &&
      existingCreated === (album.created ?? null) &&
      (album.songCount === undefined || existingTrackCount === album.songCount);
    const readInThisPass = resumable && existing?.tracks_read_scan === passIdentity;
    const skipTracks = albumUnchanged && (!forceTrackPass || readInThisPass);

    const releaseType = album.releaseTypes?.[0] ?? album.releaseType ?? null;
    const mbReleaseId = isMbid(album.musicBrainzId) ? album.musicBrainzId : null;
    const releaseDate = releaseDateText(album.releaseDate);
    const originalReleaseDate = releaseDateText(album.originalReleaseDate);
    const row = [
      albumDbId,
      server.id,
      server.type,
      album.name,
      album.artist,
      album.year ?? null,
      album.coverArt ?? null,
      album.created ?? null,
      album.playCount ?? 0,
      album.played ?? null,
      releaseType,
      mbReleaseId,
      releaseDate,
      originalReleaseDate,
    ];

    if (existing === undefined) {
      albumUpsertParams.push(row);
      artistsDirty = true;
      ftsDirtyAlbumIds.add(albumDbId);
    } else {
      const unchanged =
        sameValue(existing.server_type, server.type) &&
        sameValue(existing.name, album.name) &&
        sameValue(existing.artist, album.artist) &&
        sameValue(existing.year, album.year) &&
        sameValue(existing.artwork_url, album.coverArt) &&
        sameValue(existing.navidrome_created, album.created) &&
        sameValue(existing.play_count ?? 0, album.playCount ?? 0) &&
        sameValue(existing.played_at, album.played) &&
        sameValue(existing.release_type, releaseType) &&
        sameValue(existing.mb_release_id, mbReleaseId) &&
        sameValue(existing.release_date, releaseDate) &&
        sameValue(existing.original_release_date, originalReleaseDate);
      if (!unchanged) {
        albumUpsertParams.push(row);
        if (!sameValue(existing.artist, album.artist)) artistsDirty = true;
        // The FTS row carries the album name, so a rename dirties it even when
        // no track was fetched.
        if (!sameValue(existing.name, album.name)) renamedAlbumIds.push(albumDbId);
      }
    }

    if (skipTracks) {
      skippedAlbums++;
    } else {
      albumsNeedingTracks.push({ album, albumDbId, existingTrackCount });
    }
  }

  // Upsert album rows in batches, preserving computed_at/normalized_tags_json
  // so the background normalizer doesn't re-run on every sync.
  await executeBatched(
    db,
    albumUpsertParams,
    "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    14,
    (
      placeholders,
    ) => `INSERT INTO albums (id, server_id, server_type, name, artist, year, artwork_url, navidrome_created, play_count, played_at, release_type, mb_release_id, release_date, original_release_date)
       VALUES ${placeholders}
       ON CONFLICT(id) DO UPDATE SET
         server_id = excluded.server_id,
         server_type = excluded.server_type,
         name = excluded.name,
         artist = excluded.artist,
         year = excluded.year,
         artwork_url = excluded.artwork_url,
         navidrome_created = excluded.navidrome_created,
         play_count = excluded.play_count,
         played_at = excluded.played_at,
         release_type = excluded.release_type,
         mb_release_id = excluded.mb_release_id,
         release_date = excluded.release_date,
         original_release_date = excluded.original_release_date`,
  );
  // Right after the rename lands: a later failure would leave the old name indexed, and the
  // next sync sees no rename to rebuild for.
  await rebuildTracksFts(db, renamedAlbumIds);

  const stage = { db, server, credential, altUrl, skippedStages };
  const wasLovedWrittenEarly = !isQuick && albumsNeedingTracks.length > 0 && (await syncFirstLoved(stage));
  if (wasLovedWrittenEarly) options?.onLovedWritten?.();

  // `fetchAllAlbums` throws on any failed page, so a returned list is complete and a missing
  // album is a real deletion. An empty list against a non-empty stored library still prunes nothing regardless.
  const fetchedAlbumIds = new Set(albums.map((a) => `${server.id}:${a.id}`));
  const staleAlbumIds = existingAlbumRows.map((r) => r.id).filter((id) => !fetchedAlbumIds.has(id));
  let prunedAlbums = 0;
  let prunedTracks = 0;
  let remappedTracks = 0;
  // A quick run holds only the newest albums, so "not listed" says nothing about the rest.
  // Pruned after the track pass, which may pair their tracks with ones that arrived elsewhere.
  const albumsToPrune = !isQuick && albums.length > 0 ? staleAlbumIds : [];
  const staleTracks: MirroredTrackRow[] = [];
  const arrivedTracks: FetchedTrackIdentity[] = [];

  // `done` counts attempts, not successes (failures are separately reported as `failedAlbums`).
  // Gated on outstanding work, not the album upsert, since an unchanged album can still need a track pass.
  let reportedDone = 0;
  function reportProgress(done: number) {
    if (!onAlbumBatch || albumsNeedingTracks.length === 0) return;
    reportedDone = done;
    onAlbumBatch({ done, total: albumsNeedingTracks.length });
  }
  reportProgress(0);

  let fetchedCount = 0;
  // Each fetch already retries with its own timeout, so a mid-sync server outage would
  // otherwise cost that budget per remaining album. Consecutive failures give up on the rest; nothing is lost, they stay unfetched.
  const CONSECUTIVE_FAILURE_LIMIT = 5;
  let consecutiveFailures = 0;
  let albumTracksIncomplete = false;
  let attemptedCount = 0;
  const readAlbumIds: string[] = [];
  // A stop breaks out like a stall rather than throwing: the bookkeeping after the loop
  // (artists, search index, read stamps) must still cover the albums already written.
  for (const { album, albumDbId, existingTrackCount } of albumsNeedingTracks) {
    if (signal?.aborted) break;
    let tracks: Awaited<ReturnType<typeof fetchAlbumTracks>>;
    attemptedCount++;
    try {
      tracks = await fetchAlbumTracks(server.url, server.username, credential, album.id, altUrl, signal);
      consecutiveFailures = 0;
    } catch (err) {
      if (signal?.aborted) break;
      if (err instanceof TransportStalledError) {
        console.error(`sync: stopping the album pass early, the connection is paused: ${err.message}`);
        albumTracksIncomplete = true;
        break;
      }
      console.error(`sync: failed to fetch tracks for album "${album.name}" (${album.id}):`, err);
      failedAlbums++;
      consecutiveFailures++;
      if (consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT) {
        console.error(
          `sync: ${consecutiveFailures} album track fetches failed in a row, stopping the album pass early`,
        );
        albumTracksIncomplete = true;
        break;
      }
      continue;
    }
    // Only worth a query for an album that already had rows: on a first sync
    // there is nothing to carry or prune and this would be wasted round trips per album.
    const written = await writeAlbumTracks(db, {
      server,
      albumDbId,
      tracks,
      hasStoredTracks: existingTrackCount > 0,
    });
    remappedTracks += written.carried;
    arrivedTracks.push(...written.arrived);
    if (existingTrackCount > 0) {
      staleTracks.push(
        ...(await staleAlbumTracks(
          db,
          albumDbId,
          tracks.map((t) => `${server.id}:${t.id}`),
        )),
      );
    }
    fetchedCount++;
    readAlbumIds.push(albumDbId);
    ftsDirtyAlbumIds.add(albumDbId);
    if (fetchedCount === 1 || fetchedCount % BATCH_NOTIFY_INTERVAL === 0) {
      reportProgress(attemptedCount);
    }
  }

  // After the loop, a stop included: a track whose id and album both changed only pairs once
  // every album read this run has been written.
  const prunedAlbumTracks = albumsToPrune.length > 0 ? await tracksOfAlbums(db, albumsToPrune) : [];
  remappedTracks += await carryAcrossAlbums([...staleTracks, ...prunedAlbumTracks], arrivedTracks);
  // A track listed by a later album under the same id was moved there by its upsert, not deleted.
  const arrivedIds = new Set(arrivedTracks.map((track) => track.id));
  const goneTrackIds = staleTracks.map((row) => row.id).filter((id) => !arrivedIds.has(id));
  await deleteTracksByIds(db, goneTrackIds);
  prunedTracks = goneTrackIds.length;
  if (albumsToPrune.length > 0) {
    await pruneAlbums(db, albumsToPrune);
    prunedAlbums = albumsToPrune.length;
    // artists is a GROUP BY over albums, so losing albums can drop an artist
    // outright or change an album_count.
    artistsDirty = true;
  }

  // Written after the loop, early break included, since progress kept only by a pass that
  // completed is the livelock this column exists to break.
  if (passIdentity !== null) {
    const chunkSize = SQLITE_MAX_VARIABLES - 1;
    for (let start = 0; start < readAlbumIds.length; start += chunkSize) {
      const chunk = readAlbumIds.slice(start, start + chunkSize);
      await db.execute(`UPDATE albums SET tracks_read_scan = ? WHERE id IN (${chunk.map(() => "?").join(", ")})`, [
        passIdentity,
        ...chunk,
      ]);
    }
  }

  // Progress only lands on multiples of BATCH_NOTIFY_INTERVAL; on early-break the shortfall
  // is the point, since `albumTracksIncomplete` is what tells the user the bar stopped short.
  if (attemptedCount !== reportedDone) reportProgress(attemptedCount);

  // Rebuild artists table from albums, only when an album was added or had its
  // artist changed - otherwise the DELETE + re-INSERT rewrites ~2000 identical
  // rows on every auto-sync.
  if (artistsDirty) {
    await db.execute("DELETE FROM artists WHERE server_id = ?", [server.id]);
    await db.execute(
      `INSERT INTO artists (id, server_id, server_type, name, album_count, created_at)
       SELECT lower(hex(randomblob(8))), ?, ?, artist, COUNT(DISTINCT id), datetime('now')
       FROM albums WHERE server_id = ? AND artist IS NOT NULL AND artist != ''
       GROUP BY artist`,
      [server.id, server.type, server.id],
    );
    await carryPinnedArtistCase(db, server.id);
    for (const table of ["pinned_artists", "recent_artists"]) {
      await db.execute(
        `DELETE FROM ${table} WHERE server_id = ? AND NOT ${artistInLibrarySql(`${table}.server_id`, `${table}.artist_name`)}`,
        [server.id],
      );
    }
  }

  // Scoped to only the albums that moved; sweeping the whole server rewrote every FTS row
  // for a single changed album. Album ids are server-prefixed, so this is already scoped by server.
  await rebuildTracksFts(db, [...ftsDirtyAlbumIds]);
  await healTracksFts(db, server.id);

  stopIfAborted(signal);
  // Only a finished pass may move the watermark, or the next sync skips albums never read.
  // Written before the loved and playlist stages, whose failure says nothing about the albums.
  const isTrackPassComplete = !albumTracksIncomplete && failedAlbums === 0;
  if (forceTrackPass && !isQuick && isTrackPassComplete) await markTrackPassPending(db, server.id, false);
  if (scanStatus !== null && serverIdentityMoved && isTrackPassComplete) {
    await db.execute("UPDATE servers SET last_scan_at = ?, server_version = ?, song_count = ? WHERE id = ?", [
      scanStatus.lastScan,
      scanStatus.serverVersion,
      scanStatus.songCount,
      server.id,
    ]);
  }
  const wasLovedWrittenLate = isQuick ? false : await syncLoved(stage);
  stopIfAborted(signal);
  const { failedPlaylists, playlistsChanged } = isQuick
    ? { failedPlaylists: 0, playlistsChanged: false }
    : await syncPlaylists(stage);
  stopIfAborted(signal);

  const albumsChanged = albumUpsertParams.length > 0 || prunedAlbums > 0;
  const tracksChanged = fetchedCount > 0 || prunedAlbums > 0 || prunedTracks > 0;

  // Both are whole-table sweeps over tracks / track_tags, so they only run when
  // this sync actually touched that data.
  if (albumsChanged || tracksChanged) {
    // Scan for tag issues after all data is updated
    await scanForIssues(server.id);

    await rebuildTagVocabCache();
  }

  return {
    failedAlbums,
    failedPlaylists,
    skippedAlbums,
    prunedAlbums,
    prunedTracks,
    remappedTracks,
    albumTracksIncomplete,
    skippedStages,
    changed: {
      albums: albumsChanged,
      tracks: tracksChanged,
      artists: artistsDirty,
      loved: wasLovedWrittenEarly || wasLovedWrittenLate,
      playlists: playlistsChanged,
    },
  };
}
