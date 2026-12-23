// @vitest-environment jsdom
/**
 * Coverage for `src/hooks/useEnrichAlbumTracks.ts` - the on-open per-track tag enrichment.
 *
 * Regression pinned: known-issues "A claim stamped when work starts, and cleared only when it
 * succeeds, is permanent after the first failure". `ranRef` is stamped before the run, so the
 * rejection path owes it a decision; without one an album that fails once stays unenriched for
 * as long as the view is open. The clear must not re-enter on its own either - the deps are what
 * re-trigger the effect, so a failed run costs exactly one attempt.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("../../../clients/lastfm", () => ({ fetchTrackTags: vi.fn() }));
vi.mock("../../tags/lib/tagNormalize", () => ({ renormalizeAlbum: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../tags/lib/canonicalize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../tags/lib/canonicalize")>();
  return { ...actual, getCanonTree: vi.fn() };
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { fetchTrackTags } from "../../../clients/lastfm";
import { getDb } from "../../../db";
import { __resetSettingCache } from "../../../hooks/useSetting";
import { createMigratedTestDb, type FakeDatabase, holdSettingReads } from "../../../test/sqlite";
import { type CanonTree, getCanonTree, sqlNorm, type TreeNode } from "../../tags/lib/canonicalize";
import { invalidateManualMappings } from "../../tags/lib/manualMappings";
import { renormalizeAlbum } from "../../tags/lib/tagNormalize";
import { useEnrichAlbumTracks } from "./useEnrichAlbumTracks";

const ALBUM_ID = "srv-a:alb";
const OTHER_ALBUM_ID = "srv-a:alb2";
const TRACKS_SELECT = "SELECT id, title, artist, album_artist, tags_enriched_at";

let db: FakeDatabase;
let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

let realSelect: FakeDatabase["select"];

/** Makes the hook's opening read of `tracks` reject, as a locked database would. */
function failTrackRead() {
  realSelect = db.select.bind(db);
  db.select = <T>(sql: string, binds?: unknown[]): Promise<T> => {
    if (sql.trim().startsWith(TRACKS_SELECT)) {
      db.queryLog.push({ kind: "select", sql: sql.trim() });
      return Promise.reject(new Error("database is locked"));
    }
    return realSelect<T>(sql, binds);
  };
}

function restoreTrackRead() {
  db.select = realSelect;
}

/** A second album on the same server, as a navigation target within one `AlbumDetail` mount. */
function insertOtherAlbum() {
  db.raw
    .prepare(
      `INSERT INTO albums (id, server_id, server_type, name, artist) VALUES (?, 'srv-a', 'navidrome', ?, 'my bloody valentine')`,
    )
    .run(OTHER_ALBUM_ID, "Isn't Anything");
  db.raw
    .prepare(
      `INSERT INTO tracks (id, server_id, server_type, title, artist, album_id)
       VALUES (?, 'srv-a', 'navidrome', ?, 'my bloody valentine', ?)`,
    )
    .run("srv-a:t2", "Soft As Snow", OTHER_ALBUM_ID);
}

function genreNode(id: string, name: string): TreeNode {
  return { id, name, type: "genre", canonical_key: id, parents: [], sections: ["genres"] };
}

function treeOf(nodes: TreeNode[]): CanonTree {
  const byKey = new Map(nodes.map((n) => [n.canonical_key, n]));
  return {
    nodes,
    byKey,
    byId: new Map(nodes.map((n) => [n.id, n])),
    nodesByKind: new Map([["genre", nodes]]),
    byKindAndKey: new Map([["genre", byKey]]),
  };
}

function trackTagRows(): { track_id: string; raw_value: string }[] {
  return db.raw.prepare("SELECT track_id, raw_value FROM track_tags ORDER BY track_id, raw_value").all() as {
    track_id: string;
    raw_value: string;
  }[];
}

beforeEach(async () => {
  __resetSettingCache();
  invalidateManualMappings();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(fetchTrackTags).mockResolvedValue({ genres: ["shoegaze"], moods: [] });
  vi.mocked(getCanonTree).mockResolvedValue(treeOf([]));

  db.raw
    .prepare(
      `INSERT INTO albums (id, server_id, server_type, name, artist) VALUES (?, 'srv-a', 'navidrome', 'Loveless', 'my bloody valentine')`,
    )
    .run(ALBUM_ID);
  db.raw
    .prepare(
      `INSERT INTO tracks (id, server_id, server_type, title, artist, album_id)
       VALUES (?, 'srv-a', 'navidrome', ?, 'my bloody valentine', ?)`,
    )
    .run("srv-a:t1", "Only Shallow", ALBUM_ID);

  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.clearAllMocks();
});

describe("useEnrichAlbumTracks", () => {
  it("writes Last.fm tags for a stale track", async () => {
    renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "my bloody valentine"), { wrapper });

    await waitFor(() => expect(trackTagRows()).toHaveLength(1));
    expect(trackTagRows()[0]).toMatchObject({ track_id: "srv-a:t1", raw_value: "shoegaze" });
  });

  it("drops a tag naming the track's artist, while a misspelt genre still maps", async () => {
    db.raw.prepare("UPDATE tracks SET artist = 'Sting', title = 'Shape of My Heart'").run();
    vi.mocked(getCanonTree).mockResolvedValue(treeOf([genreNode("swing", "Swing"), genreNode("shoegaze", "Shoegaze")]));
    vi.mocked(fetchTrackTags).mockResolvedValue({ genres: ["sting", "shoegazee"], moods: [] });
    renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "Sting"), { wrapper });

    await waitFor(() =>
      expect(db.raw.prepare("SELECT tags_enriched_at FROM tracks WHERE id = 'srv-a:t1'").get()).not.toEqual({
        tags_enriched_at: null,
      }),
    );
    expect(db.raw.prepare("SELECT raw_value, canonical_id FROM track_tags ORDER BY raw_value").all()).toEqual([
      { raw_value: "shoegazee", canonical_id: "shoegaze" },
    ]);
  });

  it("applies a manual decision to a Last.fm track tag spelt differently from the decided one", async () => {
    const decide = db.raw.prepare(
      "INSERT INTO tag_mappings (raw_value, kind, canonical_id, source, norm_value) VALUES (?, ?, ?, 'manual', ?)",
    );
    decide.run("Shoé Gaze", "genre", "dreampop", sqlNorm("Shoé Gaze"));
    decide.run("SEEN  LIVE", "genre", "__ignored__", sqlNorm("SEEN  LIVE"));
    decide.run("Mellow!", "mood", "__ignored__", sqlNorm("Mellow!"));
    vi.mocked(getCanonTree).mockResolvedValue(
      treeOf([genreNode("shoegaze", "Shoegaze"), genreNode("dreampop", "Dream Pop")]),
    );
    vi.mocked(fetchTrackTags).mockResolvedValue({ genres: ["shoe gaze", "Seen Live"], moods: ["mellow"] });
    renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "my bloody valentine"), { wrapper });

    await waitFor(() =>
      expect(db.raw.prepare("SELECT tags_enriched_at FROM tracks WHERE id = 'srv-a:t1'").get()).not.toEqual({
        tags_enriched_at: null,
      }),
    );
    expect(db.raw.prepare("SELECT raw_value, canonical_id FROM track_tags ORDER BY raw_value").all()).toEqual([
      { raw_value: "shoe gaze", canonical_id: "dreampop" },
    ]);
  });

  it("forgets the track tags Last.fm no longer lists, keeping other sources' and still-listed ones", async () => {
    const store = db.raw.prepare("INSERT INTO track_tags (track_id, kind, raw_value, source) VALUES (?, ?, ?, ?)");
    store.run("srv-a:t1", "genre", "noise pop", "lastfm-track");
    store.run("srv-a:t1", "mood", "dreamy", "lastfm-track");
    store.run("srv-a:t1", "genre", "noise pop", "server");
    const kept = store.run("srv-a:t1", "genre", "shoegaze", "lastfm-track").lastInsertRowid;
    renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "my bloody valentine"), { wrapper });

    await waitFor(() => expect(renormalizeAlbum).toHaveBeenCalledOnce());
    expect(db.raw.prepare("SELECT id, raw_value, source FROM track_tags ORDER BY source, raw_value").all()).toEqual([
      { id: Number(kept), raw_value: "shoegaze", source: "lastfm-track" },
      { id: expect.any(Number), raw_value: "noise pop", source: "server" },
    ]);
  });

  it("keeps the stored track tags when Last.fm doesn't answer", async () => {
    db.raw
      .prepare("INSERT INTO track_tags (track_id, kind, raw_value, source) VALUES (?, 'genre', 'noise pop', ?)")
      .run("srv-a:t1", "lastfm-track");
    vi.mocked(fetchTrackTags).mockRejectedValue(new Error("Last.fm track.getTopTags returned 503"));
    renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "my bloody valentine"), { wrapper });

    await waitFor(() => expect(fetchTrackTags).toHaveBeenCalledOnce());
    await act(async () => {});
    expect(trackTagRows()).toEqual([{ track_id: "srv-a:t1", raw_value: "noise pop" }]);
  });

  it("leaves tracks alone when track enrichment is off, even before the setting is read back", async () => {
    db.raw.prepare("INSERT INTO settings (key, value) VALUES ('tags.enrich_tracks', 'false')").run();
    const releaseSettings = holdSettingReads(db);
    renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "my bloody valentine"), { wrapper });

    await act(async () => releaseSettings());
    await act(async () => {});
    expect(fetchTrackTags).not.toHaveBeenCalled();
  });

  it("enriches on a later run after a failed one, without leaving the album unenriched", async () => {
    failTrackRead();
    const first = renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "my bloody valentine"), { wrapper });

    await waitFor(() => expect(db.queryLog.some((q) => q.sql.startsWith(TRACKS_SELECT))).toBe(true));
    expect(trackTagRows()).toHaveLength(0);

    // Database recovers, then opening the album again re-runs it.
    restoreTrackRead();
    first.unmount();
    renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "my bloody valentine"), { wrapper });

    await waitFor(() => expect(trackTagRows()).toHaveLength(1));
  });

  it("enriches the second album when the view swaps albums without remounting", async () => {
    insertOtherAlbum();
    const { rerender } = renderHook(({ id }: { id: string }) => useEnrichAlbumTracks(id, "my bloody valentine"), {
      wrapper,
      initialProps: { id: ALBUM_ID },
    });

    await waitFor(() => expect(trackTagRows()).toHaveLength(1));

    rerender({ id: OTHER_ALBUM_ID });

    await waitFor(() => expect(trackTagRows()).toHaveLength(2));
    expect(trackTagRows().map((r) => r.track_id)).toEqual(["srv-a:t1", "srv-a:t2"]);
  });

  it("costs exactly one attempt per trigger after a failure, never a retry loop", async () => {
    failTrackRead();
    renderHook(() => useEnrichAlbumTracks(ALBUM_ID, "my bloody valentine"), { wrapper });

    await waitFor(() => expect(db.queryLog.filter((q) => q.sql.startsWith(TRACKS_SELECT))).toHaveLength(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(db.queryLog.filter((q) => q.sql.startsWith(TRACKS_SELECT))).toHaveLength(1);
  });
});
