import { applyAliases, canonicalKey, type TreeNode } from "./canonicalize";

const MatchRank = {
  None: 0,
  InitialsPrefix: 1,
  KeyContains: 2,
  NameContains: 3,
  Prefix: 4,
  Exact: 5,
} as const;
type MatchRank = (typeof MatchRank)[keyof typeof MatchRank];

function initials(name: string): string {
  return name
    .split(/[\s\-_/]+/)
    .map((word) => word[0] ?? "")
    .join("")
    .toLowerCase();
}

/**
 * Typed text against a node: its name as written, or its key, which drops accents and
 * punctuation and takes the usual aliases ("rnb" finds R&B).
 */
function matchRank(node: TreeNode, text: string, keys: string[]): MatchRank {
  const name = node.name.toLowerCase();
  const key = node.canonical_key;
  if (name === text || keys.includes(key)) return MatchRank.Exact;
  if (name.startsWith(text) || keys.some((k) => key.startsWith(k))) return MatchRank.Prefix;
  if (name.includes(text)) return MatchRank.NameContains;
  if (keys.some((k) => key.includes(k)) || initials(name) === text) return MatchRank.KeyContains;
  if (text.length >= 2 && initials(name).startsWith(text)) return MatchRank.InitialsPrefix;
  return MatchRank.None;
}

/** Exact names first, then names starting with the text, then names containing it; tree order within a rank. */
export function rankGenreNodes(nodes: TreeNode[], query: string, limit: number): TreeNode[] {
  const text = query.trim().toLowerCase();
  if (!text) return [];
  const keys = [...new Set([canonicalKey(text), canonicalKey(applyAliases(text))])].filter(Boolean);
  return nodes
    .map((node) => ({ node, rank: matchRank(node, text, keys) }))
    .filter(({ rank }) => rank !== MatchRank.None)
    .sort((left, right) => right.rank - left.rank)
    .slice(0, limit)
    .map(({ node }) => node);
}
