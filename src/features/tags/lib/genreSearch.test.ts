import { describe, expect, it } from "vitest";
import { canonicalKey, type TreeNode } from "./canonicalize";
import { rankGenreNodes } from "./genreSearch";

function genre(id: string, name: string): TreeNode {
  return { id, name, type: "genre", canonical_key: canonicalKey(name), parents: [], sections: ["genres"] };
}

const nodes = [
  genre("alternative-rock", "Alternative Rock"),
  genre("rock-and-roll", "Rock and Roll"),
  genre("rock", "Rock"),
  genre("nwobhm", "New Wave of British Heavy Metal"),
  genre("rnb", "R&B"),
  genre("mpb", "Música popular brasileira"),
];

const names = (found: TreeNode[]) => found.map((node) => node.name);

describe("rankGenreNodes", () => {
  it("ranks the exact name, then names starting with the text, then names containing it", () => {
    expect(names(rankGenreNodes(nodes, " Rock ", 10))).toEqual(["Rock", "Rock and Roll", "Alternative Rock"]);
  });

  it("keeps tree order within a rank and stops at the limit", () => {
    expect(names(rankGenreNodes(nodes, "ro", 1))).toEqual(["Rock and Roll"]);
  });

  it("matches through aliases, accents and initials", () => {
    expect(names(rankGenreNodes(nodes, "rnb", 10))).toEqual(["R&B"]);
    expect(names(rankGenreNodes(nodes, "musica", 10))).toEqual(["Música popular brasileira"]);
    expect(names(rankGenreNodes(nodes, "nwobhm", 10))).toEqual(["New Wave of British Heavy Metal"]);
    expect(names(rankGenreNodes(nodes, "nwo", 10))).toEqual(["New Wave of British Heavy Metal"]);
  });

  it("suggests nothing for blank text", () => {
    expect(rankGenreNodes(nodes, "  ", 10)).toEqual([]);
  });
});
