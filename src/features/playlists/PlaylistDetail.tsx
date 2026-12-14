import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Camera,
  Check,
  Heart,
  ListMusic,
  Music,
  Pencil,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { getCoverArtUrl } from "../../clients/navidromeUrls";
import { getDb } from "../../db";
import { applyGenreMappings, useGenreMappings } from "../../hooks/useGenreDisplay";
import { useLoved } from "../../hooks/useLoved";
import type { ServerWithCredential } from "../../hooks/useServer";
import { fileToScaledDataUri } from "../../lib/imageDataUri";
import type { SortDirection } from "../../lib/trackSort";
import type { PlaylistTrackRow } from "../../types/library";
import { ContextMenu } from "../../ui/ContextMenu";
import { usePlayerStore } from "../playback/store/player";
import type { CurrentTrack } from "../playback/store/playerTypes";
import { StartRadioSubmenu } from "../radio/components/StartRadioSubmenu";
import { useStartRadio } from "../radio/hooks/useStartRadio";
import { resolveResumeIndex } from "./playlistResume";
import {
  activePlaylistSort,
  nextPlaylistSort,
  type PlaylistSort,
  type PlaylistSortField,
  sortPlaylistTracks,
} from "./playlistSort";
import { SmartPlaylistModal } from "./SmartPlaylistModal";
import { parseSmartFilters, type SmartFilters } from "./smartPlaylist";
import { usePlaylistCover } from "./usePlaylistCover";
import { usePlaylistResumePoint } from "./usePlaylistResumePoint";
import type { PlaylistRow } from "./usePlaylists";
import { usePlaylistTracks } from "./usePlaylistTracks";
import "../../pages/AlbumDetail.css";
import "../../components/AlbumGrid.css";
import { RowListSkeleton } from "../../ui/Skeleton";
import "./PlaylistList.css";
import { CoverImg } from "../../components/CoverImg";
import { plural } from "../../lib/plural";
import { replayGainFromRow } from "../../lib/replayGainRow";
import {
  BITRATE_COLUMN,
  bitrateCell,
  DURATION_COLUMN,
  durationCell,
  FORMAT_COLUMN,
  formatTotalDuration,
  trackNumberColumn,
  YEAR_COLUMN,
} from "../../lib/trackCells";
import { SortHeaderButton } from "../../ui/SortIndicator";
import { useClickOutside } from "../../ui/useClickOutside";
import { reportPlaylistFailure } from "./reportPlaylistFailure";

const PLAYLIST_ROW_HEIGHT = 40;

interface Props {
  playlist: PlaylistRow;
  serverWithCredential: ServerWithCredential;
  onClose: () => void;
  onDelete: () => Promise<void>;
  onRename: (playlist: PlaylistRow, name: string, comment: string | null, swc: ServerWithCredential) => Promise<void>;
  onRefreshSmart?: (playlist: PlaylistRow, swc: ServerWithCredential) => Promise<void>;
  onUpdateSmartRules?: (playlist: PlaylistRow, filters: SmartFilters, swc: ServerWithCredential) => Promise<void>;
  onSetCustomCover?: (playlistId: string, dataUri: string | null) => Promise<void>;
  onSelectAlbum?: (albumId: string) => void;
  onSelectArtist?: (artistName: string) => void;
}

export function PlaylistDetail({
  playlist,
  serverWithCredential,
  onClose,
  onDelete,
  onRename,
  onRefreshSmart,
  onUpdateSmartRules,
  onSetCustomCover,
  onSelectAlbum,
  onSelectArtist,
}: Props) {
  const { server } = serverWithCredential;
  const cover = usePlaylistCover(playlist, server.id, 300);
  const { data: playlistTracks, isLoading, removeTrack } = usePlaylistTracks(playlist.id);
  const [chosenSort, setChosenSort] = useState<PlaylistSort | null>(null);
  const sort = activePlaylistSort(chosenSort, playlist.id);
  const tracks = useMemo(() => playlistTracks && sortPlaylistTracks(playlistTracks, sort), [playlistTracks, sort]);
  const playableTracks = useMemo(() => tracks?.filter((track) => !track.is_unavailable), [tracks]);
  const playQueue = usePlayerStore((s) => s.playQueue);
  const addToQueue = usePlayerStore((s) => s.addToQueue);
  const playNext = usePlayerStore((s) => s.playNext);
  const startRadio = useStartRadio();
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const { lovedTrackIds, toggleTrackLove } = useLoved();

  const genreMappings = useGenreMappings();
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; track: PlaylistTrackRow } | null>(null);

  const [playlistCols, setPlaylistCols] = useState<{
    artist: boolean;
    genre: boolean;
    album: boolean;
    year: boolean;
    duration: boolean;
    format: boolean;
    bitrate: boolean;
  }>(() => {
    const defaults = {
      artist: true,
      genre: true,
      album: false,
      year: false,
      duration: true,
      format: false,
      bitrate: false,
    };
    try {
      return { ...defaults, ...JSON.parse(localStorage.getItem("canon-playlist-cols") ?? "null") };
    } catch {
      return defaults;
    }
  });
  const [showColPicker, setShowColPicker] = useState(false);
  const colPickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    localStorage.setItem("canon-playlist-cols", JSON.stringify(playlistCols));
  }, [playlistCols]);

  useClickOutside(colPickerRef, () => setShowColPicker(false), showColPicker);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState(playlist.name);
  const [editingDesc, setEditingDesc] = useState(false);
  const [descValue, setDescValue] = useState(playlist.comment ?? "");
  const [saving, setSaving] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const descInputRef = useRef<HTMLInputElement>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingName) nameInputRef.current?.focus();
  }, [editingName]);
  useEffect(() => {
    if (editingDesc) descInputRef.current?.focus();
  }, [editingDesc]);

  // Reset local state when playlist changes
  useEffect(() => {
    setNameValue(playlist.name);
    setDescValue(playlist.comment ?? "");
  }, [playlist.id, playlist.name, playlist.comment]);

  // Parsed here rather than inline in the JSX below: an unparseable `rules_json` threw
  // from inside the element tree, blanking the whole page via the ErrorBoundary.
  const smartRules = useMemo(() => parseSmartFilters(playlist.rules_json), [playlist.rules_json]);
  const [refreshingSmart, setRefreshingSmart] = useState(false);
  const [showEditSmartModal, setShowEditSmartModal] = useState(false);
  const resumePoint = usePlaylistResumePoint(playlist.id);

  const virtualizer = useVirtualizer({
    count: tracks?.length ?? 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => PLAYLIST_ROW_HEIGHT,
    overscan: 5,
  });

  // Once per playlist, not a reaction to `tracks`: it's a fresh array after every mutation,
  // and re-running on it yanked the list back to the resume row, undoing the user's scroll.
  const resumeScrolledFor = useRef<string | null>(null);
  useEffect(() => {
    if (resumePoint === null || !playlistTracks || !tracks) return;
    if (resumeScrolledFor.current === playlist.id) return;
    resumeScrolledFor.current = playlist.id;
    const resumeIndex = resolveResumeIndex(playlistTracks, resumePoint);
    const resumeRow = resumeIndex === null ? undefined : playlistTracks[resumeIndex];
    const displayIndex = resumeRow ? tracks.indexOf(resumeRow) : -1;
    if (displayIndex >= 0) virtualizer.scrollToIndex(displayIndex, { align: "start" });
  }, [resumePoint, playlistTracks, tracks, playlist.id, virtualizer]);

  const gridTemplate = [
    trackNumberColumn(tracks?.length ?? 0),
    "minmax(0, 2fr)",
    playlistCols.artist ? "minmax(0, 1.25fr)" : null,
    playlistCols.genre ? "minmax(0, 1fr)" : null,
    playlistCols.album ? "minmax(0, 1fr)" : null,
    playlistCols.year ? YEAR_COLUMN : null,
    playlistCols.format ? FORMAT_COLUMN : null,
    playlistCols.bitrate ? BITRATE_COLUMN : null,
    playlistCols.duration ? DURATION_COLUMN : null,
    "2rem",
  ]
    .filter(Boolean)
    .join(" ");

  async function commitName() {
    const trimmed = nameValue.trim();
    if (!trimmed || trimmed === playlist.name) {
      setEditingName(false);
      setNameValue(playlist.name);
      return;
    }
    setSaving(true);
    try {
      await onRename(playlist, trimmed, playlist.comment, serverWithCredential);
    } catch (e) {
      reportPlaylistFailure(`Couldn't rename ${playlist.name}`, e);
      setNameValue(playlist.name);
    } finally {
      setSaving(false);
      setEditingName(false);
    }
  }

  async function commitDesc() {
    const trimmed = descValue.trim() || null;
    if (trimmed === playlist.comment) {
      setEditingDesc(false);
      return;
    }
    setSaving(true);
    try {
      await onRename(playlist, playlist.name, trimmed, serverWithCredential);
      setDescValue(trimmed ?? "");
    } catch (e) {
      reportPlaylistFailure(`Couldn't change the description of ${playlist.name}`, e);
      setDescValue(playlist.comment ?? "");
    } finally {
      setSaving(false);
      setEditingDesc(false);
    }
  }

  function buildTrackObj(track: PlaylistTrackRow): CurrentTrack {
    const coverArtUrl = track.artwork_url ? getCoverArtUrl(server.id, track.artwork_url, 64) : null;
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      duration: track.duration,
      coverArtUrl,
      artworkRef: track.artwork_url ?? null,
      album: track.album_name,
      albumId: track.album_id,
      replayGain: replayGainFromRow(track),
    };
  }

  function handlePlayTrack(track: PlaylistTrackRow) {
    if (!playableTracks || track.is_unavailable) return;
    const startIndex = playableTracks.findIndex((t) => t.id === track.id && t.position === track.position);
    const idx = startIndex >= 0 ? startIndex : 0;
    playQueue(playableTracks.map(buildTrackObj), idx);
    getDb()
      .then(async (db) => {
        await db.execute(
          `INSERT INTO playlist_resume (playlist_id, last_track_id, track_position, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(playlist_id) DO UPDATE SET last_track_id=excluded.last_track_id, track_position=excluded.track_position, updated_at=excluded.updated_at`,
          [playlist.id, track.id, track.position],
        );
      })
      .catch((e) => {
        // Resume position is a convenience, not part of playback: a failed write must not surface
        // as an error over a track that is already playing fine.
        console.error("Failed to record playlist resume position:", e);
      });
  }

  function directionOf(field: PlaylistSortField): SortDirection | null {
    return sort?.field === field ? sort.direction : null;
  }

  function handleSort(field: PlaylistSortField) {
    setChosenSort((current) => nextPlaylistSort(current, playlist.id, field));
  }

  function handlePlayAll() {
    if (!playableTracks || playableTracks.length === 0) return;
    playQueue(playableTracks.map(buildTrackObj), 0);
  }

  async function handleRemoveTrack(track: PlaylistTrackRow) {
    try {
      await removeTrack(track.position, playlist, serverWithCredential);
    } catch (e) {
      reportPlaylistFailure(`Couldn't remove ${track.title || "the track"} from ${playlist.name}`, e);
    }
    setContextMenu(null);
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      await onDelete();
    } catch (e) {
      reportPlaylistFailure(`Couldn't delete ${playlist.name}`, e);
      setDeleting(false);
    }
  }

  async function handleRefreshSmart() {
    if (!onRefreshSmart || refreshingSmart) return;
    setRefreshingSmart(true);
    try {
      await onRefreshSmart(playlist, serverWithCredential);
    } catch (e) {
      reportPlaylistFailure(`Couldn't refresh ${playlist.name}`, e);
    } finally {
      setRefreshingSmart(false);
    }
  }

  const totalSeconds = useMemo(() => tracks?.reduce((sum, t) => sum + (t.duration ?? 0), 0) ?? 0, [tracks]);

  function handleCoverPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !onSetCustomCover) return;
    fileToScaledDataUri(file)
      .then((dataUri) => onSetCustomCover(playlist.id, dataUri))
      .catch((err) => reportPlaylistFailure("Couldn't set the playlist cover", err));
  }

  return (
    <div className="album-detail">
      <div className="album-detail-header">
        <button className="album-detail-back" onClick={onClose}>
          ← Playlists
        </button>
        <div className="album-detail-hero">
          <div className="album-detail-art playlist-art-wrapper">
            {cover.url ? (
              <CoverImg src={cover.url} alt={playlist.name} className="album-detail-art-img" draggable={false} />
            ) : (
              !cover.isPending && (
                <div className="album-detail-art album-art--placeholder playlist-art-placeholder">
                  <Music size={40} />
                </div>
              )
            )}
            {onSetCustomCover && (
              <div className="playlist-cover-overlay">
                <button
                  className="playlist-cover-pick-btn"
                  onClick={() => coverInputRef.current?.click()}
                  title="Set custom cover image"
                >
                  <Camera size={14} />
                </button>
                {playlist.custom_cover_revision !== null && (
                  <button
                    className="playlist-cover-remove-btn"
                    onClick={() => void onSetCustomCover(playlist.id, null)}
                    title="Remove custom cover"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            )}
            <input
              ref={coverInputRef}
              type="file"
              accept="image/*"
              style={{ display: "none" }}
              onChange={handleCoverPick}
            />
          </div>
          <div className="album-detail-meta">
            <div className="playlist-name-row">
              {editingName ? (
                <div className="playlist-inline-edit">
                  <input
                    ref={nameInputRef}
                    className="playlist-inline-input playlist-inline-input--name"
                    value={nameValue}
                    onChange={(e) => setNameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void commitName();
                      if (e.key === "Escape") {
                        setEditingName(false);
                        setNameValue(playlist.name);
                      }
                    }}
                    disabled={saving}
                  />
                  <button
                    className="playlist-inline-btn"
                    onClick={() => void commitName()}
                    disabled={saving}
                    title="Save"
                  >
                    <Check size={14} />
                  </button>
                  <button
                    className="playlist-inline-btn"
                    onClick={() => {
                      setEditingName(false);
                      setNameValue(playlist.name);
                    }}
                    title="Cancel"
                  >
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <h2
                  className="album-detail-title playlist-editable-title"
                  onClick={() => setEditingName(true)}
                  title="Click to rename"
                >
                  {playlist.name}
                  <Pencil size={13} className="playlist-edit-icon" />
                </h2>
              )}
            </div>

            {editingDesc ? (
              <div className="playlist-inline-edit">
                <input
                  ref={descInputRef}
                  className="playlist-inline-input playlist-inline-input--desc"
                  value={descValue}
                  placeholder="Add description…"
                  onChange={(e) => setDescValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitDesc();
                    if (e.key === "Escape") {
                      setEditingDesc(false);
                      setDescValue(playlist.comment ?? "");
                    }
                  }}
                  disabled={saving}
                />
                <button
                  className="playlist-inline-btn"
                  onClick={() => void commitDesc()}
                  disabled={saving}
                  title="Save"
                >
                  <Check size={14} />
                </button>
                <button
                  className="playlist-inline-btn"
                  onClick={() => {
                    setEditingDesc(false);
                    setDescValue(playlist.comment ?? "");
                  }}
                  title="Cancel"
                >
                  <X size={14} />
                </button>
              </div>
            ) : (
              <p
                className={`album-detail-artist playlist-editable-desc${!playlist.comment ? " playlist-editable-desc--empty" : ""}`}
                onClick={() => setEditingDesc(true)}
                title="Click to edit description"
              >
                {playlist.comment ?? "Add description…"}
                <Pencil size={11} className="playlist-edit-icon" />
              </p>
            )}

            <p className="album-detail-year">
              {playlist.track_count} {plural(playlist.track_count, "track")}
              {totalSeconds > 0 && ` · ${formatTotalDuration(totalSeconds)}`}
            </p>
            <div className="playlist-detail-actions">
              <button
                className="play-album-btn"
                onClick={handlePlayAll}
                disabled={!playableTracks || playableTracks.length === 0}
                aria-label="Play playlist"
              >
                <Play size={16} /> Play All
              </button>
              {playlist.is_smart ? (
                <>
                  <button
                    className="play-album-btn"
                    onClick={() => void handleRefreshSmart()}
                    disabled={refreshingSmart}
                    aria-label="Refresh smart playlist"
                    title="Re-run rules and update tracks"
                  >
                    <RefreshCw size={15} /> {refreshingSmart ? "Refreshing…" : "Refresh"}
                  </button>
                  <button
                    className="play-album-btn"
                    onClick={() => setShowEditSmartModal(true)}
                    disabled={!smartRules}
                    aria-label="Edit smart playlist rules"
                    title={smartRules ? "Edit rules" : "This playlist's saved rules could not be read"}
                  >
                    <ListMusic size={15} /> Edit Rules
                  </button>
                </>
              ) : null}
              {confirmDelete ? (
                <>
                  <button
                    className="playlist-delete-btn playlist-delete-btn--confirm"
                    onClick={handleDelete}
                    disabled={deleting}
                    aria-label="Confirm delete"
                  >
                    {deleting ? "Deleting…" : "Delete?"}
                  </button>
                  <button className="playlist-inline-btn" onClick={() => setConfirmDelete(false)} title="Cancel">
                    <X size={14} />
                  </button>
                </>
              ) : (
                <button
                  className="playlist-delete-btn"
                  onClick={() => setConfirmDelete(true)}
                  aria-label="Delete playlist"
                  title="Delete playlist"
                >
                  <Trash2 size={16} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="playlist-list-controls">
        <div className="playlist-col-header" style={{ gridTemplateColumns: gridTemplate }}>
          <span className="playlist-col-header-cell">#</span>
          <SortHeaderButton label="Title" direction={directionOf("title")} onClick={() => handleSort("title")} />
          {playlistCols.artist && (
            <SortHeaderButton label="Artist" direction={directionOf("artist")} onClick={() => handleSort("artist")} />
          )}
          {playlistCols.genre && (
            <SortHeaderButton label="Genre" direction={directionOf("genre")} onClick={() => handleSort("genre")} />
          )}
          {playlistCols.album && (
            <SortHeaderButton label="Album" direction={directionOf("album")} onClick={() => handleSort("album")} />
          )}
          {playlistCols.year && (
            <SortHeaderButton label="Year" direction={directionOf("year")} onClick={() => handleSort("year")} />
          )}
          {playlistCols.format && (
            <SortHeaderButton label="Format" direction={directionOf("format")} onClick={() => handleSort("format")} />
          )}
          {playlistCols.bitrate && (
            <SortHeaderButton
              label="Bitrate"
              direction={directionOf("bitrate")}
              onClick={() => handleSort("bitrate")}
            />
          )}
          {playlistCols.duration && (
            <SortHeaderButton
              label="Duration"
              direction={directionOf("duration")}
              onClick={() => handleSort("duration")}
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
                  ["genre", "Genre"],
                  ["album", "Album"],
                  ["year", "Year"],
                  ["duration", "Duration"],
                  ["format", "Format"],
                  ["bitrate", "Bitrate"],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={playlistCols[key]}
                    onChange={(e) => setPlaylistCols((c) => ({ ...c, [key]: e.target.checked }))}
                  />
                  {label}
                </label>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="album-detail-body" ref={scrollRef}>
        {isLoading ? (
          <RowListSkeleton count={12} label="Loading tracks" />
        ) : !tracks || tracks.length === 0 ? (
          <div className="empty-state">
            <p className="empty-state-title">
              {playlist.is_smart ? "No tracks match these rules" : "Playlist is empty"}
            </p>
            <p className="empty-state-hint">
              {playlist.is_smart
                ? "Edit the rules to widen them, then Refresh."
                : "Right-click any album or track and choose Add to Playlist."}
            </p>
          </div>
        ) : (
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const track = tracks[virtualItem.index]!;
              const isCurrentlyPlaying = currentTrack?.id === track.id && isPlaying;
              const isCurrentTrack = currentTrack?.id === track.id;
              const rowStyle = {
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${virtualItem.start}px)`,
                gridTemplateColumns: gridTemplate,
              } as const;
              if (track.is_unavailable) {
                return (
                  <div
                    key={`${track.id}-${track.position}`}
                    data-index={virtualItem.index}
                    ref={virtualizer.measureElement}
                    style={rowStyle}
                    className="playlist-vrow playlist-vrow--unavailable"
                    title="This track is on the server but not in Canon's library yet. It appears after the next sync."
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setContextMenu({ x: e.clientX, y: e.clientY, track });
                    }}
                  >
                    <span className="playlist-vrow-num">{track.position + 1}</span>
                    <span className="playlist-vrow-title">Not synced yet</span>
                  </div>
                );
              }
              return (
                <div
                  key={`${track.id}-${track.position}`}
                  data-index={virtualItem.index}
                  ref={virtualizer.measureElement}
                  style={rowStyle}
                  className={`playlist-vrow${isCurrentTrack ? " playlist-vrow--active" : ""}`}
                  onClick={() => handlePlayTrack(track)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenu({ x: e.clientX, y: e.clientY, track });
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => e.key === "Enter" && handlePlayTrack(track)}
                >
                  <span className="playlist-vrow-num">
                    {isCurrentlyPlaying ? (
                      <span className="track-playing-indicator">
                        <Play size={12} />
                      </span>
                    ) : (
                      track.position + 1
                    )}
                  </span>
                  <span className="playlist-vrow-title">{track.title}</span>
                  {playlistCols.artist && <span className="playlist-vrow-artist">{track.artist ?? ""}</span>}
                  {playlistCols.genre && (
                    <span className="playlist-vrow-genre">
                      {applyGenreMappings(track.genre, genreMappings).join(", ")}
                    </span>
                  )}
                  {playlistCols.album && <span className="playlist-vrow-album">{track.album_name ?? ""}</span>}
                  {playlistCols.year && <span className="playlist-vrow-year">{track.year ?? ""}</span>}
                  {playlistCols.format && (
                    <span className="playlist-vrow-format">{track.suffix ? track.suffix.toUpperCase() : ""}</span>
                  )}
                  {playlistCols.bitrate && <span className="playlist-vrow-bitrate">{bitrateCell(track.bit_rate)}</span>}
                  {playlistCols.duration && (
                    <span className="playlist-vrow-duration">{durationCell(track.duration)}</span>
                  )}
                  <button
                    className={`track-heart${lovedTrackIds.has(track.id) ? " track-heart--loved" : ""}`}
                    aria-label={lovedTrackIds.has(track.id) ? "Unlove track" : "Love track"}
                    onClick={(e) => {
                      e.stopPropagation();
                      void toggleTrackLove(track.id, serverWithCredential);
                    }}
                  >
                    <Heart size={15} fill={lovedTrackIds.has(track.id) ? "currentColor" : "none"} strokeWidth={2} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {contextMenu && (
        <ContextMenu x={contextMenu.x} y={contextMenu.y} onClose={() => setContextMenu(null)}>
          {!contextMenu.track.is_unavailable && (
            <>
              <button
                onClick={() => {
                  handlePlayTrack(contextMenu.track);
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
              {onSelectAlbum && contextMenu.track.album_id && (
                <button
                  onClick={() => {
                    onSelectAlbum(contextMenu.track.album_id!);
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
            </>
          )}
          <button className="context-menu-danger" onClick={() => void handleRemoveTrack(contextMenu.track)}>
            Remove from Playlist
          </button>
        </ContextMenu>
      )}
      {showEditSmartModal && onUpdateSmartRules && smartRules && (
        <SmartPlaylistModal
          title="Edit Smart Playlist"
          initialFilters={smartRules}
          onSave={(filters) => onUpdateSmartRules(playlist, filters, serverWithCredential)}
          onClose={() => setShowEditSmartModal(false)}
        />
      )}
    </div>
  );
}
