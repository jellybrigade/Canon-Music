use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

static SPILL_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

// A read this close ahead of the download waits for it; farther, the download restarts there.
const NEAR_AHEAD_BYTES: u64 = 256 * 1024;
const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;

/// Byte ranges already stored, sorted and merged.
#[derive(Default, Debug)]
struct Coverage(Vec<Range<u64>>);

impl Coverage {
    fn insert(&mut self, added: Range<u64>) {
        if added.is_empty() {
            return;
        }
        let mut merged = added;
        self.0.retain(|run| {
            let touches = run.start <= merged.end && merged.start <= run.end;
            if touches {
                merged = merged.start.min(run.start)..merged.end.max(run.end);
            }
            !touches
        });
        let at = self.0.partition_point(|run| run.start < merged.start);
        self.0.insert(at, merged);
    }

    /// End of the stored run holding `pos`, if `pos` is stored.
    fn run_end(&self, pos: u64) -> Option<u64> {
        self.0
            .iter()
            .find(|run| run.start <= pos && pos < run.end)
            .map(|run| run.end)
    }

    /// First byte not stored at or after `from`, else from the start; `None` once all of
    /// `total` is stored. Without a total, the end of the run at `from` is the next gap.
    fn next_gap(&self, from: u64, total: Option<u64>) -> Option<u64> {
        let gap_at_or_after = |from: u64| {
            let gap = self.run_end(from).unwrap_or(from);
            total.is_none_or(|total| gap < total).then_some(gap)
        };
        gap_at_or_after(from).or_else(|| gap_at_or_after(0))
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum DownloadEnd {
    Complete,
    // The connection kept failing; the reader serves what arrived, then errors.
    Failed,
    // Superseded or abandoned; not an error anyone should hear about.
    Stopped,
    // Failed only on bytes before the reader, skipped by a seek: nothing to report unless a
    // seek goes back there, which then fails and playback goes on.
    FailedBehindReader,
}

struct StreamState {
    coverage: Coverage,
    // The bytes themselves when the stream is held in RAM.
    ram: Vec<u8>,
    total_len: Option<u64>,
    // Where the download is writing now.
    fetch_pos: u64,
    // Where the reader needs the download to restart.
    redirect: Option<u64>,
    end: Option<DownloadEnd>,
    reader_gone: bool,
    // Where the reader last read.
    read_pos: u64,
}

struct StreamShared {
    state: Mutex<StreamState>,
    changed: Condvar,
}

impl StreamShared {
    fn lock(&self) -> MutexGuard<'_, StreamState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The track's length; without a known one, it is only known once the download has it.
    fn end_len(&self) -> u64 {
        let mut state = self.lock();
        while state.total_len.is_none() && state.end.is_none() {
            state = self.changed.wait(state).unwrap_or_else(|e| e.into_inner());
        }
        state
            .total_len
            .or_else(|| state.coverage.0.last().map(|run| run.end))
            .unwrap_or(0)
    }
}

/// A track's bytes as the decoder reads them, filled out of order by a download thread that
/// restarts wherever the reader needs bytes it doesn't have (`Range` requests). Reads block
/// until their bytes arrive; they run on the decoder thread, never in the audio callback.
pub struct RangedStream {
    shared: Arc<StreamShared>,
    spill: Option<(File, PathBuf)>,
    pos: u64,
}

/// The download thread's side of a `RangedStream`.
pub struct RangedWriter {
    shared: Arc<StreamShared>,
    spill: Option<File>,
}

impl RangedStream {
    pub fn in_ram(content_length: Option<u64>) -> (Self, RangedWriter) {
        Self::with_spill(None, content_length)
    }

    /// Held in a file under `spill_dir` instead of RAM.
    pub fn spilled(
        spill_dir: &Path,
        content_length: Option<u64>,
    ) -> io::Result<(Self, RangedWriter)> {
        Ok(Self::with_spill(
            Some(spill_files(spill_dir)?),
            content_length,
        ))
    }

    fn with_spill(
        spill: Option<(File, File, PathBuf)>,
        content_length: Option<u64>,
    ) -> (Self, RangedWriter) {
        let ram_capacity = match spill {
            Some(_) => 0,
            None => content_length.unwrap_or(0) as usize,
        };
        let (read_spill, write_spill) = match spill {
            Some((read_file, write_file, path)) => (Some((read_file, path)), Some(write_file)),
            None => (None, None),
        };
        let shared = Arc::new(StreamShared {
            state: Mutex::new(StreamState {
                coverage: Coverage::default(),
                ram: Vec::with_capacity(ram_capacity),
                total_len: content_length,
                fetch_pos: 0,
                redirect: None,
                end: None,
                reader_gone: false,
                read_pos: 0,
            }),
            changed: Condvar::new(),
        });
        (
            RangedStream {
                shared: Arc::clone(&shared),
                spill: read_spill,
                pos: 0,
            },
            RangedWriter {
                shared,
                spill: write_spill,
            },
        )
    }
}

impl RangedStream {
    /// A second reader over the same download that never steers it: it waits for bytes the
    /// download brings anyway, and stops once the download does.
    pub fn tap(&self) -> io::Result<StreamTap> {
        let spill = match &self.spill {
            Some((_, path)) => Some(File::open(path)?),
            None => None,
        };
        Ok(StreamTap {
            shared: Arc::clone(&self.shared),
            spill,
            pos: 0,
        })
    }
}

pub struct StreamTap {
    shared: Arc<StreamShared>,
    // Its own handle: it outlives the spill file's removal, and keeps its own offset.
    spill: Option<File>,
    pos: u64,
}

impl Read for StreamTap {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let mut state = self.shared.lock();
        loop {
            if let Some(run_end) = state.coverage.run_end(self.pos) {
                let n = (run_end - self.pos).min(buf.len() as u64) as usize;
                let read = match &mut self.spill {
                    None => {
                        let start = self.pos as usize;
                        buf[..n].copy_from_slice(&state.ram[start..start + n]);
                        n
                    }
                    Some(file) => {
                        drop(state);
                        file.seek(SeekFrom::Start(self.pos))?;
                        file.read(&mut buf[..n])?
                    }
                };
                self.pos += read as u64;
                return Ok(read);
            }
            if state.total_len.is_some_and(|total| self.pos >= total) {
                return Ok(0);
            }
            match state.end {
                Some(DownloadEnd::Complete) => return Ok(0),
                Some(DownloadEnd::Failed | DownloadEnd::FailedBehindReader) => {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "stream truncated",
                    ));
                }
                // Not `Interrupted`: symphonia retries that kind forever.
                Some(DownloadEnd::Stopped) => {
                    return Err(io::Error::other("playback stopped"));
                }
                None => {}
            }
            state = self
                .shared
                .changed
                .wait(state)
                .unwrap_or_else(|e| e.into_inner());
        }
    }
}

impl Seek for StreamTap {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let new_pos = match pos {
            SeekFrom::Start(n) => n,
            SeekFrom::Current(n) => self.pos.saturating_add_signed(n),
            SeekFrom::End(n) => self.shared.end_len().saturating_add_signed(n),
        };
        self.pos = new_pos;
        Ok(new_pos)
    }
}

fn spill_files(dir: &Path) -> io::Result<(File, File, PathBuf)> {
    fs::create_dir_all(dir)?;
    // A play and its gapless successor download at once under one play id, so each file
    // takes its own number.
    let file_number = SPILL_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("play-{file_number}.spill"));
    File::create(&path)?;
    let read_file = File::open(&path)?;
    let write_file = OpenOptions::new().write(true).open(&path)?;
    Ok((read_file, write_file, path))
}

impl Drop for RangedStream {
    fn drop(&mut self) {
        self.shared.lock().reader_gone = true;
        self.shared.changed.notify_all();
        if let Some((_, path)) = &self.spill {
            let _ = fs::remove_file(path);
        }
    }
}

impl Read for RangedStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let mut state = self.shared.lock();
        state.read_pos = self.pos;
        loop {
            if state.end == Some(DownloadEnd::Stopped) {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "playback superseded",
                ));
            }
            if let Some(run_end) = state.coverage.run_end(self.pos) {
                let n = (run_end - self.pos).min(buf.len() as u64) as usize;
                let read = match &mut self.spill {
                    None => {
                        let start = self.pos as usize;
                        buf[..n].copy_from_slice(&state.ram[start..start + n]);
                        n
                    }
                    Some((file, _)) => {
                        drop(state);
                        file.seek(SeekFrom::Start(self.pos))?;
                        file.read(&mut buf[..n])?
                    }
                };
                self.pos += read as u64;
                return Ok(read);
            }
            if state.total_len.is_some_and(|total| self.pos >= total) {
                return Ok(0);
            }
            match state.end {
                // A failed stream still served whatever arrived before the connection died.
                Some(DownloadEnd::Failed | DownloadEnd::FailedBehindReader) => {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "stream truncated",
                    ));
                }
                Some(_) => return Ok(0),
                None => {}
            }
            let download_reaches_soon = state.fetch_pos <= self.pos
                && self.pos < state.fetch_pos.saturating_add(NEAR_AHEAD_BYTES);
            if !download_reaches_soon && state.redirect != Some(self.pos) {
                state.redirect = Some(self.pos);
                self.shared.changed.notify_all();
            }
            state = self
                .shared
                .changed
                .wait(state)
                .unwrap_or_else(|e| e.into_inner());
        }
    }
}

impl Seek for RangedStream {
    /// Moves the read position only; the download follows on the next read.
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let new_pos = match pos {
            SeekFrom::Start(n) => n,
            SeekFrom::Current(n) => self.pos.saturating_add_signed(n),
            SeekFrom::End(n) => self.shared.end_len().saturating_add_signed(n),
        };
        self.pos = new_pos;
        Ok(new_pos)
    }
}

impl RangedWriter {
    /// Stores `data` at `offset`. `Ok(false)` once the reader is gone: the download should stop.
    pub fn write_at(&mut self, offset: u64, data: &[u8]) -> io::Result<bool> {
        if self.shared.lock().reader_gone {
            return Ok(false);
        }
        if let Some(file) = &mut self.spill {
            file.seek(SeekFrom::Start(offset))?;
            file.write_all(data)?;
        }
        let mut state = self.shared.lock();
        if state.reader_gone {
            return Ok(false);
        }
        if self.spill.is_none() {
            let start = offset as usize;
            let end = start + data.len();
            if state.ram.len() < end {
                state.ram.resize(end, 0);
            }
            state.ram[start..end].copy_from_slice(data);
        }
        let end = offset + data.len() as u64;
        state.coverage.insert(offset..end);
        state.fetch_pos = end;
        self.shared.changed.notify_all();
        Ok(true)
    }

    /// Ends the download; the reader gets EOF, an error after what arrived, or `Interrupted`.
    pub fn end(self, end: DownloadEnd) {
        self.set_end(end);
    }

    fn set_end(&self, end: DownloadEnd) {
        let mut state = self.shared.lock();
        if state.end.is_none() {
            state.end = Some(end);
        }
        self.shared.changed.notify_all();
    }

    /// Everything from the reader's position to the end is stored.
    fn rest_is_stored(&self) -> bool {
        let state = self.shared.lock();
        let read_pos = state.read_pos;
        match (state.total_len, state.coverage.run_end(read_pos)) {
            (Some(total), Some(run_end)) => run_end >= total,
            (Some(total), None) => read_pos >= total,
            (None, _) => false,
        }
    }

    fn reader_gone(&self) -> bool {
        self.shared.lock().reader_gone
    }

    fn take_redirect(&self) -> Option<u64> {
        self.shared.lock().redirect.take()
    }

    fn restart_at(&self, offset: u64) {
        let mut state = self.shared.lock();
        state.fetch_pos = offset;
        if state.redirect.is_some_and(|wanted| {
            offset <= wanted && wanted < offset.saturating_add(NEAR_AHEAD_BYTES)
        }) {
            state.redirect = None;
        }
    }

    fn is_stored(&self, pos: u64) -> bool {
        self.shared.lock().coverage.run_end(pos).is_some()
    }

    fn next_gap(&self, from: u64) -> Option<u64> {
        let state = self.shared.lock();
        state.coverage.next_gap(from, state.total_len)
    }

    fn total_len(&self) -> Option<u64> {
        self.shared.lock().total_len
    }

    fn learn_total(&self, total: u64) {
        let mut state = self.shared.lock();
        if state.total_len.is_none() {
            state.total_len = Some(total);
            self.shared.changed.notify_all();
        }
    }

    fn correct_total(&self, total: u64) {
        let mut state = self.shared.lock();
        state.total_len = Some(total);
        self.shared.changed.notify_all();
    }
}

impl Drop for RangedWriter {
    fn drop(&mut self) {
        // A download thread that dies without ending must not leave the reader waiting forever.
        self.set_end(DownloadEnd::Stopped);
    }
}

/// A body answering a request for the track from `offset` on.
pub(crate) struct RangeBody {
    pub(crate) start: u64,
    pub(crate) total: Option<u64>,
    // False when the server sent the whole file, ignoring `Range`.
    pub(crate) honours_ranges: bool,
    pub(crate) body: Box<dyn Read + Send>,
}

pub(crate) trait RangeTransport {
    fn open_from(&mut self, offset: u64, known_total: Option<u64>) -> Result<RangeBody, String>;
}

/// What an answer to `Range: bytes=<requested>-` holds, from its status and headers.
pub(crate) fn range_answer(
    status: u16,
    content_range: Option<&str>,
    content_length: Option<u64>,
    requested: u64,
    known_total: Option<u64>,
) -> Result<(u64, Option<u64>, bool), String> {
    match status {
        206 => {
            let (start, total) = content_range
                .and_then(parse_content_range)
                .ok_or_else(|| format!("unreadable Content-Range {content_range:?}"))?;
            if start != requested {
                return Err(format!("asked from byte {requested}, got {start}"));
            }
            if let (Some(known), Some(total)) = (known_total, total) {
                if known != total {
                    return Err(format!("the track was {known} bytes, now {total}"));
                }
            }
            Ok((start, total.or(known_total), true))
        }
        // A server ignoring `Range` sends it all again; an error page has another length. From
        // byte 0, the whole file is the right answer and says nothing about ranges.
        200 if known_total.is_none() || content_length == known_total => {
            Ok((0, known_total, requested == 0))
        }
        _ => Err(format!("HTTP {status} to a range request")),
    }
}

/// `bytes <start>-<end>/<total or *>` → `(start, total)`.
fn parse_content_range(header: &str) -> Option<(u64, Option<u64>)> {
    let spec = header.trim().strip_prefix("bytes ")?;
    let (range, total) = spec.split_once('/')?;
    let (start, _) = range.split_once('-')?;
    let total = match total.trim() {
        "*" => None,
        total => Some(total.parse().ok()?),
    };
    Some((start.trim().parse().ok()?, total))
}

#[derive(Clone, Copy)]
pub(crate) struct RetryPolicy {
    // Failed attempts in a row, without a byte arriving, before the download gives up.
    pub(crate) attempts: u32,
    // Wait before the first retry; doubles each time.
    pub(crate) backoff: Duration,
}

/// Feeds `writer` from `first` (already opened at byte `first.start`), then wherever the reader
/// asks or the next gap is, resuming with `Range` after a dropped connection.
pub(crate) fn run_download(
    first: RangeBody,
    mut writer: RangedWriter,
    transport: &mut dyn RangeTransport,
    is_current: &dyn Fn() -> bool,
    retry: RetryPolicy,
) -> DownloadEnd {
    let mut end = drive(first, &mut writer, transport, is_current, retry);
    if end == DownloadEnd::Failed && writer.rest_is_stored() {
        end = DownloadEnd::FailedBehindReader;
    }
    writer.end(end);
    end
}

fn drive(
    first: RangeBody,
    writer: &mut RangedWriter,
    transport: &mut dyn RangeTransport,
    is_current: &dyn Fn() -> bool,
    retry: RetryPolicy,
) -> DownloadEnd {
    let mut honours_ranges = first.honours_ranges;
    let mut pos = first.start;
    let mut body = Some(first.body);
    if let Some(total) = first.total {
        writer.learn_total(total);
    }
    let mut reopen_at: Option<u64> = None;
    let mut failures: u32 = 0;
    // A body that stops at the same byte twice, from a server that can't resume, is that
    // length: a transcode announces an estimate, and a longer one would loop forever.
    let mut short_end: Option<u64> = None;
    let mut chunk = vec![0u8; DOWNLOAD_CHUNK_BYTES];
    loop {
        if !is_current() || writer.reader_gone() {
            return DownloadEnd::Stopped;
        }
        if honours_ranges {
            if let Some(wanted) = writer.take_redirect() {
                reopen_at = Some(wanted);
            } else if body.is_some() && writer.is_stored(pos) {
                match writer.next_gap(pos) {
                    Some(gap) => reopen_at = Some(gap),
                    None => return DownloadEnd::Complete,
                }
            }
        } else {
            writer.take_redirect();
        }
        if let Some(offset) = reopen_at.take() {
            body = None;
            writer.restart_at(offset);
            match transport.open_from(offset, writer.total_len()) {
                Ok(answer) => {
                    honours_ranges &= answer.honours_ranges;
                    if let Some(total) = answer.total {
                        writer.learn_total(total);
                    }
                    pos = answer.start;
                    writer.restart_at(pos);
                    body = Some(answer.body);
                }
                Err(e) => {
                    eprintln!("Stream reopen at byte {offset} failed: {e}");
                    if !wait_to_retry(&mut failures, retry, is_current) {
                        return DownloadEnd::Failed;
                    }
                    reopen_at = Some(offset);
                }
            }
            continue;
        }
        let Some(reading) = body.as_mut() else {
            return DownloadEnd::Failed;
        };
        match reading.read(&mut chunk) {
            Ok(0) => {
                let mut total = writer.total_len().unwrap_or(pos);
                if pos < total && !honours_ranges && short_end == Some(pos) {
                    writer.correct_total(pos);
                    total = pos;
                }
                writer.learn_total(total);
                if pos < total {
                    short_end = Some(pos);
                    eprintln!("Stream body ended at byte {pos} of {total}");
                    if !wait_to_retry(&mut failures, retry, is_current) {
                        return DownloadEnd::Failed;
                    }
                    reopen_at = Some(pos);
                    continue;
                }
                match writer.next_gap(0) {
                    Some(gap) if honours_ranges => reopen_at = Some(gap),
                    Some(_) => return DownloadEnd::Failed,
                    None => return DownloadEnd::Complete,
                }
            }
            Ok(n) => {
                match writer.write_at(pos, &chunk[..n]) {
                    Ok(true) => {}
                    Ok(false) => return DownloadEnd::Stopped,
                    Err(e) => {
                        eprintln!("Stream spill write failed at byte {pos}: {e}");
                        return DownloadEnd::Failed;
                    }
                }
                pos += n as u64;
                failures = 0;
            }
            Err(e) => {
                eprintln!("Stream read error at byte {pos}: {e}");
                if !wait_to_retry(&mut failures, retry, is_current) {
                    return DownloadEnd::Failed;
                }
                reopen_at = Some(pos);
            }
        }
    }
}

/// Counts a failed attempt and sleeps its backoff; `false` when attempts are used up or the
/// download stopped mattering while it waited.
fn wait_to_retry(failures: &mut u32, retry: RetryPolicy, is_current: &dyn Fn() -> bool) -> bool {
    *failures += 1;
    if *failures > retry.attempts {
        return false;
    }
    const SLICE: Duration = Duration::from_millis(50);
    let mut left = retry.backoff.saturating_mul(1 << (*failures - 1).min(8));
    while !left.is_zero() {
        if !is_current() {
            return false;
        }
        let step = left.min(SLICE);
        std::thread::sleep(step);
        left -= step;
    }
    is_current()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;
    use std::time::Instant;

    const NO_WAIT: RetryPolicy = RetryPolicy {
        attempts: 3,
        backoff: Duration::ZERO,
    };

    /// Written by hand rather than `read_to_end`, which collapses the distinction between a
    /// clean `Ok(0)` and an `Err` that these tests exist to check.
    fn drain<R: Read>(r: &mut R) -> (Vec<u8>, io::Result<usize>) {
        let mut out = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match r.read(&mut chunk) {
                Ok(0) => return (out, Ok(0)),
                Ok(n) => out.extend_from_slice(&chunk[..n]),
                Err(e) => return (out, Err(e)),
            }
        }
    }

    fn track(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i % 251) as u8).collect()
    }

    fn ram(content_length: Option<u64>) -> (RangedStream, RangedWriter) {
        RangedStream::in_ram(content_length)
    }

    /// A body that hands out `step` bytes per read, sleeping `pause` first, and errors once
    /// `fail_after` bytes are out.
    struct Body {
        bytes: Vec<u8>,
        at: usize,
        step: usize,
        pause: Duration,
        fail_after: Option<usize>,
    }

    impl Read for Body {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.fail_after.is_some_and(|limit| self.at >= limit) {
                return Err(io::Error::new(io::ErrorKind::ConnectionReset, "dropped"));
            }
            std::thread::sleep(self.pause);
            let limit = self.fail_after.unwrap_or(self.bytes.len());
            let n = self.step.min(buf.len()).min(limit.saturating_sub(self.at));
            buf[..n].copy_from_slice(&self.bytes[self.at..self.at + n]);
            self.at += n;
            Ok(n)
        }
    }

    /// Serves `bytes` from any offset, recording each request's offset.
    struct Server {
        bytes: Vec<u8>,
        requests: Arc<Mutex<Vec<u64>>>,
        honours_ranges: bool,
        step: usize,
        pause: Duration,
        // Each request's body drops after this many bytes, for the first `drops` requests.
        drops: Arc<AtomicU32>,
        drop_after: usize,
        // Requests after this many are refused.
        answers: Option<usize>,
    }

    impl Server {
        fn new(bytes: Vec<u8>) -> Self {
            Server {
                bytes,
                requests: Arc::default(),
                honours_ranges: true,
                step: DOWNLOAD_CHUNK_BYTES,
                pause: Duration::ZERO,
                drops: Arc::default(),
                drop_after: 0,
                answers: None,
            }
        }

        fn first_body(&self, fail_after: Option<usize>) -> RangeBody {
            RangeBody {
                start: 0,
                total: Some(self.bytes.len() as u64),
                honours_ranges: true,
                body: Box::new(Body {
                    bytes: self.bytes.clone(),
                    at: 0,
                    step: self.step,
                    pause: self.pause,
                    fail_after,
                }),
            }
        }
    }

    impl RangeTransport for Server {
        fn open_from(&mut self, offset: u64, _: Option<u64>) -> Result<RangeBody, String> {
            self.requests.lock().unwrap().push(offset);
            if self
                .answers
                .is_some_and(|answers| self.requests.lock().unwrap().len() > answers)
            {
                return Err("refused".into());
            }
            let start = if self.honours_ranges {
                offset as usize
            } else {
                0
            };
            let fail_after = (self.drops.load(Ordering::Relaxed) > 0).then(|| {
                self.drops.fetch_sub(1, Ordering::Relaxed);
                self.drop_after
            });
            Ok(RangeBody {
                start: start as u64,
                total: Some(self.bytes.len() as u64),
                honours_ranges: self.honours_ranges,
                body: Box::new(Body {
                    bytes: self.bytes[start..].to_vec(),
                    at: 0,
                    step: self.step,
                    pause: self.pause,
                    fail_after,
                }),
            })
        }
    }

    fn spawn_download(
        first: RangeBody,
        writer: RangedWriter,
        mut server: Server,
        retry: RetryPolicy,
    ) -> std::thread::JoinHandle<DownloadEnd> {
        std::thread::spawn(move || run_download(first, writer, &mut server, &|| true, retry))
    }

    #[test]
    fn a_dropped_connection_resumes_from_where_it_broke_and_the_track_plays_through() {
        let bytes = track(300_000);
        let server = Server::new(bytes.clone());
        let requests = Arc::clone(&server.requests);
        let first = server.first_body(Some(120_000));
        let (mut reader, writer) = ram(Some(bytes.len() as u64));

        let download = spawn_download(first, writer, server, NO_WAIT);
        let (read, ending) = drain(&mut reader);

        assert_eq!(download.join().unwrap(), DownloadEnd::Complete);
        assert!(ending.is_ok());
        assert!(read == bytes, "resumed bytes differ from the track");
        assert_eq!(*requests.lock().unwrap(), vec![120_000]);
    }

    #[test]
    fn a_wav_whose_download_drops_twice_decodes_every_sample() {
        let bytes = crate::audio::test_wav(3);
        let mut server = Server::new(bytes.clone());
        server.drops.store(1, Ordering::Relaxed);
        server.drop_after = 10_000;
        let requests = Arc::clone(&server.requests);
        let first = server.first_body(Some(9_000));
        let (reader, writer) = ram(Some(bytes.len() as u64));

        let download = spawn_download(first, writer, server, NO_WAIT);
        let decoder = crate::audio::open_decoder(reader, None).unwrap();

        assert_eq!(decoder.count(), 8_000 * 3);
        assert_eq!(download.join().unwrap(), DownloadEnd::Complete);
        assert_eq!(*requests.lock().unwrap(), vec![9_000, 19_000]);
    }

    #[test]
    fn a_seek_past_the_download_fetches_from_the_seek_target() {
        let bytes = track(4_000_000);
        let mut server = Server::new(bytes.clone());
        server.step = 4_096;
        server.pause = Duration::from_millis(2);
        let requests = Arc::clone(&server.requests);
        let first = server.first_body(None);
        let (mut reader, writer) = ram(Some(bytes.len() as u64));
        let download = spawn_download(first, writer, server, NO_WAIT);

        let mut head = [0u8; 1_000];
        reader.read_exact(&mut head).unwrap();
        let target = 3_000_000;
        reader.seek(SeekFrom::Start(target)).unwrap();
        let started = Instant::now();
        let mut there = [0u8; 4_096];
        reader.read_exact(&mut there).unwrap();

        assert!(
            started.elapsed() < Duration::from_millis(500),
            "waited for the download to get there"
        );
        assert_eq!(&there[..], &bytes[target as usize..target as usize + 4_096]);
        assert_eq!(requests.lock().unwrap().first(), Some(&target));
        drop(reader);
        assert_eq!(download.join().unwrap(), DownloadEnd::Stopped);
    }

    #[test]
    fn after_a_seek_the_skipped_bytes_are_fetched_once_and_the_track_completes() {
        let bytes = track(1_000_000);
        let mut server = Server::new(bytes.clone());
        server.step = 8_192;
        server.pause = Duration::from_millis(1);
        let requests = Arc::clone(&server.requests);
        let first = server.first_body(None);
        let (mut reader, writer) = ram(Some(bytes.len() as u64));
        let download = spawn_download(first, writer, server, NO_WAIT);

        reader.seek(SeekFrom::Start(700_000)).unwrap();
        let mut there = [0u8; 10];
        reader.read_exact(&mut there).unwrap();
        assert_eq!(download.join().unwrap(), DownloadEnd::Complete);

        reader.seek(SeekFrom::Start(0)).unwrap();
        let (read, _) = drain(&mut reader);
        assert!(read == bytes, "stored bytes differ from the track");
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 2, "requests: {requests:?}");
        assert_eq!(requests[0], 700_000);
    }

    #[test]
    fn a_read_just_ahead_of_the_download_waits_instead_of_reconnecting() {
        let bytes = track(200_000);
        let mut server = Server::new(bytes.clone());
        server.step = 4_096;
        server.pause = Duration::from_millis(1);
        let requests = Arc::clone(&server.requests);
        let first = server.first_body(None);
        let (mut reader, writer) = ram(Some(bytes.len() as u64));
        let download = spawn_download(first, writer, server, NO_WAIT);

        reader.seek(SeekFrom::Start(100_000)).unwrap();
        let (read, _) = drain(&mut reader);

        assert!(read == bytes[100_000..]);
        assert_eq!(download.join().unwrap(), DownloadEnd::Complete);
        assert!(requests.lock().unwrap().is_empty());
    }

    #[test]
    fn a_server_ignoring_ranges_is_read_through_from_the_start_again() {
        let bytes = track(150_000);
        let mut server = Server::new(bytes.clone());
        server.honours_ranges = false;
        let requests = Arc::clone(&server.requests);
        let first = server.first_body(Some(100_000));
        let (mut reader, writer) = ram(Some(bytes.len() as u64));

        let download = spawn_download(first, writer, server, NO_WAIT);
        let (read, ending) = drain(&mut reader);

        assert_eq!(download.join().unwrap(), DownloadEnd::Complete);
        assert!(ending.is_ok());
        assert!(read == bytes);
        assert_eq!(*requests.lock().unwrap(), vec![100_000]);
    }

    #[test]
    fn a_body_shorter_than_its_estimated_length_ends_there_instead_of_restarting_forever() {
        let bytes = track(30_000);
        let mut server = Server::new(bytes.clone());
        server.honours_ranges = false;
        server.answers = Some(5);
        let first = RangeBody {
            total: Some(35_000),
            honours_ranges: false,
            ..server.first_body(None)
        };
        let (mut reader, writer) = ram(Some(35_000));

        let download = spawn_download(first, writer, server, NO_WAIT);
        let (read, ending) = drain(&mut reader);

        assert_eq!(download.join().unwrap(), DownloadEnd::Complete);
        assert!(ending.is_ok());
        assert!(read == bytes);
    }

    #[test]
    fn a_connection_that_keeps_failing_ends_in_an_error_after_the_bytes_that_arrived() {
        let bytes = track(50_000);
        let server = Server::new(bytes.clone());
        server.drops.store(u32::MAX, Ordering::Relaxed);
        let requests = Arc::clone(&server.requests);
        let first = server.first_body(Some(20_000));
        let (mut reader, writer) = ram(Some(bytes.len() as u64));

        let download = spawn_download(first, writer, server, NO_WAIT);
        let (read, ending) = drain(&mut reader);

        assert_eq!(download.join().unwrap(), DownloadEnd::Failed);
        assert!(read == bytes[..20_000]);
        assert_eq!(ending.unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
        assert_eq!(requests.lock().unwrap().len(), NO_WAIT.attempts as usize);
    }

    #[test]
    fn failing_to_fetch_bytes_a_seek_skipped_leaves_the_rest_of_the_track_playing() {
        let bytes = track(1_000_000);
        let mut server = Server::new(bytes.clone());
        server.step = 8_192;
        server.pause = Duration::from_millis(1);
        server.answers = Some(1);
        let first = server.first_body(None);
        let (mut reader, writer) = ram(Some(bytes.len() as u64));
        let download = spawn_download(first, writer, server, NO_WAIT);

        reader.seek(SeekFrom::Start(700_000)).unwrap();
        let (tail, ending) = drain(&mut reader);

        assert!(tail == bytes[700_000..]);
        assert!(ending.is_ok());
        assert_eq!(download.join().unwrap(), DownloadEnd::FailedBehindReader);
        reader.seek(SeekFrom::Start(500_000)).unwrap();
        assert_eq!(
            reader.read(&mut [0u8; 8]).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }

    #[test]
    fn a_spill_write_that_fails_ends_the_download_as_failed() {
        let scratch = ScratchDir::new("unwritable");
        let (read_file, _, path) = spill_files(&scratch.0).unwrap();
        let read_only = File::open(&path).unwrap();
        let (mut reader, writer) =
            RangedStream::with_spill(Some((read_file, read_only, path)), Some(10));
        let mut server = Server::new(track(10));
        let first = server.first_body(None);

        let end = run_download(first, writer, &mut server, &|| true, NO_WAIT);

        assert_eq!(end, DownloadEnd::Failed);
        assert_eq!(
            reader.read(&mut [0u8; 8]).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }

    #[test]
    fn a_superseded_download_stops_and_the_reader_is_interrupted() {
        let bytes = track(50_000);
        let mut server = Server::new(bytes);
        let first = server.first_body(None);
        let (mut reader, writer) = ram(Some(50_000));

        let end = run_download(first, writer, &mut server, &|| false, NO_WAIT);

        assert_eq!(end, DownloadEnd::Stopped);
        assert_eq!(
            reader.read(&mut [0u8; 8]).unwrap_err().kind(),
            io::ErrorKind::Interrupted
        );
    }

    #[test]
    fn a_download_stops_once_the_reader_is_dropped() {
        let bytes = track(4_000_000);
        let mut server = Server::new(bytes);
        server.step = 4_096;
        server.pause = Duration::from_millis(1);
        let first = server.first_body(None);
        let (reader, writer) = ram(Some(4_000_000));
        let download = spawn_download(first, writer, server, NO_WAIT);

        drop(reader);
        assert_eq!(download.join().unwrap(), DownloadEnd::Stopped);
    }

    #[test]
    fn an_unknown_length_is_learned_at_the_end_of_the_body() {
        let bytes = track(30_000);
        let mut server = Server::new(bytes.clone());
        let mut first = server.first_body(None);
        first.total = None;
        let (mut reader, writer) = ram(None);

        assert_eq!(
            run_download(first, writer, &mut server, &|| true, NO_WAIT),
            DownloadEnd::Complete
        );
        assert_eq!(reader.seek(SeekFrom::End(0)).unwrap(), 30_000);
        reader.seek(SeekFrom::Start(0)).unwrap();
        assert!(drain(&mut reader).0 == bytes);
    }

    #[test]
    fn seek_from_end_resolves_against_content_length_while_still_downloading() {
        let (mut reader, mut writer) = ram(Some(100));
        assert!(writer.write_at(0, b"only ten b").unwrap());

        // Would deadlock if it waited for the end; the decoder probes the tail before playing.
        assert_eq!(reader.seek(SeekFrom::End(0)).unwrap(), 100);
        assert_eq!(reader.seek(SeekFrom::Start(4)).unwrap(), 4);
        assert_eq!(reader.seek(SeekFrom::Current(2)).unwrap(), 6);
        assert_eq!(reader.seek(SeekFrom::Current(-99)).unwrap(), 0);
    }

    #[test]
    fn dropping_the_writer_without_ending_wakes_a_blocked_reader() {
        let (mut reader, mut writer) = ram(None);
        assert!(writer.write_at(0, b"xy").unwrap());
        let mut got = [0u8; 2];
        reader.read_exact(&mut got).unwrap();

        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            drop(writer);
        });
        let err = reader
            .read(&mut [0u8; 8])
            .expect_err("an abandoned download must not read as EOF");
        handle.join().unwrap();
        assert_eq!(err.kind(), io::ErrorKind::Interrupted);
    }

    #[test]
    fn coverage_merges_touching_runs_and_finds_gaps_wrapping_to_the_start() {
        let mut coverage = Coverage::default();
        coverage.insert(10..20);
        coverage.insert(30..40);
        coverage.insert(20..25);
        assert_eq!(coverage.0, vec![10..25, 30..40]);
        assert_eq!(coverage.run_end(12), Some(25));
        assert_eq!(coverage.run_end(25), None);
        assert_eq!(coverage.next_gap(31, Some(40)), Some(0));
        assert_eq!(coverage.next_gap(12, Some(40)), Some(25));
        coverage.insert(0..10);
        coverage.insert(25..30);
        assert_eq!(coverage.next_gap(5, Some(40)), None);
        assert_eq!(coverage.next_gap(5, None), Some(40));
    }

    #[test]
    fn range_answers_are_read_from_status_and_headers() {
        assert_eq!(
            range_answer(206, Some("bytes 500-999/1000"), Some(500), 500, Some(1000)),
            Ok((500, Some(1000), true))
        );
        assert_eq!(
            range_answer(206, Some("bytes 500-999/*"), None, 500, None),
            Ok((500, None, true))
        );
        assert_eq!(
            range_answer(200, None, Some(1000), 500, Some(1000)),
            Ok((0, Some(1000), false))
        );
        assert_eq!(
            range_answer(200, None, Some(1000), 0, Some(1000)),
            Ok((0, Some(1000), true))
        );
        assert!(range_answer(200, None, Some(87), 500, Some(1000)).is_err());
        assert!(range_answer(206, Some("bytes 600-999/1000"), None, 500, Some(1000)).is_err());
        assert!(range_answer(206, Some("bytes 0-999/1000"), None, 500, Some(1000)).is_err());
        assert!(range_answer(206, Some("bytes 500-999/2000"), None, 500, Some(1000)).is_err());
        assert!(range_answer(206, None, None, 500, Some(1000)).is_err());
        assert!(range_answer(416, None, None, 500, Some(1000)).is_err());
    }

    #[test]
    fn a_tap_reads_the_whole_track_without_steering_the_download() {
        let bytes = track(300_000);
        let server = Server::new(bytes.clone());
        let requests = Arc::clone(&server.requests);
        let first = server.first_body(Some(120_000));
        let (mut reader, writer) = ram(Some(bytes.len() as u64));
        let mut tap = reader.tap().unwrap();
        // Read far ahead of the player first: a waiting tap must not move the download there.
        tap.seek(SeekFrom::Start(250_000)).unwrap();

        let download = spawn_download(first, writer, server, NO_WAIT);
        let (tail, _) = drain(&mut tap);
        tap.seek(SeekFrom::Start(0)).unwrap();
        let (tapped, tap_ending) = drain(&mut tap);
        let (read, _) = drain(&mut reader);
        assert!(tail == bytes[250_000..]);

        assert_eq!(download.join().unwrap(), DownloadEnd::Complete);
        assert!(tap_ending.is_ok());
        assert!(tapped == bytes);
        assert!(read == bytes);
        assert_eq!(*requests.lock().unwrap(), vec![120_000]);
    }

    #[test]
    fn a_tap_stops_when_playback_drops_the_track_before_it_downloaded() {
        let (reader, mut writer) = ram(Some(100));
        let mut tap = reader.tap().unwrap();
        assert!(writer.write_at(0, b"0123456789").unwrap());
        let mut got = [0u8; 10];
        tap.read_exact(&mut got).unwrap();

        drop(reader);
        assert!(!writer.write_at(10, b"more").unwrap());
        writer.end(DownloadEnd::Stopped);

        let stopped = tap.read(&mut [0u8; 8]).unwrap_err().kind();
        assert_ne!(stopped, io::ErrorKind::Interrupted);
        assert_ne!(stopped, io::ErrorKind::WouldBlock);
    }

    #[test]
    fn a_tap_still_reads_a_finished_track_after_playback_dropped_it() {
        let (reader, mut writer) = ram(Some(4));
        assert!(writer.write_at(0, b"done").unwrap());
        writer.end(DownloadEnd::Complete);
        let mut tap = reader.tap().unwrap();
        drop(reader);

        assert!(drain(&mut tap).0 == b"done");
    }

    // ── Spill file ───────────────────────────────────────────────────────────

    #[test]
    fn a_tap_of_a_spilled_stream_outlives_its_removed_file() {
        let scratch = ScratchDir::new("tap");
        let bytes = track(200_000);
        let server = Server::new(bytes.clone());
        let first = server.first_body(None);
        let (mut reader, writer) =
            RangedStream::spilled(&scratch.0, Some(bytes.len() as u64)).unwrap();
        let mut tap = reader.tap().unwrap();

        spawn_download(first, writer, server, NO_WAIT)
            .join()
            .unwrap();
        assert!(drain(&mut reader).0 == bytes);
        drop(reader);

        let (tapped, ending) = drain(&mut tap);
        assert!(ending.is_ok());
        assert!(tapped == bytes);
    }

    /// Unique scratch dir per test, removed on drop.
    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(label: &str) -> Self {
            static SEQ: AtomicU32 = AtomicU32::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "canon-streaming-test-{label}-{}-{n}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("scratch dir");
            ScratchDir(dir)
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_spilled_stream_resumes_and_seeks_like_one_in_ram() {
        let scratch = ScratchDir::new("resume");
        let bytes = track(300_000);
        let server = Server::new(bytes.clone());
        let first = server.first_body(Some(70_000));
        let (mut reader, writer) =
            RangedStream::spilled(&scratch.0, Some(bytes.len() as u64)).unwrap();

        let download = spawn_download(first, writer, server, NO_WAIT);
        let (read, ending) = drain(&mut reader);
        assert_eq!(download.join().unwrap(), DownloadEnd::Complete);
        assert!(ending.is_ok());
        assert!(read == bytes);

        reader.seek(SeekFrom::Start(123_456)).unwrap();
        let mut there = [0u8; 16];
        reader.read_exact(&mut there).unwrap();
        assert_eq!(&there[..], &bytes[123_456..123_472]);
    }

    #[test]
    fn dropping_a_spilled_stream_removes_its_file() {
        let scratch = ScratchDir::new("cleanup");
        let (reader, mut writer) = RangedStream::spilled(&scratch.0, Some(2)).unwrap();
        assert!(writer.write_at(0, b"ab").unwrap());
        let path = reader.spill.as_ref().unwrap().1.clone();
        assert!(path.exists());
        drop(reader);
        assert!(!path.exists(), "spill file must not outlive the reader");
    }

    #[test]
    fn two_downloads_at_once_keep_their_own_spill_files() {
        let scratch = ScratchDir::new("parallel");
        let (live, mut live_writer) = RangedStream::spilled(&scratch.0, None).unwrap();
        let (mut next, mut next_writer) = RangedStream::spilled(&scratch.0, None).unwrap();
        assert!(live_writer.write_at(0, b"live").unwrap());
        assert!(next_writer.write_at(0, b"next").unwrap());
        next_writer.end(DownloadEnd::Complete);

        drop(live);
        assert!(next.spill.as_ref().unwrap().1.exists());
        assert!(drain(&mut next).0 == b"next");
    }
}
