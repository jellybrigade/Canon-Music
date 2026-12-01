import { describe, expect, it } from "vitest";
import type { AllTrackRow } from "../hooks/useAllTracks";
import { filterTracks } from "./trackTableFilter";

function row(id: string, artist: string | null): AllTrackRow {
  return { id, artist } as AllTrackRow;
}

const tracks = [row("1", "Nas"), row("2", "Nas"), row("3", "Illmatic Crew"), row("4", "Jay-Z"), row("5", null)];
const loved = new Set(["1", "3", "4", "5"]);

describe("filterTracks", () => {
  it("returns every row when no filter is set", () => {
    expect(filterTracks(tracks, { lovedOnly: false, artist: null }, loved)).toBe(tracks);
  });

  it("keeps only loved rows", () => {
    expect(filterTracks(tracks, { lovedOnly: true, artist: null }, loved).map((t) => t.id)).toEqual([
      "1",
      "3",
      "4",
      "5",
    ]);
  });

  it("keeps rows by the artist or any of its aliases", () => {
    const artist = { name: "Nas", names: ["Nas", "Illmatic Crew"] };
    expect(filterTracks(tracks, { lovedOnly: false, artist }, loved).map((t) => t.id)).toEqual(["1", "2", "3"]);
  });

  it("combines loved and artist", () => {
    const artist = { name: "Nas", names: ["Nas", "Illmatic Crew"] };
    expect(filterTracks(tracks, { lovedOnly: true, artist }, loved).map((t) => t.id)).toEqual(["1", "3"]);
  });
});
