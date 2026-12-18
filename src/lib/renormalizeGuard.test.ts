// Repo-wide guard for known-issues: "a writer of tag inputs runs `renormalizeAlbum`". A bare
// `normalizeAlbum` joins a run already in flight, which may have read before the write, so the
// new input is missing until a later stale-triggered run. Only callers that write nothing may join.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_DIR = fileURLToPath(new URL("..", import.meta.url));

const JOINING_READERS = new Set([
  "features/tags/lib/tagNormalize.ts",
  "features/tags/hooks/useNormalizeAlbum.ts",
  "features/tags/hooks/useBackgroundNormalizer.ts",
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

describe("renormalize guard", () => {
  it("has every caller that wrote an input run renormalizeAlbum", () => {
    const offenders = sourceFiles(SRC_DIR)
      .map((file) => relative(SRC_DIR, file))
      .filter((file) => !JOINING_READERS.has(file))
      .filter((file) => /(?<![\w.])normalizeAlbum\(/.test(readFileSync(join(SRC_DIR, file), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("still sees a bare call", () => {
    expect(/(?<![\w.])normalizeAlbum\(/.test("  await normalizeAlbum(albumId);")).toBe(true);
    expect(/(?<![\w.])normalizeAlbum\(/.test("  await renormalizeAlbum(albumId);")).toBe(false);
  });
});
