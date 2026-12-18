import {
  combineGenres,
  lookupRelease,
  lookupReleaseGroup,
  type MbGenre,
  type MbReleaseDetail,
  type MbReleaseGroupCandidate,
  type MbReleaseGroupDetail,
  type MbReleaseSummary,
  type MbReleaseTrack,
  MusicBrainzError,
  searchReleaseGroups,
} from "../../../clients/musicbrainz";
import { errorMessage } from "../../../lib/errorMessage";
import { stripTrailingBrackets } from "../../../lib/matchText";
import {
  type LocalAlbum,
  type MatchBreakdown,
  namesMatchAtLeast,
  pickClearWinner,
  type RankedCandidate,
  rankCandidates,
} from "./fuzzyMatch";
import type { LocalTrack } from "./trackComparison";

export type AutoDecision = "auto_confirmed" | "not_found" | "ambiguous" | "needs_review" | "error";

export interface AutoIdentifyResult {
  decision: AutoDecision;
  score: number;
  top: MbReleaseGroupCandidate | null;
  detail: MbReleaseGroupDetail | null;
  release: MbReleaseDetail | null;
  combinedGenres: MbGenre[];
  combinedTags: MbGenre[];
  error: string | null;
}

export const AUTO_CONFIRM_THRESHOLD = 0.9;
export const MIN_SCORE_GAP = 0.1;
// Artist and title must each reach this alone to be auto-confirmed, whatever the score says.
export const AUTO_CONFIRM_NAME_FLOOR = 0.75;
/** Releases of a group looked up while each one's own track count contradicts the group's list. */
const MAX_RELEASES_TRIED = 3;
/** Under this name score no tracklist is worth its MusicBrainz requests. */
const TRACK_CHECK_MIN_SCORE = 0.7;
/** Candidates whose tracks automatic identify compares; each costs two MusicBrainz requests. */
const AUTO_TRACK_CHECKS = 2;
/** Candidates whose tracks the Identify dialog compares, one after another. */
export const DIALOG_TRACK_CHECKS = 4;
/** Under this name score the dialog lists a candidate only on request, and never compares its tracks. */
export const DIALOG_MIN_SCORE = 0.5;
/** Under this name score the dialog compares no tracks: the match is too weak for them to be worth their requests. */
export const DIALOG_COMPARE_MIN_SCORE = 0.75;
/** The dialog compares tracks only of candidates this close to the best name score, which a worse one can't overtake. */
export const DIALOG_COMPARE_WINDOW = 0.15;

/** No release group and no confirmation yet: automatic identify should try, on every chance it gets. */
export function isAlbumUnidentified(
  identity: { mb_release_group_id: string | null; confirmed_at: number | null } | null,
): boolean {
  return identity === null || (identity.mb_release_group_id === null && identity.confirmed_at === null);
}

// MusicBrainz doesn't know the id (stale, merged or malformed tag); anything else is a failed lookup, not an answer.
function isUnknownId(e: unknown): boolean {
  return e instanceof MusicBrainzError && (e.status === 404 || e.status === 400);
}

export interface TaggedRelease {
  release: MbReleaseDetail;
  detail: MbReleaseGroupDetail;
}

/** The release the files are tagged with and its group; `null` when MusicBrainz doesn't know it. */
export async function lookupTaggedRelease(releaseMbid: string): Promise<TaggedRelease | null> {
  try {
    const release = await lookupRelease(releaseMbid);
    if (!release.releaseGroupId) return null;
    return { release, detail: await lookupReleaseGroup(release.releaseGroupId) };
  } catch (e) {
    if (isUnknownId(e)) return null;
    throw e;
  }
}

function trackCountDiff(release: { trackCount: number | null }, trackCount: number): number {
  // Unknown on either side can't tell editions apart, so it counts as a fit.
  if (trackCount <= 0 || !release.trackCount) return 0;
  return Math.abs(release.trackCount - trackCount);
}

/** The first release within one track of the local count, else the closest; `null` for none. */
export function pickClosestRelease(releases: MbReleaseDetail[], trackCount: number): MbReleaseDetail | null {
  let closest: MbReleaseDetail | null = null;
  for (const release of releases) {
    if (trackCountDiff(release, trackCount) <= 1) return release;
    if (closest === null || trackCountDiff(release, trackCount) < trackCountDiff(closest, trackCount)) {
      closest = release;
    }
  }
  return closest;
}

/** The group's releases, dated one first, then every fitting one in that order, then the rest closest first. */
function releasesByFit(releases: MbReleaseSummary[], trackCount: number): MbReleaseSummary[] {
  const dated = releases.find((r) => r.date);
  const ordered = dated ? [dated, ...releases.filter((r) => r !== dated)] : releases;
  const misfit = (release: MbReleaseSummary) => {
    const diff = trackCountDiff(release, trackCount);
    return diff <= 1 ? 0 : diff;
  };
  return [...ordered].sort((a, b) => misfit(a) - misfit(b));
}

/** A release group and its release closest to the local track count, picked from the group's listed track counts.
 *  Only an unknown release is skipped: any other failure rejects, so a busy server never yields a group-only match. */
export async function resolveReleaseGroup(
  releaseGroupId: string,
  trackCount: number,
): Promise<{ detail: MbReleaseGroupDetail; release: MbReleaseDetail | null }> {
  const detail = await lookupReleaseGroup(releaseGroupId);
  const tried: MbReleaseDetail[] = [];
  for (const listed of releasesByFit(detail.releases, trackCount).slice(0, MAX_RELEASES_TRIED)) {
    try {
      const release = await lookupRelease(listed.id);
      tried.push(release);
      // A listed count the lookup confirms means no other release fits better.
      if (trackCountDiff(release, trackCount) <= 1 || release.trackCount === listed.trackCount) break;
    } catch (e) {
      if (!isUnknownId(e)) throw e;
    }
  }
  return { detail, release: pickClosestRelease(tried, trackCount) };
}

/**
 * MusicBrainz search ranked against the local album, shared by album open and Identify. Mix/edition
 * suffixes ("BRAT (Dolby Atmos Mix)") can hide the plain release, so a top score under `confidentScore`
 * searches without them too.
 */
export async function searchRankedReleaseGroups(local: LocalAlbum, confidentScore: number): Promise<RankedCandidate[]> {
  const candidates = await searchReleaseGroups(local.artist, local.title, local.year ?? null);
  const ranked = rankCandidates(candidates, local);
  const stripped = stripTrailingBrackets(local.title);
  if (!stripped || (ranked[0]?.score ?? 0) >= confidentScore) return ranked;
  const seen = new Set(candidates.map((c) => c.id));
  const strippedCandidates = await searchReleaseGroups(local.artist, stripped, local.year ?? null);
  return rankCandidates(candidates.concat(strippedCandidates.filter((c) => !seen.has(c.id))), local);
}

export interface AlbumCandidate {
  candidate: MbReleaseGroupCandidate;
  score: number;
  /** What the score cost; `null` for the tagged release, taken as it is. */
  breakdown: MatchBreakdown | null;
  /** Set for the release the files are tagged with, already looked up, so confirming it asks MusicBrainz nothing more. */
  tagged: TaggedRelease | null;
}

function taggedCandidate(tagged: TaggedRelease): AlbumCandidate {
  const { detail } = tagged;
  return {
    candidate: {
      id: detail.id,
      title: detail.title,
      firstReleaseDate: detail.firstReleaseDate,
      primaryType: detail.primaryType,
      secondaryTypes: [],
      artistName: detail.artistName,
      artistMbid: detail.artistMbid,
      score: null,
    },
    score: 1,
    breakdown: null,
    tagged,
  };
}

/** The Identify dialog's one list: the tagged release first (when MusicBrainz knows it), then the ranked search without it. */
export async function listAlbumCandidates(
  local: LocalAlbum,
  taggedReleaseMbid: string | null,
): Promise<AlbumCandidate[]> {
  const tagged = taggedReleaseMbid ? await lookupTaggedRelease(taggedReleaseMbid) : null;
  const ranked = await searchRankedReleaseGroups(local, AUTO_CONFIRM_THRESHOLD);
  const searched = ranked
    .filter((r) => r.candidate.id !== tagged?.detail.id)
    .map((r): AlbumCandidate => ({ candidate: r.candidate, score: r.score, breakdown: r.breakdown, tagged: null }));
  return tagged ? [taggedCandidate(tagged), ...searched] : searched;
}

export interface ResolvedGroup {
  detail: MbReleaseGroupDetail;
  release: MbReleaseDetail | null;
}

/** Each resolved group's tracklist by group id, leaving out groups whose release MusicBrainz lists no tracks for. */
export function tracklistsOf(
  resolved: ReadonlyMap<string, ResolvedGroup>,
): ReadonlyMap<string, readonly MbReleaseTrack[]> {
  const tracklists = new Map<string, readonly MbReleaseTrack[]>();
  for (const [id, { release }] of resolved) if (release?.tracks) tracklists.set(id, release.tracks);
  return tracklists;
}

/** The top candidates' groups and releases, read one at a time to compare tracks; rejects when one can't be read. */
async function resolveTopGroups(
  ranked: RankedCandidate[],
  { tracks = [], trackCount = 0 }: LocalAlbum,
): Promise<Map<string, ResolvedGroup>> {
  const resolved = new Map<string, ResolvedGroup>();
  if (tracks.length === 0 || (ranked[0]?.score ?? 0) < TRACK_CHECK_MIN_SCORE) return resolved;
  for (const { candidate } of ranked.slice(0, AUTO_TRACK_CHECKS)) {
    resolved.set(candidate.id, await resolveReleaseGroup(candidate.id, trackCount));
  }
  return resolved;
}

export function autoIdentifyFailure(e: unknown): AutoIdentifyResult {
  return {
    decision: "error",
    score: 0,
    top: null,
    detail: null,
    release: null,
    combinedGenres: [],
    combinedTags: [],
    error: errorMessage(e),
  };
}

export async function autoIdentifyAlbum({
  artist,
  album,
  trackCount = 0,
  durationSeconds = 0,
  year = null,
  readConfirmedArtistMbid = async () => null,
  taggedReleaseMbid = null,
  tracks = [],
}: {
  artist: string;
  album: string;
  trackCount?: number;
  /** Total local length, tells an album from its same-titled single. */
  durationSeconds?: number;
  /** Known local release year, disambiguates same-titled releases from different years. */
  year?: number | null;
  /** MBID already confirmed for this artist elsewhere, disambiguates same-titled releases by different artists.
   *  Read only when the album needs a search. */
  readConfirmedArtistMbid?: () => Promise<string | null>;
  /** MusicBrainz release from the files' tags, taken over any search. */
  taggedReleaseMbid?: string | null;
  /** The album's tracks, compared with the best candidates' tracklists. */
  tracks?: readonly LocalTrack[];
}): Promise<AutoIdentifyResult> {
  try {
    const tagged = taggedReleaseMbid ? await lookupTaggedRelease(taggedReleaseMbid) : null;
    if (tagged) {
      return {
        decision: "auto_confirmed",
        score: 1,
        top: null,
        detail: tagged.detail,
        release: tagged.release,
        combinedGenres: combineGenres(tagged.detail.genres, tagged.release.genres),
        combinedTags: combineGenres(tagged.detail.tags, tagged.release.tags),
        error: null,
      };
    }

    const confirmedArtistMbid = await readConfirmedArtistMbid();
    const local: LocalAlbum = { artist, title: album, year, confirmedArtistMbid, trackCount, durationSeconds, tracks };
    const byName = await searchRankedReleaseGroups(local, AUTO_CONFIRM_THRESHOLD);
    const resolved = await resolveTopGroups(byName, local);
    const ranked =
      resolved.size > 0
        ? rankCandidates(
            byName.map((r) => r.candidate),
            local,
            tracklistsOf(resolved),
          )
        : byName;

    const top = ranked[0];
    if (!top) {
      return {
        decision: "not_found",
        score: 0,
        top: null,
        detail: null,
        release: null,
        combinedGenres: [],
        combinedTags: [],
        error: null,
      };
    }

    const clearWinner = pickClearWinner(ranked, { minScore: AUTO_CONFIRM_THRESHOLD, minGap: MIN_SCORE_GAP });
    const winner =
      clearWinner && namesMatchAtLeast(clearWinner.candidate, local, AUTO_CONFIRM_NAME_FLOOR) ? clearWinner : null;
    // Once tracks were compared, a candidate whose tracks weren't has not earned a match by name alone.
    if (!winner || (resolved.size > 0 && !resolved.has(winner.candidate.id))) {
      return {
        decision: clearWinner || top.score < AUTO_CONFIRM_THRESHOLD ? "needs_review" : "ambiguous",
        score: top.score,
        top: top.candidate,
        detail: null,
        release: null,
        combinedGenres: [],
        combinedTags: [],
        error: null,
      };
    }

    const { detail: rgDetail, release: releaseDetail } =
      resolved.get(top.candidate.id) ?? (await resolveReleaseGroup(top.candidate.id, trackCount));

    const combinedGenres = combineGenres(rgDetail.genres, releaseDetail?.genres ?? []);
    const combinedTags = combineGenres(rgDetail.tags, releaseDetail?.tags ?? []);

    // Title similarity can't distinguish a same-titled deluxe/live edition;
    // downgrade to manual review if no tried release's track count matches.
    if (trackCount > 0 && releaseDetail?.trackCount && Math.abs(releaseDetail.trackCount - trackCount) > 1) {
      return {
        decision: "needs_review",
        score: top.score,
        top: top.candidate,
        detail: rgDetail,
        release: releaseDetail,
        combinedGenres,
        combinedTags,
        error: null,
      };
    }

    return {
      decision: "auto_confirmed",
      score: top.score,
      top: top.candidate,
      detail: rgDetail,
      release: releaseDetail,
      combinedGenres,
      combinedTags,
      error: null,
    };
  } catch (e) {
    return autoIdentifyFailure(e);
  }
}
