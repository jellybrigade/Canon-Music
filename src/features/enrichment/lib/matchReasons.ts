import type { MatchBreakdown, Penalty, PenaltyKey } from "./fuzzyMatch";

const PENALTY_LABELS: Record<PenaltyKey, string> = {
  artist: "artist",
  album: "title",
  year: "year",
  version: "version",
  releaseType: "release type",
  secondaryType: "type",
  tracks: "tracks",
  missingTracks: "missing tracks",
  extraTracks: "extra tracks",
};

/** A penalty's short name; a type penalty names the types themselves. */
export function penaltyLabel(penalty: Penalty): string {
  const types = penalty.types?.map((t) => t.toLowerCase());
  if (penalty.key === "secondaryType" && types?.length) return types.join(", ");
  if (penalty.key === "version" && types?.length) return `not ${types.join(", ")}`;
  return PENALTY_LABELS[penalty.key];
}

/** beets' one-line reason a match is short of 100%: "≠ tracks, year"; `null` when nothing cost anything. */
export function reasonLine(breakdown: MatchBreakdown): string | null {
  if (breakdown.penalties.length === 0) return null;
  return `≠ ${breakdown.penalties.map(penaltyLabel).join(", ")}`;
}

const PERCENT = 100;

/** A penalty's cost in whole percent, at least 1 so a real cost never reads as none. */
export function formatShare(share: number): string {
  return `−${Math.max(1, Math.round(share * PERCENT))}%`;
}
