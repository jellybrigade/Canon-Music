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
import { autoIdentifyAlbum, isAlbumUnidentified, pickClosestRelease } from "./albumIdentify";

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
      releases: [{ id: "release", title: "Fresh Album", date: "2026-09-01", country: null }],
    });
    vi.mocked(lookupRelease).mockResolvedValue(release("release", "album"));

    const result = await autoIdentifyAlbum({ artist: "Some Artist", album: "Fresh Album", trackCount: 2, year: 2026 });

    expect(result.decision).toBe("auto_confirmed");
    expect(result.detail?.id).toBe("album");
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
      releases: [{ id: "release", title: "Fresh Album", date: "2026-09-01", country: null }],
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
      releases: [{ id: "release", title: "Fresh Album", date: "2026-09-01", country: null }],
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
        { id: "gone", title: "Fresh Album", date: "2026-09-01", country: null },
        { id: "release", title: "Fresh Album", date: null, country: null },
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
