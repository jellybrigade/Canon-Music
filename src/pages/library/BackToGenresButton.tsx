import { ChevronLeft } from "lucide-react";
import { isFilteredFromGenres, useLibraryFiltersStore } from "../../store/libraryFilters";

/** Shown while Library holds the genre filter Genres' Browse set; leads back without it. */
export function BackToGenresButton({ onBack }: { onBack: () => void }) {
  const isFromGenres = useLibraryFiltersStore(isFilteredFromGenres);
  const leaveForGenres = useLibraryFiltersStore((s) => s.leaveForGenres);
  if (!isFromGenres) return null;
  return (
    <button
      type="button"
      className="search-back-btn"
      aria-label="Back to Genres"
      onClick={() => {
        leaveForGenres();
        onBack();
      }}
    >
      <ChevronLeft size={15} /> Genres
    </button>
  );
}
