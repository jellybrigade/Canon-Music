import { type PullProgress, useTagsStore } from "../store/tags";

export interface PullRun {
  signal: AbortSignal;
  report: (progress: PullProgress) => void;
  end: () => void;
}

const liveControllers = new Set<AbortController>();
let unendedRunCount = 0;

/** Every pass that reports into the metadata progress registers here, so one Stop reaches them all. A stopped
 * run still counts as running until it ends, and only the last live run to end clears the progress. */
export function beginPullRun(): PullRun {
  const controller = new AbortController();
  liveControllers.add(controller);
  unendedRunCount += 1;
  useTagsStore.getState().setIsPullRunning(true);
  let hasEnded = false;
  return {
    signal: controller.signal,
    report: (progress) => {
      if (!controller.signal.aborted) useTagsStore.getState().setPullProgress(progress);
    },
    end: () => {
      if (hasEnded) return;
      hasEnded = true;
      unendedRunCount -= 1;
      const { setPullProgress, setIsPullRunning } = useTagsStore.getState();
      if (liveControllers.delete(controller) && liveControllers.size === 0) setPullProgress(null);
      setIsPullRunning(unendedRunCount > 0);
    },
  };
}

export function stopPullRuns(): void {
  for (const controller of liveControllers) controller.abort();
  liveControllers.clear();
  useTagsStore.getState().setPullProgress(null);
}
