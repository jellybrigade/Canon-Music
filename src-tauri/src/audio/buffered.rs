use ringbuf::traits::{Consumer, Observer, Producer, Split};
use ringbuf::{HeapCons, HeapProd, HeapRb};
use rodio::source::SeekError;
use rodio::{ChannelCount, Sample, SampleRate, Source};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::Thread;
use std::time::Duration;

// Decoded audio held ahead of the output, so a slow read never reaches the audio callback.
const RING_SECONDS: usize = 5;
// What a start or a refill waits for before sound (re)starts; less would stutter on a slow link.
const READY_MILLIS: usize = 800;
const CHUNK_SAMPLES: usize = 1024;
const IDLE_PARK: Duration = Duration::from_millis(10);

struct Shared {
    stop: AtomicBool,
    seek_target_nanos: AtomicU64,
    seek_epoch: AtomicU64,
    acked_epoch: AtomicU64,
    // Samples pushed before the acked seek; the consumer drops everything up to here.
    discard_until: AtomicU64,
    // `epoch + 1` of the seek whose decode reached the end; 0 = none.
    ended_marker: AtomicU64,
    // The decoder thread is gone (stopped or panicked), so nothing more will arrive.
    thread_gone: AtomicBool,
    // Samples the output has taken, so a failed seek can say where playback really is.
    popped_total: AtomicU64,
}

/// Told where playback really is after a seek the decoder could not make, so the reported
/// position follows the audio, which plays on from before the seek. The second argument says
/// whether that seek is still the latest; check it under the same lock the position uses.
pub(crate) type OnFailedSeek = Box<dyn Fn(Duration, &dyn Fn() -> bool) + Send>;

struct ThreadGone(Arc<Shared>);

impl Drop for ThreadGone {
    fn drop(&mut self) {
        self.0.thread_gone.store(true, Ordering::Release);
    }
}

enum Frame {
    Real,
    Silence,
    End,
}

/// Decodes `source` on its own thread into a ring of a few seconds; the output only pops, so a
/// network read or a seek never blocks the audio callback. An empty ring plays silence and
/// raises `rebuffering` until enough is decoded again.
pub(crate) struct BufferedSource {
    consumer: HeapCons<Sample>,
    shared: Arc<Shared>,
    decoder_thread: Thread,
    channels: ChannelCount,
    sample_rate: SampleRate,
    total_duration: Option<Duration>,
    ready_samples: usize,
    epoch: u64,
    popped_total: u64,
    filling: bool,
    frame: Frame,
    frame_position: u16,
    rebuffering: Arc<AtomicBool>,
    raised_rebuffering: bool,
}

impl BufferedSource {
    pub(crate) fn spawn<S>(
        source: S,
        rebuffering: Arc<AtomicBool>,
        on_failed_seek: OnFailedSeek,
    ) -> std::io::Result<Self>
    where
        S: Source + Send + 'static,
    {
        let channels = source.channels();
        let sample_rate = source.sample_rate();
        let samples_per_second = sample_rate.get() as usize * channels.get() as usize;
        let (producer, consumer) = HeapRb::<Sample>::new(samples_per_second * RING_SECONDS).split();
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            seek_target_nanos: AtomicU64::new(0),
            seek_epoch: AtomicU64::new(0),
            acked_epoch: AtomicU64::new(0),
            discard_until: AtomicU64::new(0),
            ended_marker: AtomicU64::new(0),
            thread_gone: AtomicBool::new(false),
            popped_total: AtomicU64::new(0),
        });
        let total_duration = source.total_duration();
        let thread_shared = Arc::clone(&shared);
        let handle = std::thread::Builder::new()
            .name("canon-decode".into())
            .spawn(move || decode_ahead(source, producer, thread_shared, on_failed_seek))?;
        Ok(Self {
            consumer,
            shared,
            decoder_thread: handle.thread().clone(),
            channels,
            sample_rate,
            total_duration,
            ready_samples: samples_per_second * READY_MILLIS / 1000,
            epoch: 0,
            popped_total: 0,
            filling: true,
            frame: Frame::Silence,
            frame_position: 0,
            rebuffering,
            raised_rebuffering: false,
        })
    }

    /// Enough is decoded to start without an immediate refill, or the whole track is.
    pub(crate) fn is_ready(&self) -> bool {
        let ended = self.has_ended();
        ended || self.consumer.occupied_len() >= self.ready_samples
    }

    fn has_ended(&self) -> bool {
        self.shared.thread_gone.load(Ordering::Acquire)
            || (self.shared.acked_epoch.load(Ordering::Acquire) == self.epoch
                && self.shared.ended_marker.load(Ordering::Acquire) == self.epoch + 1)
    }

    fn set_rebuffering(&mut self, rebuffering: bool) {
        if rebuffering {
            self.raised_rebuffering = true;
            self.rebuffering.store(true, Ordering::Release);
        } else if self.raised_rebuffering {
            self.raised_rebuffering = false;
            self.rebuffering.store(false, Ordering::Release);
        }
    }

    fn skip(&mut self, count: usize) -> usize {
        let skipped = self.consumer.skip(count);
        self.popped_total += skipped as u64;
        skipped
    }

    fn start_filling(&mut self) -> Frame {
        self.filling = true;
        self.set_rebuffering(true);
        Frame::Silence
    }

    /// Decided once per frame, so silence never shifts the channels of what follows it.
    fn next_frame(&mut self) -> Frame {
        self.shared
            .popped_total
            .store(self.popped_total, Ordering::Relaxed);
        // Nothing is dropped before the ack: the ring may already hold audio from after the
        // seek, and a failed seek keeps playing what is there. `discard_until` says what goes.
        if self.shared.acked_epoch.load(Ordering::Acquire) != self.epoch {
            let gone = self.shared.thread_gone.load(Ordering::Acquire);
            if gone && self.shared.acked_epoch.load(Ordering::Acquire) != self.epoch {
                return Frame::End;
            }
            return self.start_filling();
        }
        let discard = self
            .shared
            .discard_until
            .load(Ordering::Acquire)
            .saturating_sub(self.popped_total) as usize;
        if discard > 0 && self.skip(discard) < discard {
            return self.start_filling();
        }
        // Read before the fill level: whatever was pushed before the end is visible by then.
        let ended = self.has_ended();
        let occupied = self.consumer.occupied_len();
        if self.filling {
            if !ended && occupied < self.ready_samples {
                return self.start_filling();
            }
            self.filling = false;
            self.set_rebuffering(false);
        }
        if occupied >= usize::from(self.channels.get()) {
            Frame::Real
        } else if ended {
            Frame::End
        } else {
            self.start_filling()
        }
    }
}

impl Drop for BufferedSource {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        self.decoder_thread.unpark();
        self.set_rebuffering(false);
    }
}

impl Iterator for BufferedSource {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        if self.frame_position == 0 {
            self.frame = self.next_frame();
        }
        let sample = match self.frame {
            Frame::End => return None,
            Frame::Silence => 0.0,
            Frame::Real => match self.consumer.try_pop() {
                Some(sample) => {
                    self.popped_total += 1;
                    sample
                }
                None => 0.0,
            },
        };
        self.frame_position = (self.frame_position + 1) % self.channels.get();
        Some(sample)
    }
}

impl Source for BufferedSource {
    fn current_span_len(&self) -> Option<usize> {
        None
    }

    fn channels(&self) -> ChannelCount {
        self.channels
    }

    fn sample_rate(&self) -> SampleRate {
        self.sample_rate
    }

    fn total_duration(&self) -> Option<Duration> {
        self.total_duration
    }

    /// Returns at once; the decoder thread seeks, and until it has, nothing from before plays.
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        let nanos = u64::try_from(pos.as_nanos()).unwrap_or(u64::MAX);
        self.shared
            .seek_target_nanos
            .store(nanos, Ordering::Release);
        self.shared
            .popped_total
            .store(self.popped_total, Ordering::Relaxed);
        self.epoch += 1;
        self.shared.seek_epoch.store(self.epoch, Ordering::Release);
        self.decoder_thread.unpark();
        self.filling = true;
        Ok(())
    }
}

fn decode_ahead<S: Source>(
    mut source: S,
    mut producer: HeapProd<Sample>,
    shared: Arc<Shared>,
    on_failed_seek: OnFailedSeek,
) {
    let gone = ThreadGone(shared);
    let shared = &gone.0;
    let channels = usize::from(source.channels().get());
    let samples_per_second = source.sample_rate().get() as u64 * channels as u64;
    // Where the audio at sample `origin_sample` of the pushed stream sits in the track.
    let mut origin = Duration::ZERO;
    let mut origin_sample: u64 = 0;
    let chunk_len = (CHUNK_SAMPLES / channels).max(1) * channels;
    let mut chunk: Vec<Sample> = Vec::with_capacity(chunk_len);
    let mut pushed_total: u64 = 0;
    let mut epoch: u64 = 0;
    let mut at_end = false;
    loop {
        if shared.stop.load(Ordering::Acquire) {
            return;
        }
        let requested = shared.seek_epoch.load(Ordering::Acquire);
        if requested != epoch {
            let target = Duration::from_nanos(shared.seek_target_nanos.load(Ordering::Acquire));
            epoch = requested;
            match source.try_seek(target) {
                Ok(()) => {
                    at_end = false;
                    origin = target;
                    origin_sample = pushed_total;
                    shared.discard_until.store(pushed_total, Ordering::Release);
                    shared.acked_epoch.store(epoch, Ordering::Release);
                }
                Err(e) => {
                    eprintln!("Seek to {target:?} failed: {e}");
                    // The ring is kept, so playback goes on from where it was.
                    shared.acked_epoch.store(epoch, Ordering::Release);
                    if at_end {
                        shared.ended_marker.store(epoch + 1, Ordering::Release);
                    }
                    let played = shared
                        .popped_total
                        .load(Ordering::Relaxed)
                        .saturating_sub(origin_sample);
                    let resume_at = origin + samples_to_duration(played, samples_per_second);
                    let is_latest = || {
                        !shared.stop.load(Ordering::Acquire)
                            && shared.seek_epoch.load(Ordering::Acquire) == epoch
                    };
                    on_failed_seek(resume_at, &is_latest);
                }
            }
            continue;
        }
        if at_end || producer.vacant_len() < chunk_len {
            std::thread::park_timeout(IDLE_PARK);
            continue;
        }
        chunk.clear();
        chunk.extend(source.by_ref().take(chunk_len));
        if chunk.len() < chunk_len {
            let partial = chunk.len() % channels;
            if partial != 0 {
                chunk.resize(chunk.len() + channels - partial, 0.0);
            }
            at_end = true;
        }
        producer.push_slice(&chunk);
        pushed_total += chunk.len() as u64;
        if at_end {
            shared.ended_marker.store(epoch + 1, Ordering::Release);
        }
    }
}

fn samples_to_duration(samples: u64, samples_per_second: u64) -> Duration {
    let nanos = u128::from(samples) * 1_000_000_000 / u128::from(samples_per_second.max(1));
    Duration::from_nanos(u64::try_from(nanos).unwrap_or(u64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::open_decoder;
    use crate::streaming::{DownloadEnd, RangedStream};
    use rodio::buffer::SamplesBuffer;
    use rodio::{nz, Player};
    use std::sync::mpsc;
    use std::sync::{Condvar, Mutex, Weak};
    use std::time::Instant;

    const RATE: u32 = 8_000;
    const READY: usize = RATE as usize * READY_MILLIS / 1000;

    /// Serves `samples`, blocking past `released` like a decoder waiting on the network.
    struct GatedSource {
        samples: Vec<Sample>,
        position: usize,
        gate: Arc<(Mutex<usize>, Condvar)>,
    }

    impl Iterator for GatedSource {
        type Item = Sample;
        fn next(&mut self) -> Option<Sample> {
            let (released, opened) = &*self.gate;
            let mut released = released.lock().unwrap();
            while self.position >= *released && self.position < self.samples.len() {
                released = opened.wait(released).unwrap();
            }
            let sample = self.samples.get(self.position).copied();
            self.position += 1;
            sample
        }
    }

    impl Source for GatedSource {
        fn current_span_len(&self) -> Option<usize> {
            None
        }
        fn channels(&self) -> ChannelCount {
            nz!(1)
        }
        fn sample_rate(&self) -> SampleRate {
            nz!(8_000)
        }
        fn total_duration(&self) -> Option<Duration> {
            None
        }
    }

    fn gated(samples: Vec<Sample>) -> (GatedSource, Arc<(Mutex<usize>, Condvar)>) {
        let gate = Arc::new((Mutex::new(0), Condvar::new()));
        let source = GatedSource {
            samples,
            position: 0,
            gate: Arc::clone(&gate),
        };
        (source, gate)
    }

    fn release(gate: &(Mutex<usize>, Condvar), up_to: usize) {
        *gate.0.lock().unwrap() = up_to;
        gate.1.notify_all();
    }

    fn wait_until(what: &str, mut condition: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn spawn<S: Source + Send + 'static>(
        source: S,
        rebuffering: Arc<AtomicBool>,
    ) -> BufferedSource {
        BufferedSource::spawn(source, rebuffering, Box::new(|_, _| {})).unwrap()
    }

    #[derive(Clone, Copy)]
    enum OnSeek {
        Fail,
        Panic,
    }

    /// Mono ramp, so every sample names its own position; endless unless given a `limit`.
    struct RampSource {
        position: u32,
        limit: u32,
        on_seek: OnSeek,
    }

    fn ramp_value(position: u32) -> Sample {
        position as Sample * 1e-6
    }

    impl Iterator for RampSource {
        type Item = Sample;
        fn next(&mut self) -> Option<Sample> {
            if self.position >= self.limit {
                return None;
            }
            let sample = ramp_value(self.position);
            self.position += 1;
            Some(sample)
        }
    }

    impl Source for RampSource {
        fn current_span_len(&self) -> Option<usize> {
            None
        }
        fn channels(&self) -> ChannelCount {
            nz!(1)
        }
        fn sample_rate(&self) -> SampleRate {
            nz!(8_000)
        }
        fn total_duration(&self) -> Option<Duration> {
            None
        }
        fn try_seek(&mut self, _: Duration) -> Result<(), SeekError> {
            match self.on_seek {
                OnSeek::Fail => Err(SeekError::NotSupported {
                    underlying_source: "RampSource",
                }),
                OnSeek::Panic => panic!("seek panicked"),
            }
        }
    }

    fn ramp(on_seek: OnSeek) -> RampSource {
        RampSource {
            position: 0,
            limit: u32::MAX,
            on_seek,
        }
    }

    #[test]
    fn a_failed_seek_plays_on_from_where_it_was_and_says_where_that_is() {
        let reported = Arc::new(Mutex::new(None));
        let report = Arc::clone(&reported);
        let on_failed_seek: OnFailedSeek = Box::new(move |resume_at, is_latest| {
            *report.lock().unwrap() = Some((resume_at, is_latest()));
        });
        let mut buffered =
            BufferedSource::spawn(ramp(OnSeek::Fail), Arc::default(), on_failed_seek).unwrap();
        wait_until("the first fill", || buffered.is_ready());
        let played = 1_000;
        buffered.by_ref().take(played).for_each(drop);

        buffered.try_seek(Duration::from_secs(5)).unwrap();
        wait_until("the failure report", || reported.lock().unwrap().is_some());
        assert_eq!(
            *reported.lock().unwrap(),
            Some((Duration::from_millis(125), true))
        );

        let mut first_heard = None;
        wait_until("audio after the seek", || {
            first_heard = buffered.next().filter(|&s| s != 0.0);
            first_heard.is_some()
        });
        assert_eq!(
            first_heard,
            Some(ramp_value(played as u32)),
            "audio jumped after a seek that failed"
        );
    }

    #[test]
    fn a_failed_seek_after_the_decoder_reached_the_end_still_ends_the_track() {
        let source = RampSource {
            limit: 500,
            ..ramp(OnSeek::Fail)
        };
        let mut buffered = spawn(source, Arc::default());
        let shared = Arc::downgrade(&buffered.shared);
        wait_until("the decoder to reach the end", || {
            shared
                .upgrade()
                .is_some_and(|s| s.ended_marker.load(Ordering::Acquire) == 1)
        });
        buffered.try_seek(Duration::from_millis(10)).unwrap();

        let (_, pulled) = pull_without_blocking(buffered, RATE as usize * 10);
        assert!(pulled.len() < RATE as usize * 10, "silence never ended");
    }

    #[test]
    fn a_decoder_lost_during_a_seek_ends_the_track_instead_of_silence_forever() {
        let mut buffered = spawn(ramp(OnSeek::Panic), Arc::default());
        wait_until("the first fill", || buffered.is_ready());
        buffered.next();
        buffered.try_seek(Duration::from_secs(1)).unwrap();
        let shared = Arc::downgrade(&buffered.shared);
        wait_until("the decoder thread to die", || {
            shared
                .upgrade()
                .is_some_and(|s| s.thread_gone.load(Ordering::Acquire))
        });

        let (_, pulled) = pull_without_blocking(buffered, RATE as usize * 10);
        assert!(pulled.len() < RATE as usize * 10, "silence never ended");
    }

    fn decoder_threads(shared: &Weak<Shared>) -> usize {
        shared.strong_count().saturating_sub(1)
    }

    fn wait_for_thread_exit(shared: &Weak<Shared>) {
        wait_until("the decoder thread to exit", || shared.strong_count() == 0);
    }

    /// Pulls on another thread, so a blocking `next()` fails the test instead of hanging it.
    fn pull_without_blocking(
        mut source: BufferedSource,
        count: usize,
    ) -> (BufferedSource, Vec<Sample>) {
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let pulled: Vec<Sample> = (0..count).map_while(|_| source.next()).collect();
            sender.send((source, pulled)).ok();
        });
        receiver
            .recv_timeout(Duration::from_secs(2))
            .expect("next() blocked on the decoder")
    }

    #[test]
    fn an_empty_ring_plays_silence_and_resumes_once_refilled() {
        let (source, gate) = gated(vec![0.5; RATE as usize * 3]);
        let rebuffering = Arc::new(AtomicBool::new(false));
        release(&gate, RATE as usize);
        let buffered = spawn(source, Arc::clone(&rebuffering));
        wait_until("the first fill", || buffered.is_ready());

        let (buffered, pulled) = pull_without_blocking(buffered, RATE as usize * 2);
        assert!(pulled[..READY].iter().all(|&s| s == 0.5));
        assert_eq!(*pulled.last().unwrap(), 0.0);
        assert!(rebuffering.load(Ordering::Acquire));

        release(&gate, usize::MAX);
        let mut buffered = buffered;
        wait_until("real samples again", || buffered.next() == Some(0.5));
        assert!(!rebuffering.load(Ordering::Acquire));
    }

    #[test]
    fn a_short_track_starts_and_ends_without_waiting_for_a_full_fill() {
        let source = SamplesBuffer::new(nz!(1), nz!(8_000), vec![0.5; 100]);
        let buffered = spawn(source, Arc::default());
        wait_until("the end of decoding", || buffered.is_ready());

        let (_, pulled) = pull_without_blocking(buffered, 1_000);
        assert_eq!(pulled, vec![0.5; 100]);
    }

    fn wav_header(seconds: u32) -> Vec<u8> {
        let data_len = RATE * seconds * 2;
        let mut bytes = Vec::with_capacity(44);
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&RATE.to_le_bytes());
        bytes.extend_from_slice(&(RATE * 2).to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_len.to_le_bytes());
        bytes
    }

    fn pcm(value: i16, seconds: u32) -> Vec<u8> {
        value.to_le_bytes().repeat((RATE * seconds) as usize)
    }

    #[test]
    fn a_seek_on_a_live_stream_returns_while_the_bytes_are_still_withheld() {
        const BEFORE: i16 = 4_096;
        const AFTER: i16 = 8_192;
        let (reader, mut writer) = RangedStream::in_ram(None);
        let header = wav_header(4);
        let before = pcm(BEFORE, 2);
        assert!(writer.write_at(0, &header).unwrap());
        assert!(writer.write_at(header.len() as u64, &before).unwrap());
        let decoder = open_decoder(reader, None).unwrap();
        let mut buffered = spawn(decoder, Arc::default());
        wait_until("the first fill", || buffered.is_ready());
        buffered.next();

        let started = Instant::now();
        buffered.try_seek(Duration::from_millis(2_500)).unwrap();
        assert!(started.elapsed() < Duration::from_millis(50));

        let (buffered, pulled) = pull_without_blocking(buffered, 2_000);
        assert!(pulled.iter().all(|&s| s == 0.0));

        assert!(writer
            .write_at((header.len() + before.len()) as u64, &pcm(AFTER, 2))
            .unwrap());
        writer.end(DownloadEnd::Complete);
        let mut buffered = buffered;
        let after = f32::from(AFTER) / 32_768.0;
        let mut heard = Vec::new();
        wait_until("the sought position", || {
            let sample = buffered.next();
            heard.push(sample);
            sample == Some(after)
        });
        assert!(heard.iter().all(|s| *s == Some(0.0) || *s == Some(after)));
        let rest: Vec<Sample> = buffered.collect();
        assert!(rest.iter().all(|&s| s == after));
    }

    #[test]
    fn silence_after_a_mid_frame_seek_keeps_the_channels_in_place() {
        let frames = RATE as usize * 2;
        let stereo: Vec<Sample> = (0..frames).flat_map(|_| [1.0, -1.0]).collect();
        let source = SamplesBuffer::new(nz!(2), nz!(8_000), stereo);
        let mut buffered = spawn(source, Arc::default());
        wait_until("the first fill", || buffered.is_ready());

        assert_eq!(buffered.next(), Some(1.0));
        buffered.try_seek(Duration::from_millis(500)).unwrap();
        wait_until("the seek to land and refill", || {
            let shared = &buffered.shared;
            if shared.acked_epoch.load(Ordering::Acquire) != 1 {
                return false;
            }
            let stale = shared.discard_until.load(Ordering::Acquire) - buffered.popped_total;
            buffered.consumer.occupied_len() >= stale as usize + READY * 2
        });
        let mut output = vec![1.0];
        output.extend(buffered.by_ref().take(64));

        for (index, sample) in output.iter().enumerate() {
            let expected = if index % 2 == 0 { 1.0 } else { -1.0 };
            assert!(
                *sample == 0.0 || *sample == expected,
                "channel swapped at {index}"
            );
        }
    }

    #[test]
    fn one_decoder_thread_per_source_gone_once_the_source_is_dropped() {
        let long = SamplesBuffer::new(nz!(1), nz!(8_000), vec![0.5; RATE as usize * 10]);
        let buffered = spawn(long, Arc::default());
        let shared = Arc::downgrade(&buffered.shared);
        assert_eq!(decoder_threads(&shared), 1);
        wait_until("a full ring", || {
            buffered.consumer.occupied_len() + CHUNK_SAMPLES > buffered.consumer.capacity().get()
        });

        drop(buffered);
        wait_for_thread_exit(&shared);
    }

    #[test]
    fn the_decoder_thread_exits_after_the_track_was_fully_decoded() {
        let short = SamplesBuffer::new(nz!(1), nz!(8_000), vec![0.5; 100]);
        let buffered = spawn(short, Arc::default());
        let shared = Arc::downgrade(&buffered.shared);
        wait_until("the end of decoding", || buffered.has_ended());
        assert_eq!(decoder_threads(&shared), 1);

        drop(buffered);
        wait_for_thread_exit(&shared);
    }

    #[test]
    fn the_decoder_thread_exits_after_the_player_stops() {
        let long = SamplesBuffer::new(nz!(1), nz!(8_000), vec![0.5; RATE as usize * 10]);
        let buffered = spawn(long, Arc::default());
        let shared = Arc::downgrade(&buffered.shared);
        let (player, mut output) = Player::new();
        player.append(buffered);
        output.by_ref().take(100).for_each(drop);

        player.stop();
        output.by_ref().take(100).for_each(drop);
        wait_for_thread_exit(&shared);
    }

    #[test]
    fn a_dropped_source_clears_the_rebuffering_it_raised() {
        let (source, gate) = gated(vec![0.5; RATE as usize * 3]);
        let rebuffering = Arc::new(AtomicBool::new(false));
        let mut buffered = spawn(source, Arc::clone(&rebuffering));
        buffered.next();
        assert!(rebuffering.load(Ordering::Acquire));

        drop(buffered);
        assert!(!rebuffering.load(Ordering::Acquire));
        release(&gate, usize::MAX);
    }
}
