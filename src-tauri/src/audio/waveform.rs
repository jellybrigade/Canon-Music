use super::{http_client_long, open_decoder, AudioState};
use crate::stream_classify::{classify_stream_response, StreamVerdict, STREAM_HEAD_BYTES};
use rodio::Source;
use std::collections::HashMap;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

const CANCELLED: &str = "cancelled";
const TRUNCATED: &str = "the track's audio ended early";

/// Records whether any read failed; the decoder reports a failed read as the end of the track.
struct FailureWatch<R> {
    inner: R,
    failed: Arc<AtomicBool>,
}

impl<R: Read> Read for FailureWatch<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.inner.read(buf).inspect_err(|e| {
            if e.kind() != std::io::ErrorKind::Interrupted {
                self.failed.store(true, Ordering::Release);
            }
        })
    }
}

impl<R: Seek> Seek for FailureWatch<R> {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

struct RunningEntry {
    cancelled: Arc<AtomicBool>,
    batch: Option<String>,
}

#[derive(Default)]
struct RegistryState {
    running: HashMap<String, RunningEntry>,
    /// Stopped batch -> the track it let finish. Kept for the process: an extraction of a
    /// stopped batch can still be on its way here (IPC, a busy blocking pool).
    stopped_batches: HashMap<String, Option<String>>,
    /// The newest track start's keep: a player extraction asked for before it arrives late.
    kept_generation: u64,
}

/// Extractions running now, by track id. Cancelling flags only these, so an id cancelled after
/// its run ended can't stop a later run of the same track; a stopped batch also stops its late arrivals.
#[derive(Default)]
struct ExtractionRegistry {
    state: Mutex<RegistryState>,
}

impl ExtractionRegistry {
    fn begin(&self, track_id: &str, batch: Option<&str>, generation: u64) -> Arc<AtomicBool> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let is_stopped = match batch {
            Some(batch) => state
                .stopped_batches
                .get(batch)
                .is_some_and(|kept| kept.as_deref() != Some(track_id)),
            None => generation < state.kept_generation,
        };
        let cancelled = Arc::new(AtomicBool::new(is_stopped));
        state.running.insert(
            track_id.to_string(),
            RunningEntry {
                cancelled: cancelled.clone(),
                batch: batch.map(str::to_string),
            },
        );
        cancelled
    }

    fn end(&self, track_id: &str, flag: &Arc<AtomicBool>) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state
            .running
            .get(track_id)
            .is_some_and(|entry| Arc::ptr_eq(&entry.cancelled, flag))
        {
            state.running.remove(track_id);
        }
    }

    fn keep_only(&self, track_ids: &[String], generation: u64) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if generation < state.kept_generation {
            return;
        }
        state.kept_generation = generation;
        for (id, entry) in &state.running {
            if entry.batch.is_none() && !track_ids.contains(id) {
                entry.cancelled.store(true, Ordering::Release);
            }
        }
    }

    fn stop_batch(&self, batch: &str, keep_track_id: Option<&str>) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .stopped_batches
            .insert(batch.to_string(), keep_track_id.map(str::to_string));
        for (id, entry) in &state.running {
            if entry.batch.as_deref() == Some(batch) && Some(id.as_str()) != keep_track_id {
                entry.cancelled.store(true, Ordering::Release);
            }
        }
    }
}

static EXTRACTIONS: LazyLock<ExtractionRegistry> = LazyLock::new(ExtractionRegistry::default);

/// Removes the run from the registry on every exit path.
struct RunningExtraction<'a> {
    registry: &'a ExtractionRegistry,
    track_id: String,
    cancelled: Arc<AtomicBool>,
}

impl<'a> RunningExtraction<'a> {
    fn start(
        registry: &'a ExtractionRegistry,
        track_id: &str,
        batch: Option<&str>,
        generation: u64,
    ) -> Self {
        let cancelled = registry.begin(track_id, batch, generation);
        Self {
            registry,
            track_id: track_id.to_string(),
            cancelled,
        }
    }
}

impl Drop for RunningExtraction<'_> {
    fn drop(&mut self) {
        self.registry.end(&self.track_id, &self.cancelled);
    }
}

/// Stops every extraction started with `batch`, now or later, except `keep_track_id`'s.
#[tauri::command]
pub fn audio_stop_waveform_batch(batch: String, keep_track_id: Option<String>) {
    EXTRACTIONS.stop_batch(&batch, keep_track_id.as_deref());
}

const BUCKET_COUNT: usize = 200;
// Small, so the first bars appear quickly; later bars still go out in batches.
const EMIT_BATCH: usize = 2;
// How long a waveform waits for its playing track's stream to open before fetching its own.
const AUDIBLE_WAIT: Duration = Duration::from_secs(30);
const TEMP_FILE_PREFIX: &str = "canon_wf_";
// A temp file this old belongs to no running extraction: a quit or crash left it behind.
const ORPHAN_AGE: Duration = Duration::from_secs(10 * 60);

/// Wraps a growing temp file so the decoder blocks instead of getting premature EOF.
/// When the download thread is still writing, checks available bytes before reading to
/// avoid hitting EOF; only waits when not enough data is available yet.
struct GrowingFileReader {
    file: std::fs::File,
    download_done: Arc<AtomicBool>,
    download_err: Arc<Mutex<Option<String>>>,
}

impl Read for GrowingFileReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if self.download_done.load(Ordering::Acquire) {
                let read = self.file.read(buf)?;
                // A download that failed partway ends the file early: that is no end of track.
                if read == 0 && !buf.is_empty() {
                    if let Some(e) = self
                        .download_err
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                    {
                        return Err(std::io::Error::other(e.clone()));
                    }
                }
                return Ok(read);
            }

            // Compute how many bytes are safely readable without risking EOF.
            // Leave an 8 KB margin.
            let current_pos = self.file.stream_position()?;
            let file_size = self.file.metadata().map(|m| m.len()).unwrap_or(0);
            let safe_bytes = file_size.saturating_sub(current_pos + 8192) as usize;

            if safe_bytes == 0 {
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }

            let read_len = buf.len().min(safe_bytes);
            return self.file.read(&mut buf[..read_len]);
        }
    }
}

impl Seek for GrowingFileReader {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        self.file.seek(pos)
    }
}

/// Removed on every exit path.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Stops the download thread and waits for it on every exit path.
struct DownloadThread {
    handle: Option<std::thread::JoinHandle<()>>,
    abandon: Arc<AtomicBool>,
}

impl Drop for DownloadThread {
    fn drop(&mut self) {
        self.abandon.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

/// Reads a waveform from the bytes the player already has for `playback_url`, else
/// downloads `url` itself.
#[tauri::command]
pub async fn audio_extract_waveform(
    app: tauri::AppHandle,
    track_id: String,
    url: String,
    duration_secs: f64,
    batch: Option<String>,
    playback_url: Option<String>,
    generation: Option<u64>,
) -> Result<(), String> {
    let audible = Arc::clone(&app.state::<AudioState>().audible);
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let run = RunningExtraction::start(
            &EXTRACTIONS,
            &track_id,
            batch.as_deref(),
            generation.unwrap_or(0),
        );
        let cancelled = run.cancelled.clone();
        let emit_chunk = |offset: usize, peaks: &[f32]| {
            let _ = app.emit(
                "waveform_chunk",
                serde_json::json!({ "track_id": track_id, "offset": offset, "peaks": peaks }),
            );
        };
        let played = playback_url
            .and_then(|playback_url| audible.take(&playback_url, &cancelled, AUDIBLE_WAIT));
        let peaks = match played {
            Some(reader) => extract_peaks(reader, duration_secs, &cancelled, emit_chunk)?,
            None => extract_downloaded(&track_id, &url, duration_secs, &cancelled, emit_chunk)?,
        };
        let _ = app.emit(
            "waveform_complete",
            serde_json::json!({ "track_id": track_id, "peaks": peaks }),
        );
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Streams `url` into a temp file and decodes it while it arrives.
fn extract_downloaded(
    track_id: &str,
    url: &str,
    duration_secs: f64,
    cancelled: &Arc<AtomicBool>,
    on_chunk: impl FnMut(usize, &[f32]),
) -> Result<Vec<f32>, String> {
    // Sanitize track_id for use as a filename component
    let safe_id: String = track_id
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let temp = TempFile(std::env::temp_dir().join(format!("{TEMP_FILE_PREFIX}{safe_id}.tmp")));
    let temp_path_dl = temp.0.clone();

    let download_done = Arc::new(AtomicBool::new(false));
    let download_done_dl = download_done.clone();
    let download_err: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let download_err_dl = download_err.clone();
    let abandon = Arc::new(AtomicBool::new(false));
    let abandon_dl = abandon.clone();
    let cancelled_dl = cancelled.clone();
    let url = url.to_string();

    // Stream HTTP response bytes into the temp file concurrently with analysis
    let download = DownloadThread {
        abandon,
        handle: Some(std::thread::spawn(move || {
            let result = (|| -> Result<(), String> {
                let mut response = http_client_long()
                    .get(&url)
                    .send()
                    // The URL carries the login.
                    .map_err(|e| e.without_url().to_string())?;
                let status = response.status().as_u16();
                let ct = response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                // The decoder below would otherwise blame the file for an error envelope the
                // same way the playback path used to, only silently: the waveform just never
                // appears and nothing says why.
                let mut head = vec![0u8; STREAM_HEAD_BYTES];
                let mut filled = 0;
                while filled < head.len() {
                    match response.read(&mut head[filled..]) {
                        Ok(0) => break,
                        Ok(n) => filled += n,
                        Err(e) => return Err(e.to_string()),
                    }
                }
                head.truncate(filled);
                if let StreamVerdict::Failure(failure) =
                    classify_stream_response(status, &ct, &head)
                {
                    return Err(failure.message);
                }
                let mut file = std::fs::File::create(&temp_path_dl).map_err(|e| e.to_string())?;
                file.write_all(&head).map_err(|e| e.to_string())?;
                let mut chunk = vec![0u8; 64 * 1024];
                loop {
                    if cancelled_dl.load(Ordering::Acquire) || abandon_dl.load(Ordering::Acquire) {
                        return Err(CANCELLED.to_string());
                    }
                    match response.read(&mut chunk) {
                        Ok(0) => return Ok(()),
                        Ok(n) => file.write_all(&chunk[..n]).map_err(|e| e.to_string())?,
                        Err(e) => return Err(e.to_string()),
                    }
                }
            })();
            if let Err(e) = result {
                *download_err_dl.lock().unwrap_or_else(|e| e.into_inner()) = Some(e);
            }
            download_done_dl.store(true, Ordering::Release);
        })),
    };

    // Wait until enough bytes are written for format probing (64 KB), or download finishes
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let size = std::fs::metadata(&temp.0).map(|m| m.len()).unwrap_or(0);
        if size >= 65536
            || download_done.load(Ordering::Acquire)
            || cancelled.load(Ordering::Acquire)
            || Instant::now() > deadline
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }

    if let Some(e) = download_err
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
    {
        return Err(e);
    }

    let reader = GrowingFileReader {
        file: std::fs::File::open(&temp.0).map_err(|e| e.to_string())?,
        download_done,
        download_err,
    };
    let peaks = extract_peaks(reader, duration_secs, cancelled, on_chunk);
    // Joined before the temp file goes, so the download can't recreate it.
    drop(download);
    drop(temp);
    peaks
}

/// Decodes `reader` into `BUCKET_COUNT` RMS peaks, handing each batch to `on_chunk` as it
/// is built, and returns them normalized to the loudest.
fn extract_peaks<R>(
    reader: R,
    duration_secs: f64,
    cancelled: &AtomicBool,
    mut on_chunk: impl FnMut(usize, &[f32]),
) -> Result<Vec<f32>, String>
where
    R: Read + Seek + Send + Sync + 'static,
{
    let read_failed = Arc::new(AtomicBool::new(false));
    let reader = FailureWatch {
        inner: reader,
        failed: Arc::clone(&read_failed),
    };
    let source = open_decoder(reader, None).map_err(|e| e.to_string())?;
    let channels = source.channels().get() as usize;
    let sample_rate = source.sample_rate().get() as f64;

    // Compute bucket size from known track duration; fall back to 30-min estimate
    let estimated_frames = if duration_secs > 0.0 {
        (duration_secs * sample_rate) as usize
    } else {
        30 * 60 * 44100
    };
    let bucket_size = (estimated_frames / BUCKET_COUNT).max(1);

    let mut raw_peaks: Vec<f32> = Vec::with_capacity(BUCKET_COUNT);
    let mut bucket_sum_sq = 0.0f32;
    let mut bucket_count = 0usize;
    let mut chan_idx = 0usize;
    let mut frame_sum = 0.0f32;
    let mut pending_batch: Vec<f32> = Vec::with_capacity(EMIT_BATCH);
    let mut batch_offset = 0usize;

    for sample in source {
        // Mix channels down to mono as we go
        frame_sum += sample;
        chan_idx += 1;
        if chan_idx < channels {
            continue;
        }
        let mono_val = frame_sum / channels as f32;
        frame_sum = 0.0;
        chan_idx = 0;

        bucket_sum_sq += mono_val * mono_val;
        bucket_count += 1;
        if bucket_count < bucket_size {
            continue;
        }
        if cancelled.load(Ordering::Acquire) {
            break;
        }
        let rms = (bucket_sum_sq / bucket_count as f32).sqrt();
        raw_peaks.push(rms);
        pending_batch.push(rms);
        bucket_sum_sq = 0.0;
        bucket_count = 0;

        if pending_batch.len() >= EMIT_BATCH {
            on_chunk(batch_offset, &pending_batch);
            batch_offset = raw_peaks.len();
            pending_batch.clear();
        }
        if raw_peaks.len() >= BUCKET_COUNT {
            break;
        }
    }

    // A cancelled run ends the decode early too; its partial peaks must not be cached.
    if cancelled.load(Ordering::Acquire) {
        return Err(CANCELLED.to_string());
    }
    // The decoder ends quietly on a read error, so a track cut off would cache as half silence.
    if read_failed.load(Ordering::Acquire) {
        return Err(TRUNCATED.to_string());
    }

    if !pending_batch.is_empty() {
        on_chunk(batch_offset, &pending_batch);
    }
    // Flush any partial final bucket
    if bucket_count > 0 && raw_peaks.len() < BUCKET_COUNT {
        let rms = (bucket_sum_sq / bucket_count as f32).sqrt();
        raw_peaks.push(rms);
        on_chunk(raw_peaks.len() - 1, &[rms]);
    }
    while raw_peaks.len() < BUCKET_COUNT {
        raw_peaks.push(0.0);
    }

    let max_peak = raw_peaks.iter().cloned().fold(0.0f32, f32::max);
    if max_peak > 0.0 {
        for p in &mut raw_peaks {
            *p /= max_peak;
        }
    }
    Ok(raw_peaks)
}

/// Keeps the listed tracks' extractions and cancels every other one not run by a backfill
/// batch, so tracks skipped past stop downloading; one asked for before `generation` and
/// still on its way here starts cancelled.
#[tauri::command]
pub fn audio_keep_waveforms(track_ids: Vec<String>, generation: u64) {
    EXTRACTIONS.keep_only(&track_ids, generation);
}

/// Removes temp files no running extraction owns: one interrupted by a quit or a crash.
pub fn sweep_orphaned_temp_files(dir: &Path, older_than: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let is_ours = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(TEMP_FILE_PREFIX) && name.ends_with(".tmp"));
        let is_stale = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age >= older_than);
        if is_ours && is_stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// At startup: a second Canon still extracting keeps its files fresh, so only stale ones go.
pub fn sweep_orphaned_waveform_files() {
    sweep_orphaned_temp_files(&std::env::temp_dir(), ORPHAN_AGE);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is_cancelled(flag: &Arc<AtomicBool>) -> bool {
        flag.load(Ordering::Acquire)
    }

    /// Two seconds at 8 kHz: the first loud, the second silent.
    fn loud_then_silent_wav() -> Vec<u8> {
        let mut bytes = crate::audio::test_wav(2);
        for (i, sample) in bytes[44..44 + 16_000].chunks_exact_mut(2).enumerate() {
            let value: i16 = if i % 2 == 0 { 8_000 } else { -8_000 };
            sample.copy_from_slice(&value.to_le_bytes());
        }
        bytes
    }

    fn collect_peaks<R>(reader: R, cancelled: &AtomicBool) -> (Result<Vec<f32>, String>, Vec<f32>)
    where
        R: Read + Seek + Send + Sync + 'static,
    {
        let mut streamed = vec![f32::NAN; BUCKET_COUNT];
        let peaks = extract_peaks(reader, 2.0, cancelled, |offset, chunk| {
            streamed[offset..offset + chunk.len()].copy_from_slice(chunk);
        });
        (peaks, streamed)
    }

    #[test]
    fn peaks_span_the_whole_track_and_every_bar_is_sent_as_it_is_built() {
        let (peaks, streamed) = collect_peaks(
            std::io::Cursor::new(loud_then_silent_wav()),
            &AtomicBool::new(false),
        );
        let peaks = peaks.unwrap();

        assert_eq!(peaks.len(), BUCKET_COUNT);
        assert!(peaks[..BUCKET_COUNT / 2].iter().all(|&p| p > 0.99));
        assert!(peaks[BUCKET_COUNT / 2 + 1..].iter().all(|&p| p == 0.0));
        assert!(streamed.iter().all(|p| !p.is_nan()));
    }

    #[test]
    fn a_waveform_reads_the_players_download_as_it_arrives() {
        let bytes = loud_then_silent_wav();
        let (player, mut writer) = crate::streaming::RangedStream::in_ram(Some(bytes.len() as u64));
        let tap = player.tap().unwrap();
        let download = std::thread::spawn(move || {
            for (i, chunk) in bytes.chunks(4_000).enumerate() {
                std::thread::sleep(Duration::from_millis(1));
                assert!(writer.write_at((i * 4_000) as u64, chunk).unwrap());
            }
            writer.end(crate::streaming::DownloadEnd::Complete);
        });

        let (peaks, _) = collect_peaks(tap, &AtomicBool::new(false));
        download.join().unwrap();
        drop(player);

        let peaks = peaks.unwrap();
        assert!(peaks[..BUCKET_COUNT / 2].iter().all(|&p| p > 0.99));
        assert!(peaks[BUCKET_COUNT / 2 + 1..].iter().all(|&p| p == 0.0));
    }

    #[test]
    fn a_download_cut_off_partway_caches_no_waveform() {
        let bytes = loud_then_silent_wav();
        let (player, mut writer) = crate::streaming::RangedStream::in_ram(Some(bytes.len() as u64));
        let tap = player.tap().unwrap();
        assert!(writer.write_at(0, &bytes[..bytes.len() / 2]).unwrap());
        writer.end(crate::streaming::DownloadEnd::Failed);

        let (peaks, _) = collect_peaks(tap, &AtomicBool::new(false));
        drop(player);
        assert_eq!(peaks.unwrap_err(), TRUNCATED);
    }

    #[test]
    fn a_temp_file_whose_download_failed_reads_as_an_error_at_its_end() {
        let path = std::env::temp_dir().join(format!("canon-wf-failed-{}", std::process::id()));
        std::fs::write(&path, b"half").unwrap();
        let mut reader = GrowingFileReader {
            file: std::fs::File::open(&path).unwrap(),
            download_done: Arc::new(AtomicBool::new(true)),
            download_err: Arc::new(Mutex::new(Some("connection reset".to_string()))),
        };
        let mut out = Vec::new();
        let ending = reader.read_to_end(&mut out);
        let _ = std::fs::remove_file(&path);

        assert_eq!(out, b"half");
        assert!(ending.is_err());
    }

    #[test]
    fn a_cancelled_extraction_caches_nothing() {
        let (peaks, _) = collect_peaks(
            std::io::Cursor::new(loud_then_silent_wav()),
            &AtomicBool::new(true),
        );
        assert_eq!(peaks.unwrap_err(), CANCELLED);
    }

    #[test]
    fn keeping_tracks_cancels_every_other_player_extraction_but_no_backfill_one() {
        let registry = ExtractionRegistry::default();
        let current = RunningExtraction::start(&registry, "current", None, 0);
        let next = RunningExtraction::start(&registry, "next", None, 0);
        let skipped = RunningExtraction::start(&registry, "skipped", None, 0);
        let backfill = RunningExtraction::start(&registry, "b", Some("run-1"), 0);

        registry.keep_only(&["current".to_string(), "next".to_string()], 1);

        assert!(!is_cancelled(&current.cancelled));
        assert!(!is_cancelled(&next.cancelled));
        assert!(is_cancelled(&skipped.cancelled));
        assert!(!is_cancelled(&backfill.cancelled));
    }

    #[test]
    fn a_player_extraction_asked_for_before_a_newer_track_start_starts_cancelled() {
        let registry = ExtractionRegistry::default();
        registry.keep_only(&["playing".to_string()], 2);
        let late = RunningExtraction::start(&registry, "skipped", None, 1);
        let current = RunningExtraction::start(&registry, "playing", None, 2);
        let backfill = RunningExtraction::start(&registry, "b", Some("run-1"), 0);

        assert!(is_cancelled(&late.cancelled));
        assert!(!is_cancelled(&current.cancelled));
        assert!(!is_cancelled(&backfill.cancelled));
    }

    #[test]
    fn an_older_keep_arriving_late_changes_nothing() {
        let registry = ExtractionRegistry::default();
        registry.keep_only(&["new".to_string()], 2);
        let new = RunningExtraction::start(&registry, "new", None, 2);
        registry.keep_only(&["old".to_string()], 1);

        assert!(!is_cancelled(&new.cancelled));
    }

    #[test]
    fn the_sweep_removes_only_stale_waveform_temp_files() {
        let dir = std::env::temp_dir().join(format!("canon-wf-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let ours = dir.join(format!("{TEMP_FILE_PREFIX}a.tmp"));
        let other = dir.join("other.tmp");
        std::fs::write(&ours, b"x").unwrap();
        std::fs::write(&other, b"x").unwrap();

        sweep_orphaned_temp_files(&dir, Duration::from_secs(3600));
        assert!(
            ours.exists(),
            "a fresh file may belong to a running extraction"
        );

        sweep_orphaned_temp_files(&dir, Duration::ZERO);
        assert!(!ours.exists());
        assert!(other.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stopping_a_batch_flags_only_its_running_extractions_but_the_kept_one() {
        let registry = ExtractionRegistry::default();
        let a = RunningExtraction::start(&registry, "a", Some("run-1"), 0);
        let kept = RunningExtraction::start(&registry, "k", Some("run-1"), 0);
        let other = RunningExtraction::start(&registry, "b", Some("run-2"), 0);
        let player = RunningExtraction::start(&registry, "p", None, 0);
        registry.stop_batch("run-1", Some("k"));
        assert!(is_cancelled(&a.cancelled));
        assert!(!is_cancelled(&kept.cancelled));
        assert!(!is_cancelled(&other.cancelled));
        assert!(!is_cancelled(&player.cancelled));
    }

    #[test]
    fn an_extraction_of_a_stopped_batch_that_arrives_late_starts_cancelled() {
        let registry = ExtractionRegistry::default();
        registry.stop_batch("run-1", Some("k"));
        let late = RunningExtraction::start(&registry, "a", Some("run-1"), 0);
        let kept = RunningExtraction::start(&registry, "k", Some("run-1"), 0);
        assert!(is_cancelled(&late.cancelled));
        assert!(!is_cancelled(&kept.cancelled));
    }

    #[test]
    fn stopping_a_batch_does_not_stop_a_later_run_of_the_same_track_outside_it() {
        let registry = ExtractionRegistry::default();
        drop(RunningExtraction::start(&registry, "a", Some("run-1"), 0));
        registry.stop_batch("run-1", None);
        let again = RunningExtraction::start(&registry, "a", None, 0);
        assert!(!is_cancelled(&again.cancelled));
    }

    #[test]
    fn a_finished_run_leaves_a_newer_run_of_the_same_track_registered() {
        let registry = ExtractionRegistry::default();
        let first = RunningExtraction::start(&registry, "a", Some("run-1"), 0);
        let second = RunningExtraction::start(&registry, "a", Some("run-1"), 0);
        drop(first);
        registry.stop_batch("run-1", None);
        assert!(is_cancelled(&second.cancelled));
    }
}
