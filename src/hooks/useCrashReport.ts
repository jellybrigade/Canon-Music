import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { formatLogValue, logger } from "../lib/logger";

// The report file stays until a send succeeds, so closing Feedback unsent offers it again next launch.
export function useCrashReport(onFound: () => void) {
  const [crashReport, setCrashReport] = useState<string | null>(null);
  const reportFound = useEffectEvent(onFound);

  useEffect(() => {
    let isMounted = true;
    void invoke<string | null>("read_crash_report")
      .then((report) => {
        if (isMounted && report) {
          setCrashReport(report);
          reportFound();
        }
      })
      .catch((err: unknown) => logger.error(`Crash report read failed: ${formatLogValue(err)}`));
    return () => {
      isMounted = false;
    };
  }, []);

  const dismissCrashReport = useCallback(() => setCrashReport(null), []);

  const crashReportSent = useCallback(() => {
    if (crashReport === null) return;
    invoke("clear_crash_report", { report: crashReport }).catch((err: unknown) =>
      logger.error(`Crash report clear failed: ${formatLogValue(err)}`),
    );
  }, [crashReport]);

  return { crashReport, dismissCrashReport, crashReportSent };
}
