import { errorMessage } from "../lib/errorMessage";
export interface Migration {
  version: number;
  sql: string;
}

/** Declared here so the test harness can drive the real runner instead of re-implementing it,
 * which is what let the two copies drift apart before. */
export interface MigrationDb {
  execute(query: string, bindValues?: unknown[]): Promise<unknown>;
  select<T>(query: string, bindValues?: unknown[]): Promise<T>;
}

/**
 * Thrown when the database records a schema version this build does not know about, which means
 * it was written by a newer Canon and there is no downgrade path.
 */
export class SchemaTooNewError extends Error {
  readonly found: number;
  readonly supported: number;

  constructor(found: number, supported: number) {
    super(
      `This library was created by a newer version of Canon (database schema v${found}, this build understands up to v${supported}). Update Canon to open it.`,
    );
    this.name = "SchemaTooNewError";
    this.found = found;
    this.supported = supported;
  }
}

interface GenreIdRename {
  from: string;
  to: string;
  toName: string;
  /** Old display name, seeded as a mapping when its key no longer resolves exactly or fuzzily. */
  seedName?: string;
}

/** Ids the September 2026 RYM re-scrape renamed. Frozen: v52 is built from it. */
export const RYM_ID_RENAMES: readonly GenreIdRename[] = [
  { from: "punk", to: "punk-post-punk-hardcore", toName: "Punk / Post-Punk / Hardcore", seedName: "Punk" },
  { from: "pyschedelic", to: "psychedelic", toName: "Psychedelic" },
  { from: "field-recordings", to: "field-recording", toName: "Field Recording" },
  { from: "newa-folk-music", to: "newa-music", toName: "Newa Music", seedName: "Newa Folk Music" },
  {
    from: "sacred-harp-singing",
    to: "shape-note-singing",
    toName: "Shape Note Singing",
    seedName: "Sacred Harp Singing",
  },
];

// Every stored reference to a renamed tree id must move with it or silently fall out of the
// tree. JSON id lists (tree parents, smart playlist genres) are left to the startup carry.
function rymRenameSql(): string {
  const olds = RYM_ID_RENAMES.map((r) => `'${r.from}'`).join(", ");
  const statements = [
    `UPDATE albums SET computed_at = NULL
       WHERE id IN (SELECT album_id FROM album_genres WHERE canonical_id IN (${olds}))
          OR id IN (SELECT album_id FROM album_user_genres WHERE canonical_id IN (${olds}))
          OR id IN (SELECT album_id FROM album_genre_exclusions WHERE canonical_id IN (${olds}))
          OR id IN (SELECT album_id FROM album_unresolved_genres)`,
  ];
  for (const { from, to, toName, seedName } of RYM_ID_RENAMES) {
    statements.push(
      `UPDATE tag_mappings SET canonical_id = '${to}' WHERE canonical_id = '${from}'`,
      `UPDATE track_tags SET canonical_id = '${to}' WHERE canonical_id = '${from}'`,
      `UPDATE OR IGNORE album_genres SET canonical_id = '${to}', name = '${toName}' WHERE canonical_id = '${from}'`,
      `DELETE FROM album_genres WHERE canonical_id = '${from}'`,
      `UPDATE OR IGNORE album_user_genres SET canonical_id = '${to}', name = '${toName}' WHERE canonical_id = '${from}'`,
      `DELETE FROM album_user_genres WHERE canonical_id = '${from}'`,
      `UPDATE OR IGNORE album_genre_exclusions SET canonical_id = '${to}' WHERE canonical_id = '${from}'`,
      `DELETE FROM album_genre_exclusions WHERE canonical_id = '${from}'`,
    );
    if (seedName) {
      const norm = seedName.toLowerCase();
      statements.push(
        `INSERT INTO tag_mappings (raw_value, kind, canonical_id, source, norm_value)
           SELECT '${seedName}', 'genre', '${to}', 'manual', '${norm}'
           WHERE NOT EXISTS (SELECT 1 FROM tag_mappings WHERE norm_value = '${norm}' AND kind = 'genre')`,
      );
    }
  }
  return statements.join(";\n");
}

export async function runMigrations(database: MigrationDb): Promise<void> {
  // Without WAL, sqlx's pooled connections hit "database is locked" under concurrent
  // sync/scrobble/enrichment writes. WAL is a persistent setting, but PRAGMA is cheap to re-run.
  await database.execute("PRAGMA journal_mode=WAL");

  await database.execute(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY
    )
  `);

  type Row = { version: number };
  const rows = await database.select<Row[]>("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1");
  const current = rows[0]?.version ?? 0;

  // Without this check, an older build silently runs its own queries against a newer schema,
  // failing scattered and late instead of once and clearly.
  if (current > LATEST_SCHEMA_VERSION) {
    throw new SchemaTooNewError(current, LATEST_SCHEMA_VERSION);
  }

  for (const migration of migrations) {
    if (migration.version > current) {
      // tauri-plugin-sql only executes one statement per execute() call.
      const statements = splitStatements(migration.sql);

      // All-or-nothing per block, version row included: several blocks rebuild tables in steps.
      // BEGIN holds only because the runner is sequential and getDb() gates every other caller.
      await database.execute("BEGIN");
      try {
        for (const statement of statements) {
          try {
            await database.execute(statement);
          } catch (e) {
            // Duplicate column name happens when a version was recorded but the DDL ran twice
            // (e.g. HMR race); tauri-plugin-sql rejects with a plain string, not an Error, so check both.
            const message = errorMessage(e);
            if (!message.includes("duplicate column name")) throw e;
          }
        }
        await database.execute("INSERT INTO schema_migrations (version) VALUES (?)", [migration.version]);
        await database.execute("COMMIT");
      } catch (e) {
        // A ROLLBACK that fails must not replace the error that says what actually went wrong.
        try {
          await database.execute("ROLLBACK");
        } catch {
          /* keep the original failure */
        }
        throw e;
      }
    }
  }
}

export const migrations: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS tracks (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        server_type TEXT NOT NULL CHECK (server_type IN ('navidrome')),
        title TEXT NOT NULL,
        artist TEXT,
        album_artist TEXT,
        album_id TEXT,
        genre TEXT,
        track_number INTEGER,
        disc_number INTEGER,
        year INTEGER,
        duration INTEGER,
        last_modified TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS albums (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        server_type TEXT NOT NULL CHECK (server_type IN ('navidrome')),
        name TEXT NOT NULL,
        artist TEXT,
        album_artist TEXT,
        year INTEGER,
        artwork_url TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS artists (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        server_type TEXT NOT NULL CHECK (server_type IN ('navidrome')),
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS pending_edits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        field TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        source TEXT NOT NULL CHECK (source IN ('manual', 'lastfm', 'genre_unifier')),
        error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS edit_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        field TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        source TEXT NOT NULL,
        written_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS scrobble_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT,
        timestamp INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS scrobble_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        scrobbled_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (track_id, timestamp)
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS servers (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('navidrome')),
        url TEXT NOT NULL,
        display_name TEXT NOT NULL,
        username TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS loved_tracks (
        track_id TEXT PRIMARY KEY,
        loved_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS loved_albums (
        album_id TEXT PRIMARY KEY,
        loved_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
  {
    version: 5,
    sql: `
      CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
        id UNINDEXED,
        title,
        artist,
        album,
        genre,
        tokenize='unicode61'
      );
    `,
  },
  {
    version: 6,
    sql: `ALTER TABLE albums ADD COLUMN navidrome_created TEXT;`,
  },
  {
    version: 7,
    sql: `
      CREATE TABLE IF NOT EXISTS playlists (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        name TEXT NOT NULL,
        comment TEXT,
        track_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS playlist_tracks (
        playlist_id TEXT NOT NULL,
        track_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (playlist_id, position)
      );
    `,
  },
  {
    version: 8,
    sql: `
      ALTER TABLE tracks ADD COLUMN file_path TEXT;

      ALTER TABLE servers ADD COLUMN sidecar_url TEXT;
      ALTER TABLE servers ADD COLUMN sidecar_secret_key TEXT;
      ALTER TABLE servers ADD COLUMN sidecar_path_prefix_from TEXT;
      ALTER TABLE servers ADD COLUMN sidecar_path_prefix_to TEXT;

      CREATE TABLE IF NOT EXISTS genre_mappings (
        raw_genre TEXT PRIMARY KEY,
        canonical_genre TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS tag_issues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        issue_type TEXT NOT NULL,
        details TEXT,
        detected_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(track_id, issue_type)
      );
    `,
  },
  {
    version: 9,
    sql: `
      CREATE TABLE IF NOT EXISTS track_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('genre','mood')),
        raw_value TEXT NOT NULL,
        canonical_id TEXT,
        source TEXT NOT NULL CHECK (source IN ('server','lastfm','manual')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(track_id, kind, raw_value, source)
      );

      CREATE INDEX IF NOT EXISTS idx_track_tags_canonical ON track_tags(canonical_id);
      CREATE INDEX IF NOT EXISTS idx_track_tags_track ON track_tags(track_id);

      ALTER TABLE albums ADD COLUMN tags_refreshed_at TEXT;

      DROP TABLE IF EXISTS genre_mappings;

      CREATE TABLE IF NOT EXISTS tag_mappings (
        raw_value TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('genre','mood')),
        canonical_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (raw_value, kind)
      );

      CREATE TABLE IF NOT EXISTS user_tree_nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('genre','mood','category')),
        canonical_key TEXT NOT NULL,
        parent_ids TEXT NOT NULL DEFAULT '[]'
      );

      INSERT OR IGNORE INTO track_tags (track_id, kind, raw_value, source)
      SELECT id, 'genre', genre, 'server'
      FROM tracks
      WHERE genre IS NOT NULL AND genre != '';
    `,
  },
  {
    version: 10,
    sql: `
      ALTER TABLE tag_issues ADD COLUMN dismissed_at TEXT;
      ALTER TABLE artists ADD COLUMN album_count INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE IF NOT EXISTS lyrics (
        track_id TEXT PRIMARY KEY,
        plain TEXT,
        synced TEXT,
        source TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 11,
    sql: `
      ALTER TABLE albums ADD COLUMN normalized_tags_json TEXT;
      ALTER TABLE albums ADD COLUMN computed_at INTEGER;
    `,
  },
  {
    version: 12,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_tracks_album_id ON tracks(album_id);
      CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
      CREATE INDEX IF NOT EXISTS idx_albums_artist ON albums(artist);
      CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks(genre);
    `,
  },
  {
    version: 13,
    sql: `
      ALTER TABLE tag_mappings ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
      ALTER TABLE tag_mappings ADD COLUMN match_type TEXT;
    `,
  },
  {
    version: 14,
    sql: `
      ALTER TABLE tag_mappings ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 15,
    sql: `
      CREATE TABLE IF NOT EXISTS album_identity (
        album_id TEXT PRIMARY KEY,
        mb_release_group_id TEXT,
        mb_release_id TEXT,
        mb_artist_id TEXT,
        lastfm_artist_name TEXT,
        lastfm_album_name TEXT,
        lastfm_match_confirmed INTEGER NOT NULL DEFAULT 0,
        combined_genres_json TEXT,
        label TEXT,
        country TEXT,
        catalog_number TEXT,
        barcode TEXT,
        release_date TEXT,
        confirmed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS artist_identity (
        artist_name TEXT PRIMARY KEY,
        mb_artist_id TEXT,
        lastfm_artist_name TEXT,
        confirmed_at INTEGER
      );
    `,
  },
  {
    version: 16,
    sql: `
      ALTER TABLE album_identity ADD COLUMN auto_matched INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE album_identity ADD COLUMN match_score INTEGER;
      ALTER TABLE album_identity ADD COLUMN looked_up_at INTEGER;
    `,
  },
  {
    version: 17,
    sql: `
      CREATE TABLE IF NOT EXISTS album_genres (
        album_id     TEXT NOT NULL,
        canonical_id TEXT NOT NULL,
        relation     TEXT NOT NULL CHECK (relation IN ('direct','ancestor')),
        section      TEXT,
        name         TEXT NOT NULL,
        PRIMARY KEY (album_id, canonical_id)
      );
      CREATE INDEX IF NOT EXISTS idx_album_genres_canonical ON album_genres(canonical_id);

      CREATE TABLE IF NOT EXISTS album_unresolved_genres (
        album_id  TEXT NOT NULL,
        raw_value TEXT NOT NULL,
        kind      TEXT NOT NULL DEFAULT 'genre',
        source    TEXT NOT NULL,
        PRIMARY KEY (album_id, raw_value, kind)
      );
    `,
  },
  {
    version: 18,
    sql: `
      CREATE TABLE IF NOT EXISTS waveform_cache (
        track_id   TEXT PRIMARY KEY,
        peaks_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 19,
    sql: `ALTER TABLE albums ADD COLUMN play_count INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 20,
    sql: `
      ALTER TABLE artist_identity ADD COLUMN bio TEXT;
      ALTER TABLE artist_identity ADD COLUMN listeners INTEGER;
      ALTER TABLE artist_identity ADD COLUMN playcount INTEGER;
      ALTER TABLE artist_identity ADD COLUMN similar_json TEXT;
      ALTER TABLE artist_identity ADD COLUMN top_tags_json TEXT;
      ALTER TABLE artist_identity ADD COLUMN lastfm_image_url TEXT;
      ALTER TABLE artist_identity ADD COLUMN enriched_at INTEGER;
    `,
  },
  {
    version: 21,
    sql: `ALTER TABLE artist_identity ADD COLUMN wikidata_image_url TEXT;`,
  },
  {
    version: 22,
    sql: `ALTER TABLE tracks ADD COLUMN play_count INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    // v22 was recorded in schema_migrations on some installs but the DDL silently
    // did not execute (WAL / HMR race). Re-issuing here so those installs get the
    // column. The runner swallows "duplicate column name" for installs where v22 ran.
    version: 23,
    sql: `ALTER TABLE tracks ADD COLUMN play_count INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 24,
    sql: `
      CREATE TABLE IF NOT EXISTS user_tree_changelog (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id TEXT NOT NULL,
        node_name TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('create', 'update', 'delete')),
        before_json TEXT,
        after_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
  {
    version: 25,
    sql: `
      ALTER TABLE album_identity ADD COLUMN combined_tags_json TEXT;

      CREATE TABLE track_tags_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('genre','mood')),
        raw_value TEXT NOT NULL,
        canonical_id TEXT,
        source TEXT NOT NULL CHECK (source IN ('server','lastfm','manual','musicbrainz','musicbrainz-folksonomy')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(track_id, kind, raw_value, source)
      );
      INSERT INTO track_tags_new SELECT * FROM track_tags;
      DROP TABLE track_tags;
      ALTER TABLE track_tags_new RENAME TO track_tags;
      CREATE INDEX IF NOT EXISTS idx_track_tags_canonical ON track_tags(canonical_id);
      CREATE INDEX IF NOT EXISTS idx_track_tags_track ON track_tags(track_id);
    `,
  },
  {
    version: 26,
    sql: `
      CREATE TABLE IF NOT EXISTS album_user_genres (
        album_id     TEXT NOT NULL,
        canonical_id TEXT NOT NULL,
        name         TEXT NOT NULL,
        created_at   TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (album_id, canonical_id)
      );
    `,
  },
  {
    version: 27,
    sql: `
      ALTER TABLE tag_mappings ADD COLUMN norm_value TEXT;
      UPDATE tag_mappings SET norm_value = LOWER(REPLACE(REPLACE(TRIM(raw_value), '-', ' '), '_', ' '));
      CREATE INDEX IF NOT EXISTS idx_tag_mappings_norm ON tag_mappings(norm_value, kind);

      CREATE TABLE IF NOT EXISTS tag_vocab_cache (
        norm_value  TEXT NOT NULL,
        raw_value   TEXT NOT NULL,
        kind        TEXT NOT NULL,
        album_count INTEGER NOT NULL DEFAULT 0,
        sources     TEXT,
        PRIMARY KEY (norm_value, kind)
      );

      INSERT OR IGNORE INTO tag_vocab_cache (norm_value, raw_value, kind, album_count, sources)
      SELECT
        LOWER(REPLACE(REPLACE(TRIM(tt.raw_value), '-', ' '), '_', ' ')),
        tt.raw_value,
        tt.kind,
        COUNT(DISTINCT tr.album_id),
        GROUP_CONCAT(DISTINCT CASE WHEN tt.source = 'server' THEN 'file' ELSE tt.source END)
      FROM track_tags tt
      JOIN tracks tr ON tr.id = tt.track_id
      GROUP BY LOWER(REPLACE(REPLACE(TRIM(tt.raw_value), '-', ' '), '_', ' ')), tt.kind;
    `,
  },
  {
    version: 28,
    sql: `ALTER TABLE albums ADD COLUMN release_type TEXT;`,
  },
  {
    version: 29,
    sql: `ALTER TABLE lyrics ADD COLUMN offset_ms INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 30,
    sql: `ALTER TABLE servers ADD COLUMN alt_url TEXT;`,
  },
  {
    version: 31,
    sql: `ALTER TABLE playlists ADD COLUMN cover_art_url TEXT;`,
  },
  {
    version: 32,
    sql: `
      ALTER TABLE tracks ADD COLUMN bit_rate INTEGER;
      ALTER TABLE tracks ADD COLUMN suffix TEXT;
      ALTER TABLE tracks ADD COLUMN file_size INTEGER;
    `,
  },
  {
    version: 33,
    sql: `
      CREATE TABLE IF NOT EXISTS album_genre_exclusions (
        album_id TEXT NOT NULL,
        canonical_id TEXT NOT NULL,
        excluded_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (album_id, canonical_id)
      );
    `,
  },
  {
    version: 34,
    sql: `
      CREATE TABLE IF NOT EXISTS playlist_resume (
        playlist_id TEXT NOT NULL PRIMARY KEY,
        last_track_id TEXT NOT NULL,
        track_position INTEGER NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
  {
    version: 35,
    sql: `
      ALTER TABLE tracks ADD COLUMN tags_enriched_at INTEGER;

      CREATE TABLE track_tags_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('genre','mood')),
        raw_value TEXT NOT NULL,
        canonical_id TEXT,
        source TEXT NOT NULL CHECK (source IN ('server','lastfm','lastfm-track','manual','musicbrainz','musicbrainz-folksonomy')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(track_id, kind, raw_value, source)
      );
      INSERT INTO track_tags_new SELECT * FROM track_tags;
      DROP TABLE track_tags;
      ALTER TABLE track_tags_new RENAME TO track_tags;
      CREATE INDEX IF NOT EXISTS idx_track_tags_canonical ON track_tags(canonical_id);
      CREATE INDEX IF NOT EXISTS idx_track_tags_track ON track_tags(track_id);
    `,
  },
  {
    version: 36,
    sql: `ALTER TABLE playlists ADD COLUMN custom_cover_data TEXT;`,
  },
  {
    version: 37,
    sql: `
      ALTER TABLE tracks ADD COLUMN replay_gain_track_gain REAL;
      ALTER TABLE tracks ADD COLUMN replay_gain_track_peak REAL;
      ALTER TABLE tracks ADD COLUMN replay_gain_album_gain REAL;
      ALTER TABLE tracks ADD COLUMN replay_gain_album_peak REAL;
    `,
  },
  {
    version: 38,
    sql: `
      CREATE TABLE IF NOT EXISTS artist_aliases (
        alias_name TEXT NOT NULL PRIMARY KEY,
        canonical_name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_artist_aliases_canonical ON artist_aliases(canonical_name);
    `,
  },
  {
    version: 39,
    sql: `ALTER TABLE albums ADD COLUMN accent_color TEXT;`,
  },
  {
    version: 40,
    sql: `
      ALTER TABLE playlists ADD COLUMN is_smart INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE playlists ADD COLUMN rules_json TEXT;
    `,
  },
  {
    version: 41,
    sql: `
      CREATE TABLE IF NOT EXISTS radio_signal_cache (
        cache_key TEXT PRIMARY KEY,
        value     TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 42,
    sql: `
      ALTER TABLE album_identity ADD COLUMN album_bio TEXT;
      ALTER TABLE album_identity ADD COLUMN lastfm_url TEXT;
      ALTER TABLE album_identity ADD COLUMN album_enriched_at INTEGER;
    `,
  },
  {
    version: 43,
    sql: `
      CREATE TABLE IF NOT EXISTS album_covers (
        album_id TEXT PRIMARY KEY,
        data_url TEXT NOT NULL,
        cached_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 44,
    sql: `
      CREATE TABLE IF NOT EXISTS artist_covers (
        artist_name TEXT PRIMARY KEY,
        data_url TEXT NOT NULL,
        cached_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 45,
    sql: `
      CREATE TABLE IF NOT EXISTS app_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL
      );
    `,
  },
  {
    version: 46,
    sql: `ALTER TABLE artist_identity ADD COLUMN navidrome_image_url TEXT;`,
  },
  {
    version: 47,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_albums_artist_server_artwork ON albums(artist, server_id) WHERE artwork_url IS NOT NULL;
    `,
  },
  {
    // Without this, listening-stats carousels only know plays Canon itself scrobbled, so a
    // fresh install against a long-established server shows an empty "On Repeat".
    version: 48,
    sql: `ALTER TABLE albums ADD COLUMN played_at TEXT;`,
  },
  {
    // Album rows survived Navidrome 0.64's id migration byte for byte, so nothing in the
    // mirror could tell ~87% of track ids had been rewritten; these three watermark identity.
    version: 49,
    sql: `
      ALTER TABLE servers ADD COLUMN last_scan_at TEXT;
      ALTER TABLE servers ADD COLUMN server_version TEXT;
      ALTER TABLE servers ADD COLUMN song_count INTEGER;
    `,
  },
  {
    // `scrobble_history` only records what Canon itself sent, so a track played on the phone
    // reads as never played and Auto-DJ serves it again; Navidrome's own count covers every client.
    version: 50,
    sql: `ALTER TABLE tracks ADD COLUMN played_at TEXT;`,
  },
  {
    // The watermark moves only after a complete pass, so a pass that kept breaking early
    // re-read the whole library forever; this lets the next pass skip what's already read.
    version: 51,
    sql: `ALTER TABLE albums ADD COLUMN tracks_read_scan TEXT;`,
  },
  {
    version: 52,
    sql: rymRenameSql(),
  },
  {
    // Automatic lookups used to run before an album's tracks loaded, so a lead single sharing the
    // album's title read as a tie; mark those failures due so the next open asks again.
    version: 53,
    sql: `UPDATE album_identity SET looked_up_at = 0 WHERE mb_release_group_id IS NULL AND confirmed_at IS NULL;`,
  },
  {
    // Artists are pinned by name: their ids are regenerated whenever the sync rebuilds the table.
    version: 54,
    sql: `
      CREATE TABLE IF NOT EXISTS pinned_artists (
        server_id TEXT NOT NULL,
        artist_name TEXT NOT NULL,
        pinned_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, artist_name)
      );
      CREATE TABLE IF NOT EXISTS pinned_albums (
        album_id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        pinned_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pinned_tracks (
        track_id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        pinned_at INTEGER NOT NULL
      );
    `,
  },
  {
    // Songs can no longer be pinned; only albums and artists.
    version: 55,
    sql: `DROP TABLE IF EXISTS pinned_tracks;`,
  },
  {
    // What Ctrl+K opened last, per server. Artists by name, as pins: their ids are regenerated per rebuild.
    version: 56,
    sql: `
      CREATE TABLE IF NOT EXISTS recent_albums (
        album_id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        opened_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recent_artists (
        server_id TEXT NOT NULL,
        artist_name TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, artist_name)
      );
      CREATE TABLE IF NOT EXISTS recent_tracks (
        track_id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        opened_at INTEGER NOT NULL
      );
    `,
  },
  {
    // The MusicBrainz release the files are tagged with, as Navidrome reports it; identify takes it over a search.
    version: 57,
    sql: `ALTER TABLE albums ADD COLUMN mb_release_id TEXT;`,
  },
  {
    // Alias reads follow one hop; merging an artist that had aliases of its own left chains whose
    // far end showed under no artist. Depth-capped so a cycle can't recurse forever. A cycle
    // (A merged into B, then B into A) hid every member, so its first name becomes the artist.
    version: 58,
    sql: `
      WITH RECURSIVE walk(alias_name, canonical_name, depth) AS (
        SELECT alias_name, canonical_name, 0 FROM artist_aliases
        UNION ALL
        SELECT walk.alias_name, next.canonical_name, walk.depth + 1
        FROM walk JOIN artist_aliases next ON next.alias_name = walk.canonical_name
        WHERE walk.depth < 32
      )
      DELETE FROM artist_aliases WHERE alias_name IN (
        SELECT alias_name FROM walk GROUP BY alias_name
        HAVING SUM(canonical_name = alias_name) > 0 AND MIN(canonical_name) = alias_name
      );
      WITH RECURSIVE walk(alias_name, canonical_name, depth) AS (
        SELECT alias_name, canonical_name, 0 FROM artist_aliases
        UNION ALL
        SELECT walk.alias_name, next.canonical_name, walk.depth + 1
        FROM walk JOIN artist_aliases next ON next.alias_name = walk.canonical_name
        WHERE walk.depth < 32
      )
      UPDATE artist_aliases SET canonical_name = (
        SELECT canonical_name FROM walk WHERE walk.alias_name = artist_aliases.alias_name
        ORDER BY depth DESC LIMIT 1
      );
      DELETE FROM artist_aliases WHERE alias_name = canonical_name;
    `,
  },
  {
    // A cover the user picked online, kept beside the server's. The image file lives under app data,
    // named by server and album; the URL is kept to fetch it again or a larger copy.
    version: 59,
    sql: `
      CREATE TABLE IF NOT EXISTS album_cover_overrides (
        server_id TEXT NOT NULL,
        album_id TEXT NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT,
        full_url TEXT NOT NULL,
        width INTEGER,
        height INTEGER,
        mime TEXT,
        chosen_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, album_id)
      );
    `,
  },
  {
    // An album's stored tint was read from its cover, so it goes in the same write that changes which
    // cover shows; a separate reset could fail and leave the replaced cover's tint for good.
    version: 60,
    sql: `
      CREATE TRIGGER IF NOT EXISTS album_cover_chosen_resets_accent
      AFTER INSERT ON album_cover_overrides
      BEGIN
        UPDATE albums SET accent_color = NULL WHERE id = NEW.album_id AND server_id = NEW.server_id;
      END;
      CREATE TRIGGER IF NOT EXISTS album_cover_cleared_resets_accent
      AFTER DELETE ON album_cover_overrides
      BEGIN
        UPDATE albums SET accent_color = NULL WHERE id = OLD.album_id AND server_id = OLD.server_id;
      END;
    `,
  },
  {
    version: 61,
    sql: `
      ALTER TABLE albums ADD COLUMN release_date TEXT;
    `,
  },
  {
    version: 62,
    sql: `
      ALTER TABLE albums ADD COLUMN original_release_date TEXT;
      ALTER TABLE album_identity ADD COLUMN first_release_date TEXT;
    `,
  },
  {
    version: 63,
    sql: `
      CREATE TABLE album_release_lookups (
        album_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('deezer', 'itunes')),
        release_date TEXT,
        label TEXT,
        record_type TEXT,
        is_reissue INTEGER NOT NULL DEFAULT 0,
        looked_up_name TEXT NOT NULL,
        looked_up_artist TEXT,
        looked_up_year INTEGER,
        status TEXT NOT NULL CHECK (status IN ('found', 'none', 'failed')),
        checked_at INTEGER NOT NULL,
        PRIMARY KEY (album_id, server_id, source)
      );
    `,
  },
  {
    version: 64,
    sql: `
      ALTER TABLE artist_identity ADD COLUMN listenbrainz_listens INTEGER;
    `,
  },
  {
    version: 65,
    sql: `
      ALTER TABLE album_identity ADD COLUMN album_bio_release_group_id TEXT;
    `,
  },
  {
    version: 66,
    sql: `
      CREATE TABLE album_discogs (
        album_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        discogs_release_id INTEGER,
        label TEXT,
        catalog_number TEXT,
        country TEXT,
        styles_json TEXT,
        genres_json TEXT,
        looked_up_name TEXT NOT NULL,
        looked_up_artist TEXT,
        looked_up_year INTEGER,
        status TEXT NOT NULL CHECK (status IN ('found', 'none', 'failed')),
        checked_at INTEGER NOT NULL,
        PRIMARY KEY (album_id, server_id)
      );
    `,
  },
  {
    version: 67,
    sql: `
      CREATE TABLE track_tags_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('genre','mood')),
        raw_value TEXT NOT NULL,
        canonical_id TEXT,
        source TEXT NOT NULL CHECK (source IN ('server','lastfm','lastfm-track','manual','musicbrainz','musicbrainz-folksonomy','discogs')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(track_id, kind, raw_value, source)
      );
      INSERT INTO track_tags_new SELECT * FROM track_tags;
      DROP TABLE track_tags;
      ALTER TABLE track_tags_new RENAME TO track_tags;
      CREATE INDEX IF NOT EXISTS idx_track_tags_canonical ON track_tags(canonical_id);
      CREATE INDEX IF NOT EXISTS idx_track_tags_track ON track_tags(track_id);
    `,
  },
  {
    version: 68,
    sql: `
      ALTER TABLE artist_identity ADD COLUMN artist_type TEXT;
      ALTER TABLE artist_identity ADD COLUMN country_code TEXT;
      ALTER TABLE artist_identity ADD COLUMN begin_year INTEGER;
      ALTER TABLE artist_identity ADD COLUMN facts_source TEXT;
      ALTER TABLE artist_identity ADD COLUMN facts_mb_artist_id TEXT;
    `,
  },
  {
    version: 69,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_artists_server_name ON artists(server_id, name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_playlist_tracks_track ON playlist_tracks(track_id);
      CREATE INDEX IF NOT EXISTS idx_scrobble_queue_track ON scrobble_queue(track_id);
      CREATE INDEX IF NOT EXISTS idx_playlist_resume_track ON playlist_resume(last_track_id);
      CREATE INDEX IF NOT EXISTS idx_tracks_server_album ON tracks(server_id, album_id);
      DROP INDEX IF EXISTS idx_track_tags_track;
      DROP INDEX IF EXISTS idx_tracks_genre;
    `,
  },
  {
    version: 70,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_tracks_artist_nocase ON tracks(artist COLLATE NOCASE, server_id);
    `,
  },
  {
    version: 71,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_albums_year ON albums(year);
    `,
  },
  {
    version: 72,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_tag_mappings_canonical ON tag_mappings(canonical_id);
      CREATE INDEX IF NOT EXISTS idx_album_user_genres_canonical ON album_user_genres(canonical_id);
      CREATE INDEX IF NOT EXISTS idx_album_genre_exclusions_canonical ON album_genre_exclusions(canonical_id);
    `,
  },
  {
    version: 73,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_track_tags_raw_kind ON track_tags(raw_value, kind);
      UPDATE tag_mappings SET norm_value = LOWER(REPLACE(REPLACE(TRIM(raw_value), '-', ' '), '_', ' '))
        WHERE norm_value IS NOT LOWER(REPLACE(REPLACE(TRIM(raw_value), '-', ' '), '_', ' '));
    `,
  },
  {
    version: 74,
    sql: `
      DELETE FROM tracks_fts;
      INSERT INTO tracks_fts (rowid, id, title, artist, album, genre)
        SELECT t.rowid, t.id, t.title, COALESCE(t.artist, ''), a.name, COALESCE(t.genre, '')
        FROM tracks t JOIN albums a ON t.album_id = a.id;
    `,
  },
  {
    version: 75,
    sql: `
      CREATE TEMP TABLE artist_name_tags AS
        SELECT tt.id, t.album_id FROM track_tags tt
        JOIN tracks t ON t.id = tt.track_id
        LEFT JOIN albums a ON a.id = t.album_id
        WHERE tt.source IN ('lastfm', 'lastfm-track', 'musicbrainz', 'discogs', 'musicbrainz-folksonomy')
          AND LOWER(TRIM(tt.raw_value)) IN (LOWER(TRIM(t.artist)), LOWER(TRIM(t.album_artist)), LOWER(TRIM(a.artist)));
      UPDATE albums SET computed_at = NULL WHERE id IN (SELECT album_id FROM artist_name_tags);
      DELETE FROM track_tags WHERE id IN (SELECT id FROM artist_name_tags);
      DROP TABLE artist_name_tags;
    `,
  },
  {
    // Every spelling of a tag by its group key (`sqlNormExpression`, frozen here): mapping writes and the album strip.
    version: 76,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_track_tags_norm_kind
        ON track_tags(LOWER(REPLACE(REPLACE(TRIM(raw_value), '-', ' '), '_', ' ')), kind);
    `,
  },
  {
    // A file genre's place in the file's list (0 = first). The single genre read so far was the
    // first; forgetting the watermark makes the next sync read every track's full list once.
    version: 77,
    sql: `
      ALTER TABLE track_tags ADD COLUMN position INTEGER;
      UPDATE track_tags SET position = 0
        WHERE source = 'server'
          AND raw_value = (SELECT t.genre FROM tracks t WHERE t.id = track_tags.track_id);
      UPDATE servers SET last_scan_at = NULL, server_version = NULL, song_count = NULL;
      UPDATE albums SET tracks_read_scan = NULL;
    `,
  },
  {
    // Stored portraits were whole originals (up to 24 MB of base64 each), read into JS and decoded
    // at full size for a 300px tile. A pure cache: it refills scaled from Settings.
    version: 78,
    sql: `
      DELETE FROM artist_covers;
    `,
  },
];

/** Each statement of a block on its own; a trigger's body holds its own `;`, so it runs to its `END`. */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let pending = "";
  for (const part of sql.split(";")) {
    pending = pending ? `${pending};${part}` : part;
    const statement = pending.trim();
    if (/^CREATE\s+TRIGGER\b/i.test(statement) && !/\bEND$/i.test(statement)) continue;
    if (statement.length > 0) statements.push(statement);
    pending = "";
  }
  const rest = pending.trim();
  if (rest.length > 0) statements.push(rest);
  return statements;
}

/** Highest schema version this build can produce, and the ceiling the too-new guard compares against. */
export const LATEST_SCHEMA_VERSION = Math.max(...migrations.map((m) => m.version));
