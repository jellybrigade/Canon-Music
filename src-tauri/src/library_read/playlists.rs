use super::LibraryReadStore;
use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Serialize)]
pub struct PlaylistRowDto {
    id: String,
    server_id: String,
    name: String,
    comment: Option<String>,
    track_count: i64,
    cover_art_url: Option<String>,
    // A custom cover is a data URI of up to ~100KB; rows carry only its revision, and
    // `get_playlist_cover` reads the image for the covers on screen.
    custom_cover_revision: Option<String>,
    is_smart: i64,
    rules_json: Option<String>,
}

#[tauri::command]
pub fn get_playlists(
    app: tauri::AppHandle,
    state: tauri::State<LibraryReadStore>,
) -> Result<Vec<PlaylistRowDto>, String> {
    state.with_active_server(&app, query_playlists)
}

#[tauri::command]
pub fn get_playlist_cover(
    app: tauri::AppHandle,
    state: tauri::State<LibraryReadStore>,
    playlist_id: String,
) -> Result<Option<String>, String> {
    state.with_active_server(&app, |conn, server_id| {
        query_playlist_cover(conn, server_id, &playlist_id)
    })
}

/// Names one cover image, so a changed cover is a new key and an unchanged one stays cached.
fn cover_revision(data: &str) -> String {
    Sha256::digest(data.as_bytes())[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn query_playlist_cover(
    conn: &Connection,
    server_id: &str,
    playlist_id: &str,
) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT custom_cover_data FROM playlists WHERE id = ? AND server_id = ?",
        [playlist_id, server_id],
        |row| row.get::<_, Option<String>>(0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(|e| e.to_string())
}

fn query_playlists(conn: &Connection, server_id: &str) -> Result<Vec<PlaylistRowDto>, String> {
    let sql = "SELECT id, server_id, name, comment, track_count, cover_art_url,
                custom_cover_data, is_smart, rules_json
         FROM playlists
         WHERE server_id = ?
         ORDER BY name COLLATE NOCASE, id";
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([server_id], |row| {
            Ok(PlaylistRowDto {
                id: row.get(0)?,
                server_id: row.get(1)?,
                name: row.get(2)?,
                comment: row.get(3)?,
                track_count: row.get::<_, Option<i64>>(4)?.unwrap_or(0),
                cover_art_url: row.get(5)?,
                custom_cover_revision: row
                    .get::<_, Option<String>>(6)?
                    .as_deref()
                    .map(cover_revision),
                is_smart: row.get::<_, Option<i64>>(7)?.unwrap_or(0),
                rules_json: row.get(8)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library_read::test_fixtures::*;

    #[test]
    fn only_the_requested_servers_playlists_are_listed() {
        let conn = fixture_conn();
        conn.execute_batch(
            "INSERT INTO playlists (id, server_id, name, track_count, is_smart) VALUES
               ('s1:p', 's1', 'Alpha', 3, 0),
               ('s2:p', 's2', 'Beta',  1, 0)",
        )
        .expect("seed");

        let rows = query_playlists(&conn, "s2").expect("query");
        let owners: Vec<(&str, &str)> = rows
            .iter()
            .map(|r| (r.id.as_str(), r.server_id.as_str()))
            .collect();
        assert_eq!(owners, [("s2:p", "s2")]);
    }

    #[test]
    fn a_playlist_with_null_track_count_or_is_smart_reads_as_zero() {
        let conn = fixture_conn();
        conn.execute(
            "INSERT INTO playlists (id, server_id, name, track_count, is_smart)
             VALUES ('s1:p', 's1', 'Legacy', NULL, NULL)",
            [],
        )
        .expect("seed");

        let rows = query_playlists(&conn, "s1").expect("query");
        assert_eq!(rows[0].track_count, 0);
        assert_eq!(rows[0].is_smart, 0);
    }

    #[test]
    fn canon_owned_playlist_columns_are_returned_alongside_the_server_owned_ones() {
        let conn = fixture_conn();
        conn.execute(
            "INSERT INTO playlists
               (id, server_id, name, comment, track_count, cover_art_url, custom_cover_data,
                is_smart, rules_json)
             VALUES ('s1:p','s1','Smart','note',4,'art://x','data:png',1,'{\"a\":1}')",
            [],
        )
        .expect("seed");

        let p = &query_playlists(&conn, "s1").expect("query")[0];
        assert_eq!(p.comment.as_deref(), Some("note"));
        assert_eq!(p.cover_art_url.as_deref(), Some("art://x"));
        assert_eq!(
            p.custom_cover_revision.as_deref(),
            Some(cover_revision("data:png").as_str())
        );
        assert_eq!(p.is_smart, 1);
        assert_eq!(p.rules_json.as_deref(), Some("{\"a\":1}"));
    }

    #[test]
    fn the_list_names_a_custom_cover_by_revision_without_its_image() {
        let conn = fixture_conn();
        conn.execute_batch(
            "INSERT INTO playlists (id, server_id, name, custom_cover_data) VALUES
               ('s1:a', 's1', 'A', 'data:image/jpeg;base64,AAAA'),
               ('s1:b', 's1', 'B', 'data:image/jpeg;base64,BBBB'),
               ('s1:c', 's1', 'C', NULL)",
        )
        .expect("seed");

        let rows = query_playlists(&conn, "s1").expect("query");
        let revisions: Vec<Option<&str>> = rows
            .iter()
            .map(|r| r.custom_cover_revision.as_deref())
            .collect();
        assert!(revisions[0].is_some() && revisions[1].is_some() && revisions[0] != revisions[1]);
        assert_eq!(revisions[2], None);
        let json = serde_json::to_string(&rows).expect("serialize");
        assert!(!json.contains("base64"));
    }

    #[test]
    fn a_playlist_cover_is_read_only_from_its_own_server() {
        let conn = fixture_conn();
        conn.execute_batch(
            "INSERT INTO playlists (id, server_id, name, custom_cover_data) VALUES
               ('s1:a', 's1', 'A', 'data:a'),
               ('s1:b', 's1', 'B', NULL)",
        )
        .expect("seed");

        assert_eq!(
            query_playlist_cover(&conn, "s1", "s1:a").expect("query"),
            Some("data:a".into())
        );
        assert_eq!(
            query_playlist_cover(&conn, "s2", "s1:a").expect("query"),
            None
        );
        assert_eq!(
            query_playlist_cover(&conn, "s1", "s1:b").expect("query"),
            None
        );
        assert_eq!(
            query_playlist_cover(&conn, "s1", "gone").expect("query"),
            None
        );
    }
}
