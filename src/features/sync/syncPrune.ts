import type Database from "@tauri-apps/plugin-sql";
import { deleteTrackRowsSql, prunedTrackIdTables, purgedTrackIdTables } from "../../db/trackIdTables";
import { executeIdChunks, SQLITE_MAX_VARIABLES } from "../../lib/dbBatch";
import { forYouLocksKey } from "../../lib/forYouGroups";
import { artistInLibrarySql } from "../../lib/libraryArtists";
import { openSubsonicExtensionsKey } from "../../lib/sessionStateKeys";
import { escapeLike } from "../../lib/sql";

// Which tables carry track-keyed rows, and why the user's own rows are spared, is
// db/trackIdTables.ts. album_identity/album_user_genres/album_cover_overrides are spared for the same reason.
async function deleteTracksByIds(db: Database, trackIds: readonly string[]): Promise<void> {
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

// Subselects on server_id, dependents first. Global/artist-name-keyed user tables
// (artist_identity/covers/aliases, radio_signal_cache, tag_mappings, user_tree_nodes) are spared.
// Track-keyed rows go by id prefix: scrobbles outlive a track prune, so their track row may be gone.
export async function purgeServerData(db: Database, serverId: string): Promise<void> {
  for (const { table, column } of purgedTrackIdTables()) {
    await db.execute(`DELETE FROM ${table} WHERE ${column} LIKE ? ESCAPE '\\'`, [`${escapeLike(serverId)}:%`]);
  }
  const viaAlbums = (table: string, column: string) =>
    `DELETE FROM ${table} WHERE ${column} IN (SELECT id FROM albums WHERE server_id = ?)`;
  const statements = [
    "DELETE FROM tracks WHERE server_id = ?",
    viaAlbums("loved_albums", "album_id"),
    viaAlbums("album_genres", "album_id"),
    viaAlbums("album_unresolved_genres", "album_id"),
    viaAlbums("album_genre_exclusions", "album_id"),
    viaAlbums("album_user_genres", "album_id"),
    viaAlbums("album_identity", "album_id"),
    viaAlbums("album_covers", "album_id"),
    "DELETE FROM album_release_lookups WHERE server_id = ?",
    "DELETE FROM album_discogs WHERE server_id = ?",
    "DELETE FROM album_cover_overrides WHERE server_id = ?",
    "DELETE FROM albums WHERE server_id = ?",
    "DELETE FROM playlist_resume WHERE playlist_id IN (SELECT id FROM playlists WHERE server_id = ?)",
    "DELETE FROM playlist_tracks WHERE playlist_id IN (SELECT id FROM playlists WHERE server_id = ?)",
    "DELETE FROM playlists WHERE server_id = ?",
    "DELETE FROM artists WHERE server_id = ?",
    "DELETE FROM pinned_albums WHERE server_id = ?",
    "DELETE FROM pinned_artists WHERE server_id = ?",
    "DELETE FROM recent_albums WHERE server_id = ?",
    "DELETE FROM recent_artists WHERE server_id = ?",
  ];
  for (const sql of statements) {
    await db.execute(sql, [serverId]);
  }
  await db.execute("DELETE FROM settings WHERE key IN (?, ?)", [
    openSubsonicExtensionsKey(serverId),
    forYouLocksKey(serverId),
  ]);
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
    await purgeServerData(db, serverId);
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
  // An album that returned no tracks is far more likely a server hiccup than a
  // genuinely empty album, and `NOT IN ()` cannot be expressed anyway.
  if (keepTrackIds.length === 0) return 0;
  // A NOT IN cannot be chunked without each chunk deleting what the others keep.
  // Real album track lists are orders of magnitude below the ceiling; if one
  // somehow is not, skip the prune rather than corrupt the table.
  if (keepTrackIds.length >= SQLITE_MAX_VARIABLES - 1) return 0;
  const placeholders = keepTrackIds.map(() => "?").join(", ");
  const stale = await db.select<{ id: string }[]>(
    `SELECT id FROM tracks WHERE album_id = ? AND id NOT IN (${placeholders})`,
    [albumDbId, ...keepTrackIds],
  );
  if (stale.length === 0) return 0;
  await deleteTracksByIds(
    db,
    stale.map((r) => r.id),
  );
  return stale.length;
}
