// plugin-http rather than fetch so the User-Agent MB requires can be set. 1100 ms between
// requests; genres are RG plus the matched release only, not every pressing.

import { awaitHostBudget, makeHostBudget } from "../lib/hostBudget";
import { isMbid } from "../lib/mbid";
import { isTransientMbFailure, MB_MAX_ATTEMPTS, mbRetryDelayMs, parseRetryAfterMs } from "../lib/mbRetry";
import { boundedNativeFetch } from "./boundedFetch";

const MB_BASE = "https://musicbrainz.org/ws/2/";
// Kept in sync with tauri.conf.json / package.json version
const APP_VERSION = "0.1.0";
const USER_AGENT = `Canon/${APP_VERSION} ( https://github.com/jellybrigade/canon )`;

// MB enforces ≤ 1 req/sec; use 1100 ms for safe margin
const budget = makeHostBudget(1100);

export interface MbGenre {
  name: string;
  count: number;
}

export interface MbReleaseGroupCandidate {
  id: string;
  title: string;
  firstReleaseDate: string | null;
  primaryType: string | null;
  /** "Live", "Compilation", "Remix" and the like; empty for a plain studio release. */
  secondaryTypes: string[];
  /** The full credit as MB prints it ("Ski Aggu & Filow"), empty when MB credits nobody. */
  artistName: string;
  /** First credited artist. */
  artistMbid: string | null;
  /** MB's own Lucene relevance score (0-100). Tiebreaker only, use our fuzzy score as primary. */
  score: number | null;
}

export interface MbReleaseGroupDetail {
  id: string;
  title: string;
  firstReleaseDate: string | null;
  primaryType: string | null;
  artistName: string;
  artistMbid: string | null;
  genres: MbGenre[];
  tags: MbGenre[];
  releases: MbReleaseSummary[];
}

export interface MbReleaseSummary {
  id: string;
  title: string;
  date: string | null;
  country: string | null;
  /** Summed across every disc, as `MbReleaseDetail.trackCount`; null if MB listed no media. */
  trackCount: number | null;
}

export interface MbReleaseDetail {
  id: string;
  releaseGroupId: string | null;
  title: string;
  date: string | null;
  country: string | null;
  label: string | null;
  catalogNumber: string | null;
  barcode: string | null;
  genres: MbGenre[];
  tags: MbGenre[];
  /** Total track count summed across all media (discs), null if MB didn't report media. */
  trackCount: number | null;
  /** Every disc's tracks in release order; null if MB didn't report media. */
  tracks: MbReleaseTrack[] | null;
}

export interface MbReleaseTrack {
  disc: number;
  /** Position on its disc, from 1. */
  position: number;
  title: string;
  lengthSeconds: number | null;
}

export interface MbArtistCandidate {
  id: string;
  name: string;
  disambiguation: string | null;
  country: string | null;
  score: number | null;
}

export interface MbArtistDetail {
  id: string;
  name: string;
  disambiguation: string | null;
  country: string | null;
  genres: MbGenre[];
  /** "Person", "Group", "Orchestra", "Choir", "Character" or "Other". */
  type: string | null;
  /** Birth or formation date, as precise as MusicBrainz knows it ("1991", "1998-05-07"). */
  lifeSpanBegin: string | null;
  wikidataId: string | null;
}

/** A MusicBrainz answer other than 2xx; `status` tells an id MusicBrainz doesn't know (404) from a busy server. */
export class MusicBrainzError extends Error {
  constructor(
    path: string,
    readonly status: number,
    /** The server's Retry-After, when it sent one. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(`MusicBrainz ${path} returned ${status}`);
    this.name = "MusicBrainzError";
  }
}

// A rate limit or overload holds every MusicBrainz caller off, not just the one that saw it.
const COOLDOWN_STATUSES = new Set([429, 503]);

async function mbGet<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await mbGetOnce<T>(path, params);
    } catch (e) {
      if (!isTransientMbFailure(e)) throw e;
      const retryAfterMs = e instanceof MusicBrainzError ? e.retryAfterMs : null;
      const delay = mbRetryDelayMs(attempt, retryAfterMs);
      const isCooldown = e instanceof MusicBrainzError && COOLDOWN_STATUSES.has(e.status);
      // Set even on the last attempt: the next album's lookup must wait too.
      if (isCooldown) budget.cooldownUntil = Math.max(budget.cooldownUntil, Date.now() + delay);
      if (attempt >= MB_MAX_ATTEMPTS) throw e;
      if (!isCooldown) await new Promise((r) => setTimeout(r, delay));
    }
  }
}

async function mbGetOnce<T>(path: string, params: Record<string, string>): Promise<T> {
  await awaitHostBudget(budget);
  const url = new URL(path, MB_BASE);
  url.searchParams.set("fmt", "json");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const res = await boundedNativeFetch(url.toString(), {
    method: "GET",
    headers: { "User-Agent": USER_AGENT },
  });

  if (!res.ok) {
    throw new MusicBrainzError(path, res.status, parseRetryAfterMs(res.headers.get("Retry-After"), Date.now()));
  }
  return res.json() as Promise<T>;
}

interface MbSearchRGResponse {
  "release-groups"?: Array<{
    id: string;
    title: string;
    score?: number;
    "first-release-date"?: string;
    "primary-type"?: string;
    "secondary-types"?: string[];
    "artist-credit"?: Array<{
      name?: string;
      joinphrase?: string;
      artist?: { id: string; name: string };
    }>;
  }>;
}

// Optional clauses only reorder the required ones' hits, so a wrong tag year or artist spelling can't hide the album.
function yearClause(year: number | null): string {
  return year ? ` firstreleasedate:[${year - 1} TO ${year + 1}-12-31]` : "";
}

// Lowercased so a word like "and" or "or" is never read as an operator.
function artistWordsClause(artist: string): string {
  const words = artist
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word))
    .map((word) => word.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, "\\$&"));
  return words.length > 0 ? ` artist:(${words.join(" OR ")})` : "";
}

export async function searchReleaseGroups(
  artist: string,
  album: string,
  year: number | null = null,
): Promise<MbReleaseGroupCandidate[]> {
  type RgHit = NonNullable<MbSearchRGResponse["release-groups"]>[number];
  const toCandidate = (rg: RgHit): MbReleaseGroupCandidate => {
    const credits = rg["artist-credit"] ?? [];
    return {
      id: rg.id,
      title: rg.title,
      firstReleaseDate: rg["first-release-date"] ?? null,
      primaryType: rg["primary-type"] ?? null,
      secondaryTypes: rg["secondary-types"] ?? [],
      artistName: credits.map((c) => `${c.name ?? c.artist?.name ?? ""}${c.joinphrase ?? ""}`).join(""),
      artistMbid: credits[0]?.artist?.id ?? null,
      score: rg.score ?? null,
    };
  };

  const titleClause = `+releasegroup:${JSON.stringify(album)}`;
  const data = await mbGet<MbSearchRGResponse>("release-group", {
    query: `${titleClause} +artist:${JSON.stringify(artist)}${yearClause(year)}`,
    limit: "25",
  });

  const results = data["release-groups"] ?? [];
  const bestScore = results.length > 0 ? Math.max(...results.map((r) => r.score ?? 0)) : 0;
  if (bestScore >= 50) return results.map(toCandidate);

  // Fallback for artist aliases/credits ("Brian Eno" vs "Eno"): title only, rankCandidates filters by artist.
  // Any shared artist word lifts a group into the capped page ("Simon and Garfunkel" vs "Simon & Garfunkel").
  const albumOnlyData = await mbGet<MbSearchRGResponse>("release-group", {
    query: `${titleClause}${artistWordsClause(artist)}${yearClause(year)}`,
    limit: "25",
  });
  return (albumOnlyData["release-groups"] ?? []).map(toCandidate);
}

interface MbLookupRGResponse {
  id: string;
  title: string;
  "first-release-date"?: string;
  "primary-type"?: string;
  "artist-credit"?: Array<{ artist?: { id: string; name: string } }>;
  genres?: Array<{ name: string; count: number }>;
  tags?: Array<{ name: string; count: number }>;
  releases?: Array<{
    id: string;
    title: string;
    date?: string;
    country?: string;
    media?: MbMediumCount[];
  }>;
}

interface MbMediumCount {
  "track-count"?: number;
}

function totalTrackCount(media: MbMediumCount[] | undefined): number | null {
  const total = media?.reduce((sum, m) => sum + (m["track-count"] ?? 0), 0) ?? 0;
  return total > 0 ? total : null;
}

export async function lookupReleaseGroup(rgMbid: string): Promise<MbReleaseGroupDetail> {
  const data = await mbGet<MbLookupRGResponse>(`release-group/${rgMbid}`, {
    inc: "genres+tags+releases+artist-credits+media",
  });

  const credit = data["artist-credit"]?.[0]?.artist;
  return {
    id: data.id,
    title: data.title,
    firstReleaseDate: data["first-release-date"] ?? null,
    primaryType: data["primary-type"] ?? null,
    artistName: credit?.name ?? "",
    artistMbid: credit?.id ?? null,
    genres: (data.genres ?? []).map((g) => ({ name: g.name, count: g.count })),
    tags: (data.tags ?? []).map((t) => ({ name: t.name, count: t.count })),
    releases: (data.releases ?? []).map((r) => ({
      id: r.id,
      title: r.title,
      date: r.date ?? null,
      country: r.country ?? null,
      trackCount: totalTrackCount(r.media),
    })),
  };
}

interface MbLookupReleaseResponse {
  id: string;
  title: string;
  date?: string;
  country?: string;
  barcode?: string;
  genres?: Array<{ name: string; count: number }>;
  tags?: Array<{ name: string; count: number }>;
  "label-info"?: Array<{
    label?: { name: string };
    "catalog-number"?: string;
  }>;
  media?: Array<
    MbMediumCount & {
      position?: number;
      tracks?: Array<{ position?: number; title?: string; length?: number | null }>;
    }
  >;
  "release-group"?: { id: string };
}

const MS_PER_SECOND = 1000;

function releaseTracksOf(media: NonNullable<MbLookupReleaseResponse["media"]>): MbReleaseTrack[] {
  return media.flatMap((medium, mediumIndex) =>
    (medium.tracks ?? []).map((track, trackIndex) => ({
      disc: medium.position ?? mediumIndex + 1,
      position: track.position ?? trackIndex + 1,
      title: track.title ?? "",
      lengthSeconds: track.length ? Math.round(track.length / MS_PER_SECOND) : null,
    })),
  );
}

export async function lookupRelease(releaseMbid: string): Promise<MbReleaseDetail> {
  const data = await mbGet<MbLookupReleaseResponse>(`release/${releaseMbid}`, {
    inc: "genres+tags+labels+media+recordings+release-groups",
  });

  const labelInfo = data["label-info"]?.[0];
  return {
    id: data.id,
    releaseGroupId: data["release-group"]?.id ?? null,
    title: data.title,
    date: data.date ?? null,
    country: data.country ?? null,
    label: labelInfo?.label?.name ?? null,
    catalogNumber: labelInfo?.["catalog-number"] ?? null,
    barcode: data.barcode ?? null,
    genres: (data.genres ?? []).map((g) => ({ name: g.name, count: g.count })),
    tags: (data.tags ?? []).map((t) => ({ name: t.name, count: t.count })),
    trackCount: totalTrackCount(data.media),
    tracks: data.media ? releaseTracksOf(data.media) : null,
  };
}

interface MbSearchArtistResponse {
  artists?: Array<{
    id: string;
    name: string;
    disambiguation?: string;
    country?: string;
    score?: number;
  }>;
}

export async function searchArtists(name: string): Promise<MbArtistCandidate[]> {
  const data = await mbGet<MbSearchArtistResponse>("artist", {
    query: `artist:${JSON.stringify(name)}`,
    limit: "10",
  });

  return (data.artists ?? []).map((a) => ({
    id: a.id,
    name: a.name,
    disambiguation: a.disambiguation ?? null,
    country: a.country ?? null,
    score: a.score ?? null,
  }));
}

interface MbBrowseRGResponse {
  "release-groups"?: Array<{ id: string; title: string }>;
  "release-group-count"?: number;
}

/** Fetch all release group titles for an artist MBID (for disambiguation scoring). */
export async function fetchArtistReleaseGroupTitles(artistMbid: string): Promise<string[]> {
  const titles: string[] = [];
  let offset = 0;
  const limit = 100;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const data = await mbGet<MbBrowseRGResponse>("release-group", {
      artist: artistMbid,
      limit: String(limit),
      offset: String(offset),
    });
    const page = data["release-groups"] ?? [];
    titles.push(...page.map((rg) => rg.title));
    const total = data["release-group-count"] ?? Infinity;
    offset += page.length;
    if (offset >= total || page.length === 0) break;
    // Limit total pages to avoid excessive requests for artists with huge catalogs
    if (offset >= 300) break;
  }
  return titles;
}

interface MbUrlRelationsResponse {
  relations?: Array<{ type?: string; url?: { resource?: string } }>;
}

const WIKIDATA_ITEM_URL = /^https?:\/\/www\.wikidata\.org\/wiki\/(Q\d+)$/;
const DISCOGS_MASTER_URL = /^https?:\/\/www\.discogs\.com\/master\/(\d+)$/;

/** The id `pattern` captures from the first link of `type`, or null without one. */
function linkId(data: MbUrlRelationsResponse, type: string, pattern: RegExp): string | null {
  for (const relation of data.relations ?? []) {
    if (relation.type !== type) continue;
    const id = pattern.exec(relation.url?.resource ?? "")?.[1];
    if (id) return id;
  }
  return null;
}

interface MbLookupArtistResponse extends MbUrlRelationsResponse {
  id: string;
  name: string;
  disambiguation?: string;
  country?: string;
  type?: string | null;
  "life-span"?: { begin?: string | null };
  genres?: Array<{ name: string; count: number }>;
}

export async function lookupArtist(artistMbid: string): Promise<MbArtistDetail> {
  const data = await mbGet<MbLookupArtistResponse>(`artist/${artistMbid}`, {
    inc: "genres+url-rels",
  });

  return {
    id: data.id,
    name: data.name,
    disambiguation: data.disambiguation ?? null,
    country: data.country ?? null,
    genres: (data.genres ?? []).map((g) => ({ name: g.name, count: g.count })),
    type: data.type ?? null,
    lifeSpanBegin: data["life-span"]?.begin ?? null,
    wikidataId: linkId(data, "wikidata", WIKIDATA_ITEM_URL),
  };
}

/** The id captured from the release group's first link of `type` that `pattern` reads; rejects when MusicBrainz didn't answer. */
async function fetchReleaseGroupLinkId(
  releaseGroupMbid: string,
  type: string,
  pattern: RegExp,
): Promise<string | null> {
  if (!isMbid(releaseGroupMbid)) return null;
  const data = await mbGet<MbUrlRelationsResponse>(`release-group/${releaseGroupMbid}`, { inc: "url-rels" });
  return linkId(data, type, pattern);
}

/** The Wikidata item a release group links to, or null without one. Rejects when MusicBrainz didn't answer. */
export function fetchReleaseGroupWikidataId(releaseGroupMbid: string): Promise<string | null> {
  return fetchReleaseGroupLinkId(releaseGroupMbid, "wikidata", WIKIDATA_ITEM_URL);
}

/** The Discogs master a release group links to, or null without one. Rejects when MusicBrainz didn't answer. */
export async function fetchReleaseGroupDiscogsMasterId(releaseGroupMbid: string): Promise<number | null> {
  const id = await fetchReleaseGroupLinkId(releaseGroupMbid, "discogs", DISCOGS_MASTER_URL);
  return id === null ? null : Number(id);
}

interface WikidataSparqlResponse {
  results?: {
    bindings?: Array<{
      image?: { value: string };
    }>;
  };
}

/** Resolves null only when Wikidata answered without an image; rejects when it didn't answer. */
export async function fetchWikidataImageByMbid(mbid: string): Promise<string | null> {
  const sparql = `SELECT ?image WHERE { ?item wdt:P434 "${mbid}" . ?item wdt:P18 ?image . } LIMIT 1`;
  const body = new URLSearchParams({ query: sparql, format: "json" }).toString();
  const res = await boundedNativeFetch("https://query.wikidata.org/sparql", {
    method: "POST",
    headers: {
      "User-Agent": USER_AGENT,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/sparql-results+json",
    },
    body,
  });
  if (!res.ok) throw new Error(`Wikidata returned ${res.status}`);
  const data = (await res.json()) as WikidataSparqlResponse;
  return data.results?.bindings?.[0]?.image?.value ?? null;
}

const MIN_FOLKSONOMY_COUNT_DEFAULT = 2;

export async function getMinFolksonomyCount(): Promise<number> {
  const { getDb } = await import("../db");
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>(
    "SELECT value FROM settings WHERE key = 'musicbrainz.min_folksonomy_count'",
  );
  const val = parseInt(rows[0]?.value ?? "", 10);
  return Number.isNaN(val) ? MIN_FOLKSONOMY_COUNT_DEFAULT : val;
}

export async function setMinFolksonomyCount(count: number): Promise<void> {
  const { getDb } = await import("../db");
  const db = await getDb();
  await db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('musicbrainz.min_folksonomy_count', ?)", [
    String(count),
  ]);
}

// RG genres are an aggregate community view; release genres are pressing-specific.
export function combineGenres(rgGenres: MbGenre[], releaseGenres: MbGenre[]): MbGenre[] {
  const byName = new Map<string, MbGenre>();
  for (const g of [...rgGenres, ...releaseGenres]) {
    const key = g.name.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      byName.set(key, { name: existing.name, count: existing.count + g.count });
    } else {
      byName.set(key, { ...g });
    }
  }
  return [...byName.values()].sort((a, b) => b.count - a.count);
}
