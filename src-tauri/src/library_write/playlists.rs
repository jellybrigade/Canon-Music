use super::LibraryWriteStore;
use rusqlite::{Connection, TransactionBehavior};

#[tauri::command]
pub fn playlist_append_tracks(
    app: tauri::AppHandle,
    state: tauri::State<LibraryWriteStore>,
    playlist_id: String,
    track_ids: Vec<String>,
) -> Result<(), String> {
    state.with_conn(&app, |conn| {
        append_playlist_tracks(conn, &playlist_id, &track_ids)
    })
}

/// Reads the end of the list and writes after it in one locked transaction, so two adds in
/// flight can't both claim the same position.
fn append_playlist_tracks(
    conn: &mut Connection,
    playlist_id: &str,
    track_ids: &[String],
) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let next_position: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(position), -1) + 1 FROM playlist_tracks WHERE playlist_id = ?",
            [playlist_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    {
        let mut insert = tx
            .prepare(
                "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
            )
            .map_err(|e| e.to_string())?;
        for (position, track_id) in (next_position..).zip(track_ids) {
            insert
                .execute(rusqlite::params![playlist_id, track_id, position])
                .map_err(|e| e.to_string())?;
        }
    }
    let added = i64::try_from(track_ids.len()).map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE playlists SET track_count = COALESCE(track_count, 0) + ? WHERE id = ?",
        rusqlite::params![added, playlist_id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn playlist_remove_track(
    app: tauri::AppHandle,
    state: tauri::State<LibraryWriteStore>,
    playlist_id: String,
    position: i64,
) -> Result<(), String> {
    state.with_conn(&app, |conn| {
        remove_playlist_track(conn, &playlist_id, position)
    })
}

fn remove_playlist_track(
    conn: &mut Connection,
    playlist_id: &str,
    position: i64,
) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM playlist_tracks WHERE playlist_id = ? AND position = ?",
        rusqlite::params![playlist_id, position],
    )
    .map_err(|e| e.to_string())?;
    // Close the gap: `position` is the server's songIndexToRemove, so a hole makes the next
    // removal hit the wrong track. Two passes via negative positions to dodge the PK.
    tx.execute(
        "UPDATE playlist_tracks SET position = -(position - 1) WHERE playlist_id = ? AND position > ?",
        rusqlite::params![playlist_id, position],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE playlist_tracks SET position = -position WHERE playlist_id = ? AND position < 0",
        [playlist_id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE playlists SET track_count = MAX(0, track_count - 1) WHERE id = ?",
        [playlist_id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn playlist_delete(
    app: tauri::AppHandle,
    state: tauri::State<LibraryWriteStore>,
    playlist_id: String,
) -> Result<(), String> {
    state.with_conn(&app, |conn| delete_playlist(conn, &playlist_id))
}

/// A playlist goes with its tracks and resume point, or not at all.
fn delete_playlist(conn: &mut Connection, playlist_id: &str) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for sql in [
        "DELETE FROM playlist_tracks WHERE playlist_id = ?",
        "DELETE FROM playlist_resume WHERE playlist_id = ?",
        "DELETE FROM playlists WHERE id = ?",
    ] {
        tx.execute(sql, [playlist_id]).map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn playlist_replace_tracks(
    app: tauri::AppHandle,
    state: tauri::State<LibraryWriteStore>,
    playlist_id: String,
    track_ids: Vec<String>,
) -> Result<(), String> {
    state.with_conn(&app, |conn| {
        replace_playlist_tracks(conn, &playlist_id, &track_ids)
    })
}

/// Swaps the whole list and its count in one transaction, so a failure never leaves half a list.
fn replace_playlist_tracks(
    conn: &mut Connection,
    playlist_id: &str,
    track_ids: &[String],
) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM playlist_tracks WHERE playlist_id = ?",
        [playlist_id],
    )
    .map_err(|e| e.to_string())?;
    {
        let mut insert = tx
            .prepare(
                "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
            )
            .map_err(|e| e.to_string())?;
        for (position, track_id) in (0_i64..).zip(track_ids) {
            insert
                .execute(rusqlite::params![playlist_id, track_id, position])
                .map_err(|e| e.to_string())?;
        }
    }
    let count = i64::try_from(track_ids.len()).map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE playlists SET track_count = ? WHERE id = ?",
        rusqlite::params![count, playlist_id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Only the two tables this command writes. src/db/migrations.ts owns the real schema;
    // the PRIMARY KEY (playlist_id, position) is the load-bearing part - it is what forces
    // the compaction through negative space rather than a single in-place decrement.
    const FIXTURE_DDL: &str = "
        CREATE TABLE playlists (
          id TEXT PRIMARY KEY, server_id TEXT NOT NULL, name TEXT NOT NULL,
          track_count INTEGER
        );
        CREATE TABLE playlist_tracks (
          playlist_id TEXT NOT NULL, track_id TEXT NOT NULL, position INTEGER NOT NULL,
          PRIMARY KEY (playlist_id, position)
        );
        CREATE TABLE playlist_resume (
          playlist_id TEXT NOT NULL PRIMARY KEY, last_track_id TEXT NOT NULL,
          track_position INTEGER NOT NULL
        );
    ";

    fn fixture_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(FIXTURE_DDL).expect("ddl");
        conn
    }

    fn seed_playlist(conn: &Connection, id: &str, server_id: &str, track_ids: &[&str]) {
        conn.execute(
            "INSERT INTO playlists (id, server_id, name, track_count) VALUES (?, ?, ?, ?)",
            rusqlite::params![id, server_id, id, track_ids.len() as i64],
        )
        .expect("seed playlist");
        for (position, track_id) in track_ids.iter().enumerate() {
            conn.execute(
                "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
                rusqlite::params![id, track_id, position as i64],
            )
            .expect("seed playlist track");
        }
    }

    fn rows_of(conn: &Connection, playlist_id: &str) -> Vec<(i64, String)> {
        let mut stmt = conn
            .prepare(
                "SELECT position, track_id FROM playlist_tracks
                 WHERE playlist_id = ? ORDER BY position ASC",
            )
            .expect("prepare");
        let rows = stmt
            .query_map([playlist_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query")
            .collect::<rusqlite::Result<Vec<(i64, String)>>>()
            .expect("collect");
        rows
    }

    fn track_count_of(conn: &Connection, playlist_id: &str) -> i64 {
        conn.query_row(
            "SELECT track_count FROM playlists WHERE id = ?",
            [playlist_id],
            |row| row.get(0),
        )
        .expect("track_count")
    }

    #[test]
    fn appending_twice_puts_each_batch_after_the_last_and_counts_every_row() {
        // Two adds read the same MAX(position) when run as separate statements, so the second
        // insert was ignored on the key while the count still rose.
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a"]);

        append_playlist_tracks(&mut conn, "srv-a:p", &["b".to_string()]).expect("append");
        append_playlist_tracks(&mut conn, "srv-a:p", &["c".to_string(), "b".to_string()])
            .expect("append");

        assert_eq!(
            rows_of(&conn, "srv-a:p"),
            [
                (0, "a".to_string()),
                (1, "b".to_string()),
                (2, "c".to_string()),
                (3, "b".to_string())
            ]
        );
        assert_eq!(track_count_of(&conn, "srv-a:p"), 4);
    }

    #[test]
    fn appending_to_an_empty_playlist_starts_at_zero() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &[]);

        append_playlist_tracks(&mut conn, "srv-a:p", &["a".to_string()]).expect("append");

        assert_eq!(rows_of(&conn, "srv-a:p"), [(0, "a".to_string())]);
        assert_eq!(track_count_of(&conn, "srv-a:p"), 1);
    }

    #[test]
    fn a_failed_append_leaves_rows_and_count_as_they_were() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a"]);
        conn.execute_batch(
            "CREATE TRIGGER fail_count BEFORE UPDATE ON playlists
             BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        )
        .expect("trigger");

        let err = append_playlist_tracks(&mut conn, "srv-a:p", &["b".to_string()])
            .expect_err("must fail");
        assert!(err.contains("boom"), "original error must survive: {err}");

        assert_eq!(rows_of(&conn, "srv-a:p"), [(0, "a".to_string())]);
        assert_eq!(track_count_of(&conn, "srv-a:p"), 1);
    }

    #[test]
    fn removing_a_middle_track_closes_the_hole_it_left() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b", "c", "d"]);

        remove_playlist_track(&mut conn, "srv-a:p", 1).expect("remove");

        assert_eq!(
            rows_of(&conn, "srv-a:p"),
            [
                (0, "a".to_string()),
                (1, "c".to_string()),
                (2, "d".to_string())
            ]
        );
        assert_eq!(track_count_of(&conn, "srv-a:p"), 3);
    }

    #[test]
    fn removing_position_zero_compacts_the_row_that_lands_on_negative_zero() {
        // The negative-space pass maps position 1 to -(1-1) = 0, which is not negative, so
        // the second pass skips it. Correct only because position 0 was just deleted; if
        // positions ever become 1-based this breaks silently.
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b", "c"]);

        remove_playlist_track(&mut conn, "srv-a:p", 0).expect("remove");

        assert_eq!(
            rows_of(&conn, "srv-a:p"),
            [(0, "b".to_string()), (1, "c".to_string())]
        );
    }

    #[test]
    fn removing_the_last_track_leaves_the_survivors_alone() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b", "c"]);

        remove_playlist_track(&mut conn, "srv-a:p", 2).expect("remove");

        assert_eq!(
            rows_of(&conn, "srv-a:p"),
            [(0, "a".to_string()), (1, "b".to_string())]
        );
    }

    #[test]
    fn removing_the_only_track_empties_the_playlist() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a"]);

        remove_playlist_track(&mut conn, "srv-a:p", 0).expect("remove");

        assert!(rows_of(&conn, "srv-a:p").is_empty());
        assert_eq!(track_count_of(&conn, "srv-a:p"), 0);
    }

    #[test]
    fn a_pre_existing_hole_is_healed_rather_than_preserved() {
        let mut conn = fixture_conn();
        conn.execute(
            "INSERT INTO playlists (id, server_id, name, track_count) VALUES ('srv-a:p','srv-a','p',3)",
            [],
        )
        .expect("seed");
        for (track_id, position) in [("a", 0), ("c", 2), ("d", 3)] {
            conn.execute(
                "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES ('srv-a:p', ?, ?)",
                rusqlite::params![track_id, position],
            )
            .expect("seed row");
        }

        remove_playlist_track(&mut conn, "srv-a:p", 1).expect("remove");

        assert_eq!(
            rows_of(&conn, "srv-a:p"),
            [
                (0, "a".to_string()),
                (1, "c".to_string()),
                (2, "d".to_string())
            ]
        );
    }

    #[test]
    fn a_long_playlist_compacts_without_hitting_the_position_primary_key() {
        // The two negative-space passes exist because a single in-place decrement collides
        // with the row still holding the target position whenever SQLite scans descending.
        let mut conn = fixture_conn();
        let ids: Vec<String> = (0..200).map(|i| format!("t{i}")).collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        seed_playlist(&conn, "srv-a:p", "srv-a", &refs);

        remove_playlist_track(&mut conn, "srv-a:p", 0).expect("remove");

        let rows = rows_of(&conn, "srv-a:p");
        assert_eq!(rows.len(), 199);
        assert_eq!(
            rows.iter().map(|r| r.0).collect::<Vec<i64>>(),
            (0..199).collect::<Vec<i64>>()
        );
        assert_eq!(rows[0].1, "t1");
    }

    #[test]
    fn another_playlist_is_untouched() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b", "c"]);
        seed_playlist(&conn, "srv-b:p", "srv-b", &["x", "y", "z"]);

        remove_playlist_track(&mut conn, "srv-a:p", 0).expect("remove");

        assert_eq!(
            rows_of(&conn, "srv-b:p"),
            [
                (0, "x".to_string()),
                (1, "y".to_string()),
                (2, "z".to_string())
            ]
        );
        assert_eq!(track_count_of(&conn, "srv-b:p"), 3);
    }

    #[test]
    fn track_count_clamps_at_zero_rather_than_going_negative() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &[]);

        remove_playlist_track(&mut conn, "srv-a:p", 0).expect("remove");

        assert_eq!(track_count_of(&conn, "srv-a:p"), 0);
    }

    #[test]
    fn a_position_that_does_not_exist_still_decrements_the_count() {
        // Pinned deliberately: the DELETE matches nothing but the count still moves. The
        // server was told to remove that index too, so a mismatch is a symptom of the
        // caller. Flip this if track_count ever becomes derived.
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b"]);

        remove_playlist_track(&mut conn, "srv-a:p", 9).expect("remove");

        assert_eq!(rows_of(&conn, "srv-a:p").len(), 2);
        assert_eq!(track_count_of(&conn, "srv-a:p"), 1);
    }

    #[test]
    fn a_failure_partway_through_leaves_no_row_at_a_negative_position() {
        // The whole point of the command. A trigger that rejects the second compaction pass
        // stands in for the process dying between the two: without the transaction the rows
        // stay negative forever and nothing repairs them.
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b", "c", "d"]);
        conn.execute_batch(
            "CREATE TRIGGER fail_second_pass BEFORE UPDATE ON playlist_tracks
             WHEN OLD.position < 0
             BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        )
        .expect("trigger");

        let err = remove_playlist_track(&mut conn, "srv-a:p", 1).expect_err("must fail");
        assert!(err.contains("boom"), "original error must survive: {err}");

        assert_eq!(
            rows_of(&conn, "srv-a:p"),
            [
                (0, "a".to_string()),
                (1, "b".to_string()),
                (2, "c".to_string()),
                (3, "d".to_string())
            ],
            "a failed removal must roll back to the state it started from"
        );
        assert_eq!(track_count_of(&conn, "srv-a:p"), 4);
    }

    fn playlist_exists(conn: &Connection, playlist_id: &str) -> bool {
        conn.query_row(
            "SELECT COUNT(*) FROM playlists WHERE id = ?",
            [playlist_id],
            |row| row.get::<_, i64>(0),
        )
        .expect("count")
            > 0
    }

    fn resume_rows(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM playlist_resume", [], |row| row.get(0))
            .expect("count")
    }

    #[test]
    fn deleting_a_playlist_removes_its_tracks_and_resume_point_with_it() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b"]);
        seed_playlist(&conn, "srv-a:q", "srv-a", &["x"]);
        conn.execute(
            "INSERT INTO playlist_resume (playlist_id, last_track_id, track_position) VALUES ('srv-a:p', 'b', 1)",
            [],
        )
        .expect("seed resume");

        delete_playlist(&mut conn, "srv-a:p").expect("delete");

        assert!(!playlist_exists(&conn, "srv-a:p"));
        assert!(rows_of(&conn, "srv-a:p").is_empty());
        assert_eq!(resume_rows(&conn), 0);
        assert_eq!(rows_of(&conn, "srv-a:q"), [(0, "x".to_string())]);
    }

    #[test]
    fn a_failed_delete_keeps_the_playlist_whole() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b"]);
        conn.execute_batch(
            "CREATE TRIGGER fail_delete BEFORE DELETE ON playlists
             BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        )
        .expect("trigger");

        let err = delete_playlist(&mut conn, "srv-a:p").expect_err("must fail");
        assert!(err.contains("boom"), "original error must survive: {err}");

        assert!(playlist_exists(&conn, "srv-a:p"));
        assert_eq!(rows_of(&conn, "srv-a:p").len(), 2);
    }

    #[test]
    fn replacing_tracks_writes_the_new_list_in_order_and_its_count() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b", "c"]);

        replace_playlist_tracks(&mut conn, "srv-a:p", &["d".to_string(), "a".to_string()])
            .expect("replace");

        assert_eq!(
            rows_of(&conn, "srv-a:p"),
            [(0, "d".to_string()), (1, "a".to_string())]
        );
        assert_eq!(track_count_of(&conn, "srv-a:p"), 2);
    }

    #[test]
    fn a_failed_replace_leaves_the_old_list_and_count() {
        let mut conn = fixture_conn();
        seed_playlist(&conn, "srv-a:p", "srv-a", &["a", "b", "c"]);
        conn.execute_batch(
            "CREATE TRIGGER fail_count BEFORE UPDATE ON playlists
             BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        )
        .expect("trigger");

        let err = replace_playlist_tracks(&mut conn, "srv-a:p", &["d".to_string()])
            .expect_err("must fail");
        assert!(err.contains("boom"), "original error must survive: {err}");

        assert_eq!(rows_of(&conn, "srv-a:p").len(), 3);
        assert_eq!(track_count_of(&conn, "srv-a:p"), 3);
    }
}
