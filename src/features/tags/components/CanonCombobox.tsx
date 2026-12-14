import { Plus } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useClickOutside } from "../../../ui/useClickOutside";
import type { TreeNode } from "../lib/canonicalize";
import { rankGenreNodes } from "../lib/genreSearch";

export interface ComboboxProps {
  treeNodes: TreeNode[];
  currentId: string | null;
  onSelect: (id: string) => void;
  onClear: () => void;
  onCreateNode?: (name: string) => void;
}

const MAX_MATCHES = 10;

export function CanonCombobox({ treeNodes, currentId, onSelect, onClear, onCreateNode }: ComboboxProps) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [dropdownStyle, setDropdownStyle] = useState<React.CSSProperties>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const currentName = useMemo(() => treeNodes.find((n) => n.id === currentId)?.name ?? null, [treeNodes, currentId]);

  const matches = useMemo(() => rankGenreNodes(treeNodes, query, MAX_MATCHES), [treeNodes, query]);

  const canCreate =
    onCreateNode &&
    query.trim().length > 0 &&
    !treeNodes.some((n) => n.name.toLowerCase() === query.trim().toLowerCase());

  function openDropdown() {
    if (inputRef.current) {
      const rect = inputRef.current.getBoundingClientRect();
      setDropdownStyle({
        position: "fixed",
        top: rect.bottom + 2,
        left: rect.left,
        width: Math.max(rect.width, 220),
        zIndex: 9999,
      });
    }
    setOpen(true);
  }

  useClickOutside(
    [wrapRef, dropdownRef],
    () => {
      setOpen(false);
      setQuery("");
    },
    open,
  );

  if (currentId && currentName) {
    return (
      <div className="tags-mapped">
        <span className="tags-mapped-name">{currentName}</span>
        <button className="tags-clear-btn" onClick={onClear} title="Remove mapping">
          ×
        </button>
      </div>
    );
  }

  const showDropdown = open && (matches.length > 0 || canCreate);

  return (
    <div className="tags-combobox" ref={wrapRef}>
      <input
        ref={inputRef}
        className="tags-combobox-input"
        placeholder="Map to genre…"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          openDropdown();
        }}
        onFocus={openDropdown}
      />
      {showDropdown &&
        createPortal(
          <div ref={dropdownRef} className="tags-combobox-dropdown" style={dropdownStyle}>
            {matches.map((n) => (
              <button
                key={n.id}
                className="tags-combobox-option"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelect(n.id);
                  setQuery("");
                  setOpen(false);
                }}
              >
                <span className="tags-option-name">{n.name}</span>
                <span className="tags-option-section">{n.sections.join(", ") || n.type}</span>
              </button>
            ))}
            {canCreate && (
              <button
                className="tags-combobox-option tags-combobox-create"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onCreateNode!(query.trim());
                  setQuery("");
                  setOpen(false);
                }}
              >
                <Plus size={12} />
                <span className="tags-option-name">Create "{query.trim()}"</span>
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
