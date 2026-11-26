import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  combineGenres,
  lookupRelease,
  lookupReleaseGroup,
  type MbReleaseDetail,
  type MbReleaseGroupDetail,
} from "../../../clients/musicbrainz";
import { getDb } from "../../../db";
import { QK } from "../../../lib/queryKeys";
import type { AlbumRow } from "../../../types/library";
import {
  type AlbumCandidate,
  listAlbumCandidates,
  resolveReleaseGroup,
  type TaggedRelease,
} from "../lib/albumIdentify";
import type { LocalAlbum } from "../lib/fuzzyMatch";
import { invalidateAlbumIdentityReads } from "../lib/identityInvalidation";
import {
  ALBUM_SHAPE_COLUMNS,
  mbReleaseFacts,
  readAlbumIdentifyFacts,
  readConfirmedArtistMbid,
  upsertAlbumIdentity,
} from "../lib/identityStore";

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

export interface AlbumCandidateSearch {
  albumId: string;
  serverId: string;
  /** Names searched: the album's own, or what the user typed before Search again. */
  artist: string;
  album: string;
  /** List the release the files are tagged with first, as album open takes it; off once the user redirects the search. */
  isTaggedReleasePreferred: boolean;
}

export interface AlbumCandidateList {
  /** The album as searched for, with its tracks. */
  local: LocalAlbum;
  /** Ranked by name; tracks are compared afterwards (`useTrackCheckedCandidates`). */
  candidates: AlbumCandidate[];
}

/** The Identify dialog's ranked list, read from the album's facts as stored when it runs. A failed lookup rejects, so the dialog can offer Try again. */
export function useAlbumCandidates(search: AlbumCandidateSearch) {
  return useQuery({
    queryKey: QK.albumIdentifyCandidates(search),
    queryFn: async (): Promise<AlbumCandidateList> => {
      const db = await getDb();
      const facts = await readAlbumIdentifyFacts(db, { albumId: search.albumId, serverId: search.serverId });
      const local: LocalAlbum = {
        artist: search.artist,
        title: search.album,
        year: facts?.year ?? null,
        confirmedArtistMbid: await readConfirmedArtistMbid(db, search.artist),
        trackCount: facts?.trackCount ?? 0,
        durationSeconds: facts?.durationSeconds ?? 0,
        tracks: facts?.tracks ?? [],
      };
      const candidates = await listAlbumCandidates(
        local,
        search.isTaggedReleasePreferred ? (facts?.taggedReleaseMbid ?? null) : null,
      );
      return { local, candidates };
    },
    enabled: !!search.albumId && !!(search.artist.trim() || search.album.trim()),
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
}

export interface ConfirmAlbumIdentityInput {
  albumId: string;
  serverId: string;
  releaseGroupId: string;
  /** The tagged release as listed, saved without asking MusicBrainz again. */
  tagged: TaggedRelease | null;
  /** A release the user typed; otherwise the group's release closest to the local track count. */
  releaseId: string | null;
  /** An artist MBID the user typed; otherwise the group's. */
  artistMbid: string | null;
  lastfmArtistName: string | null;
  lastfmAlbumName: string | null;
}

async function resolveChoice(
  db: Awaited<ReturnType<typeof getDb>>,
  input: ConfirmAlbumIdentityInput,
): Promise<{ detail: MbReleaseGroupDetail; release: MbReleaseDetail | null }> {
  const { tagged, releaseId, releaseGroupId } = input;
  if (tagged && (!releaseId || releaseId === tagged.release.id)) return tagged;
  if (releaseId) {
    const [detail, release] = await Promise.all([lookupReleaseGroup(releaseGroupId), lookupRelease(releaseId)]);
    return { detail, release };
  }
  const facts = await readAlbumIdentifyFacts(db, { albumId: input.albumId, serverId: input.serverId });
  return resolveReleaseGroup(releaseGroupId, facts?.trackCount ?? 0);
}

/** Saves the user's choice with its genres and release facts; a failed lookup rejects and writes nothing. */
export function useConfirmAlbumIdentity() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: ConfirmAlbumIdentityInput) => {
      const db = await getDb();
      const { detail, release } = await resolveChoice(db, input);
      await upsertAlbumIdentity(db, {
        albumId: input.albumId,
        mbReleaseGroupId: detail.id,
        mbReleaseId: release?.id ?? null,
        mbArtistId: input.artistMbid ?? detail.artistMbid,
        lastfmArtistName: input.lastfmArtistName,
        lastfmAlbumName: input.lastfmAlbumName,
        lastfmMatchConfirmed: true,
        combinedGenres: combineGenres(detail.genres, release?.genres ?? []),
        combinedTags: combineGenres(detail.tags, release?.tags ?? []),
        ...mbReleaseFacts(release, detail),
      });
    },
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
