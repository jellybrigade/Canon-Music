// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../test/mocks/tauri")).eventModule);
vi.mock("../../db", () => ({ getDb: vi.fn() }));

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { getDb } from "../../db";
import { resetTauriMocks } from "../../test/mocks/tauri";
import { createMigratedTestDb, type FakeDatabase } from "../../test/sqlite";
import { usePlayerStore } from "../playback/store/player";
import type { CurrentTrack } from "../playback/store/playerTypes";
import { usePlaylistResumeRecorder } from "./usePlaylistResumeRecorder";

let db: FakeDatabase;

beforeEach(async () => {
  resetTauriMocks();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as never);
  usePlayerStore.setState({ currentTrack: null, isPlaying: false, playStartedAt: 0 });
});

afterEach(() => {
  cleanup();
});

function fromPlaylist(position: number, playlistId = "pl"): CurrentTrack {
  return {
    id: `t${position}`,
    title: `Track ${position}`,
    artist: null,
    duration: 100,
    playlistEntry: { playlistId, position },
  };
}

let startedAt = 0;
/** The player's own sequence: a track is loaded first, and heard once it actually plays. */
function load(track: CurrentTrack) {
  startedAt += 1;
  act(() => usePlayerStore.setState({ currentTrack: track, isPlaying: false, playStartedAt: startedAt }));
}
function plays() {
  act(() => usePlayerStore.setState({ isPlaying: true }));
}
function pauses() {
  act(() => usePlayerStore.setState({ isPlaying: false }));
}

function resumeRow(playlistId = "pl") {
  return db.raw
    .prepare("SELECT last_track_id, track_position FROM playlist_resume WHERE playlist_id = ?")
    .get(playlistId);
}

function resumeWrites(): number {
  return db.queryLog.filter((q) => q.kind === "execute" && q.sql.includes("playlist_resume")).length;
}

describe("a playlist's resume point", () => {
  it("is the last track heard from that playlist, through Play All and as the queue advances", async () => {
    renderHook(() => usePlaylistResumeRecorder());

    load(fromPlaylist(0));
    plays();
    await waitFor(() => expect(resumeRow()).toEqual({ last_track_id: "t0", track_position: 0 }));

    load(fromPlaylist(1));
    plays();
    await waitFor(() => expect(resumeRow()).toEqual({ last_track_id: "t1", track_position: 1 }));
  });

  it("stays on the last heard track while a later one only loads", async () => {
    renderHook(() => usePlaylistResumeRecorder());
    load(fromPlaylist(0));
    plays();
    await waitFor(() => expect(resumeRow()).toEqual({ last_track_id: "t0", track_position: 0 }));

    load(fromPlaylist(1));
    await act(async () => {});

    expect(resumeRow()).toEqual({ last_track_id: "t0", track_position: 0 });
  });

  it("is left alone by a track queued from elsewhere", async () => {
    renderHook(() => usePlaylistResumeRecorder());
    load(fromPlaylist(2));
    plays();
    await waitFor(() => expect(resumeRow()).toEqual({ last_track_id: "t2", track_position: 2 }));

    load({ id: "other", title: "Other", artist: null, duration: 100 });
    plays();
    await act(async () => {});

    expect(resumeRow()).toEqual({ last_track_id: "t2", track_position: 2 });
  });

  it("writes once per track heard, not again on pause and resume", async () => {
    const { unmount } = renderHook(() => usePlaylistResumeRecorder());
    load(fromPlaylist(0));
    plays();
    await waitFor(() => expect(resumeRow()).toBeDefined());
    pauses();
    plays();
    await act(async () => {});
    expect(resumeWrites()).toBe(1);

    unmount();
    load(fromPlaylist(1));
    plays();
    await act(async () => {});
    expect(resumeWrites()).toBe(1);
  });
});
