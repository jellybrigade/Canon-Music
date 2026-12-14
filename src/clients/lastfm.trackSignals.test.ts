import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/keychain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/keychain")>()),
  keychain: { get: vi.fn() },
}));
vi.mock("../db", () => ({
  getDb: vi.fn(async () => ({ select: async () => [], execute: async () => undefined })),
}));
vi.mock("../db/radioSignalCache", () => ({
  readSignalCache: vi.fn(async () => null),
  writeSignalCache: vi.fn(async () => undefined),
}));
vi.mock("../features/tags/lib/canonicalize", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../features/tags/lib/canonicalize")>()),
  getCanonTree: vi.fn(),
}));

import { type CanonTree, getCanonTree, type TreeNode } from "../features/tags/lib/canonicalize";
import { keychain } from "../lib/keychain";
import { fetchSimilarTracks, fetchTrackTags } from "./lastfm";

function lastfmResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function answer(method: string, body: unknown): void {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes(`method=${method}`)) return lastfmResponse(body);
    return lastfmResponse({ artist: { name: "Cher" } });
  });
}

function treeOf(nodes: Pick<TreeNode, "type" | "canonical_key">[]): CanonTree {
  const byKindAndKey = new Map<string, Map<string, TreeNode>>();
  const treeNodes: TreeNode[] = [];
  for (const partial of nodes) {
    const node: TreeNode = {
      id: partial.canonical_key,
      name: partial.canonical_key,
      parents: [],
      sections: [],
      ...partial,
    };
    treeNodes.push(node);
    const kindMap = byKindAndKey.get(node.type) ?? new Map<string, TreeNode>();
    kindMap.set(node.canonical_key, node);
    byKindAndKey.set(node.type, kindMap);
  }
  return { nodes: treeNodes, byKey: new Map(), byId: new Map(), nodesByKind: new Map(), byKindAndKey };
}

let keyNumber = 0;
beforeEach(() => {
  vi.useFakeTimers();
  keyNumber++;
  vi.mocked(keychain.get).mockResolvedValue(`key-${keyNumber}`);
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

describe("fetchSimilarTracks", () => {
  it("keeps the other tracks when one entry has no artist or title", async () => {
    answer("track.getSimilar", {
      similartracks: {
        track: [
          { name: "Alison", artist: { name: "Slowdive" }, match: 1 },
          { name: "No artist", match: 0.9 },
          { name: "Bad artist", artist: "Ride", match: 0.8 },
          { artist: { name: "Ride" }, match: 0.7 },
          { name: "Vapour Trail", artist: { name: "Ride" }, match: 0.6 },
        ],
      },
    });

    await expect(settle(fetchSimilarTracks("Slowdive", "When the Sun Hits"))).resolves.toEqual([
      { artist: "Slowdive", title: "Alison", match: 1 },
      { artist: "Ride", title: "Vapour Trail", match: 0.6 },
    ]);
  });
});

describe("fetchTrackTags", () => {
  it("reads the genre tree once for every tag of a track and sorts tags by kind", async () => {
    vi.mocked(getCanonTree).mockResolvedValue(
      treeOf([
        { type: "genre", canonical_key: "shoegaze" },
        { type: "mood", canonical_key: "dreamy" },
      ]),
    );
    answer("track.getTopTags", {
      toptags: {
        tag: [
          { name: "Shoegaze", count: 100 },
          { name: "dreamy", count: 90 },
          { name: "seen live", count: 80 },
        ],
      },
    });

    await expect(settle(fetchTrackTags("Slowdive", "Alison"))).resolves.toEqual({
      genres: ["Shoegaze", "seen live"],
      moods: ["dreamy"],
    });
    expect(getCanonTree).toHaveBeenCalledTimes(1);
  });
});
