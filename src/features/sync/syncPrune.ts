import { invoke } from "@tauri-apps/api/core";
import type Database from "@tauri-apps/plugin-sql";
import { deleteTrackRowsSql, prunedTrackIdTables } from "../../db/trackIdTables";
import { executeIdChunks, SQLITE_MAX_VARIABLES } from "../../lib/dbBatch";
import { forYouLocksKey } from "../../lib/forYouGroups";
import { artistInLibrarySql } from "../../lib/libraryArtists";
import { openSubsonicExtensionsKey, trackPassPendingKey } from "../../lib/sessionStateKeys";
import type { MirroredTrackRow } from "./trackRemap";

// Which tables carry track-keyed rows, and why the user's own rows are spared, is
// db/trackIdTables.ts. album_identity/album_user_genres/album_cover_overrides are spared for the same reason.
export async function deleteTracksByIds(db: Database, trackIds: readonly string[]): Promise<void> {
  if (trackIds.length === 0) return;
  const statements = [
    ...prunedTrackIdTables().map((entry) => (ph: string) => deleteTrackRowsSql(entry, ph)),
    (ph: string) => `DELETE FROM tracks WHERE id IN (${ph})`,
  ];
  for (const build of statements) {
    await executeIdChunks(db, trackIds, build);
  }
}

// Pins are the user's, so one on an album the server relists under a new id moves to it.
// Runs after the upsert, while the stale row still names the album.
async function carryPinnedAlbums(db: Database, staleAlbumIds: readonly string[]): Promise<void> {
  const stale = new Set(staleAlbumIds);
  const pins = await db.select<{ album_id: string; server_id: string; name: string; artist: string | null }[]>(
    `SELECT p.album_id, a.server_id, a.name, a.artist
     FROM pinned_albums p
     JOIN albums a ON a.id = p.album_id AND a.server_id = p.server_id`,
  );
  for (const pin of pins.filter((row) => stale.has(row.album_id))) {
    const candidates = await db.select<{ id: string }[]>(
      "SELECT id FROM albums WHERE server_id = ? AND name = ? AND artist IS ? ORDER BY id",
      [pin.server_id, pin.name, pin.artist],
    );
    const relisted = candidates.find((candidate) => !stale.has(candidate.id));
    if (relisted === undefined) continue;
    await db.execute("UPDATE OR IGNORE pinned_albums SET album_id = ? WHERE album_id = ?", [relisted.id, pin.album_id]);
  }
}

// Same for an album artist whose name only changed case; run before the artist pins are pruned.
export async function carryPinnedArtistCase(db: Database, serverId: string): Promise<void> {
  await db.execute(
    `UPDATE OR IGNORE pinned_artists SET artist_name = (
       SELECT a.name FROM artists a
       WHERE a.server_id = pinned_artists.server_id AND a.name = pinned_artists.artist_name COLLATE NOCASE
       ORDER BY a.name LIMIT 1)
     WHERE server_id = ?
       AND NOT ${artistInLibrarySql("pinned_artists.server_id", "pinned_artists.artist_name")}
       AND EXISTS (SELECT 1 FROM artists a
                   WHERE a.server_id = pinned_artists.server_id AND a.name = pinned_artists.artist_name COLLATE NOCASE)`,
    [serverId],
  );
}

// Drop albums the server no longer lists, plus their tracks and derived rows, dependants
// first. album_covers, album_release_lookups and album_discogs go (pure caches); user-authored album rows stay.
export async function pruneAlbums(db: Database, albumIds: readonly string[]): Promise<void> {
  if (albumIds.length === 0) return;
  await carryPinnedAlbums(db, albumIds);
  const statements = [
    ...prunedTrackIdTables().map(
      (entry) => (ph: string) => deleteTrackRowsSql(entry, `SELECT id FROM tracks WHERE album_id IN (${ph})`),
    ),
    (ph: string) => `DELETE FROM tracks WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM loved_albums WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM pinned_albums WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM recent_albums WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM album_genres WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM album_unresolved_genres WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM album_covers WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM album_release_lookups WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM album_discogs WHERE album_id IN (${ph})`,
    (ph: string) => `DELETE FROM albums WHERE id IN (${ph})`,
  ];
  for (const build of statements) {
    await executeIdChunks(db, albumIds, build);
  }
}

/** Every per-server settings key; the purge removes them with the server's rows. */
export function serverSettingsKeys(serverId: string): string[] {
  return [openSubsonicExtensionsKey(serverId), forYouLocksKey(serverId), trackPassPendingKey(serverId)];
}

// One Rust transaction (`purge_server`) takes every row the server owns and its `servers` row,
// so a removal cut short leaves nothing half gone. Which tables go is listed there.
export async function purgeServer(serverId: string): Promise<void> {
  await invoke("purge_server", { serverId, settingsKeys: serverSettingsKeys(serverId) });
}

// Scrobbles carry no server_id; their track ids name the server before the first colon.
function trackIdServerSql(table: string): string {
  return `SELECT substr(track_id, 1, instr(track_id, ':') - 1) FROM ${table} WHERE instr(track_id, ':') > 1`;
}

// Every read is scoped by server_id, so rows left by an unfinished purge or a `servers` row
// lost another way are unreachable, not merely stale. Run once at startup; a stranded server never syncs itself.
export async function purgeStrandedServers(db: Database): Promise<string[]> {
  const rows = await db.select<{ server_id: string }[]>(
    `SELECT server_id FROM albums
     UNION SELECT server_id FROM tracks
     UNION SELECT server_id FROM artists
     UNION SELECT server_id FROM playlists
     UNION SELECT server_id FROM pinned_albums
     UNION SELECT server_id FROM pinned_artists
     UNION SELECT server_id FROM recent_albums
     UNION SELECT server_id FROM recent_artists
     UNION SELECT server_id FROM recent_tracks
     UNION ${trackIdServerSql("scrobble_queue")}
     UNION ${trackIdServerSql("scrobble_history")}` + ` EXCEPT SELECT id FROM servers`,
    [],
  );
  const stranded = rows.map((r) => r.server_id).filter((id): id is string => id !== null);
  for (const serverId of stranded) {
    console.warn(`sync: purging rows left behind by removed server ${serverId}`);
    await purgeServer(serverId);
  }
  return stranded;
}

// Without this a deleted track's row lingers, the stored count stays above songCount, and
// skipTracks can never match again - re-fetching the album (and its FTS/tag work) forever.
export async function pruneAlbumTracks(
  db: Database,
  albumDbId: string,
  keepTrackIds: readonly string[],
): Promise<number> {
  const stale = await staleAlbumTracks(db, albumDbId, keepTrackIds);
  await deleteTracksByIds(
    db,
    stale.map((r) => r.id),
  );
  return stale.length;
}

/** The album's stored tracks the server no longer lists in it, for a caller that deletes them later. */
export async function staleAlbumTracks(
  db: Database,
  albumDbId: string,
  keepTrackIds: readonly string[],
): Promise<MirroredTrackRow[]> {
  // An album that returned no tracks is far more likely a server hiccup than a
  // genuinely empty album, and `NOT IN ()` cannot be expressed anyway.
  if (keepTrackIds.length === 0) return [];
  // A NOT IN cannot be chunked without each chunk deleting what the others keep.
  // Real album track lists are orders of magnitude below the ceiling; if one
  // somehow is not, skip the prune rather than corrupt the table.
  if (keepTrackIds.length >= SQLITE_MAX_VARIABLES - 1) return [];
  const placeholders = keepTrackIds.map(() => "?").join(", ");
  return db.select<MirroredTrackRow[]>(
    `SELECT id, file_path FROM tracks WHERE album_id = ? AND id NOT IN (${placeholders}) ORDER BY id`,
    [albumDbId, ...keepTrackIds],
  );
}

/** Every stored track of these albums, read before `pruneAlbums` takes them. */
export async function tracksOfAlbums(db: Database, albumIds: readonly string[]): Promise<MirroredTrackRow[]> {
  const rows: MirroredTrackRow[] = [];
  const chunkSize = SQLITE_MAX_VARIABLES - 1;
  for (let start = 0; start < albumIds.length; start += chunkSize) {
    const chunk = albumIds.slice(start, start + chunkSize);
    rows.push(
      ...(await db.select<MirroredTrackRow[]>(
        `SELECT id, file_path FROM tracks WHERE album_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY id`,
        chunk,
      )),
    );
  }
  return rows;
}
