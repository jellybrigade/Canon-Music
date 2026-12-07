import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../clients/musicbrainz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../clients/musicbrainz")>()),
  searchReleaseGroups: vi.fn(),
  lookupReleaseGroup: vi.fn(),
  lookupRelease: vi.fn(),
}));

import {
  lookupRelease,
  lookupReleaseGroup,
  type MbReleaseDetail,
  type MbReleaseGroupCandidate,
  MusicBrainzError,
  searchReleaseGroups,
} from "../../../clients/musicbrainz";
import { autoIdentifyAlbum, isAlbumUnidentified, pickClosestRelease, resolveReleaseGroup } from "./albumIdentify";

function releaseGroup(id: string, primaryType: string): MbReleaseGroupCandidate {
  return {
    id,
    title: "Fresh Album",
    firstReleaseDate: "2026-09-01",
    primaryType,
    secondaryTypes: [],
    artistName: "Some Artist",
    artistMbid: "artist-mbid",
    score: 100,
  };
}

function release(id: string, releaseGroupId: string): MbReleaseDetail {
  return {
    id,
    releaseGroupId,
    title: "Fresh Album",
    date: "2026-09-01",
    country: null,
    label: null,
    catalogNumber: null,
    barcode: null,
    genres: [],
    tags: [],
    trackCount: 2,
    tracks: null,
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("autoIdentifyAlbum", () => {
  it("confirms the album when its same-titled lead single ties on score", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      releaseGroup("single", "Single"),
      releaseGroup("album", "Album"),
    ]);
    vi.mocked(lookupReleaseGroup).mockResolvedValue({
      ...releaseGroup("album", "Album"),
      genres: [],
      tags: [],
      releases: [{ id: "release", title: "Fresh Album", date: "2026-09-01", country: null, trackCount: 2 }],
    });
    vi.mocked(lookupRelease).mockResolvedValue(release("release", "album"));

    const result = await autoIdentifyAlbum({ artist: "Some Artist", album: "Fresh Album", trackCount: 2, year: 2026 });

    expect(result.decision).toBe("auto_confirmed");
    expect(result.detail?.id).toBe("album");
  });

  it("hands the local year to the search with and without the trailing brackets", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([]);

    const result = await autoIdentifyAlbum({ artist: "Charli xcx", album: "BRAT (Dolby Atmos Mix)", year: 2024 });

    expect(result.decision).toBe("not_found");
    expect(vi.mocked(searchReleaseGroups).mock.calls).toEqual([
      ["Charli xcx", "BRAT (Dolby Atmos Mix)", 2024],
      ["Charli xcx", "BRAT", 2024],
    ]);
  });

  it("takes the release the files are tagged with without searching", async () => {
    vi.mocked(lookupRelease).mockResolvedValue(release("tagged-release", "tagged-group"));
    vi.mocked(lookupReleaseGroup).mockResolvedValue({
      ...releaseGroup("tagged-group", "Album"),
      genres: [{ name: "rock", count: 1 }],
      tags: [],
      releases: [],
    });

    const result = await autoIdentifyAlbum({
      artist: "Some Artist",
      album: "Fresh Album",
      trackCount: 2,
      taggedReleaseMbid: "tagged-release",
    });

    expect(searchReleaseGroups).not.toHaveBeenCalled();
    expect(lookupRelease).toHaveBeenCalledWith("tagged-release");
    expect(result).toMatchObject({ decision: "auto_confirmed", score: 1 });
    expect(result.detail?.id).toBe("tagged-group");
    expect(result.release?.id).toBe("tagged-release");
    expect(result.combinedGenres.map((g) => g.name)).toEqual(["rock"]);
  });

  it("falls back to searching when the tagged release can't be looked up", async () => {
    vi.mocked(lookupRelease).mockRejectedValueOnce(new MusicBrainzError("release/gone", 404));
    vi.mocked(searchReleaseGroups).mockResolvedValue([releaseGroup("album", "Album")]);
    vi.mocked(lookupReleaseGroup).mockResolvedValue({
      ...releaseGroup("album", "Album"),
      genres: [],
      tags: [],
      releases: [{ id: "release", title: "Fresh Album", date: "2026-09-01", country: null, trackCount: 2 }],
    });
    vi.mocked(lookupRelease).mockResolvedValue(release("release", "album"));

    const result = await autoIdentifyAlbum({
      artist: "Some Artist",
      album: "Fresh Album",
      trackCount: 2,
      year: 2026,
      taggedReleaseMbid: "gone",
    });

    expect(searchReleaseGroups).toHaveBeenCalled();
    expect(result.decision).toBe("auto_confirmed");
    expect(result.detail?.id).toBe("album");
  });

  it("reports a failed tagged lookup instead of guessing by name", async () => {
    for (const failure of [new MusicBrainzError("release/tagged", 503), new TypeError("Load failed")]) {
      vi.mocked(lookupRelease).mockRejectedValueOnce(failure);
      vi.mocked(searchReleaseGroups).mockResolvedValue([releaseGroup("album", "Album")]);

      const result = await autoIdentifyAlbum({
        artist: "Some Artist",
        album: "Fresh Album",
        trackCount: 2,
        taggedReleaseMbid: "tagged",
      });

      expect(result.decision, failure.message).toBe("error");
      expect(searchReleaseGroups, failure.message).not.toHaveBeenCalled();
    }
  });
});

describe("autoIdentifyAlbum release lookups", () => {
  it("reports a busy MusicBrainz on the matched group's release instead of confirming the group alone", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([releaseGroup("album", "Album")]);
    vi.mocked(lookupReleaseGroup).mockResolvedValue({
      ...releaseGroup("album", "Album"),
      genres: [],
      tags: [],
      releases: [{ id: "release", title: "Fresh Album", date: "2026-09-01", country: null, trackCount: 2 }],
    });
    vi.mocked(lookupRelease).mockRejectedValue(new MusicBrainzError("release/release", 503));

    const result = await autoIdentifyAlbum({ artist: "Some Artist", album: "Fresh Album", trackCount: 2, year: 2026 });

    expect(result.decision).toBe("error");
  });

  it("skips a release MusicBrainz doesn't know and takes the next", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([releaseGroup("album", "Album")]);
    vi.mocked(lookupReleaseGroup).mockResolvedValue({
      ...releaseGroup("album", "Album"),
      genres: [],
      tags: [],
      releases: [
        { id: "gone", title: "Fresh Album", date: "2026-09-01", country: null, trackCount: 2 },
        { id: "release", title: "Fresh Album", date: null, country: null, trackCount: 2 },
      ],
    });
    vi.mocked(lookupRelease)
      .mockRejectedValueOnce(new MusicBrainzError("release/gone", 404))
      .mockResolvedValueOnce(release("release", "album"));

    const result = await autoIdentifyAlbum({ artist: "Some Artist", album: "Fresh Album", trackCount: 2, year: 2026 });

    expect(result.decision).toBe("auto_confirmed");
    expect(result.release?.id).toBe("release");
  });

  it("reads the artist's confirmed MBID only when it has to search", async () => {
    vi.mocked(lookupRelease).mockResolvedValue(release("tagged", "album"));
    vi.mocked(lookupReleaseGroup).mockResolvedValue({
      ...releaseGroup("album", "Album"),
      genres: [],
      tags: [],
      releases: [],
    });
    const readConfirmedArtistMbid = vi.fn(async () => null);

    await autoIdentifyAlbum({
      artist: "Some Artist",
      album: "Fresh Album",
      taggedReleaseMbid: "tagged",
      readConfirmedArtistMbid,
    });

    expect(readConfirmedArtistMbid).not.toHaveBeenCalled();
  });
});

describe("autoIdentifyAlbum track comparison", () => {
  const localTracks = [
    { title: "Opening", durationSeconds: 200, trackNumber: 1, discNumber: null },
    { title: "Closing", durationSeconds: 300, trackNumber: 2, discNumber: null },
  ];
  const tracklist = (...titles: string[]) =>
    titles.map((title, i) => ({ disc: 1, position: i + 1, title, lengthSeconds: i === 1 ? 300 : 200 }));
  const tracklists: Record<string, ReturnType<typeof tracklist>> = {
    album: tracklist("Opening", "Closing"),
    deluxe: tracklist("Opening", "Closing", "Bonus One", "Bonus Two", "Bonus Three"),
    reissue: tracklist("Opening", "Closing"),
    wrong: tracklist("Nothing Alike", "Different Song"),
    alsoWrong: tracklist("Unrelated", "Another One"),
  };
  const group = (id: string, mbScore: number, title = "Fresh Album") => ({
    ...releaseGroup(id, "Album"),
    title,
    score: mbScore,
  });
  const identify = () =>
    autoIdentifyAlbum({ artist: "Some Artist", album: "Fresh Album", trackCount: 2, year: 2026, tracks: localTracks });

  function serveGroups() {
    vi.mocked(lookupReleaseGroup).mockImplementation(async (id) => ({
      ...releaseGroup(id, "Album"),
      genres: [],
      tags: [],
      releases: [{ id: `${id}-release`, title: "Fresh Album", date: "2026-09-01", country: null, trackCount: 2 }],
    }));
    vi.mocked(lookupRelease).mockImplementation(async (id) => {
      const groupId = id.replace(/-release$/, "");
      return { ...release(id, groupId), tracks: tracklists[groupId] ?? null };
    });
  }

  it("confirms the edition whose tracks match over a same-named one MusicBrainz ranks higher", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([group("deluxe", 100), group("album", 90)]);
    serveGroups();

    const result = await identify();

    expect(result.decision).toBe("auto_confirmed");
    expect(result.detail?.id).toBe("album");
    expect(result.release?.id).toBe("album-release");
    expect(result.score).toBe(1);
    // The winner's group and release were already read to compare its tracks.
    expect(lookupReleaseGroup).toHaveBeenCalledTimes(2);
    expect(lookupRelease).toHaveBeenCalledTimes(2);
  });

  it("saves nothing when a tracklist it needs can't be read", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([group("deluxe", 100), group("album", 90)]);
    serveGroups();
    vi.mocked(lookupRelease).mockRejectedValue(new MusicBrainzError("release/album-release", 503));

    expect((await identify()).decision).toBe("error");
  });

  it("asks for no tracklist when no name matches well", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([group("album", 100, "Something Else Entirely")]);
    serveGroups();

    const result = await identify();

    expect(result.decision).toBe("needs_review");
    expect(lookupReleaseGroup).not.toHaveBeenCalled();
    expect(lookupRelease).not.toHaveBeenCalled();
  });

  it("confirms no other artist's release however long the tracklist it shares", async () => {
    const titles = Array.from({ length: 12 }, (_, i) => `Song ${i + 1}`);
    const localTwelve = tracklist(...titles).map((t) => ({
      title: t.title,
      durationSeconds: t.lengthSeconds,
      trackNumber: t.position,
      discNumber: null,
    }));
    tracklists.otherArtist = tracklist(...titles);
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      { ...group("otherArtist", 100), artistName: "Other Artist", artistMbid: "other-mbid" },
    ]);
    serveGroups();
    vi.mocked(lookupRelease).mockImplementation(async (id) => ({
      ...release(id, "otherArtist"),
      trackCount: 12,
      tracks: tracklists.otherArtist ?? null,
    }));

    const result = await autoIdentifyAlbum({
      artist: "Some Artist",
      album: "Fresh Album",
      trackCount: 12,
      year: 2026,
      tracks: localTwelve,
    });

    expect(result.decision).toBe("needs_review");
  });

  it("confirms no candidate whose tracks it didn't compare", async () => {
    vi.mocked(searchReleaseGroups).mockResolvedValue([
      group("wrong", 100),
      group("alsoWrong", 95),
      group("reissue", 90, "Fresh Album (Remastered)"),
    ]);
    serveGroups();

    const result = await identify();

    expect(result.decision).toBe("needs_review");
    expect(result.top?.id).toBe("reissue");
  });
});

describe("resolveReleaseGroup", () => {
  /** Releases as the group lists them: [id, listed track count, track count its own lookup reports]. */
  function serveGroup(releases: Array<[string, number | null, number | null]>, { firstUnknown = false } = {}) {
    vi.mocked(lookupReleaseGroup).mockResolvedValue({
      ...releaseGroup("album", "Album"),
      genres: [],
      tags: [],
      releases: releases.map(([id, listed], i) => ({
        id,
        title: "Fresh Album",
        date: i === 0 ? "2026-09-01" : null,
        country: null,
        trackCount: listed,
      })),
    });
    vi.mocked(lookupRelease).mockImplementation(async (id) => {
      if (firstUnknown && id === releases[0]?.[0]) throw new MusicBrainzError(`release/${id}`, 404);
      const fetched = releases.find(([releaseId]) => releaseId === id)?.[2] ?? null;
      return { ...release(id, "album"), trackCount: fetched };
    });
  }

  it("looks up only the dated release when it fits", async () => {
    serveGroup([
      ["plain", 10, 10],
      ["deluxe", 14, 14],
    ]);

    const { release: picked } = await resolveReleaseGroup("album", 10);

    expect(picked?.id).toBe("plain");
    expect(lookupReleaseGroup).toHaveBeenCalledTimes(1);
    expect(lookupRelease).toHaveBeenCalledExactlyOnceWith("plain");
  });

  it("looks up only the release the group lists with a fitting track count", async () => {
    serveGroup([
      ["deluxe", 20, 20],
      ["expanded", 15, 15],
      ["vinyl", 20, 20],
      ["plain", 11, 11],
    ]);

    const { release: picked } = await resolveReleaseGroup("album", 10);

    expect(picked?.id).toBe("plain");
    expect(lookupRelease).toHaveBeenCalledExactlyOnceWith("plain");
  });

  it("looks up only the closest listed release when none fits", async () => {
    serveGroup([
      ["deluxe", 20, 20],
      ["expanded", 15, 15],
      ["live", 30, 30],
    ]);

    const { release: picked } = await resolveReleaseGroup("album", 10);

    expect(picked?.id).toBe("expanded");
    expect(lookupRelease).toHaveBeenCalledExactlyOnceWith("expanded");
  });

  it("looks further when a release's own lookup contradicts the count the group listed", async () => {
    serveGroup([
      ["stale", 10, 16],
      ["plain", 11, 11],
    ]);

    const { release: picked } = await resolveReleaseGroup("album", 10);

    expect(picked?.id).toBe("plain");
    expect(vi.mocked(lookupRelease).mock.calls.map(([id]) => id)).toEqual(["stale", "plain"]);
  });

  it("looks further when the group lists no track counts", async () => {
    serveGroup([
      ["first", null, 20],
      ["second", null, 10],
    ]);

    const { release: picked } = await resolveReleaseGroup("album", 10);

    expect(picked?.id).toBe("second");
    expect(lookupRelease).toHaveBeenCalledTimes(2);
  });

  it("takes the next fitting release when MusicBrainz doesn't know the picked one", async () => {
    serveGroup(
      [
        ["gone", 10, 10],
        ["deluxe", 20, 20],
        ["plain", 10, 10],
      ],
      { firstUnknown: true },
    );

    const { release: picked } = await resolveReleaseGroup("album", 10);

    expect(picked?.id).toBe("plain");
    expect(vi.mocked(lookupRelease).mock.calls.map(([id]) => id)).toEqual(["gone", "plain"]);
  });
});

describe("pickClosestRelease", () => {
  const withTracks = (id: string, trackCount: number | null) => ({ ...release(id, "rg"), trackCount });

  it("takes the first release within one track of the local count", () => {
    const releases = [withTracks("deluxe", 20), withTracks("plain", 11), withTracks("other", 10)];
    expect(pickClosestRelease(releases, 10)?.id).toBe("plain");
  });

  it("falls back to the closest when none fits", () => {
    const releases = [withTracks("deluxe", 30), withTracks("expanded", 14), withTracks("live", 25)];
    expect(pickClosestRelease(releases, 10)?.id).toBe("expanded");
  });

  it("answers null for no releases", () => {
    expect(pickClosestRelease([], 10)).toBeNull();
  });
});

describe("isAlbumUnidentified", () => {
  it("is true with no row and for a failed lookup, however recent", () => {
    expect(isAlbumUnidentified(null)).toBe(true);
    expect(isAlbumUnidentified({ mb_release_group_id: null, confirmed_at: null })).toBe(true);
  });

  it("is false for a matched album and one the user confirmed as unmatched", () => {
    expect(isAlbumUnidentified({ mb_release_group_id: "rg", confirmed_at: null })).toBe(false);
    expect(isAlbumUnidentified({ mb_release_group_id: null, confirmed_at: 1 })).toBe(false);
  });
});
