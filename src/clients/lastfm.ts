import { getDb } from "../db";
import { readSignalCache, writeSignalCache } from "../db/radioSignalCache";
import { type CanonTree, canonicalKey, getCanonTree, type TagKind } from "../features/tags/lib/canonicalize";
import { errorMessage } from "../lib/errorMessage";
import { keychain, SECRET_STORE_UNAVAILABLE } from "../lib/keychain";
import { parseNumberOr } from "../lib/numberSetting";
import { makeRateLimiter } from "../lib/rateLimiter";
import { boundedFetch } from "./boundedFetch";

const LASTFM_KEYCHAIN_SERVICE = "canon.lastfm";
const LASTFM_KEYCHAIN_ACCOUNT = "api_key";

export interface LastfmTagResult {
  genres: string[];
  moods: string[];
}

const LASTFM_BASE = "https://ws.audioscrobbler.com/2.0/";
const MAX_TAGS = 10;
const MIN_TAG_COUNT_DEFAULT = 5;
// Last.fm answers "Invalid parameters" for an artist, album or track it doesn't know.
const LASTFM_ERROR_NOT_FOUND = 6;
// Every read method answers this, with HTTP 403, to a key whose owner has no Pro subscription.
const LASTFM_ERROR_PRO_REQUIRED = 33;
// ≤ 4 req/s to stay well within Last.fm rate limit
const rateLimit = makeRateLimiter(250);

/** The key as stored, usable or not, for the settings field. Resolves null when none is stored; rejects
 * when the secret store is locked or not up yet. */
export async function getStoredApiKey(): Promise<string | null> {
  try {
    const key = await keychain.get(LASTFM_KEYCHAIN_SERVICE, LASTFM_KEYCHAIN_ACCOUNT);
    if (key) return key;
  } catch (err) {
    const detail = errorMessage(err);
    if (detail.startsWith(SECRET_STORE_UNAVAILABLE)) throw new Error(detail.slice(SECRET_STORE_UNAVAILABLE.length));
  }
  // Migration: move legacy SQLite key to keychain on first access
  try {
    const db = await getDb();
    const rows = await db.select<{ value: string }[]>("SELECT value FROM settings WHERE key = 'lastfm.api_key'");
    const legacy = rows[0]?.value;
    if (legacy) {
      await keychain.set(LASTFM_KEYCHAIN_SERVICE, LASTFM_KEYCHAIN_ACCOUNT, legacy);
      await db.execute("DELETE FROM settings WHERE key = 'lastfm.api_key'");
      return legacy;
    }
  } catch {
    /* migration not critical */
  }
  return null;
}

export async function setApiKey(key: string): Promise<void> {
  if (key) {
    await keychain.set(LASTFM_KEYCHAIN_SERVICE, LASTFM_KEYCHAIN_ACCOUNT, key);
    // Artists enriched from no-key stand-ins would otherwise keep them until they go stale.
    const db = await getDb();
    await db.execute("UPDATE artist_identity SET enriched_at = NULL WHERE listeners IS NULL");
  } else {
    try {
      await keychain.delete(LASTFM_KEYCHAIN_SERVICE, LASTFM_KEYCHAIN_ACCOUNT);
    } catch {
      /* ok */
    }
  }
  // Remove any lingering SQLite copy
  try {
    const db = await getDb();
    await db.execute("DELETE FROM settings WHERE key = 'lastfm.api_key'");
  } catch {
    /* ok */
  }
}

type KeyStanding = "needs_pro" | "not_refused_for_pro" | "unknown";

// Last.fm's codes for "try again later": operation failed, offline, temporarily unavailable, rate limited.
const LASTFM_TEMPORARY_ERRORS = new Set([8, 11, 16, 29]);
// An unanswered probe is asked again only after this, so an unreachable Last.fm isn't probed before every lookup.
const UNKNOWN_STANDING_RETRY_MS = 5 * 60 * 1000;

/** Last.fm's answer for one key, kept for the session; no answer is kept only until `retryAfter`. */
let keyStanding: { key: string; standing: Promise<KeyStanding>; retryAfter: number } | null = null;

async function probeKeyStanding(apiKey: string): Promise<KeyStanding> {
  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", "artist.getInfo");
  url.searchParams.set("artist", "Cher");
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");
  try {
    const res = await boundedFetch(url.toString());
    const data: unknown = await res.json();
    if (typeof data !== "object" || data === null) return "unknown";
    if ("artist" in data) return "not_refused_for_pro";
    if (!("error" in data) || typeof data.error !== "number") return "unknown";
    if (data.error === LASTFM_ERROR_PRO_REQUIRED) return "needs_pro";
    return LASTFM_TEMPORARY_ERRORS.has(data.error) ? "unknown" : "not_refused_for_pro";
  } catch {
    return "unknown";
  }
}

/** True only when Last.fm itself says the key needs Pro; anything else (unreachable, another refusal) is not that. */
export async function lastfmKeyNeedsPro(apiKey: string): Promise<boolean> {
  if (keyStanding?.key !== apiKey || Date.now() >= keyStanding.retryAfter) {
    const entry = {
      key: apiKey,
      retryAfter: Number.POSITIVE_INFINITY,
      standing: probeKeyStanding(apiKey).then((standing) => {
        if (standing === "unknown") entry.retryAfter = Date.now() + UNKNOWN_STANDING_RETRY_MS;
        return standing;
      }),
    };
    keyStanding = entry;
  }
  return (await keyStanding.standing) === "needs_pro";
}

/** The key lookups use: a key Last.fm refuses for lacking Pro counts as none, so every lookup answers empty
 * instead of failing and leaving albums due on every launch. */
async function getApiKey(): Promise<string | null> {
  const key = await getStoredApiKey();
  if (!key) return null;
  return (await lastfmKeyNeedsPro(key)) ? null : key;
}

export async function getMinTagCount(): Promise<number> {
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>("SELECT value FROM settings WHERE key = 'lastfm.min_tag_count'");
  const val = parseInt(rows[0]?.value ?? "", 10);
  return Number.isNaN(val) ? MIN_TAG_COUNT_DEFAULT : val;
}

export async function setMinTagCount(count: number): Promise<void> {
  const db = await getDb();
  await db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('lastfm.min_tag_count', ?)", [String(count)]);
}

async function fetchTags(
  method: string,
  params: Record<string, string>,
  apiKey: string,
  minCount: number,
): Promise<string[]> {
  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", method);
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const res = await boundedFetch(url.toString());
  if (!res.ok) throw new Error(`Last.fm ${method} returned ${res.status}`);

  const data = (await res.json()) as {
    toptags?: { tag?: Array<{ name: string; count?: number }> };
    error?: number;
    message?: string;
  };

  if (data.error === LASTFM_ERROR_NOT_FOUND) return [];
  if (data.error) throw new Error(data.message ?? `Last.fm error ${data.error}`);
  return (data.toptags?.tag ?? [])
    .filter((t) => (t.count ?? 0) >= minCount)
    .map((t) => t.name)
    .slice(0, MAX_TAGS);
}

/** Resolves no tags without a key or for an album Last.fm doesn't know; rejects when it didn't answer. */
export async function fetchAlbumTags(artist: string, album: string): Promise<LastfmTagResult> {
  const apiKey = await getApiKey();
  if (!apiKey) return { genres: [], moods: [] };
  const minCount = await getMinTagCount();
  const tags = await fetchTags("album.getTopTags", { artist, album }, apiKey, minCount);
  return { genres: tags, moods: [] };
}

export async function fetchTrackTags(artist: string, track: string): Promise<LastfmTagResult> {
  const apiKey = await getApiKey();
  if (!apiKey) throw new Error("Last.fm API key not configured");
  const minCount = await getMinTagCount();
  const tags = await fetchTags("track.getTopTags", { artist, track }, apiKey, minCount);
  const tree = await getCanonTree();
  const genres: string[] = [];
  const moods: string[] = [];
  for (const t of tags) {
    if (classifyTag(tree, t) === "mood") moods.push(t);
    else genres.push(t);
  }
  return { genres, moods };
}

export async function fetchArtistGenreTags(artist: string): Promise<string[]> {
  const apiKey = await getApiKey();
  if (!apiKey) return [];
  const minCount = await getMinTagCount();
  return fetchTags("artist.getTopTags", { artist }, apiKey, minCount);
}

export interface LastfmArtistInfo {
  bio: string | null;
  listeners: number | null;
  playcount: number | null;
  similar: string[];
  topTags: string[];
  imageUrl: string | null;
}

// Hash of Last.fm's "missing artist" placeholder image, reject it everywhere
export const LASTFM_PLACEHOLDER = "2a96cbd8b46e442fc41c2b86b821562f";

/** Priority: Wikidata (fanart.tv/TheAudioDB folded in by useEnrichArtist), then the server's
 * own scraped image, then Last.fm direct, filtering the generic Last.fm placeholder. */
export function resolvePortraitUrl(
  enrichment: {
    lastfm_image_url: string | null;
    wikidata_image_url: string | null;
    navidrome_image_url?: string | null;
  } | null,
): string | null {
  const rawLastfmImage = enrichment?.lastfm_image_url ?? null;
  const lastfmPortraitUrl = rawLastfmImage && !rawLastfmImage.includes(LASTFM_PLACEHOLDER) ? rawLastfmImage : null;
  return enrichment?.wikidata_image_url ?? enrichment?.navidrome_image_url ?? lastfmPortraitUrl;
}

function pickImage(images: Array<{ "#text": string; size: string }>): string | null {
  const filtered = images.filter((img) => img["#text"] && !img["#text"].includes(LASTFM_PLACEHOLDER));
  const extralarge = filtered.find((img) => img.size === "extralarge");
  const large = filtered.find((img) => img.size === "large");
  const chosen = extralarge ?? large ?? filtered[filtered.length - 1];
  return chosen?.["#text"] ?? null;
}

function stripBioBoilerplate(html: string): string {
  // Strip Last.fm "Read more on Last.fm" link and surrounding whitespace
  return html
    .replace(/<a[^>]*>Read more on Last\.fm<\/a>\.?/gi, "")
    .replace(/<[^>]+>/g, "")
    .trim();
}

// Last.fm `match` runs 0..1; artist.getInfo only ever lists five, so the list comes from getSimilar.
export const SIMILAR_ARTIST_MIN_MATCH = 0.3;

export function similarArtistsAboveMatch(entries: SimilarArtistEntry[]): string[] {
  return entries.filter((entry) => entry.match >= SIMILAR_ARTIST_MIN_MATCH).map((entry) => entry.name);
}

const EMPTY_ARTIST_INFO: LastfmArtistInfo = {
  bio: null,
  listeners: null,
  playcount: null,
  similar: [],
  topTags: [],
  imageUrl: null,
};

/** Resolves empty info without a key or for an artist Last.fm doesn't know; rejects when it didn't
 * answer, so a caller never overwrites stored info with a timeout. */
export async function fetchArtistInfo(artist: string): Promise<LastfmArtistInfo> {
  const apiKey = await getApiKey();
  if (!apiKey) return EMPTY_ARTIST_INFO;
  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", "artist.getInfo");
  url.searchParams.set("artist", artist);
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");

  const res = await boundedFetch(url.toString());
  if (!res.ok) throw new Error(`Last.fm artist.getInfo returned ${res.status}`);
  const data = (await res.json()) as {
    artist?: {
      bio?: { content?: string };
      stats?: { listeners?: string; playcount?: string };
      similar?: { artist?: Array<{ name: string }> };
      tags?: { tag?: Array<{ name: string }> };
      image?: Array<{ "#text": string; size: string }>;
    };
    error?: number;
    message?: string;
  };
  if (data.error === LASTFM_ERROR_NOT_FOUND) return EMPTY_ARTIST_INFO;
  if (data.error) throw new Error(data.message ?? `Last.fm error ${data.error}`);
  const a = data.artist;
  if (!a) throw new Error("Last.fm artist.getInfo answered without an artist");
  const similarEntries = await fetchSimilarArtistsFull(artist, apiKey);
  return {
    bio: a.bio?.content ? stripBioBoilerplate(a.bio.content) || null : null,
    listeners: parseNumberOr(a.stats?.listeners, null),
    playcount: parseNumberOr(a.stats?.playcount, null),
    // getSimilar answers [] on failure too, so an empty list falls back to getInfo's five.
    similar:
      similarEntries.length > 0
        ? similarArtistsAboveMatch(similarEntries)
        : (a.similar?.artist ?? []).map((x) => x.name),
    topTags: (a.tags?.tag ?? []).map((t) => t.name).slice(0, 10),
    imageUrl: a.image ? pickImage(a.image) : null,
  };
}

export interface SimilarArtistEntry {
  name: string;
  match: number;
}

/** `knownApiKey` lets a caller that already read the keychain skip a second read. */
export async function fetchSimilarArtistsFull(artist: string, knownApiKey?: string): Promise<SimilarArtistEntry[]> {
  const cacheKey = `artist.getSimilar:${artist.toLowerCase()}`;
  const cached = await readSignalCache<SimilarArtistEntry[]>(cacheKey);
  if (cached) return cached;

  const apiKey = knownApiKey ?? (await getApiKey());
  if (!apiKey) return [];

  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", "artist.getSimilar");
  url.searchParams.set("artist", artist);
  url.searchParams.set("limit", "50");
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");

  try {
    const res = await boundedFetch(url.toString());
    if (!res.ok) return [];
    const data = (await res.json()) as {
      similarartists?: { artist?: Array<{ name: string; match: string }> };
      error?: number;
    };
    if (data.error) return [];
    const result = (data.similarartists?.artist ?? []).map((a) => ({
      name: a.name,
      match: parseNumberOr(a.match, 0),
    }));
    await writeSignalCache(cacheKey, result);
    return result;
  } catch {
    return [];
  }
}

export interface SimilarTrackEntry {
  artist: string;
  title: string;
  match: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** One entry of track.getSimilar, or none when it names no artist or title. */
function similarTrackEntry(entry: unknown): SimilarTrackEntry[] {
  if (!isRecord(entry) || typeof entry.name !== "string") return [];
  const artist = isRecord(entry.artist) ? entry.artist.name : undefined;
  if (typeof artist !== "string") return [];
  return [{ artist, title: entry.name, match: typeof entry.match === "number" ? entry.match : 0 }];
}

export async function fetchSimilarTracks(artist: string, title: string): Promise<SimilarTrackEntry[]> {
  const cacheKey = `track.getSimilar:${artist.toLowerCase()}:${title.toLowerCase()}`;
  const cached = await readSignalCache<SimilarTrackEntry[]>(cacheKey);
  if (cached) return cached;

  const apiKey = await getApiKey();
  if (!apiKey) return [];

  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", "track.getSimilar");
  url.searchParams.set("artist", artist);
  url.searchParams.set("track", title);
  url.searchParams.set("limit", "100");
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");

  try {
    const res = await boundedFetch(url.toString());
    if (!res.ok) return [];
    const data = (await res.json()) as {
      similartracks?: { track?: unknown[] };
      error?: number;
    };
    if (data.error) return [];
    const result = (data.similartracks?.track ?? []).flatMap(similarTrackEntry);
    await writeSignalCache(cacheKey, result);
    return result;
  } catch {
    return [];
  }
}

export interface LastfmAlbumInfo {
  bio: string | null;
  url: string | null;
}

export async function fetchAlbumInfo(artist: string, album: string): Promise<LastfmAlbumInfo> {
  const apiKey = await getApiKey();
  if (!apiKey) return { bio: null, url: null };
  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", "album.getInfo");
  url.searchParams.set("artist", artist);
  url.searchParams.set("album", album);
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");

  const res = await boundedFetch(url.toString());
  if (!res.ok) throw new Error(`Last.fm album.getInfo returned ${res.status}`);
  const data = (await res.json()) as {
    album?: {
      wiki?: { summary?: string; content?: string };
      url?: string;
    };
    error?: number;
    message?: string;
  };
  if (data.error === LASTFM_ERROR_NOT_FOUND) return { bio: null, url: null };
  if (data.error) throw new Error(data.message ?? `Last.fm error ${data.error}`);
  if (!data.album) return { bio: null, url: null };
  const raw = data.album.wiki?.content ?? data.album.wiki?.summary ?? null;
  return {
    bio: raw ? stripBioBoilerplate(raw) || null : null,
    url: data.album.url ?? null,
  };
}

export interface LastfmTopTrack {
  name: string;
  playcount: number;
}

/** Strips trailing bracket/parenthetical qualifiers (Remastered, Live, feat. X, year mixes)
 * so "Song (Remastered 2011)" matches "Song" against Last.fm. */
export function normalizeTrackTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s*[([][^)\]]*[)\]]\s*/g, " ")
    .replace(/\s*-\s*\b(feat\.?|ft\.?)\s+.*$/i, "")
    .replace(/\s*\b(feat\.?|ft\.?)\s+.*$/i, "")
    .replace(/[^a-z0-9]/g, "");
}

export interface LastfmTopAlbum {
  name: string;
  playcount: number;
  listeners: number;
}

export async function fetchArtistTopAlbums(artist: string): Promise<LastfmTopAlbum[]> {
  const apiKey = await getApiKey();
  if (!apiKey) return [];
  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", "artist.getTopAlbums");
  url.searchParams.set("artist", artist);
  url.searchParams.set("limit", "20");
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");

  const res = await boundedFetch(url.toString());
  if (!res.ok) throw new Error(`Last.fm artist.getTopAlbums returned ${res.status}`);
  const data = (await res.json()) as {
    topalbums?: { album?: Array<{ name: string; playcount?: string; listeners?: string }> };
    error?: number;
    message?: string;
  };
  if (data.error === LASTFM_ERROR_NOT_FOUND) return [];
  if (data.error) throw new Error(data.message ?? `Last.fm error ${data.error}`);
  return (data.topalbums?.album ?? []).map((a) => ({
    name: a.name,
    playcount: parseNumberOr(a.playcount, 0),
    listeners: parseNumberOr(a.listeners, 0),
  }));
}

export async function fetchArtistTopTracks(artist: string): Promise<LastfmTopTrack[]> {
  const apiKey = await getApiKey();
  if (!apiKey) return [];
  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", "artist.getTopTracks");
  url.searchParams.set("artist", artist);
  url.searchParams.set("limit", "50");
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");

  const res = await boundedFetch(url.toString());
  if (!res.ok) throw new Error(`Last.fm artist.getTopTracks returned ${res.status}`);
  const data = (await res.json()) as {
    toptracks?: { track?: Array<{ name: string; playcount?: string }> };
    error?: number;
    message?: string;
  };
  if (data.error === LASTFM_ERROR_NOT_FOUND) return [];
  if (data.error) throw new Error(data.message ?? `Last.fm error ${data.error}`);
  return (data.toptracks?.track ?? []).map((t) => ({
    name: t.name,
    playcount: parseNumberOr(t.playcount, 0),
  }));
}

// Last.fm has no per-album track lookup; same-titled tracks across releases share one
// canonical track page, so this guesses which local copy the playcount belongs to.
export async function fetchTrackAlbum(artist: string, track: string): Promise<string | null> {
  const apiKey = await getApiKey();
  if (!apiKey) return null;
  await rateLimit();
  const url = new URL(LASTFM_BASE);
  url.searchParams.set("method", "track.getInfo");
  url.searchParams.set("artist", artist);
  url.searchParams.set("track", track);
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("format", "json");

  try {
    const res = await boundedFetch(url.toString());
    if (!res.ok) return null;
    const data = (await res.json()) as {
      track?: { album?: { title?: string } };
      error?: number;
    };
    if (data.error) return null;
    return data.track?.album?.title ?? null;
  } catch {
    return null;
  }
}

// A tag the tree doesn't know counts as a genre; the user can reclassify it in Vocabulary.
function classifyTag(tree: CanonTree, rawTag: string): TagKind {
  const key = canonicalKey(rawTag);
  if (tree.byKindAndKey.get("genre")?.has(key)) return "genre";
  return tree.byKindAndKey.get("mood")?.has(key) ? "mood" : "genre";
}
