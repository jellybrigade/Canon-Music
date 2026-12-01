import type { QueryClient } from "@tanstack/react-query";
import { QK } from "../../../lib/queryKeys";

/** Every read an album identity write changes: the row, the tags normalized from it, and the Unidentified lists. */
export function invalidateAlbumIdentityReads(queryClient: QueryClient, albumId: string): void {
  void queryClient.invalidateQueries({ queryKey: QK.albumIdentity(albumId) });
  void queryClient.invalidateQueries({ queryKey: QK.normalizedTags(albumId) });
  void queryClient.invalidateQueries({ queryKey: QK.failedLookupAlbumIds() });
  void queryClient.invalidateQueries({ queryKey: QK.failedLookupAlbums() });
}
