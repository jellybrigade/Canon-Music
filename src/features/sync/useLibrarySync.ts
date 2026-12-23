import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ServerWithCredential } from "../../hooks/useServer";
import { useSetting } from "../../hooks/useSetting";
import { errorMessage } from "../../lib/errorMessage";
import { QK } from "../../lib/queryKeys";
import { useAlbumBrowseSessionStore } from "../../store/albumBrowseSessionStore";
import { useAllTracksSessionStore } from "../../store/allTracksSessionStore";
import { useArtistBrowseSessionStore } from "../../store/artistBrowseSessionStore";
import { useGenresSessionStore } from "../../store/genresSessionStore";
import { useLovedSessionStore } from "../../store/lovedSessionStore";
import { usePlaylistSessionStore } from "../../store/playlistSessionStore";
import { subscribeLibrarySyncRequests } from "./librarySyncRequests";
import type { SyncOptions, SyncProgress } from "./sync";
import { syncLibrary } from "./sync";

export type SyncStatus = "idle" | "syncing" | "done" | "partial" | "error";

export interface SyncOutcome {
  status: "done" | "partial" | "error";
  albumsChanged: boolean;
  /** Empty when the run finished clean. */
  error: string;
}

export interface RunSyncOptions extends SyncOptions {
  /** Called once when the run this call started ends, after its album refresh was requested. */
  onSettled?: (outcome: SyncOutcome) => void;
  /** While a run is in flight, start another once it settles instead of refusing: the run in
   *  flight read the server before this request, so it can't answer it. */
  queueIfBusy?: boolean;
}

interface QueuedSync {
  target: ServerWithCredential;
  syncOptions: SyncOptions;
  settleCallbacks: ((outcome: SyncOutcome) => void)[];
}

// Clearing the claim immediately on failure would hammer an unreachable server, so retry is
// delayed and bounded; past the last delay only the manual sync button or a server switch retries.
const RETRY_DELAYS_MS = [30_000, 120_000, 300_000];

/** "a", "a and b", "a, b and c". A plain join reads as a chain past two items. */
function listPhrase(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export function useLibrarySync(target: ServerWithCredential | undefined) {
  const queryClient = useQueryClient();
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");
  const [syncError, setSyncError] = useState<string>("");
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  // When the bounded backoff below will fire, so the failure banner can count it
  // down instead of reading as a permanent fault. Null once the backoff is spent.
  const [nextRetryAt, setNextRetryAt] = useState<number | null>(null);
  const syncingRef = useRef(false);
  const syncedRef = useRef<string | null>(null);
  // Lets the settle handler below see which server is selected now, not which
  // one this run started for.
  const serverRef = useRef<ServerWithCredential | undefined>(target);
  serverRef.current = target;
  const [autoSyncIntervalMin] = useSetting("library.auto_sync_interval_min", "5");
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryRef = useRef<{ id: string; attempts: number } | null>(null);
  // A stopped syncLibrary still settles a moment later, after the hook may be gone.
  // Everything the handler does then is either dead or wrong.
  const mountedRef = useRef(true);
  const runRef = useRef<{ serverId: string; controller: AbortController } | null>(null);
  const fanoutTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const queuedRef = useRef<QueuedSync | null>(null);

  function stopRunUnlessFor(serverId: string | undefined) {
    if (runRef.current && runRef.current.serverId !== serverId) runRef.current.controller.abort();
  }

  function clearRetryTimer() {
    if (retryTimerRef.current === null) return;
    clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
  }

  function scheduleFanout(step: () => void, delay: number) {
    fanoutTimersRef.current.push(setTimeout(step, delay));
  }

  function clearFanoutTimers() {
    for (const id of fanoutTimersRef.current) clearTimeout(id);
    fanoutTimersRef.current = [];
  }

  function scheduleRetry(s: ServerWithCredential) {
    const id = s.server.id;
    const attempts = retryRef.current?.id === id ? retryRef.current.attempts : 0;
    const delay = RETRY_DELAYS_MS[attempts];
    if (delay === undefined) {
      setNextRetryAt(null);
      return;
    }
    retryRef.current = { id, attempts: attempts + 1 };
    clearRetryTimer();
    setNextRetryAt(Date.now() + delay);
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      // The stamp is spent whether or not this retry goes on to start a run: the
      // bail-outs below leave nothing to count down to.
      setNextRetryAt(null);
      const latest = serverRef.current;
      if (!latest || latest.server.id !== id) return;
      // The claim is the only thing stopping this server being synced again, so
      // it has to go before syncIfNeeded can do anything.
      if (syncedRef.current === id) syncedRef.current = null;
      syncIfNeeded(latest);
    }, delay);
  }

  // Requests made during one run share the run after it.
  function queueSync(s: ServerWithCredential, { onSettled, queueIfBusy: _, ...syncOptions }: RunSyncOptions) {
    const queued = queuedRef.current?.target.server.id === s.server.id ? queuedRef.current : null;
    const isForced = queued?.syncOptions.forceTrackPass === true || syncOptions.forceTrackPass === true;
    // A quick request is a subset of a full one, so one full request in the batch makes the run full.
    const isNewAlbumsOnly =
      !isForced && (queued ? queued.syncOptions.newAlbumsOnly === true : true) && syncOptions.newAlbumsOnly === true;
    let mergedOptions: SyncOptions = {};
    if (isForced) mergedOptions = { forceTrackPass: true };
    else if (isNewAlbumsOnly) mergedOptions = { newAlbumsOnly: true };
    queuedRef.current = {
      target: s,
      syncOptions: mergedOptions,
      settleCallbacks: [...(queued?.settleCallbacks ?? []), ...(onSettled ? [onSettled] : [])],
    };
  }

  /** Returns whether the request was taken: a run started, or one queued behind the run in flight. */
  function runSync(s: ServerWithCredential, options?: RunSyncOptions): boolean {
    if (syncingRef.current) {
      if (options?.queueIfBusy !== true) return false;
      queueSync(s, options);
      return true;
    }
    const { onSettled, queueIfBusy: _, ...requested } = options ?? {};
    // A quick run leaves prune, loved and playlists to a full one, so it can't stand in for
    // a full run that failed: its success would end the retries.
    const isAfterFailure = retryRef.current?.id === s.server.id;
    const syncOptions = isAfterFailure ? { ...requested, newAlbumsOnly: false } : requested;
    syncingRef.current = true;
    const controller = new AbortController();
    runRef.current = { serverId: s.server.id, controller };
    clearRetryTimer();
    let failed = false;
    let outcome: SyncOutcome = { status: "error", albumsChanged: false, error: "" };
    setSyncStatus("syncing");
    setSyncError("");
    setSyncProgress(null);
    setNextRetryAt(null);
    // No bump here: nothing has been written yet, so bumping would force a full re-read for
    // no reason. Progress fires often on a large library, so the callback below debounces its bump.
    let lastInvalidate = 0;
    syncLibrary(
      s.server,
      s.credential,
      (progress) => {
        // Progress state is cheap to set and is the only thing telling the user a
        // long first sync is moving rather than hung, so it updates every tick.
        // Only the store bump, which forces a full album re-read, is debounced.
        setSyncProgress(progress);
        const now = Date.now();
        if (now - lastInvalidate < 1500) return;
        lastInvalidate = now;
        useAlbumBrowseSessionStore.getState().bumpRefresh();
      },
      {
        ...syncOptions,
        signal: controller.signal,
        onLovedWritten: () => useLovedSessionStore.getState().bumpRefresh(),
      },
    )
      .then(({ failedAlbums, failedPlaylists, skippedStages, albumTracksIncomplete, changed }) => {
        if (!mountedRef.current) return;
        const hasPartialFailure =
          failedAlbums > 0 || failedPlaylists > 0 || skippedStages.length > 0 || albumTracksIncomplete;
        outcome = { status: hasPartialFailure ? "partial" : "done", albumsChanged: changed.albums, error: "" };
        setSyncStatus(outcome.status);
        setLastSyncedAt(Date.now());
        if (retryRef.current?.id === s.server.id) retryRef.current = null;
        if (hasPartialFailure) {
          const messages = [];
          const parts = [];
          if (failedAlbums > 0) parts.push(`${failedAlbums} album${failedAlbums > 1 ? "s" : ""}`);
          if (failedPlaylists > 0) parts.push(`${failedPlaylists} playlist${failedPlaylists > 1 ? "s" : ""}`);
          if (parts.length > 0) messages.push(`failed to fetch tracks for ${listPhrase(parts)}`);
          // Skipped stages kept their stored data, so say so rather than implying data loss.
          if (skippedStages.length > 0) messages.push(`${listPhrase(skippedStages)} unchanged (server unreachable)`);
          // The album pass is different: it stopped part way, so those albums were
          // not read at all and cannot be described as unchanged.
          if (albumTracksIncomplete) {
            messages.push("stopped reading album tracks early (server unreachable), the rest follow next sync");
          }
          outcome.error = `Sync partial: ${messages.join("; ")}.`;
          setSyncError(outcome.error);
        }
        // Each bump invalidates a session-store snapshot and forces a full
        // re-read of that table, so only bump what this sync actually wrote.
        // An idle auto-sync (nothing changed server-side) now bumps nothing.
        const libraryChanged = changed.albums || changed.tracks;
        if (libraryChanged) {
          useAlbumBrowseSessionStore.getState().bumpRefresh();
          void queryClient.invalidateQueries({ queryKey: QK.genreTreeAll() });
          // Play counts from other clients and pruned albums arrive only through sync.
          void queryClient.invalidateQueries({ queryKey: QK.albumsListeningStatsAll() });
          void queryClient.invalidateQueries({ queryKey: QK.albumsPartiallyHeardAll() });
        }
        // A prune drops pins and recents along with their albums, tracks or last album of an artist.
        if (libraryChanged || changed.artists) {
          void queryClient.invalidateQueries({ queryKey: QK.pinsAll() });
          void queryClient.invalidateQueries({ queryKey: QK.recentsAll() });
        }
        scheduleFanout(() => {
          if (changed.artists) useArtistBrowseSessionStore.getState().bumpRefresh();
          if (libraryChanged) {
            useGenresSessionStore.getState().bumpRefresh();
            useAllTracksSessionStore.getState().bumpRefresh();
          }
        }, 300);
        scheduleFanout(() => {
          // Tracks too: an album shows loved through its tracks, whose rows can land after their hearts.
          if (changed.loved || changed.tracks) useLovedSessionStore.getState().bumpRefresh();
          if (changed.playlists) {
            // changed.playlists covers ordered track ids too, and the sync
            // DELETEs + re-INSERTs playlist_tracks, so both ticks must move or
            // an open playlist keeps showing stale track order.
            usePlaylistSessionStore.getState().bumpPlaylists();
            usePlaylistSessionStore.getState().bumpPlaylistTracks();
          }
        }, 600);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          outcome = { status: "error", albumsChanged: false, error: "Sync stopped." };
          return;
        }
        failed = true;
        console.error("Sync failed:", err);
        if (!mountedRef.current) return;
        outcome = { status: "error", albumsChanged: false, error: errorMessage(err) };
        setSyncStatus("error");
        setSyncError(outcome.error);
      })
      .finally(() => {
        if (runRef.current?.controller === controller) runRef.current = null;
        if (!mountedRef.current) return;
        // Here rather than in `.then`, so a throw later in that handler can't settle the run twice.
        onSettled?.(outcome);
        syncingRef.current = false;
        setSyncProgress(null);
        // The user may have switched servers while this run was in flight, in
        // which case the effect below could not start one for the new server.
        const latest = serverRef.current;
        const queued = queuedRef.current;
        queuedRef.current = null;
        // A stopped run read nothing to completion, so its server is not synced yet.
        if (controller.signal.aborted && syncedRef.current === s.server.id) syncedRef.current = null;
        if (!latest) {
          if (controller.signal.aborted) setSyncStatus("idle");
          return;
        }
        // Asked for by the user after this run read the server, so it outranks the backoff.
        if (queued && queued.target.server.id === latest.server.id) {
          runSync(latest, {
            ...queued.syncOptions,
            onSettled: (queuedOutcome) => {
              for (const settleCallback of queued.settleCallbacks) settleCallback(queuedOutcome);
            },
          });
          return;
        }
        // A failure leaves the server claimed, so syncIfNeeded would do nothing
        // here; the backoff is what gets it retried. A server switched to while
        // this run was failing is a different server and syncs straight away.
        if (failed && latest.server.id === s.server.id) {
          scheduleRetry(s);
          return;
        }
        syncIfNeeded(latest);
      });
    return true;
  }

  // Claims the server as synced only once a run actually starts. Stamping first lost the sync
  // when one was already in flight: runSync is a no-op then, but nothing counted as pending.
  function syncIfNeeded(s: ServerWithCredential) {
    if (syncedRef.current === s.server.id) return;
    if (runSync(s)) syncedRef.current = s.server.id;
  }

  useEffect(() => {
    // An equal-but-new object for the same server keeps its run.
    stopRunUnlessFor(target?.server.id);
    if (!target) return;
    syncIfNeeded(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  // Re-armed in the body: StrictMode's mount/unmount/mount would otherwise leave every
  // later run's settle handler permanently disarmed.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runRef.current?.controller.abort();
      clearRetryTimer();
      clearFanoutTimers();
    };
  }, []);

  // runSync reads only refs and stable setters, so the first render's copy stays current.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(
    () =>
      subscribeLibrarySyncRequests((serverId) => {
        const latest = serverRef.current;
        if (latest?.server.id === serverId) runSync(latest, { queueIfBusy: true });
      }),
    [],
  );

  useEffect(() => {
    const intervalMin = parseInt(autoSyncIntervalMin, 10);
    if (!target || Number.isNaN(intervalMin) || intervalMin <= 0) return;
    // Keyed on the id, not the object: `App.tsx` yields an equal-but-new object on any
    // refetch, and re-arming on each one would reset the countdown before a tick could land.
    const id = setInterval(
      () => {
        const latest = serverRef.current;
        if (latest) runSync(latest);
      },
      intervalMin * 60 * 1000,
    );
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.server.id, autoSyncIntervalMin]);

  return { syncStatus, syncError, syncProgress, lastSyncedAt, nextRetryAt, runSync };
}
