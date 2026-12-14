import { useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";
import { UnmatchedSection } from "../features/tags/components/TagDrawer";
import { useCanonTreeNodes } from "../features/tags/hooks/useCanonTreeNodes";
import { rawGenreId } from "../features/tags/lib/canonicalize";
import { rankGenreNodes } from "../features/tags/lib/genreSearch";
import type { TagSource } from "../features/tags/lib/tagNormalize";
import { errorMessage } from "../lib/errorMessage";
import { QK } from "../lib/queryKeys";
import { type RawSourcesByCanonicalId, rawSourcesTitle } from "../pages/album/albumGenres";
import { useDismissibleNoticeStore } from "../store/dismissibleNotice";
import { addAlbumGenre, excludeAlbumGenre, removeAlbumGenre } from "./albumGenreEdits";
import "./AlbumGenreEditor.css";

export type DisplayGenre = {
  id: string | null;
  name: string;
  source?: TagSource;
};

export type GenreGroups = {
  manual: DisplayGenre[];
  file: DisplayGenre[];
  lastfm: DisplayGenre[];
  musicbrainz: DisplayGenre[];
  discogs: DisplayGenre[];
  folksonomy: DisplayGenre[];
  unsourced: DisplayGenre[];
  multiSource: boolean;
};

interface Props {
  albumId: string;
  genreGroups: GenreGroups;
  rawSourcesByCanonicalId: RawSourcesByCanonicalId;
  onTagFilter?: (canonicalId: string) => void;
  onClose: () => void;
}

const MAX_SUGGESTIONS = 8;

export function AlbumGenreEditor({ albumId, genreGroups, rawSourcesByCanonicalId, onTagFilter, onClose }: Props) {
  const queryClient = useQueryClient();
  const [isUpdating, setIsUpdating] = useState(false);
  const [genreInput, setGenreInput] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listboxId = useId();
  // Only feeds suggestions: an unreadable tree offers none, and the unmatched section below reports it.
  const { data: treeNodes } = useCanonTreeNodes();
  const genreNodes = useMemo(() => (treeNodes ?? []).filter((node) => node.type === "genre"), [treeNodes]);
  const suggestions = useMemo(() => rankGenreNodes(genreNodes, genreInput, MAX_SUGGESTIONS), [genreNodes, genreInput]);
  const activeSuggestion = suggestions[Math.min(activeIndex, suggestions.length - 1)];

  const reportNotice = useDismissibleNoticeStore((s) => s.report);

  const runEdit = useCallback(
    async (edit: () => Promise<void>) => {
      setIsUpdating(true);
      try {
        await edit();
      } catch (error) {
        reportNotice(`Couldn't save the genre change: ${errorMessage(error)}`);
      } finally {
        setIsUpdating(false);
        await queryClient.invalidateQueries({ queryKey: QK.normalizedTags(albumId) });
      }
    },
    [albumId, queryClient, reportNotice],
  );

  const handleAdd = useCallback(
    (canonicalId: string, name: string) => {
      setGenreInput("");
      void runEdit(() => addAlbumGenre({ albumId, canonicalId, name }));
    },
    [albumId, runEdit],
  );

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setGenreInput("");
    } else if (e.key === "Enter" && activeSuggestion) {
      handleAdd(activeSuggestion.id, activeSuggestion.name);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((index) => Math.max(0, Math.min(index + step, suggestions.length - 1)));
    }
  };

  const renderGroup = (label: string | null, genres: DisplayGenre[], removable: boolean) => {
    if (genres.length === 0) return null;
    return (
      <div className="age-group">
        {label && <span className="age-group-label">{label}</span>}
        <div className="age-chips">
          {genres.map((g) => {
            const chipTitle = rawSourcesTitle(rawSourcesByCanonicalId, g.id);
            return (
              <span key={g.id ?? g.name} className={`age-chip${g.source ? ` age-chip--${g.source}` : ""}`}>
                <button
                  className="age-chip-label"
                  title={chipTitle}
                  onClick={() => onTagFilter?.(g.id !== null ? g.id : rawGenreId(g.name))}
                >
                  {g.name}
                </button>
                <button
                  className="age-chip-remove"
                  onClick={() => {
                    const canonicalId = g.id;
                    if (canonicalId === null) return;
                    const edit = removable ? removeAlbumGenre : excludeAlbumGenre;
                    void runEdit(() => edit({ albumId, canonicalId }));
                  }}
                  title={removable ? "Remove" : "Exclude from this album"}
                  disabled={isUpdating || g.id === null}
                >
                  <X size={9} />
                </button>
              </span>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="album-genre-editor">
      <div className="age-header">
        <span className="age-title">Edit Genres</span>
        <button className="age-close" onClick={onClose} aria-label="Close genre editor">
          <X size={13} />
        </button>
      </div>

      <div className="age-body">
        {renderGroup("Added by you", genreGroups.manual, true)}
        {renderGroup("File", genreGroups.file, false)}
        {renderGroup("Last.fm", genreGroups.lastfm, false)}
        {renderGroup("MusicBrainz", genreGroups.musicbrainz, false)}
        {renderGroup("Discogs", genreGroups.discogs, false)}
        {renderGroup("Folksonomy", genreGroups.folksonomy, false)}
        {renderGroup(null, genreGroups.unsourced, false)}

        <div className="age-add-row">
          <Plus size={11} className="age-add-icon" />
          <div className="age-input-wrap">
            <input
              className="age-input"
              type="text"
              role="combobox"
              aria-label="Add genre"
              aria-expanded={suggestions.length > 0}
              aria-controls={listboxId}
              aria-autocomplete="list"
              aria-activedescendant={activeSuggestion ? `${listboxId}-${activeSuggestion.id}` : undefined}
              placeholder="Add genre…"
              value={genreInput}
              onChange={(e) => {
                setGenreInput(e.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={handleInputKeyDown}
              disabled={isUpdating}
            />
            {suggestions.length > 0 && (
              <div className="age-autocomplete" id={listboxId} role="listbox" aria-label="Genres">
                {suggestions.map((node) => (
                  <div
                    key={node.id}
                    id={`${listboxId}-${node.id}`}
                    role="option"
                    tabIndex={-1}
                    aria-selected={node === activeSuggestion}
                    className="age-autocomplete-item"
                    onMouseEnter={() => setActiveIndex(suggestions.indexOf(node))}
                    // Keeps focus in the field, so typing can go on after a pick.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleAdd(node.id, node.name)}
                  >
                    {node.name}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <UnmatchedSection albumId={albumId} />
      </div>
    </div>
  );
}
