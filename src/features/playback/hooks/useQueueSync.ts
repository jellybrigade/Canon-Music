import { useEffect, useRef } from "react";
import { getPlayQueue, savePlayQueue } from "../../../clients/navidrome";
import { getCoverArtUrl } from "../../../clients/navidromeUrls";
import { getDb } from "../../../db";
import type { ServerWithCredential } from "../../../hooks/useServer";
import { onQuit } from "../../../lib/quitFlush";
import { REPLAY_GAIN_COLUMNS, type ReplayGainColumns, replayGainFromRow } from "../../../lib/replayGainRow";
import { usePlayerStore } from "../store/player";
import type { CurrentTrack } from "../store/playerTypes";
import { queueInPlayOrder } from "../store/queueOrder";

// In play order, so another client resuming this queue plays the same next track; a shuffled
// queue restored from the server comes back unshuffled in that order.
function serverQueueIds(serverId: string, queue: CurrentTrack[], isShuffled: boolean, shuffleOrder: number[]) {
  const prefix = `${serverId}:`;
  return queueInPlayOrder(queue, isShuffled, shuffleOrder)
    .map(({ track }) => (track.id.startsWith(prefix) ? track.id.slice(prefix.length) : null))
    .filter((id): id is string => id != null);
}

export function useQueueSync(serverWithCred: ServerWithCredential | null | undefined) {
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const queue = usePlayerStore((s) => s.queue);
  const isShuffled = usePlayerStore((s) => s.isShuffled);
  const shuffleOrder = usePlayerStore((s) => s.shuffleOrder);
  const restoreQueue = usePlayerStore((s) => s.restoreQueue);
  const isPlaying = usePlayerStore((s) => s.isPlaying);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A restored queue nobody has played yet tells the server nothing new, and pushing it would
  // overwrite the queue and position another client saved since.
  const hasPlayedRef = useRef(false);
  if (isPlaying) hasPlayedRef.current = true;
  const hasPlayed = hasPlayedRef.current;

  // Restore queue from server on first connect (only if nothing is already playing)
  useEffect(() => {
    if (!serverWithCred || isPlaying || currentTrack) return;

    const { server, credential } = serverWithCred;
    // A switch to another server or an unmount while this restore awaits retires it.
    let isCancelled = false;

    void (async () => {
      const db = await getDb();

      // Must gate the server-side restore too, or turning this setting off still lets
      // the server put the queue back after the local snapshot is suppressed.
      const settingRows = await db.select<{ value: string }[]>(
        "SELECT value FROM settings WHERE key = 'queue.restore_on_startup'",
        [],
      );
      if (settingRows[0]?.value !== "true") return;

      const saved = await getPlayQueue(server.url, server.username, credential, server.alt_url ?? undefined);
      if (!saved || saved.trackIds.length === 0) return;

      type TrackMeta = {
        id: string;
        title: string;
        artist: string | null;
        duration: number | null;
        album_id: string | null;
        artwork_url: string | null;
        album_name: string | null;
      } & ReplayGainColumns;

      // Batch-fetch all tracks by native ID
      const placeholders = saved.trackIds.map(() => "?").join(",");
      const canonIds = saved.trackIds.map((nid) => `${server.id}:${nid}`);
      const rows = await db.select<TrackMeta[]>(
        `SELECT t.id, t.title, t.artist, t.duration, t.album_id,
                a.artwork_url, a.name AS album_name, ${REPLAY_GAIN_COLUMNS}
         FROM tracks t LEFT JOIN albums a ON a.id = t.album_id
         WHERE t.id IN (${placeholders})`,
        canonIds,
      );

      if (rows.length === 0) return;

      // Build an id→row map to preserve queue order
      const rowMap = new Map(rows.map((r) => [r.id, r]));
      const orderedTracks = canonIds.map((cid) => rowMap.get(cid)).filter((r): r is TrackMeta => r != null);

      if (orderedTracks.length === 0) return;

      // The "nothing is playing" check above ran before a network round trip and two DB reads.
      // loadSettings' own queue_state restore can land inside that window, and restoreQueue
      // would overwrite it. Whoever got there first wins.
      if (isCancelled || usePlayerStore.getState().currentTrack) return;

      const trackObjs = orderedTracks.map((r) => ({
        id: r.id,
        title: r.title,
        artist: r.artist,
        duration: r.duration,
        album: r.album_name ?? null,
        albumId: r.album_id,
        coverArtUrl: r.artwork_url ? getCoverArtUrl(server.id, r.artwork_url, 64) : null,
        artworkRef: r.artwork_url,
        replayGain: replayGainFromRow(r),
      }));

      const currentCanonId = saved.currentId ? `${server.id}:${saved.currentId}` : null;
      const startIndex = currentCanonId ? trackObjs.findIndex((t) => t.id === currentCanonId) : -1;

      // Seeds the queue only. Loading the track here would download and decode it at startup
      // for playback the user never asked for, and the pause that followed had to win a race
      // against the download thread appending to the sink. The saved position is the current track's.
      if (startIndex >= 0) restoreQueue(trackObjs, startIndex, saved.positionMs / 1000);
      else restoreQueue(trackObjs, 0);
    })();
    return () => {
      isCancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverWithCred?.server.id]);

  // Save queue to server (debounced 10s)
  useEffect(() => {
    if (!serverWithCred || !currentTrack || queue.length === 0 || !hasPlayed) return;
    const { server, credential } = serverWithCred;

    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      const nativeIds = serverQueueIds(server.id, queue, isShuffled, shuffleOrder);

      const currentNativeId = currentTrack.id.startsWith(`${server.id}:`)
        ? currentTrack.id.slice(server.id.length + 1)
        : null;

      const { elapsed: el } = usePlayerStore.getState();
      savePlayQueue(
        server.url,
        server.username,
        credential,
        nativeIds,
        currentNativeId,
        Math.round((el ?? 0) * 1000),
        server.alt_url ?? undefined,
      ).catch((err: unknown) => console.warn("Saving the queue to the server failed", err));
    }, 10_000);

    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
    // Depends on the queue array itself, not its length: a reorder, or a removal paired with
    // an addition, changes the queue without changing how long it is, and keying on length
    // meant the server kept the stale order. Shuffle changes the play order the server is sent.
  }, [serverWithCred, currentTrack?.id, queue, isShuffled, shuffleOrder, hasPlayed]);

  // Save immediately on visibility change (tab loses focus) or quit
  useEffect(() => {
    if (!serverWithCred) return;
    const { server, credential } = serverWithCred;

    function saveNow(): Promise<void> {
      const state = usePlayerStore.getState();
      const { queue: q, currentTrack: ct, elapsed: el } = state;
      if (!ct || q.length === 0 || !hasPlayedRef.current) return Promise.resolve();
      const prefix = `${server.id}:`;
      const nativeIds = serverQueueIds(server.id, q, state.isShuffled, state.shuffleOrder);
      const currentNativeId = ct.id.startsWith(prefix) ? ct.id.slice(prefix.length) : null;
      return savePlayQueue(
        server.url,
        server.username,
        credential,
        nativeIds,
        currentNativeId,
        Math.round((el ?? 0) * 1000),
        server.alt_url ?? undefined,
      ).catch((err: unknown) => console.warn("Saving the queue to the server failed", err));
    }

    function onVisibilityChange() {
      if (document.visibilityState === "hidden") void saveNow();
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    const stopQuitFlush = onQuit(saveNow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopQuitFlush();
    };
  }, [serverWithCred?.server.id]);
}
