import { beforeEach, describe, expect, it } from "vitest";
import { isFilteredFromGenres, useLibraryFiltersStore } from "./libraryFilters";

const state = () => useLibraryFiltersStore.getState();

beforeEach(() => {
  useLibraryFiltersStore.setState({ canonicalIdFilters: [], genreOrigin: null });
});

describe("library filters opened from Genres", () => {
  it("filters to the genre and remembers that Genres asked", () => {
    state().filterFromGenres("rock");
    expect(state().canonicalIdFilters).toEqual(["rock"]);
    expect(isFilteredFromGenres(state())).toBe(true);
  });

  it("forgets Genres once the genre filter is changed by hand", () => {
    state().filterFromGenres("rock");
    state().toggleCanonicalIdFilter("jazz");
    expect(isFilteredFromGenres(state())).toBe(false);

    state().filterFromGenres("rock");
    state().setCanonicalIdFilters([]);
    expect(isFilteredFromGenres(state())).toBe(false);
  });

  it("does not come back when the same genre is picked again by hand", () => {
    state().filterFromGenres("rock");
    state().setCanonicalIdFilters([]);
    state().toggleCanonicalIdFilter("rock");
    expect(isFilteredFromGenres(state())).toBe(false);
  });

  it("is not from Genres when the filter was set anywhere else", () => {
    state().setCanonicalIdFilters(["rock"]);
    expect(isFilteredFromGenres(state())).toBe(false);
  });

  it("clears the genre filter on the way back to Genres", () => {
    state().filterFromGenres("rock");
    state().leaveForGenres();
    expect(state().canonicalIdFilters).toEqual([]);
    expect(isFilteredFromGenres(state())).toBe(false);
  });
});
