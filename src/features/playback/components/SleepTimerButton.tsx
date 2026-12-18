import { Timer } from "lucide-react";
import type { RefObject } from "react";
import { useSleepTimerCountdown } from "../hooks/useSleepTimerCountdown";
import { usePlayerStore } from "../store/player";

interface Props {
  buttonRef: RefObject<HTMLButtonElement | null>;
  onToggle: () => void;
}

/** Holds the per-second countdown itself, so only this button re-renders while a timer runs. */
export function SleepTimerButton({ buttonRef, onToggle }: Props) {
  const remaining = useSleepTimerCountdown();
  const sleepTimerEndOfTrack = usePlayerStore((s) => s.sleepTimerEndOfTrack);
  const isTimerActive = usePlayerStore((s) => s.sleepTimerEndsAt !== null || s.sleepTimerEndOfTrack);

  return (
    <button
      ref={buttonRef}
      className={`player-btn player-btn--icon player-btn--hide-narrow${isTimerActive ? " player-btn--active" : ""}`}
      onClick={onToggle}
      title={sleepTimerEndOfTrack ? "End of track" : remaining || "Sleep timer"}
      aria-label="Sleep timer"
    >
      {isTimerActive && remaining ? <span className="player-timer-remaining">{remaining}</span> : <Timer size={18} />}
    </button>
  );
}
