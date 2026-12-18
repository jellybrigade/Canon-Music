// @vitest-environment jsdom
vi.mock("@tauri-apps/api/core", async () => (await import("../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../test/mocks/tauri")).eventModule);
vi.mock("../db", () => ({ getDb: vi.fn() }));
vi.mock("../lib/albumTracks", () => ({ loadAlbumTracksForPlay: vi.fn() }));

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "../db";
import { usePlayerStore } from "../features/playback/store/player";
import { loadAlbumTracksForPlay } from "../lib/albumTracks";
import { createMigratedTestDb, type FakeDatabase } from "../test/sqlite";
import type { AlbumRow, TrackRow } from "../types/library";
import { usePlayAlbum } from "./usePlayAlbum";
import type { ServerWithCredential } from "./useServer";
import { __resetSettingCache } from "./useSetting";

let db: FakeDatabase;
const playQueue = vi.fn(() => Promise.resolve());
const addToQueue = vi.fn();
const serverWithCred = {
  server: { id: "s1", url: "http://nd", username: "u" },
  credential: "secret",
} as unknown as ServerWithCredential;
const album = { id: "s1:a1", name: "Album", artwork_url: null } as unknown as AlbumRow;
const track = { id: "s1:t1", title: "One", artist: null, duration: 100 } as unknown as TrackRow;

beforeEach(async () => {
  __resetSettingCache();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(loadAlbumTracksForPlay).mockResolvedValue([track]);
  playQueue.mockClear();
  addToQueue.mockClear();
  usePlayerStore.setState({ playQueue, addToQueue });
});

afterEach(() => {
  cleanup();
});

describe("usePlayAlbum", () => {
  it("follows the stored play action when clicked before the setting is read", async () => {
    db.raw.prepare("INSERT INTO settings (key, value) VALUES ('album.play_action', 'queue_last')").run();
    const { result } = renderHook(() => usePlayAlbum(serverWithCred));

    await act(async () => {
      await result.current(album);
    });

    expect(playQueue).toHaveBeenCalledTimes(0);
    expect(addToQueue).toHaveBeenCalledTimes(1);
  });
});
