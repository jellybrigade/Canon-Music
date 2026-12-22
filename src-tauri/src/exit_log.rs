use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

// A dev build shares the data dir with the installed one and must not overwrite its evidence.
pub(crate) const EXIT_LOG_FILE: &str = if cfg!(debug_assertions) {
    "last-exit-dev.txt"
} else {
    "last-exit.txt"
};

const NOTHING_RECORDED: &str =
    "no exit recorded: killed, crashed, or the connection to the display was lost";

static EXIT_LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
static PREVIOUS_SESSION: Mutex<Option<String>> = Mutex::new(None);

/// Everything that ends the process or takes the window away.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ExitTrigger {
    TrayQuit,
    WindowCloseToTray,
    WindowCloseQuits,
    FrontendFlushed,
    FrontendNotListening,
    FrontendUnreachable,
    FrontendTimedOut,
    ExitRequested(Option<i32>),
    EventLoopEnded,
    #[cfg(unix)]
    Signal(i32),
}

impl ExitTrigger {
    fn reason(self) -> String {
        match self {
            Self::TrayQuit => "Quit chosen in the tray menu".into(),
            Self::WindowCloseToTray => "window close requested, hidden to the tray".into(),
            Self::WindowCloseQuits => "window close requested, quitting".into(),
            Self::FrontendFlushed => "frontend saved its state, exiting".into(),
            Self::FrontendNotListening => "no frontend is listening, exiting at once".into(),
            Self::FrontendUnreachable => "frontend could not be asked to save, exiting".into(),
            Self::FrontendTimedOut => "frontend never confirmed its flush, exiting anyway".into(),
            Self::ExitRequested(None) => "exit requested: the last window was destroyed".into(),
            Self::ExitRequested(Some(tauri::RESTART_EXIT_CODE)) => {
                "exit requested: relaunching".into()
            }
            Self::ExitRequested(Some(code)) => format!("exit requested with code {code}"),
            Self::EventLoopEnded => "event loop ended".into(),
            #[cfg(unix)]
            Self::Signal(signal) => format!("killed by signal {signal}"),
        }
    }

    /// Nothing runs after these, so a session without one ended some other way.
    fn is_final(line: &str) -> bool {
        line.ends_with(&Self::EventLoopEnded.reason()) || line.contains("] killed by signal ")
    }
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

fn append(path: &Path, text: &str) {
    // One write per line: `writeln!` on a file splits it, and the signal and watchdog threads write here too.
    let line = format!("[unix:{}] {text}\n", unix_seconds());
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut file| file.write_all(line.as_bytes()));
}

fn record_to(path: Option<&Path>, trigger: ExitTrigger) {
    let reason = trigger.reason();
    eprintln!("[exit] {reason}");
    if let Some(path) = path {
        append(path, &reason);
    }
}

/// One line to stderr (the journal) and to this session's file, which the next launch puts in the app's logs.
pub(crate) fn record(trigger: ExitTrigger) {
    record_to(EXIT_LOG_PATH.get().map(PathBuf::as_path), trigger);
}

/// How the session that wrote `path` ended, and starts the file over; `None` on a first launch.
fn begin_session_at(path: &Path) -> Option<String> {
    let previous = std::fs::read_to_string(path).ok();
    let _ = std::fs::remove_file(path);
    append(path, "started");
    let previous = previous?;
    let last_line = previous.lines().last().unwrap_or_default();
    let ending = if ExitTrigger::is_final(last_line) {
        String::new()
    } else {
        format!("\n{NOTHING_RECORDED}")
    };
    Some(format!("{}{ending}", previous.trim_end()))
}

pub(crate) fn begin_session(path: PathBuf) {
    let previous = begin_session_at(&path);
    if let Some(previous) = &previous {
        eprintln!("[exit] previous session: {}", previous.replace('\n', "; "));
    }
    if let Ok(mut slot) = PREVIOUS_SESSION.lock() {
        *slot = previous;
    }
    let _ = EXIT_LOG_PATH.set(path);
}

/// Handed out once, so a page reload doesn't log the same ending again.
#[tauri::command]
pub fn take_previous_exit() -> Option<String> {
    PREVIOUS_SESSION.lock().ok()?.take()
}

/// Records a termination signal, then lets it end the process as it would have. Its own thread, so a
/// hung main loop can still be killed.
#[cfg(unix)]
pub(crate) fn watch_signals() {
    use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};

    // Ignored on purpose (`nohup`): watching it would turn it deadly again.
    let watched: Vec<i32> = [SIGTERM, SIGHUP, SIGINT]
        .into_iter()
        .filter(|signal| !is_signal_ignored(*signal))
        .collect();
    let mut signals = match signal_hook::iterator::Signals::new(watched) {
        Ok(signals) => signals,
        Err(error) => {
            eprintln!("[exit] signals are not watched: {error}");
            return;
        }
    };
    std::thread::spawn(move || {
        for signal in signals.forever() {
            record(ExitTrigger::Signal(signal));
            let _ = signal_hook::low_level::emulate_default_handler(signal);
        }
    });
}

#[cfg(unix)]
fn is_signal_ignored(signal: i32) -> bool {
    // SAFETY: a null new action makes sigaction only read the current one into `current`.
    unsafe {
        let mut current: libc::sigaction = std::mem::zeroed();
        libc::sigaction(signal, std::ptr::null(), &mut current) == 0
            && current.sa_sigaction == libc::SIG_IGN
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_exit_log(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("canon-exit-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("last-exit.txt");
        let _ = std::fs::remove_file(&path);
        path
    }

    #[test]
    fn every_exit_trigger_writes_its_own_reason_line() {
        let triggers = vec![
            ExitTrigger::TrayQuit,
            ExitTrigger::WindowCloseToTray,
            ExitTrigger::WindowCloseQuits,
            ExitTrigger::FrontendFlushed,
            ExitTrigger::FrontendNotListening,
            ExitTrigger::FrontendUnreachable,
            ExitTrigger::FrontendTimedOut,
            ExitTrigger::ExitRequested(None),
            ExitTrigger::ExitRequested(Some(tauri::RESTART_EXIT_CODE)),
            ExitTrigger::ExitRequested(Some(0)),
            ExitTrigger::EventLoopEnded,
        ];
        #[cfg(unix)]
        let triggers = [triggers, vec![ExitTrigger::Signal(15)]].concat();
        let path = temp_exit_log("reasons");
        for trigger in &triggers {
            record_to(Some(&path), *trigger);
        }

        let written = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = written.lines().collect();
        assert_eq!(lines.len(), triggers.len());
        for (line, trigger) in lines.iter().zip(&triggers) {
            assert!(line.ends_with(&trigger.reason()), "{line}");
        }
        let distinct: std::collections::HashSet<String> =
            triggers.iter().map(|trigger| trigger.reason()).collect();
        assert_eq!(distinct.len(), triggers.len());
    }

    #[test]
    fn the_next_launch_reads_how_the_last_session_ended() {
        let path = temp_exit_log("ended");
        assert_eq!(begin_session_at(&path), None);
        record_to(Some(&path), ExitTrigger::TrayQuit);
        record_to(Some(&path), ExitTrigger::EventLoopEnded);

        let previous = begin_session_at(&path).unwrap();
        assert!(previous.contains(&ExitTrigger::TrayQuit.reason()));
        assert!(!previous.contains(NOTHING_RECORDED));
        assert!(!std::fs::read_to_string(&path)
            .unwrap()
            .contains(&ExitTrigger::TrayQuit.reason()));
    }

    #[test]
    fn lines_from_competing_threads_stay_whole() {
        let path = temp_exit_log("threads");
        let reason = ExitTrigger::FrontendTimedOut.reason();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| (0..200).for_each(|_| append(&path, &reason)));
            }
        });

        let written = std::fs::read_to_string(&path).unwrap();
        assert_eq!(written.lines().count(), 1600);
        for line in written.lines() {
            assert_eq!(line.matches("[unix:").count(), 1, "{line}");
            assert!(
                line.starts_with("[unix:") && line.ends_with(&reason),
                "{line}"
            );
        }
    }

    #[test]
    fn a_session_that_vanished_is_reported_as_unrecorded() {
        let path = temp_exit_log("vanished");
        begin_session_at(&path);
        record_to(Some(&path), ExitTrigger::WindowCloseToTray);

        assert!(begin_session_at(&path).unwrap().ends_with(NOTHING_RECORDED));
    }

    /// The watcher ends its own process, so the signal goes to a second run of this test binary.
    #[cfg(unix)]
    #[test]
    fn a_signal_is_recorded_and_still_ends_the_process() {
        use std::os::unix::process::ExitStatusExt;
        const CHILD_LOG: &str = "CANON_TEST_EXIT_LOG";

        if let Some(path) = std::env::var_os(CHILD_LOG) {
            begin_session(PathBuf::from(path));
            watch_signals();
            signal_hook::low_level::raise(signal_hook::consts::SIGTERM).unwrap();
            std::thread::sleep(std::time::Duration::from_secs(10));
            panic!("the signal did not end the process");
        }

        let path = temp_exit_log("signal");
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "exit_log::tests::a_signal_is_recorded_and_still_ends_the_process",
                "--exact",
            ])
            .env(CHILD_LOG, &path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();

        assert_eq!(status.signal(), Some(signal_hook::consts::SIGTERM));
        let previous = begin_session_at(&path).unwrap();
        assert!(
            previous.ends_with(&ExitTrigger::Signal(15).reason()),
            "{previous}"
        );
    }
}
