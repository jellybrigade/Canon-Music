import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../../lib/rateLimiter", () => ({ makeRateLimiter: () => async () => {} }));

const testDb = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../db", () => ({ getDb: async () => testDb.current }));

import { QueryClient } from "@tanstack/react-query";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { createMigratedTestDb, type FakeDatabase } from "../../test/sqlite";
import { refreshAlbumTags } from "./refreshAlbumTags";

const ALBUM = "srv:al-1";
let db: FakeDatabase;
let steps: string[];

const refresh = (isAutoIdentifyOn = true) =>
  refreshAlbumTags({
    albumId: ALBUM,
    serverId: "srv",
    isAutoIdentifyOn,
    queryClient: new QueryClient(),
    syncTracks: async () => {
      steps.push("sync");
      // The sync is what brings the album's tracks in.
      await db.execute(
        "INSERT OR IGNORE INTO tracks (id, server_id, server_type, title, album_id) VALUES ('t-1', 'srv', 'navidrome', 'One', ?)",
        [ALBUM],
      );
    },
    normalize: async () => {
      steps.push("normalize");
    },
  });

beforeEach(async () => {
  steps = [];
  db = await createMigratedTestDb();
  testDb.current = db;
  await db.execute(
    "INSERT INTO albums (id, server_id, server_type, name, artist) VALUES (?, 'srv', 'navidrome', 'Fresh Album', 'Some Artist')",
    [ALBUM],
  );
  vi.mocked(tauriFetch).mockImplementation(async () => {
    steps.push("identify");
    return new Response(JSON.stringify({ "release-groups": [] }), { status: 200 });
  });
});

afterEach(() => {
  vi.mocked(tauriFetch).mockReset();
});

describe("refreshAlbumTags", () => {
  it("identifies an album whose lookup failed a second ago, after the track sync and before normalizing", async () => {
    await db.execute(
      "INSERT INTO album_identity (album_id, looked_up_at, match_score, auto_matched, lastfm_match_confirmed) VALUES (?, ?, 0, 0, 0)",
      [ALBUM, Math.floor(Date.now() / 1000) - 1],
    );

    await refresh();

    expect(steps[0]).toBe("sync");
    expect(steps[steps.length - 1]).toBe("normalize");
    expect(steps).toContain("identify");
  });

  it("asks MusicBrainz nothing for an identified album, automatic or chosen", async () => {
    for (const confirmedAt of [null, 1]) {
      await db.execute("DELETE FROM album_identity");
      await db.execute(
        "INSERT INTO album_identity (album_id, mb_release_group_id, confirmed_at, auto_matched, lastfm_match_confirmed) VALUES (?, 'rg', ?, 1, 0)",
        [ALBUM, confirmedAt],
      );

      await refresh();
    }

    expect(tauriFetch).toHaveBeenCalledTimes(0);
    expect(steps).toEqual(["sync", "normalize", "sync", "normalize"]);
  });

  it("asks MusicBrainz nothing with auto-identify off or not read back", async () => {
    await refresh(false);

    expect(tauriFetch).not.toHaveBeenCalled();
  });

  it("still normalizes when identify can't read the album", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    testDb.current = {
      select: async () => {
        throw new Error("database is locked");
      },
    };

    await refresh();

    expect(steps).toEqual(["sync", "normalize"]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
