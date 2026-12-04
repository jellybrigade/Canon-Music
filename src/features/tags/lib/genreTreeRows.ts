import type { NodeSection, TreeNode } from "./canonicalize";

export interface GenreTreeRow {
  /** The path from the root, so a genre with two parents is two rows that open on their own. */
  key: string;
  id: string;
  depth: number;
  hasChildren: boolean;
  isExpanded: boolean;
}

export type GenreSearchScope = NodeSection | "all";

const SECTION_ORDER: NodeSection[] = ["genres", "descriptors", "scenes-and-movements"];
const KEY_SEPARATOR = "\n";

export function genreRowKey(parentKey: string | null, id: string): string {
  return parentKey === null ? id : `${parentKey}${KEY_SEPARATOR}${id}`;
}

export function rootIdOfKey(key: string): string {
  const end = key.indexOf(KEY_SEPARATOR);
  return end === -1 ? key : key.slice(0, end);
}

interface WalkOptions {
  rootIds: readonly string[];
  childrenById: ReadonlyMap<string, readonly string[]>;
  isExpanded: (key: string, id: string) => boolean;
  shownChildren: (id: string, children: readonly string[]) => readonly string[];
}

function walk({ rootIds, childrenById, isExpanded, shownChildren }: WalkOptions): GenreTreeRow[] {
  const rows: GenreTreeRow[] = [];
  const visit = (id: string, parentKey: string | null, depth: number, onPath: ReadonlySet<string>) => {
    const key = genreRowKey(parentKey, id);
    const children = (childrenById.get(id) ?? []).filter((child) => !onPath.has(child));
    const expanded = children.length > 0 && isExpanded(key, id);
    rows.push({ key, id, depth, hasChildren: children.length > 0, isExpanded: expanded });
    if (!expanded) return;
    const path = new Set(onPath).add(id);
    for (const child of shownChildren(id, children)) visit(child, key, depth + 1, path);
  };
  for (const id of rootIds) visit(id, null, 0, new Set());
  return rows;
}

export function flattenGenreTree(options: {
  rootIds: readonly string[];
  childrenById: ReadonlyMap<string, readonly string[]>;
  expandedKeys: ReadonlySet<string>;
}): GenreTreeRow[] {
  return walk({
    rootIds: options.rootIds,
    childrenById: options.childrenById,
    isExpanded: (key) => options.expandedKeys.has(key),
    shownChildren: (_id, children) => children,
  });
}

/** The key of every row that can open, at every depth: what Expand all opens. */
export function expandableGenreKeys(
  rootIds: readonly string[],
  childrenById: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const rows = walk({ rootIds, childrenById, isExpanded: () => true, shownChildren: (_id, children) => children });
  return new Set(rows.filter((row) => row.hasChildren).map((row) => row.key));
}

/**
 * Every genre whose name holds the query, under its ancestors. Ancestors start open down to
 * the matches, showing only the branches that lead to one; a toggled key flips that.
 */
export function searchGenreTree(options: {
  nodeById: ReadonlyMap<string, TreeNode>;
  childrenById: ReadonlyMap<string, readonly string[]>;
  rootsBySection: Readonly<Record<NodeSection, readonly string[]>>;
  query: string;
  scope: GenreSearchScope;
  toggledKeys: ReadonlySet<string>;
}): GenreTreeRow[] {
  const { nodeById, childrenById, rootsBySection, scope, toggledKeys } = options;
  const query = options.query.toLowerCase();
  const sections = scope === "all" ? SECTION_ORDER : [scope];

  const leadsToMatch = new Set<string>();
  const relevant = new Set<string>();
  for (const node of nodeById.values()) {
    if (!node.name.toLowerCase().includes(query)) continue;
    if (!node.sections.some((section) => sections.includes(section))) continue;
    relevant.add(node.id);
    const queue = [...node.parents];
    while (queue.length > 0) {
      const parentId = queue.pop();
      if (parentId === undefined || leadsToMatch.has(parentId)) continue;
      const parent = nodeById.get(parentId);
      if (!parent) continue;
      leadsToMatch.add(parentId);
      relevant.add(parentId);
      queue.push(...parent.parents);
    }
  }
  if (relevant.size === 0) return [];

  const rootIds = [...new Set(sections.flatMap((section) => rootsBySection[section] ?? []))].filter((id) =>
    relevant.has(id),
  );
  return walk({
    rootIds,
    childrenById,
    isExpanded: (key, id) => leadsToMatch.has(id) !== toggledKeys.has(key),
    shownChildren: (id, children) => (leadsToMatch.has(id) ? children.filter((c) => relevant.has(c)) : children),
  });
}

export type TreeKeyAction = { focus: string } | { toggle: string } | null;

/** What a key press on the row at `index` does, following the tree view keyboard pattern. */
export function treeKeyAction(rows: readonly GenreTreeRow[], index: number, key: string): TreeKeyAction {
  const row = rows[index];
  if (!row) return null;
  const focusAt = (i: number): TreeKeyAction => {
    const target = rows[i];
    return target && i !== index ? { focus: target.key } : null;
  };
  switch (key) {
    case "ArrowDown":
      return focusAt(index + 1);
    case "ArrowUp":
      return focusAt(index - 1);
    case "Home":
      return focusAt(0);
    case "End":
      return focusAt(rows.length - 1);
    case "ArrowRight":
      if (!row.hasChildren) return null;
      return row.isExpanded ? focusAt(index + 1) : { toggle: row.key };
    case "ArrowLeft": {
      if (row.isExpanded) return { toggle: row.key };
      for (let i = index - 1; i >= 0; i--) {
        if ((rows[i]?.depth ?? 0) < row.depth) return focusAt(i);
      }
      return null;
    }
    case "Enter":
    case " ":
      return row.hasChildren ? { toggle: row.key } : null;
    default:
      return null;
  }
}
