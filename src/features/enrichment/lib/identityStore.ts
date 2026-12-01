import type { MbGenre, MbReleaseDetail, MbReleaseGroupDetail } from "../../../clients/musicbrainz";
import type { Database as Db } from "../../../db";
import type { LocalTrack } from "./trackComparison";

/** No release group and no confirmation: the row automatic identify may still fill. */
export const UNIDENTIFIED_PREDICATE =
  "album_identity.mb_release_group_id IS NULL AND album_identity.confirmed_at IS NULL";

/** `track_count` and `duration_seconds` of album `a`, as `albumShapeOf` reads them: length 0 if any track lacks one. Counted per album, not over the whole tracks table. */
export const ALBUM_SHAPE_COLUMNS = `(SELECT COUNT(*) FROM tracks t WHERE t.album_id = a.id AND t.server_id = a.server_id) AS track_count,
  (SELECT CASE WHEN COUNT(*) = COUNT(NULLIF(t.duration, 0)) THEN COALESCE(SUM(t.duration), 0) ELSE 0 END
     FROM tracks t WHERE t.album_id = a.id AND t.server_id = a.server_id) AS duration_seconds`;

export interface SaveAlbumIdentityInput {
  albumId: string;
  mbReleaseGroupId: string | null;
  mbReleaseId: string | null;
  mbArtistId: string | null;
  lastfmArtistName: string | null;
  lastfmAlbumName: string | null;
  lastfmMatchConfirmed: boolean;
  combinedGenres: MbGenre[];
  combinedTags: MbGenre[];
  label: string | null;
  country: string | null;
  catalogNumber: string | null;
  barcode: string | null;
  releaseDate: string | null;
  firstReleaseDate: string | null;
  /** True when auto-identified silently (not user-confirmed via dialog). */
  autoMatched?: boolean;
  /** Our fuzzy match score * 100 at time of auto-lookup. */
  matchScore?: number | null;
}

type MbReleaseFacts = Pick<
  SaveAlbumIdentityInput,
  "label" | "country" | "catalogNumber" | "barcode" | "releaseDate" | "firstReleaseDate"
>;

/** What a MusicBrainz match says about the album; the release's own date falls back to the group's first. */
export function mbReleaseFacts(
  release: MbReleaseDetail | null | undefined,
  group: Pick<MbReleaseGroupDetail, "firstReleaseDate"> | null | undefined,
): MbReleaseFacts {
  const firstReleaseDate = group?.firstReleaseDate || null;
  return {
    label: release?.label ?? null,
    country: release?.country ?? null,
    catalogNumber: release?.catalogNumber ?? null,
    barcode: release?.barcode ?? null,
    releaseDate: release?.date || firstReleaseDate,
    firstReleaseDate,
  };
}

// Only the identity's own columns: the Last.fm bio stored beside them is keyed by release group and must survive a save.
const IDENTITY_COLUMNS = [
  "mb_release_group_id",
  "mb_release_id",
  "mb_artist_id",
  "lastfm_artist_name",
  "lastfm_album_name",
  "lastfm_match_confirmed",
  "combined_genres_json",
  "combined_tags_json",
  "label",
  "country",
  "catalog_number",
  "barcode",
  "release_date",
  "first_release_date",
  "confirmed_at",
  "auto_matched",
  "match_score",
  "looked_up_at",
] as const;

/**
 * Writes the album's identity. `onlyIfUnidentified` makes an automatic match land only on a row with no
 * release group and no confirmation, so it never replaces one the user chose or one already found.
 * `confirmedAt` lets bulk callers stamp one timestamp for every row.
 */
export async function upsertAlbumIdentity(
  db: Db,
  input: SaveAlbumIdentityInput & { confirmedAt?: number; onlyIfUnidentified?: boolean },
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db.execute(
    `INSERT INTO album_identity
       (album_id, ${IDENTITY_COLUMNS.join(", ")})
     VALUES (?, ${IDENTITY_COLUMNS.map(() => "?").join(", ")})
     ON CONFLICT(album_id) DO UPDATE SET ${IDENTITY_COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ")}
     ${input.onlyIfUnidentified ? `WHERE ${UNIDENTIFIED_PREDICATE}` : ""}`,
    [
      input.albumId,
      input.mbReleaseGroupId,
      input.mbReleaseId,
      input.mbArtistId,
      input.lastfmArtistName,
      input.lastfmAlbumName,
      input.lastfmMatchConfirmed ? 1 : 0,
      input.combinedGenres.length > 0 ? JSON.stringify(input.combinedGenres) : null,
      input.combinedTags.length > 0 ? JSON.stringify(input.combinedTags) : null,
      input.label,
      input.country,
      input.catalogNumber,
      input.barcode,
      input.releaseDate,
      input.firstReleaseDate,
      input.confirmedAt ?? now,
      input.autoMatched ? 1 : 0,
      input.matchScore ?? null,
      now,
    ],
  );
}

/** Records an automatic lookup that found no match; a row the user confirmed or one already matched is never touched. */
export async function recordFailedLookup(
  db: Db,
  { albumId, matchScore, lookedUpAt }: { albumId: string; matchScore: number; lookedUpAt: number },
): Promise<void> {
  await db.execute(
    `INSERT INTO album_identity (album_id, looked_up_at, match_score, auto_matched, lastfm_match_confirmed)
     VALUES (?, ?, ?, 0, 0)
     ON CONFLICT(album_id) DO UPDATE SET looked_up_at = excluded.looked_up_at, match_score = excluded.match_score
     WHERE ${UNIDENTIFIED_PREDICATE}`,
    [albumId, lookedUpAt, matchScore],
  );
}

export interface AlbumIdentifyFacts {
  artist: string;
  album: string;
  year: number | null;
  trackCount: number;
  durationSeconds: number;
  taggedReleaseMbid: string | null;
  isUnidentified: boolean;
  tracks: LocalTrack[];
}

/** The album's own facts as stored now (after any sync), on its own server; `null` when the album isn't there. */
export async function readAlbumIdentifyFacts(
  db: Db,
  { albumId, serverId }: { albumId: string; serverId: string },
): Promise<AlbumIdentifyFacts | null> {
  const rows = await db.select<
    {
      artist: string | null;
      name: string;
      year: number | null;
      mb_release_id: string | null;
      track_count: number;
      duration_seconds: number;
      is_unidentified: number;
    }[]
  >(
    `SELECT a.artist, a.name, a.year, a.mb_release_id, ${ALBUM_SHAPE_COLUMNS},
       (album_identity.album_id IS NULL OR (${UNIDENTIFIED_PREDICATE})) AS is_unidentified
     FROM albums a
     LEFT JOIN album_identity ON album_identity.album_id = a.id
     WHERE a.id = ? AND a.server_id = ?`,
    [albumId, serverId],
  );
  const row = rows[0];
  if (!row) return null;
  const tracks = await db.select<
    { title: string; duration: number | null; track_number: number | null; disc_number: number | null }[]
  >(
    `SELECT title, duration, track_number, disc_number FROM tracks
     WHERE album_id = ? AND server_id = ?
     ORDER BY disc_number IS NULL, disc_number, track_number IS NULL, track_number, id`,
    [albumId, serverId],
  );
  return {
    artist: row.artist ?? "",
    album: row.name,
    year: row.year,
    trackCount: row.track_count,
    durationSeconds: row.duration_seconds,
    taggedReleaseMbid: row.mb_release_id,
    isUnidentified: row.is_unidentified === 1,
    tracks: tracks.map((t) => ({
      title: t.title,
      durationSeconds: t.duration,
      trackNumber: t.track_number,
      discNumber: t.disc_number,
    })),
  };
}

/** MBID already confirmed for this artist elsewhere; disambiguates release groups that share a title across artists. */
export async function readConfirmedArtistMbid(db: Db, artistName: string): Promise<string | null> {
  const fromArtistIdentity = await db.select<{ mb_artist_id: string }[]>(
    "SELECT mb_artist_id FROM artist_identity WHERE artist_name = ? AND mb_artist_id IS NOT NULL",
    [artistName],
  );
  if (fromArtistIdentity[0]) return fromArtistIdentity[0].mb_artist_id;

  const fromAlbums = await db.select<{ mb_artist_id: string }[]>(
    `SELECT ai.mb_artist_id FROM album_identity ai
     INNER JOIN albums a ON a.id = ai.album_id
     WHERE a.artist = ? AND ai.mb_artist_id IS NOT NULL AND ai.auto_matched = 0
     ORDER BY ai.confirmed_at DESC, ai.album_id
     LIMIT 1`,
    [artistName],
  );
  return fromAlbums[0]?.mb_artist_id ?? null;
}
