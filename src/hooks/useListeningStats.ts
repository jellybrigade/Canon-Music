import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { getDb } from "../db";
import { HOME_GC_TIME, HOME_STALE_TIME } from "../lib/homeQueryTiming";
import { QK } from "../lib/queryKeys";
import type { AlbumRow } from "../types/library";

export interface AlbumStatRow extends AlbumRow {
  plays: number;
  last_played: string;
}

/** A partially-heard album, carrying the counts both "finish the album" and
 *  "almost done" are derived from. */
export interface PartialAlbumRow extends AlbumRow {
  heard: number;
  total: number;
}

// The same three sources the album play count adds up: the server's count, what Canon
// scrobbled, and plays still waiting in the offline queue.
const TRACK_HEARD_SQL = `(t.play_count > 0
  OR EXISTS (SELECT 1 FROM scrobble_history sh WHERE sh.track_id = t.id)
  OR EXISTS (SELECT 1 FROM scrobble_queue sq WHERE sq.track_id = t.id))`;

const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface ListeningLists {
  /** Albums heard within the window, most plays first. */
  onRepeat: AlbumStatRow[];
  /** Albums with play history not heard within the window, oldest first. */
  rediscover: AlbumStatRow[];
  /** Albums with 1-3 plays, oldest first. */
  hiddenGem: AlbumStatRow[];
  /** Every played album, least recently played first. */
  vault: AlbumStatRow[];
  /** Albums where at least half the tracks were heard, but not all. */
  almostDone: PartialAlbumRow[];
}

const byLastPlayed = (a: AlbumStatRow, b: AlbumStatRow) => a.last_played.localeCompare(b.last_played);

export function deriveListeningLists(
  stats: AlbumStatRow[],
  partiallyHeard: PartialAlbumRow[],
  cutoff: string,
): ListeningLists {
  const onRepeat = stats.filter((s) => s.last_played >= cutoff);
  const recentIds = new Set(onRepeat.map((s) => s.id));
  return {
    onRepeat,
    rediscover: stats.filter((s) => !recentIds.has(s.id)).sort(byLastPlayed),
    hiddenGem: stats.filter((s) => s.plays >= 1 && s.plays <= 3).sort(byLastPlayed),
    vault: [...stats].sort(byLastPlayed),
    almostDone: partiallyHeard.filter((a) => a.heard * 2 >= a.total),
  };
}

const NO_STATS: AlbumStatRow[] = [];
const NO_PARTIALS: PartialAlbumRow[] = [];

export function useListeningStats(serverId: string) {
  const query = useQuery<AlbumStatRow[]>({
    queryKey: QK.albumsListeningStats(serverId),
    queryFn: async () => {
      const db = await getDb();
      return db.select<AlbumStatRow[]>(
        `SELECT a.id, a.server_id, a.name, a.artist, a.year, a.artwork_url,
                a.play_count + COALESCE(q.pending, 0) AS plays,
                -- Local scrobbles only know about plays through Canon, so on a fresh
                -- install against an established server every album would come back
                -- with no timestamp at all and "On Repeat" would be permanently empty.
                -- Fall back to the server's own last-played. scrobbled_at is stored as
                -- "YYYY-MM-DD HH:MM:SS" and played_at is ISO 8601, so the local side is
                -- reshaped to match before either is compared lexicographically here or
                -- against the ISO cutoff below.
                COALESCE(
                  MAX(
                    MAX(
                      COALESCE(REPLACE(sh.scrobbled_at, ' ', 'T') || 'Z', ''),
                      COALESCE(a.played_at, '')
                    )
                  ),
                  ''
                ) AS last_played
         FROM albums a
         LEFT JOIN tracks t ON t.album_id = a.id
         LEFT JOIN scrobble_history sh ON sh.track_id = t.id
         LEFT JOIN (
           SELECT t2.album_id AS album_id, COUNT(*) AS pending
           FROM scrobble_queue sq
           JOIN tracks t2 ON t2.id = sq.track_id
           GROUP BY t2.album_id
         ) q ON q.album_id = a.id
         WHERE a.server_id = ? AND a.artwork_url IS NOT NULL
         GROUP BY a.id
         HAVING plays > 0
         ORDER BY plays DESC, a.id`,
        [serverId],
      );
    },
    staleTime: HOME_STALE_TIME,
    gcTime: HOME_GC_TIME,
  });

  // One partially-heard pass serves both "finish the album" and "almost done" (used to be
  // two queries over the same join, differing only in HAVING); almost-done is the >= half subset.
  const partialQuery = useQuery<PartialAlbumRow[]>({
    queryKey: QK.albumsPartiallyHeard(serverId),
    queryFn: async () => {
      const db = await getDb();
      return db.select<PartialAlbumRow[]>(
        `SELECT a.id, a.server_id, a.name, a.artist, a.year, a.artwork_url,
                COUNT(CASE WHEN ${TRACK_HEARD_SQL} THEN 1 END) AS heard,
                COUNT(t.id) AS total
         FROM albums a
         JOIN tracks t ON t.album_id = a.id
         WHERE a.server_id = ? AND a.artwork_url IS NOT NULL
         GROUP BY a.id
         HAVING heard > 0 AND heard < total
         ORDER BY a.name, a.id`,
        [serverId],
      );
    },
    staleTime: HOME_STALE_TIME,
    gcTime: HOME_GC_TIME,
  });

  const stats = query.data ?? NO_STATS;
  const finishTheAlbum = partialQuery.data ?? NO_PARTIALS;

  const cutoff = useMemo(
    () => new Date(Date.now() - RECENT_WINDOW_MS).toISOString(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [Math.floor(Date.now() / (60 * 60 * 1000))], // re-derive at most once per hour
  );

  const lists = useMemo(() => deriveListeningLists(stats, finishTheAlbum, cutoff), [stats, finishTheAlbum, cutoff]);

  // Set of album ids that have any play history, built from stats (not returned
  // from queryFn directly to avoid React Query structuralSharing Set-ref bug)
  const playedAlbumIds = useMemo(() => new Set(stats.map((s) => s.id)), [stats]);

  const { refetch: refetchStats } = query;
  const { refetch: refetchPartials } = partialQuery;
  const retry = useCallback(() => {
    void refetchStats();
    void refetchPartials();
  }, [refetchStats, refetchPartials]);

  return {
    isLoading: query.isLoading || partialQuery.isLoading,
    error: query.error ?? partialQuery.error,
    retry,
    stats,
    ...lists,
    finishTheAlbum,
    playedAlbumIds,
  };
}
