import { invoke } from "@tauri-apps/api/core";
import type Database from "@tauri-apps/plugin-sql";
import { fetchAlbumTags, fetchArtistGenreTags } from "../../../clients/lastfm";
import type { MbGenre } from "../../../clients/musicbrainz";
import { getMinFolksonomyCount } from "../../../clients/musicbrainz";
import { getDb } from "../../../db";
import { executeBatched } from "../../../lib/dbBatch";
import { currentLookupSql } from "../../../lib/releaseLookupSql";
import { isArtistNameTag } from "./artistNameTag";
import {
  type CanonTree,
  findCanonicalSync,
  getAncestorIds,
  getCanonTree,
  rawGenreId,
  sqlNormExpression,
  tagMatchKey,
} from "./canonicalize";
import { tagWeightSql } from "./fileGenreWeight";
import { getManualMappings } from "./manualMappings";
import { bucketize } from "./tagBuckets";

export type TagSource =
  | "file"
  | "lastfm"
  | "lastfm-track"
  | "manual"
  | "musicbrainz"
  | "discogs"
  | "musicbrainz-folksonomy";

const SOURCE_CONFIDENCE: Record<TagSource, number> = {
  manual: 1.0,
  file: 1.0,
  lastfm: 0.8,
  "lastfm-track": 0.6,
  musicbrainz: 0.7,
  discogs: 0.65,
  "musicbrainz-folksonomy": 0.6,
};

// Shown genres fill in this order up to the cap; consensus-promoted track genres count as Last.fm.
const SOURCE_DISPLAY_RANK: Record<TagSource, number> = {
  manual: 0,
  file: 1,
  lastfm: 2,
  "lastfm-track": 2,
  musicbrainz: 3,
  discogs: 4,
  "musicbrainz-folksonomy": 5,
};

/** Fills an album's unmapped external tags from tag_mappings: a manual decision beats an automatic one. */
export const APPLY_TAG_MAPPINGS_SQL = `
  UPDATE track_tags
  SET canonical_id = (
    SELECT tm.canonical_id FROM tag_mappings tm
    WHERE tm.norm_value = ${sqlNormExpression("track_tags.raw_value")}
      AND tm.kind = track_tags.kind
      AND tm.canonical_id NOT IN ('__accepted__', '__ignored__')
    ORDER BY tm.locked DESC, tm.source = 'manual' DESC, tm.raw_value
    LIMIT 1
  )
  WHERE source IN ('lastfm', 'lastfm-track', 'musicbrainz', 'discogs', 'musicbrainz-folksonomy')
    AND canonical_id IS NULL
    AND track_id IN (SELECT id FROM tracks WHERE album_id = ?)`;

type AlbumTagRow = { trackId: string; rawValue: string; source: TagSource };

/**
 * Makes the album's genre rows of the sources normalization fetches match `wanted`, writing only what differs, so a
 * kept row keeps its `canonical_id`. File and per-track rows belong to other writers and stay.
 */
async function writeFetchedAlbumTags(db: Database, albumId: string, wanted: readonly AlbumTagRow[]): Promise<void> {
  const keyOf = ({ trackId, rawValue, source }: AlbumTagRow) => JSON.stringify([trackId, source, rawValue]);
  const stored = await db.select<AlbumTagRow[]>(
    `SELECT tt.track_id AS trackId, tt.raw_value AS rawValue, tt.source
     FROM track_tags tt
     JOIN tracks t ON t.id = tt.track_id
     WHERE t.album_id = ? AND tt.kind = 'genre'
       AND tt.source IN ('lastfm', 'musicbrainz', 'discogs', 'musicbrainz-folksonomy')`,
    [albumId],
  );
  const storedKeys = new Set(stored.map(keyOf));
  const wantedKeys = new Set(wanted.map(keyOf));
  const toParams = ({ trackId, rawValue, source }: AlbumTagRow) => [trackId, rawValue, source];
  await executeBatched(
    db,
    wanted.filter((row) => !storedKeys.has(keyOf(row))).map(toParams),
    "(?, 'genre', ?, ?)",
    3,
    (placeholders) => `INSERT OR IGNORE INTO track_tags (track_id, kind, raw_value, source) VALUES ${placeholders}`,
  );
  await executeBatched(
    db,
    stored.filter((row) => !wantedKeys.has(keyOf(row))).map(toParams),
    "(?, ?, ?)",
    3,
    (placeholders) =>
      `DELETE FROM track_tags WHERE kind = 'genre' AND (track_id, raw_value, source) IN (VALUES ${placeholders})`,
  );
}

export async function rebuildTagVocabCache(): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM tag_vocab_cache");
  await db.execute(`
    INSERT INTO tag_vocab_cache (norm_value, raw_value, kind, album_count, sources)
    SELECT
      ${sqlNormExpression("tt.raw_value")},
      tt.raw_value,
      tt.kind,
      COUNT(DISTINCT tr.album_id),
      GROUP_CONCAT(DISTINCT CASE WHEN tt.source = 'server' THEN 'file' ELSE tt.source END)
    FROM track_tags tt
    JOIN tracks tr ON tr.id = tt.track_id
    GROUP BY ${sqlNormExpression("tt.raw_value")}, tt.kind
  `);
}

export interface NormalizedTag {
  id: string | null;
  name: string;
  source: TagSource;
  confidence: number;
}

export interface NormalizedTags {
  genres: NormalizedTag[];
  descriptors: NormalizedTag[];
  scenes: NormalizedTag[];
  computed_at: number;
}

const STALE_DAYS_DEFAULT = 30;
const CAPS = { genres: 6, descriptors: 6, scenes: 4 };

const YEAR_LIKE_RE = /^\d{4}s?$|^\d{2}s$|^'\d{2}s$/i;
export function isYearLikeGenre(s: string): boolean {
  return YEAR_LIKE_RE.test(s.trim());
}

export async function getSkipYearGenres(): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>("SELECT value FROM settings WHERE key = 'tags.skip_year_genres'");
  return rows[0] ? rows[0].value === "true" : true;
}

export async function readNormalizedTags(albumId: string): Promise<NormalizedTags | null> {
  const db = await getDb();
  type Row = { normalized_tags_json: string | null };
  const rows = await db.select<Row[]>("SELECT normalized_tags_json FROM albums WHERE id = ?", [albumId]);
  const json = rows[0]?.normalized_tags_json;
  if (!json) return null;
  // If album_genres is empty, the filter pipeline is broken, force re-normalization.
  type CountRow = { n: number };
  const countRows = await db.select<CountRow[]>("SELECT COUNT(*) AS n FROM album_genres WHERE album_id = ?", [albumId]);
  if ((countRows[0]?.n ?? 0) === 0) return null;
  return JSON.parse(json) as NormalizedTags;
}

async function readStoredLastfmTags(db: Database, albumId: string): Promise<string[]> {
  const rows = await db.select<{ raw_value: string }[]>(
    `SELECT DISTINCT tt.raw_value
     FROM track_tags tt
     JOIN tracks t ON t.id = tt.track_id
     WHERE t.album_id = ? AND tt.kind = 'genre' AND tt.source = 'lastfm'
     ORDER BY tt.raw_value`,
    [albumId],
  );
  return rows.map((r) => r.raw_value);
}

async function readComputedAt(db: Database, albumId: string): Promise<number | null> {
  const rows = await db.select<{ computed_at: number | null }[]>("SELECT computed_at FROM albums WHERE id = ?", [
    albumId,
  ]);
  return rows[0]?.computed_at ?? null;
}

export function isStale(tags: NormalizedTags | null, staleDays = STALE_DAYS_DEFAULT): boolean {
  if (!tags) return true;
  return Date.now() - tags.computed_at * 1000 > staleDays * 24 * 60 * 60 * 1000;
}

const inFlightPromises = new Map<string, Promise<NormalizedTags>>();

export interface GenreResolutionInput {
  tree: CanonTree;
  userGenres: { canonical_id: string; name: string }[];
  entries: { name: string; source: TagSource; weight?: number }[];
  manualMap: ReadonlyMap<string, string>;
  excludedIds: Set<string>;
}

export function resolveGenreTags({ tree, userGenres, entries, manualMap, excludedIds }: GenreResolutionInput): {
  mapped: NormalizedTag[];
  unmapped: NormalizedTag[];
} {
  const seenIds = new Set<string>();
  const mapped: NormalizedTag[] = [];
  const unmapped: NormalizedTag[] = [];

  // User-entered genres take highest priority, injected first so seenIds blocks duplicates
  for (const row of userGenres) {
    const node = tree.byId.get(row.canonical_id);
    if (!node) {
      unmapped.push({ id: null, name: row.name, source: "manual", confidence: 1.0 });
      continue;
    }
    if (seenIds.has(node.id)) continue;
    seenIds.add(node.id);
    mapped.push({ id: node.id, name: node.name, source: "manual", confidence: 1.0 });
  }

  for (const entry of entries) {
    const manualId = manualMap.get(tagMatchKey(entry.name));
    const confidence = SOURCE_CONFIDENCE[entry.source] * (entry.weight ?? 1);

    if (manualId === "__ignored__") continue;

    if (manualId && manualId !== "__accepted__") {
      const node = tree.byId.get(manualId);
      if (!node) {
        unmapped.push({ id: null, name: entry.name, source: entry.source, confidence });
      } else if (!seenIds.has(node.id) && !excludedIds.has(node.id)) {
        seenIds.add(node.id);
        mapped.push({ id: node.id, name: node.name, source: entry.source, confidence });
      }
    } else {
      const match = findCanonicalSync(entry.name, "genre", tree);
      if (match.node && !seenIds.has(match.node.id) && !excludedIds.has(match.node.id)) {
        seenIds.add(match.node.id);
        mapped.push({ id: match.node.id, name: match.node.name, source: entry.source, confidence });
      } else if (!match.node) {
        unmapped.push({ id: null, name: entry.name, source: entry.source, confidence });
      }
    }
  }

  return { mapped, unmapped };
}

/** Re-derives the album's genres from every stored source; reads its own inputs so no caller can leave one out. */
export async function normalizeAlbum(albumId: string): Promise<NormalizedTags> {
  const existing = inFlightPromises.get(albumId);
  if (existing) return existing;
  const promise = _doNormalizeAlbum(albumId).finally(() => inFlightPromises.delete(albumId));
  inFlightPromises.set(albumId, promise);
  return promise;
}

/** For callers that just wrote an input: a run already in flight may have read before the write, so wait it out and run again. */
export async function renormalizeAlbum(albumId: string): Promise<NormalizedTags> {
  // The fresh run reports its own failure; the earlier one belongs to whoever started it.
  await inFlightPromises.get(albumId)?.catch(() => undefined);
  return normalizeAlbum(albumId);
}

type NormalizeInputRow = {
  name: string;
  artist: string | null;
  lastfm_artist_name: string | null;
  lastfm_album_name: string | null;
  combined_genres_json: string | null;
  combined_tags_json: string | null;
  discogs_styles_json: string | null;
};

function parseStoredList<T>(json: string | null): T[] {
  if (json === null) return [];
  try {
    return JSON.parse(json) as T[];
  } catch {
    return [];
  }
}

async function _doNormalizeAlbum(albumId: string): Promise<NormalizedTags> {
  const db = await getDb();
  const inputRows = await db.select<NormalizeInputRow[]>(
    `SELECT a.name, a.artist, ai.lastfm_artist_name, ai.lastfm_album_name, ai.combined_genres_json, ai.combined_tags_json,
            d.styles_json AS discogs_styles_json
     FROM albums a
     LEFT JOIN album_identity ai ON ai.album_id = a.id
     LEFT JOIN album_discogs d ON ${currentLookupSql("d", "a")} AND d.status = 'found'
     WHERE a.id = ?`,
    [albumId],
  );
  const input = inputRows[0];
  if (input === undefined) throw new Error(`normalizeAlbum: album ${albumId} is not in the library`);
  const tree = await getCanonTree();
  const skipYearGenres = await getSkipYearGenres();

  // File genres in the files' order: summed over the album's tracks, so a genre first on most of them leads.
  type TagRow = { raw_value: string; weight: number };
  const fileTagRows = await db.select<TagRow[]>(
    `SELECT tt.raw_value, MAX(${tagWeightSql("tt")}) AS weight
     FROM track_tags tt
     JOIN tracks t ON t.id = tt.track_id
     WHERE t.album_id = ? AND tt.kind = 'genre' AND tt.source IN ('server', 'manual')
     GROUP BY tt.raw_value
     ORDER BY SUM(CASE WHEN tt.source = 'server' THEN ${tagWeightSql("tt")} ELSE 0 END) DESC, tt.raw_value`,
    [albumId],
  );

  // Manual mappings override auto tree-matching. Cached across albums, dropped by
  // whatever mutation writes tag_mappings (see src/features/tags/lib/manualMappings.ts).
  const manualMap = await getManualMappings("genre");

  const lfmArtist = input.lastfm_artist_name ?? input.artist ?? "";
  const lfmAlbum = input.lastfm_album_name ?? input.name;

  let lastfmRaw: string[] = [];
  // A Last.fm outage is not "no tags": keep the album's earlier Last.fm tags and leave it due.
  let isLastfmUnanswered = false;
  try {
    const result = await fetchAlbumTags(lfmArtist, lfmAlbum);
    // Without a key nothing was asked: the tags fetched while there was one still stand.
    lastfmRaw = result.isUnasked ? await readStoredLastfmTags(db, albumId) : result.genres;
    if (lastfmRaw.length === 0 && !result.isUnasked) {
      const stripped = lfmAlbum.replace(/\s*[([].*?[)\]]\s*$/, "").trim();
      if (stripped && stripped !== lfmAlbum) {
        const retry = await fetchAlbumTags(lfmArtist, stripped);
        lastfmRaw = retry.genres;
      }
    }
  } catch (e) {
    console.warn(`normalizeAlbum: Last.fm fetch failed for "${lfmArtist} - ${lfmAlbum}":`, e);
    isLastfmUnanswered = true;
    lastfmRaw = await readStoredLastfmTags(db, albumId);
  }

  const mbRaw = parseStoredList<MbGenre>(input.combined_genres_json).map((genre) => genre.name);
  const discogsRaw = parseStoredList<string>(input.discogs_styles_json);
  const minFolksonomy = await getMinFolksonomyCount();
  const mbFolkRaw = parseStoredList<MbGenre>(input.combined_tags_json)
    .filter((tag) => tag.count >= minFolksonomy)
    .map((tag) => tag.name);

  // Artist tags as last resort: only when no file tags AND no album/MB tags exist
  if (
    !isLastfmUnanswered &&
    fileTagRows.length === 0 &&
    lastfmRaw.length === 0 &&
    mbRaw.length === 0 &&
    discogsRaw.length === 0 &&
    mbFolkRaw.length === 0
  ) {
    try {
      const artistTags = await fetchArtistGenreTags(lfmArtist);
      lastfmRaw.push(...artistTags);
    } catch (e) {
      console.warn(`normalizeAlbum: artist tag fallback failed for "${lfmArtist}":`, e);
      isLastfmUnanswered = true;
      lastfmRaw = await readStoredLastfmTags(db, albumId);
    }
  }

  type TrackIdRow = { id: string };
  const albumTracks = await db.select<TrackIdRow[]>("SELECT id FROM tracks WHERE album_id = ?", [albumId]);

  // Consensus promotion: per-track Last.fm genres that appear on ≥50% of the album's
  // tracks are promoted into the album genre pipeline with lastfm-level confidence.
  // Genres below the threshold are kept radio-only (track_tags only, not album_genres).
  const TRACK_GENRE_ALBUM_CONSENSUS = 0.5;
  type ConsensusRow = { canonical_id: string; track_count: number };
  const totalTrackCount = albumTracks.length;
  const consensusPromoted: string[] = [];
  if (totalTrackCount > 0) {
    const consensusRows = await db.select<ConsensusRow[]>(
      `SELECT tt.canonical_id, COUNT(DISTINCT tt.track_id) AS track_count
       FROM track_tags tt
       WHERE tt.track_id IN (SELECT id FROM tracks WHERE album_id = ?)
         AND tt.kind = 'genre'
         AND tt.source = 'lastfm-track'
         AND tt.canonical_id IS NOT NULL
       GROUP BY tt.canonical_id
       HAVING COUNT(DISTINCT tt.track_id) >= ?`,
      [albumId, Math.ceil(totalTrackCount * TRACK_GENRE_ALBUM_CONSENSUS)],
    );
    for (const row of consensusRows) {
      consensusPromoted.push(row.canonical_id);
    }
  }

  const artistNames = [input.artist, input.lastfm_artist_name];
  const isGenreCandidate = (raw: string) =>
    !(skipYearGenres && isYearLikeGenre(raw)) && !isArtistNameTag(raw, artistNames);

  type RawEntry = { name: string; source: TagSource; weight?: number };
  const byKey = new Map<string, RawEntry>();
  for (const row of fileTagRows) {
    if (skipYearGenres && isYearLikeGenre(row.raw_value)) continue;
    const key = tagMatchKey(row.raw_value);
    if (!byKey.has(key)) byKey.set(key, { name: row.raw_value, source: "file", weight: row.weight });
  }
  for (const raw of lastfmRaw) {
    if (!isGenreCandidate(raw)) continue;
    const k = tagMatchKey(raw);
    if (!byKey.has(k)) byKey.set(k, { name: raw, source: "lastfm" });
  }
  for (const raw of mbRaw) {
    if (!isGenreCandidate(raw)) continue;
    const k = tagMatchKey(raw);
    if (!byKey.has(k)) byKey.set(k, { name: raw, source: "musicbrainz" });
  }
  for (const raw of discogsRaw) {
    if (!isGenreCandidate(raw)) continue;
    const k = tagMatchKey(raw);
    if (!byKey.has(k)) byKey.set(k, { name: raw, source: "discogs" });
  }
  for (const raw of mbFolkRaw) {
    if (!isGenreCandidate(raw)) continue;
    const k = tagMatchKey(raw);
    if (!byKey.has(k)) byKey.set(k, { name: raw, source: "musicbrainz-folksonomy" });
  }
  // Inject consensus-promoted per-track genres (≥50% of tracks share them) at lastfm confidence.
  for (const canonId of consensusPromoted) {
    const node = tree.byId.get(canonId);
    if (!node) continue;
    const k = tagMatchKey(node.name);
    if (!byKey.has(k)) byKey.set(k, { name: node.name, source: "lastfm" });
  }

  // Write lastfm-sourced tags to track_tags so the vocab query can count them.
  // File tags get written during sync; lastfm tags must be written here or they
  // appear as orphaned in Cleanup even though normalization applies them.
  if (albumTracks.length > 0) {
    const fetchedTags: AlbumTagRow[] = [];
    for (const entry of byKey.values()) {
      if (entry.source === "file") continue;
      for (const track of albumTracks) {
        fetchedTags.push({ trackId: track.id, rawValue: entry.name, source: entry.source });
      }
    }
    await writeFetchedAlbumTags(db, albumId, fetchedTags);
    await db.execute(APPLY_TAG_MAPPINGS_SQL, [albumId]);
  }

  type ExclusionRow = { canonical_id: string };
  const exclusionRows = await db.select<ExclusionRow[]>(
    "SELECT canonical_id FROM album_genre_exclusions WHERE album_id = ?",
    [albumId],
  );
  const excludedIds = new Set(exclusionRows.map((r) => r.canonical_id));

  type UserGenreRow = { canonical_id: string; name: string };
  const userGenreRows = await db.select<UserGenreRow[]>(
    "SELECT canonical_id, name FROM album_user_genres WHERE album_id = ?",
    [albumId],
  );
  const { mapped, unmapped } = resolveGenreTags({
    tree,
    userGenres: userGenreRows,
    entries: [...byKey.values()],
    manualMap,
    excludedIds,
  });

  const buckets = bucketize(
    mapped.map((t) => t.id!),
    tree,
  );

  const mappedById = new Map<string, NormalizedTag>(mapped.map((t) => [t.id!, t]));

  function fromIds(ids: string[], cap: number): NormalizedTag[] {
    return ids
      .flatMap((id) => mappedById.get(id) ?? [])
      .sort((left, right) => SOURCE_DISPLAY_RANK[left.source] - SOURCE_DISPLAY_RANK[right.source])
      .slice(0, cap);
  }

  const genreTags = fromIds(buckets.genres, CAPS.genres);
  const unmappedFill = [...unmapped]
    .filter((t) => t.source === "file")
    .sort((a, b) => (a.source === b.source ? 0 : a.source === "file" ? -1 : 1))
    .slice(0, Math.max(0, CAPS.genres - genreTags.length));

  // Left as it was when Last.fm didn't answer, so the album stays due; 0 in the JSON reads as stale.
  const computedAt = isLastfmUnanswered ? await readComputedAt(db, albumId) : Math.floor(Date.now() / 1000);
  const normalizedTags: NormalizedTags = {
    genres: [...genreTags, ...unmappedFill],
    descriptors: fromIds(buckets.descriptors, CAPS.descriptors),
    scenes: fromIds(buckets.scenes, CAPS.scenes),
    computed_at: computedAt ?? 0,
  };

  // Build the resolved rows: direct leaves first
  type AlbumGenreRow = { canonical_id: string; relation: "direct" | "ancestor"; name: string };
  const genreRows: AlbumGenreRow[] = [];
  const seenGenreIds = new Set<string>();

  for (const tag of mapped) {
    if (!tag.id) continue;
    const node = tree.byId.get(tag.id);
    if (!node) continue;

    if (!seenGenreIds.has(tag.id)) {
      seenGenreIds.add(tag.id);
      genreRows.push({ canonical_id: tag.id, relation: "direct", name: node.name });
    }

    for (const ancestorId of getAncestorIds(node, tree.byId)) {
      if (seenGenreIds.has(ancestorId)) continue;
      seenGenreIds.add(ancestorId);
      const ancestor = tree.byId.get(ancestorId);
      if (!ancestor) continue;
      genreRows.push({ canonical_id: ancestorId, relation: "ancestor", name: ancestor.name });
    }
  }

  // Unmapped raw tags get a synthetic raw: id so they're filterable
  for (const tag of unmapped) {
    const syntheticId = rawGenreId(tag.name);
    if (!seenGenreIds.has(syntheticId)) {
      seenGenreIds.add(syntheticId);
      genreRows.push({ canonical_id: syntheticId, relation: "direct", name: tag.name });
    }
  }

  // One Rust transaction: a reader between the pool's DELETE and INSERT saw the album with no genres.
  await invoke<void>("replace_album_genres", {
    write: {
      albumId,
      genres: genreRows
        .filter((row) => !excludedIds.has(row.canonical_id))
        .map((row) => ({ canonicalId: row.canonical_id, relation: row.relation, name: row.name })),
      unresolved: unmapped.map((tag) => ({ rawValue: tag.name, source: tag.source })),
      normalizedTagsJson: JSON.stringify(normalizedTags),
      computedAt,
    },
  });

  return normalizedTags;
}
