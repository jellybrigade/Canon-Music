// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../../test/mocks/tauri")).coreModule);
vi.mock("@tauri-apps/api/event", async () => (await import("../../../test/mocks/tauri")).eventModule);
vi.mock("../../../db", () => ({ getDb: vi.fn() }));

import type { DlnaRenderer } from "../../../clients/dlna";
import { getDb } from "../../../db";
import { runQuitFlushes } from "../../../lib/quitFlush";
import { useDismissibleNoticeStore } from "../../../store/dismissibleNotice";
import { emitTauriEvent, invoke, onInvoke, resetTauriMocks } from "../../../test/mocks/tauri";
import { LocalTarget, type PlaybackTarget } from "./playbackTarget";
import { usePlayerStore } from "./player";
import { runtime } from "./playerRuntime";
import { type CurrentTrack, canUndoClearQueue, isNextDisabled } from "./playerTypes";
import { buildShuffleOrder, normalizeShuffleOrder } from "./queueOrder";

// Boundary mock for getDb(): tests configure `select`/`execute` per case, never a real DB.
function mockDb(
  overrides: {
    select?: (sql: string, params: unknown[]) => Promise<unknown[]>;
    execute?: (sql: string, params: unknown[]) => Promise<unknown>;
  } = {},
) {
  const db = {
    select: vi.fn(overrides.select ?? (() => Promise.resolve([]))),
    execute: vi.fn(overrides.execute ?? (() => Promise.resolve(undefined))),
  };
  (getDb as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  return db;
}

function last<T>(arr: T[]): T {
  return arr[arr.length - 1]!;
}

const castRenderer: DlnaRenderer = {
  name: "Speaker",
  avTransportControlUrl: "http://renderer/av",
  renderingControlUrl: "http://renderer/rc",
  supportsVolume: true,
};

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

// The payload Rust sends with audio-format and track-advanced.
function playingFormat(format: Partial<Record<string, string | number>> = {}, downloading = false) {
  return {
    format: { sample_rate: 44100, channels: 2, codec: "flac", output_rate: 44100, ...format },
    downloading,
  };
}

function makeTrack(id: string): CurrentTrack {
  return { id, title: `Track ${id}`, artist: "Artist", duration: 200 };
}

function makeTracks(n: number): CurrentTrack[] {
  return Array.from({ length: n }, (_, i) => makeTrack(String(i)));
}

const streamUrlFor = (t: CurrentTrack) => `http://test/${t.id}`;

function resetStore() {
  usePlayerStore.setState({
    queue: [],
    queueIndex: 0,
    shuffleOrder: [],
    isShuffled: false,
    maxQueueSize: 100,
    streamUrlFor,
    currentTrack: null,
    radioActive: false,
    radioSeed: null,
    radioLabel: null,
    clearedQueue: null,
    streamUrl: null,
    isPlaying: false,
    isLoading: false,
    isBuffering: false,
    error: null,
    castDevice: null,
    gapless: false,
    repeat: "off",
    consumeMode: false,
    sleepTimerEndOfTrack: false,
  });
}

beforeEach(() => {
  resetTauriMocks();
  vi.useFakeTimers();
  resetStore();
  mockDb();
});

afterEach(() => {
  vi.useRealTimers();
});

function invariantHolds() {
  const { queue, shuffleOrder, isShuffled } = usePlayerStore.getState();
  if (!isShuffled) return true;
  return shuffleOrder.length === queue.length;
}

describe("player store - queue/shuffle invariants", () => {
  describe("shuffleOrder.length === queue.length after every mutation", () => {
    it("holds after playQueue under shuffle", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(5), 2);
      expect(invariantHolds()).toBe(true);
      expect(usePlayerStore.getState().shuffleOrder).toHaveLength(5);
    });

    it("holds after addManyToQueue under shuffle", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(3));
      usePlayerStore.getState().addManyToQueue(makeTracks(2).map((t) => makeTrack(`new-${t.id}`)));
      expect(invariantHolds()).toBe(true);
    });

    it("holds after playNextMany under shuffle", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(3));
      usePlayerStore.getState().playNextMany([makeTrack("n1"), makeTrack("n2")]);
      expect(invariantHolds()).toBe(true);
    });

    it("holds after removeFromQueue under shuffle", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(4), 0);
      await usePlayerStore.getState().removeFromQueue(2);
      expect(invariantHolds()).toBe(true);
    });

    it("holds after removeManyFromQueue under shuffle", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(6), 0);
      await usePlayerStore.getState().removeManyFromQueue([1, 3, 4]);
      expect(invariantHolds()).toBe(true);
    });

    it("holds after moveQueueItem under shuffle", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(5), 0);
      usePlayerStore.getState().moveQueueItem(0, 3);
      expect(invariantHolds()).toBe(true);
      // moveQueueItem under shuffle moves the order, not the queue array itself
      expect(usePlayerStore.getState().queue).toHaveLength(5);
    });

    // A queue restored from a stale persisted snapshot (loadSettings' queue_state branch
    // writes saved.shuffleOrder straight from JSON) can start a session with an order
    // shorter than the queue, same as moveQueueItem's own comment names as a risk.
    it("holds and removes the intended track after removeFromQueue when shuffleOrder starts shorter than queue", async () => {
      usePlayerStore.setState({
        isShuffled: true,
        queue: makeTracks(4),
        shuffleOrder: [2, 0],
        queueIndex: 0,
        streamUrlFor,
      });
      await usePlayerStore.getState().removeFromQueue(3);
      expect(invariantHolds()).toBe(true);
      expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(["0", "1", "2"]);
    });

    it("holds and removes the intended tracks after removeManyFromQueue when shuffleOrder starts shorter than queue", async () => {
      usePlayerStore.setState({
        isShuffled: true,
        queue: makeTracks(5),
        shuffleOrder: [3, 1],
        queueIndex: 0,
        streamUrlFor,
      });
      await usePlayerStore.getState().removeManyFromQueue([2, 4]);
      expect(invariantHolds()).toBe(true);
      expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(["1", "2", "3"]);
    });

    it("holds after clearQueue under shuffle", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(4));
      usePlayerStore.getState().clearQueue();
      expect(usePlayerStore.getState().queue).toEqual([]);
      expect(usePlayerStore.getState().shuffleOrder).toEqual([]);
    });

    it("holds across a random sequence of mutations", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(3), 0);
      let nextId = 100;

      for (let i = 0; i < 200; i++) {
        const state = usePlayerStore.getState();
        const queueLen = state.queue.length;
        const op = Math.floor(Math.random() * 6);

        if (queueLen === 0) {
          // repopulate so subsequent ops have something to act on
          await state.playQueue(makeTracks(3), 0);
          expect(invariantHolds()).toBe(true);
          continue;
        }

        switch (op) {
          case 0:
            state.addManyToQueue([makeTrack(`r${nextId++}`)]);
            break;
          case 1:
            state.playNextMany([makeTrack(`r${nextId++}`)]);
            break;
          case 2:
            await state.removeFromQueue(Math.floor(Math.random() * queueLen));
            break;
          case 3: {
            const positions = new Set<number>();
            const count = 1 + Math.floor(Math.random() * Math.min(3, queueLen));
            while (positions.size < count) positions.add(Math.floor(Math.random() * queueLen));
            await state.removeManyFromQueue([...positions]);
            break;
          }
          case 4: {
            if (queueLen > 1) {
              const from = Math.floor(Math.random() * queueLen);
              let to = Math.floor(Math.random() * queueLen);
              if (to === from) to = (to + 1) % queueLen;
              state.moveQueueItem(from, to);
            }
            break;
          }
          case 5:
            state.clearQueue();
            break;
        }
        expect(invariantHolds()).toBe(true);
      }
    });
  });

  it("playQueue([oneTrack]) under shuffle writes [0], not []", async () => {
    usePlayerStore.setState({ isShuffled: true });
    await usePlayerStore.getState().playQueue([makeTrack("solo")]);
    expect(usePlayerStore.getState().shuffleOrder).toEqual([0]);
  });

  describe("normalizeShuffleOrder", () => {
    it("returns a fresh array on the fast path (length already matches)", () => {
      const order = [2, 0, 1];
      const result = normalizeShuffleOrder(order, 3);
      expect(result).not.toBe(order);
      expect(result).toEqual(order);
    });

    it("repairs a short order by appending missing indices", () => {
      const result = normalizeShuffleOrder([2, 0], 4);
      expect(result).toHaveLength(4);
      expect(new Set(result)).toEqual(new Set([0, 1, 2, 3]));
      expect(result.slice(0, 2)).toEqual([2, 0]);
    });

    it("drops out-of-range and duplicate entries during repair", () => {
      const result = normalizeShuffleOrder([5, 1, 1, -1, 0], 3);
      expect(result).toHaveLength(3);
      expect(new Set(result)).toEqual(new Set([0, 1, 2]));
    });

    it("repairs a full-length order that repeats or overruns an index", () => {
      const result = normalizeShuffleOrder([1, 1, 9], 3);
      expect(result.slice(0, 1)).toEqual([1]);
      expect([...result].sort()).toEqual([0, 1, 2]);
    });

    it("repairs an empty order against a non-empty queue", () => {
      const result = normalizeShuffleOrder([], 3);
      expect(result).toEqual([0, 1, 2]);
    });
  });

  describe("moveQueueItem", () => {
    it("normalizes a short shuffleOrder before splicing (no length drift, no crash)", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(4), 0);
      // Simulate a stale/short order arriving via direct state write, as addManyToQueue's
      // pre-trim state or a restored session might produce.
      usePlayerStore.setState({ shuffleOrder: [2, 0] });
      usePlayerStore.getState().moveQueueItem(0, 3);
      expect(usePlayerStore.getState().shuffleOrder).toHaveLength(4);
      expect(invariantHolds()).toBe(true);
    });

    it("no-ops when from === to", async () => {
      usePlayerStore.setState({ isShuffled: true });
      await usePlayerStore.getState().playQueue(makeTracks(3), 0);
      const before = usePlayerStore.getState().shuffleOrder;
      usePlayerStore.getState().moveQueueItem(1, 1);
      expect(usePlayerStore.getState().shuffleOrder).toBe(before);
    });

    it("no-ops on out-of-range indices", async () => {
      await usePlayerStore.getState().playQueue(makeTracks(3), 0);
      const before = usePlayerStore.getState().queue;
      usePlayerStore.getState().moveQueueItem(0, 5);
      expect(usePlayerStore.getState().queue).toBe(before);
    });
  });

  describe("queue trimming at maxQueueSize", () => {
    it("addManyToQueue trims to cap and shuffleOrder stays aligned", async () => {
      usePlayerStore.setState({ isShuffled: true, maxQueueSize: 5 });
      await usePlayerStore.getState().playQueue(makeTracks(4), 3);
      // playQueue always anchors the shuffled position at 0; advance queueIndex to simulate
      // having already played partway through, which is what makes anything trimmable.
      usePlayerStore.setState({ queueIndex: 3 });
      usePlayerStore.getState().addManyToQueue(makeTracks(3).map((t) => makeTrack(`x${t.id}`)));
      const state = usePlayerStore.getState();
      expect(state.queue.length).toBe(5);
      expect(invariantHolds()).toBe(true);
    });

    it("playNextMany trims using the post-splice length read back off the store, not the pre-append length", async () => {
      usePlayerStore.setState({ isShuffled: false, maxQueueSize: 4 });
      // Start at the last position (queueIndex 4) so the full overflow (4) is droppable -
      // trim is capped at `queueIndex`, so a smaller starting position would only partially trim,
      // masking a regression that reused the pre-append queue length instead of the real one.
      await usePlayerStore.getState().playQueue(makeTracks(5), 4);
      usePlayerStore.getState().playNextMany(makeTracks(3).map((t) => makeTrack(`y${t.id}`)));
      const state = usePlayerStore.getState();
      expect(state.queue.length).toBe(4);
      expect(state.queueIndex).toBeGreaterThanOrEqual(0);
      expect(state.queueIndex).toBeLessThan(state.queue.length);
    });

    it("does not trim when queue is already within cap", async () => {
      usePlayerStore.setState({ maxQueueSize: 10 });
      await usePlayerStore.getState().playQueue(makeTracks(3), 0);
      usePlayerStore.getState().addManyToQueue([makeTrack("extra")]);
      expect(usePlayerStore.getState().queue).toHaveLength(4);
    });
  });

  describe("isNextDisabled", () => {
    it.each([
      ["off", 0, 3, false, false],
      ["off", 1, 3, false, false],
      ["off", 2, 3, false, true],
      ["repeat-all", 2, 3, false, false],
      ["repeat-one", 2, 3, false, false],
      ["off", 2, 3, true, false],
      ["off", 0, 1, false, true],
      ["off", 0, 0, false, true],
      ["repeat-all", 0, 0, false, false],
    ] as const)(
      "repeat=%s index=%i length=%i radioOnQueueEnd=%s -> disabled=%s",
      (repeat, index, length, radioOnQueueEnd, expected) => {
        expect(isNextDisabled(repeat, index, length, radioOnQueueEnd)).toBe(expected);
      },
    );

    it("does not depend on shuffle state for a given position/length", () => {
      const a = isNextDisabled("off", 2, 3, false);
      const b = isNextDisabled("off", 2, 3, false);
      expect(a).toBe(b);
    });
  });
});

describe("player store - undo clear queue", () => {
  it("puts back the queue, its place, its shuffle and its radio, paused", async () => {
    usePlayerStore.setState({ isShuffled: true });
    await usePlayerStore.getState().playQueue(makeTracks(4), 2);
    usePlayerStore.setState({ radioActive: true, radioSeed: makeTrack("seed"), radioLabel: "Seeded" });
    const before = usePlayerStore.getState();

    usePlayerStore.getState().clearQueue();
    expect(usePlayerStore.getState().queue).toEqual([]);
    expect(usePlayerStore.getState().radioActive).toBe(false);
    expect(canUndoClearQueue(usePlayerStore.getState())).toBe(true);

    usePlayerStore.getState().undoClearQueue();
    const after = usePlayerStore.getState();
    expect(after.queue.map((t) => t.id)).toEqual(before.queue.map((t) => t.id));
    expect(after.queueIndex).toBe(before.queueIndex);
    expect(after.isShuffled).toBe(true);
    expect(after.shuffleOrder).toEqual(before.shuffleOrder);
    expect(after.currentTrack?.id).toBe(before.currentTrack?.id);
    expect(after.isPlaying).toBe(false);
    expect(after.radioActive).toBe(true);
    expect(after.radioSeed?.id).toBe("seed");
    expect(after.radioLabel).toBe("Seeded");
    expect(canUndoClearQueue(after)).toBe(false);
  });

  it("is withdrawn once the queue changes after the clear", async () => {
    await usePlayerStore.getState().playQueue(makeTracks(3), 0);
    usePlayerStore.getState().clearQueue();
    usePlayerStore.getState().addToQueue(makeTrack("x"));
    await usePlayerStore.getState().removeFromQueue(0);
    expect(usePlayerStore.getState().queue).toEqual([]);
    expect(canUndoClearQueue(usePlayerStore.getState())).toBe(false);

    usePlayerStore.getState().undoClearQueue();
    expect(usePlayerStore.getState().queue).toEqual([]);
  });

  it("does nothing when nothing was cleared", () => {
    expect(canUndoClearQueue(usePlayerStore.getState())).toBe(false);
    usePlayerStore.getState().undoClearQueue();
    expect(usePlayerStore.getState().queue).toEqual([]);
  });
});

describe("player store - transport intent", () => {
  it("pause() called during playTrack's load await leaves the engine paused once load resolves", async () => {
    const track = makeTrack("a");
    const { promise: loadPromise, resolve: resolveLoad } = deferred<undefined>();
    onInvoke("audio_play", () => loadPromise);

    const playPromise = usePlayerStore.getState().play(track);
    expect(usePlayerStore.getState().isLoading).toBe(true);

    // Pause races the in-flight load: this must not be lost by the async completion.
    usePlayerStore.getState().pause();
    expect(usePlayerStore.getState().isPlaying).toBe(false);

    resolveLoad(undefined);
    await playPromise;

    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(usePlayerStore.getState().isLoading).toBe(false);
  });

  describe("resume()", () => {
    it("with currentTrack set but streamUrl null routes to retryCurrent, never sets isPlaying directly", () => {
      const track = makeTrack("restored");
      usePlayerStore.setState({
        currentTrack: track,
        streamUrl: null,
        error: null,
        streamUrlFor: () => "http://test/restored",
      });

      usePlayerStore.getState().resume();

      const state = usePlayerStore.getState();
      // retryCurrent fires playTrack, which immediately marks loading and isPlaying false -
      // resume()'s own "just resume" branch (which sets isPlaying: true synchronously) must not run.
      expect(state.isLoading).toBe(true);
      expect(state.isPlaying).toBe(false);
    });

    it("resumes a restored track at its saved position", async () => {
      onInvoke("audio_play", () => Promise.resolve(undefined));
      usePlayerStore.getState().restoreQueue(makeTracks(2), 1, 83);
      expect(usePlayerStore.getState().elapsed).toBe(83);

      usePlayerStore.getState().resume();
      await vi.advanceTimersByTimeAsync(0);

      const plays = invoke.mock.calls.filter((c) => c[0] === "audio_play");
      expect(plays).toHaveLength(1);
      expect(plays[0]?.[1]).toMatchObject({ url: "http://test/1", startSeconds: 83 });
      expect(usePlayerStore.getState().elapsed).toBe(83);
    });

    it("restarts a restored track from the top on Previous instead of seeking a track never loaded", async () => {
      onInvoke("audio_play", () => Promise.resolve(undefined));
      usePlayerStore.getState().restoreQueue(makeTracks(2), 1, 83);

      await usePlayerStore.getState().prev();
      await vi.advanceTimersByTimeAsync(150);

      const plays = invoke.mock.calls.filter((c) => c[0] === "audio_play");
      expect(plays).toHaveLength(1);
      expect(plays[0]?.[1]).toMatchObject({ url: "http://test/1" });
      expect(plays[0]?.[1]).not.toHaveProperty("startSeconds");
      expect(invoke.mock.calls.filter((c) => c[0] === "audio_seek")).toHaveLength(0);
    });

    it("with no currentTrack is a no-op: no engine call, no ticker started", () => {
      usePlayerStore.setState({ currentTrack: null, streamUrl: null });
      const timersBefore = vi.getTimerCount();
      const invokeCallsBefore = invoke.mock.calls.length;

      usePlayerStore.getState().resume();

      expect(usePlayerStore.getState().isPlaying).toBe(false);
      expect(vi.getTimerCount()).toBe(timersBefore);
      expect(invoke.mock.calls.length).toBe(invokeCallsBefore);
    });
  });

  it("stop() clears pauseRequestedDuringLoad so a subsequent track is not born paused", async () => {
    const trackA = makeTrack("a");
    const { promise: loadA, resolve: resolveLoadA } = deferred<undefined>();
    onInvoke("audio_play", () => loadA);

    const playA = usePlayerStore.getState().play(trackA);
    usePlayerStore.getState().pause(); // sets pauseRequestedDuringLoad while trackA is loading
    resolveLoadA(undefined);
    await playA;

    usePlayerStore.getState().stop();
    expect(usePlayerStore.getState().currentTrack).toBeNull();

    const trackB = makeTrack("b");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(trackB);

    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("seek() bumps seekGen so an in-flight position poll from before the seek is dropped", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(track);
    expect(usePlayerStore.getState().isPlaying).toBe(true);

    const { promise: posPromise, resolve: resolvePos } = deferred<number>();
    onInvoke("audio_get_pos", () => posPromise);
    onInvoke("audio_seek", () => Promise.resolve(undefined));

    // Ticker tick fires and captures seekGen before the position resolves.
    await vi.advanceTimersByTimeAsync(200);

    await usePlayerStore.getState().seek(5);
    expect(usePlayerStore.getState().elapsed).toBe(5);

    // The poll that started before the seek now resolves with a stale position.
    resolvePos(50);
    await vi.advanceTimersByTimeAsync(0);

    expect(usePlayerStore.getState().elapsed).toBe(5);
  });

  it("puts the position back when the engine refuses a seek", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(makeTrack("a"));
    usePlayerStore.setState({ elapsed: 30 });
    onInvoke("audio_seek", () => Promise.reject(new Error("not seekable")));

    await expect(usePlayerStore.getState().seek(90)).resolves.toBeUndefined();

    expect(usePlayerStore.getState().elapsed).toBe(30);
  });

  it("keeps a newer seek's position when an older one is refused", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(makeTrack("a"));
    usePlayerStore.setState({ elapsed: 30 });
    const refusal = deferred<undefined>();
    onInvoke("audio_seek", () => refusal.promise.then(() => Promise.reject(new Error("not seekable"))));
    const olderSeek = usePlayerStore.getState().seek(90);

    onInvoke("audio_seek", () => Promise.resolve(undefined));
    await usePlayerStore.getState().seek(120);
    refusal.resolve(undefined);
    await olderSeek;

    expect(usePlayerStore.getState().elapsed).toBe(120);
  });

  it("natural-end fallback advance does not fire while isPlaying is false", async () => {
    const firstTrack = makeTrack("0");
    const tracks = [firstTrack, makeTrack("1")];
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    expect(usePlayerStore.getState().isPlaying).toBe(true);

    // Isolate the isPlaying guard: the ticker keeps polling but playback is not audibly active.
    usePlayerStore.setState({ isPlaying: false });
    const audioPlayCallsBefore = invoke.mock.calls.filter((c) => c[0] === "audio_play").length;
    onInvoke("audio_get_pos", () => Promise.resolve((firstTrack.duration ?? 0) - 0.1));

    await vi.advanceTimersByTimeAsync(200);

    const audioPlayCallsAfter = invoke.mock.calls.filter((c) => c[0] === "audio_play").length;
    expect(audioPlayCallsAfter).toBe(audioPlayCallsBefore);
    expect(usePlayerStore.getState().queueIndex).toBe(0);
    expect(usePlayerStore.getState().currentTrack?.id).toBe("0");
  });
});

// Duration is fixed at 200 for every makeTrack, so pos=160 sits exactly on the >=0.8 prefetch
// threshold the ticker checks every 200ms tick.
const ENQUEUE_POS = 160;

async function setupPlayingQueue(
  n: number,
  opts: { queueIndex?: number; isShuffled?: boolean; shuffleOrder?: number[] } = {},
) {
  const tracks = makeTracks(n);
  onInvoke("audio_play", () => Promise.resolve(undefined));
  await usePlayerStore.getState().playQueue(tracks, opts.queueIndex ?? 0);
  usePlayerStore.setState({
    gapless: true,
    isShuffled: opts.isShuffled ?? false,
    shuffleOrder: opts.shuffleOrder ?? [],
  });
  return tracks;
}

async function driveTickerToEnqueue() {
  onInvoke("audio_get_pos", () => Promise.resolve(ENQUEUE_POS));
  onInvoke("audio_enqueue_next", () => Promise.resolve(undefined));
  await vi.advanceTimersByTimeAsync(200);
}

describe("player store - gapless hand-off", () => {
  it("a gapless hand-off shows the new track's own format", async () => {
    await setupPlayingQueue(2);
    emitTauriEvent("audio-format", playingFormat());
    await driveTickerToEnqueue();

    emitTauriEvent("track-advanced", playingFormat({ codec: "MP3", sample_rate: 48000, output_rate: 48000 }));

    expect(usePlayerStore.getState().audioFormat).toEqual({
      codec: "MP3",
      sampleRate: 48000,
      channels: 2,
      outputRate: 48000,
    });
  });

  it("a handed-over track whose download breaks is retried like a played one", async () => {
    await setupPlayingQueue(2);
    await driveTickerToEnqueue();
    emitTauriEvent("track-advanced", playingFormat());
    const handedOverUrl = usePlayerStore.getState().streamUrl;
    await vi.advanceTimersByTimeAsync(0);

    emitTauriEvent("audio-error", { url: handedOverUrl, message: "connection dropped", retryable: true });
    await vi.advanceTimersByTimeAsync(2000);

    const plays = invoke.mock.calls.filter((c) => c[0] === "audio_play");
    expect(plays[plays.length - 1]?.[1]).toMatchObject({ url: handedOverUrl });
  });

  describe("canGapless false cases (bullet 5)", () => {
    it("castDevice set: no audio_enqueue_next, no setNext warm", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ castDevice: { id: "renderer-1" } as never });
      await driveTickerToEnqueue();
      expect(invoke.mock.calls.some((c) => c[0] === "audio_enqueue_next")).toBe(false);
      expect(invoke.mock.calls.some((c) => c[0] === "audio_prefetch")).toBe(false);
    });

    it("gapless setting off: falls back to setNext warm, not audio_enqueue_next", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ gapless: false });
      await driveTickerToEnqueue();
      expect(invoke.mock.calls.some((c) => c[0] === "audio_enqueue_next")).toBe(false);
      expect(invoke.mock.calls.some((c) => c[0] === "audio_prefetch")).toBe(true);
    });

    it("repeat-one: warms the CURRENT track's url, never enqueues the next track", async () => {
      const tracks = await setupPlayingQueue(3);
      usePlayerStore.setState({ repeat: "repeat-one" });
      await driveTickerToEnqueue();
      expect(invoke.mock.calls.some((c) => c[0] === "audio_enqueue_next")).toBe(false);
      const prefetchCall = invoke.mock.calls.find((c) => c[0] === "audio_prefetch");
      expect(prefetchCall?.[1]).toEqual({ url: streamUrlFor(tracks[0]!) });
    });

    it("consumeMode without wrap: still warms setNext, just not audio_enqueue_next", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ consumeMode: true });
      await driveTickerToEnqueue();
      expect(invoke.mock.calls.some((c) => c[0] === "audio_enqueue_next")).toBe(false);
      expect(invoke.mock.calls.some((c) => c[0] === "audio_prefetch")).toBe(true);
    });

    it("consumeMode + wrapping + shuffled: neither audio_enqueue_next nor setNext, order not knowable yet", async () => {
      await setupPlayingQueue(3, { queueIndex: 2, isShuffled: true, shuffleOrder: [0, 1, 2] });
      usePlayerStore.setState({ consumeMode: true, repeat: "repeat-all" });
      await driveTickerToEnqueue();
      expect(invoke.mock.calls.some((c) => c[0] === "audio_enqueue_next")).toBe(false);
      expect(invoke.mock.calls.some((c) => c[0] === "audio_prefetch")).toBe(false);
    });

    it("no duration on current track: never attempts enqueue regardless of canGapless", async () => {
      const tracks = makeTracks(2);
      tracks[0]!.duration = null;
      onInvoke("audio_play", () => Promise.resolve(undefined));
      await usePlayerStore.getState().playQueue(tracks, 0);
      usePlayerStore.setState({ gapless: true });
      onInvoke("audio_get_pos", () => Promise.resolve(0));
      onInvoke("audio_enqueue_next", () => Promise.resolve(undefined));
      await vi.advanceTimersByTimeAsync(200);
      expect(invoke.mock.calls.some((c) => c[0] === "audio_enqueue_next")).toBe(false);
    });
  });

  describe("gapless-cancelled clears gaplessActive (bullet 3)", () => {
    it("without a cancel event, the natural-end fallback stays suppressed while an enqueue is pending", async () => {
      await setupPlayingQueue(2);
      await driveTickerToEnqueue();
      const audioPlayCallsBefore = invoke.mock.calls.filter((c) => c[0] === "audio_play").length;
      // Position reaches the end without track-advanced or gapless-cancelled firing: the Rust
      // engine is presumed to be handling the transition, so the TS fallback must stay quiet.
      onInvoke("audio_get_pos", () => Promise.resolve(199.9));
      await vi.advanceTimersByTimeAsync(200);
      expect(invoke.mock.calls.filter((c) => c[0] === "audio_play").length).toBe(audioPlayCallsBefore);
    });

    it("gapless-cancelled un-sticks the fallback so next() resumes firing on natural end", async () => {
      await setupPlayingQueue(2);
      await driveTickerToEnqueue();

      emitTauriEvent("gapless-cancelled", undefined);

      onInvoke("audio_play", () => Promise.resolve(undefined));
      const audioPlayCallsBefore = invoke.mock.calls.filter((c) => c[0] === "audio_play").length;
      onInvoke("audio_get_pos", () => Promise.resolve(199.9));
      await vi.advanceTimersByTimeAsync(200);
      // next(true) -> playTrack(..., nav=true) defers the actual audio_play through a 100ms
      // debounce timer, so the tick that triggers next() is not enough on its own to observe it.
      await vi.advanceTimersByTimeAsync(100);
      expect(invoke.mock.calls.filter((c) => c[0] === "audio_play").length).toBeGreaterThan(audioPlayCallsBefore);
    });

    it("gapless-cancelled clears gaplessEnqueued: a late spurious track-advanced falls to the plain-recompute branch", async () => {
      await setupPlayingQueue(3);
      await driveTickerToEnqueue();
      emitTauriEvent("gapless-cancelled", undefined);

      emitTauriEvent("track-advanced", playingFormat());

      // Plain queueIndex+1 recompute (no enqueued track to follow), not the follow-the-track path.
      expect(usePlayerStore.getState().queueIndex).toBe(1);
      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
    });
  });

  describe("sleep timer end-of-track (bullet 4)", () => {
    it("blocks the enqueue: sleepTimerEndOfTrack true means no audio_enqueue_next at the 80% threshold", async () => {
      await setupPlayingQueue(2);
      usePlayerStore.setState({ sleepTimerEndOfTrack: true });
      await driveTickerToEnqueue();
      expect(invoke.mock.calls.some((c) => c[0] === "audio_enqueue_next")).toBe(false);
    });

    it("armed after the enqueue (late): track-advanced still advances queue state, then pauses on arrival", async () => {
      await setupPlayingQueue(2);
      await driveTickerToEnqueue();

      // Timer arms inside the lead window, after the enqueue already happened.
      usePlayerStore.setState({ sleepTimerEndOfTrack: true });
      onInvoke("audio_pause", () => Promise.resolve(undefined));

      emitTauriEvent("track-advanced", playingFormat());

      const state = usePlayerStore.getState();
      expect(state.queueIndex).toBe(1);
      expect(state.currentTrack?.id).toBe("1");
      expect(state.isPlaying).toBe(false);
      expect(state.sleepTimerEndOfTrack).toBe(false);
      expect(invoke.mock.calls.some((c) => c[0] === "audio_pause")).toBe(true);

      // The elapsed ticker armed for the track this gapless transition moved away from must
      // not keep polling a sink this branch just paused.
      const pollsBeforeWait = invoke.mock.calls.filter((c) => c[0] === "audio_get_pos").length;
      await vi.advanceTimersByTimeAsync(1000);
      const pollsAfterWait = invoke.mock.calls.filter((c) => c[0] === "audio_get_pos").length;
      expect(pollsAfterWait).toBe(pollsBeforeWait);
    });

    it("never armed: track-advanced completes normally, isPlaying stays true", async () => {
      await setupPlayingQueue(2);
      await driveTickerToEnqueue();

      emitTauriEvent("track-advanced", playingFormat());

      expect(usePlayerStore.getState().isPlaying).toBe(true);
    });

    it("next(true) with sleepTimerEndOfTrack parks on the next track, paused, like the gapless path", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ sleepTimerEndOfTrack: true, gapless: false });
      const playsBefore = invoke.mock.calls.filter((c) => c[0] === "audio_play").length;

      await usePlayerStore.getState().next(true);
      await vi.advanceTimersByTimeAsync(200);

      const state = usePlayerStore.getState();
      expect(state.isPlaying).toBe(false);
      expect(state.queueIndex).toBe(1);
      expect(state.currentTrack?.id).toBe("1");
      expect(state.elapsed).toBe(0);
      expect(state.sleepTimerEndOfTrack).toBe(false);
      expect(invoke.mock.calls.filter((c) => c[0] === "audio_play").length).toBe(playsBefore);
    });

    it("play after a non-gapless sleep stop loads the parked track instead of resuming an empty sink", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ sleepTimerEndOfTrack: true, gapless: false });
      await usePlayerStore.getState().next(true);

      usePlayerStore.getState().resume();
      await vi.advanceTimersByTimeAsync(0);

      const plays = invoke.mock.calls.filter((c) => c[0] === "audio_play");
      expect(last(plays)[1]).toMatchObject({ url: "http://test/1" });
      expect(invoke.mock.calls.some((c) => c[0] === "audio_resume")).toBe(false);
    });

    it("the duplicate natural-end signal after a sleep stop does not advance past the parked track", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ sleepTimerEndOfTrack: true, gapless: false });
      await usePlayerStore.getState().next(true);
      const playsBefore = invoke.mock.calls.filter((c) => c[0] === "audio_play").length;

      emitTauriEvent("track-ended", undefined);
      await vi.advanceTimersByTimeAsync(200);

      const state = usePlayerStore.getState();
      expect(state.queueIndex).toBe(1);
      expect(state.isPlaying).toBe(false);
      expect(invoke.mock.calls.filter((c) => c[0] === "audio_play").length).toBe(playsBefore);
    });

    it("a sleep stop on the last track keeps it, rewound, and play replays it", async () => {
      await setupPlayingQueue(2, { queueIndex: 1 });
      usePlayerStore.setState({ sleepTimerEndOfTrack: true, gapless: false, radioOnQueueEnd: true });

      await usePlayerStore.getState().next(true);

      const state = usePlayerStore.getState();
      expect(state.currentTrack?.id).toBe("1");
      expect(state.radioActive).toBe(false);
      expect(state.streamUrl).toBeNull();
      expect(state.elapsed).toBe(0);

      usePlayerStore.getState().resume();
      await vi.advanceTimersByTimeAsync(0);
      expect(last(invoke.mock.calls.filter((c) => c[0] === "audio_play"))[1]).toMatchObject({ url: "http://test/1" });
    });

    it("a sleep stop under repeat-one parks on the same track, rewound", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ sleepTimerEndOfTrack: true, gapless: false, repeat: "repeat-one" });

      await usePlayerStore.getState().next(true);

      const state = usePlayerStore.getState();
      expect(state.currentTrack?.id).toBe("0");
      expect(state.streamUrl).toBeNull();
      expect(state.isPlaying).toBe(false);
    });
  });

  describe("gaplessEnqueued follows the track through queue edits (bullet 1)", () => {
    it("no edit: fast path holds trivially", async () => {
      await setupPlayingQueue(3);
      await driveTickerToEnqueue();

      emitTauriEvent("track-advanced", playingFormat());

      expect(usePlayerStore.getState().queueIndex).toBe(1);
      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
    });

    it("insert before it (playNext): id-scan relocates the enqueued track", async () => {
      await setupPlayingQueue(3); // queue 0,1,2 ; queueIndex 0 ; enqueues track "1"
      await driveTickerToEnqueue();

      usePlayerStore.getState().playNext(makeTrack("new")); // inserts at position 1

      emitTauriEvent("track-advanced", playingFormat());

      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
      expect(usePlayerStore.getState().queueIndex).toBe(2);
    });

    it("reorder (moveQueueItem, non-shuffled): id-scan relocates the enqueued track", async () => {
      await setupPlayingQueue(4); // queue 0,1,2,3 ; enqueues track "1" at position 1
      await driveTickerToEnqueue();

      usePlayerStore.getState().moveQueueItem(1, 3); // track "1" now sits at index 3

      emitTauriEvent("track-advanced", playingFormat());

      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
      expect(usePlayerStore.getState().queueIndex).toBe(3);
    });

    it("reorder (moveQueueItem, shuffled): id-scan relocates through the shuffleOrder splice", async () => {
      await setupPlayingQueue(4, { isShuffled: true, shuffleOrder: [0, 1, 2, 3] }); // enqueues track "1"
      await driveTickerToEnqueue();

      usePlayerStore.getState().moveQueueItem(1, 2);

      emitTauriEvent("track-advanced", playingFormat());

      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
    });

    it("shuffle turned on after the hand-off: the handed-over track opens the order, nothing is skipped", async () => {
      // Without the fix, this seed puts track "1" last, so every other track would be skipped.
      const random = vi.spyOn(Math, "random").mockReturnValue(0);
      await setupPlayingQueue(6); // enqueues track "1"
      await driveTickerToEnqueue();

      usePlayerStore.getState().toggleShuffle();
      random.mockRestore();
      emitTauriEvent("track-advanced", playingFormat());

      const state = usePlayerStore.getState();
      expect(state.currentTrack?.id).toBe("1");
      expect(state.queueIndex).toBe(1);
      expect(state.shuffleOrder.slice(0, 2)).toEqual([0, 1]);
    });

    it("shuffle turned off after the hand-off: the queued track is withdrawn and the next in order plays", async () => {
      // queue 0..5, playing "0" at shuffled position 0; the shuffle hands over track "4".
      await setupPlayingQueue(6, { isShuffled: true, shuffleOrder: [0, 4, 1, 2, 3, 5] });
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      usePlayerStore.getState().toggleShuffle();
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.some((c) => c[0] === "audio_withdraw_next")).toBe(true);
      expect(runtime.gaplessEnqueued).toBeNull();
      emitTauriEvent("track-ended", undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
      expect(usePlayerStore.getState().queueIndex).toBe(1);
    });

    it("shuffle turned off when the queued track is next in order anyway: nothing is withdrawn", async () => {
      await setupPlayingQueue(4, { isShuffled: true, shuffleOrder: [0, 1, 3, 2] });
      await driveTickerToEnqueue();

      usePlayerStore.getState().toggleShuffle();
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.some((c) => c[0] === "audio_withdraw_next")).toBe(false);
      expect(runtime.gaplessEnqueued?.track.id).toBe("1");
    });

    it("repeat-one turned on after the hand-off: the queued track is withdrawn", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      await usePlayerStore.getState().toggleRepeat();
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.some((c) => c[0] === "audio_withdraw_next")).toBe(true);
      expect(runtime.gaplessEnqueued).toBeNull();
      expect(runtime.gaplessActive).toBe(false);
    });

    it("repeat-one turned on after the hand-off: the current track is warmed for its repeat", async () => {
      const tracks = await setupPlayingQueue(3);
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      await usePlayerStore.getState().toggleRepeat();
      await vi.advanceTimersByTimeAsync(200);

      const prefetchCall = invoke.mock.calls.find((c) => c[0] === "audio_prefetch");
      expect(prefetchCall?.[1]).toEqual({ url: streamUrlFor(tracks[0]!) });
    });

    it("repeat-one turned off late in the track: the next track is still handed off", async () => {
      const tracks = await setupPlayingQueue(3);
      usePlayerStore.setState({ repeat: "repeat-one" });
      await driveTickerToEnqueue();
      expect(invoke.mock.calls.some((c) => c[0] === "audio_enqueue_next")).toBe(false);

      await usePlayerStore.getState().toggleRepeat();
      await vi.advanceTimersByTimeAsync(200);

      const enqueueCall = invoke.mock.calls.find((c) => c[0] === "audio_enqueue_next");
      expect(enqueueCall?.[1]).toEqual({ url: streamUrlFor(tracks[1]!), replayGain: 1 });
    });

    it("repeat changed late without changing the successor: the next track is fetched once", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ gapless: false });
      await driveTickerToEnqueue();

      await usePlayerStore.getState().toggleRepeat();
      await vi.advanceTimersByTimeAsync(200);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_prefetch")).toHaveLength(1);
    });

    it("hand-off already playing when withdrawn: state kept so track-advanced still follows it", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(false));

      await usePlayerStore.getState().toggleRepeat();
      await vi.advanceTimersByTimeAsync(0);

      expect(runtime.gaplessEnqueued?.track.id).toBe("1");
    });

    it("remove the enqueued track itself: still shown as current, index parked forward", async () => {
      await setupPlayingQueue(3); // queue 0,1,2 ; queueIndex 0 ; enqueues track "1" at position 1
      await driveTickerToEnqueue();

      await usePlayerStore.getState().removeFromQueue(1); // removes track "1" while it's already handed to the engine

      emitTauriEvent("track-advanced", playingFormat());

      // Still audibly playing "1" even though it's gone from the queue array.
      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
      expect(usePlayerStore.getState().queueIndex).toBe(1);
    });

    it("queue shrunk to the playing track (radio replace): the handed-over track is still shown, not read as a wrap", async () => {
      await setupPlayingQueue(3); // enqueues track "1"
      await driveTickerToEnqueue();

      await usePlayerStore.getState().startRadioFrom("replace", { tracks: [], seed: makeTrack("0") });

      emitTauriEvent("track-advanced", playingFormat());

      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
      expect(usePlayerStore.getState().queueIndex).toBe(0);
    });

    it("radio replace from the playing track takes back the handed-over track of the old queue", async () => {
      await setupPlayingQueue(3); // enqueues track "1"
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      await usePlayerStore.getState().startRadioFrom("replace", { tracks: [], seed: makeTrack("0") });
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(1);
      expect(runtime.gaplessEnqueued).toBeNull();
    });

    it("removing the handed-over track takes it back from the engine", async () => {
      await setupPlayingQueue(3);
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      await usePlayerStore.getState().removeFromQueue(1);
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(1);
      expect(runtime.gaplessEnqueued).toBeNull();
    });

    it("removing several tracks including the handed-over one takes it back from the engine", async () => {
      await setupPlayingQueue(4);
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      await usePlayerStore.getState().removeManyFromQueue([1, 3]);
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(1);
      expect(runtime.gaplessEnqueued).toBeNull();
    });

    it("removing the handed-over track while a copy sits later in the queue takes it back", async () => {
      await setupPlayingQueue(3); // enqueues track "1"
      usePlayerStore.setState((s) => ({ queue: [...s.queue, makeTrack("1")] }));
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      await usePlayerStore.getState().removeFromQueue(1);
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(1);
      expect(runtime.gaplessEnqueued).toBeNull();
    });

    it("play next after the hand-off takes it back so the new track plays next", async () => {
      await setupPlayingQueue(3); // enqueues track "1"
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      usePlayerStore.getState().playNext(makeTrack("new"));
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(1);
      expect(runtime.gaplessEnqueued).toBeNull();
    });

    it("moving the handed-over track later takes it back", async () => {
      await setupPlayingQueue(4); // enqueues track "1"
      await driveTickerToEnqueue();
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      usePlayerStore.getState().moveQueueItem(1, 3);
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(1);
      expect(runtime.gaplessEnqueued).toBeNull();
    });

    it("appending after a handed-over wrap takes it back so the appended track plays next", async () => {
      await setupPlayingQueue(3, { queueIndex: 2 });
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue(); // enqueues track "0" as a wrap
      expect(runtime.gaplessEnqueued?.wraps).toBe(true);
      onInvoke("audio_withdraw_next", () => Promise.resolve(true));

      usePlayerStore.getState().addToQueue(makeTrack("new"));
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(1);
      expect(runtime.gaplessEnqueued).toBeNull();
    });

    it("moving a track that isn't next leaves the hand-off alone", async () => {
      await setupPlayingQueue(4);
      await driveTickerToEnqueue();

      usePlayerStore.getState().moveQueueItem(3, 2);
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(0);
      expect(runtime.gaplessEnqueued?.track.id).toBe("1");
    });

    it("removing a track other than the handed-over one leaves the hand-off alone", async () => {
      await setupPlayingQueue(4);
      await driveTickerToEnqueue();

      await usePlayerStore.getState().removeManyFromQueue([2, 3]);
      await vi.advanceTimersByTimeAsync(0);

      expect(invoke.mock.calls.filter((c) => c[0] === "audio_withdraw_next")).toHaveLength(0);
      expect(runtime.gaplessEnqueued?.track.id).toBe("1");
    });

    it("remove a different, unrelated track before it: id-scan relocates by shifted position", async () => {
      await setupPlayingQueue(4, { queueIndex: 1 }); // queue 0,1,2,3 ; queueIndex 1 (playing "1") ; enqueues "2"
      await driveTickerToEnqueue();

      await usePlayerStore.getState().removeFromQueue(0); // removes "0", unrelated, before the enqueued "2"

      emitTauriEvent("track-advanced", playingFormat());

      expect(usePlayerStore.getState().currentTrack?.id).toBe("2");
      expect(usePlayerStore.getState().queueIndex).toBe(1);
    });

    it("gaplessEnqueued is null when track-advanced fires (never enqueued): plain queueIndex+1 recompute", async () => {
      await setupPlayingQueue(3);
      usePlayerStore.setState({ gapless: false }); // never reaches the enqueue branch

      emitTauriEvent("track-advanced", playingFormat());

      expect(usePlayerStore.getState().queueIndex).toBe(1);
      expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
    });
  });

  describe("repeat-all wrap uses gaplessEnqueued.wrapOrder (bullet 2)", () => {
    it("wrapOrder present and length matches queue: adopted verbatim, not recomputed", async () => {
      await setupPlayingQueue(3, { queueIndex: 2, isShuffled: true, shuffleOrder: [2, 0, 1] });
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue();

      emitTauriEvent("track-advanced", playingFormat());

      const state = usePlayerStore.getState();
      expect(state.queueIndex).toBe(0);
      // The adopted order must be exactly what the ticker recorded, not a fresh rebuild.
      expect(state.currentTrack?.id).toBe(state.queue[state.shuffleOrder[0]!]!.id);
    });

    it("shuffle turned off after a shuffled wrap was handed over: the carried order is not adopted", async () => {
      await setupPlayingQueue(3, { queueIndex: 2, isShuffled: true, shuffleOrder: [2, 0, 1] });
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue();
      // The wrap handed over the track that also opens the unshuffled queue, so it stays queued.
      const { queue } = usePlayerStore.getState();
      runtime.gaplessEnqueued = { track: queue[0]!, position: 0, wraps: true, wrapOrder: [0, 2, 1] };

      usePlayerStore.getState().toggleShuffle();
      emitTauriEvent("track-advanced", playingFormat());

      const state = usePlayerStore.getState();
      expect(state.isShuffled).toBe(false);
      expect(state.shuffleOrder).toEqual([]);
      expect(state.queueIndex).toBe(0);
      expect(state.currentTrack?.id).toBe("0");
    });

    it("repeat turned off after the wrap was handed over: the opening track that plays is shown", async () => {
      await setupPlayingQueue(3, { queueIndex: 2 });
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue();

      usePlayerStore.setState({ repeat: "off" });
      emitTauriEvent("track-advanced", playingFormat());

      const state = usePlayerStore.getState();
      expect(state.currentTrack?.id).toBe("0");
      expect(state.queueIndex).toBe(0);
    });

    it("wrapOrder invalidated by a queue-length change during the lead window: rebuilds anchored on the enqueued track", async () => {
      // Math.random pinned so buildShuffleOrder(3, -1) deterministically enqueues track "1"
      // (see the hand-derivation in the comment above the assertions below).
      const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
      await setupPlayingQueue(3, { queueIndex: 2, isShuffled: true, shuffleOrder: [2, 0, 1] });
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue();

      // Removes track "0" (unrelated to the enqueued track "1"), shrinking the queue so
      // wrapOrder.length (3) no longer matches queue.length (2) while the position still wraps.
      await usePlayerStore.getState().removeFromQueue(1);

      emitTauriEvent("track-advanced", playingFormat());
      randomSpy.mockRestore();

      const state = usePlayerStore.getState();
      expect(state.queueIndex).toBe(0);
      // Anchored on whichever track was actually handed to the engine, so it opens the new pass.
      expect(state.queue[state.shuffleOrder[0]!]!.id).toBe(state.currentTrack?.id);
    });

    it("non-gapless mirror in next(): repeat-all wrap under shuffle does not always reopen on the same track", async () => {
      const positions0: string[] = [];
      for (let i = 0; i < 40; i++) {
        vi.useFakeTimers();
        resetTauriMocks();
        resetStore();
        const tracks = makeTracks(4);
        onInvoke("audio_play", () => Promise.resolve(undefined));
        await usePlayerStore.getState().playQueue(tracks, 3);
        usePlayerStore.setState({ isShuffled: true, shuffleOrder: [0, 1, 2, 3], repeat: "repeat-all", gapless: false });

        await usePlayerStore.getState().next(true);

        positions0.push(usePlayerStore.getState().currentTrack!.id);
        vi.useRealTimers();
      }
      const distinctTracks = new Set(positions0);
      expect(distinctTracks.size).toBeGreaterThan(1);
    });

    it("degenerate: queue length 1 on wrap does not crash and replays the single track", async () => {
      await setupPlayingQueue(1, { isShuffled: true, shuffleOrder: [0] });
      usePlayerStore.setState({ repeat: "repeat-all" });
      await driveTickerToEnqueue();

      expect(() => emitTauriEvent("track-advanced", playingFormat())).not.toThrow();
      expect(usePlayerStore.getState().currentTrack?.id).toBe("0");
      expect(usePlayerStore.getState().queueIndex).toBe(0);
    });
  });
});

describe("buildShuffleOrder anchor semantics", () => {
  function isPermutationOf(order: number[], n: number): boolean {
    if (order.length !== n) return false;
    const seen = new Set(order);
    if (seen.size !== n) return false;
    for (let i = 0; i < n; i++) if (!seen.has(i)) return false;
    return true;
  }

  it("returns a permutation of 0..n-1 for every anchor", () => {
    for (const anchor of [-1, 0, 3, 9]) {
      for (let run = 0; run < 50; run++) {
        expect(isPermutationOf(buildShuffleOrder(10, anchor), 10)).toBe(true);
      }
    }
  });

  it("keeps length === n, which is the shuffleOrder/queue parallel-array invariant", () => {
    for (const n of [0, 1, 2, 3, 10, 137]) {
      expect(buildShuffleOrder(n, -1)).toHaveLength(n);
      expect(buildShuffleOrder(n, 0)).toHaveLength(n);
    }
  });

  it("returns [] for length 0", () => {
    expect(buildShuffleOrder(0, -1)).toEqual([]);
    expect(buildShuffleOrder(0, 0)).toEqual([]);
  });

  it("returns [0] for length 1 whatever the anchor", () => {
    expect(buildShuffleOrder(1, 0)).toEqual([0]);
    expect(buildShuffleOrder(1, -1)).toEqual([0]);
    expect(buildShuffleOrder(1, 5)).toEqual([0]);
  });

  it("pins an in-range anchor to position 0 on every run", () => {
    for (const anchor of [0, 1, 4, 9]) {
      for (let run = 0; run < 200; run++) {
        expect(buildShuffleOrder(10, anchor)[0]).toBe(anchor);
      }
    }
  });

  it("pins the anchor at length 2, the smallest case where the swap is observable", () => {
    for (let run = 0; run < 100; run++) {
      expect(buildShuffleOrder(2, 1)).toEqual([1, 0]);
      expect(buildShuffleOrder(2, 0)).toEqual([0, 1]);
    }
  });

  it("regression: anchor -1 leaves position 0 genuinely random, never pinned", () => {
    // known-issues.md "A hand-off decided ahead of time must carry what it decided": the
    // repeat-all wrap re-shuffled with an anchor, so every pass re-opened on the same
    // track forever. -1 is the documented "no anchor" value and must not bias position 0.
    const seenFirst = new Set<number>();
    for (let run = 0; run < 1000; run++) {
      seenFirst.add(buildShuffleOrder(5, -1)[0]!);
    }
    expect(seenFirst).toEqual(new Set([0, 1, 2, 3, 4]));
  });

  it("leaves no index pinned to position 1 either, under an anchor", () => {
    const seenSecond = new Set<number>();
    for (let run = 0; run < 1000; run++) {
      seenSecond.add(buildShuffleOrder(5, 0)[1]!);
    }
    // Everything except the anchor itself must be reachable at position 1.
    expect(seenSecond).toEqual(new Set([1, 2, 3, 4]));
  });

  it("degrades to unanchored when the anchor is out of range, without throwing", () => {
    const seenFirst = new Set<number>();
    for (let run = 0; run < 1000; run++) {
      seenFirst.add(buildShuffleOrder(5, 99)[0]!);
    }
    expect(seenFirst).toEqual(new Set([0, 1, 2, 3, 4]));
  });

  it("returns a fresh array per call, since every caller splices into the result", () => {
    const a = buildShuffleOrder(5, 0);
    const b = buildShuffleOrder(5, 0);
    expect(a).not.toBe(b);
    a.push(99);
    expect(buildShuffleOrder(5, 0)).toHaveLength(5);
  });
});

describe("player store - buffering vs loading", () => {
  it("isBuffering is set on play() and stays true through the invoke round trip, cleared only by audio-format", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));

    const playPromise = usePlayerStore.getState().play(track);
    expect(usePlayerStore.getState().isBuffering).toBe(true);

    await playPromise;
    // audio_play resolving (the invoke round trip) is not the same as sound starting: for a
    // local target isBuffering is deliberately left alone here.
    expect(usePlayerStore.getState().isBuffering).toBe(true);

    emitTauriEvent("audio-format", playingFormat());
    expect(usePlayerStore.getState().isBuffering).toBe(false);
  });

  it("isLoading clears at the invoke round trip while isBuffering is still true (pause stays clickable)", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));

    await usePlayerStore.getState().play(track);

    const state = usePlayerStore.getState();
    expect(state.isLoading).toBe(false);
    expect(state.isBuffering).toBe(true);
  });

  it("buffer deadline force-stops with an error if position never advances past zero", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(track);
    expect(usePlayerStore.getState().isBuffering).toBe(true);

    await vi.advanceTimersByTimeAsync(30000);

    const state = usePlayerStore.getState();
    expect(state.isBuffering).toBe(false);
    expect(state.isPlaying).toBe(false);
    expect(state.error?.message).toMatch(/never started/);
  });

  it("buffer deadline does not fire if audio-format already cleared it", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(track);

    emitTauriEvent("audio-format", playingFormat());
    await vi.advanceTimersByTimeAsync(30000);

    expect(usePlayerStore.getState().error).toBeNull();
  });

  it("switching tracks clears the previous track's deadline instead of leaking a second timer", async () => {
    const trackA = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(trackA);
    const timersAfterA = vi.getTimerCount();

    const trackB = makeTrack("b");
    await usePlayerStore.getState().play(trackB);

    // playTrack re-arms armBufferDeadline, which clears the previous timer first: switching
    // tracks must not leave trackA's deadline running alongside trackB's.
    expect(vi.getTimerCount()).toBe(timersAfterA);

    emitTauriEvent("audio-format", playingFormat());
    await vi.advanceTimersByTimeAsync(30000);

    expect(usePlayerStore.getState().error).toBeNull();
    expect(usePlayerStore.getState().currentTrack?.id).toBe("b");
  });

  it("a mid-track rebuffer shows buffering until sound resumes", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(makeTrack("a"));
    emitTauriEvent("audio-format", playingFormat());

    emitTauriEvent("audio-buffering", { buffering: true });
    expect(usePlayerStore.getState().isBuffering).toBe(true);

    emitTauriEvent("audio-buffering", { buffering: false });
    expect(usePlayerStore.getState().isBuffering).toBe(false);
  });

  it("the stall watchdog leaves a rebuffering track alone", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    onInvoke("audio_get_pos", () => Promise.resolve(12));
    await usePlayerStore.getState().play(makeTrack("a"));
    emitTauriEvent("audio-format", playingFormat());
    await vi.advanceTimersByTimeAsync(400);

    emitTauriEvent("audio-buffering", { buffering: true });
    await vi.advanceTimersByTimeAsync(8000);

    expect(invoke.mock.calls.filter((c) => c[0] === "audio_play")).toHaveLength(1);
  });

  it("the stall watchdog still restarts a track stuck without rebuffering", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    onInvoke("audio_get_pos", () => Promise.resolve(12));
    await usePlayerStore.getState().play(makeTrack("a"));
    emitTauriEvent("audio-format", playingFormat());
    await vi.advanceTimersByTimeAsync(8400);

    expect(invoke.mock.calls.filter((c) => c[0] === "audio_play")).toHaveLength(2);
  });

  describe("stream URLs come from the builder App registers, never from a caller", () => {
    // next() debounces its load so rapid skips coalesce.
    const NAV_DEBOUNCE_SETTLE_MS = 200;

    function playedUrls(): unknown[] {
      return vi
        .mocked(invoke)
        .mock.calls.filter(([command]) => command === "audio_play")
        .map(([, args]) => (args as { url: string }).url);
    }

    beforeEach(() => {
      onInvoke("audio_play", () => Promise.resolve(undefined));
    });

    it("a track appended after a single-track play streams its own URL, not the first track's", async () => {
      await usePlayerStore.getState().play(makeTrack("seed"));
      usePlayerStore.getState().addToQueue(makeTrack("next"));
      await usePlayerStore.getState().next();
      await vi.advanceTimersByTimeAsync(NAV_DEBOUNCE_SETTLE_MS);

      expect(playedUrls()).toEqual(["http://test/seed", "http://test/next"]);
    });

    it("playQueue streams each track by its own id", async () => {
      await usePlayerStore.getState().playQueue(makeTracks(3), 1);
      await usePlayerStore.getState().next();
      await vi.advanceTimersByTimeAsync(NAV_DEBOUNCE_SETTLE_MS);

      expect(playedUrls()).toEqual(["http://test/1", "http://test/2"]);
    });

    it("a restored queue streams through the builder registered after it", () => {
      usePlayerStore.setState({ streamUrlFor: null });
      usePlayerStore.getState().restoreQueue(makeTracks(2), 1);
      usePlayerStore.getState().setStreamUrlFor((track) => `http://later/${track.id}`);
      usePlayerStore.getState().resume();

      expect(playedUrls()).toEqual(["http://later/1"]);
    });

    it("radio tracks queued after the seed stream by their own id", async () => {
      await usePlayerStore.getState().startRadioFrom("replace", { tracks: [makeTrack("seed")] });
      await usePlayerStore.getState().startRadioFrom("queue_last", { tracks: [makeTrack("pick")] });
      await usePlayerStore.getState().next();
      await vi.advanceTimersByTimeAsync(NAV_DEBOUNCE_SETTLE_MS);

      expect(playedUrls()).toEqual(["http://test/seed", "http://test/pick"]);
    });

    it("a server switch mid-queue streams the next track from the new server", async () => {
      await usePlayerStore.getState().playQueue(makeTracks(2));
      usePlayerStore.getState().setStreamUrlFor((track) => `http://other/${track.id}`);
      await usePlayerStore.getState().next();
      await vi.advanceTimersByTimeAsync(NAV_DEBOUNCE_SETTLE_MS);

      expect(playedUrls()).toEqual(["http://test/0", "http://other/1"]);
    });

    it("playing with no server connected says so instead of doing nothing", async () => {
      usePlayerStore.setState({ streamUrlFor: null });
      await usePlayerStore.getState().play(makeTrack("a"));

      expect(playedUrls()).toEqual([]);
      expect(usePlayerStore.getState().currentTrack?.id).toBe("a");
      expect(usePlayerStore.getState().error?.message).toMatch(/server/i);
    });
  });

  it("a successful audio-error retry re-arms isBuffering rather than leaving it stuck", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(track);
    emitTauriEvent("audio-format", playingFormat());
    expect(usePlayerStore.getState().isBuffering).toBe(false);

    emitTauriEvent("audio-error", { url: "http://test/a", message: "connection reset", retryable: true });
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await vi.advanceTimersByTimeAsync(2000);

    const state = usePlayerStore.getState();
    expect(state.isBuffering).toBe(true);
    expect(state.isPlaying).toBe(true);
  });

  it("an exhausted, unretryable audio-error clears isBuffering and isLoading together", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(track);

    emitTauriEvent("audio-error", { url: "http://test/a", message: "404 not found", retryable: false });

    const state = usePlayerStore.getState();
    expect(state.isBuffering).toBe(false);
    expect(state.isLoading).toBe(false);
    expect(state.error?.message).toBe("404 not found");
  });

  it("names a stale track id as the cause when the stream failed with Subsonic error 70", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(track);

    emitTauriEvent("audio-error", {
      url: "http://test/a",
      message: "The server does not have this track",
      retryable: false,
      subsonicCode: 70,
    });

    expect(usePlayerStore.getState().error).toEqual({
      message: "The server does not have this track",
      cause: "stale-track-id",
    });
  });

  it("leaves the cause unnamed for a stream failure that is not a stale id", async () => {
    const track = makeTrack("a");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(track);

    emitTauriEvent("audio-error", {
      url: "http://test/a",
      message: "Wrong username or password",
      retryable: false,
      subsonicCode: 40,
    });

    expect(usePlayerStore.getState().error?.cause).toBeNull();
  });

  it("drops a named cause when the next track starts", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().play(makeTrack("a"));
    emitTauriEvent("audio-error", { url: "http://test/a", message: "gone", retryable: false, subsonicCode: 70 });
    expect(usePlayerStore.getState().error?.cause).toBe("stale-track-id");

    await usePlayerStore.getState().play(makeTrack("b"));

    expect(usePlayerStore.getState().error).toBeNull();
  });
});

describe("player store - waveform prefetch gated on audible playback", () => {
  // waveformPreloadedFor (the "already ran the prefetch pass for this track" guard) is
  // module-level, not store state, so it survives across tests in this file. Every test here
  // needs a track id no earlier test in the file has used as its *current* track, or the guard
  // silently no-ops and the pass never runs.
  let wfTag = 0;
  function makeWfTracks(n: number): CurrentTrack[] {
    const tag = `wf${wfTag++}`;
    return Array.from({ length: n }, (_, i) => makeTrack(`${tag}-${i}`));
  }

  it("does not prefetch upcoming tracks' waveforms from play()/playQueue() itself", async () => {
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);

    // fetchWaveform (the *current* track's own waveform) is allowed to have fired here; what must
    // not have happened yet is the next-tracks prefetch pass, which only the ticker triggers.
    const extractCallsAtPlay = invoke.mock.calls.filter(
      (c) => c[0] === "audio_extract_waveform" && c[1] && (c[1] as { trackId: string }).trackId !== tracks[0]!.id,
    ).length;
    expect(extractCallsAtPlay).toBe(0);
  });

  it("prefetches offsets 1 and 2 ahead once the ticker observes a non-zero position", async () => {
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);

    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);

    const prefetchedIds = invoke.mock.calls
      .filter((c) => c[0] === "audio_extract_waveform")
      .map((c) => (c[1] as { trackId: string }).trackId);
    expect(prefetchedIds).toEqual(expect.arrayContaining([tracks[1]!.id, tracks[2]!.id]));
  });

  it("does not re-run the prefetch pass on a second tick for the same track (pause/resume)", async () => {
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);

    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);
    const countAfterFirstTick = invoke.mock.calls.filter((c) => c[0] === "audio_extract_waveform").length;

    await vi.advanceTimersByTimeAsync(200);
    const countAfterSecondTick = invoke.mock.calls.filter((c) => c[0] === "audio_extract_waveform").length;

    expect(countAfterSecondTick).toBe(countAfterFirstTick);
  });

  it("reads the playing track's waveform from the stream it plays", async () => {
    const tracks = makeWfTracks(1);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("audio_extract_waveform", expect.anything()));

    const playedUrl = invoke.mock.calls.find((c) => c[0] === "audio_play")![1] as { url: string };
    const extraction = invoke.mock.calls.find((c) => c[0] === "audio_extract_waveform")![1] as {
      url: string;
      playbackUrl: string;
    };
    expect(extraction.playbackUrl).toBe(playedUrl.url);
    expect(extraction.url).toBe(playedUrl.url);
  });

  it("keeps only the playing and next two tracks' extractions on every track start", async () => {
    const tracks = makeWfTracks(5);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    await usePlayerStore.getState().next();
    // Skips are debounced before the track loads.
    await vi.advanceTimersByTimeAsync(200);

    const kept = invoke.mock.calls
      .filter((c) => c[0] === "audio_keep_waveforms")
      .map((c) => c[1] as { trackIds: string[]; generation: number });
    expect(kept.map((k) => k.trackIds)).toEqual([
      [tracks[0]!.id, tracks[1]!.id, tracks[2]!.id],
      [tracks[1]!.id, tracks[2]!.id, tracks[3]!.id],
    ]);
    expect(kept[1]!.generation).toBe(kept[0]!.generation + 1);
  });

  it("asks for next tracks' waveforms under the track start that wanted them", async () => {
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);

    const keeps = invoke.mock.calls.filter((c) => c[0] === "audio_keep_waveforms");
    const keep = keeps[keeps.length - 1]![1] as { generation: number };
    const prefetches = invoke.mock.calls
      .filter((c) => c[0] === "audio_extract_waveform")
      .map((c) => c[1] as { trackId: string; generation: number })
      .filter((call) => call.trackId !== tracks[0]!.id);
    expect(prefetches.map((call) => call.trackId)).toEqual([tracks[1]!.id, tracks[2]!.id]);
    expect(keep.generation).toEqual(expect.any(Number));
    expect(prefetches.map((call) => call.generation)).toEqual([keep.generation, keep.generation]);
  });

  function extractedIds() {
    return invoke.mock.calls
      .filter((c) => c[0] === "audio_extract_waveform")
      .map((c) => (c[1] as { trackId: string }).trackId);
  }

  it("waits for the playing track's download before prefetching the next ones", async () => {
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    emitTauriEvent("audio-format", playingFormat({}, true));

    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);
    expect(extractedIds()).not.toContain(tracks[1]!.id);

    emitTauriEvent("audio-downloaded", undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(extractedIds()).toEqual(expect.arrayContaining([tracks[1]!.id, tracks[2]!.id]));
  });

  it("a held prefetch runs once the same track reloads already downloaded", async () => {
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    emitTauriEvent("audio-format", playingFormat({}, true));
    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);
    expect(extractedIds()).not.toContain(tracks[1]!.id);

    emitTauriEvent("audio-format", playingFormat({}, false));
    await vi.advanceTimersByTimeAsync(0);
    expect(extractedIds()).toEqual(expect.arrayContaining([tracks[1]!.id, tracks[2]!.id]));
  });

  it("a download that ends after a skip doesn't prefetch for a track not yet audible", async () => {
    const tracks = makeWfTracks(4);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    emitTauriEvent("audio-format", playingFormat({}, true));
    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);

    onInvoke("audio_get_pos", () => Promise.resolve(0));
    await usePlayerStore.getState().next();
    emitTauriEvent("audio-format", playingFormat({}, true));
    emitTauriEvent("audio-downloaded", undefined);
    await vi.advanceTimersByTimeAsync(200);
    expect(extractedIds()).not.toContain(tracks[2]!.id);

    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);
    expect(extractedIds()).toEqual(expect.arrayContaining([tracks[2]!.id, tracks[3]!.id]));
  });

  it("does not prefetch upcoming tracks' waveforms while casting", async () => {
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    usePlayerStore.setState({ castDevice: castRenderer });

    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);

    const prefetchedIds = invoke.mock.calls
      .filter((c) => c[0] === "audio_extract_waveform")
      .map((c) => (c[1] as { trackId: string }).trackId);
    expect(prefetchedIds).not.toContain(tracks[1]!.id);
    expect(prefetchedIds).not.toContain(tracks[2]!.id);
  });

  it("skips a track whose waveform is already cached", async () => {
    const tracks = makeWfTracks(3);
    mockDb({
      select: (sql: string, params: unknown[]) =>
        sql.includes("waveform_cache") && params[0] === tracks[1]!.id
          ? Promise.resolve([{ peaks_json: "[1]" }])
          : Promise.resolve([]),
    });
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);

    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);

    const prefetchedIds = invoke.mock.calls
      .filter((c) => c[0] === "audio_extract_waveform")
      .map((c) => (c[1] as { trackId: string }).trackId);
    expect(prefetchedIds).not.toContain(tracks[1]!.id);
    expect(prefetchedIds).toContain(tracks[2]!.id);
  });

  it("shows the bars a prefetch built before the track started playing", async () => {
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);
    const nextId = tracks[1]!.id;
    emitTauriEvent("waveform_chunk", { track_id: nextId, offset: 0, peaks: [0.5, 0.8] });
    emitTauriEvent("waveform_chunk", { track_id: nextId, offset: 2, peaks: [0.4, 1] });

    await usePlayerStore.getState().next();
    await vi.advanceTimersByTimeAsync(150);
    emitTauriEvent("waveform_chunk", { track_id: nextId, offset: 4, peaks: [0.2, 0.6] });

    expect(usePlayerStore.getState().waveformPeaks?.slice(0, 6)).toEqual([0.5, 0.8, 0.4, 1, 0.2, 0.6]);
  });

  it("shows a waveform that finished while the player was reading the cache", async () => {
    const tracks = makeWfTracks(1);
    const cacheRead = deferred<unknown[]>();
    mockDb({ select: (sql: string) => (sql.includes("waveform_cache") ? cacheRead.promise : Promise.resolve([])) });
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    await vi.advanceTimersByTimeAsync(0);

    const peaks = Array.from({ length: 200 }, () => 0.5);
    emitTauriEvent("waveform_complete", { track_id: tracks[0]!.id, peaks });
    cacheRead.resolve([]);
    await vi.advanceTimersByTimeAsync(0);

    expect(usePlayerStore.getState().waveformPeaks).toEqual(peaks);
  });

  it("does nothing when player.show_waveform is off", async () => {
    mockDb({
      select: (sql: string) =>
        sql.includes("show_waveform") ? Promise.resolve([{ value: "false" }]) : Promise.resolve([]),
    });
    const tracks = makeWfTracks(3);
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);

    onInvoke("audio_get_pos", () => Promise.resolve(1));
    await vi.advanceTimersByTimeAsync(200);

    expect(invoke.mock.calls.some((c) => c[0] === "audio_extract_waveform")).toBe(false);
  });
});

describe("player store - sleep timer", () => {
  // play() arms the 200ms position ticker, and advanceTimersByTimeAsync then runs it once per
  // 200ms of the advanced span: an hour is 18000 promise-chained iterations, which is what put
  // these cases at the 5s timeout at random. The sleep timer never reads the ticker, so the
  // playing state it needs is set directly and the spans below cost nothing.
  function armPlayingTrack(): void {
    usePlayerStore.setState({
      currentTrack: makeTrack("a"),
      streamUrl: "http://test/a",
      isPlaying: true,
    });
  }

  it("a numeric preset arms sleepTimerEndsAt and pauses + clears itself after that many minutes", async () => {
    armPlayingTrack();
    onInvoke("audio_pause", () => Promise.resolve(undefined));

    usePlayerStore.getState().setSleepTimer(30);
    const state = usePlayerStore.getState();
    expect(state.sleepTimerEndOfTrack).toBe(false);
    expect(state.sleepTimerEndsAt).toBeGreaterThan(Date.now());

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);

    const after = usePlayerStore.getState();
    expect(after.isPlaying).toBe(false);
    expect(after.sleepTimerEndsAt).toBeNull();
  });

  it("'end-of-track' sets the flag without arming a setTimeout pause", async () => {
    armPlayingTrack();

    const timersBefore = vi.getTimerCount();
    usePlayerStore.getState().setSleepTimer("end-of-track");
    const state = usePlayerStore.getState();
    expect(state.sleepTimerEndOfTrack).toBe(true);
    expect(state.sleepTimerEndsAt).toBeNull();
    // Unlike the numeric-preset branch, "end-of-track" must not add a setTimeout: nothing should
    // be there to fire, at any distance, since the whole point is "no timer, just a flag".
    expect(vi.getTimerCount()).toBe(timersBefore);

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("calling setSleepTimer again cancels the previous timer instead of stacking a second pause", async () => {
    armPlayingTrack();
    onInvoke("audio_pause", () => Promise.resolve(undefined));

    usePlayerStore.getState().setSleepTimer(30);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    usePlayerStore.getState().setSleepTimer(30);
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);

    // Only 20 of the second timer's 30 minutes have elapsed: still playing.
    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("pauses soon after a suspend carries the wall clock past the deadline", async () => {
    armPlayingTrack();
    onInvoke("audio_pause", () => Promise.resolve(undefined));

    usePlayerStore.getState().setSleepTimer(30);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    // Suspend: wall clock jumps, monotonic timers do not advance.
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(15 * 1000);

    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(usePlayerStore.getState().sleepTimerEndsAt).toBeNull();
  });

  it("holds exactly one timer across re-arming, none after clear", () => {
    const timersBefore = vi.getTimerCount();
    usePlayerStore.getState().setSleepTimer(30);
    usePlayerStore.getState().setSleepTimer(45);
    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    usePlayerStore.getState().clearSleepTimer();
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  it("clearSleepTimer cancels a pending numeric timer so it never fires", async () => {
    armPlayingTrack();
    onInvoke("audio_pause", () => Promise.resolve(undefined));

    usePlayerStore.getState().setSleepTimer(30);
    usePlayerStore.getState().clearSleepTimer();
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);

    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("remembers which preset armed the timer, and forgets it on switch to end-of-track or clear", () => {
    usePlayerStore.getState().setSleepTimer(45);
    expect(usePlayerStore.getState().sleepTimerMinutes).toBe(45);
    usePlayerStore.getState().setSleepTimer("end-of-track");
    expect(usePlayerStore.getState().sleepTimerMinutes).toBeNull();
    usePlayerStore.getState().setSleepTimer(15);
    usePlayerStore.getState().clearSleepTimer();
    expect(usePlayerStore.getState().sleepTimerMinutes).toBeNull();
  });

  it("clearSleepTimer resets both fields regardless of which mode was armed", () => {
    usePlayerStore.getState().setSleepTimer("end-of-track");
    usePlayerStore.getState().clearSleepTimer();
    const state = usePlayerStore.getState();
    expect(state.sleepTimerEndOfTrack).toBe(false);
    expect(state.sleepTimerEndsAt).toBeNull();
  });

  it("clearSleepTimer does not touch an unrelated in-flight gapless enqueue", async () => {
    await usePlayerStore.getState().playQueue(makeTracks(2), 0);
    usePlayerStore.setState({ gapless: true });
    onInvoke("audio_get_pos", () => Promise.resolve(ENQUEUE_POS));
    onInvoke("audio_enqueue_next", () => Promise.resolve(undefined));
    await vi.advanceTimersByTimeAsync(200);
    const enqueueCallsBefore = invoke.mock.calls.filter((c) => c[0] === "audio_enqueue_next").length;

    usePlayerStore.getState().setSleepTimer(30);
    usePlayerStore.getState().clearSleepTimer();

    // clearSleepTimer only ever touches sleepTimerEndsAt/sleepTimerEndOfTrack; the gapless
    // hand-off already in flight is untouched, so track-advanced still follows it normally.
    emitTauriEvent("track-advanced", playingFormat());
    expect(usePlayerStore.getState().currentTrack?.id).toBe("1");
    expect(invoke.mock.calls.filter((c) => c[0] === "audio_enqueue_next").length).toBe(enqueueCallsBefore);
  });
});

describe("player store - replay gain", () => {
  function trackWith(replayGain: CurrentTrack["replayGain"]): CurrentTrack {
    return { ...makeTrack("rg"), replayGain };
  }

  function volumeCalls() {
    return invoke.mock.calls
      .filter((c) => c[0] === "audio_replay_gain")
      .map((c) => (c[1] as { replayGain: number }).replayGain);
  }

  it("sink volume carries the user's volume only, never the track's gain", async () => {
    usePlayerStore.setState({ currentTrack: trackWith({ trackGain: 6 }), replayGainMode: "track" });
    await usePlayerStore.getState().setVolume(0.5);
    const volumes = invoke.mock.calls.filter((c) => c[0] === "audio_volume").map((c) => c[1]);
    expect(volumes).toEqual([{ volume: 0.25 }]);
    expect(invoke.mock.calls.some((c) => c[0] === "audio_replay_gain")).toBe(false);
  });

  it("a track starts at its own gain, handed to the engine with the play", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    usePlayerStore.setState({ replayGainMode: "track" });
    await usePlayerStore.getState().play(trackWith({ trackGain: -6 }));
    const play = last(invoke.mock.calls.filter((c) => c[0] === "audio_play"));
    expect((play[1] as { replayGain: number }).replayGain).toBeCloseTo(10 ** (-6 / 20), 5);
  });

  it("the gapless next track's gain goes with the enqueue, not after the hand-off", async () => {
    const tracks = [trackWith({ trackGain: 0 }), { ...makeTrack("next"), replayGain: { trackGain: -9 } }];
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().playQueue(tracks, 0);
    usePlayerStore.setState({ gapless: true, replayGainMode: "track" });
    onInvoke("audio_get_pos", () => Promise.resolve(160));
    onInvoke("audio_enqueue_next", () => Promise.resolve(undefined));
    await vi.advanceTimersByTimeAsync(200);
    const enqueue = invoke.mock.calls.find((c) => c[0] === "audio_enqueue_next");
    expect(enqueue?.[1]).toEqual({ url: streamUrlFor(tracks[1]!), replayGain: expect.closeTo(10 ** (-9 / 20), 5) });
  });

  it("mode 'off' applies unity gain regardless of tags", async () => {
    usePlayerStore.setState({ currentTrack: trackWith({ trackGain: -10 }), volume: 1 });
    await usePlayerStore.getState().setReplayGainMode("off");
    expect(last(volumeCalls())).toBeCloseTo(1, 5);
  });

  it("mode 'track' uses trackGain/trackPeak", async () => {
    usePlayerStore.setState({ currentTrack: trackWith({ trackGain: -3, trackPeak: 0.9 }), volume: 1 });
    await usePlayerStore.getState().setReplayGainMode("track");
    const expectedLinear = Math.min(10 ** (-3 / 20), 1.0 / 0.9);
    expect(last(volumeCalls())).toBeCloseTo(expectedLinear, 5);
  });

  it("mode 'album' falls through to trackGain when albumGain is null, not straight to the fallback", async () => {
    usePlayerStore.setState({ currentTrack: trackWith({ albumGain: null, trackGain: -3, trackPeak: 1 }), volume: 1 });
    await usePlayerStore.getState().setReplayGainMode("album");
    const expectedLinear = 10 ** (-3 / 20);
    expect(last(volumeCalls())).toBeCloseTo(expectedLinear, 5);
  });

  it("mode 'track' falls through to albumGain when trackGain is null, not straight to the fallback", async () => {
    usePlayerStore.setState({
      currentTrack: trackWith({ trackGain: null, albumGain: -3, albumPeak: 1 }),
      volume: 1,
      replayGainFallbackGain: -6,
    });
    await usePlayerStore.getState().setReplayGainMode("track");
    const expectedLinear = 10 ** (-3 / 20);
    expect(last(volumeCalls())).toBeCloseTo(expectedLinear, 5);
  });

  it("applies a positive pre-amp to a track carrying no peak tag", async () => {
    // No tags at all is the normal case, not the edge one: most of a real library carries
    // neither gain nor peak, so a peak assumed full-scale would cancel the pre-amp outright.
    usePlayerStore.setState({ currentTrack: trackWith(undefined), volume: 1, replayGainFallbackGain: 0 });
    await usePlayerStore.getState().setReplayGainMode("track");
    await usePlayerStore.getState().setReplayGainPreAmp(6);
    expect(last(volumeCalls())).toBeCloseTo(10 ** (6 / 20), 5);
  });

  it("applies a positive fallback gain to a track carrying no peak tag", async () => {
    usePlayerStore.setState({ currentTrack: trackWith(undefined), volume: 1, replayGainPreAmp: 0 });
    await usePlayerStore.getState().setReplayGainMode("album");
    await usePlayerStore.getState().setReplayGainFallbackGain(4);
    expect(last(volumeCalls())).toBeCloseTo(10 ** (4 / 20), 5);
  });

  it("clips against the other scope's peak when the preferred scope has none", async () => {
    usePlayerStore.setState({ currentTrack: trackWith({ albumGain: 10, trackPeak: 0.5 }), volume: 1 });
    await usePlayerStore.getState().setReplayGainMode("album");
    expect(last(volumeCalls())).toBeCloseTo(2.0, 5);
  });

  it("falls back to replayGainFallbackGain only when both album and track gain are missing", async () => {
    usePlayerStore.setState({ currentTrack: trackWith(undefined), volume: 1, replayGainFallbackGain: -6 });
    await usePlayerStore.getState().setReplayGainMode("track");
    const expectedLinear = 10 ** (-6 / 20);
    expect(last(volumeCalls())).toBeCloseTo(expectedLinear, 5);
  });

  it("clips the linear multiplier so the peak sample never exceeds 1.0", async () => {
    // +10dB is huge gain; peak 0.5 means the clip ceiling (1/0.5 = 2.0) binds before the raw gain does.
    usePlayerStore.setState({ currentTrack: trackWith({ trackGain: 10, trackPeak: 0.5 }), volume: 1 });
    await usePlayerStore.getState().setReplayGainMode("track");
    const rawLinear = 10 ** (10 / 20);
    expect(rawLinear).toBeGreaterThan(2.0);
    expect(last(volumeCalls())).toBeCloseTo(2.0, 5);
  });

  it("setReplayGainPreAmp clamps to [-15, 15]", async () => {
    await usePlayerStore.getState().setReplayGainPreAmp(100);
    expect(usePlayerStore.getState().replayGainPreAmp).toBe(15);
    await usePlayerStore.getState().setReplayGainPreAmp(-100);
    expect(usePlayerStore.getState().replayGainPreAmp).toBe(-15);
  });

  it("setReplayGainFallbackGain clamps to [-15, 15]", async () => {
    await usePlayerStore.getState().setReplayGainFallbackGain(100);
    expect(usePlayerStore.getState().replayGainFallbackGain).toBe(15);
    await usePlayerStore.getState().setReplayGainFallbackGain(-100);
    expect(usePlayerStore.getState().replayGainFallbackGain).toBe(-15);
  });

  it("persists mode/pre-amp/fallback to settings, each under its own key", async () => {
    const db = mockDb();
    await usePlayerStore.getState().setReplayGainMode("album");
    await usePlayerStore.getState().setReplayGainPreAmp(3);
    await usePlayerStore.getState().setReplayGainFallbackGain(-4);

    const keys = db.execute.mock.calls.map((c) => c[1]?.[0]);
    expect(keys).toContain("album");
    expect(keys).toContain("3");
    expect(keys).toContain("-4");
  });

  it("a persistence failure leaves the in-memory setting applied rather than rolling it back", async () => {
    mockDb({ execute: () => Promise.reject(new Error("disk full")) });
    await usePlayerStore.getState().setReplayGainMode("album");
    expect(usePlayerStore.getState().replayGainMode).toBe("album");
  });

  it("no current track: setting replay gain does not throw", async () => {
    usePlayerStore.setState({ currentTrack: null });
    await expect(usePlayerStore.getState().setReplayGainMode("track")).resolves.toBeUndefined();
  });
});

describe("player store - loadSettings restore_on_startup (SQLite path)", () => {
  const SRV = "srv-1";

  function settingsRows(rows: Record<string, string>) {
    return Object.entries(rows).map(([key, value]) => ({ key, value }));
  }

  /** Settings reads answer from `rows`; the ownership read answers with `serverIds`. */
  function mockSettingsDb(rows: Record<string, string>, serverIds: string[] = [SRV]) {
    return mockDb({
      select: (sql: string, params: unknown[]) =>
        Promise.resolve(
          sql.includes("FROM servers")
            ? serverIds.map((id) => ({ id }))
            : settingsRows(rows).filter((r) => sql.includes(`'${r.key}'`) || params.includes(r.key)),
        ),
    });
  }

  it("restores the radio similarity scale it saved", async () => {
    mockDb({
      select: (sql: string) =>
        Promise.resolve(settingsRows({ "radio.similarity_scale": "0.25" }).filter((r) => sql.includes(`'${r.key}'`))),
    });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().radioSimilarityScale).toBe(0.25);
  });

  it("restores queue_state when restore_on_startup is 'true' and no track is current", async () => {
    mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({
        queue: [makeTrack(`${SRV}:saved`)],
        queueIndex: 0,
        currentTrack: makeTrack(`${SRV}:saved`),
      }),
    });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().currentTrack?.id).toBe(`${SRV}:saved`);
  });

  it("repairs a restored shuffle order that doesn't cover the queue", async () => {
    mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({
        queue: [makeTrack(`${SRV}:a`), makeTrack(`${SRV}:b`), makeTrack(`${SRV}:c`)],
        queueIndex: 0,
        shuffleOrder: [2, 2, 7],
        isShuffled: true,
        currentTrack: makeTrack(`${SRV}:c`),
      }),
    });

    await usePlayerStore.getState().loadSettings();

    const { shuffleOrder } = usePlayerStore.getState();
    expect(shuffleOrder[0]).toBe(2);
    expect([...shuffleOrder].sort()).toEqual([0, 1, 2]);
  });

  it("drops a restored shuffle order when the snapshot wasn't shuffled", async () => {
    mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({
        queue: [makeTrack(`${SRV}:a`), makeTrack(`${SRV}:b`)],
        queueIndex: 0,
        shuffleOrder: [1],
        isShuffled: false,
        currentTrack: makeTrack(`${SRV}:a`),
      }),
    });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().shuffleOrder).toEqual([]);
  });

  it.each([
    [9, 1],
    [-3, 0],
    [1.5, 0],
    [null, 0],
  ])("clamps a restored queue position of %s into the queue", async (savedIndex, expected) => {
    mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({
        queue: [makeTrack(`${SRV}:a`), makeTrack(`${SRV}:b`)],
        queueIndex: savedIndex,
        currentTrack: makeTrack(`${SRV}:a`),
      }),
    });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().queueIndex).toBe(expected);
  });

  it("rebuilds restored cover URLs from the cover id, so none keeps a credential or an old server's URL", async () => {
    const leaky = "http://music.example/rest/getCoverArt?u=alice&t=tok&s=slt&id=al-x&size=64";
    mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({
        queue: [
          { ...makeTrack(`${SRV}:a`), artworkRef: "al-x", coverArtUrl: leaky },
          { ...makeTrack(`${SRV}:b`), artworkRef: null, coverArtUrl: "cover://localhost/cover/al-y?size=64" },
        ],
        queueIndex: 0,
        currentTrack: { ...makeTrack(`${SRV}:a`), artworkRef: "al-x", coverArtUrl: leaky },
      }),
    });

    await usePlayerStore.getState().loadSettings();

    const { queue, currentTrack } = usePlayerStore.getState();
    expect(queue.map((t) => t.coverArtUrl)).toEqual(["cover://localhost/cover/srv-1/al-x?size=64", null]);
    expect(currentTrack?.coverArtUrl).toBe("cover://localhost/cover/srv-1/al-x?size=64");
  });

  it("does not restore a queue left by a server that has since been removed", async () => {
    // Deleting a server purges its mirrored rows but the snapshot is a global settings
    // row, so its ids outlive it. Restoring them puts a track the new server never had
    // in front of every stripServerPrefix call site, which throws on sight.
    mockSettingsDb(
      {
        "queue.restore_on_startup": "true",
        queue_state: JSON.stringify({
          queue: [makeTrack("srv-old:saved")],
          queueIndex: 0,
          currentTrack: makeTrack("srv-old:saved"),
        }),
      },
      [SRV],
    );

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().queue).toEqual([]);
  });

  it("does not restore a queue mixing a known server's tracks with a removed one's", async () => {
    // A partial restore would leave queueIndex and shuffleOrder pointing past the holes.
    mockSettingsDb(
      {
        "queue.restore_on_startup": "true",
        queue_state: JSON.stringify({
          queue: [makeTrack(`${SRV}:a`), makeTrack("srv-old:b")],
          queueIndex: 0,
          currentTrack: makeTrack(`${SRV}:a`),
        }),
      },
      [SRV],
    );

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().queue).toEqual([]);
  });

  it("does not restore a queue when no server is left at all", async () => {
    mockSettingsDb(
      {
        "queue.restore_on_startup": "true",
        queue_state: JSON.stringify({ queue: [makeTrack(`${SRV}:saved`)], queueIndex: 0 }),
      },
      [],
    );

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().queue).toEqual([]);
  });

  it("reads the server list once however many stored ids it checks", async () => {
    const db = mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({
        queue: makeTracks(40).map((t) => makeTrack(`${SRV}:${t.id}`)),
        queueIndex: 0,
      }),
      radio_seed: JSON.stringify(makeTrack(`${SRV}:seed`)),
    });

    await usePlayerStore.getState().loadSettings();

    const serverReads = db.select.mock.calls.filter((c) => String(c[0]).includes("FROM servers"));
    expect(serverReads.length).toBe(1);
  });

  it("skips the server read entirely when nothing stored carries an id", async () => {
    const db = mockSettingsDb({ "queue.restore_on_startup": "true", volume: "0.5" });

    await usePlayerStore.getState().loadSettings();

    const serverReads = db.select.mock.calls.filter((c) => String(c[0]).includes("FROM servers"));
    expect(serverReads.length).toBe(0);
  });

  it("drops a radio seed left by a removed server and leaves radio off", async () => {
    mockSettingsDb(
      {
        radio_active: "1",
        radio_label: "Like ye",
        radio_seed: JSON.stringify(makeTrack("srv-old:seed")),
      },
      [SRV],
    );

    await usePlayerStore.getState().loadSettings();

    const state = usePlayerStore.getState();
    expect({ active: state.radioActive, seed: state.radioSeed, label: state.radioLabel }).toEqual({
      active: false,
      seed: null,
      label: null,
    });
  });

  it("keeps a radio seed that still belongs to a known server", async () => {
    mockSettingsDb({
      radio_active: "1",
      radio_label: "Like ye",
      radio_seed: JSON.stringify(makeTrack(`${SRV}:seed`)),
    });

    await usePlayerStore.getState().loadSettings();

    const state = usePlayerStore.getState();
    expect({ active: state.radioActive, seed: state.radioSeed?.id, label: state.radioLabel }).toEqual({
      active: true,
      seed: `${SRV}:seed`,
      label: "Like ye",
    });
  });

  it("resumes a restored queue_state at its saved position", async () => {
    mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({
        queue: [makeTrack(`${SRV}:saved`)],
        queueIndex: 0,
        currentTrack: makeTrack(`${SRV}:saved`),
        positionSeconds: 83,
      }),
    });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().elapsed).toBe(83);
  });

  it("starts a restored queue_state with no or a bad saved position at the top", async () => {
    for (const positionSeconds of [undefined, -4, "12", null]) {
      usePlayerStore.setState({ currentTrack: null, elapsed: 0 });
      mockSettingsDb({
        "queue.restore_on_startup": "true",
        queue_state: JSON.stringify({
          queue: [makeTrack(`${SRV}:saved`)],
          queueIndex: 0,
          currentTrack: makeTrack(`${SRV}:saved`),
          positionSeconds,
        }),
      });

      await usePlayerStore.getState().loadSettings();

      expect(usePlayerStore.getState().elapsed).toBe(0);
    }
  });

  it("does not restore queue_state when restore_on_startup is not 'true'", async () => {
    mockSettingsDb({
      "queue.restore_on_startup": "false",
      queue_state: JSON.stringify({ queue: [makeTrack(`${SRV}:saved`)], queueIndex: 0 }),
    });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().currentTrack).toBeNull();
  });

  it("does not clobber a track already playing when settings load resolves late", async () => {
    mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({ queue: [makeTrack(`${SRV}:saved`)], queueIndex: 0 }),
    });
    usePlayerStore.setState({ currentTrack: makeTrack("already-playing") });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().currentTrack?.id).toBe("already-playing");
  });

  it("malformed queue_state JSON is ignored rather than throwing", async () => {
    mockSettingsDb({ "queue.restore_on_startup": "true", queue_state: "{not json" });

    await expect(usePlayerStore.getState().loadSettings()).resolves.toBeUndefined();
    expect(usePlayerStore.getState().currentTrack).toBeNull();
  });

  it("an empty saved queue is not restored even when restore_on_startup is true", async () => {
    mockSettingsDb({
      "queue.restore_on_startup": "true",
      queue_state: JSON.stringify({ queue: [], queueIndex: 0 }),
    });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().currentTrack).toBeNull();
  });

  it("restores replay gain settings clamped to [-15, 15] even if the stored value is out of range", async () => {
    mockSettingsDb({ "player.replay_gain_pre_amp": "50", "player.replay_gain_fallback_gain": "-50" });

    await usePlayerStore.getState().loadSettings();

    const state = usePlayerStore.getState();
    expect(state.replayGainPreAmp).toBe(15);
    expect(state.replayGainFallbackGain).toBe(-15);
  });

  it("applies the stream quality cap before anything else reads it at startup", async () => {
    const urls = await import("../../../clients/navidromeUrls");
    mockSettingsDb({ "stream.max_bitrate": "192" });
    try {
      await usePlayerStore.getState().loadSettings();

      const query = new URL(urls.getStreamUrl("http://srv", "alice", { type: "apikey", apiKey: "k" }, "tr-1"))
        .searchParams;
      expect(query.get("maxBitRate")).toBe("192");
      expect(query.get("format")).toBe("mp3");
    } finally {
      urls.setStreamMaxBitrate(0);
    }
  });

  it("restores a Raw cast quality as raw instead of the 320 kbps default", async () => {
    const renderer = {
      name: "Speaker",
      avTransportControlUrl: "http://renderer/av",
      renderingControlUrl: "http://renderer/rc",
      supportsVolume: true,
    };
    mockSettingsDb({ "cast.device": JSON.stringify(renderer), "cast.max_bitrate": "0" });
    const soapBodies: string[] = [];
    onInvoke("upnp_soap", (args) => {
      soapBodies.push(JSON.stringify(args));
      return "";
    });

    const localTarget = runtime.activeTarget;
    try {
      await usePlayerStore.getState().loadSettings();
      await runtime.activeTarget.load("http://srv/rest/stream?id=1&maxBitRate=128", makeTrack("1"), 1);
      runtime.activeTarget.pause(0);
    } finally {
      runtime.activeTarget = localTarget;
      usePlayerStore.setState({ castDevice: null });
    }

    const setUri = soapBodies.find((body) => body.includes("SetAVTransportURI"));
    expect(setUri).toBeDefined();
    expect(setUri).not.toContain("maxBitRate");
  });

  describe("restored cast device", () => {
    let localTarget: PlaybackTarget;
    beforeEach(() => {
      localTarget = runtime.activeTarget;
      useDismissibleNoticeStore.setState({ notice: null });
      usePlayerStore.setState({ availableRenderers: [] });
    });
    afterEach(() => {
      runtime.activeTarget.teardown();
      runtime.activeTarget = localTarget;
      usePlayerStore.setState({ castDevice: null, availableRenderers: [] });
    });

    function soapActions(): string[] {
      return invoke.mock.calls
        .filter((c) => c[0] === "upnp_soap")
        .map((c) => /#(\w+)"$/.exec((c[1] as { soapAction: string }).soapAction)?.[1] ?? "");
    }

    it("lists a restored device that answers", async () => {
      mockSettingsDb({ "cast.device": JSON.stringify(castRenderer) });
      onInvoke("upnp_soap", () => "<CurrentTransportState>STOPPED</CurrentTransportState>");

      await usePlayerStore.getState().loadSettings();
      await vi.advanceTimersByTimeAsync(0);

      const state = usePlayerStore.getState();
      expect(state.castDevice?.avTransportControlUrl).toBe(castRenderer.avTransportControlUrl);
      expect(state.availableRenderers).toEqual([castRenderer]);
      expect(soapActions()).toEqual(["GetTransportInfo"]);
      expect(useDismissibleNoticeStore.getState().notice).toBeNull();
    });

    it("falls back to this computer and says so when the restored device doesn't answer", async () => {
      const db = mockSettingsDb({ "cast.device": JSON.stringify(castRenderer) });
      onInvoke("upnp_soap", () => Promise.reject(new Error("connection refused")));

      await usePlayerStore.getState().loadSettings();
      await vi.advanceTimersByTimeAsync(0);

      expect(usePlayerStore.getState().castDevice).toBeNull();
      expect(runtime.activeTarget).toBeInstanceOf(LocalTarget);
      expect(useDismissibleNoticeStore.getState().notice).toEqual({
        message: "Speaker didn't answer, playing on this computer.",
      });
      expect(db.execute.mock.calls.some(([sql]) => String(sql).includes("cast.device"))).toBe(false);
    });

    it("doesn't wait for the device to answer before finishing startup", async () => {
      mockSettingsDb({ "cast.device": JSON.stringify(castRenderer) });
      const probe = deferred<string>();
      onInvoke("upnp_soap", () => probe.promise);

      await usePlayerStore.getState().loadSettings();

      expect(usePlayerStore.getState().castDevice?.avTransportControlUrl).toBe(castRenderer.avTransportControlUrl);
      expect(soapActions()).toEqual(["GetTransportInfo"]);
      probe.resolve("");
    });

    it("leaves a cast already running alone when settings load again (settings import)", async () => {
      onInvoke("upnp_soap", () => "");
      await usePlayerStore.getState().setCastDevice(castRenderer);
      const liveTarget = runtime.activeTarget;
      invoke.mockClear();
      mockSettingsDb({
        "cast.device": JSON.stringify({ ...castRenderer, name: "Kitchen", avTransportControlUrl: "http://kitchen/av" }),
      });

      await usePlayerStore.getState().loadSettings();
      await vi.advanceTimersByTimeAsync(0);

      expect(runtime.activeTarget).toBe(liveTarget);
      expect(usePlayerStore.getState().castDevice?.avTransportControlUrl).toBe(castRenderer.avTransportControlUrl);
      expect(soapActions()).toEqual([]);
    });

    it("keeps playing on this computer when settings load again during local playback (settings import)", async () => {
      usePlayerStore.setState({ currentTrack: makeTrack("1"), streamUrl: "http://test/1", isPlaying: true });
      mockSettingsDb({ "cast.device": JSON.stringify(castRenderer) });

      await usePlayerStore.getState().loadSettings();
      await vi.advanceTimersByTimeAsync(0);

      expect(runtime.activeTarget).toBe(localTarget);
      expect(usePlayerStore.getState().castDevice).toBeNull();
      expect(soapActions()).toEqual([]);
    });

    it("plays on this computer a track started while the restored device was being checked", async () => {
      mockSettingsDb({ "cast.device": JSON.stringify(castRenderer) });
      const gate = deferred<void>();
      onInvoke("upnp_soap", () =>
        gate.promise.then(() => {
          throw new Error("connection refused");
        }),
      );
      await usePlayerStore.getState().loadSettings();
      const playing = usePlayerStore.getState().play(makeTrack("1"));
      await vi.advanceTimersByTimeAsync(0);

      gate.resolve();
      await playing;
      await vi.advanceTimersByTimeAsync(0);

      expect(runtime.activeTarget).toBeInstanceOf(LocalTarget);
      expect(invoke).toHaveBeenCalledWith("audio_play", { url: "http://test/1", replayGain: 1 });
      const state = usePlayerStore.getState();
      expect(state.error).toBeNull();
      expect(state.isPlaying).toBe(true);
    });

    it("keeps a device the user picked while the restored one was being checked", async () => {
      mockSettingsDb({ "cast.device": JSON.stringify(castRenderer) });
      let failProbe: (e: Error) => void = () => {};
      onInvoke(
        "upnp_soap",
        () =>
          new Promise<string>((_, reject) => {
            failProbe = reject;
          }),
      );
      await usePlayerStore.getState().loadSettings();

      onInvoke("upnp_soap", () => "");
      await usePlayerStore
        .getState()
        .setCastDevice({ ...castRenderer, name: "Kitchen", avTransportControlUrl: "http://kitchen/av" });
      const chosenTarget = runtime.activeTarget;
      failProbe(new Error("gone"));
      await vi.advanceTimersByTimeAsync(0);

      expect(usePlayerStore.getState().castDevice?.name).toBe("Kitchen");
      expect(runtime.activeTarget).toBe(chosenTarget);
      expect(useDismissibleNoticeStore.getState().notice).toBeNull();
    });
  });

  it("ignores an invalid replay_gain_mode value, leaving the mode unchanged", async () => {
    usePlayerStore.setState({ replayGainMode: "track" });
    mockSettingsDb({ "player.replay_gain_mode": "bogus" });

    await usePlayerStore.getState().loadSettings();

    expect(usePlayerStore.getState().replayGainMode).toBe("track");
  });
});

describe("player store - switching cast device during a load", () => {
  let localTarget: PlaybackTarget;
  beforeEach(() => {
    localTarget = runtime.activeTarget;
  });
  afterEach(() => {
    runtime.activeTarget.teardown();
    runtime.activeTarget = localTarget;
    usePlayerStore.setState({ castDevice: null });
  });

  it("switching back to local keeps the position", async () => {
    onInvoke("upnp_soap", () => "");
    onInvoke("audio_play", () => Promise.resolve(undefined));
    await usePlayerStore.getState().setCastDevice(castRenderer);
    usePlayerStore.setState({
      currentTrack: makeTrack("1"),
      streamUrl: "http://test/1",
      isPlaying: true,
      elapsed: 95,
    });

    await usePlayerStore.getState().setCastDevice(null);

    const plays = invoke.mock.calls.filter((c) => c[0] === "audio_play");
    expect(plays).toHaveLength(1);
    expect(plays[0]?.[1]).toMatchObject({ url: "http://test/1", startSeconds: 95 });
    expect(invoke.mock.calls.filter((c) => c[0] === "audio_seek")).toHaveLength(0);
  });

  it("starts the loading track on the newly chosen device and ignores the old device's late answer", async () => {
    onInvoke("upnp_soap", () => "");
    await usePlayerStore.getState().setCastDevice(castRenderer);
    const held = deferred<string>();
    onInvoke("upnp_soap", () => held.promise);
    const playing = usePlayerStore.getState().play(makeTrack("1"));
    await vi.advanceTimersByTimeAsync(0);

    const kitchenActions: string[] = [];
    onInvoke("upnp_soap", (args) => {
      const { url, soapAction } = args as { url: string; soapAction: string };
      if (url.startsWith("http://kitchen")) kitchenActions.push(/#(\w+)"$/.exec(soapAction)?.[1] ?? "");
      return "";
    });
    await usePlayerStore.getState().setCastDevice({
      ...castRenderer,
      name: "Kitchen",
      avTransportControlUrl: "http://kitchen/av",
    });
    held.resolve("");
    await playing;
    await vi.advanceTimersByTimeAsync(0);

    expect(kitchenActions).toEqual(["SetAVTransportURI", "Play"]);
    const state = usePlayerStore.getState();
    expect(state.isPlaying).toBe(true);
    expect(state.isLoading).toBe(false);
    expect(state.error).toBeNull();
  });
});

describe("applyTrackIdRemap", () => {
  it("moves the queue and the current track onto the ids the server rewrote", () => {
    const queue = [makeTrack("srv:a"), makeTrack("srv:b")];
    usePlayerStore.setState({ queue, currentTrack: queue[1]!, queueIndex: 1 });

    const moved = usePlayerStore.getState().applyTrackIdRemap([{ oldId: "srv:b", newId: "srv:b2" }]);

    expect(moved).toBe(true);
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(["srv:a", "srv:b2"]);
    expect(usePlayerStore.getState().currentTrack?.id).toBe("srv:b2");
  });

  it("reports the current track unmoved when only other queue entries were renamed", () => {
    const queue = [makeTrack("srv:a"), makeTrack("srv:b")];
    usePlayerStore.setState({ queue, currentTrack: queue[0]!, queueIndex: 0 });

    const moved = usePlayerStore.getState().applyTrackIdRemap([{ oldId: "srv:b", newId: "srv:b2" }]);

    expect(moved).toBe(false);
    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(["srv:a", "srv:b2"]);
  });

  it("keeps everything else about a renamed track, so the row still renders", () => {
    const queue = [{ ...makeTrack("srv:a"), album: "Album", albumId: "srv:al", duration: 210 }];
    usePlayerStore.setState({ queue, currentTrack: queue[0]!, queueIndex: 0 });

    usePlayerStore.getState().applyTrackIdRemap([{ oldId: "srv:a", newId: "srv:a2" }]);

    expect(usePlayerStore.getState().queue[0]).toMatchObject({
      id: "srv:a2",
      album: "Album",
      albumId: "srv:al",
      duration: 210,
    });
  });

  it("saves the renamed queue, so a restart does not restore the ids the server dropped", () => {
    const queue = [makeTrack("srv:a"), makeTrack("srv:b")];
    usePlayerStore.setState({ queue, currentTrack: queue[0]!, queueIndex: 0 });
    const revision = runtime.queueRevision;

    usePlayerStore.getState().applyTrackIdRemap([{ oldId: "srv:b", newId: "srv:b2" }]);

    expect(runtime.queueRevision).toBe(revision + 1);
  });

  it("carries the radio seed too, which outlives the queue it started", () => {
    usePlayerStore.setState({ queue: [], currentTrack: null, radioSeed: makeTrack("srv:seed") });

    usePlayerStore.getState().applyTrackIdRemap([{ oldId: "srv:seed", newId: "srv:seed2" }]);

    expect(usePlayerStore.getState().radioSeed?.id).toBe("srv:seed2");
  });

  it("leaves the queue array identical when no id it holds moved", () => {
    const queue = [makeTrack("srv:a")];
    usePlayerStore.setState({ queue, currentTrack: queue[0]!, queueIndex: 0 });

    const revision = runtime.queueRevision;
    const moved = usePlayerStore.getState().applyTrackIdRemap([{ oldId: "srv:zzz", newId: "srv:zzz2" }]);

    expect(moved).toBe(false);
    expect(runtime.queueRevision).toBe(revision);
    // Reference equality, not contents: a new array here re-renders every queue consumer for
    // a repair that changed nothing.
    expect(usePlayerStore.getState().queue).toBe(queue);
  });

  it("does nothing with an empty list", () => {
    const queue = [makeTrack("srv:a")];
    usePlayerStore.setState({ queue, currentTrack: queue[0]!, queueIndex: 0 });

    expect(usePlayerStore.getState().applyTrackIdRemap([])).toBe(false);
    expect(usePlayerStore.getState().queue).toBe(queue);
  });
});

describe("player store - startRadioFrom", () => {
  function audioPlayCount() {
    return invoke.mock.calls.filter((c) => c[0] === "audio_play").length;
  }

  it("replace swaps the queue for the seed tracks and plays the first", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    usePlayerStore.setState({ queue: makeTracks(3), queueIndex: 1, currentTrack: makeTrack("1"), isPlaying: true });
    const seed = makeTrack("seed");

    await usePlayerStore.getState().startRadioFrom("replace", { tracks: [seed], mode: "same-genre", label: "Rock" });

    const state = usePlayerStore.getState();
    expect(state.queue.map((t) => t.id)).toEqual(["seed"]);
    expect(state.currentTrack?.id).toBe("seed");
    expect(state.radioActive).toBe(true);
    expect(state.radioSeed?.id).toBe("seed");
    expect(state.radioMode).toBe("same-genre");
    expect(state.radioLabel).toBe("Rock");
    expect(audioPlayCount()).toBe(1);
  });

  it("queue_last keeps the queue and current track and appends the seed without interrupting playback", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    const current = makeTrack("1");
    usePlayerStore.setState({ queue: makeTracks(3), queueIndex: 1, currentTrack: current, isPlaying: true });
    const seed = makeTrack("seed");

    await usePlayerStore.getState().startRadioFrom("queue_last", { tracks: [seed] });

    const state = usePlayerStore.getState();
    expect(state.queue.map((t) => t.id)).toEqual(["0", "1", "2", "seed"]);
    expect(state.queueIndex).toBe(1);
    expect(state.currentTrack).toBe(current);
    expect(state.isPlaying).toBe(true);
    expect(state.radioActive).toBe(true);
    expect(state.radioSeed?.id).toBe("seed");
    expect(audioPlayCount()).toBe(0);
  });

  it("queue_last with nothing loaded plays the first appended track", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    const seed = makeTrack("seed");

    await usePlayerStore.getState().startRadioFrom("queue_last", { tracks: [seed] });

    const state = usePlayerStore.getState();
    expect(state.queue.map((t) => t.id)).toEqual(["seed"]);
    expect(state.currentTrack?.id).toBe("seed");
    expect(state.radioActive).toBe(true);
    expect(audioPlayCount()).toBe(1);
  });

  it("queue_last with nothing loaded plays the first appended track when the queue cap trims the head", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    usePlayerStore.setState({ queue: makeTracks(5), queueIndex: 3, currentTrack: null, maxQueueSize: 5 });
    const tracks = [makeTrack("r1"), makeTrack("r2"), makeTrack("r3")];

    await usePlayerStore.getState().startRadioFrom("queue_last", { tracks });

    expect(usePlayerStore.getState().currentTrack?.id).toBe("r1");
  });

  it("queue_last seeds radio from the explicit seed, not the first of several tracks", async () => {
    onInvoke("audio_play", () => Promise.resolve(undefined));
    usePlayerStore.setState({ queue: makeTracks(2), queueIndex: 0, currentTrack: makeTrack("0"), isPlaying: true });
    const tracks = [makeTrack("g1"), makeTrack("g2")];

    await usePlayerStore.getState().startRadioFrom("queue_last", { tracks, seed: tracks[1] });

    expect(usePlayerStore.getState().queue.map((t) => t.id)).toEqual(["0", "1", "g1", "g2"]);
    expect(usePlayerStore.getState().radioSeed?.id).toBe("g2");
  });

  it("does nothing without tracks or a seed", async () => {
    await usePlayerStore.getState().startRadioFrom("replace", { tracks: [] });

    expect(usePlayerStore.getState().radioActive).toBe(false);
    expect(audioPlayCount()).toBe(0);
  });

  it("replace seeded from the playing track keeps it playing and drops the rest of the queue", async () => {
    const current = makeTrack("1");
    usePlayerStore.setState({ queue: makeTracks(3), queueIndex: 1, currentTrack: current, isPlaying: true });

    await usePlayerStore.getState().startRadioFrom("replace", { tracks: [], seed: current });

    const state = usePlayerStore.getState();
    expect(state.queue.map((t) => t.id)).toEqual(["1"]);
    expect(state.queueIndex).toBe(0);
    expect(state.currentTrack).toBe(current);
    expect(state.isPlaying).toBe(true);
    expect(state.radioActive).toBe(true);
    expect(state.radioSeed).toBe(current);
    expect(audioPlayCount()).toBe(0);
  });

  it("replace seeded from the playing track keeps shuffle order aligned", async () => {
    const tracks = makeTracks(3);
    usePlayerStore.setState({
      queue: tracks,
      isShuffled: true,
      shuffleOrder: [2, 0, 1],
      queueIndex: 1,
      currentTrack: tracks[0]!,
      isPlaying: true,
    });

    await usePlayerStore.getState().startRadioFrom("replace", { tracks: [], seed: tracks[0]! });

    const state = usePlayerStore.getState();
    expect(state.queue.map((t) => t.id)).toEqual(["0"]);
    expect(state.shuffleOrder).toEqual([0]);
    expect(state.queueIndex).toBe(0);
  });

  it("queue_last seeded from the playing track leaves the queue alone", async () => {
    const current = makeTrack("1");
    usePlayerStore.setState({ queue: makeTracks(3), queueIndex: 1, currentTrack: current, isPlaying: true });

    await usePlayerStore.getState().startRadioFrom("queue_last", { tracks: [], seed: current });

    const state = usePlayerStore.getState();
    expect(state.queue.map((t) => t.id)).toEqual(["0", "1", "2"]);
    expect(state.queueIndex).toBe(1);
    expect(state.radioSeed).toBe(current);
    expect(audioPlayCount()).toBe(0);
  });
});

describe("player store - quit flush", () => {
  it("writes a queue edit still waiting on its debounce before quit finishes", async () => {
    const db = mockDb();
    usePlayerStore.getState().addToQueue(makeTrack("late"));
    expect(db.execute).not.toHaveBeenCalled();

    await runQuitFlushes(1000);

    const queueWrites = db.execute.mock.calls.filter(
      ([, params]) => Array.isArray(params) && params.some((param) => String(param).includes('"late"')),
    );
    expect(queueWrites).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("saves the playing position with the queue on quit", async () => {
    const db = mockDb();
    const current = makeTrack("1");
    usePlayerStore.setState({ queue: makeTracks(2), queueIndex: 1, currentTrack: current, elapsed: 42.5 });

    await runQuitFlushes(1000);

    const queueWrites = db.execute.mock.calls.filter(
      ([, params]) => Array.isArray(params) && params[0] === "queue_state",
    );
    expect(queueWrites).toHaveLength(1);
    const [, params] = queueWrites[0] ?? [];
    const snapshot = JSON.parse(String(Array.isArray(params) ? params[1] : ""));
    expect(snapshot.positionSeconds).toBe(42.5);
  });

  it("writes nothing on quit when no edit is pending", async () => {
    const db = mockDb();

    await runQuitFlushes(1000);

    expect(db.execute).not.toHaveBeenCalled();
  });
});
