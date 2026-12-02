use super::AudioReader;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const WAIT_STEP: Duration = Duration::from_millis(50);

enum Slot {
    // Names the play that opens it, so an older play of the same URL can't settle it.
    Opening(u64),
    Ready(Box<dyn AudioReader>),
}

/// A second reader over the bytes each audible or queued track plays from, by stream URL, so
/// its waveform needs no download of its own. Each reader is handed out once.
#[derive(Default)]
pub(crate) struct AudibleBytes {
    slots: Mutex<HashMap<String, Slot>>,
    changed: Condvar,
    serial: AtomicU64,
}

impl AudibleBytes {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Slot>> {
        self.slots.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A new play: the tracks before it are no longer audible.
    pub(crate) fn replace_with(self: &Arc<Self>, url: &str) -> OpeningSlot {
        let serial = self.serial.fetch_add(1, Ordering::Relaxed);
        let mut slots = self.lock();
        slots.clear();
        slots.insert(url.to_string(), Slot::Opening(serial));
        drop(slots);
        self.changed.notify_all();
        self.opening(url, serial)
    }

    /// A queued gapless track, opened beside the one playing.
    pub(crate) fn expect(self: &Arc<Self>, url: &str) -> OpeningSlot {
        let serial = self.serial.fetch_add(1, Ordering::Relaxed);
        self.lock().insert(url.to_string(), Slot::Opening(serial));
        self.opening(url, serial)
    }

    fn opening(self: &Arc<Self>, url: &str, serial: u64) -> OpeningSlot {
        OpeningSlot {
            audible: Arc::clone(self),
            url: url.to_string(),
            serial,
        }
    }

    /// The reader for `url`, waiting while its track still opens. `None` when no track plays
    /// from `url`, or it failed, was replaced, or `cancelled` was set while waiting.
    pub(crate) fn take(
        &self,
        url: &str,
        cancelled: &AtomicBool,
        give_up_after: Duration,
    ) -> Option<Box<dyn AudioReader>> {
        let deadline = Instant::now() + give_up_after;
        let mut slots = self.lock();
        loop {
            match slots.get(url) {
                None => return None,
                Some(Slot::Ready(_)) => {
                    return match slots.remove(url) {
                        Some(Slot::Ready(reader)) => Some(reader),
                        _ => None,
                    }
                }
                Some(Slot::Opening(_)) => {}
            }
            if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                return None;
            }
            slots = self
                .changed
                .wait_timeout(slots, WAIT_STEP)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

/// A track still opening; dropped without `provide`, its slot is given up, so nobody waits on it.
pub(crate) struct OpeningSlot {
    audible: Arc<AudibleBytes>,
    url: String,
    serial: u64,
}

impl OpeningSlot {
    pub(crate) fn provide(self, reader: Box<dyn AudioReader>) {
        let mut slots = self.audible.lock();
        // Replaced by a newer play while opening: the track isn't audible any more.
        if let Some(slot) = slots.get_mut(&self.url) {
            if matches!(slot, Slot::Opening(serial) if *serial == self.serial) {
                *slot = Slot::Ready(reader);
            }
        }
    }
}

impl Drop for OpeningSlot {
    fn drop(&mut self) {
        let mut slots = self.audible.lock();
        if matches!(slots.get(&self.url), Some(Slot::Opening(serial)) if *serial == self.serial) {
            slots.remove(&self.url);
        }
        drop(slots);
        self.audible.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read};

    const LONG: Duration = Duration::from_secs(5);

    fn reader(bytes: &'static [u8]) -> Box<dyn AudioReader> {
        Box::new(Cursor::new(bytes))
    }

    fn read_all(mut reader: Box<dyn AudioReader>) -> Vec<u8> {
        let mut out = Vec::new();
        reader.read_to_end(&mut out).unwrap();
        out
    }

    #[test]
    fn a_reader_provided_while_the_waveform_waits_reaches_it_once() {
        let audible = Arc::new(AudibleBytes::default());
        let opening = audible.replace_with("a");
        let waiter = {
            let audible = Arc::clone(&audible);
            std::thread::spawn(move || audible.take("a", &AtomicBool::new(false), LONG))
        };
        std::thread::sleep(Duration::from_millis(20));
        opening.provide(reader(b"track"));

        assert_eq!(read_all(waiter.join().unwrap().unwrap()), b"track");
        assert!(audible.take("a", &AtomicBool::new(false), LONG).is_none());
    }

    #[test]
    fn a_track_that_fails_to_open_releases_its_waiter() {
        let audible = Arc::new(AudibleBytes::default());
        let opening = audible.replace_with("a");
        let started = Instant::now();
        let waiter = {
            let audible = Arc::clone(&audible);
            std::thread::spawn(move || audible.take("a", &AtomicBool::new(false), LONG))
        };
        std::thread::sleep(Duration::from_millis(20));
        drop(opening);

        assert!(waiter.join().unwrap().is_none());
        assert!(started.elapsed() < LONG);
    }

    #[test]
    fn a_new_play_drops_the_tracks_before_it_but_a_queued_track_joins_the_playing_one() {
        let audible = Arc::new(AudibleBytes::default());
        audible.replace_with("a").provide(reader(b"a"));
        audible.expect("b").provide(reader(b"b"));
        audible.expect("c").provide(reader(b"c"));
        assert_eq!(
            read_all(audible.take("b", &AtomicBool::new(false), LONG).unwrap()),
            b"b"
        );

        let opening = audible.replace_with("d");
        assert!(audible.take("a", &AtomicBool::new(false), LONG).is_none());
        assert!(audible.take("c", &AtomicBool::new(false), LONG).is_none());
        opening.provide(reader(b"d"));
        assert!(audible.take("d", &AtomicBool::new(false), LONG).is_some());
    }

    #[test]
    fn a_track_replaced_while_opening_never_becomes_ready() {
        let audible = Arc::new(AudibleBytes::default());
        let stale = audible.replace_with("a");
        let current = audible.replace_with("b");
        stale.provide(reader(b"a"));
        drop(current);

        assert!(audible.take("a", &AtomicBool::new(false), LONG).is_none());
    }

    #[test]
    fn an_older_play_of_the_same_track_cannot_settle_the_replay() {
        let audible = Arc::new(AudibleBytes::default());
        let first = audible.replace_with("a");
        let replay = audible.replace_with("a");
        drop(first);
        replay.provide(reader(b"replay"));

        assert_eq!(
            read_all(audible.take("a", &AtomicBool::new(false), LONG).unwrap()),
            b"replay"
        );
    }

    #[test]
    fn a_cancelled_waveform_stops_waiting_for_its_track() {
        let audible = Arc::new(AudibleBytes::default());
        let _opening = audible.replace_with("a");
        let cancelled = Arc::new(AtomicBool::new(false));
        let started = Instant::now();
        let waiter = {
            let audible = Arc::clone(&audible);
            let cancelled = Arc::clone(&cancelled);
            std::thread::spawn(move || audible.take("a", &cancelled, LONG))
        };
        std::thread::sleep(Duration::from_millis(20));
        cancelled.store(true, Ordering::Release);

        assert!(waiter.join().unwrap().is_none());
        assert!(started.elapsed() < LONG);
    }
}
