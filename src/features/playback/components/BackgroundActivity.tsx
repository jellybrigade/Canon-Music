import { X } from "lucide-react";
import { stopPullRuns } from "../../tags/lib/pullRun";
import { useTagsStore } from "../../tags/store/tags";
import { stopWaveformBackfill, useWaveformBackfillStore } from "../store/waveformBackfill";
import "./BackgroundActivity.css";

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

interface Job {
  label: string;
  done: number;
  total: number;
  stopLabel: string;
  onStop: () => void;
}

/** Background work as one small ring: docked in the player bar, or alone in the corner when it's away.
 * Hover or focus opens the jobs, each with its own stop. */
export function BackgroundActivity({ isDocked }: { isDocked: boolean }) {
  const pullProgress = useTagsStore((s) => s.pullProgress);
  const waveformProgress = useWaveformBackfillStore((s) => s.progress);

  const jobs: Job[] = [];
  if (pullProgress) {
    const { done, total, isIdentifyOnly } = pullProgress;
    jobs.push({
      label: isIdentifyOnly ? "Identifying albums" : "Fetching metadata",
      done,
      total,
      stopLabel: isIdentifyOnly ? "Stop identifying albums" : "Stop fetching metadata",
      onStop: stopPullRuns,
    });
  }
  if (waveformProgress) {
    jobs.push({
      label: "Extracting waveforms",
      ...waveformProgress,
      stopLabel: "Stop extracting waveforms",
      onStop: stopWaveformBackfill,
    });
  }
  if (jobs.length === 0) return null;

  const done = jobs.reduce((sum, job) => sum + job.done, 0);
  const total = jobs.reduce((sum, job) => sum + job.total, 0);
  const fraction = total > 0 ? Math.min(done / total, 1) : 0;

  return (
    <div className={`activity${isDocked ? "" : " activity--corner"}`}>
      <div className="activity__pill">
        <ul className="activity__jobs">
          {jobs.map((job) => (
            <li key={job.label} className="activity__job">
              <span className="activity__job-text">
                {job.label} {job.done} / {job.total}
              </span>
              <button className="activity__stop" onClick={job.onStop} aria-label={job.stopLabel} title="Stop">
                <X size={12} />
              </button>
            </li>
          ))}
        </ul>
      </div>
      <svg className="activity__ring" viewBox="0 0 18 18" aria-hidden="true">
        <circle className="activity__ring-track" cx="9" cy="9" r={RING_RADIUS} />
        <circle
          className="activity__ring-fill"
          cx="9"
          cy="9"
          r={RING_RADIUS}
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={RING_CIRCUMFERENCE * (1 - fraction)}
        />
      </svg>
    </div>
  );
}
