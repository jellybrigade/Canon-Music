import type { MbReleaseGroupCandidate, MbReleaseTrack } from "../../../clients/musicbrainz";
import { plural } from "../../../lib/plural";
import { formatDuration } from "../../../lib/trackCells";
import type { TrackCheck } from "../hooks/useTrackCheckedCandidates";
import type { LocalAlbum, MatchBreakdown, Penalty } from "../lib/fuzzyMatch";
import { formatShare, penaltyLabel } from "../lib/matchReasons";
import type { LocalTrack } from "../lib/trackComparison";
import "./MatchBreakdownPanel.css";

interface MatchBreakdownPanelProps {
  id: string;
  candidate: MbReleaseGroupCandidate;
  breakdown: MatchBreakdown;
  local: LocalAlbum;
  trackCheck: TrackCheck;
  onRetryTracks: () => void;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function lengthOf(seconds: number | null): string {
  return seconds && seconds > 0 ? ` (${formatDuration(seconds)})` : "";
}

function releaseTrackText(track: MbReleaseTrack): string {
  return `${track.disc > 1 ? `${track.disc}-` : ""}${track.position}. ${track.title}${lengthOf(track.lengthSeconds)}`;
}

function localTrackText(track: LocalTrack): string {
  const number = track.trackNumber
    ? `${track.discNumber && track.discNumber > 1 ? `${track.discNumber}-` : ""}${track.trackNumber}. `
    : "";
  return `${number}${track.title}${lengthOf(track.durationSeconds)}`;
}

function penaltyDetail(
  penalty: Penalty,
  candidate: MbReleaseGroupCandidate,
  breakdown: MatchBreakdown,
  local: LocalAlbum,
) {
  const types = penalty.types?.join(", ") ?? "";
  const tracks = breakdown.tracks;
  switch (penalty.key) {
    case "artist":
      return `${local.artist} → ${candidate.artistName || "no artist credited"}`;
    case "album":
      return `${local.title} → ${candidate.title}`;
    case "year":
      return `${local.year ?? "?"} → ${candidate.firstReleaseDate?.slice(0, 4) ?? "?"}`;
    case "version":
      return `The title says ${types}, the release isn't`;
    case "releaseType":
      return `${candidate.primaryType ?? "Release"} for ${plural(local.trackCount ?? 0, "track")} here`;
    case "secondaryType":
      return `The release is ${types}, the title doesn't say so`;
    case "tracks": {
      const differing = tracks?.pairs.filter((p) => p.changes.length > 0).length ?? 0;
      return `${differing} of ${plural(tracks?.pairs.length ?? 0, "track")} differ`;
    }
    case "missingTracks":
      return `${plural(tracks?.missing.length ?? 0, "track")} on the release, not here`;
    case "extraTracks":
      return `${plural(tracks?.extra.length ?? 0, "track")} here, not on the release`;
  }
}

function TrackCheckNote({ trackCheck, onRetry }: { trackCheck: TrackCheck; onRetry: () => void }) {
  if (trackCheck === "compared") return null;
  if (trackCheck === "pending") return <p className="match-breakdown-note">Comparing tracks…</p>;
  if (trackCheck === "failed") {
    return (
      <p className="match-breakdown-note">
        Couldn't read this release's tracks from MusicBrainz.{" "}
        <button type="button" className="match-breakdown-retry" onClick={onRetry}>
          Try again
        </button>
      </p>
    );
  }
  if (trackCheck === "notNeeded") {
    return <p className="match-breakdown-note">Tracks not compared: a better match already won.</p>;
  }
  return <p className="match-breakdown-note">Tracks not compared: only the closest name matches are checked.</p>;
}

/** Why a match is short of 100%: what each part cost, then the tracks that differ or don't pair. */
export function MatchBreakdownPanel({
  id,
  candidate,
  breakdown,
  local,
  trackCheck,
  onRetryTracks,
}: MatchBreakdownPanelProps) {
  const tracks = breakdown.tracks;
  const differing = tracks?.pairs.filter((p) => p.changes.length > 0) ?? [];
  return (
    <div className="match-breakdown" id={id}>
      {breakdown.penalties.length > 0 && (
        <dl className="match-breakdown-penalties">
          {breakdown.penalties.map((penalty) => (
            <div key={penalty.key} className="match-breakdown-penalty">
              <dt>{capitalize(penaltyLabel(penalty))}</dt>
              <dd className="match-breakdown-detail">{penaltyDetail(penalty, candidate, breakdown, local)}</dd>
              <dd className="match-breakdown-share">{formatShare(penalty.share)}</dd>
            </div>
          ))}
        </dl>
      )}
      {differing.length > 0 && (
        <section className="match-breakdown-tracks">
          <h4>Tracks that differ</h4>
          <ul>
            {differing.map((pair) => (
              <li key={`${pair.release.disc}-${pair.release.position}`}>
                {localTrackText(pair.local)} → {releaseTrackText(pair.release)}
                <span className="match-breakdown-changes"> ({pair.changes.join(", ")})</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {tracks && tracks.missing.length > 0 && (
        <section className="match-breakdown-tracks">
          <h4>On the release, not here</h4>
          <ul>
            {tracks.missing.map((track) => (
              <li key={`${track.disc}-${track.position}`}>{releaseTrackText(track)}</li>
            ))}
          </ul>
        </section>
      )}
      {tracks && tracks.extra.length > 0 && (
        <section className="match-breakdown-tracks">
          <h4>Here, not on the release</h4>
          <ul>
            {tracks.extra.map((track, i) => (
              <li key={i}>{localTrackText(track)}</li>
            ))}
          </ul>
        </section>
      )}
      <TrackCheckNote trackCheck={trackCheck} onRetry={onRetryTracks} />
    </div>
  );
}
