import { type QueryClient, type UseQueryResult, useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { QK } from "../../../lib/queryKeys";
import {
  type AlbumCandidate,
  DIALOG_TRACK_CHECKS,
  type ResolvedGroup,
  resolveReleaseGroup,
  tracklistsOf,
} from "../lib/albumIdentify";
import { rankCandidates } from "../lib/fuzzyMatch";
import type { AlbumCandidateList } from "./useAlbumIdentity";

/** Whether a candidate's tracks were compared: only the best few are, each costing MusicBrainz requests. */
export type TrackCheck = "pending" | "failed" | "compared" | "notCompared";

export interface CheckedCandidate extends AlbumCandidate {
  trackCheck: TrackCheck;
}

function releaseGroupTracksQuery(releaseGroupId: string, trackCount: number) {
  return {
    queryKey: QK.releaseGroupTracks(releaseGroupId, trackCount),
    queryFn: (): Promise<ResolvedGroup> => resolveReleaseGroup(releaseGroupId, trackCount),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  };
}

interface CheckResult {
  resolved: ResolvedGroup | undefined;
  isPending: boolean;
  isError: boolean;
  refetch: () => void;
}

function combineChecks(results: UseQueryResult<ResolvedGroup>[]): CheckResult[] {
  return results.map((r) => ({
    resolved: r.data,
    isPending: r.isPending,
    isError: r.isError,
    refetch: () => void r.refetch(),
  }));
}

// One at a time in rank order, so the best candidates' tracks arrive first instead of all at the end.
async function afterPrevious(
  queryClient: QueryClient,
  previous: ReturnType<typeof releaseGroupTracksQuery> | undefined,
): Promise<void> {
  if (!previous) return;
  try {
    await queryClient.ensureQueryData(previous);
  } catch {
    // The previous candidate's failure is its own row's to show; this one still runs.
  }
}

function trackCheckOf(check: CheckResult | undefined): TrackCheck {
  if (!check) return "notCompared";
  if (check.isError) return "failed";
  if (check.isPending) return "pending";
  return check.resolved?.release?.tracks ? "compared" : "notCompared";
}

/**
 * The dialog's candidates with the best few's tracks compared, re-ranked as each tracklist arrives; the tagged
 * release stays first. `retry` asks again for a candidate whose tracklist couldn't be read.
 */
export function useTrackCheckedCandidates(list: AlbumCandidateList | undefined) {
  const queryClient = useQueryClient();
  const trackCount = list?.local.trackCount ?? 0;
  // Picked from the name ranking, so re-ranking by tracks never moves the set and asks for more.
  const checkedIds = useMemo(
    () =>
      list?.local.tracks?.length
        ? list.candidates
            .filter((c) => !c.tagged)
            .slice(0, DIALOG_TRACK_CHECKS)
            .map((c) => c.candidate.id)
        : [],
    [list],
  );
  const queries = checkedIds.map((id) => releaseGroupTracksQuery(id, trackCount));
  const checks = useQueries({
    queries: queries.map((query, i) => ({
      ...query,
      queryFn: async () => {
        await afterPrevious(queryClient, queries[i - 1]);
        return query.queryFn();
      },
    })),
    combine: combineChecks,
  });

  const candidates = useMemo((): CheckedCandidate[] => {
    if (!list) return [];
    const checkById = new Map(checkedIds.map((id, i) => [id, checks[i]]));
    const resolved = new Map<string, ResolvedGroup>();
    for (const [id, check] of checkById) if (check?.resolved) resolved.set(id, check.resolved);
    const tagged = list.candidates.filter((c) => c.tagged);
    const searched = list.candidates.filter((c) => !c.tagged);
    const reranked =
      resolved.size > 0
        ? rankCandidates(
            searched.map((c) => c.candidate),
            list.local,
            tracklistsOf(resolved),
          ).map((r): AlbumCandidate => ({ ...r, tagged: null }))
        : searched;
    return [
      ...tagged.map((c): CheckedCandidate => ({ ...c, trackCheck: "notCompared" })),
      ...reranked.map((c): CheckedCandidate => ({ ...c, trackCheck: trackCheckOf(checkById.get(c.candidate.id)) })),
    ];
  }, [list, checkedIds, checks]);

  const retry = (releaseGroupId: string) => checks[checkedIds.indexOf(releaseGroupId)]?.refetch();
  return { candidates, retry };
}
