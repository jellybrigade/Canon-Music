// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({ getDb: vi.fn() }));
vi.mock("../clients/boundedFetch", () => ({ boundedFetch: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { boundedFetch } from "../clients/boundedFetch";
import { getDb } from "../db";
import { QK } from "../lib/queryKeys";
import { createMigratedTestDb, type FakeDatabase } from "../test/sqlite";
import {
  CACHED_PORTRAIT_SIZE,
  MAX_PORTRAIT_DATA_URL_CHARS,
  useArtistImageMap,
  useCacheAllArtistImages,
} from "./useArtistImageCache";

let db: FakeDatabase;
let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

beforeEach(async () => {
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as never);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  cleanup();
  vi.mocked(boundedFetch).mockReset();
});

describe("useArtistImageMap", () => {
  it("keeps a loaded portrait across a keyset invalidation instead of blanking it", async () => {
    const dataUrl = "data:image/jpeg;base64,AAAA";
    await db.execute("INSERT INTO artist_covers (artist_name, data_url, cached_at) VALUES (?, ?, ?)", [
      "Slowdive",
      dataUrl,
      0,
    ]);
    const { result } = renderHook(() => useArtistImageMap(), { wrapper });
    await waitFor(() => expect(result.current.get("Slowdive")).toBe(dataUrl));
    const portraitReads = () => db.queryLog.filter((q) => q.kind === "select" && q.sql.includes("data_url")).length;
    const readsBefore = portraitReads();

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: QK.artistCovers() });
    });

    expect(result.current.get("Slowdive")).toBe(dataUrl);
    expect(portraitReads()).toBe(readsBefore);
  });
});

describe("useCacheAllArtistImages", () => {
  const source = "http://commons.wikimedia.org/wiki/Special:FilePath/Slayer.jpg";

  async function cacheAllWith(bodyBytes: number): Promise<string[]> {
    await db.execute("INSERT INTO artist_identity (artist_name, wikidata_image_url) VALUES (?, ?)", ["Slayer", source]);
    // jsdom's FileReader takes only jsdom's Blob, not the one Node's Response hands back.
    const body = new Blob([new Uint8Array(bodyBytes)], { type: "image/jpeg" });
    vi.mocked(boundedFetch).mockImplementation(
      async () => ({ ok: true, status: 200, statusText: "OK", blob: async () => body }) as unknown as Response,
    );
    const { result } = renderHook(() => useCacheAllArtistImages(), { wrapper });
    await act(async () => {
      await result.current.run();
    });
    const rows = await db.select<{ artist_name: string }[]>("SELECT artist_name FROM artist_covers");
    return rows.map((r) => r.artist_name);
  }

  it("stores each portrait at the cached size, fetched once through Rust's scaler", async () => {
    expect(await cacheAllWith(1000)).toEqual(["Slayer"]);
    expect(vi.mocked(boundedFetch).mock.calls).toEqual([
      [`cover://localhost/artist-image/${encodeURIComponent(source)}?size=${CACHED_PORTRAIT_SIZE}`],
    ]);
  });

  it("refuses a portrait too big to read back into memory", async () => {
    // Base64 grows 4/3, so this many bytes is just past the character cap.
    expect(await cacheAllWith(Math.ceil((MAX_PORTRAIT_DATA_URL_CHARS * 3) / 4) + 3)).toEqual([]);
  });
});
