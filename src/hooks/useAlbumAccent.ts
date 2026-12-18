import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getDb } from "../db";
import type { Pins } from "../features/pins/pins";
import { extractAccent } from "../lib/artColor";
import { QK } from "../lib/queryKeys";
import { useAlbumBrowseSessionStore } from "../store/albumBrowseSessionStore";

type AccentRow = { id: string; accent_color?: string | null };

function withAccent<Row extends AccentRow>(row: Row, albumId: string, color: string): Row {
  return row.id === albumId ? { ...row, accent_color: color } : row;
}

// Patched in place, not invalidated: the recommendation is a random pick, so a refetch would swap it.
function patchHomeCopies(queryClient: QueryClient, albumId: string, color: string): void {
  queryClient.setQueriesData<AccentRow | null>({ queryKey: QK.recommendedSpotlightAll() }, (row) =>
    row ? withAccent(row, albumId, color) : row,
  );
  queryClient.setQueriesData<Pins>({ queryKey: QK.pinsAll() }, (pins) =>
    pins?.albums.some((album) => album.id === albumId)
      ? { ...pins, albums: pins.albums.map((album) => withAccent(album, albumId, color)) }
      : pins,
  );
}

/**
 * An album's accent color from its cover, cached on the `albums` row. The write must reach
 * every cached copy (album route, Home picks, recommendation and pins), or each visit decodes the cover again.
 */
export function useAlbumAccent(
  albumId: string,
  storedAccent: string | null | undefined,
  artUrl: string | null,
  serverId: string | undefined,
): string | null {
  const queryClient = useQueryClient();
  const [accentColor, setAccentColor] = useState<string | null>(storedAccent ?? null);

  useEffect(() => {
    if (storedAccent) {
      setAccentColor(storedAccent);
      return;
    }
    // Clear immediately so a previous album's color doesn't show during async extraction.
    setAccentColor(null);
    if (!artUrl) return;
    let cancelled = false;
    void extractAccent(artUrl)
      .then(async (color) => {
        if (cancelled) return;
        setAccentColor(color);
        if (!color) return;
        const db = await getDb();
        await db.execute("UPDATE albums SET accent_color = ? WHERE id = ?", [color, albumId]);
        useAlbumBrowseSessionStore.getState().setAccent(albumId, color);
        patchHomeCopies(queryClient, albumId, color);
        await queryClient.invalidateQueries({ queryKey: QK.albumById(albumId, serverId) });
      })
      .catch((err) => {
        // Cosmetic only: the album renders untinted and the next mount retries. Swallowing
        // it silently would hide a failing db handle.
        console.error(`Accent extraction failed for ${albumId}`, err);
      });
    return () => {
      cancelled = true;
    };
  }, [artUrl, storedAccent, albumId, serverId, queryClient]);

  return accentColor;
}
