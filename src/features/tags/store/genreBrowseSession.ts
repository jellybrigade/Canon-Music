import { create } from "zustand";
import type { NodeSection } from "../lib/canonicalize";
import { rootIdOfKey } from "../lib/genreTreeRows";

interface GenreBrowseSessionState {
  section: NodeSection;
  /** Row keys (root-to-row paths) of open genres; kept for the session, not across restarts. */
  expandedKeys: ReadonlySet<string>;
  setSection: (section: NodeSection) => void;
  toggleExpanded: (key: string) => void;
  collapseUnder: (rootIds: readonly string[]) => void;
  expandKeys: (keys: Iterable<string>) => void;
}

export const useGenreBrowseSessionStore = create<GenreBrowseSessionState>((set) => ({
  section: "genres",
  expandedKeys: new Set(),
  setSection: (section) => set({ section }),
  toggleExpanded: (key) =>
    set((state) => {
      const expandedKeys = new Set(state.expandedKeys);
      if (!expandedKeys.delete(key)) expandedKeys.add(key);
      return { expandedKeys };
    }),
  expandKeys: (keys) => set((state) => ({ expandedKeys: new Set([...state.expandedKeys, ...keys]) })),
  collapseUnder: (rootIds) =>
    set((state) => {
      const roots = new Set(rootIds);
      return { expandedKeys: new Set([...state.expandedKeys].filter((key) => !roots.has(rootIdOfKey(key)))) };
    }),
}));
