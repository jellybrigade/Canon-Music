import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/keychain", () => ({ keychain: { get: vi.fn() } }));
vi.mock("../db", () => ({
  getDb: vi.fn(async () => ({ select: async () => [], execute: async () => undefined })),
}));

import { keychain } from "../lib/keychain";
import { fetchAlbumTags, lastfmKeyNeedsPro } from "./lastfm";

function answerWith(response: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(async () => response());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const proRequired = () => jsonResponse({ error: 33, message: "Pro Required" }, 403);

async function settle<T>(promise: Promise<T>): Promise<T> {
  const settled = Promise.allSettled([promise]);
  await vi.runAllTimersAsync();
  const [result] = await settled;
  if (result?.status !== "fulfilled") throw new Error("rejected");
  return result.value;
}

const LONGER_THAN_RETRY_MS = 10 * 60 * 1000;

// The answer is kept per key for the session, so every test uses a key of its own.
let keyNumber = 0;
function freshKey(): string {
  keyNumber += 1;
  return `key-${keyNumber}`;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("lastfmKeyNeedsPro", () => {
  it("says so when Last.fm refuses the key for lacking a Pro subscription", async () => {
    answerWith(proRequired);
    expect(await settle(lastfmKeyNeedsPro(freshKey()))).toBe(true);
  });

  it("passes a key Last.fm answers for", async () => {
    answerWith(() => jsonResponse({ artist: { name: "Cher" } }, 200));
    expect(await settle(lastfmKeyNeedsPro(freshKey()))).toBe(false);
  });

  it("does not blame Pro for a key refused for another reason", async () => {
    answerWith(() => jsonResponse({ error: 10, message: "Invalid API key" }, 403));
    expect(await settle(lastfmKeyNeedsPro(freshKey()))).toBe(false);
  });

  it("does not blame Pro when Last.fm can't be reached, and asks again only after a while", async () => {
    const key = freshKey();
    const unreachable = answerWith(() => Promise.reject(new TypeError("Load failed")));
    expect(await settle(lastfmKeyNeedsPro(key))).toBe(false);
    expect(await settle(lastfmKeyNeedsPro(key))).toBe(false);
    expect(unreachable).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(LONGER_THAN_RETRY_MS);
    answerWith(proRequired);
    expect(await settle(lastfmKeyNeedsPro(key))).toBe(true);
  });

  it("asks again after the wait when the wall clock was set back meanwhile", async () => {
    const key = freshKey();
    answerWith(() => Promise.reject(new TypeError("Load failed")));
    expect(await settle(lastfmKeyNeedsPro(key))).toBe(false);

    vi.setSystemTime(Date.now() - 60 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(LONGER_THAN_RETRY_MS);
    answerWith(proRequired);
    expect(await settle(lastfmKeyNeedsPro(key))).toBe(true);
  });

  it.each([
    [8, "Operation failed"],
    [11, "Service Offline"],
    [16, "Temporarily unavailable"],
    [29, "Rate limit exceeded"],
  ])("treats Last.fm's error %i (%s) as no answer, so the key is asked about again", async (code, message) => {
    const key = freshKey();
    answerWith(() => jsonResponse({ error: code, message }, 503));
    expect(await settle(lastfmKeyNeedsPro(key))).toBe(false);

    await vi.advanceTimersByTimeAsync(LONGER_THAN_RETRY_MS);
    answerWith(proRequired);
    expect(await settle(lastfmKeyNeedsPro(key))).toBe(true);
  });
});

describe("a stored key that needs Pro", () => {
  it("counts as no key: lookups answer empty, so albums aren't left due, and Last.fm is asked once", async () => {
    vi.mocked(keychain.get).mockResolvedValue(freshKey());
    const fetchMock = answerWith(proRequired);

    expect(await settle(fetchAlbumTags("Cher", "Believe"))).toEqual({ genres: [], moods: [], isUnasked: true });
    expect(await settle(fetchAlbumTags("Cher", "Heart of Stone"))).toEqual({ genres: [], moods: [], isUnasked: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
