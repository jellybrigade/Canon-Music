import { create } from "zustand";

interface LibraryFiltersState {
  canonicalIdFilters: string[];
  lovedOnly: boolean;
  yearFromInput: string;
  yearToInput: string;
  setCanonicalIdFilters: (ids: string[]) => void;
  toggleCanonicalIdFilter: (id: string) => void;
  toggleLovedOnly: () => void;
  setYearFromInput: (v: string) => void;
  setYearToInput: (v: string) => void;
  /** The genre Genres' Browse filtered to, while that page is where the user came from. */
  genreOrigin: string | null;
  filterFromGenres: (canonicalId: string) => void;
  leaveForGenres: () => void;
}

/** Library still shows exactly the genre filter Genres set, so a way back to Genres fits. */
export function isFilteredFromGenres(state: Pick<LibraryFiltersState, "canonicalIdFilters" | "genreOrigin">): boolean {
  return (
    state.genreOrigin !== null &&
    state.canonicalIdFilters.length === 1 &&
    state.canonicalIdFilters[0] === state.genreOrigin
  );
}

export const useLibraryFiltersStore = create<LibraryFiltersState>((set) => ({
  canonicalIdFilters: [],
  lovedOnly: false,
  yearFromInput: "",
  yearToInput: "",
  setCanonicalIdFilters: (ids) => set({ canonicalIdFilters: ids, genreOrigin: null }),
  toggleCanonicalIdFilter: (id) =>
    set((s) => ({
      canonicalIdFilters: s.canonicalIdFilters.includes(id)
        ? s.canonicalIdFilters.filter((x) => x !== id)
        : [...s.canonicalIdFilters, id],
      genreOrigin: null,
    })),
  toggleLovedOnly: () => set((s) => ({ lovedOnly: !s.lovedOnly })),
  setYearFromInput: (v) => set({ yearFromInput: v }),
  setYearToInput: (v) => set({ yearToInput: v }),
  genreOrigin: null,
  filterFromGenres: (canonicalId) => set({ canonicalIdFilters: [canonicalId], genreOrigin: canonicalId }),
  leaveForGenres: () => set({ canonicalIdFilters: [], genreOrigin: null }),
}));
