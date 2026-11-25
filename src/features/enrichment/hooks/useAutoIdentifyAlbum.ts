// Identifies an unidentified album once per open, once `mb.auto_identify` is read back and on and its tracks are in.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getDb } from "../../../db";
import { useBoolSetting } from "../../../hooks/useSetting";
import { QK } from "../../../lib/queryKeys";
import type { AutoIdentifyResult } from "../lib/albumIdentify";
import { isAlbumUnidentified } from "../lib/albumIdentify";
import { identifyUnidentifiedAlbum } from "../lib/identifyAndSaveAlbum";
import { invalidateAlbumIdentityReads } from "../lib/identityInvalidation";
import type { AlbumIdentityRow } from "./useAlbumIdentity";

export function useAutoIdentifyAlbum({
  albumId,
  serverId,
  trackCount,
  existingIdentity,
}: {
  albumId: string;
  serverId: string;
  /** Zero while the tracks are still arriving; the lookup waits, since track count decides album vs single. */
  trackCount: number;
  /** The row from useAlbumIdentity, `undefined` while loading, `null` when there is none. */
  existingIdentity: Pick<AlbumIdentityRow, "mb_release_group_id" | "confirmed_at"> | null | undefined;
}) {
  const queryClient = useQueryClient();
  const [mbAutoIdentify, , isMbAutoIdentifyLoaded] = useBoolSetting("mb.auto_identify", true);
  const isReady =
    isMbAutoIdentifyLoaded &&
    mbAutoIdentify &&
    !!albumId &&
    trackCount > 0 &&
    existingIdentity !== undefined &&
    isAlbumUnidentified(existingIdentity);
  return useQuery({
    queryKey: QK.autoIdentifyAlbum({ albumId, serverId, trackCount }),
    queryFn: async (): Promise<AutoIdentifyResult | null> => {
      const result = await identifyUnidentifiedAlbum(await getDb(), { albumId, serverId });
      if (result?.decision === "error") throw new Error(result.error ?? "Identify failed");
      if (result) invalidateAlbumIdentityReads(queryClient, albumId);
      return result;
    },
    enabled: isReady,
    // Dropped on close, so the next open of a still-unidentified album asks again.
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // mbGet already retries what a retry can fix.
    retry: false,
  });
}
