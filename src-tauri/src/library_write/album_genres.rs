use super::LibraryWriteStore;
use rusqlite::{params, Connection};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumGenreRow {
    pub canonical_id: String,
    pub relation: String,
    pub name: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnresolvedGenreRow {
    pub raw_value: String,
    pub source: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumGenreWrite {
    pub album_id: String,
    pub genres: Vec<AlbumGenreRow>,
    pub unresolved: Vec<UnresolvedGenreRow>,
    pub normalized_tags_json: String,
    pub computed_at: Option<i64>,
}

#[tauri::command]
pub fn replace_album_genres(
    app: tauri::AppHandle,
    state: tauri::State<LibraryWriteStore>,
    write: AlbumGenreWrite,
) -> Result<(), String> {
    state.with_conn(&app, |conn| replace_album_genres_in(conn, &write))
}

/// A normalize result replaces the album's genre rows, unresolved tags and stored tags at once,
/// so no reader sees the album between the delete and the inserts with no genres at all.
fn replace_album_genres_in(conn: &mut Connection, write: &AlbumGenreWrite) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM album_genres WHERE album_id = ?1",
        [&write.album_id],
    )
    .map_err(|e| e.to_string())?;
    {
        let mut insert_genre = tx
            .prepare(
                "INSERT INTO album_genres (album_id, canonical_id, relation, name) VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| e.to_string())?;
        for genre in &write.genres {
            insert_genre
                .execute(params![
                    write.album_id,
                    genre.canonical_id,
                    genre.relation,
                    genre.name
                ])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.execute(
        "DELETE FROM album_unresolved_genres WHERE album_id = ?1",
        [&write.album_id],
    )
    .map_err(|e| e.to_string())?;
    {
        let mut insert_unresolved = tx
            .prepare(
                "INSERT OR IGNORE INTO album_unresolved_genres (album_id, raw_value, kind, source)
                 VALUES (?1, ?2, 'genre', ?3)",
            )
            .map_err(|e| e.to_string())?;
        for tag in &write.unresolved {
            insert_unresolved
                .execute(params![write.album_id, tag.raw_value, tag.source])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.execute(
        "UPDATE albums SET normalized_tags_json = ?1, computed_at = ?2 WHERE id = ?3",
        params![
            write.normalized_tags_json,
            write.computed_at,
            write.album_id
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALBUM: &str = "srv:alb";

    fn fixture_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("open");
        conn.execute_batch(
            "CREATE TABLE albums (
               id TEXT PRIMARY KEY, normalized_tags_json TEXT, computed_at INTEGER
             );
             CREATE TABLE album_genres (
               album_id TEXT NOT NULL, canonical_id TEXT NOT NULL,
               relation TEXT NOT NULL CHECK (relation IN ('direct','ancestor')),
               section TEXT, name TEXT NOT NULL,
               PRIMARY KEY (album_id, canonical_id)
             );
             CREATE TABLE album_unresolved_genres (
               album_id TEXT NOT NULL, raw_value TEXT NOT NULL,
               kind TEXT NOT NULL DEFAULT 'genre', source TEXT NOT NULL,
               PRIMARY KEY (album_id, raw_value, kind)
             );
             INSERT INTO albums (id, normalized_tags_json, computed_at) VALUES ('srv:alb', '{\"old\":1}', 5);
             INSERT INTO album_genres (album_id, canonical_id, relation, name)
               VALUES ('srv:alb', 'shoegaze', 'direct', 'Shoegaze'), ('srv:other', 'rock', 'direct', 'Rock');
             INSERT INTO album_unresolved_genres (album_id, raw_value, source)
               VALUES ('srv:alb', 'fuzzy', 'file');",
        )
        .expect("ddl");
        conn
    }

    fn genre(canonical_id: &str, relation: &str) -> AlbumGenreRow {
        AlbumGenreRow {
            canonical_id: canonical_id.to_string(),
            relation: relation.to_string(),
            name: canonical_id.to_string(),
        }
    }

    fn write(genres: Vec<AlbumGenreRow>) -> AlbumGenreWrite {
        AlbumGenreWrite {
            album_id: ALBUM.to_string(),
            genres,
            unresolved: vec![UnresolvedGenreRow {
                raw_value: "noise".to_string(),
                source: "lastfm".to_string(),
            }],
            normalized_tags_json: "{\"new\":1}".to_string(),
            computed_at: Some(9),
        }
    }

    fn genre_ids(conn: &Connection) -> Vec<(String, String)> {
        let mut stmt = conn
            .prepare(
                "SELECT album_id, canonical_id FROM album_genres ORDER BY album_id, canonical_id",
            )
            .expect("prepare");
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    fn unresolved(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT raw_value FROM album_unresolved_genres ORDER BY raw_value")
            .expect("prepare");
        stmt.query_map([], |r| r.get(0))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    fn stored_tags(conn: &Connection) -> (String, Option<i64>) {
        conn.query_row(
            "SELECT normalized_tags_json, computed_at FROM albums WHERE id = ?1",
            [ALBUM],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("album")
    }

    fn pair(album_id: &str, canonical_id: &str) -> (String, String) {
        (album_id.to_string(), canonical_id.to_string())
    }

    #[test]
    fn replacing_swaps_only_this_albums_rows_and_stored_tags() {
        let mut conn = fixture_conn();
        replace_album_genres_in(
            &mut conn,
            &write(vec![genre("grunge", "direct"), genre("rock", "ancestor")]),
        )
        .expect("replace");

        assert_eq!(
            genre_ids(&conn),
            [
                pair(ALBUM, "grunge"),
                pair(ALBUM, "rock"),
                pair("srv:other", "rock")
            ]
        );
        assert_eq!(unresolved(&conn), ["noise"]);
        assert_eq!(stored_tags(&conn), ("{\"new\":1}".to_string(), Some(9)));
    }

    #[test]
    fn a_refused_row_leaves_the_album_as_it_was() {
        let mut conn = fixture_conn();
        let result = replace_album_genres_in(
            &mut conn,
            &write(vec![genre("grunge", "direct"), genre("rock", "sideways")]),
        );

        assert!(result.is_err());
        assert_eq!(
            genre_ids(&conn),
            [pair(ALBUM, "shoegaze"), pair("srv:other", "rock")]
        );
        assert_eq!(unresolved(&conn), ["fuzzy"]);
        assert_eq!(stored_tags(&conn), ("{\"old\":1}".to_string(), Some(5)));
    }
}
