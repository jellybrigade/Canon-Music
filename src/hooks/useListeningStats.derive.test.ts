// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({ getDb: vi.fn() }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { getDb } from "../db";
import { createMigratedTestDb, type FakeDatabase } from "../test/sqlite";
import { type AlbumStatRow, deriveListeningLists, type PartialAlbumRow, useListeningStats } from "./useListeningStats";

let db: FakeDatabase;

beforeEach(async () => {
  vi.clearAllMocks();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as never);
});

afterEach(() => {
  cleanup();
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, children);
}

function seedAlbum(id: string, options: { playCount?: number; playedAt?: string | null; name?: string } = {}): void {
  db.raw
    .prepare(
      `INSERT INTO albums (id, server_id, server_type, name, artist, artwork_url, play_count, played_at)
       VALUES (?, 's', 'navidrome', ?, 'Artist', 'art', ?, ?)`,
    )
    .run(id, options.name ?? id, options.playCount ?? 0, options.playedAt ?? null);
}

function seedTrack(id: string, albumId: string, playCount = 0): void {
  db.raw
    .prepare(
      `INSERT INTO tracks (id, server_id, server_type, title, album_id, disc_number, track_number, play_count)
       VALUES (?, 's', 'navidrome', ?, ?, 1, 1, ?)`,
    )
    .run(id, id, albumId, playCount);
}

function scrobbled(trackId: string, scrobbledAt: string): void {
  db.raw
    .prepare("INSERT INTO scrobble_history (track_id, timestamp, scrobbled_at) VALUES (?, ?, ?)")
    .run(trackId, Date.parse(`${scrobbledAt}Z`), scrobbledAt);
}

function queuedOffline(trackId: string): void {
  db.raw
    .prepare("INSERT INTO scrobble_queue (track_id, title, artist, timestamp) VALUES (?, 't', 'a', 1)")
    .run(trackId);
}

async function mountStats() {
  const hook = renderHook(() => useListeningStats("s"), { wrapper });
  await waitFor(() => expect(hook.result.current.isLoading).toBe(false));
  return hook.result;
}

function stat(id: string, plays: number, lastPlayed: string): AlbumStatRow {
  return { id, server_id: "s", name: id, artist: null, year: null, artwork_url: "art", plays, last_played: lastPlayed };
}

function partial(id: string, heard: number, total: number): PartialAlbumRow {
  return { id, server_id: "s", name: id, artist: null, year: null, artwork_url: "art", heard, total };
}

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe("Home play history lists", () => {
  const cutoff = "2026-11-14T00:00:00.000Z";

  it("puts albums heard since the cutoff on repeat and the rest in rediscover, oldest first", () => {
    const stats = [stat("recent", 9, "2026-12-01T00:00:00Z"), stat("old", 5, "2025-01-01T00:00:00Z")];
    stats.push(stat("older", 4, "2024-01-01T00:00:00Z"));
    const lists = deriveListeningLists(stats, [], cutoff);
    expect(ids(lists.onRepeat)).toEqual(["recent"]);
    expect(ids(lists.rediscover)).toEqual(["older", "old"]);
  });

  it("keeps hidden gems to albums with one to three plays, oldest first", () => {
    const stats = [stat("four", 4, "2020"), stat("three", 3, "2023"), stat("one", 1, "2021")];
    expect(ids(deriveListeningLists(stats, [], cutoff).hiddenGem)).toEqual(["one", "three"]);
  });

  it("orders the vault least recently played first", () => {
    const stats = [stat("b", 2, "2024"), stat("a", 9, "2021"), stat("c", 1, "2026")];
    expect(ids(deriveListeningLists(stats, [], cutoff).vault)).toEqual(["a", "b", "c"]);
  });

  it("counts an album almost done from half its tracks heard", () => {
    const partials = [partial("half", 2, 4), partial("under", 1, 3), partial("most", 3, 4)];
    expect(ids(deriveListeningLists([], partials, cutoff).almostDone)).toEqual(["half", "most"]);
  });
});

describe("Home play history reads", () => {
  it("dates an album by the later of a Canon scrobble and the server's last play", async () => {
    seedAlbum("local-later", { playCount: 2, playedAt: "2026-01-01T00:00:00Z" });
    seedTrack("t1", "local-later");
    scrobbled("t1", "2026-06-01 10:00:00");
    seedAlbum("server-only", { playCount: 1, playedAt: "2026-03-01T00:00:00Z" });

    const result = await mountStats();

    expect(result.current.stats.map((s) => [s.id, s.last_played])).toEqual([
      ["local-later", "2026-06-01T10:00:00Z"],
      ["server-only", "2026-03-01T00:00:00Z"],
    ]);
  });

  it("counts plays waiting offline toward an album's plays", async () => {
    seedAlbum("queued", { playCount: 1, playedAt: "2026-01-01T00:00:00Z" });
    seedTrack("q1", "queued");
    queuedOffline("q1");
    queuedOffline("q1");

    const result = await mountStats();

    expect(result.current.stats.map((s) => [s.id, s.plays])).toEqual([["queued", 3]]);
  });

  it("breaks ties in plays and album names by album id", async () => {
    seedAlbum("b", { playCount: 2, name: "Same" });
    seedAlbum("a", { playCount: 2, name: "Same" });
    for (const albumId of ["b", "a"]) {
      seedTrack(`${albumId}:1`, albumId, 1);
      seedTrack(`${albumId}:2`, albumId, 0);
    }

    const result = await mountStats();

    expect(ids(result.current.stats)).toEqual(["a", "b"]);
    expect(ids(result.current.finishTheAlbum)).toEqual(["a", "b"]);
  });

  it("counts a track played offline as heard toward finishing its album", async () => {
    seedAlbum("offline");
    seedTrack("o1", "offline");
    seedTrack("o2", "offline");
    queuedOffline("o1");

    const result = await mountStats();

    expect(result.current.finishTheAlbum.map((a) => [a.id, a.heard, a.total])).toEqual([["offline", 1, 2]]);
  });

  it("reports a failed partly-heard read instead of showing no plays", async () => {
    seedAlbum("played", { playCount: 1 });
    const select = db.select.bind(db);
    vi.spyOn(db, "select").mockImplementation((sql, binds) =>
      /AS heard/.test(sql) ? Promise.reject(new Error("disk I/O error")) : select(sql, binds),
    );

    const result = await mountStats();

    expect(result.current.error).toEqual(new Error("disk I/O error"));
  });
});
