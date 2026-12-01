import { ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";

interface Props<T> {
  tracks: readonly T[];
  /** How many rows Popular shows beside it; Favorites never runs past it until expanded. */
  limit: number;
  onSeeAll: () => void;
  renderRow: (track: T, rank: number) => ReactNode;
}

export function FavoritesColumn<T>({ tracks, limit, onSeeAll, renderRow }: Props<T>) {
  const [isExpanded, setIsExpanded] = useState(false);
  const isOverLimit = tracks.length > limit;
  const visible = isExpanded ? tracks : tracks.slice(0, limit);
  return (
    <div className="artist-popfav-col">
      <h2 className="artist-section-title">{`Favorites · ${tracks.length}`}</h2>
      <div className="artist-top-tracks">{visible.map((track, rank) => renderRow(track, rank))}</div>
      {isOverLimit && (
        <div className="artist-favorites-actions">
          <button className="artist-show-more-btn" onClick={() => setIsExpanded((v) => !v)}>
            {isExpanded ? "Show less" : "Show all"}
            <ChevronDown size={13} className={isExpanded ? "artist-chevron--up" : ""} />
          </button>
          <button className="artist-show-more-btn" onClick={onSeeAll}>
            See all in Tracks
          </button>
        </div>
      )}
    </div>
  );
}
