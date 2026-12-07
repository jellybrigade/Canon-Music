import type { QueryClient } from "@tanstack/react-query";
import { QK } from "../../../lib/queryKeys";

// MusicBrainz serves requests in arrival order, so a background album's lookups interleave
// one for one with these, which a person is waiting on, and double their wait.
const FOREGROUND_LOOKUPS = [QK.albumIdentifyCandidatesAll(), QK.releaseGroupTracksAll(), QK.autoIdentifyAlbumAll()];

/** Idle time before background identify takes its next album: the dialog's track checks start a render after its search ends. */
export const FOREGROUND_SETTLE_MS = 2000;

function foregroundState(queryClient: QueryClient): { isBusy: boolean; lastEndedAt: number } {
  let isBusy = false;
  let lastEndedAt = 0;
  for (const queryKey of FOREGROUND_LOOKUPS) {
    for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
      if (query.state.fetchStatus === "fetching") isBusy = true;
      lastEndedAt = Math.max(lastEndedAt, query.state.dataUpdatedAt, query.state.errorUpdatedAt);
    }
  }
  return { isBusy, lastEndedAt };
}

function nextCacheEvent(queryClient: QueryClient, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      unsubscribe();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const unsubscribe = queryClient.getQueryCache().subscribe(finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Resolves once no Identify dialog or album open lookup has run for `FOREGROUND_SETTLE_MS`; at once if none ran or `signal` aborts. */
export async function waitForForegroundIdentify(queryClient: QueryClient, signal?: AbortSignal): Promise<void> {
  while (!signal?.aborted) {
    const { isBusy, lastEndedAt } = foregroundState(queryClient);
    if (isBusy) {
      await nextCacheEvent(queryClient, signal);
      continue;
    }
    const settleLeft = lastEndedAt + FOREGROUND_SETTLE_MS - Date.now();
    if (settleLeft <= 0) return;
    await sleep(settleLeft, signal);
  }
}
