import { describe, expect, it } from "vitest";
import type { MbReleaseTrack } from "../../../clients/musicbrainz";
import { compareTracks, type LocalTrack, trackDistance } from "./trackComparison";

const local = (title: string, over: Partial<LocalTrack> = {}): LocalTrack => ({
  title,
  durationSeconds: 200,
  trackNumber: null,
  discNumber: null,
  ...over,
});
const release = (title: string, over: Partial<MbReleaseTrack> = {}): MbReleaseTrack => ({
  disc: 1,
  position: 1,
  title,
  lengthSeconds: 200,
  ...over,
});

describe("trackDistance", () => {
  it("is zero for the same title, length and number", () => {
    expect(trackDistance(local("Airbag", { trackNumber: 1 }), release("Airbag"))).toBe(0);
  });

  it("forgives up to ten seconds of length and counts it fully from forty", () => {
    const at = (seconds: number) => trackDistance(local("Airbag"), release("Airbag", { lengthSeconds: 200 + seconds }));
    expect(at(10)).toBe(0);
    expect(at(25)).toBeGreaterThan(0);
    expect(at(40)).toBe(at(90));
  });

  it("leaves out what one side doesn't know instead of counting it as a difference", () => {
    const unknownLength = trackDistance(local("Airbag", { durationSeconds: null }), release("Airbag"));
    const unknownNumber = trackDistance(local("Airbag", { trackNumber: null }), release("Airbag", { position: 7 }));
    expect(unknownLength).toBe(0);
    expect(unknownNumber).toBe(0);
  });

  it("accepts a track number counted across discs", () => {
    const second = release("Lucky", { disc: 2, position: 1 });
    expect(trackDistance(local("Lucky", { trackNumber: 13 }), second, 13)).toBe(0);
    expect(trackDistance(local("Lucky", { trackNumber: 4 }), second, 13)).toBeGreaterThan(0);
  });
});

describe("compareTracks", () => {
  it("pairs tracks by content, not by order, and lists what each pair changes", () => {
    const comparison = compareTracks(
      [local("Paranoid Android", { trackNumber: 1 }), local("Airbag", { trackNumber: 2, durationSeconds: 260 })],
      [release("Airbag", { position: 1 }), release("Paranoid Android", { position: 2 })],
    );
    expect(comparison.pairs.map((p) => [p.local.title, p.release.title, p.changes])).toEqual([
      ["Airbag", "Airbag", ["length", "number"]],
      ["Paranoid Android", "Paranoid Android", ["number"]],
    ]);
    expect(comparison.missing).toEqual([]);
    expect(comparison.extra).toEqual([]);
  });

  it("lists release tracks with no file as missing and files with no release track as extra", () => {
    const comparison = compareTracks(
      [local("Airbag"), local("Lucky")],
      [release("Airbag"), release("Lucky", { position: 2 }), release("Karma Police", { position: 3 })],
    );
    expect(comparison.missing.map((t) => t.title)).toEqual(["Karma Police"]);
    expect(comparison.extra).toEqual([]);

    const fewer = compareTracks([local("Airbag"), local("Bonus Demo")], [release("Airbag")]);
    expect(fewer.extra.map((t) => t.title)).toEqual(["Bonus Demo"]);
  });

  it("marks a retitled track as a title change", () => {
    const [pair] = compareTracks([local("Exit Music")], [release("Exit Music (For a Film)")]).pairs;
    expect(pair?.changes).toEqual(["title"]);
  });
});
