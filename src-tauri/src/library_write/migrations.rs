use super::LibraryWriteStore;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;

/// One numbered block of `src/db/migrations.ts`, already split into statements by TS.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationBlock {
    version: i64,
    statements: Vec<String>,
    /// Only a block that re-adds a column on purpose (v23) may find it already there.
    allows_duplicate_column: bool,
}

#[tauri::command]
pub fn apply_migration_block(
    app: tauri::AppHandle,
    state: tauri::State<LibraryWriteStore>,
    block: MigrationBlock,
) -> Result<(), String> {
    state.with_conn(&app, |conn| apply_block(conn, &block))
}

/// The statements and the version row commit together or not at all, on one connection; a block
/// another run already recorded is skipped under the same write lock.
fn apply_block(conn: &mut Connection, block: &MigrationBlock) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let is_recorded = tx
        .query_row(
            "SELECT 1 FROM schema_migrations WHERE version = ?",
            [block.version],
            |_| Ok(()),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .is_some();
    if is_recorded {
        return Ok(());
    }
    for statement in &block.statements {
        if let Err(error) = tx.execute_batch(statement) {
            let message = error.to_string();
            if !(block.allows_duplicate_column && message.contains("duplicate column name")) {
                return Err(format!("schema v{}: {message}", block.version));
            }
        }
    }
    tx.execute(
        "INSERT INTO schema_migrations (version) VALUES (?)",
        [block.version],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db_at_version_one() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
             CREATE TABLE tracks (id TEXT PRIMARY KEY, title TEXT);
             INSERT INTO tracks VALUES ('t1', 'One');
             INSERT INTO schema_migrations VALUES (1);",
        )
        .unwrap();
        conn
    }

    fn block(version: i64, statements: &[&str], allows_duplicate_column: bool) -> MigrationBlock {
        MigrationBlock {
            version,
            statements: statements.iter().map(|s| s.to_string()).collect(),
            allows_duplicate_column,
        }
    }

    fn schema(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT type || '|' || name || '|' || COALESCE(sql, '') FROM sqlite_master ORDER BY type, name")
            .unwrap();
        stmt.query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn versions(conn: &Connection) -> Vec<i64> {
        let mut stmt = conn
            .prepare("SELECT version FROM schema_migrations ORDER BY version")
            .unwrap();
        stmt.query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    #[test]
    fn applies_every_statement_and_records_the_version() {
        let mut conn = db_at_version_one();
        apply_block(
            &mut conn,
            &block(
                2,
                &[
                    "ALTER TABLE tracks ADD COLUMN genre TEXT",
                    "UPDATE tracks SET genre = 'jazz'",
                    "CREATE TRIGGER t AFTER INSERT ON tracks BEGIN UPDATE tracks SET genre = 'x'; END",
                ],
                false,
            ),
        )
        .unwrap();
        let genre: String = conn
            .query_row("SELECT genre FROM tracks", [], |row| row.get(0))
            .unwrap();
        assert_eq!(genre, "jazz");
        assert_eq!(versions(&conn), vec![1, 2]);
    }

    // A table rebuild dying between its DROP and its RENAME used to strand every row.
    #[test]
    fn a_block_failing_partway_leaves_schema_rows_and_version_untouched() {
        let mut conn = db_at_version_one();
        let before = schema(&conn);
        let result = apply_block(
            &mut conn,
            &block(
                2,
                &[
                    "UPDATE tracks SET title = 'Two'",
                    "DROP TABLE tracks",
                    "ALTER TABLE nope RENAME TO tracks",
                ],
                false,
            ),
        );
        assert!(result.unwrap_err().contains("no such table: nope"));
        assert_eq!(schema(&conn), before);
        assert_eq!(versions(&conn), vec![1]);
        assert!(conn.is_autocommit());
        let title: String = conn
            .query_row("SELECT title FROM tracks", [], |row| row.get(0))
            .unwrap();
        assert_eq!(title, "One");
    }

    #[test]
    fn a_recorded_version_is_not_applied_again() {
        let mut conn = db_at_version_one();
        apply_block(
            &mut conn,
            &block(1, &["ALTER TABLE tracks ADD COLUMN genre TEXT"], false),
        )
        .unwrap();
        assert!(!schema(&conn).iter().any(|s| s.contains("genre")));
    }

    #[test]
    fn a_duplicate_column_fails_the_block_unless_it_re_adds_on_purpose() {
        let mut conn = db_at_version_one();
        let duplicate = [
            "ALTER TABLE tracks ADD COLUMN title TEXT",
            "CREATE TABLE albums (id TEXT PRIMARY KEY)",
        ];
        let refused = apply_block(&mut conn, &block(2, &duplicate, false));
        assert!(refused.unwrap_err().contains("duplicate column name"));
        assert_eq!(versions(&conn), vec![1]);

        apply_block(&mut conn, &block(2, &duplicate, true)).unwrap();
        assert!(schema(&conn).iter().any(|s| s.starts_with("table|albums|")));
        assert_eq!(versions(&conn), vec![1, 2]);
    }
}
