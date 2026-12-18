import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bustCanonTreeCache,
  type CanonTree,
  canonicalKey,
  findCanonicalSync,
  getAncestorIds,
  getParentChain,
  rawGenreId,
  sqlNorm,
  sqlNormExpression,
  type TreeNode,
  tagMatchKey,
} from "./canonicalize";

function node(over: Partial<TreeNode> & { id: string; name: string }): TreeNode {
  return {
    type: "genre",
    canonical_key: canonicalKey(over.name),
    parents: [],
    sections: ["genres"],
    ...over,
  };
}

function buildTree(nodes: TreeNode[]): CanonTree {
  const byKey = new Map<string, TreeNode>();
  const byId = new Map<string, TreeNode>();
  const nodesByKind = new Map<string, TreeNode[]>();
  const byKindAndKey = new Map<string, Map<string, TreeNode>>();
  for (const n of nodes) {
    if (!byKey.has(n.canonical_key)) byKey.set(n.canonical_key, n);
    byId.set(n.id, n);
    let kindList = nodesByKind.get(n.type);
    if (!kindList) {
      kindList = [];
      nodesByKind.set(n.type, kindList);
    }
    kindList.push(n);
    let kindKeyMap = byKindAndKey.get(n.type);
    if (!kindKeyMap) {
      kindKeyMap = new Map();
      byKindAndKey.set(n.type, kindKeyMap);
    }
    if (!kindKeyMap.has(n.canonical_key)) kindKeyMap.set(n.canonical_key, n);
  }
  return { nodes, byKey, byId, nodesByKind, byKindAndKey };
}

describe("canonicalKey", () => {
  it("lowercases and collapses whitespace", () => {
    expect(canonicalKey("  Hip   Hop  ")).toBe("hip hop");
  });

  it("strips punctuation", () => {
    expect(canonicalKey("Lo-Fi!")).toBe("lofi");
  });

  it("strips diacritics", () => {
    expect(canonicalKey("Sigur Rós")).toBe("sigur ros");
  });

  it("normalizes & to and", () => {
    expect(canonicalKey("R&B")).toBe("r and b");
  });

  it("returns empty string for empty input", () => {
    expect(canonicalKey("")).toBe("");
  });
});

describe("tagMatchKey", () => {
  it("is the canonical key when the tag has Latin letters or digits", () => {
    expect(tagMatchKey("Hip-Hop")).toBe(canonicalKey("Hip-Hop"));
  });

  it("keeps tags with no Latin letters apart instead of collapsing them all to one key", () => {
    expect(tagMatchKey("ロック")).not.toBe(tagMatchKey("!!!"));
    expect(tagMatchKey("ロック")).not.toBe("");
  });

  it("is empty for a blank tag", () => {
    expect(tagMatchKey("   ")).toBe("");
  });
});

describe("sqlNorm", () => {
  it("replaces hyphens and underscores with spaces and lowercases", () => {
    expect(sqlNorm("Post-Rock_Fusion")).toBe("post rock fusion");
  });

  it("trims surrounding whitespace", () => {
    expect(sqlNorm("  Ambient  ")).toBe("ambient");
  });

  it.each(["Électronique", "Post-Rock-", "_Drill", " Ambient\t", "Hip-Hop"])(
    "agrees with the SQL normalization for %j",
    async (raw) => {
      const { createTestDb } = await import("../../../test/sqlite");
      const db = createTestDb();
      const row = db.raw.prepare(`SELECT ${sqlNormExpression("?")} AS norm`).get(raw) as { norm: string };
      expect(sqlNorm(raw)).toBe(row.norm);
    },
  );
});

describe("rawGenreId", () => {
  it("prefixes the canonical key with raw:", () => {
    expect(rawGenreId("Lo-Fi!")).toBe("raw:lofi");
  });

  it("is stable across equivalent inputs", () => {
    expect(rawGenreId("Hip Hop")).toBe(rawGenreId("  hip   hop  "));
  });
});

describe("getParentChain", () => {
  it("walks single-parent chain from root to node's immediate parent", () => {
    const grandparent = node({ id: "gp", name: "Root" });
    const parent = node({ id: "p", name: "Mid", parents: ["gp"] });
    const child = node({ id: "c", name: "Leaf", parents: ["p"] });
    const byId = new Map([
      ["gp", grandparent],
      ["p", parent],
      ["c", child],
    ]);
    expect(getParentChain(child, byId)).toEqual(["Root", "Mid"]);
  });

  it("respects maxDepth", () => {
    const a = node({ id: "a", name: "A" });
    const b = node({ id: "b", name: "B", parents: ["a"] });
    const c = node({ id: "c", name: "C", parents: ["b"] });
    const d = node({ id: "d", name: "D", parents: ["c"] });
    const byId = new Map([
      ["a", a],
      ["b", b],
      ["c", c],
      ["d", d],
    ]);
    expect(getParentChain(d, byId, 2)).toEqual(["B", "C"]);
  });

  it("terminates on a cycle instead of hanging", () => {
    const a = node({ id: "a", name: "A", parents: ["b"] });
    const b = node({ id: "b", name: "B", parents: ["a"] });
    const byId = new Map([
      ["a", a],
      ["b", b],
    ]);
    expect(getParentChain(a, byId)).toEqual(["A", "B"]);
  });

  it("returns empty array for a root node", () => {
    const root = node({ id: "root", name: "Root" });
    expect(getParentChain(root, new Map([["root", root]]))).toEqual([]);
  });

  it("follows only the first parent on a multi-parent node (DAG, not a tree)", () => {
    const primary = node({ id: "primary", name: "Primary Parent" });
    const secondary = node({ id: "secondary", name: "Secondary Parent" });
    const child = node({ id: "child", name: "Child", parents: ["primary", "secondary"] });
    const byId = new Map([
      ["primary", primary],
      ["secondary", secondary],
      ["child", child],
    ]);
    expect(getParentChain(child, byId)).toEqual(["Primary Parent"]);
  });
});

describe("getAncestorIds", () => {
  it("returns the union of ancestors across multiple parents, deduped", () => {
    // Diamond: child -> {p1, p2} -> shared grandparent
    const grandparent = node({ id: "gp", name: "GP" });
    const p1 = node({ id: "p1", name: "P1", parents: ["gp"] });
    const p2 = node({ id: "p2", name: "P2", parents: ["gp"] });
    const child = node({ id: "child", name: "Child", parents: ["p1", "p2"] });
    const byId = new Map([
      ["gp", grandparent],
      ["p1", p1],
      ["p2", p2],
      ["child", child],
    ]);
    const ancestors = getAncestorIds(child, byId);
    expect(ancestors.sort()).toEqual(["gp", "p1", "p2"]);
  });

  it("does not include the node itself", () => {
    const solo = node({ id: "solo", name: "Solo" });
    expect(getAncestorIds(solo, new Map([["solo", solo]]))).toEqual([]);
  });

  it("is cycle-safe", () => {
    const a = node({ id: "a", name: "A", parents: ["b"] });
    const b = node({ id: "b", name: "B", parents: ["a"] });
    const byId = new Map([
      ["a", a],
      ["b", b],
    ]);
    expect(getAncestorIds(a, byId)).toEqual(["b"]);
  });
});

describe("findCanonicalSync", () => {
  it("matches exact canonical_key within the same kind", () => {
    const hipHop = node({ id: "hh", name: "Hip Hop" });
    const tree = buildTree([hipHop]);
    const result = findCanonicalSync("Hip Hop", "genre", tree);
    expect(result).toEqual({ node: hipHop, matchType: "exact" });
  });

  it("falls back to cross-type match when no same-kind node exists", () => {
    const lofi = node({ id: "lofi", name: "Lo-Fi", type: "mood" });
    const tree = buildTree([lofi]);
    const result = findCanonicalSync("Lo-Fi", "genre", tree);
    expect(result).toEqual({ node: lofi, matchType: "cross-type" });
  });

  it("falls back to fuzzy match within Levenshtein distance 2", () => {
    const synthwave = node({ id: "sw", name: "Synthwave" });
    const tree = buildTree([synthwave]);
    const result = findCanonicalSync("Synthwav", "genre", tree);
    expect(result).toEqual({ node: synthwave, matchType: "fuzzy" });
  });

  it("does not fuzzy match short strings", () => {
    const pop = node({ id: "pop", name: "Pop" });
    const tree = buildTree([pop]);
    const result = findCanonicalSync("Pob", "genre", tree);
    expect(result).toEqual({ node: null, matchType: "none" });
  });

  it("does not fuzzy match a tag onto a shorter genre it merely contains", () => {
    const rock = node({ id: "rock", name: "Rock" });
    const tree = buildTree([rock]);
    expect(findCanonicalSync("J-Rock", "genre", tree)).toEqual({ node: null, matchType: "none" });
  });

  it("still fuzzy matches a typo in a long tag", () => {
    const psych = node({ id: "psychedelic", name: "Psychedelic" });
    const tree = buildTree([psych]);
    expect(findCanonicalSync("Pyschedelic", "genre", tree)).toEqual({
      node: psych,
      matchType: "fuzzy",
    });
  });

  it("breaks a fuzzy tie by id rather than by tree order", () => {
    const first = node({ id: "aardvark", name: "Synthwavo" });
    const second = node({ id: "zebra", name: "Synthwavi" });
    expect(findCanonicalSync("Synthwave", "genre", buildTree([first, second]))).toEqual({
      node: first,
      matchType: "fuzzy",
    });
    expect(findCanonicalSync("Synthwave", "genre", buildTree([second, first]))).toEqual({
      node: first,
      matchType: "fuzzy",
    });
  });

  it("returns none when nothing matches", () => {
    const tree = buildTree([node({ id: "x", name: "Completely Unrelated Thing" })]);
    const result = findCanonicalSync("zzz", "genre", tree);
    expect(result).toEqual({ node: null, matchType: "none" });
  });

  it.each([["rnb"], ["r n b"], ["r and b"], ["r'n'b"], ["r.n.b"], ["rhythm and blues"], ["rhythm & blues"]])(
    "resolves alias %s to r&b",
    (raw) => {
      const rnb = node({ id: "rnb", name: "R&B" });
      const tree = buildTree([rnb]);
      expect(findCanonicalSync(raw, "genre", tree)).toEqual({ node: rnb, matchType: "exact" });
    },
  );

  it("does not rewrite an alias substring embedded in a longer word", () => {
    // "rnb" is a whole-word alias; "urban" contains no alias boundary match.
    const tree = buildTree([node({ id: "urban", name: "Urban" })]);
    expect(findCanonicalSync("Urban", "genre", tree)).toEqual({
      node: tree.byId.get("urban"),
      matchType: "exact",
    });
  });

  it("tries the exact node before falling back to the rap/hip-hop alias", () => {
    // "gangsta rap" has its own tree node, so the fallback alias (rap -> hip hop)
    // must never fire and turn it into "gangsta hip hop".
    const gangstaRap = node({ id: "gr", name: "Gangsta Rap" });
    const tree = buildTree([gangstaRap]);
    expect(findCanonicalSync("Gangsta Rap", "genre", tree)).toEqual({
      node: gangstaRap,
      matchType: "exact",
    });
  });

  it("falls back to the rap/hip-hop alias only when the raw term has no direct match", () => {
    const hipHop = node({ id: "hh", name: "Midwest Hip Hop" });
    const tree = buildTree([hipHop]);
    expect(findCanonicalSync("Midwest Rap", "genre", tree)).toEqual({
      node: hipHop,
      matchType: "exact",
    });
  });

  it("matches a tag that is itself a genre before rewriting it as an alias", () => {
    const rhythmAndBlues = node({ id: "rhythm-blues", name: "Rhythm & Blues" });
    const british = node({ id: "british-rhythm-blues", name: "British Rhythm & Blues" });
    const tree = buildTree([rhythmAndBlues, british, node({ id: "contemporary-r-b", name: "Contemporary R&B" })]);
    expect(findCanonicalSync("Rhythm and Blues", "genre", tree)).toEqual({ node: rhythmAndBlues, matchType: "exact" });
    expect(findCanonicalSync("British Rhythm & Blues", "genre", tree)).toEqual({ node: british, matchType: "exact" });
  });

  it.each([
    ["K Pop", "K-Pop"],
    ["Lo Fi", "Lo-fi"],
    ["hip-hop", "Hip Hop"],
  ])("matches %s to %s although only hyphens and spaces differ", (raw, name) => {
    const genre = node({ id: "genre", name });
    const tree = buildTree([genre, node({ id: "pop", name: "Pop" })]);
    expect(findCanonicalSync(raw, "genre", tree).node).toBe(genre);
  });

  it("walks a kind's nodes once, however many tags miss an exact match", () => {
    const tree = buildTree([
      node({ id: "sw", name: "Synthwave" }),
      node({ id: "sg", name: "Shoegaze" }),
      node({ id: "dp", name: "Dream Pop" }),
    ]);
    const genres = tree.nodesByKind.get("genre") ?? [];
    let nodeReads = 0;
    const countedGenres = new Proxy(genres, {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) nodeReads++;
        return Reflect.get(target, property, receiver);
      },
    });
    tree.nodesByKind.set("genre", countedGenres);

    expect(findCanonicalSync("Synthwav", "genre", tree).node?.id).toBe("sw");
    expect(findCanonicalSync("seen live", "genre", tree).node).toBeNull();
    expect(findCanonicalSync("seen live", "genre", tree).node).toBeNull();
    expect(findCanonicalSync("Shoegazer", "genre", tree).node?.id).toBe("sg");

    expect(nodeReads).toBe(genres.length);
  });

  it("breaks a spacing tie by id rather than by tree order", () => {
    const spaced = node({ id: "hyper-techno", name: "Hyper Techno" });
    const joined = node({ id: "hypertechno", name: "Hypertechno" });
    expect(findCanonicalSync("Hy Pertechno", "genre", buildTree([joined, spaced])).node).toBe(spaced);
    expect(findCanonicalSync("Hy Pertechno", "genre", buildTree([spaced, joined])).node).toBe(spaced);
  });
});

describe("bustCanonTreeCache", () => {
  beforeEach(() => {
    vi.resetModules();
    bustCanonTreeCache();
  });

  it("forces the next getCanonTree call to re-read from the db", async () => {
    const select = vi.fn(async () => [] as unknown[]);
    vi.doMock("../../../db", () => ({ getDb: async () => ({ select }) }));
    const { getCanonTree: freshGetCanonTree, bustCanonTreeCache: freshBust } = await import("./canonicalize");

    await freshGetCanonTree();
    await freshGetCanonTree();
    expect(select).toHaveBeenCalledTimes(1);

    freshBust();
    await freshGetCanonTree();
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("does not keep a tree read that was in flight when the cache was busted", async () => {
    const userNode = { id: "u1", name: "Brand New Genre", type: "genre", canonical_key: "", parent_ids: "[]" };
    let releaseFirstRead: (rows: unknown[]) => void = () => {};
    const select = vi
      .fn<() => Promise<unknown[]>>()
      .mockImplementationOnce(() => new Promise((resolve) => (releaseFirstRead = resolve)))
      .mockImplementation(async () => [userNode]);
    vi.doMock("../../../db", () => ({ getDb: async () => ({ select }) }));
    const { getCanonTree: freshGetCanonTree, bustCanonTreeCache: freshBust } = await import("./canonicalize");

    const staleRead = freshGetCanonTree();
    await vi.waitFor(() => expect(select).toHaveBeenCalledTimes(1));
    freshBust();
    releaseFirstRead([]);
    await staleRead;

    const tree = await freshGetCanonTree();
    expect(tree.byId.get("u1")?.name).toBe("Brand New Genre");
  });
});

describe("getCanonTree (bundled data smoke)", () => {
  it("loads the real bundled tree without a db round trip failing the whole app", async () => {
    // Smoke-level only: assert the bundled tree is non-empty and self-consistent,
    // not exhaustive correctness of canon-tree.json's contents.
    vi.resetModules();
    vi.doMock("../../../db", () => ({ getDb: async () => ({ select: async () => [] }) }));
    const { getCanonTree: freshGetCanonTree } = await import("./canonicalize");
    const tree = await freshGetCanonTree();
    expect(tree.nodes.length).toBeGreaterThan(0);
    for (const n of tree.nodes) {
      expect(tree.byId.get(n.id)).toBe(n);
    }
  });
});

describe("getCanonTree (user nodes)", () => {
  async function treeWithUserRows(rows: unknown[]) {
    vi.resetModules();
    vi.doMock("../../../db", () => ({ getDb: async () => ({ select: async () => rows }) }));
    const { getCanonTree: freshGetCanonTree } = await import("./canonicalize");
    return freshGetCanonTree();
  }

  it("files each user node under its type's section", async () => {
    const tree = await treeWithUserRows([
      { id: "u-genre", name: "User Genre", type: "genre", canonical_key: "", parent_ids: "[]" },
      { id: "u-desc", name: "User Descriptor", type: "descriptor", canonical_key: "", parent_ids: "[]" },
      { id: "u-scene", name: "User Scene", type: "scenes-and-movements", canonical_key: "", parent_ids: "[]" },
      { id: "u-other", name: "User Other", type: "mood", canonical_key: "", parent_ids: "[]" },
    ]);
    expect(["u-genre", "u-desc", "u-scene", "u-other"].map((id) => tree.byId.get(id)?.sections)).toEqual([
      ["genres"],
      ["descriptors"],
      ["scenes-and-movements"],
      [],
    ]);
  });

  it("reads a user node with unreadable parents as a root instead of failing the whole tree", async () => {
    const tree = await treeWithUserRows([
      { id: "u-bad-json", name: "Bad Json", type: "genre", canonical_key: "", parent_ids: "{not json" },
      { id: "u-not-list", name: "Not A List", type: "genre", canonical_key: "", parent_ids: '{"a":1}' },
      { id: "u-mixed", name: "Mixed", type: "genre", canonical_key: "", parent_ids: '["rock", 7]' },
      { id: "u-ok", name: "Fine", type: "genre", canonical_key: "", parent_ids: '["rock"]' },
    ]);
    expect(["u-bad-json", "u-not-list", "u-mixed", "u-ok"].map((id) => tree.byId.get(id)?.parents)).toEqual([
      [],
      [],
      [],
      ["rock"],
    ]);
  });
});
