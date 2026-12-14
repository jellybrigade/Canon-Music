import { useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { UnmatchedSection } from "../features/tags/components/TagDrawer";
import type { TreeNode } from "../features/tags/lib/canonicalize";
import { getCanonTree, rawGenreId } from "../features/tags/lib/canonicalize";
import type { TagSource } from "../features/tags/lib/tagNormalize";
import { errorMessage } from "../lib/errorMessage";
import { QK } from "../lib/queryKeys";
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
  rawSourcesByCanonicalId: Map<string, Array<{ raw_value: string; source: string }>>;
  onTagFilter?: (canonicalId: string) => void;
  onClose: () => void;
}

export function AlbumGenreEditor({ albumId, genreGroups, rawSourcesByCanonicalId, onTagFilter, onClose }: Props) {
  const queryClient = useQueryClient();
  const [isUpdating, setIsUpdating] = useState(false);
  const [genreInput, setGenreInput] = useState("");
  const [autocomplete, setAutocomplete] = useState<TreeNode[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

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
      setAutocomplete([]);
      void runEdit(() => addAlbumGenre({ albumId, canonicalId, name }));
    },
    [albumId, runEdit],
  );

  const handleInputChange = useCallback(async (value: string) => {
    setGenreInput(value);
    if (!value.trim()) {
      setAutocomplete([]);
      return;
    }
    const tree = await getCanonTree();
    const q = value.toLowerCase();
    setAutocomplete(tree.nodes.filter((n) => n.type === "genre" && n.name.toLowerCase().includes(q)).slice(0, 8));
  }, []);

  const renderGroup = (label: string | null, genres: DisplayGenre[], removable: boolean) => {
    if (genres.length === 0) return null;
    return (
      <div className="age-group">
        {label && <span className="age-group-label">{label}</span>}
        <div className="age-chips">
          {genres.map((g) => {
            const rawSrc = g.id ? (rawSourcesByCanonicalId.get(g.id) ?? []) : [];
            const chipTitle =
              rawSrc.length > 0
                ? rawSrc.map((r) => `"${r.raw_value}" (${r.source === "server" ? "file" : r.source})`).join(", ")
                : undefined;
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
              ref={inputRef}
              className="age-input"
              type="text"
              placeholder="Add genre…"
              value={genreInput}
              onChange={(e) => void handleInputChange(e.target.value)}
              onKeyDown={(e) => {
                const firstMatch = autocomplete[0];
                if (e.key === "Escape") {
                  setGenreInput("");
                  setAutocomplete([]);
                } else if (e.key === "Enter" && firstMatch) {
                  handleAdd(firstMatch.id, firstMatch.name);
                }
              }}
              disabled={isUpdating}
            />
            {autocomplete.length > 0 && (
              <ul className="age-autocomplete">
                {autocomplete.map((n) => (
                  <li key={n.id} className="age-autocomplete-item" onClick={() => handleAdd(n.id, n.name)}>
                    {n.name}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <UnmatchedSection albumId={albumId} />
      </div>
    </div>
  );
}
