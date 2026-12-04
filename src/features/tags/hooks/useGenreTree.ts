import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { getDb } from "../../../db";
import { QK } from "../../../lib/queryKeys";
import type { NodeSection, TreeNode } from "../lib/canonicalize";
import { getCanonTree } from "../lib/canonicalize";

export interface GenreTreeData {
  nodeById: Map<string, TreeNode>;
  childrenById: Map<string, string[]>;
  countById: Map<string, number>;
  // Per section: node ids with no parent that both has albums and is listed in that section
  rootsBySection: Record<NodeSection, string[]>;
}

interface GenreTreeRead {
  liveNodes: TreeNode[];
  counts: [string, number][];
}

const byName = (a: TreeNode, b: TreeNode) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

export function sectionRoots(liveNodes: TreeNode[]): Record<NodeSection, string[]> {
  const sectionsById = new Map(liveNodes.map((n) => [n.id, n.sections]));
  const sorted = [...liveNodes].sort(byName);
  const rootsOf = (section: NodeSection) =>
    sorted
      .filter((n) => n.sections.includes(section) && n.parents.every((p) => !sectionsById.get(p)?.includes(section)))
      .map((n) => n.id);
  return {
    genres: rootsOf("genres"),
    descriptors: rootsOf("descriptors"),
    "scenes-and-movements": rootsOf("scenes-and-movements"),
  };
}

// Plain arrays only: React Query's structural sharing mangles a Map returned from a queryFn.
async function readGenreTree(serverId: string): Promise<GenreTreeRead> {
  const [tree, db] = await Promise.all([getCanonTree(), getDb()]);
  const counts = await db.select<{ canonical_id: string; album_count: number }[]>(
    `SELECT ag.canonical_id, COUNT(DISTINCT ag.album_id) AS album_count
     FROM album_genres ag
     JOIN albums a ON a.id = ag.album_id
     WHERE a.server_id = ?
     GROUP BY ag.canonical_id`,
    [serverId],
  );
  const counted = new Set(counts.filter((row) => row.album_count > 0).map((row) => row.canonical_id));
  return {
    liveNodes: tree.nodes.filter((n) => counted.has(n.id)),
    counts: counts.map((row) => [row.canonical_id, row.album_count]),
  };
}

export function buildGenreTreeData({ liveNodes, counts }: GenreTreeRead): GenreTreeData {
  const nodeById = new Map(liveNodes.map((n) => [n.id, n]));
  const childrenById = new Map<string, string[]>();
  for (const n of liveNodes) {
    for (const parentId of n.parents) {
      if (!nodeById.has(parentId)) continue;
      const list = childrenById.get(parentId) ?? [];
      if (!list.includes(n.id)) list.push(n.id);
      childrenById.set(parentId, list);
    }
  }
  for (const children of childrenById.values()) {
    children.sort((a, b) => {
      const nodeA = nodeById.get(a);
      const nodeB = nodeById.get(b);
      return nodeA && nodeB ? byName(nodeA, nodeB) : 0;
    });
  }
  return { nodeById, childrenById, countById: new Map(counts), rootsBySection: sectionRoots(liveNodes) };
}

/** The active server's genre tree with album counts, read again on every visit. */
export function useGenreTree(serverId: string | undefined): {
  data: GenreTreeData | null;
  error: string | null;
  retry: () => void;
} {
  const query = useQuery({
    queryKey: QK.genreTree(serverId ?? ""),
    queryFn: () => readGenreTree(serverId ?? ""),
    enabled: serverId !== undefined,
    staleTime: 0,
  });
  const { data: read, error, refetch } = query;
  const data = useMemo(() => (read ? buildGenreTreeData(read) : null), [read]);
  return {
    data,
    // A failed re-read keeps the tree already on screen.
    error: error && !data ? error.message : null,
    retry: () => void refetch(),
  };
}
