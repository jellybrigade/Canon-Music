import { useEffect, useState } from "react";
import { sleepTimerCountdown } from "../lib/sleepTimer";
import { usePlayerStore } from "../store/player";

/** The time left on the sleep timer as `m:ss`, ticking every second; empty when no timed sleep is set. */
export function useSleepTimerCountdown(): string {
  const sleepTimerEndsAt = usePlayerStore((s) => s.sleepTimerEndsAt);
  const [remaining, setRemaining] = useState("");

  useEffect(() => {
    if (sleepTimerEndsAt === null) {
      setRemaining("");
      return;
    }
    const endsAt = sleepTimerEndsAt;
    function tick() {
      setRemaining(sleepTimerCountdown(endsAt, Date.now()));
    }
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [sleepTimerEndsAt]);

  return remaining;
}
