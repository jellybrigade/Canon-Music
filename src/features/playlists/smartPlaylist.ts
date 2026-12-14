import { escapeLike } from "../../lib/sql";

const YEAR_MIN = 1900;
const YEAR_MAX = new Date().getFullYear() + 1;
const LIMIT_MAX = 500;

export { LIMIT_MAX, YEAR_MAX, YEAR_MIN };

export type GenreMode = "include" | "exclude";

export interface SmartFilters {
  name: string;
  limit: number;
  sort: string;
  artistContains: string;
  albumContains: string;
  titleContains: string;
  selectedGenres: string[];
  genreMode: GenreMode;
  yearFrom: number | null;
  yearTo: number | null;
  minPlayCount: number;
}

export const DEFAULT_SMART_FILTERS: SmartFilters = {
  name: "",
  limit: 50,
  sort: "+random",
  artistContains: "",
  albumContains: "",
  titleContains: "",
  selectedGenres: [],
  genreMode: "include",
  yearFrom: null,
  yearTo: null,
  minPlayCount: 0,
};

// Must not throw on malformed or legacy JSON. Merging over defaults covers rows written
// before a field existed (e.g. missing `genreMode`, `selectedGenres`); null means unusable JSON.
export function parseSmartFilters(rulesJson: string | null): SmartFilters | null {
  if (!rulesJson) return null;
  try {
    const parsed = JSON.parse(rulesJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const merged = { ...DEFAULT_SMART_FILTERS, ...(parsed as Partial<SmartFilters>) };
    if (!Array.isArray(merged.selectedGenres)) merged.selectedGenres = [];
    if (merged.genreMode !== "include" && merged.genreMode !== "exclude") merged.genreMode = "include";
    for (const key of ["name", "sort", "artistContains", "albumContains", "titleContains"] as const) {
      if (typeof merged[key] !== "string") merged[key] = DEFAULT_SMART_FILTERS[key];
    }
    for (const key of ["limit", "minPlayCount"] as const) {
      if (!Number.isFinite(merged[key])) merged[key] = DEFAULT_SMART_FILTERS[key];
    }
    for (const key of ["yearFrom", "yearTo"] as const) {
      if (merged[key] !== null && !Number.isFinite(merged[key])) merged[key] = null;
    }
    return merged;
  } catch {
    return null;
  }
}

export const SORT_OPTIONS = [
  { value: "+random", label: "Random" },
  { value: "-playcount", label: "Most played" },
  { value: "-year", label: "Newest first" },
  { value: "+year", label: "Oldest first" },
  { value: "+title", label: "Title A→Z" },
  { value: "-title", label: "Title Z→A" },
] as const;

// SQLite sorts NULL first ascending, so "Oldest first" would open with every undated track.
const SORT_SQL: Record<string, string> = {
  "+title": "t.title ASC",
  "-title": "t.title DESC",
  "-year": "t.year IS NULL, t.year DESC",
  "+year": "t.year IS NULL, t.year ASC",
  "-playcount": "t.play_count DESC",
};

// The id tiebreak keeps the LIMIT cut the same on every refresh; most tracks tie on plays and year.
function sortToSql(sort: string): string {
  const order = SORT_SQL[sort];
  return order ? `${order}, t.id` : "RANDOM()";
}

export function buildSmartQuery(filters: SmartFilters, serverId: string): { sql: string; params: (string | number)[] } {
  const conditions: string[] = ["t.server_id = ?"];
  const params: (string | number)[] = [serverId];

  if (filters.titleContains.trim()) {
    conditions.push("t.title LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(filters.titleContains.trim())}%`);
  }
  if (filters.artistContains.trim()) {
    conditions.push("t.artist LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(filters.artistContains.trim())}%`);
  }
  if (filters.albumContains.trim()) {
    conditions.push("a.name LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(filters.albumContains.trim())}%`);
  }

  if (filters.yearFrom !== null) {
    conditions.push("t.year >= ?");
    params.push(filters.yearFrom);
  }
  if (filters.yearTo !== null) {
    conditions.push("t.year <= ?");
    params.push(filters.yearTo);
  }

  if (filters.minPlayCount > 0) {
    conditions.push("t.play_count >= ?");
    params.push(filters.minPlayCount);
  }

  if (filters.selectedGenres.length > 0) {
    const placeholders = filters.selectedGenres.map(() => "?").join(", ");
    if (filters.genreMode === "include") {
      conditions.push(
        `t.album_id IN (SELECT album_id FROM album_genres WHERE relation = 'direct' AND canonical_id IN (${placeholders}))`,
      );
    } else {
      conditions.push(
        `(t.album_id IS NULL OR t.album_id NOT IN (SELECT album_id FROM album_genres WHERE relation = 'direct' AND canonical_id IN (${placeholders})))`,
      );
    }
    params.push(...filters.selectedGenres);
  }

  const where = conditions.join(" AND ");
  const order = sortToSql(filters.sort);
  const limit = Math.max(1, Math.min(LIMIT_MAX, filters.limit));

  const needsAlbumJoin = filters.albumContains.trim() !== "";
  const joinClause = needsAlbumJoin ? "LEFT JOIN albums a ON t.album_id = a.id" : "";

  const sql = `SELECT t.id FROM tracks t ${joinClause} WHERE ${where} ORDER BY ${order} LIMIT ${limit}`;
  return { sql, params };
}
