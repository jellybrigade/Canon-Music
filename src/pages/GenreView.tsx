import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, ListFilter, Play, Search, X } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { LoadError } from "../components/LoadError";
import { type GenreTreeData, useGenreTree } from "../features/tags/hooks/useGenreTree";
import type { NodeSection } from "../features/tags/lib/canonicalize";
import {
  expandableGenreKeys,
  flattenGenreTree,
  type GenreTreeRow,
  rootIdOfKey,
  searchGenreTree,
  treeKeyAction,
} from "../features/tags/lib/genreTreeRows";
import { useGenreBrowseSessionStore } from "../features/tags/store/genreBrowseSession";
import { plural } from "../lib/plural";
import "./GenreView.css";

const SECTION_ORDER: NodeSection[] = ["genres", "descriptors", "scenes-and-movements"];
const SECTION_LABELS: Record<NodeSection, string> = {
  genres: "Genres",
  descriptors: "Descriptors",
  "scenes-and-movements": "Scenes & Movements",
};
// Rows are this tall exactly (set inline, not in CSS), so the virtualizer never measures one.
const ROW_HEIGHT = 40;
const OVERSCAN = 8;
const SKELETON_ROWS = 10;

interface Props {
  serverId: string | undefined;
  onSelectGenre: (canonicalId: string) => void;
  onPlayGenre: (canonicalId: string, label?: string) => void;
}

export function GenreView({ serverId, onSelectGenre, onPlayGenre }: Props) {
  const { data, error, retry } = useGenreTree(serverId);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  return (
    <div className="genre-view">
      {data && <SectionTabs data={data} />}
      <div className="genre-search">
        <Search size={14} className="genre-search__icon" aria-hidden />
        <input
          ref={searchRef}
          className="genre-search__input"
          type="text"
          placeholder="Search genres…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Search genres"
        />
        {search && (
          <button
            type="button"
            className="genre-search__clear"
            onClick={() => {
              setSearch("");
              searchRef.current?.focus();
            }}
            aria-label="Clear search"
          >
            <X size={13} />
          </button>
        )}
      </div>
      {error ? (
        <LoadError title="Couldn't load your genres" error={error} onRetry={retry} />
      ) : data ? (
        <GenreSections data={data} search={search} onSelectGenre={onSelectGenre} onPlayGenre={onPlayGenre} />
      ) : (
        <div className="genre-view__skeleton" aria-hidden>
          {Array.from({ length: SKELETON_ROWS }, (_, i) => (
            <div key={i} className="genre-view__skeleton-row" />
          ))}
        </div>
      )}
    </div>
  );
}

function availableSections(data: GenreTreeData): NodeSection[] {
  return SECTION_ORDER.filter((section) => (data.rootsBySection[section]?.length ?? 0) > 0);
}

function SectionTabs({ data }: { data: GenreTreeData }) {
  const section = useGenreBrowseSessionStore((s) => s.section);
  const setSection = useGenreBrowseSessionStore((s) => s.setSection);
  const sections = availableSections(data);
  if (sections.length === 0) return null;
  return (
    <div className="genre-tabs" role="tablist">
      {sections.map((s) => (
        <button
          key={s}
          type="button"
          role="tab"
          aria-selected={section === s}
          className={`genre-tab${section === s ? " genre-tab--active" : ""}`}
          onClick={() => setSection(s)}
        >
          {SECTION_LABELS[s]}
        </button>
      ))}
    </div>
  );
}

interface GenreSectionsProps {
  data: GenreTreeData;
  search: string;
  onSelectGenre: (canonicalId: string) => void;
  onPlayGenre: (canonicalId: string, label?: string) => void;
}

// Every section is laid out; a narrow window shows only the tab's (GenreView.css), a wide one all.
function GenreSections({ data, search, onSelectGenre, onPlayGenre }: GenreSectionsProps) {
  const storedSection = useGenreBrowseSessionStore((s) => s.section);
  const sections = availableSections(data);
  if (sections.length === 0) {
    return (
      <div className="empty-state">
        <p className="empty-state-title">No genres yet</p>
        <p className="empty-state-hint">
          Genres appear once your albums' tags are matched to the genre tree. Sync your library, or refresh tags in
          Settings.
        </p>
      </div>
    );
  }
  // A stored section this server has nothing in falls back to the first one it has.
  const shownSection = sections.includes(storedSection) ? storedSection : sections[0];
  return (
    <div className="genre-sections">
      {sections.map((section) => (
        <section key={section} className={`genre-section${section === shownSection ? " genre-section--active" : ""}`}>
          <SectionHeading data={data} section={section} isSearching={search.trim() !== ""} />
          <GenreTree
            data={data}
            section={section}
            search={search}
            onSelectGenre={onSelectGenre}
            onPlayGenre={onPlayGenre}
          />
        </section>
      ))}
    </div>
  );
}

interface SectionHeadingProps {
  data: GenreTreeData;
  section: NodeSection;
  isSearching: boolean;
}

// The title shows only beside other sections (GenreView.css); the button shows always.
function SectionHeading({ data, section, isSearching }: SectionHeadingProps) {
  const rootIds = data.rootsBySection[section] ?? [];
  const collapseUnder = useGenreBrowseSessionStore((s) => s.collapseUnder);
  const expandKeys = useGenreBrowseSessionStore((s) => s.expandKeys);
  const hasOpenGenre = useGenreBrowseSessionStore((s) => {
    const roots = new Set(rootIds);
    for (const key of s.expandedKeys) if (roots.has(rootIdOfKey(key))) return true;
    return false;
  });
  const hasSubgenres = useMemo(
    () => expandableGenreKeys(rootIds, data.childrenById).size > 0,
    [rootIds, data.childrenById],
  );
  const label = SECTION_LABELS[section];
  const action = hasOpenGenre ? "Collapse all" : "Expand all";
  return (
    <div className="genre-section__heading">
      <h2 className="genre-section__title">{label}</h2>
      {hasSubgenres && (
        <button
          type="button"
          className="genre-section__collapse"
          aria-label={`${action} ${label}`}
          disabled={isSearching}
          onClick={() =>
            hasOpenGenre ? collapseUnder(rootIds) : expandKeys(expandableGenreKeys(rootIds, data.childrenById))
          }
        >
          {hasOpenGenre ? <ChevronsDownUp size={15} aria-hidden /> : <ChevronsUpDown size={15} aria-hidden />}
          {action}
        </button>
      )}
    </div>
  );
}

interface GenreTreeProps {
  data: GenreTreeData;
  section: NodeSection;
  search: string;
  onSelectGenre: (canonicalId: string) => void;
  onPlayGenre: (canonicalId: string, label?: string) => void;
}

function GenreTree({ data, section, search, onSelectGenre, onPlayGenre }: GenreTreeProps) {
  const expandedKeys = useGenreBrowseSessionStore((s) => s.expandedKeys);
  const toggleExpanded = useGenreBrowseSessionStore((s) => s.toggleExpanded);
  const query = useDeferredValue(search.trim());
  // Rows toggled during one search; a new query starts from its own opened paths.
  const [searchToggles, setSearchToggles] = useState<{ query: string; keys: ReadonlySet<string> }>({
    query: "",
    keys: new Set(),
  });
  const toggledKeys = searchToggles.query === query ? searchToggles.keys : null;

  const rows = useMemo(
    () =>
      query
        ? searchGenreTree({ ...data, query, scope: section, toggledKeys: toggledKeys ?? new Set() })
        : flattenGenreTree({
            rootIds: data.rootsBySection[section] ?? [],
            childrenById: data.childrenById,
            expandedKeys,
          }),
    [data, query, toggledKeys, section, expandedKeys],
  );

  const toggle = (key: string) => {
    if (!query) {
      toggleExpanded(key);
      return;
    }
    const keys = new Set(toggledKeys);
    if (!keys.delete(key)) keys.add(key);
    setSearchToggles({ query, keys });
  };

  const [activeKey, setActiveKey] = useState<string | null>(null);
  const activeIndex = Math.max(
    0,
    rows.findIndex((row) => row.key === activeKey),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
  });

  // Focus follows the keyboard onto a row that may only mount after scrolling to it.
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const virtualItems = virtualizer.getVirtualItems();
  useEffect(() => {
    if (pendingFocus === null) return;
    const index = rows.findIndex((row) => row.key === pendingFocus);
    const element = scrollRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (!element) return;
    element.focus();
    setPendingFocus(null);
  }, [pendingFocus, rows, virtualItems]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>, index: number) {
    if (event.target !== event.currentTarget) return;
    const action = treeKeyAction(rows, index, event.key);
    if (!action) return;
    event.preventDefault();
    if ("toggle" in action) {
      toggle(action.toggle);
      return;
    }
    const target = rows.findIndex((row) => row.key === action.focus);
    setActiveKey(action.focus);
    setPendingFocus(action.focus);
    virtualizer.scrollToIndex(target);
  }

  // Only a search can empty a section: one with no genres is not laid out.
  if (rows.length === 0) return <p className="genre-view__no-match">No genres match "{query}"</p>;

  return (
    <div ref={scrollRef} className="genre-tree" role="tree" aria-label={SECTION_LABELS[section]}>
      <div className="genre-tree__sizer" style={{ height: virtualizer.getTotalSize() }}>
        {virtualItems.map((item) => {
          const row = rows[item.index];
          if (!row) return null;
          return (
            <GenreRow
              key={row.key}
              row={row}
              index={item.index}
              top={item.start}
              data={data}
              isActive={item.index === activeIndex}
              onToggle={toggle}
              onFocus={() => setActiveKey(row.key)}
              onKeyDown={handleKeyDown}
              onSelectGenre={onSelectGenre}
              onPlayGenre={onPlayGenre}
            />
          );
        })}
      </div>
    </div>
  );
}

interface GenreRowProps {
  row: GenreTreeRow;
  index: number;
  top: number;
  data: GenreTreeData;
  isActive: boolean;
  onToggle: (key: string) => void;
  onFocus: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>, index: number) => void;
  onSelectGenre: (canonicalId: string) => void;
  onPlayGenre: (canonicalId: string, label?: string) => void;
}

function GenreRow({
  row,
  index,
  top,
  data,
  isActive,
  onToggle,
  onFocus,
  onKeyDown,
  onSelectGenre,
  onPlayGenre,
}: GenreRowProps) {
  const node = data.nodeById.get(row.id);
  const name = node?.name ?? row.id;
  const count = data.countById.get(row.id) ?? 0;
  const tabIndex = isActive ? 0 : -1;
  const style: CSSProperties & { "--genre-depth": number } = {
    height: ROW_HEIGHT,
    transform: `translateY(${top}px)`,
    "--genre-depth": row.depth,
  };

  function handleClick(event: MouseEvent<HTMLDivElement>) {
    if (event.target instanceof Element && event.target.closest("button")) return;
    if (row.hasChildren) onToggle(row.key);
  }

  return (
    <div
      className={`genre-row${row.hasChildren ? "" : " genre-row--leaf"}`}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={row.hasChildren ? row.isExpanded : undefined}
      tabIndex={tabIndex}
      data-index={index}
      style={style}
      onClick={handleClick}
      onFocus={(event) => {
        if (event.target === event.currentTarget) onFocus();
      }}
      onKeyDown={(event) => onKeyDown(event, index)}
    >
      <span className={`genre-row__chevron${row.isExpanded ? " genre-row__chevron--open" : ""}`} aria-hidden>
        {row.hasChildren && <ChevronRight size={14} />}
      </span>
      <span className="genre-row__name">{name}</span>
      <span className="genre-row__count">
        {count} {plural(count, "album")}
      </span>
      <div className="genre-row__actions">
        <button
          type="button"
          className="genre-row__action"
          tabIndex={tabIndex}
          title="Browse in Library"
          aria-label="Filter library to this genre"
          onClick={() => onSelectGenre(row.id)}
        >
          <ListFilter size={15} strokeWidth={2} />
        </button>
        <button
          type="button"
          className="genre-row__action"
          tabIndex={tabIndex}
          title="Shuffle play"
          aria-label="Shuffle play this genre"
          onClick={() => onPlayGenre(row.id, name)}
        >
          <Play size={14} fill="currentColor" strokeWidth={0} />
        </button>
      </div>
    </div>
  );
}
