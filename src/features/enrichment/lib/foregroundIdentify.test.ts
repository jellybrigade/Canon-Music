import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QK } from "../../../lib/queryKeys";
import { FOREGROUND_SETTLE_MS, waitForForegroundIdentify } from "./foregroundIdentify";

let queryClient: QueryClient;

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<string>((r) => {
    resolve = () => r("done");
  });
  return { promise, resolve };
}

/** Starts a query under `queryKey` that runs until the returned `finish` is called. */
function startLookup(queryKey: readonly unknown[]) {
  const lookup = deferred();
  // A lookup still running at the end is cancelled by `clear()`.
  void queryClient.fetchQuery({ queryKey, queryFn: () => lookup.promise }).catch(() => {});
  return lookup.resolve;
}

/** Whether the wait has resolved, after flushing what is due now. */
async function trackWait() {
  let isDone = false;
  void waitForForegroundIdentify(queryClient).then(() => {
    isDone = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  return () => isDone;
}

beforeEach(() => {
  vi.useFakeTimers();
  queryClient = new QueryClient();
});

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
});

describe("waitForForegroundIdentify", () => {
  it("resolves at once when no lookup a person waits on has run", async () => {
    const isDone = await trackWait();
    expect(isDone()).toBe(true);
  });

  it("ignores queries that aren't identify lookups", async () => {
    startLookup(QK.albumIdentity("al-1"));
    const isDone = await trackWait();
    expect(isDone()).toBe(true);
  });

  it.each([
    ["the Identify dialog's search", QK.albumIdentifyCandidates({ albumId: "al-1" })],
    ["a candidate's track check", QK.releaseGroupTracks("rg-1", 10)],
    ["album open's identify", QK.autoIdentifyAlbum({ albumId: "al-1" })],
  ])("holds while %s runs, then for the settle time after it ends", async (_name, queryKey) => {
    const finish = startLookup(queryKey);
    const isDone = await trackWait();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(isDone()).toBe(false);

    finish();
    await vi.advanceTimersByTimeAsync(FOREGROUND_SETTLE_MS - 1);
    expect(isDone()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(isDone()).toBe(true);
  });

  it("keeps holding when the dialog's track checks start right after its search ends", async () => {
    const finishSearch = startLookup(QK.albumIdentifyCandidates({ albumId: "al-1" }));
    finishSearch();
    await vi.advanceTimersByTimeAsync(0);
    // The search is over before the wait starts; the next lookup starts a render later.
    const isDone = await trackWait();
    expect(isDone()).toBe(false);

    const finishCheck = startLookup(QK.releaseGroupTracks("rg-1", 10));
    await vi.advanceTimersByTimeAsync(FOREGROUND_SETTLE_MS * 3);
    expect(isDone()).toBe(false);

    finishCheck();
    await vi.advanceTimersByTimeAsync(FOREGROUND_SETTLE_MS);
    expect(isDone()).toBe(true);
  });

  it("counts a failed lookup's end like a finished one", async () => {
    let fail: () => void = () => {};
    void queryClient
      .fetchQuery({
        queryKey: QK.releaseGroupTracks("rg-1", 10),
        queryFn: () =>
          new Promise<string>((_, reject) => {
            fail = () => reject(new Error("MusicBrainz busy"));
          }),
        retry: false,
      })
      .catch(() => {});
    const isDone = await trackWait();
    fail();
    await vi.advanceTimersByTimeAsync(FOREGROUND_SETTLE_MS - 1);
    expect(isDone()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(isDone()).toBe(true);
  });

  it.each([
    ["a lookup running", () => startLookup(QK.releaseGroupTracks("rg-1", 10))],
    ["the settle time running", () => startLookup(QK.releaseGroupTracks("rg-1", 10))()],
  ])("stops waiting at once when aborted during %s", async (_name, begin) => {
    begin();
    const controller = new AbortController();
    let isDone = false;
    void waitForForegroundIdentify(queryClient, controller.signal).then(() => {
      isDone = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(isDone).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(isDone).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
