/**
 * Transport-layer coverage for `src/clients/navidromeTransport.ts`: `apiPost`'s timeout /
 * retry / alt-URL behavior, the `SubsonicError` code channel, and `fetchAllAlbums`' refusal
 * to return a short list. Every test drives `apiPost` through a real endpoint wrapper,
 * which is also what pins the caller-specific error messages.
 *
 * The URL/credential builders (`getCoverArtUrl`, `getArtistImageUrl`, `getStreamUrl`,
 * the md5 salt/token vector) are a separate scope and are not covered here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test/mocks/tauri")).coreModule);

import { isCredentialRejected, resetCredentialRejections } from "../lib/credentialRejections";
import { resetTransportHealth, TransportStalledError } from "../lib/transportHealth";
import { onInvoke, resetTauriMocks } from "../test/mocks/tauri";
import { invokeCount } from "../test/perf";
import {
  authenticate,
  authenticateWithApiKey,
  fetchAlbumListByType,
  fetchAllAlbums,
  fetchNewAlbumsUntilKnown,
  fetchScanStatus,
  fetchStarred2,
  getPlayQueue,
  type NavidromeAlbum,
  reportNowPlaying,
  savePlayQueue,
  scrobbleTrack,
  setRating,
  songExists,
  starTrack,
} from "./navidrome";
import {
  addTrackToNavidromePlaylist,
  createNavidromePlaylist,
  fetchPlaylists,
  replaceNavidromePlaylistTracks,
} from "./navidromePlaylists";
import { SubsonicError } from "./navidromeTransport";
import type { NavidromeCredential } from "./navidromeUrls";

const BASE = "http://music.example";
const ALT = "http://192.168.1.5:4533";
const cred: NavidromeCredential = { type: "md5", token: "tok", salt: "slt" };

let fetchMock: ReturnType<typeof vi.fn>;

/** A 200 response carrying a Subsonic envelope. */
function ok(body: Record<string, unknown> = { status: "ok" }): Response {
  return new Response(JSON.stringify({ "subsonic-response": body }), { status: 200 });
}

function failed(error?: { code?: number; message?: string }): Response {
  return new Response(JSON.stringify({ "subsonic-response": { status: "failed", error } }), {
    status: 200,
  });
}

function httpStatus(status: number): Response {
  return new Response("{}", { status });
}

/** An album page of `n` synthetic albums, in the `getAlbumList2` envelope. */
function albumPage(n: number, startAt = 0): Response {
  const album: NavidromeAlbum[] = Array.from({ length: n }, (_, i) => ({
    id: `al-${startAt + i}`,
    name: `Album ${startAt + i}`,
    artist: "Artist",
    artistId: "ar-1",
  }));
  return ok({ status: "ok", albumList2: { album } });
}

/**
 * A response whose headers have arrived but whose body never completes, the way a
 * connection dropped mid-transfer behaves. Aborting the signal errors the stream, which
 * is what a real fetch does to an in-flight body.
 */
function stalledBody(signal: AbortSignal | undefined): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"subsonic-'));
      signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
    },
  });
  return new Response(stream, { status: 200 });
}

/** Bodies of every fetch call so far, parsed. */
function bodies(): URLSearchParams[] {
  return fetchMock.mock.calls.map((c) => new URLSearchParams((c[1] as RequestInit).body as string));
}

/** Parsed body of the nth fetch call. */
function body(n = 0): URLSearchParams {
  return bodies()[n]!;
}

function urls(): string[] {
  return fetchMock.mock.calls.map((c) => c[0] as string);
}

/**
 * Run `promise` to settlement while draining the retry backoff timers. Real fetches are
 * already resolved by the mock, so a generous virtual advance costs nothing.
 */
async function settle<T>(promise: Promise<T>, advanceMs = 60_000): Promise<T> {
  const raced = promise.then(
    (v) => ({ ok: true as const, v }),
    (e) => ({ ok: false as const, e }),
  );
  await vi.advanceTimersByTimeAsync(advanceMs);
  const r = await raced;
  if (r.ok) return r.v;
  throw r.e;
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  resetTauriMocks();
  resetTransportHealth();
  onInvoke("probe_server", () => ({ reachable: true, status: 200, elapsedMs: 90, error: null }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("apiPost request shape", () => {
  it("posts a form-encoded body to <base>/rest/<endpoint>", async () => {
    fetchMock.mockResolvedValue(ok({ status: "ok", starred2: {} }));

    await settle(fetchStarred2(BASE, "alice", cred));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urls()[0]).toBe("http://music.example/rest/getStarred2");
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(body().get("u")).toBe("alice");
    expect(body().get("t")).toBe("tok");
    expect(body().get("s")).toBe("slt");
    expect(body().get("v")).toBe("1.16.1");
    expect(body().get("c")).toBe("canon");
    expect(body().get("f")).toBe("json");
  });

  it.each([
    ["http://music.example/", "http://music.example/rest/getStarred2"],
    ["http://music.example///", "http://music.example/rest/getStarred2"],
    ["http://music.example/rest", "http://music.example/rest/getStarred2"],
    ["http://music.example/rest/", "http://music.example/rest/getStarred2"],
    ["http://music.example/music", "http://music.example/music/rest/getStarred2"],
  ])("normalizes base url %s", async (base, expected) => {
    fetchMock.mockResolvedValue(ok({ status: "ok", starred2: {} }));

    await settle(fetchStarred2(base, "alice", cred));

    expect(urls()[0]).toBe(expected);
  });

  it("aborts an attempt at exactly 12s and never before", async () => {
    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      capturedSignal = init.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });

    const promise = fetchStarred2(BASE, "alice", cred).catch((e: Error) => e);

    await vi.advanceTimersByTimeAsync(11_999);
    expect(capturedSignal!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(capturedSignal!.aborted).toBe(true);

    const err = await settle(promise);
    expect((err as Error).message).toBe("getStarred2 failed after 3 attempts: timed out after 12000ms");
  });

  it("aborts a response whose body stalls after the headers arrive", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      Promise.resolve(stalledBody(init.signal as AbortSignal)),
    );

    const err = await settle(fetchStarred2(BASE, "alice", cred).catch((e: Error) => e));

    expect((err as Error).message).toBe("getStarred2 failed after 3 attempts: timed out after 12000ms");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps the abort armed until the body is read, not just the headers", async () => {
    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      capturedSignal = init.signal as AbortSignal;
      return Promise.resolve(stalledBody(init.signal as AbortSignal));
    });

    const promise = fetchStarred2(BASE, "alice", cred).catch((e: Error) => e);

    await vi.advanceTimersByTimeAsync(11_999);
    expect(capturedSignal!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(capturedSignal!.aborted).toBe(true);

    await settle(promise);
  });

  it("gives the body transfer its own budget rather than the handshake's leftovers", async () => {
    // A slow link can spend most of the ceiling on the handshake and still be perfectly
    // healthy; the timeout is there to bound a stall, not the size of a legitimate answer.
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      // The stream is built when the headers land, not when the call is made, so the body
      // transfer genuinely starts its 8s after the handshake has spent its own 8s.
      return new Promise<Response>((resolve) => {
        setTimeout(() => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
              setTimeout(() => {
                controller.enqueue(new TextEncoder().encode('{"subsonic-response":{"status":"ok","starred2":{}}}'));
                controller.close();
              }, 8_000);
            },
          });
          resolve(new Response(stream, { status: 200 }));
        }, 8_000);
      });
    });

    const promise = fetchStarred2(BASE, "alice", cred);
    await vi.advanceTimersByTimeAsync(16_000);

    await expect(promise).resolves.toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves no timer armed once a stalled body has been abandoned", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      Promise.resolve(stalledBody(init.signal as AbortSignal)),
    );

    await settle(fetchStarred2(BASE, "alice", cred).catch((e: Error) => e));

    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timeout timer when the request resolves", async () => {
    fetchMock.mockResolvedValue(ok({ status: "ok", starred2: {} }));

    await settle(fetchStarred2(BASE, "alice", cred));

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("apiPost retry policy", () => {
  it("makes exactly 3 attempts on a repeatedly rejecting fetch", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(fetchStarred2(BASE, "alice", cred))).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("backs off 400ms then 800ms between attempts", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));
    const promise = fetchStarred2(BASE, "alice", cred).catch(() => undefined);

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(399);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(799);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await settle(promise);
  });

  it("tries the alt url inside every attempt, not only the first", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(fetchStarred2(BASE, "alice", cred, ALT))).rejects.toThrow();

    expect(urls()).toEqual([
      "http://music.example/rest/getStarred2",
      "http://192.168.1.5:4533/rest/getStarred2",
      "http://music.example/rest/getStarred2",
      "http://192.168.1.5:4533/rest/getStarred2",
      "http://music.example/rest/getStarred2",
      "http://192.168.1.5:4533/rest/getStarred2",
    ]);
  });

  it("returns as soon as the alt url answers, without burning a backoff delay", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Load failed")).mockResolvedValue(ok({ status: "ok", starred2: {} }));

    const promise = fetchStarred2(BASE, "alice", cred, ALT);
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    await settle(promise);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([429, 502, 503, 504])("retries HTTP %i", async (status) => {
    fetchMock.mockResolvedValue(httpStatus(status));

    await expect(settle(fetchStarred2(BASE, "alice", cred))).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("waits as long as a 429 asks before trying again", async () => {
    fetchMock
      .mockImplementationOnce(() =>
        Promise.resolve(new Response("{}", { status: 429, headers: { "Retry-After": "3" } })),
      )
      .mockImplementation(() => Promise.resolve(ok({ status: "ok", starred2: {} })));
    const promise = fetchStarred2(BASE, "alice", cred);

    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await settle(promise);
  });

  it("hands back a 429 asking for a longer wait than a request should take", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response("{}", { status: 429, headers: { "Retry-After": "120" } })),
    );

    await expect(settle(fetchStarred2(BASE, "alice", cred))).rejects.toThrow("getStarred2 returned 429");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401, 404, 500])("hands HTTP %i straight back without retrying", async (status) => {
    fetchMock.mockResolvedValue(httpStatus(status));

    await expect(settle(fetchStarred2(BASE, "alice", cred))).rejects.toThrow(`getStarred2 returned ${status}`);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns a retriable status to the caller once the attempts are spent", async () => {
    // A fresh Response per call, as real fetch gives: a single shared one has its body
    // consumed by the first attempt and cannot be read by the next.
    fetchMock.mockImplementation(() => Promise.resolve(httpStatus(503)));

    // Not the "failed after 3 attempts" transport error: the last attempt's response is
    // returned, so the caller's own status check is what throws.
    await expect(settle(fetchStarred2(BASE, "alice", cred))).rejects.toThrow("getStarred2 returned 503");
  });
});

describe("apiPost error naming", () => {
  it("never surfaces a bare 'Load failed'", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    const err = (await settle(fetchStarred2(BASE, "alice", cred).catch((e: Error) => e))) as Error;

    expect(err.message).toBe("getStarred2 failed after 3 attempts: Load failed");
    expect(err.message).not.toBe("Load failed");
  });

  it("names the endpoint that burned the attempts", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    const err = (await settle(fetchAlbumListByType(BASE, "alice", cred, "recent").catch((e: Error) => e))) as Error;

    expect(err.message).toContain("getAlbumList2");
  });

  it("says '1 attempt' singular for a non-idempotent endpoint", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    const err = (await settle(scrobbleTrack(BASE, "alice", cred, "tr-1", 1000).catch((e: Error) => e))) as Error;

    expect(err.message).toBe("scrobble.view failed after 1 attempt: Load failed");
  });

  it("reports the last failure, not the first", async () => {
    fetchMock.mockResolvedValueOnce(httpStatus(503)).mockRejectedValue(new TypeError("connection reset"));

    const err = (await settle(fetchStarred2(BASE, "alice", cred).catch((e: Error) => e))) as Error;

    expect(err.message).toBe("getStarred2 failed after 3 attempts: connection reset");
  });

  it("stringifies a non-Error rejection", async () => {
    fetchMock.mockRejectedValue("boom");

    const err = (await settle(fetchStarred2(BASE, "alice", cred).catch((e: Error) => e))) as Error;

    expect(err.message).toBe("getStarred2 failed after 3 attempts: boom");
  });
});

describe("non-idempotent endpoints", () => {
  it("gives scrobble exactly one shot while star gets three", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(scrobbleTrack(BASE, "alice", cred, "tr-1", 1000))).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    await expect(settle(starTrack(BASE, "alice", cred, "tr-1"))).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not send a timed-out scrobble to the alt url", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });

    const promise = scrobbleTrack(BASE, "alice", cred, "tr-1", 1000).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(12_000);
    await settle(promise);

    // A timeout may have been applied server-side, so the alt route must never see it.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urls()).toEqual(["http://music.example/rest/scrobble.view"]);
  });

  it("does not send an opaquely rejected scrobble to the alt url", async () => {
    // The dominant Linux failure is a resolver stall rejecting with TypeError("Load failed"),
    // not an AbortError, and fetch cannot say whether the request reached the server. Both
    // routes are the same Navidrome, so a write that reached either one is already applied.
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(scrobbleTrack(BASE, "alice", cred, "tr-1", 1000, ALT))).rejects.toThrow();

    expect(urls()).toEqual(["http://music.example/rest/scrobble.view"]);
  });

  it("does not send an opaquely rejected playlist update to the alt url", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(addTrackToNavidromePlaylist(BASE, "alice", cred, "pl-1", "tr-1", ALT))).rejects.toThrow();

    expect(urls()).toEqual(["http://music.example/rest/updatePlaylist"]);
  });

  it("sends a scrobble to the alt url once only the alt url has answered", async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve().then(() => {
        if (url.startsWith(BASE)) throw new TypeError("Load failed");
        return ok();
      }),
    );

    await settle(starTrack(BASE, "alice", cred, "tr-1", ALT));
    fetchMock.mockClear();
    await settle(scrobbleTrack(BASE, "alice", cred, "tr-1", 1000, ALT));

    expect(urls()).toEqual(["http://192.168.1.5:4533/rest/scrobble.view"]);
  });

  it("tries the route that last answered first", async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve().then(() => {
        if (url.startsWith(BASE)) throw new TypeError("Load failed");
        return ok({ status: "ok", starred2: {} });
      }),
    );

    await settle(fetchStarred2(BASE, "alice", cred, ALT));
    fetchMock.mockClear();
    fetchMock.mockImplementation(() => Promise.resolve(ok({ status: "ok", starred2: {} })));
    await settle(fetchStarred2(BASE, "alice", cred, ALT));
    await settle(fetchStarred2(BASE, "alice", cred));

    expect(urls()).toEqual(["http://192.168.1.5:4533/rest/getStarred2", "http://music.example/rest/getStarred2"]);
  });

  it("still tries the alt url for an idempotent endpoint that rejects", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(starTrack(BASE, "alice", cred, "tr-1", ALT))).rejects.toThrow();

    expect(urls()).toContain("http://192.168.1.5:4533/rest/star.view");
  });

  it("does not retry a non-idempotent endpoint answering with a retriable status", async () => {
    fetchMock.mockResolvedValue(httpStatus(503));

    await expect(settle(scrobbleTrack(BASE, "alice", cred, "tr-1", 1000))).rejects.toThrow(
      "scrobble.view returned 503",
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a now-playing report, which sets a state rather than appending a play", async () => {
    // submission=false tells the server which track is on, the same shape of write as a
    // star. Repeating it cannot double anything, and dropping it after one lost request
    // leaves Navidrome saying nothing is playing for the rest of the track.
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(reportNowPlaying(BASE, "alice", cred, "tr-1"))).rejects.toThrow("failed after 3 attempts");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(body(0).get("submission")).toBe("false");
  });

  it("stops retrying a now-playing report once its track is no longer playing", async () => {
    // A retry landing after the next track's report would put the old track back on the
    // server for the rest of the new one.
    const controller = new AbortController();
    fetchMock.mockImplementation(() => {
      controller.abort();
      return Promise.reject(new TypeError("Load failed"));
    });

    await expect(settle(reportNowPlaying(BASE, "alice", cred, "tr-1", ALT, controller.signal))).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancels an in-flight now-playing report when its track stops playing", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      requestSignal = init.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });

    const report = reportNowPlaying(BASE, "alice", cred, "tr-1", undefined, controller.signal).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();

    expect(requestSignal?.aborted).toBe(true);
    await settle(report);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends a rejected now-playing report to the alt url", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(reportNowPlaying(BASE, "alice", cred, "tr-1", ALT))).rejects.toThrow();

    expect(urls()).toContain("http://192.168.1.5:4533/rest/scrobble.view");
  });

  it("still gives the play submission exactly one shot on the same endpoint", async () => {
    // Both callers are scrobble.view; only the submission tells them apart.
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(scrobbleTrack(BASE, "alice", cred, "tr-1", 1000, ALT))).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(body(0).get("submission")).toBe("true");
  });

  it("matches the endpoint name with or without the .view suffix", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));

    // scrobble.view (suffixed) and createPlaylist (bare) are both in the set.
    await expect(settle(scrobbleTrack(BASE, "alice", cred, "tr-1", 1000))).rejects.toThrow("failed after 1 attempt");
  });
});

describe("a newer write to the same thing", () => {
  // A retried write still on its ladder can land after a newer one and put the old value back.
  function ratingOf(n: number): string | null {
    return body(n).get("rating");
  }

  it("withdraws an older rating still retrying, which then settles quietly", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      new URLSearchParams(init.body as string).get("rating") === "5"
        ? Promise.reject(new TypeError("Load failed"))
        : Promise.resolve(ok()),
    );

    const older = setRating(BASE, "alice", cred, "tr-1", 5);
    await vi.advanceTimersByTimeAsync(10);
    const newer = setRating(BASE, "alice", cred, "tr-1", 0);

    await expect(settle(older)).resolves.toBeUndefined();
    await expect(settle(newer)).resolves.toBeUndefined();
    expect(bodies().map((_, i) => ratingOf(i))).toEqual(["5", "0"]);
  });

  it("leaves a rating for another track alone", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      new URLSearchParams(init.body as string).get("id") === "tr-1"
        ? Promise.reject(new TypeError("Load failed"))
        : Promise.resolve(ok()),
    );

    const first = setRating(BASE, "alice", cred, "tr-1", 5).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(10);
    await settle(setRating(BASE, "alice", cred, "tr-2", 3));

    expect(String(await settle(first))).toContain("failed after 3 attempts");
    expect(bodies().filter((b) => b.get("id") === "tr-1")).toHaveLength(3);
  });

  it("withdraws an older queue save still retrying", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      new URLSearchParams(init.body as string).get("current") === "old"
        ? Promise.reject(new TypeError("Load failed"))
        : Promise.resolve(ok()),
    );

    const older = savePlayQueue(BASE, "alice", cred, ["old"], "old", 0);
    await vi.advanceTimersByTimeAsync(10);
    const newer = savePlayQueue(BASE, "alice", cred, ["new"], "new", 0);

    await expect(settle(older)).resolves.toBeUndefined();
    await settle(newer);
    expect(bodies().map((b) => b.get("current"))).toEqual(["old", "new"]);
  });
});

describe("createNavidromePlaylist", () => {
  it("creates the playlist with its tracks in order in one request", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(ok({ status: "ok", playlist: { id: "pl-9", name: "Mix", songCount: 3 } })),
    );

    const created = await settle(createNavidromePlaylist(BASE, "alice", cred, "Mix", ["c", "a", "b"]));

    expect(urls()).toEqual([`${BASE}/rest/createPlaylist`]);
    expect(body().get("name")).toBe("Mix");
    expect(body().getAll("songId")).toEqual(["c", "a", "b"]);
    expect(created.id).toBe("pl-9");
  });
});

describe("replaceNavidromePlaylistTracks", () => {
  it("replaces the server's whole list without trusting a locally stored count", async () => {
    // Removing indices 0..n-1 by the local count left any surplus on a longer server list,
    // and the playlist grew on every smart refresh.
    fetchMock.mockImplementation(() => Promise.resolve(ok()));

    await settle(replaceNavidromePlaylistTracks(BASE, "alice", cred, "pl-1", ["a", "b"]));

    expect(urls()).toEqual([`${BASE}/rest/createPlaylist`]);
    expect(body().get("playlistId")).toBe("pl-1");
    expect(body().getAll("songId")).toEqual(["a", "b"]);
    expect(body().has("songIndexToRemove")).toBe(false);
  });
});

describe("SubsonicError", () => {
  it("carries a code 70 from an HTTP 200 error envelope", async () => {
    fetchMock.mockResolvedValue(failed({ code: 70, message: "Song not found" }));

    const err = (await settle(
      scrobbleTrack(BASE, "alice", cred, "tr-1", 1000).catch((e: Error) => e),
    )) as SubsonicError;

    expect(err).toBeInstanceOf(SubsonicError);
    expect(err.name).toBe("SubsonicError");
    expect(err.code).toBe(70);
    expect(err.message).toBe("Song not found");
  });

  it("carries the code from a read endpoint too", async () => {
    fetchMock.mockResolvedValue(failed({ code: 40, message: "Wrong username or password" }));

    const err = (await settle(fetchStarred2(BASE, "alice", cred).catch((e: Error) => e))) as SubsonicError;

    expect(err).toBeInstanceOf(SubsonicError);
    expect(err.code).toBe(40);
    expect(err.message).toBe("Wrong username or password");
  });

  it.each([40, 41, 50])("distinguishes auth code %i from the droppable 70", async (code) => {
    fetchMock.mockResolvedValue(failed({ code, message: "nope" }));

    const err = (await settle(
      scrobbleTrack(BASE, "alice", cred, "tr-1", 1000).catch((e: Error) => e),
    )) as SubsonicError;

    expect(err.code).toBe(code);
    // Mirrors useScrobbleFlush's PERMANENT_SUBSONIC_CODES predicate.
    expect(new Set([70]).has(err.code as number)).toBe(false);
  });

  it("uses a null code and a suffix-free message when the envelope has no error object", async () => {
    fetchMock.mockResolvedValue(failed(undefined));

    const err = (await settle(starTrack(BASE, "alice", cred, "tr-1").catch((e: Error) => e))) as SubsonicError;

    expect(err.code).toBeNull();
    expect(err.message).toBe("star.view failed");
  });

  it("builds a default message naming the code when the server sends no message", async () => {
    fetchMock.mockResolvedValue(failed({ code: 70 }));

    const err = (await settle(starTrack(BASE, "alice", cred, "tr-1").catch((e: Error) => e))) as SubsonicError;

    expect(err.message).toBe("star.view failed with code 70");
  });

  it("keeps code 0 rather than collapsing it to null", async () => {
    fetchMock.mockResolvedValue(failed({ code: 0, message: "generic" }));

    const err = (await settle(starTrack(BASE, "alice", cred, "tr-1").catch((e: Error) => e))) as SubsonicError;

    expect(err.code).toBe(0);
  });

  it("throws a plain Error, not a SubsonicError, for a non-200 response", async () => {
    fetchMock.mockResolvedValue(httpStatus(500));

    const err = (await settle(starTrack(BASE, "alice", cred, "tr-1").catch((e: Error) => e))) as Error;

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SubsonicError);
    expect(err.message).toBe("star.view returned 500");
  });

  it("resolves without throwing on an ok envelope", async () => {
    fetchMock.mockResolvedValue(ok());

    await expect(settle(starTrack(BASE, "alice", cred, "tr-1"))).resolves.toBeUndefined();
  });

  it("sends each caller's own params", async () => {
    // A Response body can only be read once, so build a fresh one per call.
    fetchMock.mockImplementation(async () => ok());

    await settle(starTrack(BASE, "alice", cred, "tr-9"));
    expect(body().get("id")).toBe("tr-9");

    fetchMock.mockClear();
    await settle(setRating(BASE, "alice", cred, "tr-9", 0));
    expect(body().get("id")).toBe("tr-9");
    expect(body().get("rating")).toBe("0");

    fetchMock.mockClear();
    await settle(scrobbleTrack(BASE, "alice", cred, "tr-9", 1_700_000_000_000));
    expect(body().get("submission")).toBe("true");
    expect(body().get("time")).toBe("1700000000000");
  });
});

describe("a refused saved credential", () => {
  afterEach(() => {
    resetCredentialRejections();
  });

  it("is recorded against the server by a read", async () => {
    fetchMock.mockResolvedValue(failed({ code: 40, message: "Wrong username or password" }));

    await settle(fetchStarred2(BASE, "alice", cred).catch(() => undefined));

    expect(isCredentialRejected(BASE)).toBe(true);
  });

  it("is recorded against the server by a write", async () => {
    fetchMock.mockResolvedValue(failed({ code: 40, message: "Wrong username or password" }));

    await settle(starTrack(BASE, "alice", cred, "tr-1").catch(() => undefined));

    expect(isCredentialRejected(BASE)).toBe(true);
  });

  it("is recorded by a playlist request", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(failed({ code: 44, message: "Invalid API key" })));

    await settle(fetchPlaylists(BASE, "alice", cred).catch(() => undefined));

    expect(isCredentialRejected(BASE)).toBe(true);
  });

  it("is recorded by a read that answers nothing on failure", async () => {
    fetchMock.mockResolvedValue(failed({ code: 40, message: "Wrong username or password" }));

    expect(await settle(getPlayQueue(BASE, "alice", cred))).toBeNull();

    expect(isCredentialRejected(BASE)).toBe(true);
  });

  it("clears on the next request the server accepts", async () => {
    fetchMock.mockResolvedValueOnce(failed({ code: 40 }));
    await settle(fetchStarred2(BASE, "alice", cred).catch(() => undefined));
    fetchMock.mockResolvedValueOnce(ok({ status: "ok", starred2: {} }));

    await settle(fetchStarred2(BASE, "alice", cred));

    expect(isCredentialRejected(BASE)).toBe(false);
  });

  it("is not recorded by a login attempt, which reports its own refusal", async () => {
    fetchMock.mockResolvedValue(failed({ code: 40, message: "Wrong username or password" }));

    await settle(authenticate(BASE, "alice", "typo").catch(() => undefined));

    expect(isCredentialRejected(BASE)).toBe(false);
  });
});

describe("fetchNewAlbumsUntilKnown", () => {
  // Mirrors NEWEST_PAGE_SIZE (and the known run that ends the walk) inside fetchNewAlbumsUntilKnown.
  const PAGE_SIZE = 50;

  function walk(isKnown: (id: string) => boolean) {
    return settle(
      fetchNewAlbumsUntilKnown({ baseUrl: BASE, username: "alice", credential: cred, isKnown: (a) => isKnown(a.id) }),
    );
  }

  it("asks for the newest albums and stops after a page of known ones, in one request", async () => {
    fetchMock.mockResolvedValue(albumPage(PAGE_SIZE));

    await expect(walk(() => true)).resolves.toEqual({ albums: [], sawKnown: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(body().get("type")).toBe("newest");
    expect(body().get("size")).toBe(String(PAGE_SIZE));
  });

  it("keeps the new albums listed behind a known one", async () => {
    fetchMock.mockResolvedValue(albumPage(10));

    const result = await walk((id) => id === "al-0" || id === "al-5");

    expect(result.albums.map((a) => a.id)).toEqual(["al-1", "al-2", "al-3", "al-4", "al-6", "al-7", "al-8", "al-9"]);
    expect(result.sawKnown).toBe(true);
  });

  it("reads the next page when a whole page is new, and stops at a page of known albums", async () => {
    fetchMock.mockResolvedValueOnce(albumPage(PAGE_SIZE, 0)).mockResolvedValueOnce(albumPage(PAGE_SIZE, PAGE_SIZE));

    const result = await walk((id) => Number(id.slice(3)) >= PAGE_SIZE);

    expect(result.albums).toHaveLength(PAGE_SIZE);
    expect(bodies().map((b) => b.get("offset"))).toEqual(["0", String(PAGE_SIZE)]);
  });

  it("says no album was known when the list ends without one", async () => {
    fetchMock.mockResolvedValue(albumPage(4));

    const result = await walk(() => false);

    expect(result).toMatchObject({ sawKnown: false });
    expect(result.albums).toHaveLength(4);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws rather than looping when the server ignores the offset", async () => {
    fetchMock.mockImplementation(async () => albumPage(PAGE_SIZE));

    await expect(walk(() => false)).rejects.toThrow("ignored the offset");
  });

  it("throws when a page fails instead of returning the albums found so far", async () => {
    fetchMock.mockResolvedValueOnce(albumPage(PAGE_SIZE)).mockResolvedValue(httpStatus(500));

    await expect(walk(() => false)).rejects.toThrow("getAlbumList2 returned 500");
  });
});

describe("fetchAllAlbums", () => {
  // Mirrors the PAGE_SIZE constant inside fetchAllAlbums. If that changes, the
  // "requests another page after an exactly-full one" test goes red, which is the point.
  const PAGE_SIZE = 500;
  // Mirrors MAX_ALBUMS inside fetchAllAlbums for the same reason.
  const MAX_ALBUMS = 500_000;

  it("returns an empty list from a single request for an empty library", async () => {
    fetchMock.mockResolvedValue(albumPage(0));

    await expect(settle(fetchAllAlbums(BASE, "alice", cred))).resolves.toEqual([]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["albumList2 missing", ok({ status: "ok" })],
    ["album missing", ok({ status: "ok", albumList2: {} })],
  ])("treats a %s envelope as an empty page", async (_label, res) => {
    fetchMock.mockResolvedValue(res);

    await expect(settle(fetchAllAlbums(BASE, "alice", cred))).resolves.toEqual([]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops after a short page", async () => {
    fetchMock.mockResolvedValue(albumPage(PAGE_SIZE - 1));

    const albums = await settle(fetchAllAlbums(BASE, "alice", cred));

    expect(albums).toHaveLength(PAGE_SIZE - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("requests another page after an exactly-full one", async () => {
    fetchMock.mockResolvedValueOnce(albumPage(PAGE_SIZE)).mockResolvedValueOnce(albumPage(0));

    const albums = await settle(fetchAllAlbums(BASE, "alice", cred));

    expect(albums).toHaveLength(PAGE_SIZE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("walks the offset forward across pages", async () => {
    fetchMock
      .mockResolvedValueOnce(albumPage(PAGE_SIZE, 0))
      .mockResolvedValueOnce(albumPage(PAGE_SIZE, PAGE_SIZE))
      .mockResolvedValueOnce(albumPage(3, PAGE_SIZE * 2));

    const albums = await settle(fetchAllAlbums(BASE, "alice", cred));

    expect(albums).toHaveLength(PAGE_SIZE * 2 + 3);
    expect(bodies().map((b) => b.get("offset"))).toEqual(["0", String(PAGE_SIZE), String(PAGE_SIZE * 2)]);
    expect(body().get("type")).toBe("alphabeticalByName");
    expect(body().get("size")).toBe(String(PAGE_SIZE));
  });

  it("throws rather than returning the pages it already has when a later page 500s", async () => {
    fetchMock.mockResolvedValueOnce(albumPage(PAGE_SIZE)).mockResolvedValue(httpStatus(500));

    await expect(settle(fetchAllAlbums(BASE, "alice", cred))).rejects.toThrow("getAlbumList2 returned 500");
  });

  it("throws when a later page answers 200 with an error envelope", async () => {
    fetchMock
      .mockResolvedValueOnce(albumPage(PAGE_SIZE))
      .mockResolvedValue(failed({ code: 0, message: "database locked" }));

    await expect(settle(fetchAllAlbums(BASE, "alice", cred))).rejects.toThrow("database locked");
  });

  it("throws a default message when a failed envelope carries no error object", async () => {
    fetchMock.mockResolvedValue(failed(undefined));

    await expect(settle(fetchAllAlbums(BASE, "alice", cred))).rejects.toThrow("Failed to fetch albums");
  });

  it("propagates the named transport error when a later page's fetch never lands", async () => {
    fetchMock.mockResolvedValueOnce(albumPage(PAGE_SIZE)).mockRejectedValue(new TypeError("Load failed"));

    await expect(settle(fetchAllAlbums(BASE, "alice", cred))).rejects.toThrow(
      "getAlbumList2 failed after 3 attempts: Load failed",
    );
  });

  it("throws instead of looping when the server ignores the offset and repeats a page", async () => {
    // A fresh Response per call: one instance's body can only be read once.
    fetchMock.mockImplementation(() => Promise.resolve(albumPage(PAGE_SIZE)));

    await expect(settle(fetchAllAlbums(BASE, "alice", cred))).rejects.toThrow("getAlbumList2 ignored the offset");

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws once the walk passes the album ceiling instead of growing without bound", async () => {
    // Every page is full, and only its first id differs - which is all the repeated-page
    // guard reads - so the ceiling is the only thing that can stop the walk. Reaching it
    // means moving 500k albums through the fetch mock, so each one is cut to the single
    // field the walk reads and the shared tail is built as text once: a page of realistic
    // album objects spends the whole budget in JSON.parse, which is time this assertion
    // never reads and enough to time the case out on a loaded machine.
    const tailJson = Array.from({ length: PAGE_SIZE - 1 }, (_, i) => `{"id":"t${i}"}`).join(",");
    let served = 0;
    fetchMock.mockImplementation(() => {
      const body = `{"subsonic-response":{"status":"ok","albumList2":{"album":[{"id":"h${served++}"},${tailJson}]}}}`;
      return Promise.resolve(new Response(body, { status: 200 }));
    });

    await expect(settle(fetchAllAlbums(BASE, "alice", cred))).rejects.toThrow(
      `getAlbumList2 exceeded the ${MAX_ALBUMS} album ceiling`,
    );

    expect(fetchMock).toHaveBeenCalledTimes(MAX_ALBUMS / PAGE_SIZE);
  });

  it("threads the alt url through every page", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockResolvedValueOnce(albumPage(PAGE_SIZE))
      .mockResolvedValueOnce(albumPage(0));

    await settle(fetchAllAlbums(BASE, "alice", cred, ALT));

    expect(urls()).toEqual([
      "http://music.example/rest/getAlbumList2",
      "http://192.168.1.5:4533/rest/getAlbumList2",
      "http://192.168.1.5:4533/rest/getAlbumList2",
    ]);
  });
});

describe("authenticate / authenticateWithApiKey", () => {
  it("names the exact ping URL it tried, subpath included, when the server rejects it", async () => {
    fetchMock.mockResolvedValue(httpStatus(404));

    await expect(settle(authenticate(`${BASE}/music`, "alice", "pw"))).rejects.toThrow(
      "Server returned 404. Check URL (tried: http://music.example/music/rest/ping.view)",
    );
    expect(urls()[0]).toBe("http://music.example/music/rest/ping.view");
  });

  it("reports the same URL for the api-key path", async () => {
    fetchMock.mockResolvedValue(httpStatus(401));

    await expect(settle(authenticateWithApiKey(`${BASE}/music`, "alice", "key-1"))).rejects.toThrow(
      "Server returned 401. Check URL (tried: http://music.example/music/rest/ping.view)",
    );
  });

  it("still reports the status for a base URL that is not a parsable URL", async () => {
    // The error path is exactly the one a typo'd host lands in, so it must not throw its
    // own TypeError on the way to the message written for that user.
    fetchMock.mockResolvedValue(httpStatus(404));

    await expect(settle(authenticate("music.example", "alice", "pw"))).rejects.toThrow(
      "Server returned 404. Check URL (tried: music.example/rest/ping.view)",
    );
  });

  it("reports the api-key status for an unparsable base URL too", async () => {
    fetchMock.mockResolvedValue(httpStatus(404));

    await expect(settle(authenticateWithApiKey("music.example", "alice", "key-1"))).rejects.toThrow(
      "Server returned 404. Check URL (tried: music.example/rest/ping.view)",
    );
  });

  it("passes the server's own message through when the ping is 200 but the login fails", async () => {
    fetchMock.mockResolvedValue(failed({ code: 40, message: "Wrong username or password" }));

    await expect(settle(authenticate(BASE, "alice", "pw"))).rejects.toThrow("Wrong username or password");
  });

  it("keeps the Subsonic code on a refused password login", async () => {
    fetchMock.mockResolvedValue(failed({ code: 40, message: "Wrong username or password" }));

    const err = (await settle(authenticate(BASE, "alice", "pw").catch((e: Error) => e))) as SubsonicError;

    expect(err).toBeInstanceOf(SubsonicError);
    expect(err.code).toBe(40);
  });

  it("keeps the Subsonic code on a refused api-key login", async () => {
    fetchMock.mockResolvedValue(failed({ code: 44, message: "Invalid API key" }));

    const err = (await settle(authenticateWithApiKey(BASE, "alice", "key-1").catch((e: Error) => e))) as SubsonicError;

    expect(err).toBeInstanceOf(SubsonicError);
    expect(err.code).toBe(44);
    expect(err.message).toBe("Invalid API key");
  });
});

describe("transport breaker", () => {
  /** 3 x 12s of timeout plus the 400/800ms backoffs, and nothing beyond: advancing past
   *  that would expire the breaker's own cooldown inside the call that armed it. */
  const LADDER_MS = 38_000;

  /** A fetch that never answers, which is what a stalled HTTP layer does to every request. */
  function neverAnswers(): void {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
  }

  /** The native stack failing too, which is what a stall worth pausing requests for looks like. */
  function probeFails(): void {
    onInvoke("probe_server", () => ({ reachable: false, status: null, elapsedMs: 8000, error: "timed out" }));
  }

  it("stops spending 12s ladders once two in a row have timed out", async () => {
    probeFails();
    neverAnswers();

    await expect(settle(fetchStarred2(BASE, "alice", cred), LADDER_MS)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(settle(fetchStarred2(BASE, "alice", cred), LADDER_MS)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(6);

    await expect(fetchStarred2(BASE, "alice", cred)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("counts a primary that times out as a stall even when the alt url fails fast", async () => {
    probeFails();
    fetchMock.mockImplementation(
      (url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          if (url.startsWith(ALT)) reject(new TypeError("Load failed"));
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );

    await settle(
      fetchStarred2(BASE, "alice", cred, ALT).catch(() => undefined),
      LADDER_MS,
    );
    await settle(
      fetchStarred2(BASE, "alice", cred, ALT).catch(() => undefined),
      LADDER_MS,
    );
    const callsAfterTwoLadders = fetchMock.mock.calls.length;

    await expect(fetchStarred2(BASE, "alice", cred, ALT)).rejects.toBeInstanceOf(TransportStalledError);
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterTwoLadders);
  });

  it("names the likely cause instead of a bare millisecond count", async () => {
    neverAnswers();

    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    const err = (await settle(
      fetchStarred2(BASE, "alice", cred).catch((e: Error) => e),
      LADDER_MS,
    )) as Error;

    expect(err.message).toContain("Network Proxy");
    expect(err.message).toContain("90ms");
  });

  it("names the endpoint it refused to attempt while the transport is stalled", async () => {
    probeFails();
    neverAnswers();
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );

    const err = (await fetchStarred2(BASE, "alice", cred).catch((e: Error) => e)) as Error;

    expect(err.message).toContain("getStarred2");
    // Typed, so a caller counting per-record failures can tell a refusal from a failure.
    expect(err).toBeInstanceOf(TransportStalledError);
  });

  it("probes the native stack once, not once per failed attempt", async () => {
    probeFails();
    neverAnswers();
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    await fetchStarred2(BASE, "alice", cred).catch(() => undefined);

    expect(invokeCount("probe_server")).toBe(1);
  });

  it("leaves the first failure's message alone, since one stall is not evidence", async () => {
    neverAnswers();

    const err = (await settle(
      fetchStarred2(BASE, "alice", cred).catch((e: Error) => e),
      LADDER_MS,
    )) as Error;

    expect(err.message).toBe("getStarred2 failed after 3 attempts: timed out after 12000ms");
    expect(invokeCount("probe_server")).toBe(0);
  });

  it("does not trip on a server that answers, however unhappily", async () => {
    // A shared Response would be consumed by the first body read and reject the rest with
    // "Body is unusable", which is not a timeout and would pass this test for free.
    fetchMock.mockImplementation(() => httpStatus(503));

    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );

    expect(fetchMock).toHaveBeenCalledTimes(9);
    expect(invokeCount("probe_server")).toBe(0);
  });

  it("forgets a stall the moment a request gets through", async () => {
    neverAnswers();
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    fetchMock.mockResolvedValue(ok({ status: "ok", starred2: {} }));
    await settle(fetchStarred2(BASE, "alice", cred), LADDER_MS);

    neverAnswers();
    const err = (await settle(
      fetchStarred2(BASE, "alice", cred).catch((e: Error) => e),
      LADDER_MS,
    )) as Error;

    expect(err.message).toBe("getStarred2 failed after 3 attempts: timed out after 12000ms");
  });

  it("keeps sending after a stall the native stack disproves", async () => {
    neverAnswers();
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    const err = (await settle(
      fetchStarred2(BASE, "alice", cred).catch((e: Error) => e),
      LADDER_MS,
    )) as Error;

    fetchMock.mockImplementation(() => ok({ status: "ok", starred2: {} }));
    await settle(fetchStarred2(BASE, "alice", cred), LADDER_MS);

    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(err.message).toContain("90ms");
    expect(err.message).not.toContain("Network Proxy");
  });

  it("lets a healed transport back in once the cooldown passes", async () => {
    probeFails();
    neverAnswers();
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    const attemptsWhileOpen = fetchMock.mock.calls.length;

    vi.setSystemTime(Date.now() + 15_001);
    fetchMock.mockResolvedValue(ok({ status: "ok", starred2: {} }));
    await settle(fetchStarred2(BASE, "alice", cred), LADDER_MS);

    expect(fetchMock).toHaveBeenCalledTimes(attemptsWhileOpen + 1);
  });
});

describe("what the transport breaker refuses to speak for", () => {
  const LADDER_MS = 38_000;
  const OTHER_SERVER = "http://other.example";

  function neverAnswers(): void {
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
  }

  /** Two full ladders against BASE with the native stack failing too, which opens the breaker. */
  async function stallBase(): Promise<void> {
    onInvoke("probe_server", () => ({ reachable: false, status: null, elapsedMs: 8000, error: "timed out" }));
    neverAnswers();
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );
  }

  it("leaves a different server alone", async () => {
    await stallBase();
    fetchMock.mockImplementation(() => ok({ status: "ok", starred2: {} }));
    const before = fetchMock.mock.calls.length;

    await settle(fetchStarred2(OTHER_SERVER, "alice", cred), LADDER_MS);

    expect(fetchMock).toHaveBeenCalledTimes(before + 1);
    expect(urls()[before]).toContain(OTHER_SERVER);
  });

  it("still lets the user re-test the stalled server itself", async () => {
    await stallBase();
    fetchMock.mockImplementation(() => ok({ status: "ok" }));
    const before = fetchMock.mock.calls.length;

    await expect(settle(authenticate(BASE, "alice", "pw"), LADDER_MS)).resolves.toMatchObject({
      type: "md5",
    });
    expect(fetchMock).toHaveBeenCalledTimes(before + 1);
  });

  it("is not opened by single-shot writes, which spend a third of the evidence", async () => {
    neverAnswers();
    await settle(
      scrobbleTrack(BASE, "alice", cred, "tr-1", 1000).catch(() => undefined),
      13_000,
    );
    await settle(
      scrobbleTrack(BASE, "alice", cred, "tr-2", 2000).catch(() => undefined),
      13_000,
    );

    const before = fetchMock.mock.calls.length;
    await settle(
      fetchStarred2(BASE, "alice", cred).catch(() => undefined),
      LADDER_MS,
    );

    expect(fetchMock).toHaveBeenCalledTimes(before + 3);
    expect(invokeCount("probe_server")).toBe(0);
  });
});

describe("fetchScanStatus", () => {
  it("reads the three watermark values the sync compares", async () => {
    fetchMock.mockResolvedValue(
      ok({
        status: "ok",
        serverVersion: "0.64.0 (1072e9f7)",
        scanStatus: { scanning: false, count: 17678, lastScan: "2026-09-13T03:00:26Z" },
      }),
    );
    await expect(settle(fetchScanStatus(BASE, "alice", cred))).resolves.toEqual({
      lastScan: "2026-09-13T03:00:26Z",
      songCount: 17678,
      serverVersion: "0.64.0 (1072e9f7)",
    });
  });

  it("reports nulls rather than inventing values the server did not send", async () => {
    fetchMock.mockResolvedValue(ok({ status: "ok" }));
    await expect(settle(fetchScanStatus(BASE, "alice", cred))).resolves.toEqual({
      lastScan: null,
      songCount: null,
      serverVersion: null,
    });
  });

  it("rejects when the server refuses the endpoint, so the caller falls back", async () => {
    // Some deployments restrict getScanStatus to admins. A rejection has to reach the caller
    // as "no evidence"; swallowed into a null-filled watermark it would read as "unchanged".
    fetchMock.mockResolvedValue(failed({ code: 50, message: "User is not authorized" }));
    await expect(settle(fetchScanStatus(BASE, "alice", cred))).rejects.toThrow("User is not authorized");
  });
});

describe("songExists", () => {
  it("says yes for an id the server still answers for", async () => {
    fetchMock.mockResolvedValue(ok({ status: "ok", song: { id: "tr-1" } }));
    await expect(settle(songExists(BASE, "alice", cred, "tr-1"))).resolves.toBe(true);
  });

  it("says no only for the server's own not-found code", async () => {
    fetchMock.mockResolvedValue(failed({ code: 70, message: "Song not found" }));
    await expect(settle(songExists(BASE, "alice", cred, "tr-1"))).resolves.toBe(false);
  });

  it("gives no verdict when the failure is about the account, not the id", async () => {
    fetchMock.mockResolvedValue(failed({ code: 40, message: "Wrong username or password" }));
    await expect(settle(songExists(BASE, "alice", cred, "tr-1"))).resolves.toBeNull();
  });

  it("gives no verdict when the request never reached the server", async () => {
    fetchMock.mockRejectedValue(new TypeError("Load failed"));
    await expect(settle(songExists(BASE, "alice", cred, "tr-1"))).resolves.toBeNull();
  });

  it("gives no verdict on an HTTP error", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(httpStatus(500)));
    await expect(settle(songExists(BASE, "alice", cred, "tr-1"))).resolves.toBeNull();
  });
});
