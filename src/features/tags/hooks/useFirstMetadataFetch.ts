import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useBoolSetting } from "../../../hooks/useSetting";
import { SESSION_STATE_KEYS } from "../../../lib/sessionStateKeys";
import { runEnrichment } from "./useBackgroundNormalizer";

// Module-level: the library syncs every few minutes, and a fetch can outlast many syncs.
let isFetching = false;

async function fetchOnce(queryClient: QueryClient, setPending: (isPending: boolean) => Promise<void>): Promise<void> {
  if (isFetching) return;
  isFetching = true;
  try {
    const hasRun = await runEnrichment(queryClient);
    // Only now, so quitting midway or a failed fetch is picked up again after a later sync.
    if (hasRun) await setPending(false);
  } finally {
    isFetching = false;
  }
}

/** Runs the full metadata fetch chosen in setup once a sync has filled the library: the launch pass finds it empty. */
export function useFirstMetadataFetch(lastSyncedAt: number | null): void {
  const queryClient = useQueryClient();
  const [isPending, setPending, isPendingLoaded] = useBoolSetting(SESSION_STATE_KEYS.firstMetadataFetch, false);
  const [isAutoRefreshOn, , isAutoRefreshLoaded] = useBoolSetting("tags.auto_refresh", true);
  const shouldFetch = isPendingLoaded && isPending && isAutoRefreshLoaded && isAutoRefreshOn;

  useEffect(() => {
    if (lastSyncedAt === null || !shouldFetch) return;
    void fetchOnce(queryClient, setPending);
  }, [lastSyncedAt, shouldFetch, queryClient, setPending]);
}
