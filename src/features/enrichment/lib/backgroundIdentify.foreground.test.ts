import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./identifyAndSaveAlbum", () => ({ identifyUnidentifiedAlbum: vi.fn() }));
vi.mock("../../tags/lib/tagNormalize", () => ({ renormalizeAlbum: vi.fn() }));

import type { Database as Db } from "../../../db";
import { QK } from "../../../lib/queryKeys";
import { runIdentifyPhase } from "./backgroundIdentify";
import { FOREGROUND_SETTLE_MS, waitForForegroundIdentify } from "./foregroundIdentify";
import { identifyUnidentifiedAlbum } from "./identifyAndSaveAlbum";

const db = {} as Db;
let queryClient: QueryClient;
let phaseDone: boolean;

const albums = [
  { id: "al-1", name: "One" },
  { id: "al-2", name: "Two" },
  { id: "al-3", name: "Three" },
];

const identifyCalls = () => vi.mocked(identifyUnidentifiedAlbum).mock.calls.map((call) => call[1].albumId);

/** The dialog's search for an album, running until the returned function ends it. */
function startDialogSearch(): () => void {
  let finish: () => void = () => {};
  void queryClient
    .fetchQuery({
      queryKey: QK.albumIdentifyCandidates({ albumId: "al-open" }),
      queryFn: () =>
        new Promise<string>((resolve) => {
          finish = () => resolve("list");
        }),
    })
    .catch(() => {});
  return () => finish();
}

function startPhase() {
  phaseDone = false;
  void runIdentifyPhase(db, {
    serverId: "srv",
    albums,
    onAlbumDone: () => {},
    onIdentified: () => {},
    awaitTurn: () => waitForForegroundIdentify(queryClient),
  }).then(() => {
    phaseDone = true;
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  queryClient = new QueryClient();
  vi.mocked(identifyUnidentifiedAlbum).mockReset();
});

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
});

describe("runIdentifyPhase beside the Identify dialog", () => {
  it("runs every album straight through when nothing in the foreground asks MusicBrainz", async () => {
    vi.mocked(identifyUnidentifiedAlbum).mockResolvedValue(null);
    startPhase();
    await vi.advanceTimersByTimeAsync(0);
    expect(identifyCalls()).toEqual(["al-1", "al-2", "al-3"]);
    expect(phaseDone).toBe(true);
  });

  it("starts no album while the dialog's lookups run, and resumes once they settle", async () => {
    vi.mocked(identifyUnidentifiedAlbum).mockResolvedValue(null);
    const finishSearch = startDialogSearch();
    startPhase();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(identifyCalls()).toEqual([]);

    finishSearch();
    await vi.advanceTimersByTimeAsync(FOREGROUND_SETTLE_MS - 1);
    expect(identifyCalls()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(identifyCalls()).toEqual(["al-1", "al-2", "al-3"]);
    expect(phaseDone).toBe(true);
  });

  it("finishes the album it is on, then yields before the next", async () => {
    let finishAlbum: () => void = () => {};
    vi.mocked(identifyUnidentifiedAlbum)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishAlbum = () => resolve(null);
          }),
      )
      .mockResolvedValue(null);
    startPhase();
    await vi.advanceTimersByTimeAsync(0);
    expect(identifyCalls()).toEqual(["al-1"]);

    const finishSearch = startDialogSearch();
    finishAlbum();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(identifyCalls()).toEqual(["al-1"]);

    finishSearch();
    await vi.advanceTimersByTimeAsync(FOREGROUND_SETTLE_MS);
    expect(identifyCalls()).toEqual(["al-1", "al-2", "al-3"]);
  });
});
