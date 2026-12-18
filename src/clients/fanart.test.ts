import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("../lib/keychain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/keychain")>()),
  keychain: { get: vi.fn() },
}));

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { keychain, SECRET_STORE_UNAVAILABLE } from "../lib/keychain";
import { fetchFanartAlbumCovers, fetchFanartTvImageByMbid, getFanartApiKey } from "./fanart";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("fetchFanartTvImageByMbid", () => {
  it("returns the artist thumb", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () =>
      jsonResponse(200, { artistthumb: [{ url: "https://img/thumb.jpg" }] }),
    );

    await expect(fetchFanartTvImageByMbid("mbid-1", "key")).resolves.toBe("https://img/thumb.jpg");
  });

  it("skips entries whose url isn't an https string", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () =>
      jsonResponse(200, {
        artistthumb: [{ url: 42 }, { url: "javascript:alert(1)" }, {}, "junk"],
        artistbackground: [{ url: "http://img/bg.jpg" }, { url: "https://img/bg.jpg" }],
      }),
    );

    await expect(fetchFanartTvImageByMbid("mbid-1", "key")).resolves.toBe("https://img/bg.jpg");
  });

  it("returns null when no entry carries a usable url", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () => jsonResponse(200, { artistthumb: { url: "https://x" } }));

    await expect(fetchFanartTvImageByMbid("mbid-1", "key")).resolves.toBeNull();
  });

  it("returns null when fanart.tv has no entry for the artist", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () => jsonResponse(404, {}));

    await expect(fetchFanartTvImageByMbid("mbid-1", "key")).resolves.toBeNull();
  });

  it.each([401, 403])("returns null when fanart.tv refuses the key with %i", async (status) => {
    vi.mocked(tauriFetch).mockImplementation(async () => jsonResponse(status, {}));

    await expect(fetchFanartTvImageByMbid("mbid-1", "bad-key")).resolves.toBeNull();
  });

  it("rejects when fanart.tv answers with a server error", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () => jsonResponse(500, {}));

    await expect(fetchFanartTvImageByMbid("mbid-1", "key")).rejects.toThrow("500");
  });
});

describe("getFanartApiKey", () => {
  it("returns null when no key is stored", async () => {
    vi.mocked(keychain.get).mockRejectedValueOnce("No matching entry found in secure storage");

    await expect(getFanartApiKey()).resolves.toBeNull();
  });

  it("rejects when the secret store is locked or not up yet", async () => {
    vi.mocked(keychain.get).mockRejectedValueOnce(`${SECRET_STORE_UNAVAILABLE}keyring is locked`);

    await expect(getFanartApiKey()).rejects.toThrow("keyring is locked");
  });
});

describe("fetchFanartAlbumCovers", () => {
  it("lists the release group's covers, most liked first, with fanart.tv's preview as the tile", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () =>
      jsonResponse(200, {
        albums: {
          "rg-1": {
            albumcover: [
              { id: "1", url: "https://assets.fanart.tv/fanart/music/a/albumcover/one.jpg", likes: "2" },
              { id: "2", url: "https://assets.fanart.tv/fanart/music/a/albumcover/two.jpg", likes: "9" },
            ],
          },
        },
      }),
    );
    const covers = await fetchFanartAlbumCovers("rg-1", "key");
    expect(covers).toEqual([
      {
        id: "2",
        fullUrl: "https://assets.fanart.tv/fanart/music/a/albumcover/two.jpg",
        thumbUrl: "https://assets.fanart.tv/preview/music/a/albumcover/two.jpg",
        likes: 9,
      },
      {
        id: "1",
        fullUrl: "https://assets.fanart.tv/fanart/music/a/albumcover/one.jpg",
        thumbUrl: "https://assets.fanart.tv/preview/music/a/albumcover/one.jpg",
        likes: 2,
      },
    ]);
    expect(String(vi.mocked(tauriFetch).mock.calls[0]?.[0])).toBe(
      "https://webservice.fanart.tv/v3/music/albums/rg-1?api_key=key",
    );
  });

  it("answers no covers when fanart.tv has none or another album's", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () => jsonResponse(200, { albums: { other: { albumcover: [] } } }));
    await expect(fetchFanartAlbumCovers("rg-1", "key")).resolves.toEqual([]);
    vi.mocked(tauriFetch).mockImplementation(async () => jsonResponse(404, {}));
    await expect(fetchFanartAlbumCovers("rg-1", "key")).resolves.toEqual([]);
  });

  it("skips covers of the wrong shape instead of failing the search", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () =>
      jsonResponse(200, {
        albums: {
          "rg-1": {
            albumcover: [
              "https://assets.fanart.tv/fanart/string.jpg",
              { id: 7, url: "https://assets.fanart.tv/fanart/numeric-id.jpg" },
              null,
            ],
          },
        },
      }),
    );
    await expect(fetchFanartAlbumCovers("rg-1", "key")).resolves.toEqual([
      expect.objectContaining({
        id: "https://assets.fanart.tv/fanart/numeric-id.jpg",
        fullUrl: "https://assets.fanart.tv/fanart/numeric-id.jpg",
        likes: 0,
      }),
    ]);
    vi.mocked(tauriFetch).mockImplementation(async () =>
      jsonResponse(200, { albums: { "rg-1": { albumcover: { url: "https://assets.fanart.tv/fanart/a.jpg" } } } }),
    );
    await expect(fetchFanartAlbumCovers("rg-1", "key")).resolves.toEqual([]);
  });

  it("fails when fanart.tv did not answer", async () => {
    vi.mocked(tauriFetch).mockImplementation(async () => jsonResponse(500, {}));
    await expect(fetchFanartAlbumCovers("rg-1", "key")).rejects.toThrow("500");
  });

  it.each([401, 403])("fails, naming the key, when fanart.tv refuses it with %i", async (status) => {
    vi.mocked(tauriFetch).mockImplementation(async () => jsonResponse(status, {}));
    await expect(fetchFanartAlbumCovers("rg-1", "key")).rejects.toThrow("fanart.tv refused the key in Settings");
  });
});
