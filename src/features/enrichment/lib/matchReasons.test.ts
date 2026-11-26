import { describe, expect, it } from "vitest";
import type { MatchBreakdown } from "./fuzzyMatch";
import { formatShare, penaltyLabel, reasonLine } from "./matchReasons";

const breakdown = (penalties: MatchBreakdown["penalties"]): MatchBreakdown => ({ score: 0.8, penalties, tracks: null });

describe("reasonLine", () => {
  it("names what cost the score, costliest first, like beets", () => {
    expect(
      reasonLine(
        breakdown([
          { key: "tracks", share: 0.1 },
          { key: "year", share: 0.05 },
        ]),
      ),
    ).toBe("≠ tracks, year");
  });

  it("says nothing for a perfect match", () => {
    expect(reasonLine(breakdown([]))).toBeNull();
  });
});

describe("penaltyLabel", () => {
  it("names the secondary type docked and the version the release isn't", () => {
    expect(penaltyLabel({ key: "secondaryType", share: 0.1, types: ["Compilation", "Live"] })).toBe(
      "compilation, live",
    );
    expect(penaltyLabel({ key: "version", share: 0.1, types: ["Live"] })).toBe("not live");
    expect(penaltyLabel({ key: "missingTracks", share: 0.1 })).toBe("missing tracks");
  });
});

describe("formatShare", () => {
  it("rounds to a whole percent, never showing a real cost as nothing", () => {
    expect(formatShare(0.204)).toBe("−20%");
    expect(formatShare(0.002)).toBe("−1%");
  });
});
