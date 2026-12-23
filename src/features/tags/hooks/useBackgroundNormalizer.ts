import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { fetchArtistInfo } from "../../../clients/lastfm";
import { getDb } from "../../../db";
import { readSetting, useBoolSetting, useSetting } from "../../../hooks/useSetting";
import { runPool } from "../../../lib/asyncPool";
import { parseStalenessDays } from "../../../lib/numberSetting";
import { QK } from "../../../lib/queryKeys";
import { SESSION_STATE_KEYS } from "../../../lib/sessionStateKeys";
import {
  type IdentifyCandidate,
  readIdentifyCandidates,
  runIdentifyPhase,
} from "../../enrichment/lib/backgroundIdentify";
import { waitForForegroundIdentify } from "../../enrichment/lib/foregroundIdentify";
import { invalidateAlbumIdentityReads } from "../../enrichment/lib/identityInvalidation";
import { beginPullRun, type PullRun } from "../lib/pullRun";
import { normalizeAlbum } from "../lib/tagNormalize";
import { useTagsStore } from "../store/tags";

// No inter-item delay: Last.fm's shared token bucket is the throttle. Concurrency only
// overlaps local work with its waits; kept low so writes don't starve UI reads.
const POOL_CONCURRENCY = 3;
const AUTO_RUN_THRESHOLD = 300;

/** The pass under way, settled (never rejected) once it ends. */
let runningPass: Promise<void> | null = null;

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

interface StaleWork {
  albums: AlbumRow[];
  artists: ArtistRow[];
}

/** Takes stale work into the pass under way; `false` once that pass was stopped or has nothing left to run. */
let addToRunningPass: ((work: StaleWork) => boolean) | null = null;

async function doEnrich(identify: IdentifyPass | null, stale: StaleWork): Promise<void> {
  const total = (identify?.candidates.length ?? 0) + stale.albums.length + stale.artists.length;
  if (total === 0) return;

  const run = beginPullRun();
  try {
    await runEnrichPasses(identify, stale, run);
  } finally {
    addToRunningPass = null;
    // Covers abort and throw as well as normal completion: progress left at "431 / 2000"
    // with no pass behind it never goes away on its own.
    run.end();
  }
}

async function runEnrichPasses(identify: IdentifyPass | null, stale: StaleWork, run: PullRun): Promise<void> {
  const { signal } = run;
  const seenAlbumIds = new Set<string>();
  const seenArtistNames = new Set<string>();
  let queuedAlbums: AlbumRow[] = [];
  let queuedArtists: ArtistRow[] = [];
  let total = identify?.candidates.length ?? 0;
  let done = 0;
  // Every pass reports into one combined progress, so the counter is shared rather than taken
  // from any pool's own per-pass count.
  const report = () =>
    run.report({ done, total, isIdentifyOnly: seenAlbumIds.size === 0 && seenArtistNames.size === 0 });
  const tick = () => {
    done += 1;
    report();
  };
  const add = ({ albums, artists }: StaleWork) => {
    const newAlbums = albums.filter((album) => !seenAlbumIds.has(album.id));
    const newArtists = artists.filter((artist) => !seenArtistNames.has(artist.name));
    for (const album of newAlbums) seenAlbumIds.add(album.id);
    for (const artist of newArtists) seenArtistNames.add(artist.name);
    queuedAlbums.push(...newAlbums);
    queuedArtists.push(...newArtists);
    total += newAlbums.length + newArtists.length;
    report();
  };

  add(stale);
  addToRunningPass = (work) => {
    if (signal.aborted) return false;
    add(work);
    return true;
  };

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
  }

  while (!signal.aborted && (queuedAlbums.length > 0 || queuedArtists.length > 0)) {
    const albums = queuedAlbums;
    const artists = queuedArtists;
    queuedAlbums = [];
    queuedArtists = [];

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
  // In the same tick as the last look at the queue, so nothing is added to a pass that won't run it.
  addToRunningPass = null;
}

async function queryStale(staleDays: number): Promise<StaleWork> {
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

async function identifyPassFor(
  { serverId, staleDays }: { serverId: string | null; staleDays: number },
  queryClient: QueryClient,
): Promise<IdentifyPass | null> {
  if (!serverId) return null;
  const candidates = await readIdentifyCandidates(await getDb(), { serverId, staleDays });
  return {
    serverId,
    candidates,
    onIdentified: (albumId) => invalidateAlbumIdentityReads(queryClient, albumId),
    awaitTurn: (signal) => waitForForegroundIdentify(queryClient, signal),
  };
}

/** Only for a caller that just saw `runningPass` null, with no await in between. */
async function runAsRunningPass(queryClient: QueryClient, pass: () => Promise<void>): Promise<void> {
  const run = pass().finally(() => {
    // Cleared on the throwing paths too: left set, it would refuse every later pass this session.
    runningPass = null;
    void queryClient.invalidateQueries({ queryKey: QK.genreTreeAll() });
  });
  runningPass = run.catch(() => {});
  return run;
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
    if (runningPass) return;

    const staleDays = parseStalenessDays(stalenessDays);
    const identifyServerId = autoIdentify ? activeServerId : null;

    async function checkStale() {
      const { setEnrichmentPending } = useTagsStore.getState();
      const stale = await queryStale(staleDays);
      const identify = await identifyPassFor({ serverId: identifyServerId, staleDays }, queryClient);
      const staleCount = stale.albums.length + stale.artists.length;

      // Identify is not counted toward the ask: it runs one album at a time against MusicBrainz, not Last.fm.
      if (staleCount > AUTO_RUN_THRESHOLD) {
        // Already answered in setup: `useFirstMetadataFetch` fetches it all after the sync.
        const isFetchChosen = (await readSetting(SESSION_STATE_KEYS.firstMetadataFetch, "false")) === "true";
        if (!isFetchChosen && !(await isEnrichmentSnoozed())) setEnrichmentPending(staleCount);
        await doEnrich(identify, { albums: [], artists: [] });
        return;
      }

      await doEnrich(identify, stale);
    }

    void runAsRunningPass(queryClient, checkStale).catch((e) =>
      console.warn("Background normalizer: stale check failed", e),
    );

    // Deliberately no abort-on-cleanup: StrictMode's double mount would otherwise leave the
    // second mount blocked by `runningPass`, still set until the aborted pass settles.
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

/** Fetches everything stale: added to the pass under way when there is one, else as a pass of its own.
 * Resolves to `false` when the fetch itself failed; a stopped one, or albums that failed in it, still count as run. */
export async function runEnrichment(queryClient: QueryClient): Promise<boolean> {
  const { enrichmentPending, setEnrichmentPending } = useTagsStore.getState();
  setEnrichmentPending(null);
  try {
    await fetchStale(queryClient);
    return true;
  } catch (e) {
    console.warn("Fetching stale metadata failed", e);
    setEnrichmentPending(enrichmentPending);
    return false;
  }
}

async function fetchStale(queryClient: QueryClient): Promise<void> {
  const db = await getDb();
  const settings = await db.select<{ key: string; value: string }[]>(
    "SELECT key, value FROM settings WHERE key IN ('tags.staleness_days', 'mb.auto_identify')",
    [],
  );
  const settingOf = (key: string) => settings.find((row) => row.key === key)?.value;
  const staleDays = parseStalenessDays(settingOf("tags.staleness_days"));

  if (runningPass) {
    const stale = await queryStale(staleDays);
    if (addToRunningPass?.(stale)) return runningPass ?? undefined;
  }
  // A pass that was stopped, or is ending, takes nothing more: this one starts after it.
  while (runningPass) await runningPass;

  await runAsRunningPass(queryClient, async () => {
    // The active server is the first, as `useServers` orders them.
    const servers = await db.select<{ id: string }[]>("SELECT id FROM servers ORDER BY created_at ASC, id LIMIT 1", []);
    const serverId = settingOf("mb.auto_identify") === "false" ? null : (servers[0]?.id ?? null);
    const stale = await queryStale(staleDays);
    await doEnrich(await identifyPassFor({ serverId, staleDays }, queryClient), stale);
  });
}
