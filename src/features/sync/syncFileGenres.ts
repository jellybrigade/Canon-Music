import type Database from "@tauri-apps/plugin-sql";
import type { NavidromeTrack } from "../../clients/navidrome";
import { executeBatched } from "../../lib/dbBatch";

function nameOf(entry: unknown): unknown {
  return typeof entry === "object" && entry !== null && "name" in entry ? entry.name : undefined;
}

/** The track's file genres in the file's order: OpenSubsonic's full list, then the single genre if the list lacks it. */
export function fileGenresOf(track: NavidromeTrack): string[] {
  const listed: unknown[] = [...(Array.isArray(track.genres) ? track.genres.map(nameOf) : []), track.genre];
  const names: string[] = [];
  for (const name of listed) {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (trimmed && !names.includes(trimmed)) names.push(trimmed);
  }
  return names;
}

type StoredGenreRow = { track_id: string; raw_value: string; position: number | null };

/**
 * Makes each track's server genre rows match its file list, writing only what differs; rows of
 * other sources stay. An album whose file genres changed is marked due for re-normalizing, with
 * its shown genres kept until then.
 */
export async function writeFileGenres(
  db: Database,
  serverId: string,
  albumDbId: string,
  tracks: readonly NavidromeTrack[],
): Promise<void> {
  const wanted = new Map(tracks.map((track) => [`${serverId}:${track.id}`, fileGenresOf(track)]));
  const storedRows = await db.select<StoredGenreRow[]>(
    `SELECT tt.track_id, tt.raw_value, tt.position
     FROM track_tags tt
     JOIN tracks t ON t.id = tt.track_id
     WHERE t.album_id = ? AND tt.source = 'server' AND tt.kind = 'genre'`,
    [albumDbId],
  );
  const stored = new Map<string, Map<string, number | null>>();
  for (const row of storedRows) {
    if (!wanted.has(row.track_id)) continue;
    const positions = stored.get(row.track_id) ?? new Map<string, number | null>();
    positions.set(row.raw_value, row.position);
    stored.set(row.track_id, positions);
  }

  const upserts: unknown[][] = [];
  const deletes: unknown[][] = [];
  for (const [trackId, names] of wanted) {
    const positions = stored.get(trackId);
    names.forEach((name, position) => {
      if (positions?.get(name) !== position) upserts.push([trackId, name, position]);
    });
    for (const name of positions?.keys() ?? []) {
      if (!names.includes(name)) deletes.push([trackId, name]);
    }
  }
  if (upserts.length === 0 && deletes.length === 0) return;

  // Marked first: a write cut short after this still leaves the album to be re-derived.
  await db.execute(
    `UPDATE albums SET computed_at = NULL, normalized_tags_json =
       CASE WHEN json_valid(normalized_tags_json) THEN json_set(normalized_tags_json, '$.computed_at', 0) END
     WHERE id = ?`,
    [albumDbId],
  );
  await executeBatched(
    db,
    upserts,
    "(?, 'genre', ?, 'server', ?)",
    3,
    (placeholders) =>
      `INSERT INTO track_tags (track_id, kind, raw_value, source, position) VALUES ${placeholders}
       ON CONFLICT(track_id, kind, raw_value, source) DO UPDATE SET position = excluded.position`,
  );
  await executeBatched(
    db,
    deletes,
    "(?, ?)",
    2,
    (placeholders) =>
      `DELETE FROM track_tags WHERE source = 'server' AND kind = 'genre'
         AND (track_id, raw_value) IN (VALUES ${placeholders})`,
  );
}
