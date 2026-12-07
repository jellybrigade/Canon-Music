import { type UseQueryResult, useQueries, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { QK } from "../../../lib/queryKeys";
import {
  type AlbumCandidate,
  AUTO_CONFIRM_NAME_FLOOR,
  AUTO_CONFIRM_THRESHOLD,
  DIALOG_COMPARE_MIN_SCORE,
  DIALOG_COMPARE_WINDOW,
  DIALOG_MIN_SCORE,
  DIALOG_TRACK_CHECKS,
  MIN_SCORE_GAP,
  type ResolvedGroup,
  resolveReleaseGroup,
  tracklistsOf,
} from "../lib/albumIdentify";
import { namesMatchAtLeast, pickClearWinner, rankCandidates } from "../lib/fuzzyMatch";
import type { AlbumCandidateList } from "./useAlbumIdentity";

/** Whether a candidate's tracks were compared: only the best few are, each costing MusicBrainz requests. `notNeeded`: an earlier match already won outright. */
export type TrackCheck = "pending" | "failed" | "compared" | "notCompared" | "notNeeded";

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
  isFetching: boolean;
  refetch: () => void;
}

function combineChecks(results: UseQueryResult<ResolvedGroup>[]): CheckResult[] {
  return results.map((r) => ({
    resolved: r.data,
    isPending: r.isPending,
    isError: r.isError,
    isFetching: r.isFetching,
    refetch: () => void r.refetch(),
  }));
}

function trackCheckOf(check: CheckResult | undefined, isStopped: boolean): TrackCheck {
  if (!check) return isStopped ? "notNeeded" : "notCompared";
  if (check.isError) return check.isFetching ? "pending" : "failed";
  if (check.isPending) return isStopped ? "notNeeded" : "pending";
  return check.resolved?.release?.tracks ? "compared" : "notCompared";
}

function rankSearched(list: AlbumCandidateList, resolved: ReadonlyMap<string, ResolvedGroup>): AlbumCandidate[] {
  const searched = list.candidates.filter((c) => !c.tagged);
  if (resolved.size === 0) return searched;
  return rankCandidates(
    searched.map((c) => c.candidate),
    list.local,
    tracklistsOf(resolved),
  ).map((r): AlbumCandidate => ({ ...r, tagged: null }));
}

/** Automatic identify's confidence rule: the first compared candidate wins outright, so the rest needn't be read. */
export function isClearWinnerOnTracks(list: AlbumCandidateList, id: string, resolved: ResolvedGroup): boolean {
  if (!resolved.release?.tracks) return false;
  const winner = pickClearWinner(rankSearched(list, new Map([[id, resolved]])), {
    minScore: AUTO_CONFIRM_THRESHOLD,
    minGap: MIN_SCORE_GAP,
  });
  return winner?.candidate.id === id && namesMatchAtLeast(winner.candidate, list.local, AUTO_CONFIRM_NAME_FLOOR);
}

/** Candidates ranked once the best few's tracks are compared (empty while `isComparing`); under `DIALOG_MIN_SCORE` hidden until `isShowingWeaker`. Order is fixed on first show. */
export function useTrackCheckedCandidates(list: AlbumCandidateList | undefined, isShowingWeaker = false) {
  const queryClient = useQueryClient();
  const trackCount = list?.local.trackCount ?? 0;
  // Picked from the name ranking, so ranking by tracks never moves the set and asks for more.
  const checkedIds = useMemo(() => {
    if (!list?.local.tracks?.length) return [];
    const searched = list.candidates.filter((c) => !c.tagged);
    const floor = Math.max(
      DIALOG_COMPARE_MIN_SCORE,
      Math.max(0, ...searched.map((c) => c.score)) - DIALOG_COMPARE_WINDOW,
    );
    return searched
      .filter((c) => c.score >= floor)
      .slice(0, DIALOG_TRACK_CHECKS)
      .map((c) => c.candidate.id);
  }, [list]);
  const weakIds = useMemo(
    () =>
      new Set(
        (list?.candidates ?? []).filter((c) => !c.tagged && c.score < DIALOG_MIN_SCORE).map((c) => c.candidate.id),
      ),
    [list],
  );
  const first = checkedIds[0];
  const firstResolved = first
    ? queryClient.getQueryData<ResolvedGroup>(QK.releaseGroupTracks(first, trackCount))
    : undefined;
  const isStopped = useMemo(
    () =>
      list !== undefined && first !== undefined && firstResolved !== undefined
        ? isClearWinnerOnTracks(list, first, firstResolved)
        : false,
    [list, first, firstResolved],
  );
  // Each read waits for the one before it to settle; the cache is read here because `useQueries` re-renders on
  // every change to the queries it observes, so the gate opens on the render after its predecessor settles.
  const checks = useQueries({
    queries: checkedIds.map((id, i) => {
      const previous = checkedIds[i - 1];
      const previousStatus = previous
        ? queryClient.getQueryState(QK.releaseGroupTracks(previous, trackCount))?.status
        : "success";
      const isPreviousSettled = previousStatus === "success" || previousStatus === "error";
      return { ...releaseGroupTracksQuery(id, trackCount), enabled: i === 0 || (isPreviousSettled && !isStopped) };
    }),
    combine: combineChecks,
  });

  const isComparing = !isStopped && checks.some((check) => check.isPending);
  const [shownOrder, setShownOrder] = useState<{ list: AlbumCandidateList; ids: string[] } | null>(null);

  const ranked = useMemo((): CheckedCandidate[] => {
    if (!list || isComparing) return [];
    const checkById = new Map(checkedIds.map((id, i) => [id, checks[i]]));
    const resolved = new Map<string, ResolvedGroup>();
    for (const [id, check] of checkById) if (check?.resolved) resolved.set(id, check.resolved);
    return [
      ...list.candidates.filter((c) => c.tagged).map((c): CheckedCandidate => ({ ...c, trackCheck: "notCompared" })),
      ...rankSearched(list, resolved).map(
        (c): CheckedCandidate => ({ ...c, trackCheck: trackCheckOf(checkById.get(c.candidate.id), isStopped) }),
      ),
    ];
  }, [list, isComparing, isStopped, checkedIds, checks]);

  const isOrderShown = shownOrder !== null && shownOrder.list === list;
  if (list && !isComparing && !isOrderShown) setShownOrder({ list, ids: ranked.map((c) => c.candidate.id) });
  const candidates = useMemo(() => {
    if (!isOrderShown) return ranked;
    const position = new Map(shownOrder.ids.map((id, i) => [id, i]));
    return [...ranked].sort((a, b) => (position.get(a.candidate.id) ?? 0) - (position.get(b.candidate.id) ?? 0));
  }, [ranked, isOrderShown, shownOrder]);
  const shownCandidates = useMemo(
    () => (isShowingWeaker ? candidates : candidates.filter((c) => !weakIds.has(c.candidate.id))),
    [candidates, isShowingWeaker, weakIds],
  );
  const weakerCount = isShowingWeaker || isComparing ? 0 : weakIds.size;
  const expectedRowCount = (list?.candidates.length ?? 0) - (isShowingWeaker ? 0 : weakIds.size);

  const retry = (releaseGroupId: string) => checks[checkedIds.indexOf(releaseGroupId)]?.refetch();
  return { candidates: shownCandidates, weakerCount, expectedRowCount, isComparing, retry };
}
