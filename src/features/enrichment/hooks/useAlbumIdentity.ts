import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  combineGenres,
  lookupRelease,
  lookupReleaseGroup,
  type MbGenre,
  type MbReleaseDetail,
  type MbReleaseGroupCandidate,
  type MbReleaseGroupDetail,
} from "../../../clients/musicbrainz";
import { getDb } from "../../../db";
import { errorMessage } from "../../../lib/errorMessage";
import { QK } from "../../../lib/queryKeys";
import type { AlbumRow } from "../../../types/library";
import { lookupTaggedRelease, searchRankedReleaseGroups } from "../lib/albumIdentify";
import { pickClearWinner } from "../lib/fuzzyMatch";
import { invalidateAlbumIdentityReads } from "../lib/identityInvalidation";
import {
  ALBUM_SHAPE_COLUMNS,
  readConfirmedArtistMbid,
  type SaveAlbumIdentityInput,
  upsertAlbumIdentity,
} from "../lib/identityStore";

export const DIALOG_AUTO_PICK_THRESHOLD = 0.75;
const DIALOG_MIN_GAP = 0.08;

export interface AlbumIdentityRow {
  album_id: string;
  mb_release_group_id: string | null;
  mb_release_id: string | null;
  mb_artist_id: string | null;
  lastfm_artist_name: string | null;
  lastfm_album_name: string | null;
  lastfm_match_confirmed: number;
  combined_genres_json: string | null;
  combined_tags_json: string | null;
  label: string | null;
  country: string | null;
  catalog_number: string | null;
  barcode: string | null;
  release_date: string | null;
  /** The release group's first release, kept apart from the matched edition's own date. */
  first_release_date: string | null;
  confirmed_at: number | null;
  /** 1 = auto-matched silently; 0 = user-confirmed via dialog */
  auto_matched: number;
  /** Our fuzzy match score * 100 at time of auto-lookup. Null for user-confirmed rows. */
  match_score: number | null;
  /** Unix timestamp of auto-lookup attempt (set even on failed lookups). */
  looked_up_at: number | null;
}

export function useAlbumIdentity(albumId: string) {
  return useQuery({
    queryKey: QK.albumIdentity(albumId),
    queryFn: async (): Promise<AlbumIdentityRow | null> => {
      const db = await getDb();
      const rows = await db.select<AlbumIdentityRow[]>("SELECT * FROM album_identity WHERE album_id = ?", [albumId]);
      return rows[0] ?? null;
    },
    enabled: !!albumId,
    staleTime: Infinity,
  });
}

/** The MusicBrainz release the album's files are tagged with, as of the last sync; read when the lookup runs so it is never stale. */
export async function readTaggedReleaseMbid(
  db: Awaited<ReturnType<typeof getDb>>,
  { albumId, serverId }: { albumId: string; serverId: string },
): Promise<string | null> {
  const rows = await db.select<{ mb_release_id: string | null }[]>(
    "SELECT mb_release_id FROM albums WHERE id = ? AND server_id = ?",
    [albumId, serverId],
  );
  return rows[0]?.mb_release_id ?? null;
}

/** Used to disambiguate release groups that share a title across different artists. */
export function useConfirmedArtistMbid(artistName: string) {
  return useQuery({
    queryKey: QK.confirmedArtistMbid(artistName),
    queryFn: async () => readConfirmedArtistMbid(await getDb(), artistName),
    enabled: !!artistName,
    staleTime: 60 * 1000,
  });
}

export type MatchStatus = "found" | "ambiguous" | "not_found" | "error";

export interface AlbumLookupResult {
  mbStatus: MatchStatus;
  mbDetail: MbReleaseGroupDetail | null;
  mbRelease: MbReleaseDetail | null;
  mbCandidates: MbReleaseGroupCandidate[];
  combinedGenres: MbGenre[];
  combinedTags: MbGenre[];
  error: string | null;
}

export function useIdentifyAlbum({
  albumId,
  serverId,
  artist,
  album,
  overrideMbRgId,
  overrideMbReleaseId,
  isTaggedReleasePreferred,
  trackCount,
  durationSeconds,
  year,
  confirmedArtistMbid,
  enabled,
}: {
  albumId: string;
  serverId: string;
  artist: string;
  album: string;
  overrideMbRgId?: string | null;
  overrideMbReleaseId?: string | null;
  /** Take the release the files are tagged with over a search, as album open does; off once the user redirects the search. */
  isTaggedReleasePreferred: boolean;
  trackCount?: number;
  /** Total local length, tells an album from its same-titled single. */
  durationSeconds?: number;
  /** Known local release year, disambiguates same-titled releases from different years. */
  year?: number | null;
  /** MBID already confirmed for this artist elsewhere, disambiguates same-titled releases by different artists. */
  confirmedArtistMbid?: string | null;
  enabled: boolean;
}) {
  return useQuery({
    queryKey: QK.identifyAlbum({
      albumId,
      serverId,
      overrideMbRgId,
      overrideMbReleaseId,
      isTaggedReleasePreferred,
      artist,
      album,
      trackCount,
      durationSeconds,
      year,
      confirmedArtistMbid,
    }),
    queryFn: async (): Promise<AlbumLookupResult> => {
      try {
        let rgId = overrideMbRgId ?? null;
        let candidates: MbReleaseGroupCandidate[] = [];

        if (!rgId && isTaggedReleasePreferred) {
          const taggedReleaseMbid = await readTaggedReleaseMbid(await getDb(), { albumId, serverId });
          const tagged = taggedReleaseMbid ? await lookupTaggedRelease(taggedReleaseMbid) : null;
          if (tagged) {
            return {
              mbStatus: "found",
              mbDetail: tagged.detail,
              mbRelease: tagged.release,
              mbCandidates: [],
              combinedGenres: combineGenres(tagged.detail.genres, tagged.release.genres),
              combinedTags: combineGenres(tagged.detail.tags, tagged.release.tags),
              error: null,
            };
          }
        }

        if (!rgId) {
          const ranked = await searchRankedReleaseGroups(
            { artist, title: album, year, confirmedArtistMbid, trackCount, durationSeconds },
            DIALOG_AUTO_PICK_THRESHOLD,
          );

          if (ranked.length === 0) {
            return {
              mbStatus: "not_found",
              mbDetail: null,
              mbRelease: null,
              mbCandidates: [],
              combinedGenres: [],
              combinedTags: [],
              error: null,
            };
          }

          const winner = pickClearWinner(ranked, { minScore: DIALOG_AUTO_PICK_THRESHOLD, minGap: DIALOG_MIN_GAP });

          if (winner) {
            rgId = winner.candidate.id;
            candidates = ranked.map((r) => r.candidate);
          } else {
            // Return ranked candidates so picker shows best match first
            return {
              mbStatus: "ambiguous",
              mbDetail: null,
              mbRelease: null,
              mbCandidates: ranked.map((r) => r.candidate),
              combinedGenres: [],
              combinedTags: [],
              error: null,
            };
          }
        }

        const rgDetail = await lookupReleaseGroup(rgId);

        let releaseDetail: MbReleaseDetail | null = null;
        const releaseId =
          overrideMbReleaseId ?? rgDetail.releases.find((r) => r.date)?.id ?? rgDetail.releases[0]?.id ?? null;

        if (releaseId) {
          try {
            releaseDetail = await lookupRelease(releaseId);
          } catch {
            // Non-fatal: RG detail alone is still useful
          }
        }

        const combinedGenres = combineGenres(rgDetail.genres, releaseDetail?.genres ?? []);
        const combinedTags = combineGenres(rgDetail.tags, releaseDetail?.tags ?? []);

        return {
          mbStatus: "found",
          mbDetail: rgDetail,
          mbRelease: releaseDetail,
          mbCandidates: candidates,
          combinedGenres,
          combinedTags,
          error: null,
        };
      } catch (e) {
        return {
          mbStatus: "error",
          mbDetail: null,
          mbRelease: null,
          mbCandidates: [],
          combinedGenres: [],
          combinedTags: [],
          error: errorMessage(e),
        };
      }
    },
    enabled: enabled && !!albumId,
    staleTime: 60 * 60 * 1000, // 1 hour, re-fetch on explicit user action
    retry: false,
  });
}

export async function persistAlbumIdentity(input: SaveAlbumIdentityInput & { confirmedAt?: number }): Promise<void> {
  await upsertAlbumIdentity(await getDb(), input);
}

export function useSaveAlbumIdentity() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: SaveAlbumIdentityInput) => persistAlbumIdentity(input),
    onSuccess: (_data, input) => invalidateAlbumIdentityReads(queryClient, input.albumId),
  });
}

export async function readFailedLookupAlbumIds(
  db: Awaited<ReturnType<typeof getDb>>,
  serverId: string,
): Promise<string[]> {
  const rows = await db.select<{ album_id: string }[]>(
    `SELECT ai.album_id FROM album_identity ai
     INNER JOIN albums a ON a.id = ai.album_id
     WHERE a.server_id = ? AND ai.mb_release_group_id IS NULL AND ai.looked_up_at IS NOT NULL
     ORDER BY ai.album_id`,
    [serverId],
  );
  return rows.map((r) => r.album_id);
}

/** Album ids on this server that were looked up but yielded no MB match. */
export function useFailedLookupAlbumIds(serverId: string | undefined) {
  return useQuery({
    queryKey: QK.failedLookupAlbumIdsFor(serverId ?? ""),
    queryFn: async () => readFailedLookupAlbumIds(await getDb(), serverId ?? ""),
    enabled: !!serverId,
  });
}

export interface FailedAlbumRow extends AlbumRow {
  track_count: number;
  duration_seconds: number;
  mb_release_id: string | null;
}

/** Album rows (plus track_count) on one server that were looked up but yielded no MB match. */
export async function readFailedLookupAlbums(
  db: Awaited<ReturnType<typeof getDb>>,
  serverId: string,
): Promise<FailedAlbumRow[]> {
  return db.select<FailedAlbumRow[]>(
    `SELECT a.*, ${ALBUM_SHAPE_COLUMNS}
     FROM albums a
     INNER JOIN album_identity ai ON ai.album_id = a.id
     WHERE a.server_id = ? AND ai.mb_release_group_id IS NULL AND ai.looked_up_at IS NOT NULL
     ORDER BY a.artist, a.name, a.id`,
    [serverId],
  );
}

export function useFailedLookupAlbums(serverId: string) {
  return useQuery({
    queryKey: QK.failedLookupAlbumsFor(serverId),
    queryFn: async () => readFailedLookupAlbums(await getDb(), serverId),
  });
}
