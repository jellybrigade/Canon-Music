use super::LibraryWriteStore;
use rusqlite::{params, Connection};

/// Track-keyed tables that go with their server. Mirrors (and is swept against)
/// `purgedTrackIdTables()` in src/db/trackIdTables.ts. Matched by id prefix, not through
/// `tracks`: scrobbles outlive a track prune, so their track row may be long gone.
const PURGED_TRACK_ID_TABLES: &[(&str, &str)] = &[
    ("tracks_fts", "id"),
    ("track_tags", "track_id"),
    ("loved_tracks", "track_id"),
    ("playlist_tracks", "track_id"),
    ("tag_issues", "track_id"),
    ("lyrics", "track_id"),
    ("waveform_cache", "track_id"),
    ("recent_tracks", "track_id"),
    ("scrobble_queue", "track_id"),
    ("scrobble_history", "track_id"),
    ("playlist_resume", "last_track_id"),
];

/// Dependants first, each bound to the server id as `?1`. Global or artist-name-keyed user
/// tables (artist_identity/covers/aliases, radio_signal_cache, tag_mappings, user_tree_nodes) are spared.
const SERVER_OWNED_DELETES: &[&str] = &[
    "DELETE FROM tracks WHERE server_id = ?1",
    "DELETE FROM loved_albums WHERE album_id IN (SELECT id FROM albums WHERE server_id = ?1)",
    "DELETE FROM album_genres WHERE album_id IN (SELECT id FROM albums WHERE server_id = ?1)",
    "DELETE FROM album_unresolved_genres WHERE album_id IN (SELECT id FROM albums WHERE server_id = ?1)",
    "DELETE FROM album_genre_exclusions WHERE album_id IN (SELECT id FROM albums WHERE server_id = ?1)",
    "DELETE FROM album_user_genres WHERE album_id IN (SELECT id FROM albums WHERE server_id = ?1)",
    "DELETE FROM album_identity WHERE album_id IN (SELECT id FROM albums WHERE server_id = ?1)",
    "DELETE FROM album_covers WHERE album_id IN (SELECT id FROM albums WHERE server_id = ?1)",
    "DELETE FROM album_release_lookups WHERE server_id = ?1",
    "DELETE FROM album_discogs WHERE server_id = ?1",
    "DELETE FROM album_cover_overrides WHERE server_id = ?1",
    "DELETE FROM albums WHERE server_id = ?1",
    "DELETE FROM playlist_resume WHERE playlist_id IN (SELECT id FROM playlists WHERE server_id = ?1)",
    "DELETE FROM playlist_tracks WHERE playlist_id IN (SELECT id FROM playlists WHERE server_id = ?1)",
    "DELETE FROM playlists WHERE server_id = ?1",
    "DELETE FROM artists WHERE server_id = ?1",
    "DELETE FROM pinned_albums WHERE server_id = ?1",
    "DELETE FROM pinned_artists WHERE server_id = ?1",
    "DELETE FROM recent_albums WHERE server_id = ?1",
    "DELETE FROM recent_artists WHERE server_id = ?1",
    "DELETE FROM servers WHERE id = ?1",
];

/// Every row the server owns, its per-server settings (`settings_keys`, named by the TS key
/// builders) and its `servers` row, in one transaction: a purge cut short leaves nothing half gone.
#[tauri::command]
pub fn purge_server(
    app: tauri::AppHandle,
    state: tauri::State<LibraryWriteStore>,
    server_id: String,
    settings_keys: Vec<String>,
) -> Result<(), String> {
    state.with_conn(&app, |conn| {
        purge_server_in(conn, &server_id, &settings_keys)
    })
}

fn purge_server_in(
    conn: &mut Connection,
    server_id: &str,
    settings_keys: &[String],
) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let prefix = format!("{server_id}:");
    let prefix_length = i64::try_from(prefix.chars().count()).map_err(|e| e.to_string())?;
    for (table, column) in PURGED_TRACK_ID_TABLES {
        tx.execute(
            &format!("DELETE FROM {table} WHERE substr({column}, 1, ?2) = ?1"),
            params![prefix, prefix_length],
        )
        .map_err(|e| e.to_string())?;
    }
    for sql in SERVER_OWNED_DELETES {
        tx.execute(sql, params![server_id])
            .map_err(|e| e.to_string())?;
    }
    for key in settings_keys {
        tx.execute("DELETE FROM settings WHERE key = ?1", params![key])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Only the columns the purge reads; src/db/migrations.ts owns the real schema.
    const PURGE_FIXTURE_DDL: &str = "
        CREATE TABLE servers (id TEXT PRIMARY KEY);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE albums (id TEXT PRIMARY KEY, server_id TEXT NOT NULL);
        CREATE TABLE tracks (id TEXT PRIMARY KEY, server_id TEXT NOT NULL, album_id TEXT);
        CREATE TABLE artists (id TEXT PRIMARY KEY, server_id TEXT NOT NULL);
        CREATE TABLE playlists (id TEXT PRIMARY KEY, server_id TEXT NOT NULL);
        CREATE TABLE playlist_tracks (playlist_id TEXT NOT NULL, track_id TEXT NOT NULL);
        CREATE TABLE playlist_resume (playlist_id TEXT PRIMARY KEY, last_track_id TEXT NOT NULL);
        CREATE TABLE tracks_fts (id TEXT);
        CREATE TABLE track_tags (track_id TEXT NOT NULL);
        CREATE TABLE loved_tracks (track_id TEXT PRIMARY KEY);
        CREATE TABLE loved_albums (album_id TEXT PRIMARY KEY);
        CREATE TABLE tag_issues (track_id TEXT NOT NULL);
        CREATE TABLE lyrics (track_id TEXT PRIMARY KEY);
        CREATE TABLE waveform_cache (track_id TEXT PRIMARY KEY);
        CREATE TABLE recent_tracks (track_id TEXT PRIMARY KEY, server_id TEXT NOT NULL);
        CREATE TABLE scrobble_queue (track_id TEXT NOT NULL);
        CREATE TABLE scrobble_history (track_id TEXT NOT NULL);
        CREATE TABLE album_genres (album_id TEXT NOT NULL);
        CREATE TABLE album_unresolved_genres (album_id TEXT NOT NULL);
        CREATE TABLE album_genre_exclusions (album_id TEXT NOT NULL);
        CREATE TABLE album_user_genres (album_id TEXT NOT NULL);
        CREATE TABLE album_identity (album_id TEXT PRIMARY KEY);
        CREATE TABLE album_covers (album_id TEXT PRIMARY KEY);
        CREATE TABLE album_release_lookups (album_id TEXT NOT NULL, server_id TEXT NOT NULL);
        CREATE TABLE album_discogs (album_id TEXT NOT NULL, server_id TEXT NOT NULL);
        CREATE TABLE album_cover_overrides (server_id TEXT NOT NULL, album_id TEXT NOT NULL);
        CREATE TABLE pinned_albums (album_id TEXT NOT NULL, server_id TEXT NOT NULL);
        CREATE TABLE pinned_artists (server_id TEXT NOT NULL, artist_name TEXT NOT NULL);
        CREATE TABLE recent_albums (album_id TEXT NOT NULL, server_id TEXT NOT NULL);
        CREATE TABLE recent_artists (server_id TEXT NOT NULL, artist_name TEXT NOT NULL);
        CREATE TABLE artist_aliases (alias_name TEXT PRIMARY KEY, canonical_name TEXT NOT NULL);
    ";

    /// Every table the purge writes, with how many rows of `server` it holds.
    const OWNED_TABLES: &[&str] = &[
        "servers",
        "albums",
        "tracks",
        "artists",
        "playlists",
        "playlist_tracks",
        "playlist_resume",
        "tracks_fts",
        "track_tags",
        "loved_tracks",
        "loved_albums",
        "tag_issues",
        "lyrics",
        "waveform_cache",
        "recent_tracks",
        "scrobble_queue",
        "scrobble_history",
        "album_genres",
        "album_unresolved_genres",
        "album_genre_exclusions",
        "album_user_genres",
        "album_identity",
        "album_covers",
        "album_release_lookups",
        "album_discogs",
        "album_cover_overrides",
        "pinned_albums",
        "pinned_artists",
        "recent_albums",
        "recent_artists",
    ];

    fn fixture_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(PURGE_FIXTURE_DDL).expect("ddl");
        conn
    }

    fn seed_server(conn: &Connection, server: &str) {
        let album = format!("{server}:al-1");
        let track = format!("{server}:tr-1");
        let playlist = format!("{server}:pl-1");
        conn.execute_batch(&format!(
            "INSERT INTO servers VALUES ('{server}');
             INSERT INTO settings VALUES ('server.opensub_extensions.{server}', '[]');
             INSERT INTO albums VALUES ('{album}', '{server}');
             INSERT INTO tracks VALUES ('{track}', '{server}', '{album}');
             INSERT INTO artists VALUES ('{server}-ar', '{server}');
             INSERT INTO playlists VALUES ('{playlist}', '{server}');
             INSERT INTO playlist_tracks VALUES ('{playlist}', '{track}');
             INSERT INTO playlist_resume VALUES ('{playlist}', '{track}');
             INSERT INTO tracks_fts VALUES ('{track}');
             INSERT INTO track_tags VALUES ('{track}');
             INSERT INTO loved_tracks VALUES ('{track}');
             INSERT INTO loved_albums VALUES ('{album}');
             INSERT INTO tag_issues VALUES ('{track}');
             INSERT INTO lyrics VALUES ('{track}');
             INSERT INTO waveform_cache VALUES ('{track}');
             INSERT INTO recent_tracks VALUES ('{track}', '{server}');
             INSERT INTO scrobble_queue VALUES ('{track}');
             INSERT INTO scrobble_history VALUES ('{track}');
             INSERT INTO album_genres VALUES ('{album}');
             INSERT INTO album_unresolved_genres VALUES ('{album}');
             INSERT INTO album_genre_exclusions VALUES ('{album}');
             INSERT INTO album_user_genres VALUES ('{album}');
             INSERT INTO album_identity VALUES ('{album}');
             INSERT INTO album_covers VALUES ('{album}');
             INSERT INTO album_release_lookups VALUES ('{album}', '{server}');
             INSERT INTO album_discogs VALUES ('{album}', '{server}');
             INSERT INTO album_cover_overrides VALUES ('{server}', '{album}');
             INSERT INTO pinned_albums VALUES ('{album}', '{server}');
             INSERT INTO pinned_artists VALUES ('{server}', 'Artist');
             INSERT INTO recent_albums VALUES ('{album}', '{server}');
             INSERT INTO recent_artists VALUES ('{server}', 'Artist');"
        ))
        .expect("seed");
    }

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .expect("count")
    }

    fn keys(server: &str) -> Vec<String> {
        vec![format!("server.opensub_extensions.{server}")]
    }

    #[test]
    fn removes_every_row_the_server_owns_and_its_servers_row() {
        let mut conn = fixture_conn();
        seed_server(&conn, "srv-a");
        purge_server_in(&mut conn, "srv-a", &keys("srv-a")).expect("purge");
        for table in OWNED_TABLES {
            assert_eq!((*table, count(&conn, table)), (*table, 0));
        }
        assert_eq!(count(&conn, "settings"), 0);
    }

    #[test]
    fn leaves_another_server_and_unowned_tables_intact() {
        let mut conn = fixture_conn();
        seed_server(&conn, "srv-a");
        seed_server(&conn, "srv-b");
        conn.execute_batch("INSERT INTO artist_aliases VALUES ('artist', 'Artist');")
            .expect("alias");
        purge_server_in(&mut conn, "srv-a", &keys("srv-a")).expect("purge");
        for table in OWNED_TABLES {
            assert_eq!((*table, count(&conn, table)), (*table, 1));
        }
        assert_eq!(count(&conn, "settings"), 1);
        assert_eq!(count(&conn, "artist_aliases"), 1);
    }

    #[test]
    fn matches_track_ids_by_the_whole_server_prefix() {
        let mut conn = fixture_conn();
        conn.execute_batch(
            "INSERT INTO scrobble_history VALUES ('srv:gone');
             INSERT INTO scrobble_history VALUES ('srv-2:gone');
             INSERT INTO scrobble_history VALUES ('s_v:gone');",
        )
        .expect("seed");
        purge_server_in(&mut conn, "srv", &[]).expect("purge");
        assert_eq!(count(&conn, "scrobble_history"), 2);
        purge_server_in(&mut conn, "s%v", &[]).expect("purge");
        assert_eq!(count(&conn, "scrobble_history"), 2);
    }

    #[test]
    fn a_purge_that_fails_part_way_leaves_every_row_in_place() {
        let mut conn = fixture_conn();
        seed_server(&conn, "srv-a");
        conn.execute_batch("DROP TABLE recent_artists;")
            .expect("drop");
        assert!(purge_server_in(&mut conn, "srv-a", &keys("srv-a")).is_err());
        for table in OWNED_TABLES
            .iter()
            .filter(|table| **table != "recent_artists")
        {
            assert_eq!((*table, count(&conn, table)), (*table, 1));
        }
        assert_eq!(count(&conn, "settings"), 1);
    }
}
