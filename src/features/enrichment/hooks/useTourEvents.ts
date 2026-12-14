import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { type BandsintownEvent, fetchBandsintownEvents } from "../../../clients/bandsintown";
import { QK } from "../../../lib/queryKeys";

const NO_EVENTS: BandsintownEvent[] = [];

// Keyed per artist so a new artist never shows the last one's dates, while loading or after a failure.
export function useTourEvents(artistName: string | null, enabled: boolean) {
  const isEnabled = enabled && !!artistName;
  const { data, isPending, error, refetch } = useQuery({
    queryKey: QK.tourEvents(artistName ?? ""),
    queryFn: () => fetchBandsintownEvents(artistName ?? ""),
    enabled: isEnabled,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const retry = useCallback(() => void refetch(), [refetch]);
  return {
    events: data ?? NO_EVENTS,
    isLoading: isEnabled && isPending && error === null,
    error: isEnabled ? error : null,
    retry,
  };
}
