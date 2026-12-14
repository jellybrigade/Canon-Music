import { useVirtualizer } from "@tanstack/react-virtual";
import { ListMusic, Music, Plus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useScrollMemory } from "../../hooks/useScrollMemory";
import type { ServerWithCredential } from "../../hooks/useServer";
import { fileToScaledDataUri } from "../../lib/imageDataUri";
import { ContextMenu } from "../../ui/ContextMenu";
import { CardGridSkeleton } from "../../ui/Skeleton";
import { SmartPlaylistModal } from "./SmartPlaylistModal";
import { parseSmartFilters, type SmartFilters } from "./smartPlaylist";
import { usePlaylistCover } from "./usePlaylistCover";
import type { PlaylistRow } from "./usePlaylists";
import "./PlaylistList.css";
import { CoverImg } from "../../components/CoverImg";
import { LoadError } from "../../components/LoadError";
import { plural } from "../../lib/plural";
import { useDismissibleNoticeStore } from "../../store/dismissibleNotice";
import { reportPlaylistFailure } from "./reportPlaylistFailure";

// Grid geometry (mirrors .playlist-card-grid in PlaylistList.css)
const CARD_MIN = 160; // minmax(160px, 1fr)
const GRID_GAP = 16; // --space-md (row + column gap)
const GRID_PAD_X = 16; // --space-md (horizontal padding)
const ART_MARGIN = 8; // --space-xs (art margin-bottom)
// First-paint estimate only; rows are measured, since a long name wraps to a second line.
// Info block: name (text-md 18px * 1.5) + gap (--space-2xs 4px) + meta (text-base 16px * 1.5)
const INFO_HEIGHT = 27 + 4 + 24;

interface Props {
  // Undefined while the first read is in flight, distinct from a server that genuinely
  // has no playlists. Collapsing the two showed the "no playlists" empty state, which
  // tells the user to create one, before the load had a chance to return any.
  playlists: PlaylistRow[] | undefined;
  loadError?: string | null;
  onRetry?: () => void;
  serverWithCredential: ServerWithCredential;
  onSelect: (playlist: PlaylistRow) => void;
  onCreatePlaylist: (name: string, swc: ServerWithCredential) => Promise<void>;
  onCreateSmartPlaylist: (filters: SmartFilters, swc: ServerWithCredential) => Promise<void>;
  onDelete?: (playlist: PlaylistRow) => Promise<void>;
  onRename?: (playlist: PlaylistRow, name: string, comment: string | null, swc: ServerWithCredential) => Promise<void>;
  onUpdateSmartRules?: (playlist: PlaylistRow, filters: SmartFilters, swc: ServerWithCredential) => Promise<void>;
  onSetCustomCover?: (playlistId: string, dataUri: string | null) => Promise<void>;
}

export function PlaylistList({
  playlists: playlistsProp,
  loadError = null,
  onRetry,
  serverWithCredential,
  onSelect,
  onCreatePlaylist,
  onCreateSmartPlaylist,
  onDelete,
  onRename,
  onUpdateSmartRules,
  onSetCustomCover,
}: Props) {
  const isLoading = playlistsProp === undefined && loadError === null;
  const playlists = useMemo(() => playlistsProp ?? [], [playlistsProp]);
  const { server } = serverWithCredential;
  const [creating, setCreating] = useState(false);
  const [showSmartModal, setShowSmartModal] = useState(false);
  const [newName, setNewName] = useState("");
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; playlist: PlaylistRow } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [editSmartPlaylist, setEditSmartPlaylist] = useState<PlaylistRow | null>(null);
  // Parsed outside the render body's JSX: an unparseable `rules_json` used to throw from
  // inside the element tree, which the ErrorBoundary turns into a blank playlists page.
  const editSmartRules = useMemo(() => parseSmartFilters(editSmartPlaylist?.rules_json ?? null), [editSmartPlaylist]);
  const renameInputRef = useRef<HTMLInputElement>(null);
  // Which rename is still open, read synchronously: a blur arriving after Enter or Escape, as the field
  // is removed, runs the old render's handler, which still sees the rename open.
  const openRenameRef = useRef<string | null>(null);
  const coverInputRef = useRef<HTMLInputElement>(null);
  const coverTargetId = useRef<string | null>(null);

  // ── Virtualization (mirrors AlbumGrid's useVirtualizer pattern) ──
  const containerRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [scrollMargin, setScrollMargin] = useState(0);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      setContainerWidth(el.clientWidth);
      if (gridRef.current) setScrollMargin(gridRef.current.offsetTop);
    };
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // The card grid sits below the toolbar/create-form inside the same scroller;
  // re-measure its offset (the virtualizer's scrollMargin) when that height changes.
  useLayoutEffect(() => {
    if (gridRef.current) setScrollMargin(gridRef.current.offsetTop);
  }, [creating, playlists.length, containerWidth]);

  const available = containerWidth > 0 ? containerWidth - GRID_PAD_X * 2 : 0;
  const cols = Math.max(1, Math.floor((available + GRID_GAP) / (CARD_MIN + GRID_GAP)));
  const cardWidth = available > 0 ? (available - GRID_GAP * (cols - 1)) / cols : CARD_MIN;
  const rowHeight = Math.round(cardWidth) + ART_MARGIN + INFO_HEIGHT;

  const rows = useMemo<PlaylistRow[][]>(() => {
    const result: PlaylistRow[][] = [];
    for (let i = 0; i < playlists.length; i += cols) result.push(playlists.slice(i, i + cols));
    return result;
  }, [playlists, cols]);

  // Rows are measured, so measure() on a resize would clear heights that no row reports again
  // unless it changes. Keying by column count starts fresh only when rows regroup.
  const getRowKey = useCallback((index: number) => `${cols}:${index}`, [cols]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => containerRef.current,
    getItemKey: getRowKey,
    estimateSize: () => rowHeight,
    gap: GRID_GAP,
    overscan: 3,
    scrollMargin,
  });

  // The virtualizer keeps its sizes until the column count changes, so rows it hasn't measured
  // would keep the old estimate. Mounted rows report again here: they won't on their own
  // unless their height changes.
  const lastRowHeightRef = useRef(rowHeight);
  useLayoutEffect(() => {
    if (lastRowHeightRef.current === rowHeight) return;
    lastRowHeightRef.current = rowHeight;
    virtualizer.measure();
    // Rebuild from the new estimate first (getTotalSize does), or each row compares against its
    // stale size and skips.
    virtualizer.getTotalSize();
    for (const row of gridRef.current?.querySelectorAll<HTMLElement>("[data-index]") ?? []) {
      virtualizer.measureElement(row);
    }
  }, [rowHeight, virtualizer]);

  useScrollMemory(containerRef, "playlists", rows.length > 0);

  useEffect(() => {
    if (renamingId) renameInputRef.current?.focus();
  }, [renamingId]);

  function handleContextMenu(e: React.MouseEvent, playlist: PlaylistRow) {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, playlist });
  }

  function startRename(playlist: PlaylistRow) {
    openRenameRef.current = playlist.id;
    setRenamingId(playlist.id);
    setRenameValue(playlist.name);
    setContextMenu(null);
  }

  function cancelRename() {
    openRenameRef.current = null;
    setRenamingId(null);
  }

  async function commitRename(playlist: PlaylistRow) {
    if (openRenameRef.current !== playlist.id) return;
    const trimmed = renameValue.trim();
    cancelRename();
    if (!onRename || !trimmed || trimmed === playlist.name) return;
    try {
      await onRename(playlist, trimmed, playlist.comment, serverWithCredential);
    } catch (err) {
      reportPlaylistFailure(`Couldn't rename ${playlist.name}`, err);
    }
  }

  async function handleDelete(playlist: PlaylistRow) {
    if (!onDelete) return;
    setContextMenu(null);
    try {
      await onDelete(playlist);
    } catch (err) {
      reportPlaylistFailure(`Couldn't delete ${playlist.name}`, err);
    } finally {
      setConfirmDeleteId(null);
    }
  }

  function pickCover(playlist: PlaylistRow) {
    coverTargetId.current = playlist.id;
    setContextMenu(null);
    coverInputRef.current?.click();
  }

  function handleCoverPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const targetId = coverTargetId.current;
    e.target.value = "";
    if (!file || !onSetCustomCover || !targetId) return;
    fileToScaledDataUri(file)
      .then((dataUri) => onSetCustomCover(targetId, dataUri))
      .catch((err) => reportPlaylistFailure("Couldn't set the playlist cover", err));
  }

  useEffect(() => {
    if (creating) inputRef.current?.focus();
  }, [creating]);

  async function handleCreate(e: React.SyntheticEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = newName.trim();
    if (!name || saving) return;
    setSaving(true);
    try {
      await onCreatePlaylist(name, serverWithCredential);
      setNewName("");
      setCreating(false);
    } catch (err) {
      reportPlaylistFailure(`Couldn't create ${name}`, err);
    } finally {
      setSaving(false);
    }
  }

  function handleCancelCreate() {
    setCreating(false);
    setNewName("");
  }

  return (
    <div className="playlist-list" ref={containerRef}>
      <div className="playlist-list-toolbar">
        <button className="playlist-create-btn" onClick={() => setCreating((v) => !v)} title="New playlist">
          <Plus size={16} />
          New Playlist
        </button>
        <button className="playlist-create-btn" onClick={() => setShowSmartModal(true)} title="New smart playlist">
          <ListMusic size={16} />
          Smart Playlist
        </button>
      </div>
      {creating && (
        <form className="playlist-create-form" onSubmit={handleCreate}>
          <input
            ref={inputRef}
            type="text"
            className="playlist-create-input"
            placeholder="Playlist name…"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") handleCancelCreate();
            }}
          />
          <button type="submit" disabled={!newName.trim() || saving}>
            {saving ? "Creating…" : "Create"}
          </button>
          <button type="button" onClick={handleCancelCreate}>
            Cancel
          </button>
        </form>
      )}
      {isLoading && (
        <CardGridSkeleton
          count={12}
          minWidth={CARD_MIN}
          gap={GRID_GAP}
          padding={GRID_PAD_X}
          captioned
          label="Loading playlists"
        />
      )}
      {loadError !== null && playlists.length === 0 && (
        <LoadError title="Couldn't read your playlists" error={loadError} onRetry={() => onRetry?.()} />
      )}
      {!isLoading && loadError === null && playlists.length === 0 && !creating && (
        <div className="empty-state">
          <p className="empty-state-title">No playlists yet</p>
          <p className="empty-state-hint">
            Create one with New Playlist above. Playlists already on your server appear here after the next library
            sync.
          </p>
        </div>
      )}
      {playlists.length > 0 && (
        <div ref={gridRef} style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative" }}>
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const rowItems = rows[virtualRow.index];
            if (!rowItems) return null;
            return (
              <div
                key={virtualRow.key}
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                style={{
                  position: "absolute",
                  top: 0,
                  left: `${GRID_PAD_X}px`,
                  right: `${GRID_PAD_X}px`,
                  transform: `translateY(${virtualRow.start - scrollMargin}px)`,
                  display: "grid",
                  gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
                  columnGap: `${GRID_GAP}px`,
                }}
              >
                {rowItems.map((pl) => {
                  const art = <PlaylistCardArt playlist={pl} serverId={server.id} />;
                  const meta = (
                    <span className="playlist-card-meta">
                      {pl.is_smart ? "Smart · " : ""}
                      {pl.track_count} {plural(pl.track_count, "track")}
                    </span>
                  );
                  // A text field can't sit inside a button, so a card being renamed is a plain box.
                  if (renamingId === pl.id) {
                    return (
                      <div key={pl.id} className="playlist-card">
                        {art}
                        <div className="playlist-card-info">
                          <input
                            ref={renameInputRef}
                            className="playlist-create-input"
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onBlur={() => void commitRename(pl)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void commitRename(pl);
                              }
                              if (e.key === "Escape") cancelRename();
                            }}
                          />
                          {meta}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <button
                      key={pl.id}
                      className="playlist-card"
                      onClick={() => onSelect(pl)}
                      onContextMenu={(e) => handleContextMenu(e, pl)}
                    >
                      {art}
                      <div className="playlist-card-info">
                        <span className="playlist-card-name">{pl.name}</span>
                        {meta}
                      </div>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
      {showSmartModal && (
        <SmartPlaylistModal
          onSave={(filters) => onCreateSmartPlaylist(filters, serverWithCredential)}
          onClose={() => setShowSmartModal(false)}
        />
      )}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => {
            setContextMenu(null);
            setConfirmDeleteId(null);
          }}
        >
          <button
            onClick={() => {
              onSelect(contextMenu.playlist);
              setContextMenu(null);
            }}
          >
            Open
          </button>
          {onRename && <button onClick={() => startRename(contextMenu.playlist)}>Rename</button>}
          {onUpdateSmartRules && !!contextMenu.playlist.is_smart && (
            <button
              onClick={() => {
                setContextMenu(null);
                if (!parseSmartFilters(contextMenu.playlist.rules_json)) {
                  useDismissibleNoticeStore
                    .getState()
                    .report(`Couldn't edit the rules of ${contextMenu.playlist.name}: its saved rules can't be read`);
                  return;
                }
                setEditSmartPlaylist(contextMenu.playlist);
              }}
            >
              Edit Smart Rules
            </button>
          )}
          {onSetCustomCover && <button onClick={() => pickCover(contextMenu.playlist)}>Set Cover</button>}
          {onDelete &&
            (confirmDeleteId === contextMenu.playlist.id ? (
              <button className="context-menu-danger" onClick={() => void handleDelete(contextMenu.playlist)}>
                Delete for real?
              </button>
            ) : (
              <button className="context-menu-danger" onClick={() => setConfirmDeleteId(contextMenu.playlist.id)}>
                Delete
              </button>
            ))}
        </ContextMenu>
      )}
      <input ref={coverInputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={handleCoverPick} />
      {editSmartPlaylist && onUpdateSmartRules && editSmartRules && (
        <SmartPlaylistModal
          title="Edit Smart Playlist"
          initialFilters={editSmartRules}
          onSave={(filters) => onUpdateSmartRules(editSmartPlaylist, filters, serverWithCredential)}
          onClose={() => setEditSmartPlaylist(null)}
        />
      )}
    </div>
  );
}

function PlaylistCardArt({ playlist, serverId }: { playlist: PlaylistRow; serverId: string }) {
  const cover = usePlaylistCover(playlist, serverId, 300);
  return (
    <div className="playlist-card-art">
      {cover.url ? (
        <CoverImg src={cover.url} alt={playlist.name} draggable={false} />
      ) : (
        !cover.isPending && (
          <div className="playlist-card-art-placeholder">
            {playlist.is_smart ? <ListMusic size={32} /> : <Music size={32} />}
          </div>
        )
      )}
    </div>
  );
}
