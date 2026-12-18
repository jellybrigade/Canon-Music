import { getDb } from "../db";
import { renormalizeAlbum } from "../features/tags/lib/tagNormalize";

interface AlbumGenreTarget {
  albumId: string;
  canonicalId: string;
}

/** Adding a genre lifts its exclusion, or the album would show the chip yet stay out of that genre's list. */
export async function addAlbumGenre({ albumId, canonicalId, name }: AlbumGenreTarget & { name: string }) {
  const db = await getDb();
  await db.execute("INSERT OR IGNORE INTO album_user_genres (album_id, canonical_id, name) VALUES (?, ?, ?)", [
    albumId,
    canonicalId,
    name,
  ]);
  await db.execute("DELETE FROM album_genre_exclusions WHERE album_id = ? AND canonical_id = ?", [
    albumId,
    canonicalId,
  ]);
  await renormalizeAlbum(albumId);
}

export async function removeAlbumGenre({ albumId, canonicalId }: AlbumGenreTarget) {
  const db = await getDb();
  await db.execute("DELETE FROM album_user_genres WHERE album_id = ? AND canonical_id = ?", [albumId, canonicalId]);
  await renormalizeAlbum(albumId);
}

export async function excludeAlbumGenre({ albumId, canonicalId }: AlbumGenreTarget) {
  const db = await getDb();
  await db.execute("INSERT OR IGNORE INTO album_genre_exclusions (album_id, canonical_id) VALUES (?, ?)", [
    albumId,
    canonicalId,
  ]);
  await renormalizeAlbum(albumId);
}
