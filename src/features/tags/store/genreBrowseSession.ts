import { create } from "zustand";
import type { NodeSection } from "../lib/canonicalize";

interface GenreBrowseSessionState {
  section: NodeSection;
  /** Row keys (root-to-row paths) of open genres; kept for the session, not across restarts. */
  expandedKeys: ReadonlySet<string>;
  setSection: (section: NodeSection) => void;
  toggleExpanded: (key: string) => void;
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
}));
