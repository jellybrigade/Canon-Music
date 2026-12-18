// On open, refreshes a stale artist_identity row from Last.fm artist.getInfo, preserving
// MB columns. Failures are silent.

import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchFanartTvImageByMbid, getFanartApiKey } from "../../../clients/fanart";
import { fetchArtistReleaseGroupTitles, fetchWikidataImageByMbid, searchArtists } from "../../../clients/musicbrainz";
import { getArtistImageFromServer } from "../../../clients/navidrome";
import { fetchTheAudioDbArtist } from "../../../clients/theaudiodb";
import { fetchWikipediaSummaryText, fetchWikipediaTitleByArtist } from "../../../clients/wikipedia";
import { getDb } from "../../../db";
import type { ServerWithCredential } from "../../../hooks/useServer";
import { useSetting } from "../../../hooks/useSetting";
import { errorMessage } from "../../../lib/errorMessage";
import { stripServerPrefix } from "../../../lib/ids";
import { parseStalenessDays } from "../../../lib/numberSetting";
import { QK } from "../../../lib/queryKeys";
import { useArtistBrowseSessionStore } from "../../../store/artistBrowseSessionStore";
import {
  ARTIST_AUTO_SELECT_SETTING,
  DEFAULT_ARTIST_AUTO_SELECT_SCORE,
  parseArtistAutoSelectScore,
  pickConfidentArtist,
} from "../lib/artistAutoSelect";
import { type ArtistFacts, fetchArtistFacts } from "../lib/artistFacts";
import { fetchArtistListening, similarJson } from "../lib/artistListening";
import { similarity } from "../lib/titleSimilarity";

/** Probes a URL via Image() (sidesteps CORS, unlike fetch) so a server-scraped
 * portrait that 404s (no image on file) never reaches the cache/UI as a broken image. */
function probeImageLoads(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(true);
    img.onerror = () => resolve(false);
    img.src = url;
  });
}

/** Looks up the artist's native (unprefixed) id on the given server, for the
 * getArtistInfo2 portrait fallback. Returns null if the artist isn't synced locally. */
export async function findNativeArtistId(artistName: string, serverId: string): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ id: string }[]>(
    `SELECT id FROM (
       SELECT id, 0 AS priority FROM artists WHERE server_id = ? AND name = ?
       UNION ALL
       SELECT a.id, 1 AS priority FROM artists a
       JOIN artist_aliases al ON al.canonical_name = a.name
       WHERE a.server_id = ? AND al.alias_name = ?
     )
     ORDER BY priority, id
     LIMIT 1`,
    [serverId, artistName, serverId, artistName],
  );
  const row = rows[0];
  return row ? stripServerPrefix(row.id, serverId) : null;
}

export interface ArtistEnrichmentRow {
  artist_name: string;
  mb_artist_id: string | null;
  lastfm_artist_name: string | null;
  confirmed_at: number | null;
  bio: string | null;
  listeners: number | null;
  playcount: number | null;
  listenbrainz_listens: number | null;
  similar_json: string | null; // JSON string[]
  top_tags_json: string | null; // JSON string[]
  lastfm_image_url: string | null;
  wikidata_image_url: string | null;
  navidrome_image_url: string | null;
  artist_type: string | null;
  country_code: string | null;
  begin_year: number | null;
  facts_source: string | null;
  /** The match the facts were read under; facts for any other match are stale. */
  facts_mb_artist_id: string | null;
  enriched_at: number | null;
}

function isEnrichmentStale(row: ArtistEnrichmentRow | null, staleDays: number, includeFacts: boolean): boolean {
  if (!row || row.enriched_at === null) return true;
  if (includeFacts && row.mb_artist_id && row.facts_mb_artist_id !== row.mb_artist_id) return true;
  return Date.now() - row.enriched_at * 1000 > staleDays * 24 * 60 * 60 * 1000;
}

const inFlight = new Map<string, Promise<void>>();

// Session-scoped so an in-library artist with no confident match costs one search per launch.
const identifyAttempted = new Set<string>();

export function __resetIdentifyAttempts(): void {
  identifyAttempted.clear();
}

// Bounds chains fanning out per rendered artist card; uncapped, quick browsing
// stacks unbounded concurrent chains with no cancellation and crashes the app.
const MAX_CONCURRENT_ENRICH = 3;
const MAX_QUEUED_ENRICH = 24;
let activeEnrichCount = 0;
const enrichQueue: Array<() => void> = [];

function acquireEnrichSlot(): Promise<void> | null {
  if (activeEnrichCount < MAX_CONCURRENT_ENRICH) {
    activeEnrichCount++;
    return Promise.resolve();
  }
  if (enrichQueue.length >= MAX_QUEUED_ENRICH) return null;
  return new Promise((resolve) => {
    enrichQueue.push(() => {
      activeEnrichCount++;
      resolve();
    });
  });
}

function releaseEnrichSlot(): void {
  activeEnrichCount--;
  const next = enrichQueue.shift();
  if (next) next();
}

/** Scores MB artist candidates against local album titles; auto-confirms the best (score >= 0.5, gap >= 0.15). */
async function disambiguateArtistByLocalAlbums(
  artistName: string,
  candidates: import("../../../clients/musicbrainz").MbArtistCandidate[],
  serverId: string,
): Promise<string | null> {
  const db = await getDb();
  const localRows = await db.select<{ name: string }[]>(
    `SELECT name FROM albums
     WHERE server_id = ?
       AND (artist = ? OR artist IN (SELECT alias_name FROM artist_aliases WHERE canonical_name = ?))
     ORDER BY name COLLATE NOCASE, id
     LIMIT 50`,
    [serverId, artistName, artistName],
  );
  const localAlbums = localRows.map((r) => r.name);
  if (localAlbums.length === 0) return null;

  // Pre-filter by name similarity; only probe top 3 to limit MB requests
  const ranked = candidates
    .map((c) => ({ candidate: c, nameSim: similarity(c.name, artistName) }))
    .filter((x) => x.nameSim >= 0.5)
    .sort((a, b) => b.nameSim - a.nameSim)
    .slice(0, 3);
  if (ranked.length === 0) return null;

  const scored = (
    await Promise.all(
      ranked.map(async ({ candidate }) => {
        try {
          const rgTitles = await fetchArtistReleaseGroupTitles(candidate.id);
          if (rgTitles.length === 0) return null;
          // Average best-match score for each local album against candidate's release groups
          let total = 0;
          for (const localName of localAlbums) {
            const best = Math.max(...rgTitles.map((t) => similarity(localName, t)));
            total += best;
          }
          return { id: candidate.id, score: total / localAlbums.length };
        } catch {
          return null;
        }
      }),
    )
  ).filter((s): s is { id: string; score: number } => s !== null);
  if (scored.length === 0) return null;

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0]!;
  const second = scored[1];
  if (best.score >= 0.5 && (!second || best.score - second.score >= 0.15)) {
    await db.execute(
      `INSERT INTO artist_identity (artist_name, mb_artist_id, confirmed_at)
       VALUES (?, ?, ?)
       ON CONFLICT(artist_name) DO UPDATE SET
         mb_artist_id = excluded.mb_artist_id,
         confirmed_at = excluded.confirmed_at`,
      [artistName, best.id, Math.floor(Date.now() / 1000)],
    );
    return best.id;
  }
  return null;
}

/** The artist's Wikipedia lead, through the MusicBrainz id when known. Rejects when Wikipedia or Wikidata
 *  didn't answer. A failed id lookup never falls back to the name, which can be another artist's ("Ye"). */
async function fetchArtistWikipediaBio(artistName: string, mbid: string | null): Promise<string | null> {
  if (!mbid) return fetchWikipediaSummaryText(artistName);
  const title = await fetchWikipediaTitleByArtist(mbid);
  return title ? fetchWikipediaSummaryText(title) : null;
}

interface EnrichArtistOptions {
  artistName: string;
  lastfmName: string;
  mbArtistId: string | null;
  hasWikidataImage: boolean;
  serverWithCredential: ServerWithCredential | null;
  minAutoSelectScore: number;
  /** Type, country and starting year; only the artist page shows them, so cards skip the request. */
  includeFacts: boolean;
}

async function enrichArtist({
  artistName,
  lastfmName,
  mbArtistId,
  hasWikidataImage,
  serverWithCredential,
  minAutoSelectScore,
  includeFacts,
}: EnrichArtistOptions): Promise<{ isIdentityLookupIncomplete: boolean }> {
  // Auto-resolve MBID when unconfirmed, so portrait can be fetched without manual Identify.
  // A confident MusicBrainz score wins outright; otherwise local album overlap decides.
  let resolvedMbid = mbArtistId;
  // A failed source has not said there is no portrait, so the run must stay retryable.
  let isPortraitLookupIncomplete = false;
  const markIncomplete = (): null => {
    isPortraitLookupIncomplete = true;
    return null;
  };
  let isIdentityLookupIncomplete = false;
  if (!resolvedMbid) {
    try {
      const candidates = await searchArtists(artistName);
      const confident = pickConfidentArtist(candidates, minAutoSelectScore);
      if (confident) {
        resolvedMbid = confident.id;
      } else if (candidates.length > 0 && serverWithCredential) {
        resolvedMbid = await disambiguateArtistByLocalAlbums(artistName, candidates, serverWithCredential.server.id);
      }
    } catch {
      markIncomplete();
      isIdentityLookupIncomplete = true;
    }
  }

  let isFactsLookupIncomplete = false;
  const [listening, wikidataImageUrl, facts] = await Promise.all([
    fetchArtistListening({ artistName, lastfmName, mbid: resolvedMbid }),
    resolvedMbid && !hasWikidataImage
      ? fetchWikidataImageByMbid(resolvedMbid).catch(markIncomplete)
      : Promise.resolve(null),
    includeFacts && resolvedMbid
      ? fetchArtistFacts(resolvedMbid).catch((): ArtistFacts | null => {
          isFactsLookupIncomplete = true;
          return null;
        })
      : Promise.resolve(null),
  ]);
  const { info, similar, listenBrainz } = listening;
  let imageUrl = wikidataImageUrl;
  if (!imageUrl && !hasWikidataImage && resolvedMbid) {
    const fanartKey = await getFanartApiKey().catch(markIncomplete);
    if (fanartKey) imageUrl = await fetchFanartTvImageByMbid(resolvedMbid, fanartKey).catch(markIncomplete);
  }

  // Bio + portrait fallbacks: TheAudioDB and Wikipedia fetched in parallel when Last.fm returns nothing
  let finalBio = info.bio;
  let isBioLookupIncomplete = false;
  const markBioIncomplete = (): null => {
    isBioLookupIncomplete = true;
    return null;
  };
  if (!finalBio) {
    const [adbResult, wikiBio] = await Promise.all([
      fetchTheAudioDbArtist(artistName).catch(() => {
        markIncomplete();
        return markBioIncomplete();
      }),
      fetchArtistWikipediaBio(artistName, resolvedMbid).catch(markBioIncomplete),
    ]);
    if (adbResult) {
      finalBio = adbResult.bio;
      if (!imageUrl && !hasWikidataImage && adbResult.thumbUrl) {
        imageUrl = adbResult.thumbUrl;
      }
    }
    if (!finalBio) finalBio = wikiBio;
  }

  // Last-resort portrait: the server's own getArtistInfo2 scrape. No MBID or API
  // key needed, just the artist's native id, but the server may have nothing on
  // file, so the URL is preflighted before it's trusted (see probeImageLoads).
  let navidromeImageUrl: string | null = null;
  if (!imageUrl && !hasWikidataImage && serverWithCredential) {
    const { server, credential } = serverWithCredential;
    const nativeId = await findNativeArtistId(artistName, server.id).catch(markIncomplete);
    if (nativeId) {
      const url = await getArtistImageFromServer(
        server.url,
        server.username,
        credential,
        nativeId,
        server.alt_url ?? undefined,
      );
      if (url && (await probeImageLoads(url))) navidromeImageUrl = url;
    }
  }

  const db = await getDb();
  const hasPortrait = hasWikidataImage || !!imageUrl || !!navidromeImageUrl;
  // Stamped only with listening data from some source, and never past a failed source, so the
  // row stays due for stats and similar artists.
  const hasListeningData =
    !!(info.bio || info.listeners) || (similar?.length ?? 0) > 0 || listenBrainz?.listens != null;
  const isLookupComplete =
    listening.isComplete &&
    (hasPortrait || !isPortraitLookupIncomplete) &&
    (!!finalBio || !isBioLookupIncomplete) &&
    !isFactsLookupIncomplete;
  const enrichedAt = hasListeningData && isLookupComplete ? Math.floor(Date.now() / 1000) : null;
  // Only an answer replaces stored facts; a skipped or failed lookup keeps them.
  const isFactsAnswer = facts !== null ? 1 : 0;

  await db.execute(
    `INSERT INTO artist_identity
       (artist_name, mb_artist_id, lastfm_artist_name, confirmed_at,
        bio, listeners, playcount, similar_json, top_tags_json, lastfm_image_url,
        wikidata_image_url, navidrome_image_url, listenbrainz_listens,
        artist_type, country_code, begin_year, facts_source, facts_mb_artist_id, enriched_at)
     VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(artist_name) DO UPDATE SET
       mb_artist_id = COALESCE(artist_identity.mb_artist_id, excluded.mb_artist_id),
       bio = CASE WHEN ? THEN excluded.bio ELSE COALESCE(excluded.bio, artist_identity.bio) END,
       listeners = excluded.listeners,
       playcount = excluded.playcount,
       similar_json = CASE WHEN ? THEN excluded.similar_json ELSE artist_identity.similar_json END,
       top_tags_json = excluded.top_tags_json,
       lastfm_image_url = excluded.lastfm_image_url,
       wikidata_image_url = COALESCE(excluded.wikidata_image_url, artist_identity.wikidata_image_url),
       navidrome_image_url = COALESCE(excluded.navidrome_image_url, artist_identity.navidrome_image_url),
       listenbrainz_listens = CASE WHEN ? THEN excluded.listenbrainz_listens ELSE artist_identity.listenbrainz_listens END,
       artist_type = CASE WHEN ? THEN excluded.artist_type ELSE artist_identity.artist_type END,
       country_code = CASE WHEN ? THEN excluded.country_code ELSE artist_identity.country_code END,
       begin_year = CASE WHEN ? THEN excluded.begin_year ELSE artist_identity.begin_year END,
       facts_source = CASE WHEN ? THEN excluded.facts_source ELSE artist_identity.facts_source END,
       facts_mb_artist_id = CASE WHEN ? THEN excluded.facts_mb_artist_id ELSE artist_identity.facts_mb_artist_id END,
       enriched_at = COALESCE(excluded.enriched_at, artist_identity.enriched_at)`,
    [
      artistName,
      resolvedMbid,
      finalBio,
      info.listeners,
      info.playcount,
      similarJson(similar),
      info.topTags.length > 0 ? JSON.stringify(info.topTags) : null,
      info.imageUrl,
      imageUrl,
      navidromeImageUrl,
      listenBrainz?.listens ?? null,
      facts?.type ?? null,
      facts?.countryCode ?? null,
      facts?.beginYear ?? null,
      facts?.source ?? null,
      facts ? resolvedMbid : null,
      enrichedAt,
      isBioLookupIncomplete ? 0 : 1,
      similar !== null ? 1 : 0,
      listenBrainz !== null ? 1 : 0,
      isFactsAnswer,
      isFactsAnswer,
      isFactsAnswer,
      isFactsAnswer,
      isFactsAnswer,
    ],
  );
  return { isIdentityLookupIncomplete };
}

// The artist page's hero row and the artists grid/search each read portraits off their own query,
// so a fresh portrait shows up there only once those are refreshed too.
async function refreshPortraitReads(queryClient: QueryClient, artistName: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: QK.artistEnrichment(artistName) }),
    queryClient.invalidateQueries({ queryKey: QK.artists() }),
  ]);
  useArtistBrowseSessionStore.getState().bumpRefresh();
}

export function useEnrichArtist(
  artistName: string,
  options?: {
    enabled?: boolean;
    serverWithCredential?: ServerWithCredential;
    identifyIfUnidentified?: boolean;
    includeFacts?: boolean;
  },
) {
  const enabled = options?.enabled ?? true;
  const includeFacts = options?.includeFacts ?? false;
  const identifyIfUnidentified = options?.identifyIfUnidentified ?? false;
  const serverWithCredential = options?.serverWithCredential ?? null;
  const queryClient = useQueryClient();
  const [staleDaysStr, , isStaleDaysLoaded] = useSetting("tags.staleness_days", "30");
  const staleDays = parseStalenessDays(staleDaysStr);
  const [minAutoSelectScoreRaw, , isMinAutoSelectScoreLoaded] = useSetting(
    ARTIST_AUTO_SELECT_SETTING,
    String(DEFAULT_ARTIST_AUTO_SELECT_SCORE),
  );
  const minAutoSelectScore = parseArtistAutoSelectScore(minAutoSelectScoreRaw);

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Holds the artist the claim was stamped for: `AlbumDetail` passes `album.artist` and is
  // rendered without a `key`, so an album swap changes the artist inside one mount.
  const ranRef = useRef<string | null>(null);

  const query = useQuery({
    queryKey: QK.artistEnrichment(artistName),
    queryFn: async (): Promise<ArtistEnrichmentRow | null> => {
      if (!artistName) return null;
      const db = await getDb();
      const rows = await db.select<ArtistEnrichmentRow[]>("SELECT * FROM artist_identity WHERE artist_name = ?", [
        artistName,
      ]);
      return rows[0] ?? null;
    },
    // Gate on the caller's `enabled` too: grid/similar-artist cards mount dozens at
    // once, and an ungated query here fired one sqlx IPC SELECT per card on mount
    // even for cards never scrolled into view.
    enabled: !!artistName && enabled,
    staleTime: Infinity,
  });

  useEffect(() => {
    if (!enabled || query.isLoading || !artistName || !isMinAutoSelectScoreLoaded || !isStaleDaysLoaded) return;
    const needsIdentify = identifyIfUnidentified && !query.data?.mb_artist_id && !identifyAttempted.has(artistName);
    if (!isEnrichmentStale(query.data ?? null, staleDays, includeFacts) && !needsIdentify) return;
    if (ranRef.current === artistName) return;
    // Check inFlight before locking ranRef so a failed in-progress run doesn't
    // permanently prevent this mount from retrying.
    if (inFlight.has(artistName)) return;
    ranRef.current = artistName;

    const lastfmName = query.data?.lastfm_artist_name ?? artistName;
    const mbArtistId = query.data?.mb_artist_id ?? null;
    const hasWikidataImage = !!query.data?.wikidata_image_url;

    if (!mbArtistId) identifyAttempted.add(artistName);

    const promise = (async () => {
      const slot = acquireEnrichSlot();
      if (!slot) {
        // Queue already saturated: skip for now, isEnrichmentStale will retry next visit.
        if (ranRef.current === artistName) ranRef.current = null;
        identifyAttempted.delete(artistName);
        return;
      }
      await slot;
      try {
        const { isIdentityLookupIncomplete } = await enrichArtist({
          artistName,
          lastfmName,
          mbArtistId,
          hasWikidataImage,
          serverWithCredential,
          minAutoSelectScore,
          includeFacts,
        });
        if (isIdentityLookupIncomplete) identifyAttempted.delete(artistName);
        await refreshPortraitReads(queryClient, artistName);
      } catch {
        // Nothing here moves a dep, so the claim has to be released or this mount
        // never retries a transient Last.fm failure.
        if (ranRef.current === artistName) ranRef.current = null;
        identifyAttempted.delete(artistName);
      } finally {
        releaseEnrichSlot();
      }
    })().finally(() => inFlight.delete(artistName));
    inFlight.set(artistName, promise);
  }, [
    enabled,
    query.isLoading,
    query.data,
    artistName,
    staleDays,
    isStaleDaysLoaded,
    queryClient,
    serverWithCredential,
    minAutoSelectScore,
    isMinAutoSelectScoreLoaded,
    identifyIfUnidentified,
    includeFacts,
  ]);

  const refresh = useCallback(async () => {
    if (isRefreshing || !artistName) return;
    setIsRefreshing(true);
    setError(null);
    ranRef.current = null;
    const lastfmName = query.data?.lastfm_artist_name ?? artistName;
    const mbArtistId = query.data?.mb_artist_id ?? null;
    const hasWikidataImage = !!query.data?.wikidata_image_url;
    try {
      await enrichArtist({
        artistName,
        lastfmName,
        mbArtistId,
        hasWikidataImage,
        serverWithCredential,
        minAutoSelectScore,
        includeFacts,
      });
      await refreshPortraitReads(queryClient, artistName);
    } catch (e) {
      console.error("[useEnrichArtist] refresh failed:", e);
      setError(errorMessage(e));
    } finally {
      setIsRefreshing(false);
    }
  }, [artistName, isRefreshing, query.data, queryClient, serverWithCredential, minAutoSelectScore, includeFacts]);

  return { data: query.data ?? null, isLoading: query.isLoading, isRefreshing, error, refresh };
}
