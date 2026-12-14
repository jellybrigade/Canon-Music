import type { MbReleaseTrack } from "../../../clients/musicbrainz";
import { normalizeForMatch } from "../../../lib/matchText";
import { titleSimilarity } from "./titleSimilarity";
import { assignMinCost } from "./trackAssignment";

/** One of the album's own tracks, as the server lists it. */
export interface LocalTrack {
  title: string;
  durationSeconds: number | null;
  trackNumber: number | null;
  discNumber: number | null;
}

export type TrackChange = "title" | "length" | "number" | "disc";

export interface TrackPair {
  local: LocalTrack;
  release: MbReleaseTrack;
  /** 0 (same track) to 1. */
  distance: number;
  changes: TrackChange[];
}

export interface TrackComparison {
  /** In release order. */
  pairs: TrackPair[];
  /** Release tracks no local track pairs with. */
  missing: MbReleaseTrack[];
  /** Local tracks no release track pairs with. */
  extra: LocalTrack[];
}

// Per-track weights; a part one side doesn't know is left out, not counted as a difference.
const TITLE_WEIGHT = 3;
const LENGTH_WEIGHT = 2;
const NUMBER_WEIGHT = 1;
const DISC_WEIGHT = 1;
/** Seconds of length difference that cost nothing, then the span over which it grows to a full difference. */
export const LENGTH_GRACE_SECONDS = 10;
const LENGTH_SPAN_SECONDS = 30;

interface TrackParts {
  title: number;
  length: number | null;
  number: number | null;
  disc: number | null;
}

function isKnown(value: number | null): value is number {
  return value !== null && value > 0;
}

function trackParts(local: LocalTrack, release: MbReleaseTrack, releaseIndex: number | null): TrackParts {
  const lengthDiff =
    isKnown(local.durationSeconds) && isKnown(release.lengthSeconds)
      ? Math.abs(local.durationSeconds - release.lengthSeconds)
      : null;
  return {
    title: 1 - titleSimilarity(local.title, release.title),
    length:
      lengthDiff === null ? null : Math.min(1, Math.max(0, (lengthDiff - LENGTH_GRACE_SECONDS) / LENGTH_SPAN_SECONDS)),
    // A number counted across discs ("13" for disc 2's first) is as right as the disc's own.
    number: isKnown(local.trackNumber)
      ? local.trackNumber === release.position || local.trackNumber === releaseIndex
        ? 0
        : 1
      : null,
    disc: isKnown(local.discNumber) ? (local.discNumber === release.disc ? 0 : 1) : null,
  };
}

function distanceOf(parts: TrackParts): number {
  const weighted: Array<[number | null, number]> = [
    [parts.title, TITLE_WEIGHT],
    [parts.length, LENGTH_WEIGHT],
    [parts.number, NUMBER_WEIGHT],
    [parts.disc, DISC_WEIGHT],
  ];
  let cost = 0;
  let max = 0;
  for (const [part, weight] of weighted) {
    if (part === null) continue;
    cost += part * weight;
    max += weight;
  }
  return max === 0 ? 0 : cost / max;
}

/** How different two tracks are, 0 to 1; `releaseIndex` is the release track's place across all discs, from 1. */
export function trackDistance(local: LocalTrack, release: MbReleaseTrack, releaseIndex: number | null = null): number {
  return distanceOf(trackParts(local, release, releaseIndex));
}

function changesOf(local: LocalTrack, release: MbReleaseTrack, parts: TrackParts): TrackChange[] {
  const changes: TrackChange[] = [];
  if (normalizeForMatch(local.title) !== normalizeForMatch(release.title)) changes.push("title");
  if (parts.length !== null && parts.length > 0) changes.push("length");
  if (parts.number === 1) changes.push("number");
  if (parts.disc === 1) changes.push("disc");
  return changes;
}

/** Pairs local tracks with a release's by the cheapest total distance, whatever their order. */
export function compareTracks(local: readonly LocalTrack[], release: readonly MbReleaseTrack[]): TrackComparison {
  const parts = local.map((l) => release.map((r, i) => trackParts(l, r, i + 1)));
  const assignment = assignMinCost(parts.map((row) => row.map(distanceOf)));
  const pairedLocal = new Set(assignment.map(([l]) => l));
  const pairedRelease = new Set(assignment.map(([, r]) => r));
  const pairs = assignment
    .flatMap(([l, r]): Array<[number, TrackPair]> => {
      const localTrack = local[l];
      const releaseTrack = release[r];
      const pairParts = parts[l]?.[r];
      if (!localTrack || !releaseTrack || !pairParts) return [];
      const changes = changesOf(localTrack, releaseTrack, pairParts);
      return [[r, { local: localTrack, release: releaseTrack, distance: distanceOf(pairParts), changes }]];
    })
    .sort((a, b) => a[0] - b[0])
    .map(([, pair]) => pair);
  return {
    pairs,
    missing: release.filter((_, i) => !pairedRelease.has(i)),
    extra: local.filter((_, i) => !pairedLocal.has(i)),
  };
}
