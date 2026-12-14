use std::path::Path;

pub fn read_crash_report(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

// Compares first: a panic after the read wrote a newer report the sender never saw.
pub fn clear_crash_report(path: &Path, sent: &str) {
    if std::fs::read_to_string(path).is_ok_and(|current| current == sent) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_crash_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("canon-crash-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("last_crash.txt")
    }

    #[test]
    fn crash_report_stays_until_sent() {
        let path = temp_crash_file("unsent");
        std::fs::write(&path, "boom").unwrap();

        assert_eq!(read_crash_report(&path).as_deref(), Some("boom"));
        assert_eq!(read_crash_report(&path).as_deref(), Some("boom"));

        clear_crash_report(&path, "boom");
        assert_eq!(read_crash_report(&path), None);
    }

    #[test]
    fn sending_an_older_crash_report_keeps_a_newer_one() {
        let path = temp_crash_file("newer");
        std::fs::write(&path, "second panic").unwrap();

        clear_crash_report(&path, "first panic");

        assert_eq!(read_crash_report(&path).as_deref(), Some("second panic"));
    }
}
