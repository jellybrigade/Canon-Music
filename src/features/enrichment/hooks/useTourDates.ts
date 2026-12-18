import { useCallback } from "react";
import type { BandsintownEvent } from "../../../clients/bandsintown";
import { useBoolSetting } from "../../../hooks/useSetting";
import { useTourEvents } from "./useTourEvents";

const BANDSINTOWN_ENABLED_SETTING = "enrichment.bandsintown_enabled";

export interface TourDates {
  /** False until the opt-in is read back; until then `enabled` is only the default. */
  isSettingLoaded: boolean;
  enabled: boolean;
  events: BandsintownEvent[];
  isLoading: boolean;
  error: Error | null;
  retry: () => void;
  enable: () => void;
}

export function useTourDates(artistName: string | null): TourDates {
  const [enabled, setEnabled, isSettingLoaded] = useBoolSetting(BANDSINTOWN_ENABLED_SETTING, false);
  const { events, isLoading, error, retry } = useTourEvents(artistName, enabled);
  const enable = useCallback(() => void setEnabled(true), [setEnabled]);
  return { isSettingLoaded, enabled, events, isLoading, error, retry, enable };
}
