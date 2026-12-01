import { useVirtualizer } from "@tanstack/react-virtual";
import { Heart, Play, SlidersHorizontal, X } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCoverArtUrl } from "../clients/navidromeUrls";
import { usePlayerStore } from "../features/playback/store/player";
import type { CurrentTrack } from "../features/playback/store/playerTypes";
import { StartRadioSubmenu } from "../features/radio/components/StartRadioSubmenu";
import { useStartRadio } from "../features/radio/hooks/useStartRadio";
import type { AllTrackRow } from "../hooks/useAllTracks";
import { applyGenreMappings, useGenreMappings } from "../hooks/useGenreDisplay";
import { useLoved } from "../hooks/useLoved";
import { useScrollMemory } from "../hooks/useScrollMemory";
import type { ServerWithCredential } from "../hooks/useServer";
import { ContextMenu } from "../ui/ContextMenu";
import "./AlbumDetail.css";
import "./TrackTableView.css";
import "../components/AlbumGrid.css";
import { plural } from "../lib/plural";
import { replayGainFromRow } from "../lib/replayGainRow";
import {
  BITRATE_COLUMN,
  bitrateCell,
  DURATION_COLUMN,
  durationCell,
  FORMAT_COLUMN,
  PLAYS_COLUMN,
  trackNumberColumn,
  YEAR_COLUMN,
} from "../lib/trackCells";
import { type SortDirection, type SortValue, sortRows } from "../lib/trackSort";
import { SortHeaderButton } from "../ui/SortIndicator";
import { useClickOutside } from "../ui/useClickOutside";
import { filterTracks, type TrackTableFilter } from "./trackTableFilter";

const ROW_HEIGHT = 40;
const SKELETON_ROWS = 14;

const VALUE_OF = {
  title: (track) => track.title,
  artist: (track) => track.artist,
  album: (track) => track.album_name,
  year: (track) => track.year,
  duration: (track) => track.duration,
  play_count: (track) => track.play_count,
  bit_rate: (track) => track.bit_rate,
  suffix: (track) => track.suffix,
} satisfies Record<string, (track: AllTrackRow) => SortValue>;

type SortField = keyof typeof VALUE_OF;

interface TrackCols {
  artist: boolean;
  album: boolean;
  year: boolean;
  genre: boolean;
  duration: boolean;
  plays: boolean;
  format: boolean;
  bitrate: boolean;
}

const COL_DEFAULTS: TrackCols = {
  artist: true,
  album: true,
  year: false,
  genre: false,
  duration: true,
  plays: false,
  format: false,
  bitrate: false,
};

interface Props {
  serverWithCredential: ServerWithCredential;
  tracks: AllTrackRow[] | undefined;
  isLoading: boolean;
  error?: string | null;
  onRetry: () => void;
  onSelectAlbum?: (albumId: string) => void;
  onSelectArtist?: (artistName: string) => void;
  filter?: TrackTableFilter;
  onClearFilter?: (part: "loved" | "artist") => void;
}

interface TrackRowProps {
  track: AllTrackRow;
  index: number;
  start: number;
  gridTemplate: string;
  cols: TrackCols;
  genreMappings: ReturnType<typeof useGenreMappings>;
  isCurrentTrack: boolean;
  isCurrentlyPlaying: boolean;
  isSelected: boolean;
  isLoved: boolean;
  onRowClick: (e: React.MouseEvent, index: number) => void;
  onRowContextMenu: (e: React.MouseEvent, track: AllTrackRow) => void;
  onRowEnter: (index: number) => void;
  onToggleLove: (trackId: string) => void;
}

const TrackRow = memo(function TrackRow({
  track,
  index,
  start,
  gridTemplate,
  cols,
  genreMappings,
  isCurrentTrack,
  isCurrentlyPlaying,
  isSelected,
  isLoved,
  onRowClick,
  onRowContextMenu,
  onRowEnter,
  onToggleLove,
}: TrackRowProps) {
  return (
    <div
      data-index={index}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        transform: `translateY(${start}px)`,
        gridTemplateColumns: gridTemplate,
      }}
      className={[
        "playlist-vrow",
        isCurrentTrack ? "playlist-vrow--active" : "",
        isSelected ? "track-table-row--selected" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onClick={(e) => onRowClick(e, index)}
      onContextMenu={(e) => onRowContextMenu(e, track)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter") onRowEnter(index);
      }}
    >
      <span className="playlist-vrow-num">
        {isCurrentlyPlaying ? (
          <span className="track-playing-indicator">
            <Play size={12} />
          </span>
        ) : (
          index + 1
        )}
      </span>
      <span className="playlist-vrow-title">{track.title}</span>
      {cols.artist && <span className="playlist-vrow-artist">{track.artist ?? ""}</span>}
      {cols.album && <span className="playlist-vrow-album">{track.album_name ?? ""}</span>}
      {cols.year && <span className="playlist-vrow-year">{track.year ?? ""}</span>}
      {cols.genre && (
        <span className="playlist-vrow-genre">{applyGenreMappings(track.genre, genreMappings).join(", ")}</span>
      )}
      {cols.format && <span className="playlist-vrow-format">{track.suffix ? track.suffix.toUpperCase() : ""}</span>}
      {cols.bitrate && <span className="playlist-vrow-bitrate">{bitrateCell(track.bit_rate)}</span>}
      {cols.plays && <span className="playlist-vrow-duration">{track.play_count ?? ""}</span>}
      {cols.duration && <span className="playlist-vrow-duration">{durationCell(track.duration)}</span>}
      <button
        className={`track-heart${isLoved ? " track-heart--loved" : ""}`}
        aria-label={isLoved ? "Unlove track" : "Love track"}
        onClick={(e) => {
          e.stopPropagation();
          onToggleLove(track.id);
        }}
      >
        <Heart size={15} fill={isLoved ? "currentColor" : "none"} strokeWidth={2} />
      </button>
    </div>
  );
});

const NO_FILTER: TrackTableFilter = { lovedOnly: false, artist: null };

function emptyFilterTitle({ lovedOnly, artist }: TrackTableFilter): string {
  const subject = lovedOnly ? "No loved tracks" : "No tracks";
  return artist ? `${subject} by ${artist.name}` : subject;
}

function FilterChip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span className="track-filter-chip">
      {label}
      <button className="track-filter-chip-remove" aria-label={`Remove filter ${label}`} onClick={onRemove}>
        <X size={11} />
      </button>
    </span>
  );
}

export function TrackTableView({
  serverWithCredential,
  tracks,
  isLoading,
  error,
  onRetry,
  onSelectAlbum,
  onSelectArtist,
  filter = NO_FILTER,
  onClearFilter,
}: Props) {
  const { server, credential } = serverWithCredential;
  const genreMappings = useGenreMappings();

  const playQueue = usePlayerStore((s) => s.playQueue);
  const addToQueue = usePlayerStore((s) => s.addToQueue);
  const playNext = usePlayerStore((s) => s.playNext);
  const addManyToQueue = usePlayerStore((s) => s.addManyToQueue);
  const playNextMany = usePlayerStore((s) => s.playNextMany);
  const startRadio = useStartRadio();
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const { lovedTrackIds, toggleTrackLove } = useLoved();

  const [sortField, setSortField] = useState<SortField>("artist");
  const [sortDir, setSortDir] = useState<SortDirection>("asc");

  const [cols, setCols] = useState<TrackCols>(() => {
    try {
      return { ...COL_DEFAULTS, ...JSON.parse(localStorage.getItem("canon-track-table-cols") ?? "null") };
    } catch {
      return COL_DEFAULTS;
    }
  });
  const [showColPicker, setShowColPicker] = useState(false);
  const colPickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    localStorage.setItem("canon-track-table-cols", JSON.stringify(cols));
  }, [cols]);

  useClickOutside(colPickerRef, () => setShowColPicker(false), showColPicker);

  // Keyed by track id, not row index: a background refresh (or a re-sort) reorders the
  // rows, and an index-keyed selection would silently come to mean different tracks.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // The shift-range anchor is a track id for the same reason the selection is. Held as an
  // index it survived a refresh pointing at whatever track landed on that row, so a range
  // extended after a sync covered tracks the user never anchored on.
  const lastClickedIdRef = useRef<string | null>(null);

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; track: AllTrackRow } | null>(null);

  const filtered = useMemo(
    () => (tracks ? filterTracks(tracks, filter, lovedTrackIds) : undefined),
    [tracks, filter, lovedTrackIds],
  );
  const sorted = useMemo(
    () => (filtered ? sortRows(filtered, VALUE_OF[sortField], sortDir) : []),
    [filtered, sortField, sortDir],
  );

  function directionOf(field: SortField): SortDirection | null {
    return sortField === field ? sortDir : null;
  }

  function handleSortHeader(field: SortField) {
    setSelectedIds(new Set());
    lastClickedIdRef.current = null;
    if (sortField === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir("asc");
    }
  }

  const buildTrackObj = useCallback(
    (track: AllTrackRow): CurrentTrack => {
      const coverArtUrl = track.album_artwork_url ? getCoverArtUrl(server.id, track.album_artwork_url, 64) : null;
      return {
        id: track.id,
        title: track.title,
        artist: track.artist,
        duration: track.duration,
        coverArtUrl,
        artworkRef: track.album_artwork_url ?? null,
        album: track.album_name,
        albumId: track.album_id,
        replayGain: replayGainFromRow(track),
      };
    },
    [server, credential],
  );

  // Build the full queue of playable track objects once per (sorted, builder) change,
  // so a single row click / Enter / "Play Now" no longer re-maps the entire library.
  const trackObjs = useMemo(() => sorted.map(buildTrackObj), [sorted, buildTrackObj]);

  const handleRowClick = useCallback(
    (e: React.MouseEvent, index: number) => {
      const isCtrl = e.ctrlKey || e.metaKey;
      const isShift = e.shiftKey;

      const id = sorted[index]?.id;
      if (id === undefined) return;

      if (isCtrl) {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
        lastClickedIdRef.current = id;
        return;
      }

      if (isShift) {
        const anchorId = lastClickedIdRef.current;
        const anchorIndex = anchorId === null ? -1 : sorted.findIndex((t) => t.id === anchorId);
        // No usable anchor - either the first interaction, or the anchored track is gone
        // after a refresh. Select the clicked row and anchor there. A modifier click is a
        // selection gesture, so it must not fall through to the playback branch.
        const from = anchorIndex < 0 ? index : Math.min(anchorIndex, index);
        const to = anchorIndex < 0 ? index : Math.max(anchorIndex, index);
        setSelectedIds((prev) => {
          const next = new Set(prev);
          for (let i = from; i <= to; i++) {
            const rowId = sorted[i]?.id;
            if (rowId !== undefined) next.add(rowId);
          }
          return next;
        });
        if (anchorIndex < 0) lastClickedIdRef.current = id;
        return;
      }

      setSelectedIds(new Set());
      lastClickedIdRef.current = id;
      playQueue(trackObjs, index);
    },
    [sorted, trackObjs, playQueue],
  );

  const handleRowContextMenu = useCallback((e: React.MouseEvent, track: AllTrackRow) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, track });
  }, []);

  const handleRowEnter = useCallback(
    (index: number) => {
      playQueue(trackObjs, index);
    },
    [trackObjs, playQueue],
  );

  const handleToggleLove = useCallback(
    (trackId: string) => {
      void toggleTrackLove(trackId, serverWithCredential);
    },
    [toggleTrackLove, serverWithCredential],
  );

  // Functional update rather than reading selectedIds, so the listener is registered once
  // for the life of the view instead of being torn down and re-added on every selection.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      setSelectedIds((prev) => (prev.size > 0 ? new Set() : prev));
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const scrollRef = useRef<HTMLDivElement>(null);
  // Rows are a fixed ROW_HEIGHT, so estimateSize is exact and no row is measured. Passing
  // virtualizer.measureElement as a row ref would put the virtualizer into dynamic mode
  // and cost a ResizeObserver per visible row for a height already known.
  const virtualizer = useVirtualizer({
    count: sorted.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  });

  useScrollMemory(
    scrollRef,
    `tracks:${sortField}:${sortDir}:${filter.lovedOnly ? "loved" : "all"}:${filter.artist?.name ?? ""}`,
    sorted.length > 0,
  );

  // Right-clicking a row that is part of a multi-row selection acts on the whole
  // selection; right-clicking anywhere else acts on that one row and leaves the
  // selection alone. Built in visible order so the queue matches what the user sees.
  const bulkTarget = useMemo(() => {
    if (!contextMenu || !selectedIds.has(contextMenu.track.id)) return null;
    // Counted against the rows actually in view, not against selectedIds: a refresh drops
    // tracks without their ids leaving the set, and gating on the raw size opened a bulk
    // menu reading "Play 1 tracks" over a selection of one.
    const rows = sorted.filter((t) => selectedIds.has(t.id));
    if (rows.length < 2) return null;
    return rows.map(buildTrackObj);
  }, [contextMenu, selectedIds, sorted, buildTrackObj]);

  const gridTemplate = [
    trackNumberColumn(sorted.length),
    "minmax(0, 2fr)",
    cols.artist ? "minmax(0, 1.25fr)" : null,
    cols.album ? "minmax(0, 1.25fr)" : null,
    cols.year ? YEAR_COLUMN : null,
    cols.genre ? "minmax(0, 1fr)" : null,
    cols.format ? FORMAT_COLUMN : null,
    cols.bitrate ? BITRATE_COLUMN : null,
    cols.plays ? PLAYS_COLUMN : null,
    cols.duration ? DURATION_COLUMN : null,
    "2rem",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <main className="library" style={{ display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <header className="library-header">
        <h1 className="library-header-title" style={{ fontSize: "1rem", fontWeight: 600 }}>
          Tracks
        </h1>
        {tracks && (
          <span style={{ fontSize: "0.75rem", color: "var(--text-tertiary)", marginLeft: "0.5rem" }}>
            {filtered && filtered.length !== tracks.length
              ? `${filtered.length.toLocaleString()} of ${tracks.length.toLocaleString()}`
              : tracks.length.toLocaleString()}
          </span>
        )}
        {(filter.lovedOnly || filter.artist) && (
          <div className="track-filter-chips">
            {filter.lovedOnly && <FilterChip label="Loved" onRemove={() => onClearFilter?.("loved")} />}
            {filter.artist && (
              <FilterChip label={`Artist: ${filter.artist.name}`} onRemove={() => onClearFilter?.("artist")} />
            )}
          </div>
        )}
      </header>

      <div className="playlist-list-controls">
        <div className="playlist-col-header" style={{ gridTemplateColumns: gridTemplate }}>
          <span className="playlist-col-header-cell">#</span>
          <SortHeaderButton label="Title" direction={directionOf("title")} onClick={() => handleSortHeader("title")} />
          {cols.artist && (
            <SortHeaderButton
              label="Artist"
              direction={directionOf("artist")}
              onClick={() => handleSortHeader("artist")}
            />
          )}
          {cols.album && (
            <SortHeaderButton
              label="Album"
              direction={directionOf("album")}
              onClick={() => handleSortHeader("album")}
            />
          )}
          {cols.year && (
            <SortHeaderButton label="Year" direction={directionOf("year")} onClick={() => handleSortHeader("year")} />
          )}
          {cols.genre && <span className="playlist-col-header-cell">Genre</span>}
          {cols.format && (
            <SortHeaderButton
              label="Format"
              direction={directionOf("suffix")}
              onClick={() => handleSortHeader("suffix")}
            />
          )}
          {cols.bitrate && (
            <SortHeaderButton
              label="Bitrate"
              direction={directionOf("bit_rate")}
              onClick={() => handleSortHeader("bit_rate")}
            />
          )}
          {cols.plays && (
            <SortHeaderButton
              label="Plays"
              direction={directionOf("play_count")}
              onClick={() => handleSortHeader("play_count")}
              alignRight
            />
          )}
          {cols.duration && (
            <SortHeaderButton
              label="Duration"
              direction={directionOf("duration")}
              onClick={() => handleSortHeader("duration")}
              alignRight
            />
          )}
          <span className="playlist-col-header-cell" />
        </div>
        <div className="tracklist-col-picker-anchor" ref={colPickerRef}>
          <button
            className="tracklist-col-picker-btn"
            title="Show/hide columns"
            onClick={() => setShowColPicker((v) => !v)}
          >
            <SlidersHorizontal size={13} />
          </button>
          {showColPicker && (
            <div className="tracklist-col-picker-popup">
              {(
                [
                  ["artist", "Artist"],
                  ["album", "Album"],
                  ["year", "Year"],
                  ["genre", "Genre"],
                  ["duration", "Duration"],
                  ["plays", "Plays"],
                  ["format", "Format"],
                  ["bitrate", "Bitrate"],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={cols[key]}
                    onChange={(e) => setCols((c) => ({ ...c, [key]: e.target.checked }))}
                  />
                  {label}
                </label>
              ))}
            </div>
          )}
        </div>
      </div>

      <div ref={scrollRef} className="album-detail-body" style={{ flex: 1, overflow: "auto" }}>
        {isLoading ? (
          <div className="track-skeleton-list" aria-label="Loading tracks" aria-busy="true">
            {Array.from({ length: SKELETON_ROWS }, (_, i) => (
              <div key={i} className="track-skeleton-row" style={{ gridTemplateColumns: gridTemplate }}>
                <span className="track-skeleton-bar track-skeleton-bar--num" />
                <span className="track-skeleton-bar" />
                {cols.artist && <span className="track-skeleton-bar" />}
                {cols.album && <span className="track-skeleton-bar" />}
                {cols.year && <span className="track-skeleton-bar" />}
                {cols.genre && <span className="track-skeleton-bar" />}
                {cols.format && <span className="track-skeleton-bar" />}
                {cols.bitrate && <span className="track-skeleton-bar" />}
                {cols.plays && <span className="track-skeleton-bar" />}
                {cols.duration && <span className="track-skeleton-bar" />}
                <span />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="empty-state">
            <p className="empty-state-title">Couldn't load your tracks</p>
            <p className="empty-state-hint">{error}</p>
            <button className="empty-state-action" onClick={onRetry}>
              Try again
            </button>
          </div>
        ) : sorted.length === 0 && tracks && tracks.length > 0 ? (
          <div className="empty-state">
            <p className="empty-state-title">{emptyFilterTitle(filter)}</p>
            <p className="empty-state-hint">Remove a filter above to see more tracks.</p>
          </div>
        ) : sorted.length === 0 ? (
          <div className="empty-state">
            <p className="empty-state-title">No tracks yet</p>
            <p className="empty-state-hint">
              Sync a server from Settings and every track in your library shows up here, sortable by any column.
            </p>
          </div>
        ) : (
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const track = sorted[virtualItem.index]!;
              const isCurrentTrack = currentTrack?.id === track.id;
              return (
                <TrackRow
                  key={track.id}
                  track={track}
                  index={virtualItem.index}
                  start={virtualItem.start}
                  gridTemplate={gridTemplate}
                  cols={cols}
                  genreMappings={genreMappings}
                  isCurrentTrack={isCurrentTrack}
                  isCurrentlyPlaying={isCurrentTrack && isPlaying}
                  isSelected={selectedIds.has(track.id)}
                  isLoved={lovedTrackIds.has(track.id)}
                  onRowClick={handleRowClick}
                  onRowContextMenu={handleRowContextMenu}
                  onRowEnter={handleRowEnter}
                  onToggleLove={handleToggleLove}
                />
              );
            })}
          </div>
        )}
      </div>

      {contextMenu &&
        (bulkTarget ? (
          <ContextMenu x={contextMenu.x} y={contextMenu.y} onClose={() => setContextMenu(null)}>
            <button
              onClick={() => {
                void playQueue(bulkTarget, 0);
                setContextMenu(null);
              }}
            >
              Play {bulkTarget.length} {plural(bulkTarget.length, "track")}
            </button>
            <button
              onClick={() => {
                playNextMany(bulkTarget);
                setContextMenu(null);
              }}
            >
              Play Next
            </button>
            <button
              onClick={() => {
                addManyToQueue(bulkTarget);
                setContextMenu(null);
              }}
            >
              Add to Queue
            </button>
            <button
              onClick={() => {
                for (const t of bulkTarget) {
                  if (!lovedTrackIds.has(t.id)) void toggleTrackLove(t.id, serverWithCredential);
                }
                setContextMenu(null);
              }}
            >
              Love {bulkTarget.length} {plural(bulkTarget.length, "track")}
            </button>
            <button
              onClick={() => {
                setSelectedIds(new Set());
                setContextMenu(null);
              }}
            >
              Clear selection
            </button>
          </ContextMenu>
        ) : (
          <ContextMenu x={contextMenu.x} y={contextMenu.y} onClose={() => setContextMenu(null)}>
            <button
              onClick={() => {
                const idx = sorted.findIndex((t) => t.id === contextMenu.track.id);
                playQueue(trackObjs, idx >= 0 ? idx : 0);
                setContextMenu(null);
              }}
            >
              Play Now
            </button>
            <button
              onClick={() => {
                playNext(buildTrackObj(contextMenu.track));
                setContextMenu(null);
              }}
            >
              Play Next
            </button>
            <button
              onClick={() => {
                addToQueue(buildTrackObj(contextMenu.track));
                setContextMenu(null);
              }}
            >
              Add to Queue
            </button>
            <StartRadioSubmenu
              onSelect={(mode) => {
                const track = buildTrackObj(contextMenu.track);
                void startRadio({ tracks: [track], mode });
                setContextMenu(null);
              }}
            />
            {onSelectAlbum && (
              <button
                onClick={() => {
                  onSelectAlbum(contextMenu.track.album_id);
                  setContextMenu(null);
                }}
              >
                Go to Album
              </button>
            )}
            {onSelectArtist && contextMenu.track.artist && (
              <button
                onClick={() => {
                  onSelectArtist(contextMenu.track.artist!);
                  setContextMenu(null);
                }}
              >
                Go to Artist
              </button>
            )}
          </ContextMenu>
        ))}
    </main>
  );
}
