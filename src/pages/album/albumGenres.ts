import { useQuery } from "@tanstack/react-query";
import type Database from "@tauri-apps/plugin-sql";
import { useMemo } from "react";
import type { DisplayGenre, GenreGroups } from "../../components/AlbumGenreEditor";
import { getDb } from "../../db";
import { rawGenreId, tagMatchKey } from "../../features/tags/lib/canonicalize";
import { isYearLikeGenre, type NormalizedTags, type TagSource } from "../../features/tags/lib/tagNormalize";
import { applyGenreMappings, type GenreMappings, mappedGenreName } from "../../hooks/useGenreDisplay";
import { useBoolSetting } from "../../hooks/useSetting";
import { QK } from "../../lib/queryKeys";
import type { TrackRow } from "../../types/library";

export interface TrackGenre {
  display: string;
  canonicalId: string;
}

export function trackGenres(
  track: TrackRow,
  trackTagGenresMap: Map<string, TrackGenre[]>,
  genreMappings: GenreMappings | null,
): TrackGenre[] {
  return (
    trackTagGenresMap.get(track.id) ??
    applyGenreMappings(track.genre, genreMappings).map((g) => ({
      display: g,
      canonicalId: rawGenreId(g),
    }))
  );
}

export type RawSourcesByCanonicalId = Map<string, Array<{ raw_value: string; source: string }>>;

/** A genre chip's tooltip: every tag spelling behind it and its source. */
export function rawSourcesTitle(rawSources: RawSourcesByCanonicalId, canonicalId: string | null): string | undefined {
  const sources = canonicalId === null ? [] : (rawSources.get(canonicalId) ?? []);
  if (sources.length === 0) return undefined;
  return sources.map((r) => `"${r.raw_value}" (${r.source === "server" ? "file" : r.source})`).join(", ");
}

type TrackTagGenreRow = { track_id: string; raw_value: string; canonical_id: string | null; source: string };

/** Each track's genre rows, file genres first in the file's order. */
export function readTrackTagGenreRows(db: Pick<Database, "select">, albumId: string): Promise<TrackTagGenreRow[]> {
  return db.select<TrackTagGenreRow[]>(
    `SELECT tt.track_id, tt.raw_value, tt.canonical_id, tt.source
     FROM track_tags tt
     JOIN tracks t ON tt.track_id = t.id
     WHERE t.album_id = ? AND tt.kind = 'genre'
     ORDER BY tt.track_id,
              CASE tt.source WHEN 'server' THEN 0 WHEN 'lastfm-track' THEN 1 ELSE 2 END,
              tt.position, tt.raw_value`,
    [albumId],
  );
}

export function useTrackTagGenres(albumId: string, genreMappings: GenreMappings | null) {
  const [skipYearGenres] = useBoolSetting("tags.skip_year_genres", true);
  // Decorative: unreadable, each track falls back to its own genre field in `trackGenres`.
  const { data: trackTagRows = [] } = useQuery({
    queryKey: QK.trackTagsAlbum(albumId),
    queryFn: async () => readTrackTagGenreRows(await getDb(), albumId),
    staleTime: Infinity,
  });

  return useMemo(() => {
    const map = new Map<string, TrackGenre[]>();
    for (const row of trackTagRows) {
      if (skipYearGenres && isYearLikeGenre(row.raw_value)) continue;
      const display = mappedGenreName(row.raw_value, genreMappings);
      if (display == null) continue;
      if (!map.has(row.track_id)) map.set(row.track_id, []);
      const genres = map.get(row.track_id)!;
      if (!genres.some((g) => g.display === display)) {
        genres.push({ display, canonicalId: row.canonical_id ?? rawGenreId(row.raw_value) });
      }
    }
    return map;
  }, [trackTagRows, genreMappings, skipYearGenres]);
}

export function useRawSourcesByCanonicalId(albumId: string): RawSourcesByCanonicalId {
  // Decorative: an unreadable read only hides which sources named each genre.
  const { data: rawSourceRows = [] } = useQuery({
    queryKey: QK.albumGenreRawSources(albumId),
    queryFn: async () => {
      const db = await getDb();
      return db.select<{ canonical_id: string; raw_value: string; source: string }[]>(
        `SELECT DISTINCT tt.canonical_id, tt.raw_value, tt.source
         FROM tracks t JOIN track_tags tt ON tt.track_id = t.id
         WHERE t.album_id = ? AND tt.kind = 'genre'`,
        [albumId],
      );
    },
    staleTime: Infinity,
  });

  return useMemo(() => {
    const map: RawSourcesByCanonicalId = new Map();
    for (const r of rawSourceRows) {
      if (!map.has(r.canonical_id)) map.set(r.canonical_id, []);
      map.get(r.canonical_id)!.push({ raw_value: r.raw_value, source: r.source });
    }
    return map;
  }, [rawSourceRows]);
}

// Same query key + shape as TagDrawer's useAlbumUnmatchedGenres so the cache is shared.
export function useUnmatchedGenreCount(albumId: string): number {
  // Decorative: an unreadable read only hides the unmatched count badge.
  const { data: unmatchedGenres = [] } = useQuery({
    queryKey: QK.albumUnmatchedGenres(albumId),
    queryFn: async () => {
      const db = await getDb();
      return db.select<{ raw_value: string; source: string }[]>(
        `SELECT DISTINCT ug.raw_value, ug.source
         FROM album_unresolved_genres ug
         WHERE ug.album_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM tag_mappings tm
             WHERE tm.raw_value = ug.raw_value AND tm.kind = 'genre'
           )
         ORDER BY ug.source, ug.raw_value`,
        [albumId],
      );
    },
    staleTime: Infinity,
  });
  return unmatchedGenres.length;
}

export function buildDisplayGenres(
  normalizedTags: NormalizedTags | null | undefined,
  tracks: Pick<TrackRow, "genre">[] | undefined,
  genreMappings: GenreMappings | null,
): DisplayGenre[] {
  let raw: DisplayGenre[];
  if (normalizedTags) {
    raw = normalizedTags.genres;
  } else if (tracks) {
    raw = tracks.flatMap((t) => (t.genre ? [{ id: null, name: t.genre }] : []));
  } else {
    return [];
  }
  // Any chip already in the header, scenes and descriptors included, by spelling group.
  const shownKeys = new Set(
    normalizedTags
      ? [...normalizedTags.genres, ...normalizedTags.scenes, ...normalizedTags.descriptors]
          .filter((tag) => tag.id !== null)
          .map((tag) => tagMatchKey(tag.name))
      : [],
  );
  const result: DisplayGenre[] = [];
  for (const genre of raw) {
    if (genre.id !== null) {
      result.push(genre);
      continue;
    }
    const mapped = mappedGenreName(genre.name, genreMappings);
    if (mapped == null) continue; // undefined = no decision yet, null = ignored
    const key = tagMatchKey(mapped);
    if (shownKeys.has(key)) continue;
    shownKeys.add(key);
    result.push(genre);
  }
  return result;
}

type GenreGroupKey = Exclude<keyof GenreGroups, "multiSource">;

const GROUP_OF_SOURCE: Record<TagSource, GenreGroupKey> = {
  manual: "manual",
  file: "file",
  lastfm: "lastfm",
  "lastfm-track": "unsourced",
  musicbrainz: "musicbrainz",
  discogs: "discogs",
  "musicbrainz-folksonomy": "folksonomy",
};

export function groupGenresBySource(displayGenres: DisplayGenre[]): GenreGroups {
  const groups: Record<GenreGroupKey, DisplayGenre[]> = {
    manual: [],
    file: [],
    lastfm: [],
    musicbrainz: [],
    discogs: [],
    folksonomy: [],
    unsourced: [],
  };
  for (const genre of displayGenres) {
    groups[genre.source === undefined ? "unsourced" : GROUP_OF_SOURCE[genre.source]].push(genre);
  }
  const nonEmptyCount = Object.values(groups).filter((group) => group.length > 0).length;
  return { ...groups, multiSource: nonEmptyCount > 1 };
}
