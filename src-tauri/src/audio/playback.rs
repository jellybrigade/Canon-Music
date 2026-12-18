use super::buffered::{BufferedSource, OnFailedSeek};
use super::control::seek_target;
use super::gain::{with_replay_gain, SharedGain};
use super::output::follow_track_rate;
use super::playing::{AudioFormat, DownloadTicket, NextTrack, PlayingDownload, PlayingFormat};
use super::visualizer::Tapped;
use super::{http_client, http_client_long, open_decoder, AudioReader, AudioState, PosTracker};
use crate::stream_classify::{
    classify_stream_response, StreamFailure, StreamVerdict, STREAM_HEAD_BYTES,
};
use crate::streaming::{
    range_answer, run_download, DownloadEnd, RangeBody, RangeTransport, RangedStream, RangedWriter,
    RetryPolicy,
};
use rodio::source::EmptyCallback;
use rodio::{Player, Source};
use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

const READY_POLL: Duration = Duration::from_millis(10);
// Tracks larger than this, or of unknown length, download to a spill file instead of RAM.
const SPILL_THRESHOLD: u64 = 64 * 1024 * 1024;
// A dropped download resumes where it broke; this many failures in a row (about 7 s) end it.
const STREAM_RETRY: RetryPolicy = RetryPolicy {
    attempts: 4,
    backoff: Duration::from_millis(500),
};

type IsCurrent = Arc<dyn Fn() -> bool + Send + Sync>;

/// Where a play asked to start, if anywhere past the top (a restored session resuming).
fn start_position(start_seconds: Option<f64>) -> Option<Duration> {
    start_seconds
        .and_then(seek_target)
        .filter(|start| !start.is_zero())
}

#[tauri::command]
pub async fn audio_play(
    app: tauri::AppHandle,
    state: tauri::State<'_, AudioState>,
    url: String,
    replay_gain: f32,
    start_seconds: Option<f64>,
) -> Result<(), String> {
    // A seek sent after this returns finds no player yet, so the start travels with the play.
    let start = start_position(start_seconds);
    // No output yet is not final: the play thread opens one, or reports the output lost.
    let output_arc = Arc::clone(&state.output);

    // Bump play_id BEFORE stopping old sink so the watcher thread sees the new id
    // before the poll loop exits, preventing a spurious track-ended event.
    let this_id = state.play_id.fetch_add(1, Ordering::Relaxed) + 1;
    // A new track cancels any pause still pending on the outgoing sink.
    state.pause_pending.store(false, Ordering::Relaxed);

    {
        let old_sink = state.sink.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(old) = old_sink {
            old.stop();
        }
    }
    state.rebuffering.store(false, Ordering::Release);

    {
        let mut pos = state.pos.lock().unwrap_or_else(|e| e.into_inner());
        pos.play_start = None;
        pos.offset = start.map_or(0.0, |start| start.as_secs_f64());
    }

    let play_id_arc = Arc::clone(&state.play_id);
    let sink_arc = Arc::clone(&state.sink);
    let pos_arc = Arc::clone(&state.pos);
    let volume_arc = Arc::clone(&state.volume);
    // Set before the decode starts, so a setting changed while this track loads applies to it.
    state.replay_gain.set(replay_gain);
    let replay_gain_arc = Arc::clone(&state.replay_gain);
    let speed_arc = Arc::clone(&state.speed);
    let gapless_queued_arc = Arc::clone(&state.gapless_queued);
    let gapless_started_arc = Arc::clone(&state.gapless_started);
    let output_lost_arc = Arc::clone(&state.output_lost);
    let visualizer_arc = Arc::clone(&state.visualizer);
    let rebuffering_arc = Arc::clone(&state.rebuffering);
    let pause_pending_arc = Arc::clone(&state.pause_pending);
    let downloads_arc = Arc::clone(&state.downloads);
    let next_track_arc = Arc::clone(&state.next_track);
    state.downloads.clear();
    let audible = state.audible.replace_with(&url);

    // Reset gapless state — any pending enqueue is now stale.
    state.gapless_queued.store(false, Ordering::Relaxed);
    *state
        .gapless_handoff
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    *state.next_track.lock().unwrap_or_else(|e| e.into_inner()) = None;

    let cached = {
        let mut cache = state
            .prefetch_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let hit = cache.remove(&url);
        cache.clear();
        hit
    };

    // Decode on a blocking thread so audio_play returns immediately. Pre-fetched bytes use
    // an in-memory Cursor; otherwise the decoder reads the download as it arrives.
    std::thread::spawn(move || {
        let is_current: IsCurrent = {
            let play_id = Arc::clone(&play_id_arc);
            Arc::new(move || play_id.load(Ordering::Relaxed) == this_id)
        };

        let (reader, byte_len, codec, download) = if let Some(prefetched) = cached {
            let (reader, byte_len, codec, tap) = prefetched.into_parts();
            audible.provide(tap);
            (reader, Some(byte_len), codec, None)
        } else {
            let on_truncated = {
                let app = app.clone();
                let url = url.clone();
                move || emit_stream_failure(&app, &url, &connection_dropped(None))
            };
            let ticket = downloads_arc.start();
            match open_stream(
                &url,
                spill_dir(&app).as_deref(),
                Arc::clone(&is_current),
                on_truncated,
                on_download_end(&app, &downloads_arc, &ticket),
            ) {
                Ok(stream) => {
                    if let Some(tap) = stream.tap {
                        audible.provide(tap);
                    }
                    (stream.reader, stream.byte_len, stream.codec, Some(ticket))
                }
                Err(OpenError::Superseded) => return,
                Err(OpenError::Failed(failure)) => {
                    eprintln!("audio_play stream failed: {}", failure.message);
                    emit_stream_failure(&app, &url, &failure);
                    return;
                }
            }
        };

        // Check before blocking on format probing; common fast-path for rapid skips.
        if !is_current() {
            return;
        }

        // Building the decoder blocks (via Condvar) until enough bytes arrive for format probing.
        let mut decoder = match open_decoder(reader, byte_len) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("audio_play decode error: {e}");
                app.emit("audio-error", serde_json::json!({
                    "url": url,
                    "message": "This file could not be decoded. The format may be unsupported or the file may be damaged",
                    "detail": e.to_string(),
                    // Re-downloading a file the decoder cannot read produces the same result.
                    "retryable": false,
                })).ok();
                return;
            }
        };

        // A newer play arrived during format probing — discard.
        if !is_current() {
            return;
        }
        // Seeked here on the play thread, never in the output callback. A position the decoder
        // can't reach (past the end, or a file grown shorter) plays from the top instead.
        let started_at = start
            .filter(|start| decoder.try_seek(*start).is_ok())
            .map_or(0.0, |start| start.as_secs_f64());
        if !is_current() {
            return;
        }

        let channels = decoder.channels();
        let sample_rate = decoder.sample_rate();
        let source = match BufferedSource::spawn(
            decoder,
            Arc::clone(&rebuffering_arc),
            follow_failed_seek(Arc::clone(&pos_arc)),
        ) {
            Ok(source) => source,
            Err(e) => {
                eprintln!("audio_play decoder thread failed: {e}");
                emit_stream_failure(
                    &app,
                    &url,
                    &StreamFailure {
                        message: "Canon could not start decoding this track".into(),
                        detail: Some(e.to_string()),
                        retryable: true,
                        subsonic_code: None,
                    },
                );
                return;
            }
        };
        while !source.is_ready() {
            if !is_current() {
                return;
            }
            std::thread::sleep(READY_POLL);
        }

        let (sink, output_rate) = {
            // Reopening and connecting under one lock: an outdated play can't reopen the output
            // under the player of the track that replaced it.
            let mut output = output_arc.lock().unwrap_or_else(|e| e.into_inner());
            if !is_current() {
                return;
            }
            let opened = follow_track_rate(
                &mut output,
                &output_lost_arc,
                sample_rate.get(),
                &visualizer_arc,
            );
            // A player on a dead stream never drains, so without this the frontend sits in a
            // silent "playing" with no track-ended and no error.
            match output.as_ref() {
                Some(output) if opened && !output_lost_arc.load(Ordering::Acquire) => (
                    Arc::new(Player::connect_new(output.mixer())),
                    output.shape().rate(),
                ),
                _ => {
                    emit_output_lost(&app, &url);
                    return;
                }
            }
        };
        let current_volume = *volume_arc.lock().unwrap_or_else(|e| e.into_inner());
        let current_speed = *speed_arc.lock().unwrap_or_else(|e| e.into_inner());
        sink.set_volume(current_volume);
        sink.set_speed(current_speed);
        // Paused before the first sample is queued, so a pause asked during decode has no blip.
        if pause_pending_arc.load(Ordering::Relaxed) {
            sink.pause();
        }

        sink.append(Tapped::new(
            with_replay_gain(source, replay_gain, replay_gain_arc),
            visualizer_arc,
        ));

        {
            let mut pos = pos_arc.lock().unwrap_or_else(|e| e.into_inner());
            pos.offset = started_at;
            pos.speed = current_speed;
            pos.play_start = Some(Instant::now());
        }

        let format = AudioFormat {
            sample_rate: sample_rate.get(),
            channels: channels.get(),
            codec,
            output_rate,
        };
        downloads_arc.now_playing(download.as_deref(), |downloading| {
            app.emit(
                "audio-format",
                PlayingFormat {
                    format: Some(format),
                    downloading,
                },
            )
            .ok();
        });

        // Poll-based watcher: checks every 100ms so it can't hang if sink never empties.
        let play_id_watcher = Arc::clone(&play_id_arc);
        let sink_watcher = Arc::clone(&sink);
        let gapless_queued_watcher = Arc::clone(&gapless_queued_arc);
        let gapless_started_watcher = Arc::clone(&gapless_started_arc);
        let pos_watcher = Arc::clone(&pos_arc);
        let pause_pending_watcher = Arc::clone(&pause_pending_arc);
        let app_watcher = app.clone();
        std::thread::spawn(move || {
            let mut reported_rebuffering = false;
            let mut held = false;
            loop {
                std::thread::sleep(Duration::from_millis(100));
                if play_id_watcher.load(Ordering::Relaxed) != this_id {
                    return;
                }
                if output_lost_arc.load(Ordering::Acquire) {
                    emit_output_lost(&app_watcher, &url);
                    return;
                }
                if take_gapless_start(&gapless_started_watcher, this_id) {
                    gapless_queued_watcher.store(false, Ordering::Relaxed);
                    {
                        let mut pos = pos_watcher.lock().unwrap_or_else(|e| e.into_inner());
                        pos.offset = 0.0;
                        pos.play_start = Some(Instant::now());
                    }
                    let next = next_track_arc
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .take();
                    report_hand_off(next, &downloads_arc, |payload| {
                        app_watcher.emit("track-advanced", payload).ok();
                    });
                }
                let rebuffering = rebuffering_arc.load(Ordering::Acquire);
                {
                    let may_run =
                        !sink_watcher.is_paused() && !pause_pending_watcher.load(Ordering::Relaxed);
                    let mut pos = pos_watcher.lock().unwrap_or_else(|e| e.into_inner());
                    hold_position_while_rebuffering(
                        &mut pos,
                        &mut held,
                        rebuffering,
                        may_run,
                        Instant::now(),
                    );
                }
                if rebuffering != reported_rebuffering {
                    reported_rebuffering = rebuffering;
                    app_watcher
                        .emit(
                            "audio-buffering",
                            serde_json::json!({ "buffering": rebuffering }),
                        )
                        .ok();
                }
                if sink_watcher.empty() {
                    break;
                }
            }
            if play_id_watcher.load(Ordering::Relaxed) == this_id {
                app_watcher.emit("track-ended", ()).ok();
            }
        });

        reconcile_pause(&sink, &pause_pending_arc, &pos_arc);
        // A skip or Stop since the output check already took the slot; publishing now would
        // leave this sink playing under the newer state.
        if !publish_if_current(&sink_arc, Arc::clone(&sink), is_current.as_ref()) {
            sink.stop();
            return;
        }
        // A pause or resume between the check above and the publish saw no sink.
        reconcile_pause(&sink, &pause_pending_arc, &pos_arc);
    });

    Ok(())
}

/// Stores `value` in `slot` only while its play is still current, checked under the slot's lock
/// so a newer play or a stop, which take the slot after bumping the play id, can't be overwritten.
fn publish_if_current<T>(
    slot: &Mutex<Option<Arc<T>>>,
    value: Arc<T>,
    is_current: &(dyn Fn() -> bool + Send + Sync),
) -> bool {
    let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
    if !is_current() {
        return false;
    }
    *slot = Some(value);
    true
}

/// Makes a freshly built sink agree with the user's latest pause or resume. `audio_pause` and
/// `audio_resume` that landed while the track was still decoding found no sink to act on.
fn reconcile_pause(sink: &Player, pause_pending: &AtomicBool, pos: &Mutex<PosTracker>) {
    let mut pos = pos.lock().unwrap_or_else(|e| e.into_inner());
    if pause_pending.load(Ordering::Relaxed) {
        sink.pause();
        if let Some(started) = pos.play_start.take() {
            pos.offset += started.elapsed().as_secs_f64() * f64::from(pos.speed);
        }
    } else if sink.is_paused() {
        sink.play();
        if pos.play_start.is_none() {
            pos.play_start = Some(Instant::now());
        }
    }
}

/// Stops the reported position while the output plays rebuffering silence, and restarts it
/// once sound resumes, unless the user paused in between.
fn hold_position_while_rebuffering(
    pos: &mut PosTracker,
    held: &mut bool,
    rebuffering: bool,
    may_run: bool,
    now: Instant,
) {
    if rebuffering {
        if let Some(started) = pos.play_start.take() {
            pos.offset += now.duration_since(started).as_secs_f64() * f64::from(pos.speed);
            *held = true;
        }
    } else if *held {
        *held = false;
        if may_run && pos.play_start.is_none() {
            pos.play_start = Some(now);
        }
    }
}

/// A seek the decoder could not make leaves the audio where it was, so the position follows it.
/// `audio_seek` writes its target before seeking, so this lands after it, never under it.
fn follow_failed_seek(pos: Arc<Mutex<PosTracker>>) -> OnFailedSeek {
    Box::new(move |resume_at, is_latest| {
        let mut pos = pos.lock().unwrap_or_else(|e| e.into_inner());
        if is_latest() {
            pos.offset = resume_at.as_secs_f64();
            if pos.play_start.is_some() {
                pos.play_start = Some(Instant::now());
            }
        }
    })
}

fn spill_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("stream-spill"))
}

fn connection_dropped(detail: Option<String>) -> StreamFailure {
    StreamFailure {
        message: "The connection dropped while the track was downloading".into(),
        detail,
        retryable: true,
        subsonic_code: None,
    }
}

fn emit_stream_failure(app: &tauri::AppHandle, url: &str, failure: &StreamFailure) {
    app.emit(
        "audio-error",
        serde_json::json!({
            "url": url,
            "message": failure.message,
            "detail": failure.detail,
            "retryable": failure.retryable,
            // Code 70 means the server no longer knows this id, which the frontend answers by
            // re-resolving the album rather than retrying.
            "subsonicCode": failure.subsonic_code,
        }),
    )
    .ok();
}

/// Tells the frontend when the audible track's download ends, however it ends.
fn on_download_end(
    app: &tauri::AppHandle,
    downloads: &Arc<PlayingDownload>,
    ticket: &Arc<DownloadTicket>,
) -> impl FnOnce() + Send + 'static {
    let app = app.clone();
    let downloads = Arc::clone(downloads);
    let ticket = Arc::clone(ticket);
    move || {
        downloads.finished(&ticket, || {
            app.emit("audio-downloaded", ()).ok();
        })
    }
}

/// The `track-advanced` payload: the queued track is audible now, with its own format.
fn report_hand_off(
    next: Option<NextTrack>,
    downloads: &PlayingDownload,
    emit: impl FnOnce(PlayingFormat),
) {
    let (format, download) = match next {
        Some(next) => (Some(next.format), next.download),
        None => (None, None),
    };
    downloads.now_playing(download.as_deref(), |downloading| {
        emit(PlayingFormat {
            format,
            downloading,
        })
    });
}

struct OpenedStream {
    reader: Box<dyn AudioReader>,
    byte_len: Option<u64>,
    codec: String,
    // For the track's waveform; none if its spill file couldn't be opened twice.
    tap: Option<Box<dyn AudioReader>>,
}

enum OpenError {
    Superseded,
    Failed(StreamFailure),
}

/// Opens `url` once the answer is audio and downloads the rest on its own thread, resuming after drops.
/// `on_truncated` runs on a permanent failure while current; `on_end` after it on every end.
fn open_stream(
    url: &str,
    spill_dir: Option<&Path>,
    is_current: IsCurrent,
    on_truncated: impl FnOnce() + Send + 'static,
    on_end: impl FnOnce() + Send + 'static,
) -> Result<OpenedStream, OpenError> {
    let mut response = http_client().get(url).send().map_err(|e| {
        OpenError::Failed(StreamFailure {
            message: "Could not reach the server".into(),
            // The URL carries the login.
            detail: Some(e.without_url().to_string()),
            retryable: true,
            subsonic_code: None,
        })
    })?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let content_length = response.content_length();

    // reqwest treats 404/500 as success, and Subsonic errors ride a 200 with a JSON body, so
    // status/content-type alone can't keep an error page out of the decoder (it surfaced as a
    // bogus "unrecognised format"); read the head and classify it.
    let mut head: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 8192];
    while head.len() < STREAM_HEAD_BYTES {
        if !is_current() {
            return Err(OpenError::Superseded);
        }
        match response.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => head.extend_from_slice(&chunk[..n]),
            Err(e) => return Err(OpenError::Failed(connection_dropped(Some(e.to_string())))),
        }
    }
    let codec = match classify_stream_response(status, &content_type, &head) {
        StreamVerdict::Audio { codec } => codec,
        StreamVerdict::Failure(failure) => return Err(OpenError::Failed(failure)),
    };

    let (reader, writer) = stream_buffer(spill_dir, content_length);
    let tap = reader
        .tap()
        .ok()
        .map(|tap| -> Box<dyn AudioReader> { Box::new(tap) });
    let first = RangeBody {
        start: 0,
        total: content_length,
        honours_ranges: true,
        // The head is already off the socket; without it first, the decoder starts mid-file.
        body: Box::new(Cursor::new(head).chain(response)),
    };
    let mut transport = HttpRanges {
        client: http_client(),
        url: url.to_string(),
    };
    std::thread::spawn(move || {
        let end = run_download(
            first,
            writer,
            &mut transport,
            is_current.as_ref(),
            STREAM_RETRY,
        );
        // Stopping is not a failure: a skip ends the download the same way.
        if end == DownloadEnd::Failed && is_current() {
            on_truncated();
        }
        on_end();
    });
    Ok(OpenedStream {
        reader: Box::new(reader),
        byte_len: trusted_byte_len(url, content_length),
        codec,
        tap,
    })
}

/// A raw stream's Content-Length is the file's size; a transcode's is an estimate that would
/// skew the decoder's duration and seeks. FLAC refuses every seek without a length.
fn trusted_byte_len(url: &str, content_length: Option<u64>) -> Option<u64> {
    let url = reqwest::Url::parse(url).ok()?;
    let is_raw = url
        .query_pairs()
        .any(|(key, value)| key == "format" && value == "raw");
    content_length.filter(|_| is_raw)
}

fn stream_buffer(
    spill_dir: Option<&Path>,
    content_length: Option<u64>,
) -> (RangedStream, RangedWriter) {
    // Unknown Content-Length (chunked transfer) spills so large streams don't fill RAM.
    let use_spill = content_length.is_none_or(|cl| cl > SPILL_THRESHOLD);
    if let Some(dir) = spill_dir.filter(|_| use_spill) {
        match RangedStream::spilled(dir, content_length) {
            Ok(pair) => return pair,
            Err(e) => eprintln!("stream-spill init failed ({e}); using RAM buffer"),
        }
    }
    RangedStream::in_ram(content_length)
}

/// Requests the track from a byte offset on, for a resume or a seek past the download.
struct HttpRanges {
    client: reqwest::blocking::Client,
    url: String,
}

impl RangeTransport for HttpRanges {
    fn open_from(&mut self, offset: u64, known_total: Option<u64>) -> Result<RangeBody, String> {
        let response = self
            .client
            .get(&self.url)
            .header(reqwest::header::RANGE, format!("bytes={offset}-"))
            .send()
            // The URL carries the login.
            .map_err(|e| e.without_url().to_string())?;
        let content_range = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let (start, total, honours_ranges) = range_answer(
            response.status().as_u16(),
            content_range.as_deref(),
            response.content_length(),
            offset,
            known_total,
        )?;
        Ok(RangeBody {
            start,
            total,
            honours_ranges,
            body: Box::new(response),
        })
    }
}

/// Called by JS at ~80% of the current track; appends the next source to the active
/// sink so rodio transitions without silence.
#[tauri::command]
pub async fn audio_enqueue_next(
    app: tauri::AppHandle,
    state: tauri::State<'_, AudioState>,
    url: String,
    replay_gain: f32,
) -> Result<(), String> {
    // Atomically claim the gapless slot — guards against two concurrent calls both
    // seeing false and both appending a source (TOCTOU).
    if state
        .gapless_queued
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
        .is_err()
    {
        return Ok(());
    }

    let sink_arc = Arc::clone(&state.sink);
    let gapless_queued = Arc::clone(&state.gapless_queued);
    let gapless_started = Arc::clone(&state.gapless_started);
    let play_id_arc = Arc::clone(&state.play_id);
    let snap_id = play_id_arc.load(Ordering::Relaxed);
    let cache_arc = Arc::clone(&state.prefetch_cache);
    let visualizer_arc = Arc::clone(&state.visualizer);
    let replay_gain_arc = Arc::clone(&state.replay_gain);
    let rebuffering_arc = Arc::clone(&state.rebuffering);
    let pos_arc = Arc::clone(&state.pos);
    let output_arc = Arc::clone(&state.output);
    let output_lost_arc = Arc::clone(&state.output_lost);
    let downloads_arc = Arc::clone(&state.downloads);
    let next_track_arc = Arc::clone(&state.next_track);
    let audible = state.audible.expect(&url);
    let handoff = Arc::new(AtomicU8::new(HANDOFF_PENDING));
    *state
        .gapless_handoff
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&handoff));

    std::thread::spawn(move || {
        // Released by audio_withdraw_next already; the frontend knows from its answer.
        if handoff.load(Ordering::Acquire) == HANDOFF_WITHDRAWN {
            return;
        }
        // Releases the gapless slot and tells the frontend to stop suppressing its
        // position-based fallback advance, which is otherwise disabled for the rest of the
        // session on any bail-out path below.
        let cancel = |gq: &AtomicBool, app: &tauri::AppHandle| {
            if release_gapless_slot(&handoff, gq) {
                app.emit("gapless-cancelled", ()).ok();
            }
        };
        let is_current: IsCurrent = {
            let play_id = Arc::clone(&play_id_arc);
            let handoff = Arc::clone(&handoff);
            Arc::new(move || {
                play_id.load(Ordering::Relaxed) == snap_id
                    && handoff.load(Ordering::Acquire) != HANDOFF_WITHDRAWN
            })
        };

        let cached = {
            cache_arc
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&url)
        };
        let (reader, byte_len, codec, download) = if let Some(prefetched) = cached {
            let (reader, byte_len, codec, tap) = prefetched.into_parts();
            audible.provide(tap);
            (reader, Some(byte_len), codec, None)
        } else {
            let on_truncated = {
                let handoff = Arc::clone(&handoff);
                let gapless_queued = Arc::clone(&gapless_queued);
                let app = app.clone();
                let url = url.clone();
                move || match broken_gapless_download(&handoff, &gapless_queued) {
                    BrokenGapless::TakenBack => {
                        app.emit("gapless-cancelled", ()).ok();
                    }
                    BrokenGapless::Playing => {
                        emit_stream_failure(&app, &url, &connection_dropped(None));
                    }
                    BrokenGapless::Withdrawn => {}
                }
            };
            let ticket = downloads_arc.start();
            match open_stream(
                &url,
                spill_dir(&app).as_deref(),
                Arc::clone(&is_current),
                on_truncated,
                on_download_end(&app, &downloads_arc, &ticket),
            ) {
                Ok(stream) => {
                    if let Some(tap) = stream.tap {
                        audible.provide(tap);
                    }
                    (stream.reader, stream.byte_len, stream.codec, Some(ticket))
                }
                Err(OpenError::Superseded) => {
                    cancel(&gapless_queued, &app);
                    return;
                }
                // Silent here on purpose: the gapless path is speculative, and the same track
                // is about to go through audio_play, which reports the cause properly.
                Err(OpenError::Failed(failure)) => {
                    eprintln!("audio_enqueue_next stream failed: {}", failure.message);
                    cancel(&gapless_queued, &app);
                    return;
                }
            }
        };

        if !is_current() {
            cancel(&gapless_queued, &app);
            return;
        }

        let decoder = match open_decoder(reader, byte_len) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("audio_enqueue_next decode error: {e}");
                cancel(&gapless_queued, &app);
                return;
            }
        };
        // A track at another rate needs the output reopened, which only a fresh play does; a
        // dead output never reaches the queued source, so that hand-off is given back too.
        let output_rate = output_arc
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|output| output.shape().takes(decoder.sample_rate().get()))
            .map(|output| output.shape().rate());
        let Some(output_rate) = output_rate.filter(|_| !output_lost_arc.load(Ordering::Acquire))
        else {
            cancel(&gapless_queued, &app);
            return;
        };
        let format = AudioFormat {
            sample_rate: decoder.sample_rate().get(),
            channels: decoder.channels().get(),
            codec,
            output_rate,
        };
        let source =
            match BufferedSource::spawn(decoder, rebuffering_arc, follow_failed_seek(pos_arc)) {
                Ok(source) => source,
                Err(e) => {
                    eprintln!("audio_enqueue_next decoder thread failed: {e}");
                    cancel(&gapless_queued, &app);
                    return;
                }
            };
        while !source.is_ready() {
            if !is_current() {
                cancel(&gapless_queued, &app);
                return;
            }
            std::thread::sleep(READY_POLL);
        }

        // Final play_id check before appending — guards against the decode
        // completing just as the user skips to a different track.
        if !is_current() {
            cancel(&gapless_queued, &app);
            return;
        }

        let sink_opt = sink_arc.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(sink) = sink_opt {
            // The track already ran out while this download was in flight (watcher exited,
            // play_id not yet bumped since audio_play is an IPC round trip away), so appending
            // here would blip the wrong track on the dead sink with no watcher to clear the flag.
            if sink.empty() {
                cancel(&gapless_queued, &app);
                return;
            }
            let source = with_replay_gain(source, replay_gain, Arc::clone(&replay_gain_arc));
            append_gapless(
                &sink,
                Tapped::new(source, visualizer_arc),
                HandOff {
                    started: gapless_started,
                    play_id: snap_id,
                    state: handoff,
                    replay_gain: (replay_gain, replay_gain_arc),
                    next: (NextTrack { format, download }, next_track_arc),
                },
            );
            // Flag stays true — set in compare_exchange above; watcher clears it on transition.
        } else {
            cancel(&gapless_queued, &app);
        }
    });

    Ok(())
}

/// Called by JS when a setting changed after the hand-off (repeat-one, shuffle off) makes the
/// queued source the wrong next track. True if playback had not reached it, so it never plays.
#[tauri::command]
pub fn audio_withdraw_next(state: tauri::State<'_, AudioState>) -> bool {
    let handoff = state
        .gapless_handoff
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    let withdrawn = handoff.is_some_and(|h| withdraw_handoff(&h));
    if withdrawn {
        state.gapless_queued.store(false, Ordering::Release);
        state.audible.withdraw_queued();
    }
    withdrawn
}

fn emit_output_lost(app: &tauri::AppHandle, url: &str) {
    app.emit(
        "audio-error",
        serde_json::json!({
            "url": url,
            "message": "The audio output device is unavailable",
            "retryable": false,
        }),
    )
    .ok();
}

const HANDOFF_PENDING: u8 = 0;
const HANDOFF_STARTED: u8 = 1;
const HANDOFF_WITHDRAWN: u8 = 2;

struct HandOff {
    started: Arc<AtomicU64>,
    play_id: u64,
    state: Arc<AtomicU8>,
    // The queued track's gain, written to the shared gain where it starts.
    replay_gain: (f32, Arc<SharedGain>),
    // What the watcher reports about the queued track once playback reaches it.
    next: (NextTrack, Arc<Mutex<Option<NextTrack>>>),
}

/// Appends `source` behind a zero-length marker that records `play_id` in `started` at the
/// sample where playback reaches it, so the watcher cannot miss a hand-off between polls.
/// rodio can't remove an appended source, so a withdrawn `handoff` makes it end at its first sample.
fn append_gapless<S>(sink: &Player, source: S, hand_off: HandOff)
where
    S: Source + Send + 'static,
{
    let HandOff {
        started,
        play_id,
        state: handoff,
        replay_gain: (gain, shared_gain),
        next: (next, next_slot),
    } = hand_off;
    *next_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(next);
    let marker_handoff = Arc::clone(&handoff);
    sink.append(EmptyCallback::new(Box::new(move || {
        let reached = marker_handoff
            .compare_exchange(
                HANDOFF_PENDING,
                HANDOFF_STARTED,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok();
        if reached {
            shared_gain.set(gain);
            started.store(play_id, Ordering::Release);
        }
    })));
    // Only the first sample's check can see a withdrawal; afterwards the marker has claimed it.
    sink.append(
        source
            .skippable()
            .periodic_access(Duration::from_secs(1), move |source| {
                if handoff.load(Ordering::Acquire) == HANDOFF_WITHDRAWN {
                    source.skip();
                }
            }),
    );
}

fn withdraw_handoff(handoff: &AtomicU8) -> bool {
    handoff
        .compare_exchange(
            HANDOFF_PENDING,
            HANDOFF_WITHDRAWN,
            Ordering::AcqRel,
            Ordering::Acquire,
        )
        .is_ok()
}

/// A withdrawn enqueue already gave the slot up, and the next enqueue may hold it now; claiming
/// the hand-off first means a late bail-out can never release someone else's slot.
fn release_gapless_slot(handoff: &AtomicU8, queued: &AtomicBool) -> bool {
    if !withdraw_handoff(handoff) {
        return false;
    }
    queued.store(false, Ordering::Release);
    true
}

#[derive(Debug, PartialEq)]
enum BrokenGapless {
    TakenBack,
    Playing,
    Withdrawn,
}

/// A download that breaks before playback reaches the track takes the hand-off back, so
/// audio_play fetches it again; after the hand-off the track is playing and fails like a live one.
fn broken_gapless_download(handoff: &AtomicU8, queued: &AtomicBool) -> BrokenGapless {
    if release_gapless_slot(handoff, queued) {
        BrokenGapless::TakenBack
    } else if handoff.load(Ordering::Acquire) == HANDOFF_STARTED {
        BrokenGapless::Playing
    } else {
        BrokenGapless::Withdrawn
    }
}

fn take_gapless_start(started: &AtomicU64, play_id: u64) -> bool {
    started
        .compare_exchange(play_id, 0, Ordering::AcqRel, Ordering::Relaxed)
        .is_ok()
}

/// A whole track fetched ahead, with the codec its answer named.
pub(crate) struct Prefetched {
    bytes: Vec<u8>,
    codec: String,
}

impl Prefetched {
    /// A cache hit skips every check the live path makes, so an error envelope stored here
    /// would reach the decoder, and survive the retry, since the URL is the cache key.
    fn checked(status: u16, content_type: &str, bytes: Vec<u8>) -> Result<Self, StreamFailure> {
        let head = &bytes[..bytes.len().min(STREAM_HEAD_BYTES)];
        match classify_stream_response(status, content_type, head) {
            StreamVerdict::Audio { codec } => Ok(Self { bytes, codec }),
            StreamVerdict::Failure(failure) => Err(failure),
        }
    }

    /// The decoder's reader, the byte length, the codec and a second reader for the waveform.
    fn into_parts(self) -> (Box<dyn AudioReader>, u64, String, Box<dyn AudioReader>) {
        let byte_len = self.bytes.len() as u64;
        let bytes = SharedBytes(Arc::new(self.bytes));
        let tap = Box::new(Cursor::new(bytes.clone()));
        (Box::new(Cursor::new(bytes)), byte_len, self.codec, tap)
    }
}

/// One buffer behind two readers. `Arc<[u8]>` from a `Vec` would copy the whole track first.
#[derive(Clone)]
struct SharedBytes(Arc<Vec<u8>>);

impl AsRef<[u8]> for SharedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

// One play can prefetch several next tracks as queue edits change it, each a whole track in RAM.
const MAX_PREFETCH_CACHE_ENTRIES: usize = 12;
// Past this the live path spills to disk anyway, so a warm start isn't worth the RAM.
const MAX_PREFETCH_BYTES: u64 = SPILL_THRESHOLD;

/// A prefetch request's answer, before its body is read.
struct PrefetchAnswer<R> {
    status: u16,
    content_type: String,
    content_length: Option<u64>,
    body: R,
}

#[derive(Debug, PartialEq)]
enum PrefetchEnd {
    Cached,
    TooLarge,
    Superseded,
    Rejected(String),
}

/// Reads a prefetched track into `cache`. A play started meanwhile drops it: that play either
/// already fetches the track live or cleared the cache for another one.
fn cache_prefetch<R: Read>(
    cache: &Mutex<HashMap<String, Prefetched>>,
    url: String,
    mut answer: PrefetchAnswer<R>,
    is_current: &dyn Fn() -> bool,
) -> PrefetchEnd {
    if answer
        .content_length
        .is_some_and(|len| len > MAX_PREFETCH_BYTES)
    {
        return PrefetchEnd::TooLarge;
    }
    let mut bytes = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        if !is_current() {
            return PrefetchEnd::Superseded;
        }
        match answer.body.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) if (bytes.len() + n) as u64 > MAX_PREFETCH_BYTES => return PrefetchEnd::TooLarge,
            Ok(n) => bytes.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return PrefetchEnd::Rejected(e.to_string()),
        }
    }
    let prefetched = match Prefetched::checked(answer.status, &answer.content_type, bytes) {
        Ok(prefetched) => prefetched,
        Err(failure) => return PrefetchEnd::Rejected(failure.message),
    };
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    // Checked under the lock audio_play clears the cache under, after it starts a new play.
    if !is_current() {
        return PrefetchEnd::Superseded;
    }
    if cache.len() >= MAX_PREFETCH_CACHE_ENTRIES {
        cache.clear();
    }
    cache.insert(url, prefetched);
    PrefetchEnd::Cached
}

#[tauri::command]
pub async fn audio_prefetch(
    state: tauri::State<'_, AudioState>,
    url: String,
) -> Result<(), String> {
    let cache_arc = Arc::clone(&state.prefetch_cache);
    let play_id_arc = Arc::clone(&state.play_id);
    let snap_id = play_id_arc.load(Ordering::Relaxed);
    std::thread::spawn(move || {
        // The 30s client's deadline covers the body, which a large or slow track outlasts.
        let response = match http_client_long().get(&url).send() {
            Ok(r) => r,
            Err(e) => {
                // The URL carries the login.
                eprintln!("audio_prefetch fetch error: {}", e.without_url());
                return;
            }
        };
        let answer = PrefetchAnswer {
            status: response.status().as_u16(),
            content_type: response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string(),
            content_length: response.content_length(),
            body: response,
        };
        let is_current = || play_id_arc.load(Ordering::Relaxed) == snap_id;
        if let PrefetchEnd::Rejected(reason) = cache_prefetch(&cache_arc, url, answer, &is_current)
        {
            eprintln!("audio_prefetch discarded its answer: {reason}");
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    use rodio::nz;

    #[test]
    fn start_position_resumes_a_saved_position() {
        assert_eq!(
            start_position(Some(83.5)),
            Some(Duration::from_millis(83_500))
        );
    }

    #[test]
    fn start_position_starts_at_the_top_without_a_usable_position() {
        for start in [
            None,
            Some(0.0),
            Some(-4.0),
            Some(f64::NAN),
            Some(f64::INFINITY),
        ] {
            assert_eq!(start_position(start), None, "{start:?}");
        }
    }

    fn tone(samples: usize) -> SamplesBuffer {
        SamplesBuffer::new(nz!(1), nz!(44_100), vec![0.5; samples])
    }

    #[test]
    fn a_sink_built_for_a_play_that_was_replaced_is_not_published() {
        let slot = Mutex::new(None);
        assert!(!publish_if_current(&slot, Arc::new(1), &|| false));
        assert!(slot.lock().unwrap().is_none());
        assert!(publish_if_current(&slot, Arc::new(2), &|| true));
        assert_eq!(slot.lock().unwrap().as_deref(), Some(&2));
    }

    fn pending() -> Arc<AtomicU8> {
        Arc::new(AtomicU8::new(HANDOFF_PENDING))
    }

    fn hand_off(started: &Arc<AtomicU64>, play_id: u64, state: Arc<AtomicU8>) -> HandOff {
        HandOff {
            started: Arc::clone(started),
            play_id,
            state,
            replay_gain: (1.0, Arc::new(SharedGain::new(1.0))),
            next: (next_track(None), Arc::new(Mutex::new(None))),
        }
    }

    fn format(codec: &str, sample_rate: u32, output_rate: u32) -> AudioFormat {
        AudioFormat {
            sample_rate,
            channels: 2,
            codec: codec.into(),
            output_rate,
        }
    }

    fn next_track(download: Option<Arc<DownloadTicket>>) -> NextTrack {
        NextTrack {
            format: format("FLAC", 44_100, 48_000),
            download,
        }
    }

    fn reported(next: Option<NextTrack>, downloads: &PlayingDownload) -> PlayingFormat {
        let mut payload = None;
        report_hand_off(next, downloads, |p| payload = Some(p));
        payload.expect("a hand-off always reports")
    }

    #[test]
    fn the_hand_off_reports_the_queued_track_s_own_format() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        let slot = Arc::new(Mutex::new(None));
        let downloads = PlayingDownload::default();
        let download = downloads.start();
        sink.append(tone(4));
        append_gapless(
            &sink,
            tone(4),
            HandOff {
                next: (next_track(Some(Arc::clone(&download))), Arc::clone(&slot)),
                ..hand_off(&started, 7, pending())
            },
        );
        pull(&mut output, 5);
        assert!(take_gapless_start(&started, 7));

        let next = slot.lock().unwrap().take();
        assert_eq!(
            reported(next, &downloads),
            PlayingFormat {
                format: Some(format("FLAC", 44_100, 48_000)),
                downloading: true,
            }
        );
        let mut downloaded = false;
        downloads.finished(&download, || downloaded = true);
        assert!(downloaded);
    }

    #[test]
    fn a_queued_track_already_downloaded_is_not_reported_downloading() {
        let downloads = PlayingDownload::default();
        let download = downloads.start();
        downloads.finished(&download, || {});

        assert!(!reported(Some(next_track(Some(download))), &downloads).downloading);
        assert!(!reported(Some(next_track(None)), &downloads).downloading);
    }

    #[test]
    fn a_prefetched_track_keeps_the_codec_its_answer_named() {
        let prefetched = Prefetched::checked(200, "audio/flac", crate::audio::test_wav(1))
            .unwrap_or_else(|_| panic!("audio is kept"));
        let (_, byte_len, codec, _) = prefetched.into_parts();
        assert_eq!(codec, "FLAC");
        assert_eq!(byte_len, crate::audio::test_wav(1).len() as u64);
    }

    #[test]
    fn a_prefetched_track_hands_its_waveform_the_same_bytes() {
        let bytes = crate::audio::test_wav(1);
        let prefetched = Prefetched::checked(200, "audio/wav", bytes.clone())
            .unwrap_or_else(|_| panic!("audio is kept"));
        let (mut reader, _, _, mut tap) = prefetched.into_parts();
        let (mut played, mut tapped) = (Vec::new(), Vec::new());
        reader.read_to_end(&mut played).unwrap();
        tap.read_to_end(&mut tapped).unwrap();
        assert!(played == bytes && tapped == bytes);
    }

    fn wav_answer(content_length: Option<u64>) -> PrefetchAnswer<Cursor<Vec<u8>>> {
        PrefetchAnswer {
            status: 200,
            content_type: "audio/wav".into(),
            content_length,
            body: Cursor::new(crate::audio::test_wav(1)),
        }
    }

    #[test]
    fn a_prefetched_track_is_cached_under_its_url() {
        let cache = Mutex::new(HashMap::new());
        let end = cache_prefetch(&cache, "u".into(), wav_answer(None), &|| true);
        assert_eq!(end, PrefetchEnd::Cached);
        assert!(cache.lock().unwrap().contains_key("u"));
    }

    #[test]
    fn a_prefetch_announcing_more_than_the_spill_threshold_is_left_to_the_live_path() {
        let cache = Mutex::new(HashMap::new());
        let answer = wav_answer(Some(MAX_PREFETCH_BYTES + 1));
        let end = cache_prefetch(&cache, "u".into(), answer, &|| true);
        assert_eq!(end, PrefetchEnd::TooLarge);
        assert!(cache.lock().unwrap().is_empty());
    }

    #[test]
    fn a_prefetch_without_a_length_stops_reading_at_the_spill_threshold() {
        let cache = Mutex::new(HashMap::new());
        let answer = PrefetchAnswer {
            status: 200,
            content_type: "audio/mpeg".into(),
            content_length: None,
            body: std::io::repeat(0).take(MAX_PREFETCH_BYTES + 1),
        };
        let end = cache_prefetch(&cache, "u".into(), answer, &|| true);
        assert_eq!(end, PrefetchEnd::TooLarge);
        assert!(cache.lock().unwrap().is_empty());
    }

    #[test]
    fn a_play_started_during_a_prefetch_stops_its_download() {
        let cache = Mutex::new(HashMap::new());
        let checks = AtomicU64::new(0);
        // Current for the first read only: the play starts while the body downloads.
        let is_current = || checks.fetch_add(1, Ordering::Relaxed) == 0;
        let answer = PrefetchAnswer {
            status: 200,
            content_type: "audio/mpeg".into(),
            content_length: None,
            body: std::io::repeat(0).take(1024 * 1024),
        };
        let end = cache_prefetch(&cache, "u".into(), answer, &is_current);
        assert_eq!(end, PrefetchEnd::Superseded);
        assert_eq!(checks.load(Ordering::Relaxed), 2);
        assert!(cache.lock().unwrap().is_empty());
    }

    #[test]
    fn a_prefetch_landing_after_a_play_started_is_not_cached() {
        let cache = Mutex::new(HashMap::new());
        let checks = AtomicU64::new(0);
        // Current through the whole download, superseded before the insert.
        let is_current = || checks.fetch_add(1, Ordering::Relaxed) < 2;
        let end = cache_prefetch(&cache, "u".into(), wav_answer(None), &is_current);
        assert_eq!(end, PrefetchEnd::Superseded);
        assert!(cache.lock().unwrap().is_empty());
    }

    #[test]
    fn a_prefetched_error_page_is_dropped_before_the_cache() {
        let cache = Mutex::new(HashMap::new());
        let answer = PrefetchAnswer {
            status: 200,
            content_type: "application/json".into(),
            content_length: None,
            body: Cursor::new(
                br#"{"subsonic-response":{"status":"failed","error":{"code":70,"message":"x"}}}"#
                    .to_vec(),
            ),
        };
        let end = cache_prefetch(&cache, "u".into(), answer, &|| true);
        assert!(matches!(end, PrefetchEnd::Rejected(_)));
        assert!(cache.lock().unwrap().is_empty());
    }

    #[test]
    fn a_full_prefetch_cache_starts_over() {
        let cache = Mutex::new(HashMap::new());
        for i in 0..MAX_PREFETCH_CACHE_ENTRIES {
            cache_prefetch(&cache, format!("u{i}"), wav_answer(None), &|| true);
        }
        assert_eq!(cache.lock().unwrap().len(), MAX_PREFETCH_CACHE_ENTRIES);
        cache_prefetch(&cache, "last".into(), wav_answer(None), &|| true);
        let keys: Vec<String> = cache.lock().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["last"]);
    }

    #[test]
    fn a_prefetched_error_page_is_not_kept() {
        let body =
            br#"{"subsonic-response":{"status":"failed","error":{"code":70,"message":"x"}}}"#;
        assert!(Prefetched::checked(200, "application/json", body.to_vec()).is_err());
    }

    fn pull(output: &mut impl Iterator<Item = f32>, samples: usize) {
        for _ in 0..samples {
            output.next();
        }
    }

    #[test]
    fn a_gapless_download_broken_after_the_hand_off_fails_like_a_live_track() {
        let queued = AtomicBool::new(true);
        let started = AtomicU8::new(HANDOFF_STARTED);
        assert_eq!(
            broken_gapless_download(&started, &queued),
            BrokenGapless::Playing
        );

        let pending = AtomicU8::new(HANDOFF_PENDING);
        assert_eq!(
            broken_gapless_download(&pending, &queued),
            BrokenGapless::TakenBack
        );
        assert!(!queued.load(Ordering::Acquire));

        let withdrawn = AtomicU8::new(HANDOFF_WITHDRAWN);
        assert_eq!(
            broken_gapless_download(&withdrawn, &queued),
            BrokenGapless::Withdrawn
        );
    }

    #[test]
    fn a_failed_seek_moves_the_position_to_where_the_audio_plays_on() {
        let pos = Arc::new(Mutex::new(tracker(90.0, Some(Instant::now()))));
        let report = follow_failed_seek(Arc::clone(&pos));

        report(Duration::from_secs(12), &|| true);
        let after = pos.lock().unwrap();
        assert_eq!(after.offset, 12.0);
        assert!(after.play_start.is_some());
        drop(after);

        report(Duration::from_secs(3), &|| false);
        assert_eq!(
            pos.lock().unwrap().offset,
            12.0,
            "a newer seek was overwritten"
        );
    }

    fn tracker(offset: f64, started: Option<Instant>) -> PosTracker {
        PosTracker {
            play_start: started,
            offset,
            speed: 1.0,
        }
    }

    #[test]
    fn the_position_holds_while_rebuffering_and_runs_again_after() {
        let start = Instant::now();
        let mut pos = tracker(10.0, Some(start));
        let mut held = false;

        hold_position_while_rebuffering(
            &mut pos,
            &mut held,
            true,
            true,
            start + Duration::from_secs(2),
        );
        assert_eq!(pos.offset, 12.0);
        assert!(pos.play_start.is_none());

        let resumed = start + Duration::from_secs(5);
        hold_position_while_rebuffering(&mut pos, &mut held, false, true, resumed);
        assert_eq!(pos.offset, 12.0);
        assert_eq!(pos.play_start, Some(resumed));
        assert!(!held);
    }

    #[test]
    fn a_pause_during_rebuffering_keeps_the_position_stopped_after_it() {
        let start = Instant::now();
        let mut pos = tracker(0.0, Some(start));
        let mut held = false;
        hold_position_while_rebuffering(&mut pos, &mut held, true, true, start);

        hold_position_while_rebuffering(&mut pos, &mut held, false, false, start);
        assert!(pos.play_start.is_none());
        assert!(!held);
    }

    #[test]
    fn a_position_never_held_is_left_to_pause_and_resume() {
        let mut pos = tracker(3.0, None);
        let mut held = false;

        hold_position_while_rebuffering(&mut pos, &mut held, false, true, Instant::now());
        assert!(pos.play_start.is_none());
    }

    #[test]
    fn decoder_seeks_backwards_in_a_fully_fetched_track() {
        let bytes = crate::audio::test_wav(2);
        let len = bytes.len() as u64;
        let mut decoder = open_decoder(Cursor::new(bytes), Some(len)).unwrap();

        decoder.try_seek(Duration::from_millis(1_500)).unwrap();
        decoder.try_seek(Duration::from_millis(200)).unwrap();
    }

    #[test]
    fn decoder_seeks_backwards_in_a_track_of_unknown_length() {
        let mut decoder = open_decoder(Cursor::new(crate::audio::test_wav(2)), None).unwrap();

        decoder.try_seek(Duration::from_millis(1_500)).unwrap();
        decoder.try_seek(Duration::from_millis(200)).unwrap();
    }

    #[test]
    fn decoder_seeks_in_an_mp3_stream_of_unknown_length() {
        let mut decoder = open_decoder(Cursor::new(crate::audio::test_mp3(4)), None).unwrap();

        decoder.try_seek(Duration::from_millis(3_000)).unwrap();
        decoder.try_seek(Duration::from_millis(500)).unwrap();
    }

    #[test]
    fn decoder_seeks_in_an_mp3_of_known_length() {
        let bytes = crate::audio::test_mp3(4);
        let len = bytes.len() as u64;
        let mut decoder = open_decoder(Cursor::new(bytes), Some(len)).unwrap();

        decoder.try_seek(Duration::from_millis(3_000)).unwrap();
        decoder.try_seek(Duration::from_millis(500)).unwrap();
    }

    /// 22.05 kHz mono VBR MP3: a quiet tone until 20 s, then loud noise. Its bitrate swings, so a
    /// byte-proportional seek estimate lands far from the requested time.
    fn quiet_then_noise_mp3() -> Vec<u8> {
        include_bytes!("fixtures/quiet_then_noise.mp3").to_vec()
    }

    fn loudness_after_seek(seek_to: Duration, listen_from: Duration, listen_for: Duration) -> f32 {
        let bytes = quiet_then_noise_mp3();
        let len = bytes.len() as u64;
        let mut decoder = open_decoder(Cursor::new(bytes), Some(len)).unwrap();
        let rate = decoder.sample_rate().get() as f32;
        decoder.try_seek(seek_to).unwrap();
        let skip = (listen_from.as_secs_f32() * rate) as usize;
        let take = (listen_for.as_secs_f32() * rate) as usize;
        let samples: Vec<f32> = decoder.skip(skip).take(take).collect();
        (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
    }

    #[test]
    fn a_seek_in_a_vbr_mp3_lands_on_the_requested_time() {
        let before = Duration::from_millis(500);
        let quiet = loudness_after_seek(Duration::from_secs(15), Duration::ZERO, before);
        let loud = loudness_after_seek(Duration::from_secs(25), Duration::ZERO, before);
        assert!(
            quiet < 0.05,
            "15 s should still be the quiet tone, was {quiet}"
        );
        assert!(loud > 0.1, "25 s should be the loud noise, was {loud}");
        let edge_quiet = loudness_after_seek(
            Duration::from_millis(19_000),
            Duration::from_millis(500),
            before,
        );
        let edge_loud = loudness_after_seek(
            Duration::from_millis(19_000),
            Duration::from_millis(1_200),
            before,
        );
        assert!(
            edge_quiet < 0.05,
            "19.5 s is before the onset, was {edge_quiet}"
        );
        assert!(
            edge_loud > 0.1,
            "20.2 s is after the onset, was {edge_loud}"
        );
    }

    const RAW_URL: &str = "https://music.example/rest/stream?id=1&format=raw&u=me&t=x&s=y";
    const CAPPED_URL: &str =
        "https://music.example/rest/stream?id=1&format=mp3&maxBitRate=192&estimateContentLength=true";

    fn live_stream(bytes: &[u8], content_length: Option<u64>) -> RangedStream {
        let (reader, mut writer) = RangedStream::in_ram(content_length);
        assert!(writer.write_at(0, bytes).unwrap());
        writer.end(DownloadEnd::Complete);
        reader
    }

    #[test]
    fn decoder_seeks_in_a_raw_flac_stream() {
        let bytes = crate::audio::test_flac(4);
        let content_length = Some(bytes.len() as u64);
        let reader = live_stream(&bytes, content_length);
        let mut decoder = open_decoder(reader, trusted_byte_len(RAW_URL, content_length)).unwrap();

        decoder.try_seek(Duration::from_millis(3_000)).unwrap();
        decoder.try_seek(Duration::from_millis(500)).unwrap();
    }

    #[test]
    fn decoder_seeks_in_a_capped_stream_whose_length_is_an_estimate() {
        let bytes = crate::audio::test_mp3(4);
        let estimate = Some(bytes.len() as u64 + 50_000);
        assert_eq!(trusted_byte_len(CAPPED_URL, estimate), None);
        let reader = live_stream(&bytes, estimate);
        let mut decoder = open_decoder(reader, trusted_byte_len(CAPPED_URL, estimate)).unwrap();

        decoder.try_seek(Duration::from_millis(3_000)).unwrap();
        decoder.try_seek(Duration::from_millis(500)).unwrap();
    }

    #[test]
    fn only_a_raw_stream_trusts_its_content_length() {
        assert_eq!(trusted_byte_len(RAW_URL, Some(1_000)), Some(1_000));
        assert_eq!(trusted_byte_len(RAW_URL, None), None);
        assert_eq!(trusted_byte_len(CAPPED_URL, Some(1_000)), None);
        assert_eq!(
            trusted_byte_len("https://music.example/rest/stream?id=1", Some(1_000)),
            None
        );
    }

    fn started_clock() -> Mutex<PosTracker> {
        Mutex::new(PosTracker {
            play_start: Some(Instant::now()),
            offset: 0.0,
            speed: 1.0,
        })
    }

    #[test]
    fn a_pause_asked_while_the_track_decoded_pauses_the_new_sink() {
        let (sink, _output) = Player::new();
        let pending = AtomicBool::new(true);
        let pos = started_clock();

        reconcile_pause(&sink, &pending, &pos);

        assert!(sink.is_paused());
        assert!(pos.lock().unwrap().play_start.is_none());
    }

    #[test]
    fn a_resume_asked_after_the_early_pause_plays_the_new_sink() {
        let (sink, _output) = Player::new();
        sink.pause();
        let pending = AtomicBool::new(false);
        let pos = Mutex::new(PosTracker {
            play_start: None,
            offset: 3.0,
            speed: 1.0,
        });

        reconcile_pause(&sink, &pending, &pos);

        assert!(!sink.is_paused());
        assert!(pos.lock().unwrap().play_start.is_some());
    }

    #[test]
    fn no_pause_asked_leaves_the_new_sink_playing() {
        let (sink, _output) = Player::new();
        let pending = AtomicBool::new(false);
        let pos = started_clock();

        reconcile_pause(&sink, &pending, &pos);

        assert!(!sink.is_paused());
        assert!(pos.lock().unwrap().play_start.is_some());
    }

    #[test]
    fn reports_a_hand_off_that_the_source_count_cannot_see() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        sink.append(tone(4));
        let len_before = sink.len();

        append_gapless(&sink, tone(4), hand_off(&started, 7, pending()));
        pull(&mut output, 5);

        assert_eq!(sink.len(), len_before);
        assert!(take_gapless_start(&started, 7));
    }

    #[test]
    fn the_queued_track_s_gain_takes_over_at_its_first_sample() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        let shared = Arc::new(SharedGain::new(1.0));
        sink.append(tone(4));
        let mut queued = hand_off(&started, 7, pending());
        queued.replay_gain = (0.5, Arc::clone(&shared));
        append_gapless(&sink, tone(4), queued);

        pull(&mut output, 3);
        assert_eq!(shared.get(), 1.0);
        pull(&mut output, 2);
        assert_eq!(shared.get(), 0.5);
    }

    #[test]
    fn a_withdrawn_track_never_sets_its_gain() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        let shared = Arc::new(SharedGain::new(1.0));
        let handoff = pending();
        sink.append(tone(4));
        let mut queued = hand_off(&started, 7, Arc::clone(&handoff));
        queued.replay_gain = (0.5, Arc::clone(&shared));
        append_gapless(&sink, tone(4), queued);

        assert!(withdraw_handoff(&handoff));
        pull(&mut output, 10);
        assert_eq!(shared.get(), 1.0);
    }

    #[test]
    fn reports_each_hand_off_exactly_once() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        sink.append(tone(4));
        append_gapless(&sink, tone(4), hand_off(&started, 7, pending()));
        pull(&mut output, 5);

        assert!(take_gapless_start(&started, 7));
        assert!(!take_gapless_start(&started, 7));
    }

    #[test]
    fn does_not_report_a_hand_off_before_playback_reaches_it() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        sink.append(tone(4));
        append_gapless(&sink, tone(4), hand_off(&started, 7, pending()));

        pull(&mut output, 3);
        assert!(!take_gapless_start(&started, 7));

        pull(&mut output, 2);
        assert!(take_gapless_start(&started, 7));
    }

    #[test]
    fn stopped_sink_never_reports_its_queued_hand_off() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        sink.append(tone(2_000));
        append_gapless(&sink, tone(2_000), hand_off(&started, 5, pending()));
        pull(&mut output, 500);

        sink.stop();
        pull(&mut output, 4_000);

        assert_eq!(started.load(Ordering::Acquire), 0);
    }

    #[test]
    fn withdrawn_hand_off_is_skipped_and_never_reported() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        let handoff = Arc::new(AtomicU8::new(HANDOFF_PENDING));
        sink.append(tone(4));
        append_gapless(
            &sink,
            tone(4_000),
            hand_off(&started, 7, Arc::clone(&handoff)),
        );

        assert!(withdraw_handoff(&handoff));
        pull(&mut output, 10);

        assert!(!take_gapless_start(&started, 7));
        assert!(sink.empty());
    }

    #[test]
    fn a_withdrawn_enqueue_leaves_the_slot_to_whoever_claimed_it_next() {
        let handoff = AtomicU8::new(HANDOFF_PENDING);
        let queued = AtomicBool::new(true);
        assert!(withdraw_handoff(&handoff));

        assert!(!release_gapless_slot(&handoff, &queued));
        assert!(queued.load(Ordering::Acquire));
    }

    #[test]
    fn a_failed_enqueue_releases_its_slot_and_can_no_longer_be_withdrawn() {
        let handoff = AtomicU8::new(HANDOFF_PENDING);
        let queued = AtomicBool::new(true);

        assert!(release_gapless_slot(&handoff, &queued));
        assert!(!queued.load(Ordering::Acquire));
        assert!(!withdraw_handoff(&handoff));
    }

    #[test]
    fn hand_off_already_playing_cannot_be_withdrawn() {
        let (sink, mut output) = Player::new();
        let started = Arc::new(AtomicU64::new(0));
        let handoff = Arc::new(AtomicU8::new(HANDOFF_PENDING));
        sink.append(tone(4));
        append_gapless(
            &sink,
            tone(4_000),
            hand_off(&started, 7, Arc::clone(&handoff)),
        );
        pull(&mut output, 5);

        assert!(!withdraw_handoff(&handoff));
        pull(&mut output, 10);

        assert!(take_gapless_start(&started, 7));
        assert!(!sink.empty());
    }

    #[test]
    fn ignores_a_hand_off_recorded_under_an_earlier_play() {
        let started = AtomicU64::new(5);

        assert!(!take_gapless_start(&started, 6));
    }
}
