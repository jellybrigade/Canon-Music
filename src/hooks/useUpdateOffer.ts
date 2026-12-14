import type { Update } from "@tauri-apps/plugin-updater";
import { useCallback, useEffect, useRef, useState } from "react";
import { parseIntegerOr } from "../lib/numberSetting";
import { semverCompare } from "../lib/semver";
import { checkForUpdate } from "../lib/updater";

const MIN_INTERVAL_MINUTES = 10;
const DEFAULT_INTERVAL_MINUTES = 60;

// Each Update holds a Rust resource until closed; a dropped one would stay for the process lifetime.
function release(update: Update): void {
  void update.close().catch((error: unknown) => console.warn("[updater] could not release an update:", error));
}

/** Checks once at mount and, when enabled, on an interval; Later declines that version for the session. */
export function useUpdateOffer(isAutoCheckEnabled: boolean, intervalMinutes: string) {
  const [pendingUpdate, setPendingUpdate] = useState<Update | null>(null);
  const pendingRef = useRef<Update | null>(null);
  const declinedVersionRef = useRef<string | null>(null);

  const offer = useCallback((update: Update) => {
    const declined = declinedVersionRef.current;
    const isDeclined = declined !== null && semverCompare(update.version, declined) <= 0;
    // While a prompt is open it keeps its own Update, which an install may be using.
    if (isDeclined || pendingRef.current) {
      release(update);
      return;
    }
    pendingRef.current = update;
    setPendingUpdate(update);
  }, []);

  const runCheck = useCallback(() => {
    // A background check that fails stays quiet, like one that finds nothing; only the log tells them apart.
    void checkForUpdate().then(
      (update) => {
        if (update) offer(update);
      },
      (error: unknown) => console.warn("[updater] update check failed:", error),
    );
  }, [offer]);

  useEffect(() => {
    runCheck();
  }, [runCheck]);

  useEffect(() => {
    if (!isAutoCheckEnabled) return;
    const minutes = Math.max(MIN_INTERVAL_MINUTES, parseIntegerOr(intervalMinutes, DEFAULT_INTERVAL_MINUTES));
    const id = setInterval(runCheck, minutes * 60 * 1000);
    return () => clearInterval(id);
  }, [isAutoCheckEnabled, intervalMinutes, runCheck]);

  const dismissPendingUpdate = useCallback(() => {
    const update = pendingRef.current;
    if (!update) return;
    declinedVersionRef.current = update.version;
    pendingRef.current = null;
    setPendingUpdate(null);
    release(update);
  }, []);

  return { pendingUpdate, dismissPendingUpdate };
}
