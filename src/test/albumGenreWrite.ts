import { onInvoke } from "./mocks/tauri";
import type { FakeDatabase } from "./sqlite";

interface AlbumGenreWriteArgs {
  write: {
    albumId: string;
    genres: { canonicalId: string; relation: string; name: string }[];
    unresolved: { rawValue: string; source: string }[];
    normalizedTagsJson: string;
    computedAt: number | null;
  };
}

/**
 * Stands in for the `replace_album_genres` Rust command so tests can read the rows back. A
 * reimplementation, not the real statements: `src-tauri/src/library_write/album_genres.rs` owns
 * those and its own tests pin the rollback this double cannot model. Needs the Tauri core mock.
 */
export function armReplaceAlbumGenres(db: FakeDatabase): void {
  onInvoke("replace_album_genres", (args) => applyAlbumGenreWrite(db, args));
}

/** The double's write on its own, for a test that wraps the command (to hold it at a gate). */
export function applyAlbumGenreWrite(db: FakeDatabase, args: unknown): void {
  const { write } = args as AlbumGenreWriteArgs;
  const raw = db.raw;
  raw.transaction(() => {
    raw.prepare("DELETE FROM album_genres WHERE album_id = ?").run(write.albumId);
    const insertGenre = raw.prepare(
      "INSERT INTO album_genres (album_id, canonical_id, relation, name) VALUES (?, ?, ?, ?)",
    );
    for (const genre of write.genres) insertGenre.run(write.albumId, genre.canonicalId, genre.relation, genre.name);
    raw.prepare("DELETE FROM album_unresolved_genres WHERE album_id = ?").run(write.albumId);
    const insertUnresolved = raw.prepare(
      "INSERT OR IGNORE INTO album_unresolved_genres (album_id, raw_value, kind, source) VALUES (?, ?, 'genre', ?)",
    );
    for (const tag of write.unresolved) insertUnresolved.run(write.albumId, tag.rawValue, tag.source);
    raw
      .prepare("UPDATE albums SET normalized_tags_json = ?, computed_at = ? WHERE id = ?")
      .run(write.normalizedTagsJson, write.computedAt, write.albumId);
  })();
}
