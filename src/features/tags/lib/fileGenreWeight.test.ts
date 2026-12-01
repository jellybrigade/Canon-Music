import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { fileGenreWeight, tagWeightSql } from "./fileGenreWeight";

describe("fileGenreWeight", () => {
  it("gives the first file genre full weight and each later one three quarters of the one before", () => {
    expect([0, 1, 2, 3, 4].map(fileGenreWeight)).toEqual([1, 0.75, 0.5625, 0.421875, 0.31640625]);
  });

  it("counts a row with no known position at full weight", () => {
    expect(fileGenreWeight(null)).toBe(1);
  });
});

describe("tagWeightSql", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE track_tags (source TEXT NOT NULL, position INTEGER)");

  function weightOf(source: string, position: number | null): number {
    db.exec("DELETE FROM track_tags");
    db.prepare("INSERT INTO track_tags (source, position) VALUES (?, ?)").run(source, position);
    return (db.prepare(`SELECT ${tagWeightSql("tt")} AS weight FROM track_tags tt`).get() as { weight: number }).weight;
  }

  it("matches fileGenreWeight for every file position, including far past the usual list", () => {
    for (const position of [0, 1, 2, 5, 9, 15, 40]) {
      expect(weightOf("server", position)).toBeCloseTo(fileGenreWeight(position), 12);
    }
  });

  it("weighs other sources and unpositioned file rows at full weight", () => {
    expect(weightOf("lastfm", 3)).toBe(1);
    expect(weightOf("server", null)).toBe(1);
  });
});
