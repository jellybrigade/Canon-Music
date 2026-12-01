import type { AllTrackRow } from "../hooks/useAllTracks";

export interface TrackTableFilter {
  lovedOnly: boolean;
  /** `names` is the artist's own name plus every alias merged into it. */
  artist: { name: string; names: readonly string[] } | null;
}

export function filterTracks(
  tracks: AllTrackRow[],
  filter: TrackTableFilter,
  lovedTrackIds: ReadonlySet<string>,
): AllTrackRow[] {
  if (!filter.lovedOnly && filter.artist === null) return tracks;
  const artistNames = filter.artist ? new Set(filter.artist.names) : null;
  return tracks.filter(
    (track) =>
      (!filter.lovedOnly || lovedTrackIds.has(track.id)) &&
      (artistNames === null || (track.artist !== null && artistNames.has(track.artist))),
  );
}
