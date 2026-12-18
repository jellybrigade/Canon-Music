import { md5 } from "js-md5";
import { noteEnvelope } from "../lib/credentialRejections";
import { latestWrite } from "../lib/latestWrite";
import type { ReleaseDateParts } from "../lib/releaseDate";
import { openSubsonicExtensionsKey } from "../lib/sessionStateKeys";
import { apiPost, callSubsonicVoid, checkEnvelope, SubsonicError } from "./navidromeTransport";
import { buildAuthParams, type NavidromeCredential, normalizeUrl } from "./navidromeUrls";

export interface NavidromeAlbum {
  id: string;
  name: string;
  artist: string;
  artistId: string;
  coverArt?: string;
  year?: number;
  starred?: string;
  created?: string;
  songCount?: number;
  playCount?: number;
  played?: string;
  releaseTypes?: string[];
  releaseType?: string;
  /** OpenSubsonic: the date the files are tagged with, as far as the tags go. */
  releaseDate?: ReleaseDateParts;
  /** OpenSubsonic: the first release of the music on this edition (tags like `ORIGINALDATE`). */
  originalReleaseDate?: ReleaseDateParts;
  /** MusicBrainz release id from the files' tags; empty when untagged. */
  musicBrainzId?: string;
}

function generateSalt(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const ALBUM_PAGE_SIZE = 500;
// A server that ignores `offset` answers every request with the same full page, so the
// short-page exit never fires. The ceiling and the repeated-first-id check turn that hang into a failed sync.
const MAX_ALBUMS = 500_000;

interface AlbumListRequest {
  baseUrl: string;
  username: string;
  credential: NavidromeCredential;
  altUrl?: string;
  signal?: AbortSignal;
}

async function fetchAlbumListPage(
  request: AlbumListRequest,
  page: { type: "alphabeticalByName" | "newest"; size: number; offset: number },
): Promise<NavidromeAlbum[]> {
  const { baseUrl, username, credential, altUrl, signal } = request;
  const params = buildAuthParams(username, credential);
  params.set("type", page.type);
  params.set("size", String(page.size));
  params.set("offset", String(page.offset));

  const res = await apiPost(baseUrl, "getAlbumList2", params, altUrl, signal);
  if (!res.ok) throw new Error(`getAlbumList2 returned ${res.status}`);

  const data = (await res.json()) as {
    "subsonic-response": {
      status: string;
      error?: { code: number; message: string };
      albumList2?: { album?: NavidromeAlbum[] };
    };
  };

  const response = data["subsonic-response"];
  checkEnvelope(baseUrl, "getAlbumList2", response, "Failed to fetch albums");
  return response.albumList2?.album ?? [];
}

export async function fetchAllAlbums(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  altUrl?: string,
  signal?: AbortSignal,
): Promise<NavidromeAlbum[]> {
  const request = { baseUrl, username, credential, altUrl, signal };
  const albums: NavidromeAlbum[] = [];
  let offset = 0;
  let previousFirstId: string | undefined;

  while (true) {
    const page = await fetchAlbumListPage(request, { type: "alphabeticalByName", size: ALBUM_PAGE_SIZE, offset });
    const firstId = page[0]?.id;
    if (firstId !== undefined && firstId === previousFirstId) {
      throw new Error(`getAlbumList2 ignored the offset: the page at ${offset} repeated the last`);
    }
    previousFirstId = firstId;
    albums.push(...page);

    if (page.length < ALBUM_PAGE_SIZE) break;
    offset += ALBUM_PAGE_SIZE;
    if (offset >= MAX_ALBUMS) {
      throw new Error(`getAlbumList2 exceeded the ${MAX_ALBUMS} album ceiling`);
    }
  }

  return albums;
}

// Small pages: the first one nearly always holds the whole answer, and a refresh with nothing new should stay cheap.
const NEWEST_PAGE_SIZE = 50;
// `newest` is not strict add order: a retagged stored album can rise above a new one, and files
// copied with old timestamps sort a new album behind stored ones. Only a page's worth of stored
// albums in a row is taken as "everything after this is stored".
const KNOWN_RUN_TO_STOP = NEWEST_PAGE_SIZE;

export interface NewestAlbumsWalk {
  /** Albums `isKnown` refused, newest first. */
  albums: NavidromeAlbum[];
  /** False when no listed album was known: the stored library and the server share no id. */
  sawKnown: boolean;
}

/**
 * Albums the server lists newest first that `isKnown` doesn't recognise, until a run of
 * known ones, so a refresh with nothing new costs one small request instead of the whole list.
 */
export async function fetchNewAlbumsUntilKnown(
  request: AlbumListRequest & { isKnown: (album: NavidromeAlbum) => boolean },
): Promise<NewestAlbumsWalk> {
  const fresh: NavidromeAlbum[] = [];
  let sawKnown = false;
  let knownRun = 0;
  let offset = 0;
  let previousFirstId: string | undefined;

  while (true) {
    const page = await fetchAlbumListPage(request, { type: "newest", size: NEWEST_PAGE_SIZE, offset });
    const firstId = page[0]?.id;
    if (firstId !== undefined && firstId === previousFirstId) {
      throw new Error(`getAlbumList2 ignored the offset: the page at ${offset} repeated the last`);
    }
    previousFirstId = firstId;
    for (const album of page) {
      if (request.isKnown(album)) {
        sawKnown = true;
        knownRun++;
        if (knownRun >= KNOWN_RUN_TO_STOP) return { albums: fresh, sawKnown };
      } else {
        knownRun = 0;
        fresh.push(album);
      }
    }

    if (page.length < NEWEST_PAGE_SIZE) return { albums: fresh, sawKnown };
    offset += NEWEST_PAGE_SIZE;
    if (offset >= MAX_ALBUMS) {
      throw new Error(`getAlbumList2 exceeded the ${MAX_ALBUMS} album ceiling`);
    }
  }
}

export async function fetchAlbumListByType(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  type: "recent" | "frequent" | "newest",
  size = 20,
  altUrl?: string,
): Promise<NavidromeAlbum[]> {
  const params = buildAuthParams(username, credential);
  params.set("type", type);
  params.set("size", String(size));

  const res = await apiPost(baseUrl, "getAlbumList2", params, altUrl);
  if (!res.ok) throw new Error(`getAlbumList2 returned ${res.status}`);

  const data = (await res.json()) as {
    "subsonic-response": {
      status: string;
      error?: { code: number; message: string };
      albumList2?: { album?: NavidromeAlbum[] };
    };
  };

  const response = data["subsonic-response"];
  checkEnvelope(baseUrl, "getAlbumList2", response, "Failed to fetch album list");

  return response.albumList2?.album ?? [];
}

export interface NavidromeTrack {
  id: string;
  title: string;
  artist?: string;
  artistId?: string;
  albumId: string;
  genre?: string;
  /** OpenSubsonic: every genre the file lists, in its order; `genre` is the first. */
  genres?: { name: string }[];
  track?: number;
  discNumber?: number;
  year?: number;
  duration?: number;
  coverArt?: string;
  starred?: string;
  path?: string;
  playCount?: number;
  played?: string;
  bitRate?: number;
  suffix?: string;
  size?: number;
  replayGain?: {
    trackGain?: number;
    trackPeak?: number;
    albumGain?: number;
    albumPeak?: number;
  };
}

export async function fetchAlbumTracks(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  albumId: string,
  altUrl?: string,
  signal?: AbortSignal,
): Promise<NavidromeTrack[]> {
  const params = buildAuthParams(username, credential);
  params.set("id", albumId);
  const res = await apiPost(baseUrl, "getAlbum", params, altUrl, signal);
  if (!res.ok) throw new Error(`getAlbum returned ${res.status}`);

  const data = (await res.json()) as {
    "subsonic-response": {
      status: string;
      error?: { code: number; message: string };
      album?: { song?: NavidromeTrack[] };
    };
  };

  const response = data["subsonic-response"];
  checkEnvelope(baseUrl, "getAlbum", response, "Failed to fetch album tracks");

  return response.album?.song ?? [];
}

// Navidrome forwards Last.fm's own "no image" placeholder verbatim, so reject it
// the same way clients/lastfm.ts does for images fetched directly from Last.fm.
const LASTFM_PLACEHOLDER_HASH = "2a96cbd8b46e442fc41c2b86b821562f";

/** Server-side scraped artist portrait via getArtistInfo2 (no MBID or API key
 * needed, just the artist's native Navidrome id). Returns null on any failure
 * or when the server has no image on file. */
export async function getArtistImageFromServer(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  artistId: string,
  altUrl?: string,
): Promise<string | null> {
  try {
    const params = buildAuthParams(username, credential);
    params.set("id", artistId);
    const res = await apiPost(baseUrl, "getArtistInfo2", params, altUrl);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      "subsonic-response": {
        status: string;
        artistInfo2?: { largeImageUrl?: string; mediumImageUrl?: string; smallImageUrl?: string };
      };
    };
    const response = data["subsonic-response"];
    if (!response) return null;
    noteEnvelope(baseUrl, response);
    const info = response.artistInfo2;
    if (response.status !== "ok" || !info) return null;
    const url = info.largeImageUrl || info.mediumImageUrl || info.smallImageUrl;
    if (!url || url.includes(LASTFM_PLACEHOLDER_HASH)) return null;
    return url;
  } catch {
    return null;
  }
}

export interface NavidromeStarred {
  song?: Array<{ id: string }>;
  album?: Array<{ id: string }>;
}

export async function fetchStarred2(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  altUrl?: string,
): Promise<NavidromeStarred> {
  const params = buildAuthParams(username, credential);
  const res = await apiPost(baseUrl, "getStarred2", params, altUrl);
  if (!res.ok) throw new Error(`getStarred2 returned ${res.status}`);
  const data = (await res.json()) as {
    "subsonic-response": {
      status: string;
      error?: { code?: number; message?: string };
      starred2?: NavidromeStarred;
    };
  };
  const response = data["subsonic-response"];
  checkEnvelope(baseUrl, "getStarred2", response, "getStarred2 failed");
  return response.starred2 ?? {};
}

/** The server's own identity, as far as the sync's skip fast-path is concerned. */
export interface NavidromeScanStatus {
  lastScan: string | null;
  songCount: number | null;
  serverVersion: string | null;
}

/** Some deployments restrict `getScanStatus` to admins, so a failure means "no evidence" -
 * the caller must fall back to probing ids directly, never assume nothing changed. */
export async function fetchScanStatus(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  altUrl?: string,
): Promise<NavidromeScanStatus> {
  const params = buildAuthParams(username, credential);
  const res = await apiPost(baseUrl, "getScanStatus", params, altUrl);
  if (!res.ok) throw new Error(`getScanStatus returned ${res.status}`);
  const data = (await res.json()) as {
    "subsonic-response": {
      status: string;
      error?: { code?: number; message?: string };
      serverVersion?: string;
      scanStatus?: { lastScan?: string; count?: number };
    };
  };
  const response = data["subsonic-response"];
  checkEnvelope(baseUrl, "getScanStatus", response, "getScanStatus failed");
  return {
    lastScan: response.scanStatus?.lastScan ?? null,
    songCount: response.scanStatus?.count ?? null,
    serverVersion: response.serverVersion ?? null,
  };
}

/** "The requested data was not found." After a server-side id migration this is true of
 * most of the library at once, so callers must tell it apart from every other rejection. */
export const SUBSONIC_NOT_FOUND = 70;

/** Only Subsonic error 70 counts as "gone"; every other failure is the transport or the
 * account and must not be read as evidence either way. */
export async function songExists(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeTrackId: string,
  altUrl?: string,
): Promise<boolean | null> {
  const params = buildAuthParams(username, credential);
  params.set("id", nativeTrackId);
  try {
    const res = await apiPost(baseUrl, "getSong", params, altUrl);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      "subsonic-response": { status: string; error?: { code?: number }; song?: { id?: string } };
    };
    const response = data["subsonic-response"];
    if (response.status === "ok") return response.song?.id !== undefined;
    return response.error?.code === SUBSONIC_NOT_FOUND ? false : null;
  } catch {
    return null;
  }
}

export function starTrack(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeTrackId: string,
  altUrl?: string,
): Promise<void> {
  return callSubsonicVoid(baseUrl, username, credential, "star.view", { id: nativeTrackId }, altUrl);
}

export function unstarTrack(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeTrackId: string,
  altUrl?: string,
): Promise<void> {
  return callSubsonicVoid(baseUrl, username, credential, "unstar.view", { id: nativeTrackId }, altUrl);
}

export function starAlbum(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeAlbumId: string,
  altUrl?: string,
): Promise<void> {
  return callSubsonicVoid(baseUrl, username, credential, "star.view", { albumId: nativeAlbumId }, altUrl);
}

export function unstarAlbum(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeAlbumId: string,
  altUrl?: string,
): Promise<void> {
  return callSubsonicVoid(baseUrl, username, credential, "unstar.view", { albumId: nativeAlbumId }, altUrl);
}

export function setRating(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeTrackId: string,
  rating: number,
  altUrl?: string,
): Promise<void> {
  return latestWrite(`setRating|${normalizeUrl(baseUrl)}|${username}|${nativeTrackId}`, (signal) =>
    callSubsonicVoid(
      baseUrl,
      username,
      credential,
      "setRating.view",
      { id: nativeTrackId, rating: String(rating) },
      altUrl,
      signal,
    ),
  );
}

export async function fetchTrackRating(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeTrackId: string,
  altUrl?: string,
): Promise<number> {
  const params = buildAuthParams(username, credential);
  params.set("id", nativeTrackId);
  try {
    const res = await apiPost(baseUrl, "getSong", params, altUrl);
    if (!res.ok) return 0;
    const data = (await res.json()) as {
      "subsonic-response": { status: string; song?: { userRating?: number } };
    };
    const resp = data["subsonic-response"];
    return resp.status === "ok" ? (resp.song?.userRating ?? 0) : 0;
  } catch {
    return 0;
  }
}

export function scrobbleTrack(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeTrackId: string,
  timestampMs: number,
  altUrl?: string,
): Promise<void> {
  return callSubsonicVoid(
    baseUrl,
    username,
    credential,
    "scrobble.view",
    {
      id: nativeTrackId,
      time: String(timestampMs),
      submission: "true",
    },
    altUrl,
  );
}

export function reportNowPlaying(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  nativeTrackId: string,
  altUrl?: string,
  signal?: AbortSignal,
): Promise<void> {
  // The retry ladder makes this report race the next track's: aborting `signal` when the
  // track stops playing keeps a late retry from putting it back on the server.
  return callSubsonicVoid(
    baseUrl,
    username,
    credential,
    "scrobble.view",
    {
      id: nativeTrackId,
      submission: "false",
    },
    altUrl,
    signal,
  );
}

export async function fetchAndStoreOpenSubsonicExtensions(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  serverId: string,
  altUrl?: string,
): Promise<string[]> {
  try {
    const params = buildAuthParams(username, credential);
    const res = await apiPost(baseUrl, "getOpenSubsonicExtensions", params, altUrl);
    if (!res.ok) return [];
    const data = (await res.json()) as {
      "subsonic-response": {
        status: string;
        openSubsonicExtensions?: Array<{ name: string; versions: number[] }>;
      };
    };
    const response = data["subsonic-response"];
    noteEnvelope(baseUrl, response);
    if (response.status !== "ok") return [];
    const extensions = (response.openSubsonicExtensions ?? []).map((e) => e.name);
    const { getDb } = await import("../db");
    const db = await getDb();
    await db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [
      openSubsonicExtensionsKey(serverId),
      JSON.stringify(extensions),
    ]);
    return extensions;
  } catch {
    return [];
  }
}

/** Null means the probe has not stored an answer yet (or could not be read), which is not
 *  the same as a server that answered and does not offer the extension. A caller deciding
 *  whether it may cache "found nothing" has to tell those apart. */
export async function getStoredOpenSubsonicExtensions(serverId: string): Promise<string[] | null> {
  try {
    const { getDb } = await import("../db");
    const db = await getDb();
    const rows = await db.select<{ value: string }[]>("SELECT value FROM settings WHERE key = ?", [
      openSubsonicExtensionsKey(serverId),
    ]);
    if (!rows[0]) return null;
    return JSON.parse(rows[0].value) as string[];
  } catch {
    return null;
  }
}

export function supportsOpenSubsonicExtension(extensions: string[], name: string): boolean {
  return extensions.includes(name);
}

function msToLrcTimestamp(ms: number): string {
  const totalSec = ms / 1000;
  const minutes = Math.floor(totalSec / 60);
  const seconds = (totalSec % 60).toFixed(2).padStart(5, "0");
  return `${String(minutes).padStart(2, "0")}:${seconds}`;
}

export async function fetchLyricsBySongId(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  trackId: string,
  altUrl?: string,
): Promise<{ plain: string | null; synced: string | null } | null> {
  const params = buildAuthParams(username, credential);
  params.set("id", trackId);
  const res = await apiPost(baseUrl, "getLyricsBySongId", params, altUrl);
  if (!res.ok) throw new Error(`getLyricsBySongId returned ${res.status}`);
  const data = (await res.json()) as {
    "subsonic-response": {
      status: string;
      error?: { code: number; message: string };
      lyricsList?: {
        structuredLyrics?: Array<{
          synced: boolean;
          line: Array<{ start?: number; value: string }>;
        }>;
      };
    };
  };
  const sr = data["subsonic-response"];
  if (sr.error?.code === SUBSONIC_NOT_FOUND) return null;
  checkEnvelope(baseUrl, "getLyricsBySongId", sr);
  if (!sr.lyricsList?.structuredLyrics?.length) return null;

  const lyrics = sr.lyricsList.structuredLyrics;
  const syncedEntry = lyrics.find((l) => l.synced);
  const plainEntry = lyrics.find((l) => !l.synced) ?? lyrics[0];

  const synced = syncedEntry
    ? syncedEntry.line
        .map((l) => (l.start !== undefined ? `[${msToLrcTimestamp(l.start)}] ${l.value}` : l.value))
        .join("\n")
    : null;

  const plain = plainEntry ? plainEntry.line.map((l) => l.value).join("\n") : null;

  return { plain, synced };
}

// The URL apiPost actually contacted, not its origin: a subpath install would otherwise
// be told to check an address nothing ever asked for, and `new URL` on a typo'd host threw
// its own TypeError over the message written for exactly that user.
function pingFailureMessage(baseUrl: string, status: number): string {
  return `Server returned ${status}. Check URL (tried: ${normalizeUrl(baseUrl)}/rest/ping.view)`;
}

async function pingForLogin(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
): Promise<NavidromeCredential> {
  const res = await apiPost(baseUrl, "ping.view", buildAuthParams(username, credential));
  if (!res.ok) {
    throw new Error(pingFailureMessage(baseUrl, res.status));
  }
  const data = (await res.json()) as {
    "subsonic-response": { status: string; error?: { code?: number; message?: string } };
  };
  const response = data["subsonic-response"];
  if (response.status !== "ok") {
    throw new SubsonicError(
      "ping.view",
      response.error?.code ?? null,
      response.error?.message ?? "Authentication failed",
    );
  }
  return credential;
}

export async function authenticate(baseUrl: string, username: string, password: string): Promise<NavidromeCredential> {
  const salt = generateSalt();
  return pingForLogin(baseUrl, username, { type: "md5", token: md5(password + salt), salt });
}

export interface SavedPlayQueue {
  trackIds: string[];
  currentId: string | null;
  positionMs: number;
}

export async function savePlayQueue(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  trackIds: string[],
  currentId: string | null,
  positionMs: number,
  altUrl?: string,
): Promise<void> {
  if (trackIds.length === 0) return;
  const params = buildAuthParams(username, credential);
  for (const id of trackIds) params.append("id", id);
  if (currentId) params.set("current", currentId);
  params.set("position", String(Math.round(positionMs)));
  return latestWrite(`savePlayQueue|${normalizeUrl(baseUrl)}|${username}`, async (signal) => {
    await apiPost(baseUrl, "savePlayQueue", params, altUrl, signal);
  });
}

export async function getPlayQueue(
  baseUrl: string,
  username: string,
  credential: NavidromeCredential,
  altUrl?: string,
): Promise<SavedPlayQueue | null> {
  try {
    const params = buildAuthParams(username, credential);
    const res = await apiPost(baseUrl, "getPlayQueue", params, altUrl);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      "subsonic-response": {
        status: string;
        playQueue?: {
          entry?: Array<{ id: string }>;
          current?: string | number;
          position?: number;
        };
      };
    };
    const response = data["subsonic-response"];
    noteEnvelope(baseUrl, response);
    if (response.status !== "ok" || !response.playQueue) return null;
    const queue = response.playQueue;
    const trackIds = (queue.entry ?? []).map((e) => e.id);
    if (trackIds.length === 0) return null;
    return {
      trackIds,
      currentId: queue.current != null ? String(queue.current) : null,
      positionMs: queue.position ?? 0,
    };
  } catch {
    return null;
  }
}

export async function authenticateWithApiKey(
  baseUrl: string,
  username: string,
  apiKey: string,
): Promise<NavidromeCredential> {
  return pingForLogin(baseUrl, username, { type: "apikey", apiKey });
}
