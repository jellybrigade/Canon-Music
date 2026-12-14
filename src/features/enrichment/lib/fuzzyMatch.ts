import type { MbReleaseGroupCandidate, MbReleaseTrack } from "../../../clients/musicbrainz";
import { normalizeForMatch, stripDiacritics } from "../../../lib/matchText";
import { parseNumberOr } from "../../../lib/numberSetting";
import { containsWholeWords, similarity, titleSimilarity } from "./titleSimilarity";
import { compareTracks, type LocalTrack, type TrackComparison } from "./trackComparison";

// "Eno" inside "Brian Eno", "Queen" inside "Queen + Adam Lambert": strong, not certain.
const ARTIST_CONTAINMENT_SCORE = 0.9;

/** Artist similarity: exact credited members score 1 ("Filow & Ski Aggu" vs "Filow"), a whole-word name inside the credit less. */
function artistSimilarity(credit: string, query: string): number {
  const nc = normalizeForMatch(credit);
  const nq = normalizeForMatch(query);
  if (!nc || !nq) return 0;
  const splitRe = /\s*[&,+]\s*|\s+(?:feat|ft|featuring|vs|and|x)\.?\s+/i;
  let best = similarity(credit, query);
  for (const creditPart of credit.split(splitRe)) {
    for (const queryPart of query.split(splitRe)) {
      best = Math.max(best, similarity(creditPart, queryPart));
    }
  }
  const shorter = nq.length <= nc.length ? nq : nc;
  const longer = nq.length <= nc.length ? nc : nq;
  if (containsWholeWords(longer, shorter)) best = Math.max(best, ARTIST_CONTAINMENT_SCORE);
  return best;
}

/** Extract a 4-digit year from an MB date string ("2023-05-12" → 2023). */
function extractYear(date: string | null): number | null {
  return parseNumberOr(date?.match(/^\d{4}/)?.[0], null);
}

/** What is known locally about the album being identified. */
export interface LocalAlbum {
  artist: string;
  title: string;
  /** Local release year, disambiguates same-titled releases from different years. */
  year?: number | null;
  /** MBID already confirmed for this artist elsewhere, replaces the artist-name comparison. */
  confirmedArtistMbid?: string | null;
  /** Zero or absent while unknown. */
  trackCount?: number;
  /** Total length; zero or absent while unknown. */
  durationSeconds?: number;
  /** The album's tracks, compared with a release's tracklist when one is known. */
  tracks?: readonly LocalTrack[];
}

export type AlbumShape = Required<Pick<LocalAlbum, "trackCount" | "durationSeconds">>;

/** Track count and total length; the length is unknown (zero) if any track lacks one, a partial sum would read short. */
export function albumShapeOf(tracks: ReadonlyArray<{ duration: number | null }>): AlbumShape {
  const isLengthKnown = tracks.every((t) => t.duration !== null && t.duration > 0);
  return {
    trackCount: tracks.length,
    durationSeconds: isLengthKnown ? tracks.reduce((sum, t) => sum + (t.duration ?? 0), 0) : 0,
  };
}

// A secondary type the local title doesn't name marks a different release of the same music (a live
// recording, a best-of, a soundtrack); types without a hint are never named.
const SECONDARY_TYPE_HINTS: Record<string, RegExp> = {
  Live: /\blive\b/,
  Compilation: /\b(greatest hits|best of|hits|collection|anthology|essentials?|singles|retrospective)\b/,
  Remix: /\b(remix(es|ed)?|rmx)\b/,
  Demo: /\bdemos?\b/,
  Soundtrack: /\b(soundtrack|ost|score|motion picture)\b/,
  "DJ-mix": /\b(dj[- ]?mix|mixed by|continuous mix)\b/,
  "Mixtape/Street": /\bmixtape\b/,
};
// Local titles naming these describe a different recording than a release without the type.
const DISTINCT_VERSION_TYPES = ["Live", "Remix", "Demo"];
function foldCase(s: string): string {
  return stripDiacritics(s).toLowerCase();
}

function unaskedTypes(secondaryTypes: string[], localTitle: string): string[] {
  const title = foldCase(localTitle);
  return secondaryTypes.filter((type) => !SECONDARY_TYPE_HINTS[type]?.test(title));
}

// Only words the local title adds to the release's own count: "Kid A (Live)" asks for a live
// recording, "Live Through This" is just the album's name.
function missingVersions(c: MbReleaseGroupCandidate, localTitle: string): string[] {
  const releaseWords = new Set(foldCase(c.title).split(/\W+/));
  const addedWords = foldCase(localTitle)
    .split(/\W+/)
    .filter((word) => word !== "" && !releaseWords.has(word))
    .join(" ");
  return DISTINCT_VERSION_TYPES.filter(
    (type) => SECONDARY_TYPE_HINTS[type]?.test(addedWords) === true && !c.secondaryTypes.includes(type),
  );
}

// Store conventions (Apple, Spotify): singles run 1-3 tracks and EPs up to 6, both under 30 minutes.
const SINGLE_MAX_TRACKS = 3;
const EP_MAX_TRACKS = 6;
const SHORT_RELEASE_MAX_SECONDS = 30 * 60;
// Two or three tracks under this long are a single, not an album.
const SINGLE_SHAPED_MAX_SECONDS = 15 * 60;

/** Whether a release type fits the local track count and length; unknown shapes and catch-all types always fit. */
function fitsShape(primaryType: string | null, { trackCount = 0, durationSeconds = 0 }: LocalAlbum): boolean {
  if (trackCount <= 0) return true;
  // An unknown length (0) passes as short.
  const isShort = durationSeconds < SHORT_RELEASE_MAX_SECONDS;
  switch (primaryType) {
    case "Single":
      return trackCount <= SINGLE_MAX_TRACKS && isShort;
    case "EP":
      return trackCount <= EP_MAX_TRACKS && isShort;
    case "Album":
      return !(trackCount <= SINGLE_MAX_TRACKS && durationSeconds > 0 && durationSeconds < SINGLE_SHAPED_MAX_SECONDS);
    default:
      return true;
  }
}

export type PenaltyKey =
  | "artist"
  | "album"
  | "year"
  | "version"
  | "releaseType"
  | "secondaryType"
  | "tracks"
  | "missingTracks"
  | "extraTracks";

export interface Penalty {
  key: PenaltyKey;
  /** This penalty's part of the score's distance from 100%: all shares add up to `1 - score`. */
  share: number;
  /** The live/remix/demo versions or secondary types behind a `version` or `secondaryType` penalty. */
  types?: string[];
}

export interface MatchBreakdown {
  /** 0 to 1. */
  score: number;
  /** Only penalties that cost something, the costliest first. */
  penalties: Penalty[];
  /** `null` when no tracklist was compared. */
  tracks: TrackComparison | null;
}

// Weighted checks; Canon's own checks (live/remix, release type, secondary type) count only when they find something.
const WEIGHTS = {
  artist: 3,
  album: 3,
  year: 1,
  version: 1,
  releaseType: 2,
  secondaryType: 1,
  tracks: 2,
  missingTracks: 0.9,
  extraTracks: 0.6,
} as const satisfies Record<PenaltyKey, number>;

interface Entry {
  key: PenaltyKey;
  /** 0 to 1 before weighting. */
  cost: number;
  types?: string[];
}

/** Weighted distance: costs over the weights of every check made, so unchecked parts weigh nothing. */
function breakdownOf(entries: Entry[], tracks: TrackComparison | null): MatchBreakdown {
  const maxWeight = entries.reduce((sum, e) => sum + WEIGHTS[e.key], 0);
  const byKey = new Map<PenaltyKey, Penalty>();
  for (const { key, cost, types } of entries) {
    if (cost <= 0) continue;
    const penalty = byKey.get(key) ?? { key, share: 0, ...(types ? { types } : {}) };
    penalty.share += (cost * WEIGHTS[key]) / maxWeight;
    byKey.set(key, penalty);
  }
  const penalties = [...byKey.values()].sort((a, b) => b.share - a.share);
  const distance = penalties.reduce((sum, p) => sum + p.share, 0);
  return { score: Math.max(0, Math.min(1, 1 - distance)), penalties, tracks };
}

// A near-exact title is very likely the same release under a reissue, whose year the local tag often
// carries instead of MusicBrainz's first release date, so a year gap then costs nothing.
const REISSUE_TITLE_SCORE = 0.9;

function yearEntry(c: MbReleaseGroupCandidate, local: LocalAlbum, titleScore: number): Entry[] {
  const candidateYear = extractYear(c.firstReleaseDate);
  if (!local.year || !candidateYear) return [];
  const isFar = Math.abs(candidateYear - local.year) > 1 && titleScore < REISSUE_TITLE_SCORE;
  return [{ key: "year", cost: isFar ? 1 : 0 }];
}

function trackEntries(tracks: TrackComparison): Entry[] {
  return [
    ...tracks.pairs.map((pair): Entry => ({ key: "tracks", cost: pair.distance })),
    ...tracks.missing.map((): Entry => ({ key: "missingTracks", cost: 1 })),
    ...tracks.extra.map((): Entry => ({ key: "extraTracks", cost: 1 })),
  ];
}

function compareWithRelease(local: LocalAlbum, releaseTracks: readonly MbReleaseTrack[] | undefined) {
  return releaseTracks && releaseTracks.length > 0 && local.tracks && local.tracks.length > 0
    ? compareTracks(local.tracks, releaseTracks)
    : null;
}

function artistScoreOf(c: MbReleaseGroupCandidate, local: LocalAlbum): number {
  return local.confirmedArtistMbid && c.artistMbid === local.confirmedArtistMbid
    ? 1
    : artistSimilarity(c.artistName, local.artist);
}

/** Whether artist and title each match on their own: a long identical tracklist can outweigh both in the score. */
export function namesMatchAtLeast(c: MbReleaseGroupCandidate, local: LocalAlbum, floor: number): boolean {
  return artistScoreOf(c, local) >= floor && titleSimilarity(local.title, c.title) >= floor;
}

function entriesFor(c: MbReleaseGroupCandidate, local: LocalAlbum, tracks: TrackComparison | null): Entry[] {
  const artistScore = artistScoreOf(c, local);
  const titleScore = titleSimilarity(local.title, c.title);
  const versions = missingVersions(c, local.title);
  return [
    { key: "artist", cost: 1 - artistScore },
    { key: "album", cost: 1 - titleScore },
    ...yearEntry(c, local, titleScore),
    ...versions.map((): Entry => ({ key: "version", cost: 1, types: versions })),
    ...(fitsShape(c.primaryType, local) ? [] : [{ key: "releaseType", cost: 1 } satisfies Entry]),
    ...(tracks ? trackEntries(tracks) : []),
  ];
}

interface Docked {
  /** How many of `types` to dock. */
  count: number;
  types: string[];
}

function breakdownFor(
  c: MbReleaseGroupCandidate,
  local: LocalAlbum,
  tracks: TrackComparison | null,
  docked: Docked | null,
): MatchBreakdown {
  const dockedEntries = docked
    ? Array.from({ length: docked.count }, (): Entry => ({ key: "secondaryType", cost: 1, types: docked.types }))
    : [];
  return breakdownOf([...entriesFor(c, local, tracks), ...dockedEntries], tracks);
}

/** The candidate's score and what cost it, tracks included given the tracklist of the release it would be saved
 *  with. Secondary types are docked only by `rankCandidates`, which sees the rivals. */
export function scoreBreakdown(
  c: MbReleaseGroupCandidate,
  local: LocalAlbum,
  { releaseTracks }: { releaseTracks?: readonly MbReleaseTrack[] },
): MatchBreakdown {
  return breakdownFor(c, local, compareWithRelease(local, releaseTracks), null);
}

/** The match score without a tracklist or rivals; see `scoreBreakdown`. */
export function scoreReleaseGroup(c: MbReleaseGroupCandidate, local: LocalAlbum): number {
  return scoreBreakdown(c, local, {}).score;
}

export interface RankedCandidate {
  candidate: MbReleaseGroupCandidate;
  score: number;
  breakdown: MatchBreakdown;
}

const TYPE_RANK: Record<string, number> = { Album: 3, Other: 2, Broadcast: 2, EP: 1, Single: 0 };
const SCORE_TIE = 0.001;

/**
 * Sort candidates descending by score, comparing tracks where `releaseTracks` holds the candidate's tracklist;
 * prefer Album type and MB score as tiebreakers. A secondary type the local title doesn't name is docked only
 * below a rival scoring as well without it: a lone compilation or soundtrack may be exactly what the library holds.
 */
export function rankCandidates(
  cands: MbReleaseGroupCandidate[],
  local: LocalAlbum,
  releaseTracks: ReadonlyMap<string, readonly MbReleaseTrack[]> = new Map(),
): RankedCandidate[] {
  const scored = cands.map((c) => {
    const tracks = compareWithRelease(local, releaseTracks.get(c.id));
    return {
      candidate: c,
      tracks,
      base: breakdownFor(c, local, tracks, null),
      unasked: unaskedTypes(c.secondaryTypes, local.title),
    };
  });
  return scored
    .map(({ candidate, tracks, base, unasked }) => {
      const fewestUnasked = Math.min(
        unasked.length,
        ...scored.filter((rival) => rival.base.score >= base.score - SCORE_TIE).map((rival) => rival.unasked.length),
      );
      const docked = unasked.length - fewestUnasked;
      const breakdown = docked > 0 ? breakdownFor(candidate, local, tracks, { count: docked, types: unasked }) : base;
      return { candidate, score: breakdown.score, breakdown };
    })
    .sort((a, b) => {
      if (Math.abs(b.score - a.score) > SCORE_TIE) return b.score - a.score;
      // Same fuzzy score, prefer Album over Single, then MB's own relevance score
      const typeA = TYPE_RANK[a.candidate.primaryType ?? ""] ?? 1;
      const typeB = TYPE_RANK[b.candidate.primaryType ?? ""] ?? 1;
      if (typeB !== typeA) return typeB - typeA;
      return (b.candidate.score ?? 0) - (a.candidate.score ?? 0);
    });
}

/**
 * The top candidate if it clears `minScore` and beats the runner-up by `minGap`, or shares its title
 * while outranking it by type: an album and its same-titled lead single score identically.
 */
export function pickClearWinner<Ranked extends Pick<RankedCandidate, "candidate" | "score">>(
  ranked: Ranked[],
  { minScore, minGap }: { minScore: number; minGap: number },
): Ranked | null {
  const [top, second] = ranked;
  if (!top || top.score < minScore) return null;
  if (!second || top.score - second.score >= minGap) return top;
  const typeRank = (r: Ranked) => TYPE_RANK[r.candidate.primaryType ?? ""] ?? 1;
  const isSameTitle = normalizeForMatch(top.candidate.title) === normalizeForMatch(second.candidate.title);
  return isSameTitle && typeRank(top) > typeRank(second) ? top : null;
}
