import { create } from "zustand";

export interface PullProgress {
  done: number;
  total: number;
  /** The pass only looks albums up on MusicBrainz; no metadata is fetched. */
  isIdentifyOnly?: boolean;
}

interface TagsState {
  pullProgress: PullProgress | null;
  setPullProgress: (p: PullProgress | null) => void;
  /** Stays true after Stop until every stopped run has finished its current item. */
  isPullRunning: boolean;
  setIsPullRunning: (isRunning: boolean) => void;
  enrichmentPending: number | null;
  setEnrichmentPending: (n: number | null) => void;
  decrementEnrichmentPending: () => void;
}

export const useTagsStore = create<TagsState>()((set) => ({
  pullProgress: null,
  setPullProgress: (p) => set({ pullProgress: p }),
  isPullRunning: false,
  setIsPullRunning: (isRunning) => set((s) => (s.isPullRunning === isRunning ? s : { isPullRunning: isRunning })),
  enrichmentPending: null,
  setEnrichmentPending: (n) => set({ enrichmentPending: n }),
  decrementEnrichmentPending: () =>
    set((s) => {
      if (s.enrichmentPending === null) return s;
      const next = s.enrichmentPending - 1;
      return { enrichmentPending: next <= 0 ? null : next };
    }),
}));
