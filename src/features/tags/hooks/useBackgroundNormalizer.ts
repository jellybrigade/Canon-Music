import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { fetchArtistInfo } from "../../../clients/lastfm";
import { getDb } from "../../../db";
import { useBoolSetting, useSetting } from "../../../hooks/useSetting";
import { runPool } from "../../../lib/asyncPool";
import { parseStalenessDays } from "../../../lib/numberSetting";
import { QK } from "../../../lib/queryKeys";
import {
  type IdentifyCandidate,
  readIdentifyCandidates,
  runIdentifyPhase,
} from "../../enrichment/lib/backgroundIdentify";
import { waitForForegroundIdentify } from "../../enrichment/lib/foregroundIdentify";
import { invalidateAlbumIdentityReads } from "../../enrichment/lib/identityInvalidation";
import { normalizeAlbum } from "../lib/tagNormalize";
import { useTagsStore } from "../store/tags";

// No inter-item delay: Last.fm's shared token bucket is the throttle. Concurrency only
// overlaps local work with its waits; kept low so writes don't starve UI reads.
const POOL_CONCURRENCY = 3;
const AUTO_RUN_THRESHOLD = 300;

let isRunning = false;

type AlbumRow = { id: string; artist: string | null; name: string };
type ArtistRow = { name: string; lastfm_artist_name: string | null };

// Last.fm only: a bio or similar artists it lacks may come from another source the artist page
// asked, so an empty answer here keeps what's stored.
async function enrichArtistBackground(artistName: string, lastfmName: string): Promise<void> {
  const info = await fetchArtistInfo(lastfmName);
  const gotData = !!(info.bio || info.listeners || info.similar.length > 0);
  const db = await getDb();
  await db.execute(
    `INSERT INTO artist_identity
       (artist_name, mb_artist_id, lastfm_artist_name, confirmed_at,
        bio, listeners, playcount, similar_json, top_tags_json, lastfm_image_url, enriched_at)
     VALUES (?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(artist_name) DO UPDATE SET
       bio = COALESCE(excluded.bio, artist_identity.bio),
       listeners = excluded.listeners,
       playcount = excluded.playcount,
       similar_json = COALESCE(excluded.similar_json, artist_identity.similar_json),
       top_tags_json = excluded.top_tags_json,
       lastfm_image_url = excluded.lastfm_image_url,
       enriched_at = CASE WHEN ? THEN excluded.enriched_at ELSE artist_identity.enriched_at END`,
    [
      artistName,
      info.bio,
      info.listeners,
      info.playcount,
      info.similar.length > 0 ? JSON.stringify(info.similar) : null,
      info.topTags.length > 0 ? JSON.stringify(info.topTags) : null,
      info.imageUrl,
      gotData ? Math.floor(Date.now() / 1000) : null,
      gotData ? 1 : 0,
    ],
  );
}

interface IdentifyPass {
  serverId: string;
  candidates: IdentifyCandidate[];
  onIdentified: (albumId: string) => void;
  awaitTurn: (signal?: AbortSignal) => Promise<void>;
}

async function doEnrich(
  identify: IdentifyPass | null,
  albums: AlbumRow[],
  artists: ArtistRow[],
  signal?: AbortSignal,
): Promise<void> {
  const { setPullProgress } = useTagsStore.getState();
  const total = (identify?.candidates.length ?? 0) + albums.length + artists.length;
  if (total === 0) return;

  try {
    await runEnrichPasses(identify, albums, artists, signal);
  } finally {
    // Covers abort and throw as well as normal completion: a progress bar left mounted at
    // "Fetching metadata... 431 / 2000" with no pass behind it never goes away on its own.
    setPullProgress(null);
  }
}

async function runEnrichPasses(
  identify: IdentifyPass | null,
  albums: AlbumRow[],
  artists: ArtistRow[],
  signal?: AbortSignal,
): Promise<void> {
  const { setPullProgress } = useTagsStore.getState();
  let total = (identify?.candidates.length ?? 0) + albums.length + artists.length;

  setPullProgress({ done: 0, total });
  let done = 0;
  // Every pass reports into one combined progress bar, so the counter is shared rather
  // than taken from any pool's own per-pass count.
  const tick = () => setPullProgress({ done: ++done, total });

  let normalizedIds = new Set<string>();
  if (identify) {
    const { identifiedIds, unvisitedCount } = await runIdentifyPhase(await getDb(), {
      serverId: identify.serverId,
      albums: identify.candidates,
      signal,
      onAlbumDone: tick,
      onIdentified: identify.onIdentified,
      awaitTurn: identify.awaitTurn,
    });
    normalizedIds = identifiedIds;
    total -= unvisitedCount;
    if (signal?.aborted) return;
  }

  // An album the identify phase just normalized is not normalized twice.
  const albumsToNormalize = albums.filter((album) => !normalizedIds.has(album.id));
  total -= albums.length - albumsToNormalize.length;

  await runPool(
    albumsToNormalize,
    async (album) => {
      try {
        await normalizeAlbum(album.id);
      } catch (e) {
        console.warn("Background normalizer failed for:", album.name, e);
      }
      tick();
    },
    { concurrency: POOL_CONCURRENCY, signal },
  );
  if (signal?.aborted) return;

  await runPool(
    artists,
    async (artist) => {
      try {
        await enrichArtistBackground(artist.name, artist.lastfm_artist_name ?? artist.name);
      } catch (e) {
        console.warn("Background enricher failed for:", artist.name, e);
      }
      tick();
    },
    { concurrency: POOL_CONCURRENCY, signal },
  );
}

async function queryStale(staleDays: number): Promise<{ albums: AlbumRow[]; artists: ArtistRow[] }> {
  const db = await getDb();
  const albums = await db.select<AlbumRow[]>(
    `SELECT id, artist, name FROM albums
     WHERE computed_at IS NULL
        OR computed_at < unixepoch('now', '-' || ? || ' days')
     ORDER BY name`,
    [staleDays],
  );
  const artists = await db.select<ArtistRow[]>(
    `SELECT DISTINCT a.name,
            COALESCE(ai.lastfm_artist_name, a.name) AS lastfm_artist_name
     FROM artists a
     LEFT JOIN artist_identity ai ON ai.artist_name = a.name
     WHERE ai.enriched_at IS NULL
        OR ai.enriched_at < unixepoch('now', '-' || ? || ' days')
     ORDER BY a.name`,
    [staleDays],
  );
  return { albums, artists };
}

async function identifyPassFor(serverId: string | null, queryClient: QueryClient): Promise<IdentifyPass | null> {
  if (!serverId) return null;
  const candidates = await readIdentifyCandidates(await getDb(), serverId);
  return {
    serverId,
    candidates,
    onIdentified: (albumId) => invalidateAlbumIdentityReads(queryClient, albumId),
    awaitTurn: (signal) => waitForForegroundIdentify(queryClient, signal),
  };
}

async function isEnrichmentSnoozed(): Promise<boolean> {
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>(
    "SELECT value FROM settings WHERE key = 'enrichment.snooze_until'",
    [],
  );
  const snooze = rows[0]?.value;
  return snooze === "forever" || (!!snooze && Number(snooze) > Math.floor(Date.now() / 1000));
}

/**
 * `activeServerId` is `undefined` until the servers are read back, `null` with none: the pass waits
 * for it, since identify runs on the active server only.
 */
export function useBackgroundNormalizer(activeServerId: string | null | undefined) {
  const queryClient = useQueryClient();
  const [autoRefresh, , isAutoRefreshLoaded] = useSetting("tags.auto_refresh", "true");
  const [stalenessDays, , isStalenessDaysLoaded] = useSetting("tags.staleness_days", "30");
  const [autoIdentify, , isAutoIdentifyLoaded] = useBoolSetting("mb.auto_identify", true);

  useEffect(() => {
    if (!isAutoRefreshLoaded || !isStalenessDaysLoaded || !isAutoIdentifyLoaded) return;
    if (activeServerId === undefined) return;
    if (autoRefresh !== "true") return;
    if (isRunning) return;

    const staleDays = parseStalenessDays(stalenessDays);
    const identifyServerId = autoIdentify ? activeServerId : null;
    isRunning = true;

    async function checkStale() {
      const { setEnrichmentPending } = useTagsStore.getState();
      const { albums, artists } = await queryStale(staleDays);
      const identify = await identifyPassFor(identifyServerId, queryClient);
      const staleCount = albums.length + artists.length;

      // Identify is not counted toward the ask: it runs one album at a time against MusicBrainz, not Last.fm.
      if (staleCount > AUTO_RUN_THRESHOLD) {
        if (!(await isEnrichmentSnoozed())) setEnrichmentPending(staleCount);
        await doEnrich(identify, [], []);
        return;
      }

      await doEnrich(identify, albums, artists);
    }

    // `isRunning` must be cleared on the throwing paths too. It was previously only reset on
    // the three success returns, so a failing `queryStale` (or a failed settings read) left
    // the flag latched true and killed the normalizer for the rest of the session.
    void checkStale()
      .catch((e) => console.warn("Background normalizer: stale check failed", e))
      .finally(() => {
        isRunning = false;
        void queryClient.invalidateQueries({ queryKey: QK.genreTreeAll() });
      });

    // Deliberately no abort-on-cleanup: StrictMode's double mount would otherwise leave the
    // second mount blocked by `isRunning`, still latched until the aborted pass settles.
  }, [
    activeServerId,
    autoIdentify,
    autoRefresh,
    stalenessDays,
    isAutoIdentifyLoaded,
    isAutoRefreshLoaded,
    isStalenessDaysLoaded,
    queryClient,
  ]);
}

export async function runEnrichment(queryClient: QueryClient): Promise<void> {
  if (isRunning) return;
  isRunning = true;
  const { setEnrichmentPending } = useTagsStore.getState();
  setEnrichmentPending(null);
  try {
    const db = await getDb();
    const settings = await db.select<{ key: string; value: string }[]>(
      "SELECT key, value FROM settings WHERE key IN ('tags.staleness_days', 'mb.auto_identify')",
      [],
    );
    const settingOf = (key: string) => settings.find((row) => row.key === key)?.value;
    const staleDays = parseStalenessDays(settingOf("tags.staleness_days"));
    // The active server is the first, as `useServers` orders them.
    const servers = await db.select<{ id: string }[]>("SELECT id FROM servers ORDER BY created_at ASC, id LIMIT 1", []);
    const identifyServerId = settingOf("mb.auto_identify") === "false" ? null : (servers[0]?.id ?? null);
    const { albums, artists } = await queryStale(staleDays);
    await doEnrich(await identifyPassFor(identifyServerId, queryClient), albums, artists);
  } finally {
    isRunning = false;
    void queryClient.invalidateQueries({ queryKey: QK.genreTreeAll() });
  }
}
