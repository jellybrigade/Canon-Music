use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// What the audible track is and how the output plays it; `output_rate` differs from
/// `sample_rate` when the device couldn't open at the track's rate and rodio resamples.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct AudioFormat {
    pub(crate) sample_rate: u32,
    pub(crate) channels: u16,
    pub(crate) codec: String,
    pub(crate) output_rate: u32,
}

/// Payload of `audio-format` and `track-advanced`.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct PlayingFormat {
    pub(crate) format: Option<AudioFormat>,
    pub(crate) downloading: bool,
}

/// One download feeding a track. `done` is set under `PlayingDownload`'s lock.
pub(crate) struct DownloadTicket {
    id: u64,
    done: AtomicBool,
}

/// The queued gapless track, as the watcher reports it once playback reaches it.
pub(crate) struct NextTrack {
    pub(crate) format: AudioFormat,
    pub(crate) download: Option<Arc<DownloadTicket>>,
}

/// Which download feeds the audible track. Becoming audible and finishing both happen under
/// one lock and emit under it, so "finished" can never reach the frontend before "downloading".
#[derive(Default)]
pub(crate) struct PlayingDownload {
    playing: Mutex<Option<u64>>,
    next_id: AtomicU64,
}

impl PlayingDownload {
    pub(crate) fn start(&self) -> Arc<DownloadTicket> {
        Arc::new(DownloadTicket {
            id: self.next_id.fetch_add(1, Ordering::Relaxed) + 1,
            done: AtomicBool::new(false),
        })
    }

    /// Marks `ticket`'s track audible (None: its bytes were already all here) and calls `emit`
    /// with whether its download still runs.
    pub(crate) fn now_playing(&self, ticket: Option<&DownloadTicket>, emit: impl FnOnce(bool)) {
        let mut playing = self.playing.lock().unwrap_or_else(|e| e.into_inner());
        let running = ticket.filter(|t| !t.done.load(Ordering::Acquire));
        *playing = running.map(|t| t.id);
        emit(running.is_some());
    }

    /// Called on every end of `ticket`'s download; `emit` runs only if its track is audible.
    pub(crate) fn finished(&self, ticket: &DownloadTicket, emit: impl FnOnce()) {
        let mut playing = self.playing.lock().unwrap_or_else(|e| e.into_inner());
        ticket.done.store(true, Ordering::Release);
        if *playing == Some(ticket.id) {
            *playing = None;
            emit();
        }
    }

    pub(crate) fn clear(&self) {
        *self.playing.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn audible(downloads: &PlayingDownload, ticket: Option<&DownloadTicket>) -> bool {
        let mut reported = None;
        downloads.now_playing(ticket, |downloading| reported = Some(downloading));
        reported.expect("now_playing always reports")
    }

    fn finish(downloads: &PlayingDownload, ticket: &DownloadTicket) -> bool {
        let emitted = RefCell::new(false);
        downloads.finished(ticket, || *emitted.borrow_mut() = true);
        emitted.into_inner()
    }

    #[test]
    fn the_audible_track_s_download_reports_once_when_it_ends() {
        let downloads = PlayingDownload::default();
        let ticket = downloads.start();
        assert!(audible(&downloads, Some(&ticket)));
        assert!(finish(&downloads, &ticket));
        assert!(!finish(&downloads, &ticket));
    }

    #[test]
    fn a_download_done_before_its_track_is_audible_reports_nothing_downloading() {
        let downloads = PlayingDownload::default();
        let ticket = downloads.start();
        assert!(!finish(&downloads, &ticket));
        assert!(!audible(&downloads, Some(&ticket)));
    }

    #[test]
    fn a_track_from_memory_is_not_downloading() {
        let downloads = PlayingDownload::default();
        assert!(!audible(&downloads, None));
    }

    #[test]
    fn a_track_no_longer_audible_ends_its_download_silently() {
        let downloads = PlayingDownload::default();
        let first = downloads.start();
        let second = downloads.start();
        audible(&downloads, Some(&first));
        audible(&downloads, Some(&second));
        assert!(!finish(&downloads, &first));
        assert!(finish(&downloads, &second));
    }

    #[test]
    fn a_stopped_player_waits_on_no_download() {
        let downloads = PlayingDownload::default();
        let ticket = downloads.start();
        audible(&downloads, Some(&ticket));
        downloads.clear();
        assert!(!finish(&downloads, &ticket));
    }
}
