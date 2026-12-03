use super::AudioReader;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const WAIT_STEP: Duration = Duration::from_millis(50);

enum Slot {
    // Names the play that opens it, so an older play of the same URL can't settle it.
    Opening(u64),
    Ready(u64, Box<dyn AudioReader>),
}

impl Slot {
    fn serial(&self) -> u64 {
        match self {
            Slot::Opening(serial) | Slot::Ready(serial, _) => *serial,
        }
    }
}

#[derive(Default)]
struct Slots {
    by_url: HashMap<String, Slot>,
    // The last two tracks announced: the newest is queued or, once the next is queued, playing.
    newest: u64,
    before_newest: u64,
}

/// A second reader over the bytes each audible or queued track plays from, by stream URL, so
/// its waveform needs no download of its own. Each reader is handed out once.
#[derive(Default)]
pub(crate) struct AudibleBytes {
    slots: Mutex<Slots>,
    changed: Condvar,
    serial: AtomicU64,
}

impl AudibleBytes {
    fn lock(&self) -> MutexGuard<'_, Slots> {
        self.slots.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A new play: the tracks before it are no longer audible.
    pub(crate) fn replace_with(self: &Arc<Self>, url: &str) -> OpeningSlot {
        let serial = self.serial.fetch_add(1, Ordering::Relaxed);
        let mut slots = self.lock();
        slots.by_url.clear();
        slots.by_url.insert(url.to_string(), Slot::Opening(serial));
        slots.before_newest = serial;
        slots.newest = serial;
        drop(slots);
        self.changed.notify_all();
        self.opening(url, serial)
    }

    /// A queued gapless track, opened beside the one playing. The track announced before it is
    /// the one playing now; any older one has finished and its bytes go.
    pub(crate) fn expect(self: &Arc<Self>, url: &str) -> OpeningSlot {
        let serial = self.serial.fetch_add(1, Ordering::Relaxed);
        let mut slots = self.lock();
        let playing = slots.newest;
        slots.by_url.retain(|_, slot| slot.serial() == playing);
        slots.by_url.insert(url.to_string(), Slot::Opening(serial));
        slots.before_newest = playing;
        slots.newest = serial;
        drop(slots);
        self.changed.notify_all();
        self.opening(url, serial)
    }

    /// The queued track will never play: its bytes go, and the one playing is newest again.
    pub(crate) fn withdraw_queued(&self) {
        let mut slots = self.lock();
        let queued = slots.newest;
        slots.by_url.retain(|_, slot| slot.serial() != queued);
        slots.newest = slots.before_newest;
        drop(slots);
        self.changed.notify_all();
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
            match slots.by_url.get(url) {
                None => return None,
                Some(Slot::Ready(..)) => {
                    return match slots.by_url.remove(url) {
                        Some(Slot::Ready(_, reader)) => Some(reader),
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
        if let Some(slot) = slots.by_url.get_mut(&self.url) {
            if matches!(slot, Slot::Opening(serial) if *serial == self.serial) {
                *slot = Slot::Ready(self.serial, reader);
            }
        }
    }
}

impl Drop for OpeningSlot {
    fn drop(&mut self) {
        let mut slots = self.audible.lock();
        if matches!(slots.by_url.get(&self.url), Some(Slot::Opening(serial)) if *serial == self.serial)
        {
            slots.by_url.remove(&self.url);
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
        assert_eq!(
            read_all(audible.take("b", &AtomicBool::new(false), LONG).unwrap()),
            b"b"
        );
        audible.expect("c").provide(reader(b"c"));

        let opening = audible.replace_with("d");
        assert!(audible.take("a", &AtomicBool::new(false), LONG).is_none());
        assert!(audible.take("c", &AtomicBool::new(false), LONG).is_none());
        opening.provide(reader(b"d"));
        assert!(audible.take("d", &AtomicBool::new(false), LONG).is_some());
    }

    #[test]
    fn a_gapless_run_keeps_only_the_playing_and_queued_tracks_bytes() {
        let audible = Arc::new(AudibleBytes::default());
        audible.replace_with("a").provide(reader(b"a"));
        audible.expect("b").provide(reader(b"b"));
        audible.expect("c").provide(reader(b"c"));
        audible.expect("d").provide(reader(b"d"));

        assert!(audible.take("a", &AtomicBool::new(false), LONG).is_none());
        assert!(audible.take("b", &AtomicBool::new(false), LONG).is_none());
        assert!(audible.take("c", &AtomicBool::new(false), LONG).is_some());
        assert!(audible.take("d", &AtomicBool::new(false), LONG).is_some());
    }

    #[test]
    fn a_withdrawn_queued_track_goes_and_the_playing_one_stays() {
        let audible = Arc::new(AudibleBytes::default());
        audible.replace_with("a").provide(reader(b"a"));
        audible.expect("b").provide(reader(b"b"));
        audible.withdraw_queued();
        audible.expect("c").provide(reader(b"c"));

        assert!(audible.take("b", &AtomicBool::new(false), LONG).is_none());
        assert!(audible.take("a", &AtomicBool::new(false), LONG).is_some());
        assert!(audible.take("c", &AtomicBool::new(false), LONG).is_some());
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
