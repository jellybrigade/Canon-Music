import { beforeEach, describe, expect, it } from "vitest";
import { useTagsStore } from "../store/tags";
import { beginPullRun, stopPullRuns } from "./pullRun";

beforeEach(() => useTagsStore.setState({ pullProgress: null, isPullRunning: false }));

describe("pull runs", () => {
  it("stops every running pass and clears its progress at once", () => {
    const background = beginPullRun();
    const refreshAll = beginPullRun();
    useTagsStore.setState({ pullProgress: { done: 4, total: 10 } });

    stopPullRuns();

    expect(background.signal.aborted).toBe(true);
    expect(refreshAll.signal.aborted).toBe(true);
    expect(useTagsStore.getState().pullProgress).toBeNull();
    background.end();
    refreshAll.end();
  });

  it("leaves a pass begun after the stop running, and an ended pass out of the next stop", () => {
    const ended = beginPullRun();
    ended.end();
    stopPullRuns();
    const later = beginPullRun();

    expect(ended.signal.aborted).toBe(false);
    expect(later.signal.aborted).toBe(false);
    later.end();
  });

  it("keeps a new run's progress when a stopped run finishes its last item afterwards", () => {
    const stopped = beginPullRun();
    stopped.report({ done: 3, total: 10 });
    stopPullRuns();
    const next = beginPullRun();
    next.report({ done: 1, total: 5 });

    stopped.report({ done: 4, total: 10 });
    stopped.end();

    expect(useTagsStore.getState().pullProgress).toEqual({ done: 1, total: 5 });
    next.end();
    expect(useTagsStore.getState().pullProgress).toBeNull();
  });

  it("counts a stopped run as running until it ends, so a second run can't start over it", () => {
    const stopped = beginPullRun();
    stopPullRuns();

    expect(useTagsStore.getState().isPullRunning).toBe(true);
    stopped.end();
    expect(useTagsStore.getState().isPullRunning).toBe(false);
  });

  it("leaves the progress to a run still going when another one ends", () => {
    const background = beginPullRun();
    const refreshAll = beginPullRun();
    background.report({ done: 2, total: 8 });

    refreshAll.end();

    expect(useTagsStore.getState().pullProgress).toEqual({ done: 2, total: 8 });
    expect(useTagsStore.getState().isPullRunning).toBe(true);
    background.end();
  });
});
