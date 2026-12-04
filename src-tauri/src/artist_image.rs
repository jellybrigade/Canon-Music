use crate::cover::{disk_cache_read, disk_cache_write, remember_in_cache, ImageCache};
use crate::cover_override::scaled_to_cover;
use std::path::Path;
use std::sync::{Condvar, Mutex};

/// Portraits come from Wikimedia, fanart.tv, TheAudioDB or the server, often as
/// multi-megapixel originals, so a request that names no size still gets a thumbnail.
pub(crate) const DEFAULT_ARTIST_IMAGE_SIZE: u32 = 300;
const MAX_ARTIST_IMAGE_SIZE: u32 = 2000;

// A 6000x4000 original decodes to ~100 MB; with 16 cover permits, unbounded scaling could
// hold over a gigabyte of decoded pixels at once on a grid's first open.
const MAX_CONCURRENT_SCALES: usize = 2;

const DISK_KIND: &str = "artist";

/// `size` from the request's query, clamped; absent or unreadable means the default.
pub(crate) fn artist_image_size(query: &str) -> u32 {
    query
        .split('&')
        .find_map(|kv| kv.strip_prefix("size="))
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|&size| size > 0)
        .map_or(DEFAULT_ARTIST_IMAGE_SIZE, |size| {
            size.min(MAX_ARTIST_IMAGE_SIZE)
        })
}

fn scaled_key(source_url: &str, size: u32) -> String {
    format!("{size}:{source_url}")
}

pub(crate) struct ScaleGate {
    active: Mutex<usize>,
    freed: Condvar,
    limit: usize,
}

impl ScaleGate {
    pub(crate) const fn new(limit: usize) -> Self {
        Self {
            active: Mutex::new(0),
            freed: Condvar::new(),
            limit,
        }
    }

    pub(crate) fn run<T>(&self, work: impl FnOnce() -> T) -> T {
        {
            let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
            while *active >= self.limit {
                active = self.freed.wait(active).unwrap_or_else(|e| e.into_inner());
            }
            *active += 1;
        }
        struct Release<'a>(&'a ScaleGate);
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                let mut active = self.0.active.lock().unwrap_or_else(|e| e.into_inner());
                *active -= 1;
                self.0.freed.notify_one();
            }
        }
        let _release = Release(self);
        work()
    }
}

static SCALE_GATE: ScaleGate = ScaleGate::new(MAX_CONCURRENT_SCALES);

/// The portrait at `source_url` scaled to `size`: memory, then disk, then the original
/// (disk, else `fetch_original`) scaled once. Only scaled copies enter the memory cache;
/// the original stays on disk so another size needs no refetch.
pub(crate) fn load_artist_image(
    cache: &ImageCache,
    disk: Option<&Path>,
    source_url: &str,
    size: u32,
    fetch_original: impl FnOnce() -> Result<(Vec<u8>, String), u16>,
) -> Result<(Vec<u8>, String), u16> {
    let key = scaled_key(source_url, size);
    if let Some(entry) = cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned()
    {
        return Ok(entry);
    }
    if let Some(entry) = disk.and_then(|dir| disk_cache_read(dir, DISK_KIND, &key)) {
        remember_in_cache(cache, key, entry.clone());
        return Ok(entry);
    }
    let (original, content_type) =
        match disk.and_then(|dir| disk_cache_read(dir, DISK_KIND, source_url)) {
            Some(entry) => entry,
            None => {
                let entry = fetch_original()?;
                if let Some(dir) = disk {
                    disk_cache_write(dir, DISK_KIND, source_url, &entry.0, &entry.1);
                }
                entry
            }
        };
    let entry = match SCALE_GATE.run(|| scaled_to_cover(&original, size)) {
        Some((bytes, scaled_type)) => (bytes, scaled_type.to_string()),
        None => (original, content_type),
    };
    if let Some(dir) = disk {
        disk_cache_write(dir, DISK_KIND, &key, &entry.0, &entry.1);
    }
    remember_in_cache(cache, key, entry.clone());
    Ok(entry)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(label: &str) -> Self {
            static SEQ: AtomicU32 = AtomicU32::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "canon-artist-image-test-{label}-{}-{n}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("scratch dir");
            ScratchDir(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn jpeg(width: u32, height: u32) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(width, height)
            .write_to(&mut out, image::ImageFormat::Jpeg)
            .unwrap();
        out.into_inner()
    }

    fn dimensions(bytes: &[u8]) -> (u32, u32) {
        let decoded = image::load_from_memory(bytes).expect("served bytes decode");
        (decoded.width(), decoded.height())
    }

    fn empty_cache() -> ImageCache {
        Arc::new(Mutex::new(HashMap::new()))
    }

    const SOURCE: &str = "http://commons.wikimedia.org/wiki/Special:FilePath/Band.jpg";

    #[test]
    fn a_large_original_is_served_with_its_shorter_side_at_the_requested_size() {
        let cache = empty_cache();
        let original = jpeg(3000, 2000);
        let (bytes, content_type) = load_artist_image(&cache, None, SOURCE, 500, || {
            Ok((original.clone(), "image/jpeg".into()))
        })
        .unwrap();
        assert_eq!(dimensions(&bytes), (750, 500));
        assert_eq!(content_type, "image/jpeg");
        assert!(bytes.len() < original.len());
    }

    #[test]
    fn the_memory_cache_keeps_only_the_scaled_copy_never_the_original() {
        let cache = empty_cache();
        let original = jpeg(3000, 2000);
        load_artist_image(&cache, None, SOURCE, 500, || {
            Ok((original.clone(), "image/jpeg".into()))
        })
        .unwrap();
        let cache = cache.lock().unwrap();
        assert_eq!(cache.len(), 1);
        let (bytes, _) = cache.values().next().unwrap();
        assert_eq!(dimensions(bytes), (750, 500));
    }

    #[test]
    fn repeated_requests_fetch_the_original_exactly_once() {
        let scratch = ScratchDir::new("once");
        let cache = empty_cache();
        let fetches = AtomicUsize::new(0);
        let fetch = || {
            fetches.fetch_add(1, Ordering::Relaxed);
            Ok((jpeg(1200, 900), "image/jpeg".to_string()))
        };
        load_artist_image(&cache, Some(scratch.path()), SOURCE, 300, fetch).unwrap();
        load_artist_image(&cache, Some(scratch.path()), SOURCE, 300, fetch).unwrap();
        // A new session (empty memory) and another size both start from disk.
        let fresh = empty_cache();
        load_artist_image(&fresh, Some(scratch.path()), SOURCE, 300, fetch).unwrap();
        let (bytes, _) =
            load_artist_image(&fresh, Some(scratch.path()), SOURCE, 600, fetch).unwrap();
        assert_eq!(fetches.load(Ordering::Relaxed), 1);
        assert_eq!(dimensions(&bytes), (800, 600));
    }

    #[test]
    fn an_original_cached_before_scaling_existed_is_scaled_without_a_refetch() {
        let scratch = ScratchDir::new("legacy");
        disk_cache_write(
            scratch.path(),
            "artist",
            SOURCE,
            &jpeg(2000, 2000),
            "image/jpeg",
        );
        let (bytes, _) =
            load_artist_image(&empty_cache(), Some(scratch.path()), SOURCE, 300, || {
                Err(500)
            })
            .unwrap();
        assert_eq!(dimensions(&bytes), (300, 300));
    }

    #[test]
    fn a_small_or_undecodable_image_is_served_as_fetched() {
        let small = jpeg(200, 100);
        let (bytes, _) = load_artist_image(&empty_cache(), None, SOURCE, 300, || {
            Ok((small.clone(), "image/jpeg".into()))
        })
        .unwrap();
        assert_eq!(bytes, small);

        let svg = b"<svg xmlns='http://www.w3.org/2000/svg'/>".to_vec();
        let (bytes, content_type) = load_artist_image(&empty_cache(), None, SOURCE, 300, || {
            Ok((svg.clone(), "image/svg+xml".into()))
        })
        .unwrap();
        assert_eq!(bytes, svg);
        assert_eq!(content_type, "image/svg+xml");
    }

    #[test]
    fn a_failed_fetch_reports_its_status_and_caches_nothing() {
        let cache = empty_cache();
        assert_eq!(
            load_artist_image(&cache, None, SOURCE, 300, || Err(404)),
            Err(404)
        );
        assert!(cache.lock().unwrap().is_empty());
    }

    #[test]
    fn size_defaults_when_absent_or_unreadable_and_is_clamped() {
        assert_eq!(artist_image_size(""), DEFAULT_ARTIST_IMAGE_SIZE);
        assert_eq!(artist_image_size("size=abc"), DEFAULT_ARTIST_IMAGE_SIZE);
        assert_eq!(artist_image_size("size=0"), DEFAULT_ARTIST_IMAGE_SIZE);
        assert_eq!(artist_image_size("size=96"), 96);
        assert_eq!(artist_image_size("x=1&size=500"), 500);
        assert_eq!(artist_image_size("size=99999"), MAX_ARTIST_IMAGE_SIZE);
    }

    #[test]
    fn the_scale_gate_never_runs_more_than_its_limit_at_once() {
        let gate = Arc::new(ScaleGate::new(2));
        let running = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let workers: Vec<_> = (0..6)
            .map(|_| {
                let (gate, running, peak) = (gate.clone(), running.clone(), peak.clone());
                std::thread::spawn(move || {
                    gate.run(|| {
                        let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(now, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(20));
                        running.fetch_sub(1, Ordering::SeqCst);
                    })
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        assert_eq!(peak.load(Ordering::SeqCst), 2);
    }
}
