// @vitest-environment jsdom
/**
 * Baseline coverage for `src/hooks/useScrobble.ts` - the producer that puts a play into
 * `scrobble_queue` once the threshold is crossed. The drain side is `useScrobbleFlush.test.ts`.
 *
 * Regression pinned: known-issues "A claim stamped when work starts, and cleared only when it
 * succeeds, is permanent after the first failure". The stamp on entry is deliberate (it is what
 * stops a second row per play), so the rejection path owes it a decision, and the retry it arms
 * has to be bounded or a locked database turns the 200ms position tick into a hot write loop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../../test/mocks/tauri")).eventModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("../../../clients/navidrome", async () => {
  const actual = await vi.importActual<typeof import("../../../clients/navidrome")>("../../../clients/navidrome");
  return { ...actual, reportNowPlaying: vi.fn().mockResolvedValue(undefined) };
});

import { act, cleanup, renderHook } from "@testing-library/react";
import { reportNowPlaying } from "../../../clients/navidrome";
import type { NavidromeCredential } from "../../../clients/navidromeUrls";
import { getDb } from "../../../db";
import type { ServerWithCredential } from "../../../hooks/useServer";
import { __resetSettingCache, useSetting } from "../../../hooks/useSetting";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import type { Server } from "../../../types/server";
import { usePlayerStore } from "../store/player";
import type { CurrentTrack } from "../store/playerTypes";
import { useScrobble } from "./useScrobble";

const SRV: Server = {
  id: "srv-a",
  type: "navidrome",
  url: "https://music.example",
  alt_url: null,
  display_name: "Home",
  username: "marcel",
  created_at: "2026-01-01T00:00:00Z",
};

const CRED: NavidromeCredential = { type: "md5", token: "tok", salt: "salt" };
const SWC: ServerWithCredential = { server: SRV, credential: CRED };

/** 200s long, so the default 50% threshold is crossed at 100s elapsed. */
function makeTrack(id = "srv-a:t1"): CurrentTrack {
  return { id, title: `Track ${id}`, artist: "Artist", duration: 200, albumId: "srv-a:alb", album: "Album" };
}

// One object for the whole render, as the player store hands over: a fresh one per render re-runs the effect.
const TRACK = makeTrack();

let db: FakeDatabase;
let consoleError: ReturnType<typeof vi.spyOn>;

function queueRows(): { track_id: string }[] {
  return db.raw.prepare("SELECT track_id FROM scrobble_queue ORDER BY id").all() as { track_id: string }[];
}

/** Every `INSERT INTO scrobble_queue` attempted, successful or not. */
function insertAttempts(): number {
  return db.queryLog.filter((q) => q.sql.startsWith("INSERT INTO scrobble_queue")).length;
}

/**
 * Makes every `scrobble_queue` insert reject, as a locked database or a full disk would.
 * Other statements (the settings reads) go through untouched.
 */
function failQueueWrites() {
  const real = db.execute.bind(db);
  db.execute = (sql: string, binds?: unknown[]) => {
    if (sql.trim().startsWith("INSERT INTO scrobble_queue")) {
      db.queryLog.push({ kind: "execute", sql: sql.trim() });
      return Promise.reject(new Error("database is locked"));
    }
    return real(sql, binds);
  };
}

/**
 * Drives one position poll after playing up to `elapsed`: the clock moves by the distance
 * played, as it does under real playback, and the store's `elapsed` moving re-runs the effect.
 */
async function tickTo(elapsed: number) {
  const played = Math.max(0, elapsed - usePlayerStore.getState().elapsed);
  vi.setSystemTime(Date.now() + played * 1000);
  await act(async () => {
    usePlayerStore.setState({ elapsed });
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Moves the playhead with no time passing, as dragging the seek bar does. */
async function seekTo(elapsed: number) {
  await act(async () => {
    usePlayerStore.setState({ elapsed });
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  __resetSettingCache();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as never);
  usePlayerStore.setState({ elapsed: 0, playStartedAt: 1000, isPlaying: false });
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  consoleError.mockRestore();
  vi.clearAllMocks();
});

describe("useScrobble", () => {
  it("queues the play once the threshold is crossed", async () => {
    const track = makeTrack();
    renderHook(() => useScrobble(track, SWC));

    await tickTo(50);
    expect(queueRows()).toHaveLength(0);

    await tickTo(120);
    expect(queueRows().map((r) => r.track_id)).toEqual(["srv-a:t1"]);
  });

  it("queues a paused play at once when the threshold is lowered below what was heard", async () => {
    const track = makeTrack();
    renderHook(() => useScrobble(track, SWC));
    const setting = renderHook(() => useSetting("scrobble.threshold_percent", "50"));
    await tickTo(50);
    expect(queueRows()).toHaveLength(0);

    await act(async () => {
      await setting.result.current[1]("20");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(queueRows().map((r) => r.track_id)).toEqual(["srv-a:t1"]);
  });

  it("waits for the stored thresholds before judging a play against the defaults", async () => {
    await db.execute("INSERT INTO settings (key, value) VALUES ('scrobble.threshold_percent', '90')");
    let releaseSettings = () => {};
    const settingsHeld = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    const realSelect = db.select.bind(db);
    db.select = (async (sql: string, binds?: unknown[]) => {
      if (sql.includes("FROM settings")) await settingsHeld;
      return realSelect(sql, binds);
    }) as typeof db.select;
    const track = makeTrack();
    renderHook(() => useScrobble(track, SWC));

    await tickTo(120);
    expect(queueRows()).toHaveLength(0);

    await act(async () => {
      releaseSettings();
      await settingsHeld;
    });
    await tickTo(150);
    expect(queueRows()).toHaveLength(0);

    await tickTo(185);
    expect(queueRows().map((r) => r.track_id)).toEqual(["srv-a:t1"]);
  });

  it("does not count a seek past the threshold as listening", async () => {
    const track = makeTrack();
    renderHook(() => useScrobble(track, SWC));

    await tickTo(10);
    await seekTo(150);
    await tickTo(160);

    expect(queueRows()).toHaveLength(0);
  });

  it("adds up the listening on either side of a seek", async () => {
    const track = makeTrack();
    renderHook(() => useScrobble(track, SWC));

    await tickTo(60);
    await seekTo(150);
    await tickTo(185);
    expect(queueRows()).toHaveLength(0);

    await tickTo(190);
    expect(queueRows()).toHaveLength(1);
  });

  it("writes exactly one row however many position polls follow the threshold", async () => {
    const track = makeTrack();
    renderHook(() => useScrobble(track, SWC));

    for (const elapsed of [120, 130, 140, 150, 160]) await tickTo(elapsed);

    expect(insertAttempts()).toBe(1);
    expect(queueRows()).toHaveLength(1);
  });

  it("retries on the next position poll when the queue write fails", async () => {
    failQueueWrites();
    const track = makeTrack();
    renderHook(() => useScrobble(track, SWC));

    await tickTo(120);
    expect(insertAttempts()).toBe(1);

    await tickTo(130);
    expect(insertAttempts()).toBe(2);
  });

  it("writes the row when a retry finds the database healthy again", async () => {
    const real = db.execute.bind(db);
    let failNext = true;
    db.execute = (sql: string, binds?: unknown[]) => {
      if (failNext && sql.trim().startsWith("INSERT INTO scrobble_queue")) {
        failNext = false;
        db.queryLog.push({ kind: "execute", sql: sql.trim() });
        return Promise.reject(new Error("database is locked"));
      }
      return real(sql, binds);
    };

    renderHook(() => useScrobble(TRACK, SWC));

    await tickTo(120);
    expect(queueRows()).toHaveLength(0);

    await tickTo(130);
    expect(queueRows().map((r) => r.track_id)).toEqual(["srv-a:t1"]);

    for (const elapsed of [140, 150, 160]) await tickTo(elapsed);
    expect(queueRows()).toHaveLength(1);
  });

  it("does not queue the play twice when a committed write reports failure", async () => {
    // A rejection cannot tell "never applied" from "applied, response lost". The retry has to
    // assume the row may be there, or one play is sent to the server twice.
    const real = db.execute.bind(db);
    let poisonNext = true;
    db.execute = async (sql: string, binds?: unknown[]) => {
      if (poisonNext && sql.trim().startsWith("INSERT INTO scrobble_queue")) {
        poisonNext = false;
        await real(sql, binds);
        throw new Error("connection lost");
      }
      return real(sql, binds);
    };

    renderHook(() => useScrobble(TRACK, SWC));

    await tickTo(120);
    expect(queueRows()).toHaveLength(1);

    for (const elapsed of [130, 140, 150]) await tickTo(elapsed);
    expect(queueRows()).toHaveLength(1);
  });

  it("gives up after a bounded number of failed writes instead of retrying every poll", async () => {
    failQueueWrites();
    renderHook(() => useScrobble(TRACK, SWC));

    for (const elapsed of [120, 125, 130, 135, 140, 145, 150, 155, 160]) await tickTo(elapsed);

    expect(insertAttempts()).toBe(3);
  });

  it("retries again for the next play after a previous play exhausted its attempts", async () => {
    failQueueWrites();
    const { rerender } = renderHook(({ track }: { track: CurrentTrack }) => useScrobble(track, SWC), {
      initialProps: { track: makeTrack() },
    });

    for (const elapsed of [120, 125, 130, 135, 140]) await tickTo(elapsed);
    expect(insertAttempts()).toBe(3);

    await act(async () => {
      usePlayerStore.setState({ elapsed: 0, playStartedAt: 2000 });
      await Promise.resolve();
    });
    rerender({ track: makeTrack("srv-a:t2") });

    await tickTo(120);
    expect(insertAttempts()).toBe(4);
  });
});

describe("useScrobble now-playing reporting", () => {
  /** Flips the store's playing flag and lets the effect it re-runs settle. */
  async function setPlaying(isPlaying: boolean) {
    await act(async () => {
      usePlayerStore.setState({ isPlaying });
      await Promise.resolve();
    });
  }

  function reportedIds(): string[] {
    return vi.mocked(reportNowPlaying).mock.calls.map((c) => c[3]);
  }

  it("tells the server which track is playing once playback starts", async () => {
    renderHook(() => useScrobble(TRACK, SWC));

    await setPlaying(true);

    expect(reportedIds()).toEqual(["t1"]);
  });

  it("says nothing about a restored track that is not playing", async () => {
    // Queue restore writes currentTrack with the player stopped. Reporting it would tell
    // Navidrome a track is playing the moment Canon launches, before anyone pressed play.
    renderHook(() => useScrobble(TRACK, SWC));

    await tickTo(0);

    expect(reportNowPlaying).not.toHaveBeenCalled();
  });

  it("tells the server again when playback resumes after a pause", async () => {
    // Navidrome expires its now-playing entry on a timer, so a pause long enough to
    // outlast it leaves the server saying nothing is playing until the next report.
    renderHook(() => useScrobble(TRACK, SWC));

    await setPlaying(true);
    expect(reportNowPlaying).toHaveBeenCalledTimes(1);

    await setPlaying(false);
    expect(reportNowPlaying).toHaveBeenCalledTimes(1);

    await setPlaying(true);
    expect(reportedIds()).toEqual(["t1", "t1"]);
  });

  it("reports once per play however many position polls follow", async () => {
    renderHook(() => useScrobble(TRACK, SWC));

    await setPlaying(true);
    for (const elapsed of [20, 40, 60, 80, 100]) await tickTo(elapsed);

    expect(reportNowPlaying).toHaveBeenCalledTimes(1);
  });

  it("reports the next track without waiting for a pause in between", async () => {
    const { rerender } = renderHook(({ track }: { track: CurrentTrack }) => useScrobble(track, SWC), {
      initialProps: { track: makeTrack() },
    });

    await setPlaying(true);

    // The store writes currentTrack and playStartedAt in one set(), so they reach the
    // hook in a single commit; splitting them here would report the outgoing track again.
    await act(async () => {
      usePlayerStore.setState({ elapsed: 0, playStartedAt: 2000 });
      rerender({ track: makeTrack("srv-a:t2") });
      await Promise.resolve();
    });

    expect(reportedIds()).toEqual(["t1", "t2"]);
  });

  it("withdraws the outgoing track's report when the next track starts", async () => {
    const { rerender } = renderHook(({ track }: { track: CurrentTrack }) => useScrobble(track, SWC), {
      initialProps: { track: makeTrack() },
    });
    await setPlaying(true);

    await act(async () => {
      usePlayerStore.setState({ elapsed: 0, playStartedAt: 2000 });
      rerender({ track: makeTrack("srv-a:t2") });
      await Promise.resolve();
    });

    const signals = vi.mocked(reportNowPlaying).mock.calls.map((c) => c[5]);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
  });

  it("withdraws a pending report on unmount", async () => {
    const { unmount } = renderHook(() => useScrobble(TRACK, SWC));
    await setPlaying(true);

    unmount();

    expect(vi.mocked(reportNowPlaying).mock.calls[0]?.[5]?.aborted).toBe(true);
  });

  it("says nothing about a track belonging to another server", async () => {
    renderHook(() => useScrobble(makeTrack("srv-b:t9"), SWC));

    await setPlaying(true);

    expect(reportNowPlaying).not.toHaveBeenCalled();
  });
});
