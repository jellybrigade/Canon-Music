// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db", () => ({ getDb: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../../../lib/rateLimiter", () => ({ makeRateLimiter: () => async () => {} }));
vi.mock("../../../lib/mbRetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/mbRetry")>()),
  mbRetryDelayMs: () => 0,
}));
vi.mock("../../../clients/lastfm", () => ({
  fetchArtistInfo: vi.fn().mockResolvedValue({
    bio: "bio",
    listeners: 1,
    playcount: 2,
    similar: [],
    topTags: [],
    imageUrl: null,
  }),
}));
vi.mock("../lib/tagNormalize", () => ({
  normalizeAlbum: vi.fn().mockResolvedValue(undefined),
  renormalizeAlbum: vi.fn().mockResolvedValue(undefined),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { fetchArtistInfo } from "../../../clients/lastfm";
import { getDb } from "../../../db";
import { __resetSettingCache } from "../../../hooks/useSetting";
import { MB_MAX_ATTEMPTS } from "../../../lib/mbRetry";
import { QK } from "../../../lib/queryKeys";
import { SESSION_STATE_KEYS } from "../../../lib/sessionStateKeys";
import { createMigratedTestDb, type FakeDatabase, holdSettingReads } from "../../../test/sqlite";
import { MAX_CONSECUTIVE_IDENTIFY_ERRORS, readIdentifyCandidates } from "../../enrichment/lib/backgroundIdentify";
import { stopPullRuns } from "../lib/pullRun";
import { normalizeAlbum, renormalizeAlbum } from "../lib/tagNormalize";
import { useTagsStore } from "../store/tags";
import { runEnrichment, useBackgroundNormalizer } from "./useBackgroundNormalizer";

const SERVER = "srv-a";
let db: FakeDatabase;
let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

const releaseJson = (id: string) => ({
  id,
  title: id,
  date: "2020-01-01",
  "release-group": { id: `group-of-${id}` },
  media: [{ "track-count": 1 }],
  genres: [],
});
const groupJson = (id: string) => ({
  id,
  title: id,
  "first-release-date": "2020-01-01",
  "primary-type": "Album",
  "artist-credit": [{ name: "Artist", artist: { id: "artist-mbid", name: "Artist" } }],
  releases: [],
});

// A tagged release named "bad-*" answers 502 every attempt; any other tagged release confirms; a search finds nothing.
async function answer(input: unknown): Promise<Response> {
  const url = String(input);
  const release = /\/release\/([^?/]+)/.exec(url)?.[1];
  if (release?.startsWith("bad-")) return new Response("", { status: 502 });
  if (release) return new Response(JSON.stringify(releaseJson(release)), { status: 200 });
  const group = /\/release-group\/([^?/]+)/.exec(url)?.[1];
  if (group) return new Response(JSON.stringify(groupJson(group)), { status: 200 });
  return new Response(JSON.stringify({ "release-groups": [] }), { status: 200 });
}

const mbCalls = () => vi.mocked(tauriFetch).mock.calls.length;
const now = () => Math.floor(Date.now() / 1000);
const DAY_SECONDS = 86_400;

/** Holds every MusicBrainz answer until the returned function is called. */
function holdMusicBrainz(): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(tauriFetch).mockImplementation(async (input) => {
    await held;
    return answer(input);
  });
  return release;
}

function addStaleArtists(count: number) {
  const insertArtist = db.raw.prepare(
    "INSERT INTO artists (id, server_id, server_type, name) VALUES (?, 'srv-a', 'navidrome', ?)",
  );
  for (let i = 0; i < count; i++) insertArtist.run(`srv-a:extra-${i}`, `extra ${i}`);
}

function addAlbum(
  id: string,
  { server = SERVER, tag = null, isStale = false }: { server?: string; tag?: string | null; isStale?: boolean } = {},
) {
  db.raw
    .prepare(
      "INSERT INTO albums (id, server_id, server_type, name, artist, mb_release_id, computed_at) VALUES (?, ?, 'navidrome', ?, 'Artist', ?, ?)",
    )
    .run(id, server, id, tag, isStale ? null : now());
  db.raw
    .prepare(
      "INSERT INTO tracks (id, server_id, server_type, title, album_id, duration) VALUES (?, ?, 'navidrome', 'T', ?, 200)",
    )
    .run(`track-of-${id}`, server, id);
}

const identifiedGroup = (albumId: string) =>
  (
    db.raw.prepare("SELECT mb_release_group_id FROM album_identity WHERE album_id = ?").get(albumId) as
      | { mb_release_group_id: string | null }
      | undefined
  )?.mb_release_group_id ?? null;

const artistEnriched = () =>
  db.raw.prepare("SELECT enriched_at FROM artist_identity WHERE artist_name = 'slowdive'").get() !== undefined;

beforeEach(async () => {
  __resetSettingCache();
  queryClient = new QueryClient();
  db = await createMigratedTestDb();
  vi.mocked(getDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof getDb>>);
  vi.mocked(tauriFetch).mockImplementation(answer);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  useTagsStore.setState({ pullProgress: null, enrichmentPending: null });
  db.raw
    .prepare("INSERT INTO artists (id, server_id, server_type, name) VALUES ('srv-a:ar-1', 'srv-a', 'navidrome', ?)")
    .run("slowdive");
});

afterEach(async () => {
  // The pass is fire-and-forget; let it settle so the next test's pass isn't refused as already running.
  await waitFor(() => expect(useTagsStore.getState().pullProgress).toBeNull());
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(tauriFetch).mockReset();
  vi.mocked(normalizeAlbum).mockClear();
  vi.mocked(renormalizeAlbum).mockClear();
  vi.mocked(fetchArtistInfo).mockClear();
});

describe("background identify pass", () => {
  it("identifies the active server's unidentified albums and normalizes only those it identified", async () => {
    addAlbum("fresh-tagged", { tag: "good-1", isStale: true });
    db.raw
      .prepare(
        "INSERT INTO album_identity (album_id, looked_up_at, match_score, auto_matched, lastfm_match_confirmed) VALUES ('fresh-tagged', ?, 0, 0, 0)",
      )
      .run(now() - 31 * DAY_SECONDS);
    addAlbum("not-found");
    addAlbum("other-server", { server: "srv-b", tag: "good-2" });
    addAlbum("already-identified", { tag: "good-3" });
    db.raw
      .prepare(
        "INSERT INTO album_identity (album_id, mb_release_group_id, auto_matched, lastfm_match_confirmed) VALUES ('already-identified', 'kept', 0, 0)",
      )
      .run();

    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });

    await waitFor(() => expect(artistEnriched()).toBe(true));
    expect(identifiedGroup("fresh-tagged")).toBe("group-of-good-1");
    expect(identifiedGroup("other-server")).toBeNull();
    expect(identifiedGroup("already-identified")).toBe("kept");
    const askedUrls = vi.mocked(tauriFetch).mock.calls.map(([input]) => String(input));
    expect(askedUrls.some((url) => url.includes("good-2") || url.includes("good-3"))).toBe(false);
    expect(vi.mocked(renormalizeAlbum).mock.calls).toEqual([["fresh-tagged"]]);
  });

  it("asks MusicBrainz nothing until both settings are read back, nor with auto identify off", async () => {
    addAlbum("tagged", { tag: "good-1" });
    db.raw.prepare("INSERT INTO settings (key, value) VALUES ('mb.auto_identify', 'false')").run();
    const releaseSettings = holdSettingReads(db, "mb.auto_identify");

    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });
    await act(async () => {});
    expect(fetchArtistInfo).not.toHaveBeenCalled();

    await act(async () => releaseSettings());
    await waitFor(() => expect(artistEnriched()).toBe(true));
    expect(mbCalls()).toBe(0);
  });

  it("asks MusicBrainz nothing with background refresh off", async () => {
    addAlbum("tagged", { tag: "good-1" });
    db.raw.prepare("INSERT INTO settings (key, value) VALUES ('tags.auto_refresh', 'false')").run();

    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });
    await act(async () => {});
    await act(async () => {});

    expect(mbCalls()).toBe(0);
  });

  it("waits for the active server to be known before the pass", async () => {
    addAlbum("tagged", { tag: "good-1" });
    const { rerender } = renderHook(({ serverId }) => useBackgroundNormalizer(serverId), {
      wrapper,
      initialProps: { serverId: undefined as string | undefined },
    });
    await act(async () => {});
    await act(async () => {});
    expect(fetchArtistInfo).not.toHaveBeenCalled();

    rerender({ serverId: SERVER });
    await waitFor(() => expect(identifiedGroup("tagged")).toBe("group-of-good-1"));
  });

  it("neither asks nor waits for unidentified albums past the ask threshold", async () => {
    for (let i = 0; i < 301; i++) addAlbum(`album-${String(i).padStart(3, "0")}`);

    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });

    await waitFor(() => expect(artistEnriched()).toBe(true));
    expect(useTagsStore.getState().enrichmentPending).toBeNull();
    expect(db.queryLog.some((q) => q.sql.includes("enrichment.snooze_until"))).toBe(false);
    const askedAlbums = db.raw
      .prepare("SELECT COUNT(*) AS n FROM album_identity WHERE looked_up_at IS NOT NULL")
      .get() as { n: number };
    expect(askedAlbums.n).toBe(301);
  });

  it("still identifies when stale metadata is past the ask threshold", async () => {
    addStaleArtists(300);
    addAlbum("tagged", { tag: "good-1" });

    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });

    await waitFor(() => expect(identifiedGroup("tagged")).toBe("group-of-good-1"));
    await waitFor(() => expect(useTagsStore.getState().enrichmentPending).toBe(301));
    expect(fetchArtistInfo).not.toHaveBeenCalled();
  });

  it("does not ask about stale metadata while the fetch chosen in setup is still to finish", async () => {
    addStaleArtists(300);
    addAlbum("tagged", { tag: "good-1" });
    db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, 'true')").run(SESSION_STATE_KEYS.firstMetadataFetch);

    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });

    await waitFor(() => expect(identifiedGroup("tagged")).toBe("group-of-good-1"));
    expect(useTagsStore.getState().enrichmentPending).toBeNull();
  });

  it(`stops identifying after ${MAX_CONSECUTIVE_IDENTIFY_ERRORS} failed lookups in a row, and the metadata still runs`, async () => {
    for (let i = 1; i <= MAX_CONSECUTIVE_IDENTIFY_ERRORS + 1; i++) addAlbum(`album-${i}`, { tag: `bad-${i}` });

    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });

    await waitFor(() => expect(artistEnriched()).toBe(true));
    expect(mbCalls()).toBe(MAX_CONSECUTIVE_IDENTIFY_ERRORS * MB_MAX_ATTEMPTS);
  });

  it(`keeps going after ${MAX_CONSECUTIVE_IDENTIFY_ERRORS - 1} failed lookups and a success`, async () => {
    const errors = MAX_CONSECUTIVE_IDENTIFY_ERRORS - 1;
    for (let i = 1; i <= errors; i++) addAlbum(`album-${i}`, { tag: `bad-${i}` });
    addAlbum(`album-${errors + 1}`, { tag: "good-1" });
    addAlbum(`album-${errors + 2}`, { tag: "bad-late" });
    addAlbum(`album-${errors + 3}`, { tag: "good-2" });

    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });

    await waitFor(() => expect(artistEnriched()).toBe(true));
    expect(identifiedGroup(`album-${errors + 3}`)).toBe("group-of-good-2");
  });
});

describe("albums looked up without a match", () => {
  async function runPassToEnd() {
    const { unmount } = renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });
    await waitFor(() => expect(artistEnriched()).toBe(true));
    await waitFor(() => expect(useTagsStore.getState().isPullRunning).toBe(false));
    unmount();
  }

  it("are not asked again on the next launch, only once the staleness window has passed", async () => {
    addAlbum("not-found");
    await runPassToEnd();
    const callsAfterFirst = mbCalls();
    expect(callsAfterFirst).toBeGreaterThan(0);
    expect(await readIdentifyCandidates(db as never, { serverId: SERVER, staleDays: 30 })).toEqual([]);

    db.raw.prepare("UPDATE album_identity SET looked_up_at = ?").run(now() - 31 * DAY_SECONDS);
    expect(await readIdentifyCandidates(db as never, { serverId: SERVER, staleDays: 30 })).toEqual([
      { id: "not-found", name: "not-found" },
    ]);
  });

  it("are asked again on the next launch when the lookup failed", async () => {
    addAlbum("unreachable", { tag: "bad-1" });
    await runPassToEnd();

    expect(await readIdentifyCandidates(db as never, { serverId: SERVER, staleDays: 30 })).toEqual([
      { id: "unreachable", name: "unreachable" },
    ]);
  });
});

describe("Fetch now while a pass runs", () => {
  it("says whether the fetch ran, so a failed one can be tried again", async () => {
    await expect(runEnrichment(queryClient)).resolves.toBe(true);

    vi.spyOn(db, "select").mockRejectedValueOnce(new Error("database is locked"));
    await expect(runEnrichment(queryClient)).resolves.toBe(false);
  });

  it("adds the stale albums and artists to a running identify-only pass", async () => {
    addStaleArtists(300);
    addAlbum("stale-1", { isStale: true });
    addAlbum("stale-2", { isStale: true });
    const releaseMusicBrainz = holdMusicBrainz();
    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });
    await waitFor(() => expect(useTagsStore.getState().enrichmentPending).toBe(303));
    await waitFor(() =>
      expect(useTagsStore.getState().pullProgress).toEqual({ done: 0, total: 2, isIdentifyOnly: true }),
    );

    const fetchNow = runEnrichment(queryClient);
    expect(useTagsStore.getState().enrichmentPending).toBeNull();
    await waitFor(() =>
      expect(useTagsStore.getState().pullProgress).toEqual({ done: 0, total: 2 + 303, isIdentifyOnly: false }),
    );

    releaseMusicBrainz();
    await fetchNow;
    expect(
      vi
        .mocked(normalizeAlbum)
        .mock.calls.map(([id]) => id)
        .sort(),
    ).toEqual(["stale-1", "stale-2"]);
    expect(fetchArtistInfo).toHaveBeenCalledTimes(301);
  });

  it("carries each album once when clicked twice", async () => {
    addStaleArtists(300);
    addAlbum("stale-1", { isStale: true });
    const releaseMusicBrainz = holdMusicBrainz();
    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });
    await waitFor(() => expect(useTagsStore.getState().pullProgress?.total).toBe(1));

    const clicks = [runEnrichment(queryClient), runEnrichment(queryClient)];
    await waitFor(() => expect(useTagsStore.getState().pullProgress?.total).toBe(1 + 302));
    releaseMusicBrainz();
    await Promise.all(clicks);

    expect(vi.mocked(normalizeAlbum).mock.calls).toEqual([["stale-1"]]);
    expect(fetchArtistInfo).toHaveBeenCalledTimes(301);
  });

  it("brings the banner back when the stale albums can't be read", async () => {
    addStaleArtists(300);
    addAlbum("stale-1", { isStale: true });
    const releaseMusicBrainz = holdMusicBrainz();
    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });
    await waitFor(() => expect(useTagsStore.getState().enrichmentPending).toBe(302));
    await waitFor(() => expect(mbCalls()).toBe(1));
    const select = db.select.bind(db);
    db.select = <T>(sql: string, binds?: unknown[]): Promise<T> =>
      sql.includes("computed_at IS NULL") ? Promise.reject(new Error("database is locked")) : select<T>(sql, binds);

    await runEnrichment(queryClient);

    expect(useTagsStore.getState().enrichmentPending).toBe(302);
    db.select = select;
    releaseMusicBrainz();
  });

  it("starts its own pass when the running one was stopped", async () => {
    addStaleArtists(300);
    addAlbum("stale-1", { isStale: true });
    const releaseMusicBrainz = holdMusicBrainz();
    renderHook(() => useBackgroundNormalizer(SERVER), { wrapper });
    await waitFor(() => expect(mbCalls()).toBe(1));
    stopPullRuns();

    const fetchNow = runEnrichment(queryClient);
    releaseMusicBrainz();
    await fetchNow;

    expect(vi.mocked(normalizeAlbum).mock.calls).toEqual([["stale-1"]]);
  });
});

describe("runEnrichment", () => {
  it("identifies too, and a second run over identified albums asks MusicBrainz nothing", async () => {
    db.raw
      .prepare(
        "INSERT INTO servers (id, type, display_name, url, username) VALUES (?, 'navidrome', 'Home', 'http://x', 'u')",
      )
      .run(SERVER);
    addAlbum("tagged", { tag: "good-1" });

    await runEnrichment(queryClient);
    expect(identifiedGroup("tagged")).toBe("group-of-good-1");
    const callsAfterFirst = mbCalls();
    expect(callsAfterFirst).toBeGreaterThan(0);

    await runEnrichment(queryClient);
    expect(mbCalls()).toBe(callsAfterFirst);
  });

  it("normalizes no further album once stopped, and clears its progress", async () => {
    db.raw.prepare("INSERT INTO settings (key, value) VALUES ('mb.auto_identify', 'false')").run();
    for (let index = 0; index < 8; index++) addAlbum(`stale-${index}`, { isStale: true });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(normalizeAlbum).mockImplementation(async () => {
      await held;
      return { genres: [], descriptors: [], scenes: [], computed_at: 0 };
    });

    const run = runEnrichment(queryClient);
    await waitFor(() => expect(normalizeAlbum).toHaveBeenCalled());
    const startedBeforeStop = vi.mocked(normalizeAlbum).mock.calls.length;
    stopPullRuns();
    expect(useTagsStore.getState().pullProgress).toBeNull();
    release();
    await run;

    expect(vi.mocked(normalizeAlbum).mock.calls.length).toBe(startedBeforeStop);
    expect(startedBeforeStop).toBeLessThan(8);
    expect(useTagsStore.getState().pullProgress).toBeNull();
    vi.mocked(normalizeAlbum).mockResolvedValue({ genres: [], descriptors: [], scenes: [], computed_at: 0 });
  });

  it("has the genre tree read again once a pass ends", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const genreTreeRefreshes = () =>
      invalidate.mock.calls.filter(([filters]) => filters?.queryKey?.[1] === QK.genreTreeAll()[1]).length;

    await runEnrichment(queryClient);

    expect(genreTreeRefreshes()).toBe(1);
  });
});
