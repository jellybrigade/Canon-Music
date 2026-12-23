// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../test/mocks/tauri")).eventModule);
vi.mock("../../db", () => ({ getDb: vi.fn() }));
vi.mock("./sync", () => ({ syncLibrary: vi.fn() }));
vi.mock("../../hooks/useSetting", () => ({ useSetting: vi.fn(() => [intervalSetting, vi.fn(), true]) }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import type { NavidromeCredential } from "../../clients/navidromeUrls";
import type { ServerWithCredential } from "../../hooks/useServer";
import { QK } from "../../lib/queryKeys";
import { useAlbumBrowseSessionStore } from "../../store/albumBrowseSessionStore";
import { useGenresSessionStore } from "../../store/genresSessionStore";
import { useLovedSessionStore } from "../../store/lovedSessionStore";
import { usePlaylistSessionStore } from "../../store/playlistSessionStore";
import type { Server } from "../../types/server";
import { requestLibrarySync } from "./librarySyncRequests";
import type { SyncProgress } from "./sync";
import { syncLibrary } from "./sync";
import { useLibrarySync } from "./useLibrarySync";

/** Read by the mocked `useSetting` above; assign before rendering. */
let intervalSetting = "5";

type SyncResult = Awaited<ReturnType<typeof syncLibrary>>;
/** Every field optional, `changed` included, so a test names only the flags it cares about. */
type PartialSyncResult = Partial<Omit<SyncResult, "changed">> & { changed?: Partial<SyncResult["changed"]> };

const CLEAN: SyncResult = {
  failedAlbums: 0,
  failedPlaylists: 0,
  skippedAlbums: 0,
  prunedAlbums: 0,
  prunedTracks: 0,
  remappedTracks: 0,
  albumTracksIncomplete: false,
  skippedStages: [],
  changed: { albums: false, tracks: false, artists: false, loved: false, playlists: false },
};

const CRED: NavidromeCredential = { type: "apikey", apiKey: "k" };

function makeServer(id: string): ServerWithCredential {
  const server: Server = {
    id,
    type: "navidrome",
    url: `https://${id}.example`,
    alt_url: null,
    display_name: id.toUpperCase(),
    username: "u",
    created_at: "2026-01-01",
  };
  return { server, credential: CRED };
}

const SRV_A = makeServer("a");
const SRV_B = makeServer("b");

/**
 * One in-flight `syncLibrary` call: the server it was handed, the progress callback it was
 * handed, and manual settle controls. The hook's guard, its `serverRef` settle handler and
 * its interval are all only observable while a run is deliberately held open, so every test
 * here drives the boundary through these rather than through an auto-resolving mock.
 */
interface Run {
  server: Server;
  signal: AbortSignal | undefined;
  emitProgress: (p: SyncProgress) => void;
  resolve: (r?: PartialSyncResult) => void;
  reject: (e: unknown) => void;
}

let runs: Run[] = [];

function armSyncLibrary() {
  vi.mocked(syncLibrary).mockImplementation((server, _credential, onAlbumBatch, options) => {
    return new Promise<SyncResult>((res, rej) => {
      // The real sync rejects once stopped; the hook's settle path is what's under test.
      options?.signal?.addEventListener("abort", () => rej(new DOMException("Sync stopped", "AbortError")));
      runs.push({
        server,
        signal: options?.signal,
        emitProgress: (p) => onAlbumBatch?.(p),
        resolve: (r) => res({ ...CLEAN, ...r, changed: { ...CLEAN.changed, ...r?.changed } }),
        reject: rej,
      });
    });
  });
}

/** Flushes the promise chain plus any timers due within `ms`. */
async function tick(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** The two staggered fan-out steps' witnesses: the 300ms tick and the 600ms one. */
function fanoutTicks() {
  return {
    genres: useGenresSessionStore.getState().refreshTick,
    playlists: usePlaylistSessionStore.getState().playlistsTick,
  };
}

/** How long `settle`/`failRun` advance the clock to drain the staggered fan-out. */
const FANOUT_MS = 600;

function openRun(index: number): Run {
  const run = runs[index];
  if (!run) throw new Error(`expected a syncLibrary run at index ${index}, saw ${runs.length}`);
  return run;
}

/** Settles a run and drains its staggered 0/300/600ms fan-out. */
async function settle(index: number, r?: PartialSyncResult) {
  openRun(index).resolve(r);
  await tick(FANOUT_MS);
}

async function failRun(index: number, e: unknown) {
  openRun(index).reject(e);
  await tick(FANOUT_MS);
}

let queryClient = new QueryClient();

function renderSync(server: ServerWithCredential | undefined) {
  return renderHook(({ server }: { server: ServerWithCredential | undefined }) => useLibrarySync(server), {
    initialProps: { server },
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
}

/** The options a run was started with, minus the stop signal and heart callback every run carries. */
function syncOptionsOf(index: number) {
  const {
    signal: _signal,
    onLovedWritten: _onLovedWritten,
    ...options
  } = vi.mocked(syncLibrary).mock.calls[index]?.[3] ?? {};
  return options;
}

/** Server ids in call order, which is what every switching test actually asserts on. */
function calledServerIds(): string[] {
  return vi.mocked(syncLibrary).mock.calls.map((c) => c[0].id);
}

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  runs = [];
  intervalSetting = "5";
  armSyncLibrary();
  vi.useFakeTimers();
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  consoleError.mockRestore();
});

const MINUTE = 60 * 1000;

describe("useLibrarySync in-flight guard", () => {
  it("refuses a manual run while one is already in flight", async () => {
    const { result } = renderSync(SRV_A);
    await tick();
    expect(syncLibrary).toHaveBeenCalledTimes(1);

    let returns: boolean[] = [];
    act(() => {
      returns = [result.current.runSync(SRV_A), result.current.runSync(SRV_A), result.current.runSync(SRV_A)];
    });

    expect(returns).toEqual([false, false, false]);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
    expect(result.current.syncStatus).toBe("syncing");
  });

  it("reports true for a run it starts and false for one it refuses", async () => {
    const { result } = renderSync(undefined);
    await tick();

    let first = false;
    let second = false;
    act(() => {
      first = result.current.runSync(SRV_A);
    });
    act(() => {
      second = result.current.runSync(SRV_A);
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
  });

  it("swallows every interval tick that lands during a run, then syncs on the next one", async () => {
    renderSync(SRV_A);
    await tick();

    // Three 5-minute ticks pass while the first sync is still downloading.
    await tick(15 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(1);

    await settle(0);
    await tick(5 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(2);
  });
});

describe("useLibrarySync queued request", () => {
  it("runs a request made during a run once that run settles, and settles it with its own run", async () => {
    const { result } = renderSync(SRV_A);
    await tick();
    const onSettled = vi.fn();

    let accepted = false;
    act(() => {
      accepted = result.current.runSync(SRV_A, { queueIfBusy: true, onSettled });
    });
    expect(accepted).toBe(true);
    expect(syncLibrary).toHaveBeenCalledTimes(1);

    await settle(0, { changed: { albums: true } });
    expect(syncLibrary).toHaveBeenCalledTimes(2);
    expect(onSettled).not.toHaveBeenCalled();

    await settle(1);
    expect(onSettled.mock.calls).toEqual([[{ status: "done", albumsChanged: false, error: "" }]]);
  });

  it("folds every request made during one run into a single follow-up run", async () => {
    const { result } = renderSync(SRV_A);
    await tick();
    const first = vi.fn();
    const second = vi.fn();

    act(() => {
      result.current.runSync(SRV_A, { queueIfBusy: true, onSettled: first });
      result.current.runSync(SRV_A, { queueIfBusy: true, forceTrackPass: true, onSettled: second });
    });
    await settle(0);
    await settle(1);

    expect(syncLibrary).toHaveBeenCalledTimes(2);
    expect(syncOptionsOf(1)).toEqual({ forceTrackPass: true });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("keeps a queued quick refresh quick only while every request in the batch is quick", async () => {
    const { result } = renderSync(SRV_A);
    await tick();

    act(() => {
      result.current.runSync(SRV_A, { queueIfBusy: true, newAlbumsOnly: true });
      result.current.runSync(SRV_A, { queueIfBusy: true, newAlbumsOnly: true });
    });
    await settle(0);
    expect(syncOptionsOf(1)).toEqual({ newAlbumsOnly: true });
    await settle(1);

    act(() => {
      result.current.runSync(SRV_A, { queueIfBusy: true, newAlbumsOnly: true });
      result.current.runSync(SRV_A, { queueIfBusy: true });
    });
    await settle(2);
    expect(syncOptionsOf(3)).toEqual({});
  });

  it("makes a queued run full when a full request came before a quick one", async () => {
    const { result } = renderSync(SRV_A);
    await tick();

    act(() => {
      result.current.runSync(SRV_A, { queueIfBusy: true });
      result.current.runSync(SRV_A, { queueIfBusy: true, newAlbumsOnly: true });
    });
    await settle(0);

    expect(syncOptionsOf(1)).toEqual({});
  });

  it("runs a quick request made after a failed run as a full one", async () => {
    intervalSetting = "0";
    const { result } = renderSync(SRV_A);
    await tick();
    await failRun(0, new Error("down"));

    act(() => {
      result.current.runSync(SRV_A, { newAlbumsOnly: true });
    });

    expect(syncLibrary).toHaveBeenCalledTimes(2);
    expect(syncOptionsOf(1).newAlbumsOnly).not.toBe(true);
  });

  it("runs the request after a failed run instead of waiting out the backoff", async () => {
    const { result } = renderSync(SRV_A);
    await tick();

    act(() => {
      result.current.runSync(SRV_A, { queueIfBusy: true });
    });
    await failRun(0, new Error("down"));

    expect(syncLibrary).toHaveBeenCalledTimes(2);
    expect(result.current.nextRetryAt).toBeNull();
  });

  it("drops a request for a server no longer selected", async () => {
    const { result, rerender } = renderSync(SRV_A);
    await tick();
    const onSettled = vi.fn();

    act(() => {
      result.current.runSync(SRV_A, { queueIfBusy: true, onSettled });
    });
    rerender({ server: SRV_B });
    await settle(0);

    expect(calledServerIds()).toEqual(["a", "b"]);
    await settle(1);
    expect(onSettled).not.toHaveBeenCalled();
  });
});

describe("useLibrarySync options", () => {
  it("hands the caller's forced pass to the sync", async () => {
    const { result } = renderSync(undefined);
    await tick();

    act(() => {
      result.current.runSync(SRV_A, { forceTrackPass: true });
    });

    expect(syncOptionsOf(0)).toEqual({ forceTrackPass: true });
  });

  it("asks for nothing extra on a run nobody requested", async () => {
    renderSync(SRV_A);
    await tick();

    expect(syncOptionsOf(0)).toEqual({});
  });

  it("keeps the caller's settle callback out of the sync's own options", async () => {
    const { result } = renderSync(undefined);
    await tick();

    act(() => {
      result.current.runSync(SRV_A, { forceTrackPass: true, onSettled: vi.fn() });
    });

    expect(syncOptionsOf(0)).toEqual({ forceTrackPass: true });
  });

  it("tells the caller once whether the run it started changed albums", async () => {
    const { result } = renderSync(undefined);
    await tick();
    const changedRun = vi.fn();
    const idleRun = vi.fn();

    act(() => {
      result.current.runSync(SRV_A, { onSettled: changedRun });
    });
    await settle(0, { changed: { albums: true } });
    act(() => {
      result.current.runSync(SRV_A, { onSettled: idleRun });
    });
    await settle(1, { changed: { tracks: true } });

    expect(changedRun.mock.calls).toEqual([[{ status: "done", albumsChanged: true, error: "" }]]);
    expect(idleRun.mock.calls).toEqual([[{ status: "done", albumsChanged: false, error: "" }]]);
  });

  it("tells the caller a failed run changed no albums", async () => {
    const { result } = renderSync(undefined);
    await tick();
    const onSettled = vi.fn();

    act(() => {
      result.current.runSync(SRV_A, { onSettled });
    });
    await failRun(0, new Error("down"));

    expect(onSettled.mock.calls).toEqual([[{ status: "error", albumsChanged: false, error: "down" }]]);
  });

  it("settles after the album refresh is requested, so the next album read is this run's", async () => {
    const { result } = renderSync(undefined);
    await tick();
    let tickAtSettle: number | null = null;
    const before = useAlbumBrowseSessionStore.getState().refreshTick;

    act(() => {
      result.current.runSync(SRV_A, {
        onSettled: () => {
          tickAtSettle = useAlbumBrowseSessionStore.getState().refreshTick;
        },
      });
    });
    await settle(0, { changed: { albums: true } });

    expect(tickAtSettle).toBe(before + 1);
  });
});

describe("useLibrarySync credential gate", () => {
  it("waits for the credential rather than reading one of its own", async () => {
    const { rerender } = renderSync(undefined);
    await tick();
    expect(syncLibrary).not.toHaveBeenCalled();

    rerender({ server: SRV_A });
    await tick();

    expect(syncLibrary).toHaveBeenCalledTimes(1);
    expect(vi.mocked(syncLibrary).mock.calls[0]?.[1]).toBe(CRED);
  });
});

describe("useLibrarySync server claim", () => {
  it("leaves the server unclaimed when the run it attempted was refused", async () => {
    const { result, rerender } = renderSync(undefined);
    await tick();

    // Manual run holds the guard, so the effect's syncIfNeeded is refused and must not stamp.
    act(() => {
      result.current.runSync(SRV_A);
    });
    rerender({ server: SRV_A });
    await tick();
    expect(syncLibrary).toHaveBeenCalledTimes(1);

    await settle(0);
    expect(calledServerIds()).toEqual(["a", "a"]);
  });

  it("does not re-sync a server already claimed by a completed run", async () => {
    const { rerender } = renderSync(SRV_A);
    await tick();
    await settle(0);

    rerender({ server: { ...SRV_A } });
    await tick();

    expect(syncLibrary).toHaveBeenCalledTimes(1);
  });

  it("retries a failed server on a backoff with the interval off", async () => {
    intervalSetting = "0";
    renderSync(SRV_A);
    await tick();
    await failRun(0, new Error("boom"));

    // The settle handler must not restart it, or an unreachable server is a hot loop.
    expect(syncLibrary).toHaveBeenCalledTimes(1);

    // failRun already advanced FANOUT_MS of the 30s first step.
    await tick(30 * 1000 - FANOUT_MS - 1);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(syncLibrary).toHaveBeenCalledTimes(2);
    expect(openRun(1).server.id).toBe("a");
  });

  it("gives up on a permanently failing server after the last backoff step", async () => {
    intervalSetting = "0";
    renderSync(SRV_A);
    await tick();

    // 30s, then 2min, then 5min, then nothing.
    await failRun(0, new Error("permanent"));
    await tick(30 * 1000);
    await failRun(1, new Error("permanent"));
    await tick(2 * MINUTE);
    await failRun(2, new Error("permanent"));
    await tick(5 * MINUTE);
    await failRun(3, new Error("permanent"));

    await tick(60 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(4);
  });

  it("starts the backoff over after a run that succeeded", async () => {
    intervalSetting = "0";
    const { result } = renderSync(SRV_A);
    await tick();

    await failRun(0, new Error("boom"));
    await tick(30 * 1000);
    await settle(1);

    // The claim only clears on a retry, so the manual button is what reaches a
    // server that has already synced once.
    await act(async () => {
      result.current.runSync(SRV_A);
    });
    await failRun(2, new Error("boom"));

    // A fresh first step, not the second one the earlier failure would have left.
    await tick(30 * 1000);
    expect(syncLibrary).toHaveBeenCalledTimes(4);
  });

  it("does not retry a failed server after unmount", async () => {
    intervalSetting = "0";
    const { unmount } = renderSync(SRV_A);
    await tick();
    await failRun(0, new Error("boom"));
    unmount();

    await tick(60 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useLibrarySync server switching", () => {
  it("syncs the server selected now, not the one the stopped run started for", async () => {
    const { rerender } = renderSync(SRV_A);
    await tick();

    rerender({ server: SRV_B });
    await tick();

    expect(calledServerIds()).toEqual(["a", "b"]);
  });

  it("starts nothing when the server was cleared while the run was in flight", async () => {
    const { rerender } = renderSync(SRV_A);
    await tick();

    rerender({ server: undefined });
    await tick();
    await settle(0);

    expect(syncLibrary).toHaveBeenCalledTimes(1);
  });

  it("re-syncs a server returned to, because only the latest id is claimed", async () => {
    const { rerender } = renderSync(SRV_A);
    await tick();
    await settle(0);

    rerender({ server: SRV_B });
    await tick();
    await settle(1);

    rerender({ server: SRV_A });
    await tick();

    expect(calledServerIds()).toEqual(["a", "b", "a"]);
  });

  it("does nothing at all without a server", async () => {
    const { result } = renderSync(undefined);
    await tick(60 * MINUTE);

    expect(syncLibrary).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(result.current.syncStatus).toBe("idle");
    expect(result.current.syncError).toBe("");
    expect(result.current.lastSyncedAt).toBeNull();
  });

  it("syncs and arms exactly one interval once a server arrives", async () => {
    const { rerender } = renderSync(undefined);
    await tick();

    rerender({ server: SRV_A });
    await tick();

    expect(syncLibrary).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("tears the interval down when the server is removed", async () => {
    const { result, rerender } = renderSync(SRV_A);
    await tick();
    await settle(0);

    rerender({ server: undefined });
    await tick(60 * MINUTE);

    expect(vi.getTimerCount()).toBe(0);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
    // Current behavior: the last server's status is not reset when it goes away.
    expect(result.current.syncStatus).toBe("done");
  });
});

describe("useLibrarySync auto-sync interval", () => {
  it("keeps syncing on each interval tick, bypassing the claimed-server guard", async () => {
    renderSync(SRV_A);
    await tick();
    await settle(0);

    await tick(5 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(2);
    await settle(1);

    await tick(5 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["0", false],
    ["-5", false],
    ["", false],
    [" ", false],
    ["abc", false],
    // parseInt is lenient: both of these arm an interval, which pins that the setting is unvalidated.
    ["5abc", true],
    ["2.7", true],
  ])("arms an interval for %j: %s", async (setting, armed) => {
    intervalSetting = setting;
    renderSync(SRV_A);
    await tick();
    await settle(0);

    expect(vi.getTimerCount()).toBe(armed ? 1 : 0);
  });

  it("rounds a fractional interval down to whole minutes", async () => {
    intervalSetting = "2.7";
    renderSync(SRV_A);
    await tick();
    await settle(0);

    // The interval is armed at mount, so `settle` has already consumed FANOUT_MS of it.
    await tick(2 * MINUTE - FANOUT_MS - 1);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(syncLibrary).toHaveBeenCalledTimes(2);
  });

  it("restarts the countdown when the stored interval arrives after first paint", async () => {
    intervalSetting = "5";
    const { rerender } = renderSync(SRV_A);
    await tick();
    await settle(0);

    await tick(4 * MINUTE);
    intervalSetting = "10";
    rerender({ server: SRV_A });
    await tick();

    // The 5-minute timer was cleared before firing; the 10-minute one starts from zero.
    await tick(1 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
    await tick(9 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(2);
  });

  it("keeps counting down when a new server object arrives each render", async () => {
    const { rerender } = renderSync(SRV_A);
    await tick();
    await settle(0);

    // App.tsx derives `server` from a react-query result, so an equal-but-new object is routine.
    // Re-arming on each one would reset the countdown before any 5-minute tick could land.
    for (let i = 0; i < 8; i++) {
      rerender({ server: { ...SRV_A } });
      await tick(4 * MINUTE);
      await settle(runs.length - 1);
    }

    expect(vi.getTimerCount()).toBe(1);
    // 32 simulated minutes at a 5-minute interval, plus the mount sync.
    expect(syncLibrary).toHaveBeenCalledTimes(7);
  });

  it("syncs the server selected now when a tick lands after a switch", async () => {
    const { rerender } = renderSync(SRV_A);
    await tick();
    await settle(0);

    rerender({ server: SRV_B });
    await tick();
    await settle(1);

    await tick(5 * MINUTE);
    expect(openRun(2).server.id).toBe("b");
  });

  it("holds exactly one interval across a remount", async () => {
    const first = renderSync(SRV_A);
    await tick();
    await settle(0);
    first.unmount();

    const second = renderSync(SRV_A);
    await tick();
    await settle(1);

    expect(vi.getTimerCount()).toBe(1);
    await tick(5 * MINUTE);
    expect(syncLibrary).toHaveBeenCalledTimes(3);
    second.unmount();
  });

  it("stops syncing after unmount", async () => {
    const { unmount } = renderSync(SRV_A);
    await tick();
    await settle(0);
    unmount();

    await tick(60 * MINUTE);
    expect(vi.getTimerCount()).toBe(0);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
  });

  it("bumps both staggered steps for a run that settles while mounted", async () => {
    renderSync(SRV_A);
    await tick();
    const before = fanoutTicks();

    await settle(0, { changed: { albums: true, playlists: true } });

    expect(fanoutTicks()).toEqual({ genres: before.genres + 1, playlists: before.playlists + 1 });
  });

  it("reads hearts again as soon as a running sync writes them", async () => {
    renderSync(SRV_A);
    await tick();
    const before = useLovedSessionStore.getState().refreshTick;

    act(() => vi.mocked(syncLibrary).mock.calls[0]?.[3]?.onLovedWritten?.());

    expect(useLovedSessionStore.getState().refreshTick).toBe(before + 1);
  });

  it("reads hearts again once for a run that only changed tracks, whose albums may now show loved", async () => {
    renderSync(SRV_A);
    await tick();
    const before = useLovedSessionStore.getState().refreshTick;

    await settle(0, { changed: { tracks: true } });

    expect(useLovedSessionStore.getState().refreshTick).toBe(before + 1);
  });

  it("refreshes the pins and Ctrl+K recents once for a run that changed the library or its artists", async () => {
    queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const refreshesOf = (key: string) =>
      invalidate.mock.calls.filter(([filters]) => filters?.queryKey?.[0] === key).length;
    const { result } = renderSync(SRV_A);
    await tick();

    await settle(0, { changed: { loved: true, playlists: true } });
    expect([refreshesOf(QK.pinsAll()[0]), refreshesOf(QK.recentsAll()[0])]).toEqual([0, 0]);

    act(() => void result.current.runSync(SRV_A));
    await settle(1, { changed: { artists: true } });
    expect([refreshesOf(QK.pinsAll()[0]), refreshesOf(QK.recentsAll()[0])]).toEqual([1, 1]);
  });

  it("reads the genre tree again once for a run that changed albums or tracks", async () => {
    queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const genreTreeRefreshes = () =>
      invalidate.mock.calls.filter(([filters]) => filters?.queryKey?.[1] === QK.genreTreeAll()[1]).length;
    const { result } = renderSync(SRV_A);
    await tick();

    await settle(0, { changed: { artists: true, loved: true } });
    expect(genreTreeRefreshes()).toBe(0);

    act(() => void result.current.runSync(SRV_A));
    await settle(1, { changed: { tracks: true } });
    expect(genreTreeRefreshes()).toBe(1);
  });

  it("reads Home's play counts again once for a run that changed albums or tracks", async () => {
    queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const refreshesOf = (key: readonly string[]) =>
      invalidate.mock.calls.filter(([filters]) => filters?.queryKey?.[1] === key[1]).length;
    const { result } = renderSync(SRV_A);
    await tick();

    await settle(0, { changed: { artists: true, loved: true } });
    expect([refreshesOf(QK.albumsListeningStatsAll()), refreshesOf(QK.albumsPartiallyHeardAll())]).toEqual([0, 0]);

    act(() => void result.current.runSync(SRV_A));
    await settle(1, { changed: { albums: true } });
    expect([refreshesOf(QK.albumsListeningStatsAll()), refreshesOf(QK.albumsPartiallyHeardAll())]).toEqual([1, 1]);
  });

  it("drops the settle fan-out for a sync that outlives its hook", async () => {
    const { unmount } = renderSync(SRV_A);
    await tick();
    const before = fanoutTicks();

    unmount();
    await settle(0, { changed: { albums: true, playlists: true } });

    expect(fanoutTicks()).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels the staggered fan-out when the hook goes away mid-stagger", async () => {
    const { unmount } = renderSync(SRV_A);
    await tick();

    // Settles far enough for the 300/600ms timers to be armed, then unmounts
    // before either of them fires.
    openRun(0).resolve({ changed: { albums: true, playlists: true } });
    await tick(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const before = fanoutTicks();

    unmount();
    await tick(FANOUT_MS);

    expect(fanoutTicks()).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useLibrarySync partial reporting", () => {
  it("reads as a list, not a chain of ands, past two skipped stages", async () => {
    const { result } = renderSync(SRV_A);
    await tick();
    await settle(0, { skippedStages: ["loved", "playlists", "artists"] });

    expect(result.current.syncStatus).toBe("partial");
    expect(result.current.syncError).toBe("Sync partial: loved, playlists and artists unchanged (server unreachable).");
  });

  it.each([
    [["loved"], "loved unchanged (server unreachable)"],
    [["loved", "playlists"], "loved and playlists unchanged (server unreachable)"],
  ])("keeps the short skipped-stage phrasings intact %j", async (stages, phrase) => {
    const { result } = renderSync(SRV_A);
    await tick();
    await settle(0, { skippedStages: stages });

    expect(result.current.syncError).toBe(`Sync partial: ${phrase}.`);
  });

  it("names the failed album and playlist counts in one phrase", async () => {
    const { result } = renderSync(SRV_A);
    await tick();
    await settle(0, { failedAlbums: 2, failedPlaylists: 1 });

    expect(result.current.syncError).toBe("Sync partial: failed to fetch tracks for 2 albums and 1 playlist.");
  });

  it("joins every partial reason into one sentence", async () => {
    const { result } = renderSync(SRV_A);
    await tick();
    await settle(0, {
      failedAlbums: 1,
      skippedStages: ["loved", "playlists", "artists"],
      albumTracksIncomplete: true,
    });

    expect(result.current.syncError).toBe(
      "Sync partial: failed to fetch tracks for 1 album; " +
        "loved, playlists and artists unchanged (server unreachable); " +
        "stopped reading album tracks early (server unreachable), the rest follow next sync.",
    );
  });
});

describe("useLibrarySync failure reporting", () => {
  it("reports an Error's message and leaves the last-synced stamp alone", async () => {
    const { result } = renderSync(SRV_A);
    await tick();
    await failRun(0, new Error("network down"));

    expect(result.current.syncStatus).toBe("error");
    expect(result.current.syncError).toBe("network down");
    expect(result.current.lastSyncedAt).toBeNull();
    expect(result.current.syncProgress).toBeNull();
    expect(consoleError).toHaveBeenCalledWith("Sync failed:", expect.any(Error));
  });

  it.each([
    ["nope", "nope"],
    [{ code: 1 }, "[object Object]"],
  ])("stringifies a non-Error rejection %j", async (thrown, message) => {
    const { result } = renderSync(SRV_A);
    await tick();
    await failRun(0, thrown);

    expect(result.current.syncStatus).toBe("error");
    expect(result.current.syncError).toBe(message);
  });

  it("clears a previous error when the next run starts", async () => {
    const { result } = renderSync(SRV_A);
    await tick();
    await failRun(0, new Error("boom"));

    await tick(5 * MINUTE);
    expect(result.current.syncStatus).toBe("syncing");
    expect(result.current.syncError).toBe("");
  });
});

describe("useLibrarySync retry countdown", () => {
  it("stamps when the scheduled retry will land", async () => {
    intervalSetting = "0";
    const { result } = renderSync(SRV_A);
    await tick();
    const armedAt = Date.now();
    await failRun(0, new Error("boom"));

    expect(result.current.nextRetryAt).toBe(armedAt + 30 * 1000);
  });

  it("moves the stamp on to the next backoff step after a second failure", async () => {
    intervalSetting = "0";
    const { result } = renderSync(SRV_A);
    await tick();
    await failRun(0, new Error("boom"));
    await tick(30 * 1000);

    const armedAt = Date.now();
    await failRun(1, new Error("boom"));

    expect(result.current.nextRetryAt).toBe(armedAt + 2 * MINUTE);
  });

  it("clears the stamp once the backoff is spent, so the banner stops promising a retry", async () => {
    intervalSetting = "0";
    const { result } = renderSync(SRV_A);
    await tick();

    await failRun(0, new Error("permanent"));
    await tick(30 * 1000);
    await failRun(1, new Error("permanent"));
    await tick(2 * MINUTE);
    await failRun(2, new Error("permanent"));
    await tick(5 * MINUTE);
    await failRun(3, new Error("permanent"));

    expect(result.current.syncStatus).toBe("error");
    expect(result.current.nextRetryAt).toBeNull();
  });

  it("clears the stamp when the next run starts", async () => {
    intervalSetting = "0";
    const { result } = renderSync(SRV_A);
    await tick();
    await failRun(0, new Error("boom"));
    expect(result.current.nextRetryAt).not.toBeNull();

    await tick(30 * 1000);

    expect(result.current.syncStatus).toBe("syncing");
    expect(result.current.nextRetryAt).toBeNull();
  });

  it("clears the stamp when the retry fires for a server no longer selected", async () => {
    intervalSetting = "0";
    const { result, rerender } = renderSync(SRV_A);
    await tick();
    await failRun(0, new Error("boom"));
    expect(result.current.nextRetryAt).not.toBeNull();

    rerender({ server: undefined });
    await tick(30 * 1000);

    expect(syncLibrary).toHaveBeenCalledTimes(1);
    expect(result.current.nextRetryAt).toBeNull();
  });
});

describe("useLibrarySync stopping a run", () => {
  it("stops the old server's run on a switch and syncs the new one right away", async () => {
    const { rerender } = renderSync(SRV_A);
    await tick();

    rerender({ server: SRV_B });
    await tick();

    expect(openRun(0).signal?.aborted).toBe(true);
    expect(calledServerIds()).toEqual(["a", "b"]);
    expect(openRun(1).signal?.aborted).toBe(false);
  });

  it("does not report a stopped run as a failure or retry it", async () => {
    const { result, rerender } = renderSync(SRV_A);
    await tick();

    rerender({ server: SRV_B });
    await tick(60 * MINUTE);

    expect(result.current.syncStatus).toBe("syncing");
    expect(result.current.syncError).toBe("");
    expect(result.current.nextRetryAt).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
    expect(calledServerIds()).toEqual(["a", "b"]);
  });

  it("stops the run when the server is cleared", async () => {
    const { result, rerender } = renderSync(SRV_A);
    await tick();

    rerender({ server: undefined });
    await tick();

    expect(openRun(0).signal?.aborted).toBe(true);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
    expect(result.current.syncStatus).toBe("idle");
  });

  it("stops the run on unmount", async () => {
    const { unmount } = renderSync(SRV_A);
    await tick();

    unmount();

    expect(openRun(0).signal?.aborted).toBe(true);
  });

  it("leaves a run alone when the same server arrives as a new object", async () => {
    const { rerender } = renderSync(SRV_A);
    await tick();

    rerender({ server: { ...SRV_A } });
    await tick();

    expect(openRun(0).signal?.aborted).toBe(false);
    expect(syncLibrary).toHaveBeenCalledTimes(1);
  });

  it("still syncs once under StrictMode's mount, unmount, mount", async () => {
    renderHook(() => useLibrarySync(SRV_A), {
      reactStrictMode: true,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    await tick();

    const liveRuns = runs.filter((run) => run.signal?.aborted !== true);
    expect(liveRuns).toHaveLength(1);
  });
});

describe("useLibrarySync requests from elsewhere", () => {
  it("runs a full sync for the selected server once the run in flight settles", async () => {
    renderSync(SRV_A);
    await tick();

    act(() => {
      requestLibrarySync("a");
      requestLibrarySync("a");
    });
    await settle(0);

    expect(syncLibrary).toHaveBeenCalledTimes(2);
    expect(syncOptionsOf(1)).toEqual({});
  });

  it("starts the sync at once when none is running", async () => {
    renderSync(SRV_A);
    await tick();
    await settle(0);

    act(() => requestLibrarySync("a"));

    expect(syncLibrary).toHaveBeenCalledTimes(2);
  });

  it("ignores a request for a server that is not selected", async () => {
    renderSync(SRV_A);
    await tick();
    await settle(0);

    act(() => requestLibrarySync("b"));

    expect(syncLibrary).toHaveBeenCalledTimes(1);
  });

  it("stops listening once unmounted, under StrictMode too", async () => {
    const { unmount } = renderHook(() => useLibrarySync(SRV_A), {
      reactStrictMode: true,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    await tick();
    for (const run of runs) run.resolve();
    await tick(FANOUT_MS);
    const callsBefore = vi.mocked(syncLibrary).mock.calls.length;

    act(() => requestLibrarySync("a"));
    expect(vi.mocked(syncLibrary).mock.calls.length).toBe(callsBefore + 1);
    await settle(runs.length - 1);

    unmount();
    act(() => requestLibrarySync("a"));
    expect(vi.mocked(syncLibrary).mock.calls.length).toBe(callsBefore + 1);
  });
});
