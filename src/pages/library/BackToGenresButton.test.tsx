// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLibraryFiltersStore } from "../../store/libraryFilters";
import { BackToGenresButton } from "./BackToGenresButton";

beforeEach(() => {
  useLibraryFiltersStore.setState({ canonicalIdFilters: [], genreOrigin: null });
});

describe("BackToGenresButton", () => {
  it("is absent unless Library was filtered from Genres", () => {
    useLibraryFiltersStore.getState().setCanonicalIdFilters(["rock"]);
    const { container } = render(<BackToGenresButton onBack={vi.fn()} />);
    expect(container.querySelector("button")).toBeNull();
  });

  it("returns to Genres without the genre filter", () => {
    useLibraryFiltersStore.getState().filterFromGenres("rock");
    const onBack = vi.fn();
    const { getByRole } = render(<BackToGenresButton onBack={onBack} />);

    fireEvent.click(getByRole("button", { name: "Back to Genres" }));

    expect(onBack).toHaveBeenCalledTimes(1);
    expect(useLibraryFiltersStore.getState().canonicalIdFilters).toEqual([]);
  });
});
