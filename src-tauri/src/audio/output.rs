use super::visualizer::VisualizerTap;
use rodio::cpal::traits::{DeviceTrait, HostTrait};
use rodio::cpal::{
    BufferSize, Device, ErrorKind, SupportedStreamConfig, SupportedStreamConfigRange,
};
use rodio::mixer::Mixer;
use rodio::{DeviceSinkBuilder, DeviceSinkError, MixerDeviceSink};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

// Headroom against underruns while the machine is busy (the ALSA plugin's default was too small).
// Pause, volume and seek reach the speakers this much later, which a music player can afford.
pub(crate) const OUTPUT_BUFFER_MS: u32 = 100;
// Rates above this make PipeWire switch to a larger quantum; it needs a moment before sound flows.
const HIGH_RATE: u32 = 48_000;
const HIGH_RATE_SETTLE: Duration = Duration::from_millis(150);
// The output sits in front of the ALSA plugin of the sound server, so the server resamples
// rather than rodio's linear conversion, and a null `default` route can't swallow the sound.
#[cfg(target_os = "linux")]
const SOUND_SERVER_DEVICES: [&str; 2] = ["pipewire", "pulse"];

fn output_buffer_frames(sample_rate: u32) -> u32 {
    (sample_rate * OUTPUT_BUFFER_MS / 1000).max(1)
}

/// How far the speakers trail what the player has pulled: the buffer the stream actually got,
/// which differs from `OUTPUT_BUFFER_MS` when the explicit-buffer open fell back.
pub(crate) fn output_lead(buffer_size: &BufferSize, sample_rate: u32) -> Duration {
    match buffer_size {
        BufferSize::Fixed(frames) if sample_rate > 0 => {
            Duration::from_secs_f64(f64::from(*frames) / f64::from(sample_rate))
        }
        _ => Duration::from_millis(u64::from(OUTPUT_BUFFER_MS)),
    }
}

/// Errors after which the output stream produces no more sound; the rest are glitches it survives.
fn output_error_is_fatal(kind: ErrorKind) -> bool {
    !matches!(
        kind,
        ErrorKind::Xrun | ErrorKind::DeviceChanged | ErrorKind::RealtimeDenied
    )
}

/// What a device can play and what the output is open at, so the next track's rate can be
/// planned without touching the device.
#[derive(Clone, Debug)]
pub(crate) struct OutputShape {
    supported: Vec<SupportedStreamConfigRange>,
    default: Option<SupportedStreamConfig>,
    // The track rate the output was last opened for (None: the device default, at startup).
    requested: Option<u32>,
    rate: u32,
}

impl OutputShape {
    /// The configs to try for a track at `track_rate`, best first: the exact rate, the device's
    /// highest rate, then its default. Within a rate, the default's channels and format win.
    fn candidates(&self, track_rate: Option<u32>) -> Vec<SupportedStreamConfig> {
        let like_default = |range: &SupportedStreamConfigRange| {
            self.default.as_ref().map(|d| {
                (
                    range.channels() == d.channels(),
                    range.sample_format() == d.sample_format(),
                )
            })
        };
        let preference = |a: &&SupportedStreamConfigRange, b: &&SupportedStreamConfigRange| {
            like_default(a)
                .cmp(&like_default(b))
                .then_with(|| a.cmp_default_heuristics(b))
        };
        let mut candidates = Vec::new();
        if let Some(rate) = track_rate {
            let exact = self
                .supported
                .iter()
                .filter(|range| range.contains_rate(rate))
                .max_by(preference);
            candidates.extend(exact.and_then(|range| range.try_with_sample_rate(rate)));
            let highest = self.supported.iter().max_by(|a, b| {
                a.max_sample_rate()
                    .cmp(&b.max_sample_rate())
                    .then_with(|| preference(a, b))
            });
            candidates.extend(highest.map(|range| range.with_max_sample_rate()));
        }
        candidates.extend(self.default);
        let mut unique: Vec<SupportedStreamConfig> = Vec::with_capacity(candidates.len());
        for candidate in candidates {
            if !unique.contains(&candidate) {
                unique.push(candidate);
            }
        }
        unique
    }

    /// The rate the output is open at.
    pub(crate) fn rate(&self) -> u32 {
        self.rate
    }

    /// True when a track at `track_rate` plays on the output as it is open now, so it can follow
    /// gaplessly; false when it would reopen the output at another rate.
    pub(crate) fn takes(&self, track_rate: u32) -> bool {
        if self.requested == Some(track_rate) {
            return true;
        }
        self.candidates(Some(track_rate))
            .first()
            .is_none_or(|best| best.sample_rate() == self.rate)
    }
}

/// The open output stream and what its device can do.
pub(crate) struct Output {
    sink: MixerDeviceSink,
    device: Device,
    shape: OutputShape,
}

impl Output {
    pub(crate) fn mixer(&self) -> &Mixer {
        self.sink.mixer()
    }

    pub(crate) fn shape(&self) -> &OutputShape {
        &self.shape
    }

    pub(crate) fn lead(&self) -> Duration {
        let config = self.sink.config();
        output_lead(config.buffer_size(), config.sample_rate().get())
    }
}

fn shape_of(device: &Device, requested: Option<u32>) -> OutputShape {
    OutputShape {
        supported: device
            .supported_output_configs()
            .map(Iterator::collect)
            .unwrap_or_default(),
        default: device.default_output_config().ok(),
        requested,
        rate: 0,
    }
}

fn preferred_device() -> Option<Device> {
    let host = rodio::cpal::default_host();
    #[cfg(target_os = "linux")]
    for name in SOUND_SERVER_DEVICES {
        let id = rodio::cpal::DeviceId::new(host.id(), name);
        if let Some(device) = host.device_by_id(&id) {
            return Some(device);
        }
    }
    host.default_output_device()
}

/// Opens the output for a track at `track_rate` (None: the device default), trying each of
/// `OutputShape::candidates` with an explicit buffer, then the system default device.
/// A fatal stream error sets `output_lost`, since rodio's players never drain once it dies.
pub(crate) fn open_output(
    output_lost: &Arc<AtomicBool>,
    track_rate: Option<u32>,
    device: Option<Device>,
) -> Result<Output, DeviceSinkError> {
    let output_lost = Arc::clone(output_lost);
    let on_error = move |e: rodio::cpal::Error| {
        eprintln!("Audio output error: {e}");
        if output_error_is_fatal(e.kind()) {
            output_lost.store(true, Ordering::Release);
        }
    };
    let open_on = |device: &Device| -> Result<Output, DeviceSinkError> {
        let shape = shape_of(device, track_rate);
        let mut last_error = DeviceSinkError::NoDevice;
        for config in shape.candidates(track_rate) {
            let opened = DeviceSinkBuilder::default()
                .with_device(device.clone())
                .with_supported_config(&config)
                .with_buffer_size(BufferSize::Fixed(output_buffer_frames(
                    config.sample_rate(),
                )))
                .with_error_callback(on_error.clone())
                .open_stream();
            match opened {
                Ok(sink) => return Ok(finish(sink, device.clone(), shape)),
                Err(e) => {
                    eprintln!(
                        "Audio output at {} Hz with explicit buffer failed ({e})",
                        config.sample_rate()
                    );
                    last_error = e;
                }
            }
        }
        Err(last_error)
    };
    let preferred = device
        .or_else(preferred_device)
        .ok_or(DeviceSinkError::NoDevice)?;
    open_on(&preferred).or_else(|e| {
        let system = rodio::cpal::default_host()
            .default_output_device()
            .ok_or(DeviceSinkError::NoDevice)?;
        eprintln!("Audio output on the preferred device failed ({e}); trying the system default");
        open_on(&system).or_else(|_| {
            let sink = DeviceSinkBuilder::from_device(system.clone())?
                .with_error_callback(on_error.clone())
                .open_sink_or_fallback()?;
            Ok(finish(sink, system.clone(), shape_of(&system, track_rate)))
        })
    })
}

fn finish(mut sink: MixerDeviceSink, device: Device, shape: OutputShape) -> Output {
    // Reopening at a new rate drops the old stream on purpose.
    sink.log_on_drop(false);
    let rate = sink.config().sample_rate().get();
    Output {
        sink,
        device,
        shape: OutputShape { rate, ..shape },
    }
}

/// A missing or lost output always reopens, so a device that comes back plays again.
fn needs_reopen(is_open: bool, is_lost: bool, takes_track: bool) -> bool {
    !is_open || is_lost || !takes_track
}

/// Moves the output to a track at `track_rate` when it is open at another rate, lost, or not
/// open at all. The old stream closes first, since a hardware device may take only one.
/// Returns false when no output opens.
pub(crate) fn follow_track_rate(
    slot: &mut Option<Output>,
    output_lost: &Arc<AtomicBool>,
    track_rate: u32,
    visualizer: &VisualizerTap,
) -> bool {
    let is_lost = output_lost.load(Ordering::Acquire);
    let takes = slot
        .as_ref()
        .is_some_and(|current| current.shape.takes(track_rate));
    if !needs_reopen(slot.is_some(), is_lost, takes) {
        return true;
    }
    let device = slot.take().map(|current| current.device);
    // A lost device may be gone for good, so that reopen starts from the preferred device again.
    let device = device.filter(|_| !is_lost);
    match open_output(output_lost, Some(track_rate), device) {
        Ok(output) => {
            output_lost.store(false, Ordering::Release);
            visualizer.set_output_lead(output.lead());
            let settle = output.shape.rate > HIGH_RATE;
            *slot = Some(output);
            if settle {
                std::thread::sleep(HIGH_RATE_SETTLE);
            }
            true
        }
        Err(e) => {
            eprintln!("Audio output at {track_rate} Hz failed ({e})");
            false
        }
    }
}

/// The output slot every play shares; reopening and connecting a player happen under its lock,
/// so an outdated play can't swap the output out from under the track that replaced it.
pub(crate) type SharedOutput = Arc<Mutex<Option<Output>>>;

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::cpal::{SampleFormat, SupportedBufferSize};

    fn range(
        channels: u16,
        min: u32,
        max: u32,
        format: SampleFormat,
    ) -> SupportedStreamConfigRange {
        SupportedStreamConfigRange::new(channels, min, max, SupportedBufferSize::Unknown, format)
    }

    fn config(channels: u16, rate: u32, format: SampleFormat) -> SupportedStreamConfig {
        SupportedStreamConfig::new(channels, rate, SupportedBufferSize::Unknown, format)
    }

    fn shape(supported: Vec<SupportedStreamConfigRange>, rate: u32) -> OutputShape {
        OutputShape {
            supported,
            default: Some(config(2, 48_000, SampleFormat::F32)),
            requested: None,
            rate,
        }
    }

    fn rates(candidates: &[SupportedStreamConfig]) -> Vec<u32> {
        candidates
            .iter()
            .map(SupportedStreamConfig::sample_rate)
            .collect()
    }

    #[test]
    fn a_track_rate_the_device_takes_comes_first_then_its_highest_then_its_default() {
        let device = shape(vec![range(2, 8_000, 192_000, SampleFormat::F32)], 48_000);
        assert_eq!(
            rates(&device.candidates(Some(44_100))),
            vec![44_100, 192_000, 48_000]
        );
    }

    #[test]
    fn a_rate_the_device_lacks_opens_at_its_highest() {
        let device = shape(
            vec![
                range(2, 48_000, 48_000, SampleFormat::F32),
                range(2, 96_000, 96_000, SampleFormat::I32),
            ],
            48_000,
        );
        assert_eq!(
            rates(&device.candidates(Some(44_100))),
            vec![96_000, 48_000]
        );
    }

    #[test]
    fn at_startup_the_output_opens_at_the_device_default() {
        let device = shape(vec![range(2, 8_000, 192_000, SampleFormat::F32)], 0);
        assert_eq!(rates(&device.candidates(None)), vec![48_000]);
    }

    #[test]
    fn the_exact_rate_keeps_the_default_channels_and_format() {
        let device = shape(
            vec![
                range(6, 8_000, 192_000, SampleFormat::F32),
                range(2, 8_000, 192_000, SampleFormat::I16),
                range(2, 8_000, 192_000, SampleFormat::F32),
            ],
            48_000,
        );
        let best = &device.candidates(Some(44_100))[0];
        assert_eq!(best.channels(), 2);
        assert_eq!(best.sample_format(), SampleFormat::F32);
    }

    #[test]
    fn a_device_with_no_configs_still_tries_its_default() {
        let device = shape(vec![], 48_000);
        assert_eq!(rates(&device.candidates(Some(44_100))), vec![48_000]);
    }

    #[test]
    fn a_gapless_track_at_another_rate_is_refused_and_one_at_the_same_rate_is_taken() {
        let device = shape(vec![range(2, 8_000, 192_000, SampleFormat::F32)], 44_100);
        assert!(device.takes(44_100));
        assert!(!device.takes(48_000));
        assert!(!device.takes(96_000));
    }

    #[test]
    fn a_rate_the_device_lacks_is_taken_when_it_would_open_at_the_current_rate() {
        let fixed = shape(vec![range(2, 48_000, 48_000, SampleFormat::F32)], 48_000);
        assert!(fixed.takes(44_100));
    }

    #[test]
    fn the_rate_the_output_was_opened_for_is_taken_even_after_a_fallback() {
        let fell_back = OutputShape {
            requested: Some(88_200),
            ..shape(vec![range(2, 8_000, 192_000, SampleFormat::F32)], 48_000)
        };
        assert!(fell_back.takes(88_200));
    }

    #[test]
    fn a_missing_or_lost_output_reopens_and_a_healthy_one_at_the_right_rate_stays() {
        assert!(!needs_reopen(true, false, true));
        assert!(needs_reopen(true, false, false));
        assert!(needs_reopen(true, true, true));
        assert!(needs_reopen(false, false, false));
    }

    #[test]
    fn output_buffer_holds_the_same_time_at_any_sample_rate() {
        assert_eq!(output_buffer_frames(44_100), 4_410);
        assert_eq!(output_buffer_frames(48_000), 4_800);
        assert_eq!(output_buffer_frames(96_000), 9_600);
    }

    #[test]
    fn only_a_dead_stream_counts_as_a_lost_output() {
        assert!(output_error_is_fatal(ErrorKind::DeviceNotAvailable));
        assert!(output_error_is_fatal(ErrorKind::HostUnavailable));
        assert!(output_error_is_fatal(ErrorKind::StreamInvalidated));
        assert!(!output_error_is_fatal(ErrorKind::Xrun));
        assert!(!output_error_is_fatal(ErrorKind::DeviceChanged));
        assert!(!output_error_is_fatal(ErrorKind::RealtimeDenied));
    }

    #[test]
    fn the_lead_is_the_buffer_the_stream_got() {
        assert_eq!(
            output_lead(&BufferSize::Fixed(2_205), 44_100),
            Duration::from_millis(50)
        );
        assert_eq!(
            output_lead(&BufferSize::Fixed(4_800), 48_000),
            Duration::from_millis(100)
        );
        assert_eq!(
            output_lead(&BufferSize::Default, 44_100),
            Duration::from_millis(100)
        );
        assert_eq!(
            output_lead(&BufferSize::Fixed(2_205), 0),
            Duration::from_millis(100)
        );
    }

    #[test]
    fn output_buffer_is_never_zero() {
        assert_eq!(output_buffer_frames(0), 1);
    }
}
