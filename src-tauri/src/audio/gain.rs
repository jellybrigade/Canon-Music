use rodio::source::{LimitSettings, SeekError};
use rodio::{ChannelCount, Sample, SampleRate, Source};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

// How soon a changed ReplayGain setting reaches the playing source.
const GAIN_REFRESH: Duration = Duration::from_millis(50);

/// The ReplayGain multiplier of whichever source is playing now; the gapless marker writes the
/// next track's value at the sample where it starts.
pub(crate) struct SharedGain(AtomicU32);

impl SharedGain {
    pub(crate) fn new(gain: f32) -> Self {
        Self(AtomicU32::new(sanitize_gain(gain).to_bits()))
    }

    pub(crate) fn get(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }

    pub(crate) fn set(&self, gain: f32) {
        self.0
            .store(sanitize_gain(gain).to_bits(), Ordering::Relaxed);
    }
}

pub(crate) fn sanitize_gain(gain: f32) -> f32 {
    if gain.is_finite() && gain >= 0.0 {
        gain
    } else {
        1.0
    }
}

/// Scales `source` by its own ReplayGain from its first sample, follows later setting changes
/// through `shared`, and limits the result so a positive gain can't clip. The limiter has no
/// look-ahead, so its first ~10 ms of attack still overshoot; the ceiling catches those.
pub(crate) fn with_replay_gain<S>(
    source: S,
    gain: f32,
    shared: Arc<SharedGain>,
) -> impl Source + Send + 'static
where
    S: Source + Send + 'static,
{
    Ceiling(
        source
            .amplify(sanitize_gain(gain))
            .periodic_access(GAIN_REFRESH, move |amplified| {
                amplified.set_factor(shared.get())
            })
            .limit(LimitSettings::default()),
    )
}

struct Ceiling<S>(S);

impl<S: Source> Iterator for Ceiling<S> {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        self.0.next().map(|sample| sample.clamp(-1.0, 1.0))
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.0.size_hint()
    }
}

impl<S: Source> Source for Ceiling<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.0.current_span_len()
    }

    fn channels(&self) -> ChannelCount {
        self.0.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.0.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.0.total_duration()
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.0.try_seek(pos)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    use rodio::nz;

    const RATE: u32 = 44_100;

    fn sine(amplitude: f32, seconds: f32) -> SamplesBuffer {
        let frames = (RATE as f32 * seconds) as usize;
        let samples: Vec<f32> = (0..frames)
            .map(|i| amplitude * (i as f32 * 440.0 * std::f32::consts::TAU / RATE as f32).sin())
            .collect();
        SamplesBuffer::new(nz!(1), nz!(44_100), samples)
    }

    fn peak(samples: impl Iterator<Item = f32>) -> f32 {
        samples.fold(0.0, |max, s| max.max(s.abs()))
    }

    #[test]
    fn a_twelve_decibel_boost_never_leaves_full_scale() {
        let gain = 10f32.powf(12.0 / 20.0);
        let shared = Arc::new(SharedGain::new(gain));
        let output = with_replay_gain(sine(0.9, 2.0), gain, shared);
        let samples: Vec<f32> = output.collect();
        assert!(peak(samples.iter().copied()) <= 1.0);
        // Past the attack, the limiter itself holds the level under full scale.
        assert!(peak(samples[RATE as usize / 20..].iter().copied()) < 0.95);
    }

    #[test]
    fn a_quiet_source_keeps_its_gain() {
        let shared = Arc::new(SharedGain::new(0.5));
        let output = with_replay_gain(sine(0.5, 0.5), 0.5, shared);
        assert!((peak(output) - 0.25).abs() < 0.01);
    }

    #[test]
    fn a_setting_change_reaches_the_playing_source() {
        let shared = Arc::new(SharedGain::new(1.0));
        let mut output = with_replay_gain(sine(0.5, 1.0), 1.0, Arc::clone(&shared));
        assert!((peak(output.by_ref().take(RATE as usize / 4)) - 0.5).abs() < 0.01);
        shared.set(0.5);
        assert!((peak(output.skip(RATE as usize / 4)) - 0.25).abs() < 0.01);
    }

    #[test]
    fn a_gain_that_is_no_number_plays_at_unity() {
        assert_eq!(sanitize_gain(f32::NAN), 1.0);
        assert_eq!(sanitize_gain(f32::INFINITY), 1.0);
        assert_eq!(sanitize_gain(-2.0), 1.0);
        assert_eq!(sanitize_gain(0.5), 0.5);
    }
}
