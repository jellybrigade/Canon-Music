pub(crate) mod buffered;
pub mod control;
pub(crate) mod gain;
pub(crate) mod output;
pub mod playback;
pub(crate) mod playing;
pub mod visualizer;
pub mod waveform;

use rodio::decoder::DecoderError;
use rodio::{Decoder, Player};
use std::collections::HashMap;
use std::io::{Read, Seek};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Combines Read + Seek + Send into a single object-safe trait so we can
/// box either a Cursor (prefetch cache hit) or a RangedStream (live fetch).
pub(crate) trait AudioReader: Read + Seek + Send + Sync {}
impl<T: Read + Seek + Send + Sync> AudioReader for T {}

pub(crate) fn http_client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .expect("failed to build HTTP client")
}

pub(crate) fn http_client_long() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .expect("failed to build HTTP client")
}

/// rodio's plain `Decoder::new` marks the reader unseekable, so every backward seek fails.
/// Coarse seek (nearest packet, not the exact sample) only with a byte length: symphonia's
/// coarse MP3 seek estimates the offset from it, and without one refuses every seek.
pub(crate) fn open_decoder<R>(reader: R, byte_len: Option<u64>) -> Result<Decoder<R>, DecoderError>
where
    R: Read + Seek + Send + Sync + 'static,
{
    let builder = Decoder::builder().with_data(reader).with_seekable(true);
    match byte_len {
        Some(len) => builder.with_byte_len(len).with_coarse_seek(true).build(),
        None => builder.build(),
    }
}

pub(crate) struct PosTracker {
    pub(crate) play_start: Option<Instant>,
    pub(crate) offset: f64,
    pub(crate) speed: f32,
}

impl PosTracker {
    fn current(&self) -> f64 {
        match self.play_start {
            Some(t) => self.offset + t.elapsed().as_secs_f64() * self.speed as f64,
            None => self.offset,
        }
    }
}

pub(crate) struct AudioState {
    // None when no output device opened; reopened at each track's sample rate.
    pub(crate) output: output::SharedOutput,
    // Set by the output stream's error callback once it can no longer play anything.
    pub(crate) output_lost: Arc<AtomicBool>,
    pub(crate) sink: Arc<Mutex<Option<Arc<Player>>>>,
    pub(crate) play_id: Arc<AtomicU64>,
    pub(crate) pos: Arc<Mutex<PosTracker>>,
    // The user's volume only; ReplayGain lives in each source (`gain::with_replay_gain`).
    pub(crate) volume: Arc<Mutex<f32>>,
    pub(crate) replay_gain: Arc<gain::SharedGain>,
    pub(crate) speed: Arc<Mutex<f32>>,
    // URL → pre-fetched track. Populated by audio_prefetch; consumed (and cleared) by audio_play.
    pub(crate) prefetch_cache: Arc<Mutex<HashMap<String, playback::Prefetched>>>,
    // Bumped on every pause/resume to cancel in-flight fade threads.
    pub(crate) fade_gen: Arc<AtomicU64>,
    // True from audio_pause until the next resume/play/stop. The pause fade thread checks this
    // rather than fade_gen when it reaches its final sink.pause(), so an unrelated fade_gen bump
    // (audio_seek, audio_volume) cancels the volume ramp without also cancelling the pause itself.
    pub(crate) pause_pending: Arc<AtomicBool>,
    // Set when a next track has been appended for gapless playback; cleared on transition or explicit play.
    pub(crate) gapless_queued: Arc<AtomicBool>,
    // play_id under which playback reached the queued gapless source; 0 once the watcher reports it.
    pub(crate) gapless_started: Arc<AtomicU64>,
    // State of the latest queued gapless source, so audio_withdraw_next can skip it before it plays.
    pub(crate) gapless_handoff: Arc<Mutex<Option<Arc<AtomicU8>>>>,
    pub(crate) visualizer: Arc<visualizer::VisualizerTap>,
    // True while the playing source has run dry and plays silence until its decoder catches up.
    pub(crate) rebuffering: Arc<AtomicBool>,
    // Which download feeds the audible track, so the frontend learns when it finishes.
    pub(crate) downloads: Arc<playing::PlayingDownload>,
    // The queued gapless track's format and download, reported when playback reaches it.
    pub(crate) next_track: Arc<Mutex<Option<playing::NextTrack>>>,
}

/// A silent 8 kHz mono 16-bit WAV.
#[cfg(test)]
pub(crate) fn test_wav(seconds: u32) -> Vec<u8> {
    const RATE: u32 = 8_000;
    let data_len = RATE * seconds * 2;
    let mut bytes = Vec::with_capacity(44 + data_len as usize);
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
    bytes.resize(44 + data_len as usize, 0);
    bytes
}

/// A silent MPEG-1 Layer III stream (128 kbps, 44.1 kHz, mono) with no Xing header, like most
/// files in a library: its frames carry zeroed side info, which decodes to silence.
#[cfg(test)]
pub(crate) fn test_mp3(seconds: u32) -> Vec<u8> {
    const FRAME_LEN: usize = 417;
    const HEADER: [u8; 4] = [0xFF, 0xFB, 0x90, 0xC4];
    let frames = (seconds as usize * 44_100).div_ceil(1_152);
    let mut frame = HEADER.to_vec();
    frame.resize(FRAME_LEN, 0);
    frame.repeat(frames)
}
