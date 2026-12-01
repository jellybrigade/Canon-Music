import type { QueryClient } from "@tanstack/react-query";
import { getDb } from "../../db";
import { identifyUnidentifiedAlbum } from "../../features/enrichment/lib/identifyAndSaveAlbum";
import { invalidateAlbumIdentityReads } from "../../features/enrichment/lib/identityInvalidation";
import { QK } from "../../lib/queryKeys";

/**
 * The album header's Refresh: re-sync the tracks, identify the album if it still has no identity (an
 * existing one, automatic or chosen, is left alone), then normalize its tags from what that found. A
 * failed identify only logs: the tags still refresh.
 */
export async function refreshAlbumTags({
  albumId,
  serverId,
  isAutoIdentifyOn,
  queryClient,
  syncTracks,
  normalize,
}: {
  albumId: string;
  serverId: string;
  /** `mb.auto_identify`, false until it is read back. */
  isAutoIdentifyOn: boolean;
  queryClient: QueryClient;
  syncTracks: () => Promise<void>;
  normalize: (albumId: string) => Promise<unknown>;
}): Promise<void> {
  await syncTracks();
  if (isAutoIdentifyOn) {
    try {
      if (await identifyUnidentifiedAlbum(await getDb(), { albumId, serverId })) {
        invalidateAlbumIdentityReads(queryClient, albumId);
      }
    } catch (e) {
      console.warn(`Identify album ${albumId} on refresh failed`, e);
    }
  }
  await normalize(albumId);
  await queryClient.invalidateQueries({ queryKey: QK.normalizedTags(albumId) });
  await queryClient.invalidateQueries({ queryKey: QK.albumUnmatchedGenres(albumId) });
}
