import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../../../lib/rateLimiter", () => ({ makeRateLimiter: () => async () => {} }));
vi.mock("../../../lib/mbRetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/mbRetry")>()),
  mbRetryDelayMs: () => 0,
}));

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { MB_MAX_ATTEMPTS } from "../../../lib/mbRetry";
import { createMigratedTestDb, type FakeDatabase } from "../../../test/sqlite";
import { identifyUnidentifiedAlbum } from "./identifyAndSaveAlbum";

const ALBUM = "srv:al-1";

const releaseJson = {
  id: "tagged-release",
  title: "Fresh Album",
  date: "2026-09-01",
  "label-info": [{ label: { name: "Label" } }],
  "release-group": { id: "tagged-group" },
  media: [{ "track-count": 2 }],
  genres: [{ name: "rock", count: 3 }],
};
const groupJson = {
  id: "tagged-group",
  title: "Fresh Album",
  "first-release-date": "2026-09-01",
  "primary-type": "Album",
  "artist-credit": [{ name: "Some Artist", artist: { id: "artist-mbid", name: "Some Artist" } }],
  releases: [],
};

function answer(path: string): Response {
  if (path.includes("/release/")) return new Response(JSON.stringify(releaseJson), { status: 200 });
  if (path.includes("/release-group/")) return new Response(JSON.stringify(groupJson), { status: 200 });
  return new Response(JSON.stringify({ "release-groups": [] }), { status: 200 });
}

let db: FakeDatabase;
const urlOf = (input: unknown) => String(input);

beforeEach(async () => {
  db = await createMigratedTestDb();
  await db.execute(
    "INSERT INTO albums (id, server_id, server_type, name, artist, mb_release_id) VALUES (?, 'srv', 'navidrome', 'Fresh Album', 'Some Artist', 'tagged-release')",
    [ALBUM],
  );
  for (const id of ["t-1", "t-2"]) {
    await db.execute(
      "INSERT INTO tracks (id, server_id, server_type, title, album_id, duration) VALUES (?, 'srv', 'navidrome', ?, ?, 200)",
      [id, id, ALBUM],
    );
  }
  // A failed lookup one second old: the old 7-day hold-off would skip it.
  await db.execute(
    "INSERT INTO album_identity (album_id, looked_up_at, match_score, auto_matched, lastfm_match_confirmed) VALUES (?, ?, 0, 0, 0)",
    [ALBUM, Math.floor(Date.now() / 1000) - 1],
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(tauriFetch).mockReset();
});

const identityRow = () =>
  db.raw.prepare("SELECT mb_release_group_id, label, auto_matched FROM album_identity WHERE album_id = ?").get(ALBUM);

describe("identifyUnidentifiedAlbum", () => {
  it("retries a busy MusicBrainz and a timeout on the tagged release, then confirms it", async () => {
    vi.mocked(tauriFetch)
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockRejectedValueOnce(new DOMException("timed out after 12s", "AbortError"))
      .mockImplementation(async (input) => answer(urlOf(input)));

    const result = await identifyUnidentifiedAlbum(db as never, { albumId: ALBUM, serverId: "srv" });

    expect(result?.decision).toBe("auto_confirmed");
    expect(identityRow()).toEqual({ mb_release_group_id: "tagged-group", label: "Label", auto_matched: 1 });
  });

  it("writes nothing and warns once with the album id when every attempt fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(tauriFetch).mockImplementation(async () => new Response("", { status: 503 }));
    const before = identityRow();
    const executeCount = db.executeCount;

    const result = await identifyUnidentifiedAlbum(db as never, { albumId: ALBUM, serverId: "srv" });

    expect(result?.decision).toBe("error");
    expect(tauriFetch).toHaveBeenCalledTimes(MB_MAX_ATTEMPTS);
    expect(db.executeCount).toBe(executeCount);
    expect(identityRow()).toEqual(before);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(ALBUM);
  });

  it("never overwrites an identity the user confirmed, even if it changes in the meantime", async () => {
    vi.mocked(tauriFetch).mockImplementation(async (input) => {
      // The user confirms another release while the lookup is on its way.
      db.raw
        .prepare("UPDATE album_identity SET mb_release_group_id = 'chosen', confirmed_at = 1 WHERE album_id = ?")
        .run(ALBUM);
      return answer(urlOf(input));
    });

    await identifyUnidentifiedAlbum(db as never, { albumId: ALBUM, serverId: "srv" });

    expect(identityRow()).toMatchObject({ mb_release_group_id: "chosen", auto_matched: 0 });
  });

  it("records a search that found nothing, without the tag, as a fresh failed lookup", async () => {
    await db.execute("UPDATE albums SET mb_release_id = NULL WHERE id = ?", [ALBUM]);
    vi.mocked(tauriFetch).mockImplementation(async (input) => answer(urlOf(input)));
    const before = Math.floor(Date.now() / 1000);

    const result = await identifyUnidentifiedAlbum(db as never, { albumId: ALBUM, serverId: "srv" });

    expect(result?.decision).toBe("not_found");
    const row = db.raw
      .prepare("SELECT mb_release_group_id, looked_up_at FROM album_identity WHERE album_id = ?")
      .get(ALBUM);
    expect(row).toMatchObject({ mb_release_group_id: null });
    expect((row as { looked_up_at: number }).looked_up_at).toBeGreaterThanOrEqual(before);
  });

  it("asks MusicBrainz nothing for an identified album, another server's album or one with no tracks", async () => {
    await db.execute("UPDATE album_identity SET mb_release_group_id = 'rg' WHERE album_id = ?", [ALBUM]);
    expect(await identifyUnidentifiedAlbum(db as never, { albumId: ALBUM, serverId: "srv" })).toBeNull();
    expect(await identifyUnidentifiedAlbum(db as never, { albumId: ALBUM, serverId: "other" })).toBeNull();

    await db.execute(
      "INSERT INTO albums (id, server_id, server_type, name, artist) VALUES ('srv:empty', 'srv', 'navidrome', 'Empty', 'A')",
    );
    expect(await identifyUnidentifiedAlbum(db as never, { albumId: "srv:empty", serverId: "srv" })).toBeNull();

    expect(tauriFetch).not.toHaveBeenCalled();
  });
});
