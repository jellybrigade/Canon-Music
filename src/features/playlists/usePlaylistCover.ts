import { useQuery } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { getCoverArtUrl } from "../../clients/navidromeUrls";
import { QK } from "../../lib/queryKeys";
import type { PlaylistRow } from "./usePlaylists";

export interface PlaylistCover {
  url: string | null;
  isPending: boolean;
}

/** A custom cover is read on its own, once per revision; the list rows carry only that revision. */
export function usePlaylistCover(
  playlist: Pick<PlaylistRow, "id" | "cover_art_url" | "custom_cover_revision">,
  serverId: string,
  size: number,
): PlaylistCover {
  const revision = playlist.custom_cover_revision;
  const customCover = useQuery({
    queryKey: QK.playlistCover(playlist.id, revision),
    queryFn: () => invoke<string | null>("get_playlist_cover", { playlistId: playlist.id }),
    enabled: revision !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  if (revision !== null) {
    if (customCover.data) return { url: customCover.data, isPending: false };
    if (customCover.isPending) return { url: null, isPending: true };
  }
  const serverCover = playlist.cover_art_url ? getCoverArtUrl(serverId, playlist.cover_art_url, size) : null;
  return { url: serverCover, isPending: false };
}
