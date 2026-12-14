import { errorMessage } from "../lib/errorMessage";
import { keychain, SECRET_STORE_UNAVAILABLE } from "../lib/keychain";
import { boundedNativeFetch } from "./boundedFetch";

/** Resolves null when no key is stored; rejects when the secret store is locked or not up yet. */
export async function getFanartApiKey(): Promise<string | null> {
  try {
    return (await keychain.get("canon.fanart", "api_key")) ?? null;
  } catch (err) {
    const detail = errorMessage(err);
    if (detail.startsWith(SECRET_STORE_UNAVAILABLE)) throw new Error(detail.slice(SECRET_STORE_UNAVAILABLE.length));
    return null;
  }
}

export async function setFanartApiKey(key: string): Promise<void> {
  if (key.trim()) {
    await keychain.set("canon.fanart", "api_key", key.trim());
  } else {
    try {
      await keychain.delete("canon.fanart", "api_key");
    } catch {
      /* ok */
    }
  }
}

/** Resolves null when fanart.tv answered without an image or refused the key (permanent, like no key);
 * rejects when it didn't answer. */
export async function fetchFanartTvImageByMbid(mbid: string, apiKey: string): Promise<string | null> {
  const res = await boundedNativeFetch(
    `https://webservice.fanart.tv/v3/music/${mbid}?api_key=${encodeURIComponent(apiKey)}`,
    {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "Canon Music Player" },
    },
  );
  if (res.status === 404 || res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`fanart.tv returned ${res.status}`);
  const data: unknown = await res.json();
  return firstHttpsUrl(data, "artistthumb") ?? firstHttpsUrl(data, "artistbackground");
}

function firstHttpsUrl(data: unknown, list: string): string | null {
  const entries = isRecord(data) ? data[list] : undefined;
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    const url = isRecord(entry) ? entry.url : undefined;
    if (typeof url === "string" && url.startsWith("https://")) return url;
  }
  return null;
}

export interface FanartAlbumCover {
  id: string;
  fullUrl: string;
  thumbUrl: string;
  likes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function albumCoverEntries(data: unknown, releaseGroupMbid: string): Record<string, unknown>[] {
  const albums = isRecord(data) ? data.albums : undefined;
  const album = isRecord(albums) ? albums[releaseGroupMbid] : undefined;
  const covers = isRecord(album) ? album.albumcover : undefined;
  return Array.isArray(covers) ? covers.filter(isRecord) : [];
}

/** Album covers fanart.tv holds for a release group, most liked first; empty when it has none,
 * rejects when it didn't answer or refused the key, which the picker then names. */
export async function fetchFanartAlbumCovers(releaseGroupMbid: string, apiKey: string): Promise<FanartAlbumCover[]> {
  const res = await boundedNativeFetch(
    `https://webservice.fanart.tv/v3/music/albums/${releaseGroupMbid}?api_key=${encodeURIComponent(apiKey)}`,
    {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "Canon Music Player" },
    },
  );
  if (res.status === 404) return [];
  if (res.status === 401 || res.status === 403) throw new Error("fanart.tv refused the key in Settings");
  if (!res.ok) throw new Error(`fanart.tv returned ${res.status}`);
  const data: unknown = await res.json();
  return albumCoverEntries(data, releaseGroupMbid)
    .flatMap(({ id, url, likes }) => {
      if (typeof url !== "string" || !url.startsWith("https://")) return [];
      const likeCount = typeof likes === "string" ? Number.parseInt(likes, 10) : Number.NaN;
      return [
        {
          id: typeof id === "string" ? id : url,
          fullUrl: url,
          // fanart.tv serves a small copy of every asset under /preview/.
          thumbUrl: url.replace("/fanart/", "/preview/"),
          likes: Number.isFinite(likeCount) ? likeCount : 0,
        },
      ];
    })
    .sort((a, b) => b.likes - a.likes);
}
