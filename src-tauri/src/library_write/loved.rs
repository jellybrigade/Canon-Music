use super::LibraryWriteStore;
use rusqlite::{params, Transaction};
use std::collections::HashSet;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LovedReplace {
    pub server_id: String,
    pub album_ids: Vec<String>,
    pub track_ids: Vec<String>,
    /// Ids the user loved or unloved after the starred list was fetched: their row is newer than it.
    pub kept_ids: Vec<String>,
}

/// Makes one server's loved albums and tracks match the server's starred lists, touching only
/// the rows that differ, in one transaction so a reader never sees the set half rewritten.
/// Returns whether anything was written.
#[tauri::command]
pub fn replace_loved(
    app: tauri::AppHandle,
    state: tauri::State<LibraryWriteStore>,
    replace: LovedReplace,
) -> Result<bool, String> {
    state.with_conn(&app, |conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let kept: HashSet<&str> = replace.kept_ids.iter().map(String::as_str).collect();
        let albums_changed = replace_owned_ids(
            &tx,
            ("loved_albums", "album_id"),
            &replace.server_id,
            &replace.album_ids,
            &kept,
        )?;
        let tracks_changed = replace_owned_ids(
            &tx,
            ("loved_tracks", "track_id"),
            &replace.server_id,
            &replace.track_ids,
            &kept,
        )?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(albums_changed || tracks_changed)
    })
}

/// Rows owned by `server_id` (ids prefixed `server_id:`) become `wanted`, except `kept` ids, which stay as they are.
fn replace_owned_ids(
    tx: &Transaction,
    (table, column): (&str, &str),
    server_id: &str,
    wanted: &[String],
    kept: &HashSet<&str>,
) -> Result<bool, String> {
    // `;` sorts right after `:`, so the range is exactly the ids starting `server_id:`.
    let (low, high) = (format!("{server_id}:"), format!("{server_id};"));
    let existing: HashSet<String> = tx
        .prepare(&format!(
            "SELECT {column} FROM {table} WHERE {column} >= ?1 AND {column} < ?2"
        ))
        .and_then(|mut statement| {
            statement
                .query_map(params![low, high], |row| row.get(0))?
                .collect()
        })
        .map_err(|e| e.to_string())?;
    let wanted: HashSet<&str> = wanted.iter().map(String::as_str).collect();
    let mut changed = false;
    for id in existing.iter().map(String::as_str) {
        if !wanted.contains(id) && !kept.contains(id) {
            tx.execute(&format!("DELETE FROM {table} WHERE {column} = ?1"), [id])
                .map_err(|e| e.to_string())?;
            changed = true;
        }
    }
    for id in wanted {
        if !existing.contains(id) && !kept.contains(id) {
            tx.execute(
                &format!("INSERT OR IGNORE INTO {table} ({column}) VALUES (?1)"),
                [id],
            )
            .map_err(|e| e.to_string())?;
            changed = true;
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    const LOVED_FIXTURE_DDL: &str = "
        CREATE TABLE loved_tracks (track_id TEXT PRIMARY KEY);
        CREATE TABLE loved_albums (album_id TEXT PRIMARY KEY);
    ";

    fn fixture_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(LOVED_FIXTURE_DDL).expect("ddl");
        conn
    }

    fn strings(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    fn replace_tracks(conn: &mut Connection, wanted: &[&str], kept: &[&str]) -> bool {
        let tx = conn.transaction().expect("tx");
        let changed = replace_owned_ids(
            &tx,
            ("loved_tracks", "track_id"),
            "srv",
            &strings(wanted),
            &kept.iter().copied().collect(),
        )
        .expect("replace");
        tx.commit().expect("commit");
        changed
    }

    fn loved_tracks(conn: &Connection) -> Vec<String> {
        let mut statement = conn
            .prepare("SELECT track_id FROM loved_tracks ORDER BY track_id")
            .expect("prepare");
        statement
            .query_map([], |row| row.get(0))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    #[test]
    fn writes_only_the_difference_and_reports_it() {
        let mut conn = fixture_conn();
        conn.execute_batch("INSERT INTO loved_tracks VALUES ('srv:a'), ('srv:b');")
            .expect("seed");
        assert!(replace_tracks(&mut conn, &["srv:b", "srv:c"], &[]));
        assert_eq!(loved_tracks(&conn), strings(&["srv:b", "srv:c"]));
        assert!(!replace_tracks(&mut conn, &["srv:c", "srv:b"], &[]));
    }

    #[test]
    fn leaves_another_server_alone_even_one_sharing_the_prefix() {
        let mut conn = fixture_conn();
        conn.execute_batch("INSERT INTO loved_tracks VALUES ('srv-2:a'), ('srv:a');")
            .expect("seed");
        replace_tracks(&mut conn, &[], &[]);
        assert_eq!(loved_tracks(&conn), strings(&["srv-2:a"]));
    }

    #[test]
    fn keeps_a_love_or_unlove_made_after_the_fetch() {
        let mut conn = fixture_conn();
        // Loved locally after the fetch (absent from the starred list), unloved locally after it (present).
        conn.execute_batch("INSERT INTO loved_tracks VALUES ('srv:new');")
            .expect("seed");
        let changed = replace_tracks(&mut conn, &["srv:gone"], &["srv:new", "srv:gone"]);
        assert!(!changed);
        assert_eq!(loved_tracks(&conn), strings(&["srv:new"]));
    }
}
