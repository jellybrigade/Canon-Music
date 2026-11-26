import { describe, expect, it } from "vitest";
import type { MbReleaseGroupCandidate, MbReleaseTrack } from "../../../clients/musicbrainz";
import {
  albumShapeOf,
  type LocalAlbum,
  pickClearWinner,
  rankCandidates,
  scoreBreakdown,
  scoreReleaseGroup,
} from "./fuzzyMatch";
import type { LocalTrack } from "./trackComparison";

function candidate(over: Partial<MbReleaseGroupCandidate> = {}): MbReleaseGroupCandidate {
  return {
    id: over.id ?? "rg-1",
    title: over.title ?? "Some Album",
    artistName: over.artistName ?? "Some Artist",
    artistMbid: over.artistMbid ?? null,
    primaryType: over.primaryType === undefined ? "Album" : over.primaryType,
    secondaryTypes: over.secondaryTypes ?? [],
    firstReleaseDate: over.firstReleaseDate ?? null,
    score: over.score ?? 100,
    ...over,
  } as MbReleaseGroupCandidate;
}

describe("scoreReleaseGroup", () => {
  const local = (over: Partial<LocalAlbum> = {}): LocalAlbum => ({
    artist: "Some Artist",
    title: "Some Album",
    ...over,
  });

  it("scores an exact artist and title match at 1", () => {
    const c = candidate({ title: "Kid A", artistName: "Radiohead" });
    expect(scoreReleaseGroup(c, local({ artist: "Radiohead", title: "Kid A" }))).toBe(1);
  });

  it("treats a collaboration credit as matching one of its members", () => {
    const c = candidate({ title: "Sun", artistName: "Filow & Ski Aggu" });
    expect(scoreReleaseGroup(c, local({ artist: "Filow", title: "Sun" }))).toBe(1);
  });

  it("scores a local title with a bracketed suffix close to the plain release", () => {
    const plain = candidate({ title: "BRAT", artistName: "Charli xcx" });
    expect(scoreReleaseGroup(plain, local({ artist: "Charli xcx", title: "BRAT (Dolby Atmos Mix)" }))).toBeGreaterThan(
      0.9,
    );
  });

  it("does not score a longer title that merely contains the local one like a match", () => {
    // Names alone weigh title and artist equally (beets), so the tracklist is what sinks it further.
    const c = candidate({ title: "Kid A Mnesia", artistName: "Radiohead" });
    expect(scoreReleaseGroup(c, local({ artist: "Radiohead", title: "Kid A" }))).toBeLessThan(0.85);
  });

  it("spreads containing titles by how much they add instead of pinning them all to one score", () => {
    const query = local({ artist: "Some Artist", title: "Night Drive" });
    const scores = [
      "Night Drive Remixed",
      "Night Drive and Other Short Stories",
      "Night Drive Sessions Volume Two",
    ].map((title) => scoreReleaseGroup(candidate({ title, secondaryTypes: [] }), query));
    expect(new Set(scores).size).toBe(3);
    expect(scores[0]).toBeGreaterThan(scores[1]!);
  });

  it("does not boost on a bare substring that is not a whole word", () => {
    const generic = candidate({ title: "Live", artistName: "Some Artist" });
    expect(scoreReleaseGroup(generic, local({ title: "Oliver Twist" }))).toBeLessThan(0.75);
  });

  it("does not count a name hidden inside another word as the same artist", () => {
    const c = candidate({ title: "Donda", artistName: "Kanye West" });
    expect(scoreReleaseGroup(c, local({ artist: "Ye", title: "Donda" }))).toBeLessThan(0.75);
  });

  it("does not treat a release crediting nobody as the searched artist", () => {
    const c = candidate({ title: "Kid A", artistName: "" });
    expect(scoreReleaseGroup(c, local({ artist: "Radiohead", title: "Kid A" }))).toBeLessThanOrEqual(0.6);
  });

  it("nudges an exact year match up and pulls a real year mismatch down", () => {
    const base = { title: "Sisterhood", artistName: "Some Artist" };
    const right = candidate({ ...base, firstReleaseDate: "2019-04-01" });
    const wrong = candidate({ ...base, firstReleaseDate: "1994-04-01", title: "Sisterhod" });
    const query = local({ title: "Sisterhood", year: 2019 });
    expect(scoreReleaseGroup(right, query)).toBeGreaterThan(scoreReleaseGroup(wrong, query));
  });

  it("does not punish a reissue year gap when the title matches closely", () => {
    const c = candidate({ title: "Kid A", artistName: "Radiohead", firstReleaseDate: "2000-10-02" });
    expect(scoreReleaseGroup(c, local({ artist: "Radiohead", title: "Kid A", year: 2016 }))).toBe(1);
  });

  it("overrides the artist component when the MBID is already confirmed", () => {
    const c = candidate({ title: "Kid A", artistName: "Completely Different Name", artistMbid: "mbid-1" });
    expect(scoreReleaseGroup(c, local({ artist: "Radiohead", title: "Kid A", confirmedArtistMbid: "mbid-1" }))).toBe(1);
  });

  it("does not dock a secondary type the local title names", () => {
    const live = candidate({ title: "Live at Wembley", artistName: "Queen", secondaryTypes: ["Live"] });
    expect(scoreReleaseGroup(live, local({ artist: "Queen", title: "Live at Wembley" }))).toBe(1);
    const hits = candidate({ title: "Greatest Hits", artistName: "Queen", secondaryTypes: ["Compilation"] });
    expect(scoreReleaseGroup(hits, local({ artist: "Queen", title: "Greatest Hits" }))).toBe(1);
  });

  it("docks a studio release when the local title says it is live", () => {
    const studio = candidate({ title: "Kid A", artistName: "Radiohead" });
    expect(scoreReleaseGroup(studio, local({ artist: "Radiohead", title: "Kid A (Live)" }))).toBeLessThan(0.85);
  });

  it("does not dock a studio release whose own title has the word live in it", () => {
    const studio = candidate({ title: "Live Through This", artistName: "Hole" });
    expect(scoreReleaseGroup(studio, local({ artist: "Hole", title: "Live Through This" }))).toBe(1);
  });

  it("clamps into 0..1", () => {
    const c = candidate({
      title: "zzzz",
      artistName: "qqqq",
      firstReleaseDate: "1970-01-01",
      secondaryTypes: ["Live"],
    });
    const s = scoreReleaseGroup(c, local({ artist: "Radiohead", title: "Kid A", year: 2020 }));
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThanOrEqual(1);
  });
});

describe("release shape", () => {
  const sameTitle = (primaryType: string | null) => candidate({ id: primaryType ?? "unknown", primaryType });
  const score = (primaryType: string | null, shape: Pick<LocalAlbum, "trackCount" | "durationSeconds">) =>
    scoreReleaseGroup(sameTitle(primaryType), { artist: "Some Artist", title: "Some Album", ...shape });
  const MINUTE = 60;

  it("docks a single against a three-track album running forty minutes", () => {
    const shape = { trackCount: 3, durationSeconds: 40 * MINUTE };
    expect(score("Album", shape)).toBe(1);
    expect(score("Album", shape) - score("Single", shape)).toBeGreaterThanOrEqual(0.1);
    expect(score("Album", shape) - score("EP", shape)).toBeGreaterThanOrEqual(0.1);
  });

  it("docks an album against two tracks running seven minutes", () => {
    const shape = { trackCount: 2, durationSeconds: 7 * MINUTE };
    expect(score("Single", shape)).toBe(1);
    expect(score("Single", shape) - score("Album", shape)).toBeGreaterThanOrEqual(0.1);
  });

  it("docks a single but not an EP against five short tracks", () => {
    const shape = { trackCount: 5, durationSeconds: 20 * MINUTE };
    expect(score("EP", shape)).toBe(1);
    expect(score("Album", shape)).toBe(1);
    expect(score("Single", shape)).toBeLessThan(0.9);
  });

  it("docks singles and EPs against twelve tracks", () => {
    const shape = { trackCount: 12, durationSeconds: 0 };
    expect(score("Album", shape)).toBe(1);
    expect(score("EP", shape)).toBeLessThan(0.9);
    expect(score("Single", shape)).toBeLessThan(0.9);
  });

  it("judges by track count alone when the length is unknown", () => {
    const shape = { trackCount: 2 };
    expect(score("Single", shape)).toBe(1);
    expect(score("Album", shape)).toBe(1);
  });

  it("docks nothing when the shape is unknown", () => {
    for (const primaryType of ["Single", "EP", "Album", "Broadcast", "Other", null]) {
      expect(score(primaryType, {}), String(primaryType)).toBe(1);
    }
  });

  it("never docks an unknown or catch-all release type", () => {
    const shape = { trackCount: 2, durationSeconds: 7 * MINUTE };
    expect(score(null, shape)).toBe(1);
    expect(score("Other", shape)).toBe(1);
  });
});

describe("albumShapeOf", () => {
  it("counts tracks and sums their length", () => {
    expect(albumShapeOf([{ duration: 600 }, { duration: 1800 }])).toEqual({ trackCount: 2, durationSeconds: 2400 });
  });

  it("reports the length as unknown when any track lacks one", () => {
    expect(albumShapeOf([{ duration: 600 }, { duration: null }])).toEqual({ trackCount: 2, durationSeconds: 0 });
  });

  it("reports an empty album as unknown", () => {
    expect(albumShapeOf([])).toEqual({ trackCount: 0, durationSeconds: 0 });
  });
});

describe("rankCandidates", () => {
  const query: LocalAlbum = { artist: "Some Artist", title: "Some Album" };

  it("puts the obvious right answer first", () => {
    const ranked = rankCandidates(
      [
        candidate({ id: "wrong", title: "Kid B", artistName: "Radiohead" }),
        candidate({ id: "right", title: "Kid A", artistName: "Radiohead" }),
      ],
      { artist: "Radiohead", title: "Kid A" },
    );
    expect(ranked[0]!.candidate.id).toBe("right");
  });

  it("prefers Album over Single at an equal fuzzy score", () => {
    const ranked = rankCandidates(
      [
        candidate({ id: "single", primaryType: "Single", score: 100 }),
        candidate({ id: "album", primaryType: "Album", score: 100 }),
      ],
      query,
    );
    expect(ranked[0]!.candidate.id).toBe("album");
  });

  it("falls back to MusicBrainz's own score at an equal type and fuzzy score", () => {
    const ranked = rankCandidates([candidate({ id: "low", score: 40 }), candidate({ id: "high", score: 95 })], query);
    expect(ranked[0]!.candidate.id).toBe("high");
  });

  it("keeps input order for candidates identical on every tiebreaker", () => {
    const ranked = rankCandidates(
      [candidate({ id: "first" }), candidate({ id: "second" }), candidate({ id: "third" })],
      query,
    );
    expect(ranked.map((r) => r.candidate.id)).toEqual(["first", "second", "third"]);
  });

  it("ranks a live, compilation or other secondary release the local title doesn't ask for below its plain rival", () => {
    const studio = candidate({ id: "studio", title: "Kid A", artistName: "Radiohead" });
    for (const secondaryType of ["Live", "Compilation", "Remix", "Demo", "Soundtrack", "DJ-mix", "Interview"]) {
      const other = candidate({
        id: "other",
        title: "Kid A",
        artistName: "Radiohead",
        secondaryTypes: [secondaryType],
      });
      const [top, second] = rankCandidates([other, studio], { artist: "Radiohead", title: "Kid A" });
      expect(top?.candidate.id, secondaryType).toBe("studio");
      expect(top!.score - second!.score, secondaryType).toBeGreaterThanOrEqual(0.1);
    }
  });

  it("does not dock a compilation or soundtrack with no plain rival", () => {
    for (const secondaryType of ["Compilation", "Soundtrack", "Live"]) {
      const only = candidate({ title: "Legend", artistName: "Bob Marley", secondaryTypes: [secondaryType] });
      const [top] = rankCandidates([only], { artist: "Bob Marley", title: "Legend" });
      expect(top?.score, secondaryType).toBe(1);
    }
  });

  it("does not dock a secondary type because a weaker rival lacks it", () => {
    const compilation = candidate({
      id: "hits",
      title: "Legend",
      artistName: "Bob Marley",
      secondaryTypes: ["Compilation"],
    });
    const unrelated = candidate({ id: "other", title: "Legend", artistName: "Someone Else" });
    const [top] = rankCandidates([compilation, unrelated], { artist: "Bob Marley", title: "Legend" });
    expect(top).toMatchObject({ candidate: { id: "hits" }, score: 1 });
  });

  it("returns an empty array for no candidates", () => {
    expect(rankCandidates([], { artist: "a", title: "b" })).toEqual([]);
  });
});

describe("pickClearWinner", () => {
  const rules = { minScore: 0.9, minGap: 0.1 };
  const ranked = (...entries: Array<[Partial<MbReleaseGroupCandidate>, number]>) =>
    entries.map(([over, score]) => ({ candidate: candidate(over), score }));

  it("picks a lone confident candidate", () => {
    expect(pickClearWinner(ranked([{ id: "album" }, 1]), rules)?.candidate.id).toBe("album");
  });

  it("picks an album tied with its own same-titled single", () => {
    const winner = pickClearWinner(
      ranked([{ id: "album", primaryType: "Album" }, 1], [{ id: "single", primaryType: "Single" }, 1]),
      rules,
    );
    expect(winner?.candidate.id).toBe("album");
  });

  it("refuses a near-tie between differently titled releases of different types", () => {
    expect(
      pickClearWinner(
        ranked(
          [{ id: "album", title: "Night Drive", primaryType: "Album" }, 0.95],
          [{ id: "ep", title: "Night Driver", primaryType: "EP" }, 0.9],
        ),
        rules,
      ),
    ).toBeNull();
  });

  it("refuses two tied candidates of the same type", () => {
    expect(
      pickClearWinner(ranked([{ id: "a", primaryType: "Album" }, 1], [{ id: "b", primaryType: "Album" }, 0.95]), rules),
    ).toBeNull();
  });

  it("refuses a top score under the threshold", () => {
    expect(pickClearWinner(ranked([{ id: "a" }, 0.89]), rules)).toBeNull();
  });

  it("picks a top candidate that clears the gap", () => {
    expect(pickClearWinner(ranked([{ id: "a" }, 1], [{ id: "b" }, 0.85]), rules)?.candidate.id).toBe("a");
  });

  it("returns null for no candidates", () => {
    expect(pickClearWinner([], rules)).toBeNull();
  });
});

describe("scoreBreakdown", () => {
  const MINUTE = 60;
  const localTrack = (title: string, trackNumber: number): LocalTrack => ({
    title,
    durationSeconds: 4 * MINUTE,
    trackNumber,
    discNumber: null,
  });
  const releaseTrack = (title: string, position: number): MbReleaseTrack => ({
    disc: 1,
    position,
    title,
    lengthSeconds: 4 * MINUTE,
  });
  const titles = Array.from({ length: 10 }, (_, i) => `Song ${String.fromCharCode(65 + i)}`);
  const kidA: LocalAlbum = {
    artist: "Radiohead",
    title: "Kid A",
    tracks: titles.map((t, i) => localTrack(t, i + 1)),
    trackCount: titles.length,
  };
  const releaseOf = (names: string[]) => names.map((t, i) => releaseTrack(t, i + 1));

  it("derives the score from its penalties, so the explanation always adds up", () => {
    const c = candidate({ title: "Kid A Mnesia", artistName: "Radiohed", firstReleaseDate: "2021-11-05" });
    const breakdown = scoreBreakdown(c, { ...kidA, year: 2000 }, { releaseTracks: releaseOf(titles.slice(0, 8)) });
    const shares = breakdown.penalties.reduce((sum, p) => sum + p.share, 0);
    expect(shares).toBeCloseTo(1 - breakdown.score, 10);
  });

  it("lists only what cost something, the costliest first", () => {
    const c = candidate({ title: "Kid A", artistName: "Radiohead", firstReleaseDate: "1990-01-01" });
    const breakdown = scoreBreakdown(c, { ...kidA, title: "Kid B", year: 2000 }, {});
    expect(breakdown.penalties.map((p) => p.key)).toEqual(["year", "album"]);
    expect(breakdown.penalties[0]!.share).toBeGreaterThan(breakdown.penalties[1]!.share);
  });

  it("scores the same as without tracks when no tracklist is known", () => {
    const c = candidate({ title: "Kid A", artistName: "Radiohead" });
    expect(scoreBreakdown(c, kidA, {}).score).toBe(scoreReleaseGroup(c, kidA));
    expect(scoreBreakdown(c, kidA, {}).tracks).toBeNull();
  });

  it("is 100% for the right tracklist and docks missing and extra tracks", () => {
    const c = candidate({ title: "Kid A", artistName: "Radiohead" });
    expect(scoreBreakdown(c, kidA, { releaseTracks: releaseOf(titles) }).score).toBe(1);

    const deluxe = scoreBreakdown(c, kidA, { releaseTracks: releaseOf([...titles, "Bonus 1", "Bonus 2"]) });
    expect(deluxe.score).toBeLessThan(1);
    expect(deluxe.penalties.map((p) => p.key)).toEqual(["missingTracks"]);
    expect(deluxe.tracks?.missing.map((t) => t.title)).toEqual(["Bonus 1", "Bonus 2"]);

    const short = scoreBreakdown(c, kidA, { releaseTracks: releaseOf(titles.slice(0, 9)) });
    expect(short.penalties.map((p) => p.key)).toEqual(["extraTracks"]);
  });

  it("sinks a longer release that holds the album once its tracks are compared", () => {
    const mnesia = candidate({ title: "Kid A Mnesia", artistName: "Radiohead" });
    const amnesiac = Array.from({ length: 24 }, (_, i) => `Other ${i}`);
    expect(scoreBreakdown(mnesia, kidA, { releaseTracks: releaseOf([...titles, ...amnesiac]) }).score).toBeLessThan(
      0.6,
    );
  });

  it("counts differing tracks as one tracks penalty and keeps each pair's changes", () => {
    const c = candidate({ title: "Kid A", artistName: "Radiohead" });
    const renamed = [...titles.slice(0, 9), "Something Else Entirely"];
    const breakdown = scoreBreakdown(c, kidA, { releaseTracks: releaseOf(renamed) });
    expect(breakdown.penalties.map((p) => p.key)).toEqual(["tracks"]);
    expect(breakdown.tracks?.pairs.filter((p) => p.changes.length > 0).map((p) => p.release.title)).toEqual([
      "Something Else Entirely",
    ]);
  });
});

describe("rankCandidates with tracklists", () => {
  it("ranks the edition whose tracks match above a same-named one whose tracks don't", () => {
    const local: LocalAlbum = {
      artist: "Some Artist",
      title: "Some Album",
      tracks: [
        { title: "One", durationSeconds: 200, trackNumber: 1, discNumber: null },
        { title: "Two", durationSeconds: 200, trackNumber: 2, discNumber: null },
      ],
    };
    const track = (title: string, position: number): MbReleaseTrack => ({
      disc: 1,
      position,
      title,
      lengthSeconds: 200,
    });
    const ranked = rankCandidates(
      [candidate({ id: "other", score: 100 }), candidate({ id: "right", score: 50 })],
      local,
      new Map([
        ["other", [track("Three", 1), track("Four", 2), track("Five", 3)]],
        ["right", [track("One", 1), track("Two", 2)]],
      ]),
    );
    expect(ranked.map((r) => r.candidate.id)).toEqual(["right", "other"]);
    expect(ranked[0]!.breakdown.tracks).not.toBeNull();
  });

  it("names the docked secondary type in the breakdown", () => {
    const studio = candidate({ id: "studio", title: "Kid A", artistName: "Radiohead" });
    const live = candidate({ id: "live", title: "Kid A", artistName: "Radiohead", secondaryTypes: ["Live"] });
    const ranked = rankCandidates([live, studio], { artist: "Radiohead", title: "Kid A" });
    expect(ranked[1]!.breakdown.penalties).toEqual([
      expect.objectContaining({ key: "secondaryType", types: ["Live"] }),
    ]);
  });
});
