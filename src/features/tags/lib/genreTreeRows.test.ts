import { describe, expect, it } from "vitest";
import type { NodeSection, TreeNode } from "./canonicalize";
import {
  expandableGenreKeys,
  flattenGenreTree,
  type GenreTreeRow,
  genreRowKey,
  searchGenreTree,
  treeKeyAction,
} from "./genreTreeRows";

function node(id: string, parents: string[] = [], sections: NodeSection[] = ["genres"]): TreeNode {
  return { id, name: id, type: "genre", canonical_key: id, parents, sections };
}

function treeOf(nodes: TreeNode[]) {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const childrenById = new Map<string, string[]>();
  for (const n of nodes) {
    for (const parent of n.parents) childrenById.set(parent, [...(childrenById.get(parent) ?? []), n.id]);
  }
  const rootsOf = (section: NodeSection) =>
    nodes.filter((n) => n.sections.includes(section) && n.parents.length === 0).map((n) => n.id);
  return {
    nodeById,
    childrenById,
    rootsBySection: {
      genres: rootsOf("genres"),
      descriptors: rootsOf("descriptors"),
      "scenes-and-movements": rootsOf("scenes-and-movements"),
    },
  };
}

const summary = (rows: GenreTreeRow[]) => rows.map((r) => `${"  ".repeat(r.depth)}${r.id}${r.isExpanded ? "-" : ""}`);

const rock = node("rock");
const punk = node("punk", ["rock"]);
const shoegaze = node("shoegaze", ["rock", "pop"]);
const pop = node("pop");
const hardcore = node("hardcore", ["punk"]);

describe("flattenGenreTree", () => {
  const tree = treeOf([rock, punk, shoegaze, pop, hardcore]);

  it("shows only roots while nothing is expanded", () => {
    const rows = flattenGenreTree({
      rootIds: ["pop", "rock"],
      childrenById: tree.childrenById,
      expandedKeys: new Set(),
    });
    expect(summary(rows)).toEqual(["pop", "rock"]);
    expect(rows.map((r) => r.hasChildren)).toEqual([true, true]);
  });

  it("lists an expanded genre's children under it, one level deeper", () => {
    const rows = flattenGenreTree({
      rootIds: ["pop", "rock"],
      childrenById: tree.childrenById,
      expandedKeys: new Set([genreRowKey(null, "rock")]),
    });
    expect(summary(rows)).toEqual(["pop", "rock-", "  punk", "  shoegaze"]);
  });

  it("shows a genre with two parents under both, each expanding on its own", () => {
    const rows = flattenGenreTree({
      rootIds: ["pop", "rock"],
      childrenById: tree.childrenById,
      expandedKeys: new Set([genreRowKey(null, "pop"), genreRowKey(null, "rock")]),
    });
    expect(summary(rows)).toEqual(["pop-", "  shoegaze", "rock-", "  punk", "  shoegaze"]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });

  it("stops at a genre already on its own path", () => {
    const loop = treeOf([node("a", ["b"]), node("b", ["a"])]);
    const keyA = genreRowKey(null, "a");
    const keyB = genreRowKey(keyA, "b");
    const rows = flattenGenreTree({
      rootIds: ["a"],
      childrenById: loop.childrenById,
      expandedKeys: new Set([keyA, keyB, genreRowKey(keyB, "a")]),
    });
    expect(summary(rows)).toEqual(["a-", "  b"]);
    expect(rows[1]?.hasChildren).toBe(false);
  });
});

describe("expandableGenreKeys", () => {
  it("names every row that has children, at every depth and under every parent", () => {
    const tree = treeOf([rock, punk, shoegaze, pop, hardcore]);
    const keys = expandableGenreKeys(["pop", "rock"], tree.childrenById);
    expect([...keys]).toEqual(["pop", "rock", genreRowKey(genreRowKey(null, "rock"), "punk")]);
    const rows = flattenGenreTree({ rootIds: ["pop", "rock"], childrenById: tree.childrenById, expandedKeys: keys });
    expect(summary(rows)).toEqual(["pop-", "  shoegaze", "rock-", "  punk-", "    hardcore", "  shoegaze"]);
  });
});

describe("searchGenreTree", () => {
  const descriptorTree = [node("calm", [], ["descriptors"]), node("calm-pop", ["calm"], ["descriptors"])];
  const tree = treeOf([rock, punk, shoegaze, pop, hardcore, ...descriptorTree]);

  it("shows each match under its ancestors, opened down to it", () => {
    const rows = searchGenreTree({ ...tree, query: "hard", scope: "all", toggledKeys: new Set() });
    expect(summary(rows)).toEqual(["rock-", "  punk-", "    hardcore"]);
  });

  it("matches without regard to case", () => {
    const rows = searchGenreTree({ ...tree, query: "HARD", scope: "all", toggledKeys: new Set() });
    expect(rows.map((r) => r.id)).toContain("hardcore");
  });

  it("leaves a match's own children closed until it is toggled open", () => {
    const closed = searchGenreTree({ ...tree, query: "punk", scope: "all", toggledKeys: new Set() });
    expect(summary(closed)).toEqual(["rock-", "  punk"]);

    const punkKey = genreRowKey(genreRowKey(null, "rock"), "punk");
    const open = searchGenreTree({ ...tree, query: "punk", scope: "all", toggledKeys: new Set([punkKey]) });
    expect(summary(open)).toEqual(["rock-", "  punk-", "    hardcore"]);
  });

  it("collapses an ancestor opened for a match once toggled", () => {
    const rows = searchGenreTree({
      ...tree,
      query: "hard",
      scope: "all",
      toggledKeys: new Set([genreRowKey(null, "rock")]),
    });
    expect(summary(rows)).toEqual(["rock"]);
  });

  it("searches every section by default and one section when scoped to it", () => {
    const everywhere = searchGenreTree({ ...tree, query: "pop", scope: "all", toggledKeys: new Set() });
    expect(everywhere.filter((r) => r.depth === 0).map((r) => r.id)).toEqual(["pop", "calm"]);

    const descriptorsOnly = searchGenreTree({ ...tree, query: "pop", scope: "descriptors", toggledKeys: new Set() });
    expect(summary(descriptorsOnly)).toEqual(["calm-", "  calm-pop"]);
  });

  it("returns nothing when no genre matches", () => {
    expect(searchGenreTree({ ...tree, query: "polka", scope: "all", toggledKeys: new Set() })).toEqual([]);
  });
});

describe("treeKeyAction", () => {
  const rows: GenreTreeRow[] = [
    { key: "pop", id: "pop", depth: 0, hasChildren: true, isExpanded: false },
    { key: "rock", id: "rock", depth: 0, hasChildren: true, isExpanded: true },
    { key: "rock\npunk", id: "punk", depth: 1, hasChildren: false, isExpanded: false },
  ];

  it("moves focus up and down, and to either end", () => {
    expect(treeKeyAction(rows, 0, "ArrowDown")).toEqual({ focus: "rock" });
    expect(treeKeyAction(rows, 2, "ArrowDown")).toBeNull();
    expect(treeKeyAction(rows, 1, "ArrowUp")).toEqual({ focus: "pop" });
    expect(treeKeyAction(rows, 0, "ArrowUp")).toBeNull();
    expect(treeKeyAction(rows, 1, "Home")).toEqual({ focus: "pop" });
    expect(treeKeyAction(rows, 0, "End")).toEqual({ focus: "rock\npunk" });
  });

  it("opens a closed genre with Right, then steps into its first child", () => {
    expect(treeKeyAction(rows, 0, "ArrowRight")).toEqual({ toggle: "pop" });
    expect(treeKeyAction(rows, 1, "ArrowRight")).toEqual({ focus: "rock\npunk" });
    expect(treeKeyAction(rows, 2, "ArrowRight")).toBeNull();
  });

  it("closes an open genre with Left, else steps out to its parent", () => {
    expect(treeKeyAction(rows, 1, "ArrowLeft")).toEqual({ toggle: "rock" });
    expect(treeKeyAction(rows, 2, "ArrowLeft")).toEqual({ focus: "rock" });
    expect(treeKeyAction(rows, 0, "ArrowLeft")).toBeNull();
  });

  it("toggles with Enter and Space only where there is something to open", () => {
    expect(treeKeyAction(rows, 1, "Enter")).toEqual({ toggle: "rock" });
    expect(treeKeyAction(rows, 0, " ")).toEqual({ toggle: "pop" });
    expect(treeKeyAction(rows, 2, "Enter")).toBeNull();
  });
});
