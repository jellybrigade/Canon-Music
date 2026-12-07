// Guard for AGENTS.md "Docs": known-issues.md is loaded into every session, so its size is a
// budget. One short line per lesson; detail belongs in the code, its test or the commit.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MAX_LINES = 99;
const MAX_LINE_CHARS = 220;

const knownIssues = readFileSync(fileURLToPath(new URL("../../docs/known-issues.md", import.meta.url)), "utf-8");
const lines = knownIssues.trimEnd().split("\n");

describe("docs/known-issues.md shape", () => {
  it("stays under 100 lines", () => {
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
  });

  it("keeps every line within the character cap", () => {
    const tooLong = lines
      .map((line, index) => ({ number: index + 1, length: line.length }))
      .filter((line) => line.length > MAX_LINE_CHARS);
    expect(tooLong).toEqual([]);
  });
});
