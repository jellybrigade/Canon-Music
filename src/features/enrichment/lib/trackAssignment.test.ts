import { describe, expect, it } from "vitest";
import { assignMinCost } from "./trackAssignment";

const total = (costs: number[][], pairs: Array<[number, number]>) => pairs.reduce((s, [r, c]) => s + costs[r]![c]!, 0);

describe("assignMinCost", () => {
  it("finds the cheapest pairing where picking each row's best greedily does not", () => {
    // Greedy takes row 0 -> col 0 (cost 1), leaving row 1 -> col 1 (cost 10): 11. Best is 2 + 2 = 4.
    const costs = [
      [1, 2],
      [2, 10],
    ];
    const pairs = assignMinCost(costs);
    expect(total(costs, pairs)).toBe(4);
    expect(pairs).toEqual([
      [0, 1],
      [1, 0],
    ]);
  });

  it("pairs every row when there are more columns, leaving the extra columns out", () => {
    const costs = [
      [9, 0, 9],
      [9, 9, 0],
    ];
    expect(assignMinCost(costs)).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });

  it("pairs every column when there are more rows", () => {
    const costs = [[5], [0], [5]];
    expect(assignMinCost(costs)).toEqual([[1, 0]]);
  });

  it("returns nothing for an empty side", () => {
    expect(assignMinCost([])).toEqual([]);
    expect(assignMinCost([[], []])).toEqual([]);
  });

  it("matches a shuffled 100-track album back to its order", () => {
    const size = 100;
    const shuffled = Array.from({ length: size }, (_, i) => (i * 37) % size);
    const costs = shuffled.map((target) => Array.from({ length: size }, (_, col) => (col === target ? 0 : 1)));
    const pairs = assignMinCost(costs);
    expect(total(costs, pairs)).toBe(0);
    expect(pairs).toHaveLength(size);
  });
});
