// @vitest-environment jsdom
/**
 * Coverage for `src/hooks/useLyrics.ts` - the lyrics lookup and its local cache.
 *
 * The lookup costs three network round trips (OpenSubsonic, LRClib, lyrics.ovh) and most of
 * a library has lyrics for none of it, so the row written when every source comes back empty
 * is the one that matters most. `refresh` clears the lyrics columns without dropping the row
 * (`offset_ms` is the user's own work), which is why "no lyrics stored" cannot be the test for
 * "never looked up". Both `source` and `fetched_at` are NOT NULL, so a sentinel `source` is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("../../../clients/lrclib", () => ({ fetchLyrics: vi.fn() }));
vi.mock("../../../clients/lyricsOvh", () => ({ fetchLyricsOvh: vi.fn() }));
vi.mock("../../../clients/navidrome", () => ({
  fetchLyricsBySongId: vi.fn(),
  getStoredOpenSubsonicExtensions: vi.fn(),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { fetchLyrics } from "../../../clients/lrclib";
import { fetchLyricsOvh } from "../../../clients/lyricsOvh";
import { fetchLyricsBySongId, getStoredOpenSubsonicExtensions } from "../../../clients/navidrome";
import { getDb } from "../../../db";
import type { ServerWithCredential } from "../../../hooks/useServer";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import type { CurrentTrack } from "../store/playerTypes";
import { useLyrics } from "./useLyrics";

const TRACK: CurrentTrack = {
  id: "srv-a:t1",
  title: "Only Shallow",
  artist: "my bloody valentine",
  album: "Loveless",
  duration: 249,
};

let db: FakeDatabase;
let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

function lyricsRow(): { plain: string | null; synced: string | null; source: string } | undefined {
  return db.raw.prepare("SELECT plain, synced, source FROM lyrics WHERE track_id = ?").get(TRACK.id) as
    | { plain: string | null; synced: string | null; source: string }
    | undefined;
}

/** Mounts the hook and waits for the query to settle. */
async function mountSettled() {
  const view = renderHook(() => useLyrics(TRACK, null, null), { wrapper });
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  return view;
}

beforeEach(async () => {
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(getStoredOpenSubsonicExtensions).mockResolvedValue([]);
  vi.mocked(fetchLyrics).mockResolvedValue(null);
  vi.mocked(fetchLyricsOvh).mockResolvedValue(null);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.clearAllMocks();
});

describe("useLyrics", () => {
  it("looks a track with no lyrics up once, however often the tab is reopened", async () => {
    const first = await mountSettled();
    expect(first.result.current.plain).toBeNull();
    expect(lyricsRow()?.source).toBe("lrclib");
    first.unmount();

    // A fresh client is the honest stand-in for reopening the app: React Query's own cache
    // would answer the second mount without ever reaching the queryFn, so it would pass
    // whether or not the SQLite row is a cache hit.
    queryClient.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const second = await mountSettled();
    expect(second.result.current.plain).toBeNull();

    expect(vi.mocked(fetchLyrics)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchLyricsOvh)).toHaveBeenCalledTimes(1);
  });

  it("does not cache a miss recorded while the server's own lyrics support was still unknown", async () => {
    // The extension probe is written fire-and-forget after a server is added, so a lyrics
    // tab opened before that lands sees null - "not asked yet", not "asked and declined".
    vi.mocked(getStoredOpenSubsonicExtensions).mockResolvedValue(null);
    const server = {
      server: { id: "srv-a", url: "https://a.example", username: "u", alt_url: null },
      credential: "c",
    } as unknown as ServerWithCredential;

    const first = renderHook(() => useLyrics(TRACK, null, server), { wrapper });
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    expect(lyricsRow()?.source).toBe("cleared");
    first.unmount();

    queryClient.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(getStoredOpenSubsonicExtensions).mockResolvedValue(["songLyrics"]);
    vi.mocked(fetchLyricsBySongId).mockResolvedValue({ plain: "from the server", synced: null });

    const second = renderHook(() => useLyrics(TRACK, null, server), { wrapper });
    await waitFor(() => expect(second.result.current.loading).toBe(false));
    expect(second.result.current.plain).toBe("from the server");
  });

  it.each([
    ["LRClib", () => vi.mocked(fetchLyrics).mockRejectedValueOnce(new TypeError("Load failed"))],
    ["lyrics.ovh", () => vi.mocked(fetchLyricsOvh).mockRejectedValueOnce(new Error("lyrics.ovh returned 503"))],
    ["the server", () => vi.mocked(fetchLyricsBySongId).mockRejectedValueOnce(new TypeError("Load failed"))],
  ])("does not cache a miss when %s could not be reached", async (_source, failOnce) => {
    vi.mocked(getStoredOpenSubsonicExtensions).mockResolvedValue(["songLyrics"]);
    vi.mocked(fetchLyricsBySongId).mockResolvedValue(null);
    failOnce();
    const server = {
      server: { id: "srv-a", url: "https://a.example", username: "u", alt_url: null },
      credential: "c",
    } as unknown as ServerWithCredential;

    const first = renderHook(() => useLyrics(TRACK, null, server), { wrapper });
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    expect(lyricsRow()?.source).toBe("cleared");
    first.unmount();

    queryClient.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(fetchLyrics).mockResolvedValue({ plain: "loveless", synced: null });
    const second = renderHook(() => useLyrics(TRACK, null, server), { wrapper });
    await waitFor(() => expect(second.result.current.loading).toBe(false));
    expect(second.result.current.plain).toBe("loveless");
  });

  it("reports a lookup no source could finish as failed, and finds the lyrics on retry", async () => {
    vi.mocked(fetchLyrics).mockRejectedValue(new TypeError("Load failed"));
    vi.mocked(fetchLyricsOvh).mockRejectedValue(new TypeError("Load failed"));
    const view = await mountSettled();
    expect(view.result.current.plain).toBeNull();
    expect(view.result.current.error).toBeInstanceOf(TypeError);

    vi.mocked(fetchLyrics).mockResolvedValue({ plain: "loveless", synced: null });
    act(() => view.result.current.retry());
    await waitFor(() => expect(view.result.current.plain).toBe("loveless"));
    expect(view.result.current.error).toBeNull();
  });

  it("reports no failure when every source answered with nothing", async () => {
    const view = await mountSettled();
    expect(view.result.current.plain).toBeNull();
    expect(view.result.current.error).toBeNull();
  });

  it("reports a manual search LRClib could not answer as failed", async () => {
    vi.mocked(fetchLyrics).mockRejectedValue(new TypeError("Load failed"));
    const view = renderHook(() => useLyrics(TRACK, { artist: "mbv", title: "Soon" }, null), { wrapper });
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    expect(view.result.current.error).toBeInstanceOf(TypeError);
  });

  it("shows a manual search's saved lyrics after Reset, as a reopen would", async () => {
    vi.mocked(fetchLyrics).mockResolvedValue({ plain: "first lookup", synced: null });
    const view = renderHook(({ override }) => useLyrics(TRACK, override, null), {
      wrapper,
      initialProps: { override: null as { artist: string; title: string } | null },
    });
    await waitFor(() => expect(view.result.current.plain).toBe("first lookup"));

    vi.mocked(fetchLyrics).mockResolvedValue({ plain: "searched", synced: null });
    view.rerender({ override: { artist: "mbv", title: "Only Shallow" } });
    await waitFor(() => expect(view.result.current.plain).toBe("searched"));

    view.rerender({ override: null });
    expect(view.result.current.plain).toBe("searched");
  });

  it("looks the track up again after a refresh cleared the stored lyrics", async () => {
    vi.mocked(fetchLyrics).mockResolvedValue({ plain: "loveless", synced: null });
    const view = await mountSettled();
    expect(view.result.current.plain).toBe("loveless");

    await act(async () => {
      await view.result.current.refresh();
    });
    await waitFor(() => expect(view.result.current.loading).toBe(false));

    // The refresh is a deliberate "go and ask again", so the row it leaves behind must not
    // read as a completed lookup - the offset it preserves is the only reason it survives.
    expect(vi.mocked(fetchLyrics)).toHaveBeenCalledTimes(2);
    expect(view.result.current.plain).toBe("loveless");
  });

  it("does not turn a saved timing offset into a completed lookup", async () => {
    const view = renderHook(() => useLyrics(TRACK, null, null), { wrapper });
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    await act(async () => {
      await view.result.current.setOffsetMs(400);
    });
    expect(lyricsRow()?.plain).toBeNull();

    db.raw.prepare("DELETE FROM lyrics WHERE track_id = ?").run(TRACK.id);
    db.raw
      .prepare(
        "INSERT INTO lyrics (track_id, plain, synced, source, fetched_at, offset_ms) VALUES (?, NULL, NULL, 'cleared', datetime('now'), 400)",
      )
      .run(TRACK.id);

    queryClient.clear();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(fetchLyrics).mockResolvedValue({ plain: "loveless", synced: null });
    const second = await mountSettled();
    expect(second.result.current.plain).toBe("loveless");
  });
});

function storedOffset(): number | undefined {
  const row = db.raw.prepare("SELECT offset_ms FROM lyrics WHERE track_id = ?").get(TRACK.id) as
    | { offset_ms: number }
    | undefined;
  return row?.offset_ms;
}

/** Holds every offset write until released, in the order they reached the database. */
function holdOffsetWrites() {
  const held: { ms: unknown; release: () => Promise<void> }[] = [];
  const execute = db.execute.bind(db);
  db.execute = (query, bindValues = []) => {
    if (!query.includes("offset_ms")) return execute(query, bindValues);
    return new Promise((resolve, reject) => {
      held.push({
        ms: bindValues[2],
        release: () => execute(query, bindValues).then(resolve, reject),
      });
    });
  };
  return held;
}

describe("useLyrics timing offset", () => {
  it("stores quick offset changes in the order they were made", async () => {
    const view = await mountSettled();
    const held = holdOffsetWrites();

    act(() => void view.result.current.setOffsetMs(500));
    act(() => void view.result.current.setOffsetMs(1000));
    expect(view.result.current.offsetMs).toBe(1000);
    await waitFor(() => expect(held.map((w) => w.ms)).toEqual([500]));

    await act(async () => held[0]!.release());
    await waitFor(() => expect(held.map((w) => w.ms)).toEqual([500, 1000]));
    await act(async () => held[1]!.release());
    expect(storedOffset()).toBe(1000);
  });

  it("goes back to the stored offset when saving fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const view = await mountSettled();
    await act(async () => view.result.current.setOffsetMs(500));
    db.execute = async () => {
      throw new Error("disk full");
    };

    await act(async () => view.result.current.setOffsetMs(1000));

    expect(view.result.current.offsetMs).toBe(500);
  });

  it("shows an offset still on its way to the database when coming back to its track", async () => {
    const otherTrack: CurrentTrack = { ...TRACK, id: "srv-a:t2" };
    const view = renderHook(({ track }) => useLyrics(track, null, null), { wrapper, initialProps: { track: TRACK } });
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    const held = holdOffsetWrites();

    act(() => void view.result.current.setOffsetMs(500));
    const offsetReads = () => db.queryLog.filter((q) => q.sql.startsWith("SELECT offset_ms")).length;
    const readsBefore = offsetReads();
    view.rerender({ track: otherTrack });
    await waitFor(() => expect(offsetReads()).toBe(readsBefore + 1));
    await act(async () => {});
    view.rerender({ track: TRACK });
    await waitFor(() => expect(held).toHaveLength(1));
    await act(async () => held[0]!.release());

    await waitFor(() => expect(view.result.current.offsetMs).toBe(500));
  });

  it("keeps the offset from before a failed change when the stored one can't be read back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const view = await mountSettled();
    await act(async () => view.result.current.setOffsetMs(500));
    db.execute = async () => {
      throw new Error("disk full");
    };
    db.select = async () => {
      throw new Error("disk full");
    };

    await act(async () => view.result.current.setOffsetMs(1000));

    expect(view.result.current.offsetMs).toBe(500);
  });

  it("keeps an offset change made while the stored offset was still loading", async () => {
    db.raw
      .prepare(
        "INSERT INTO lyrics (track_id, plain, synced, source, fetched_at, offset_ms) VALUES (?, 'x', NULL, 'lrclib', datetime('now'), 200)",
      )
      .run(TRACK.id);
    let finishRead: () => void = () => {};
    const select = db.select.bind(db);
    db.select = <T>(query: string, bindValues?: unknown[]): Promise<T> =>
      query.includes("SELECT offset_ms")
        ? select<T>(query, bindValues).then(
            (rows) =>
              new Promise<T>((resolve) => {
                finishRead = () => resolve(rows);
              }),
          )
        : select<T>(query, bindValues);
    const view = renderHook(() => useLyrics(TRACK, null, null), { wrapper });
    await waitFor(() => expect(db.queryLog.some((q) => q.sql.startsWith("SELECT offset_ms"))).toBe(true));

    await act(async () => view.result.current.setOffsetMs(700));
    await act(async () => finishRead());

    expect(view.result.current.offsetMs).toBe(700);
  });
});

describe("useLyrics with a featured credit", () => {
  const FEATURED: CurrentTrack = { ...TRACK, artist: "Drake feat. Sampha", title: "Too Much" };

  async function mountFeatured() {
    const view = renderHook(() => useLyrics(FEATURED, null, null), { wrapper });
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    return view;
  }

  it("asks LRClib by the lead artist when the whole credit finds nothing", async () => {
    vi.mocked(fetchLyrics).mockImplementation(async ({ artist }) =>
      artist === "Drake" ? { plain: "lead artist lyrics", synced: null } : null,
    );
    const view = await mountFeatured();
    expect(view.result.current.plain).toBe("lead artist lyrics");
    expect(vi.mocked(fetchLyrics).mock.calls.map(([params]) => params.artist)).toEqual(["Drake feat. Sampha", "Drake"]);
    expect(vi.mocked(fetchLyricsOvh)).not.toHaveBeenCalled();
  });

  it("asks lyrics.ovh by the lead artist when the whole credit finds nothing", async () => {
    vi.mocked(fetchLyricsOvh).mockImplementation(async (artist) => (artist === "Drake" ? "ovh lyrics" : null));
    const view = await mountFeatured();
    expect(view.result.current.plain).toBe("ovh lyrics");
    expect(vi.mocked(fetchLyricsOvh).mock.calls.map(([artist]) => artist)).toEqual(["Drake feat. Sampha", "Drake"]);
    expect(lyricsRow()?.source).toBe("lyrics.ovh");
  });

  it("keeps the whole credit's answer without asking again", async () => {
    vi.mocked(fetchLyrics).mockResolvedValue({ plain: null, synced: "[00:01.00] tagged credit" });
    const view = await mountFeatured();
    expect(view.result.current.synced).toBe("[00:01.00] tagged credit");
    expect(vi.mocked(fetchLyrics)).toHaveBeenCalledTimes(1);
  });

  it("asks once for a credit naming one artist", async () => {
    await mountSettled();
    expect(vi.mocked(fetchLyrics)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchLyricsOvh)).toHaveBeenCalledTimes(1);
  });

  it("does not cache a miss when the whole credit's lookup failed and the lead artist's found nothing", async () => {
    vi.mocked(fetchLyrics).mockRejectedValueOnce(new TypeError("Load failed"));
    await mountFeatured();
    expect(vi.mocked(fetchLyrics)).toHaveBeenCalledTimes(2);
    expect(lyricsRow()?.source).toBe("cleared");
  });
});
