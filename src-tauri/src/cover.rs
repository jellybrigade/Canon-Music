use crate::artist_image::{artist_image_size, load_artist_image};
use crate::cover_override::{read_override, CoverOverrides};
use crate::stream_classify::is_image_response;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone)]
pub(crate) struct CoverProxyConfig {
    /// The server's addresses, the one that last answered first.
    pub(crate) routes: Vec<String>,
    pub(crate) auth_params: String,
}

/// Each server's proxy config, kept after a switch so covers already on screen still resolve
/// against the server they name.
#[derive(Default)]
pub(crate) struct ProxyConfigs {
    by_server: Mutex<HashMap<String, CoverProxyConfig>>,
    arrived: tokio::sync::Notify,
}

/// How long a cover request waits for its server's config. Cover URLs are built as soon as a
/// server is known, which can be before the config is handed over.
pub(crate) const PROXY_CONFIG_WAIT: Duration = Duration::from_secs(10);

impl ProxyConfigs {
    pub(crate) fn set(&self, server_id: String, config: CoverProxyConfig) {
        self.by_server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(server_id, config);
        self.arrived.notify_waiters();
    }

    pub(crate) fn get(&self, server_id: &str) -> Option<CoverProxyConfig> {
        self.by_server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(server_id)
            .cloned()
    }

    /// Waits without a thread or a cover request permit, so covers whose config never comes
    /// can't hold up the ones that can be served. False once `timeout` passes without it.
    pub(crate) async fn wait_until_set(&self, server_id: &str, timeout: Duration) -> bool {
        let arrival = async {
            loop {
                // Made before the check, so a `set` between the two still wakes it.
                let notified = self.arrived.notified();
                if self.get(server_id).is_some() {
                    return;
                }
                notified.await;
            }
        };
        tokio::time::timeout(timeout, arrival).await.is_ok()
    }

    pub(crate) fn promote(&self, server_id: &str, route: &str) {
        let mut configs = self.by_server.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(config) = configs.get_mut(server_id) {
            promote_route(&mut config.routes, route);
        }
    }
}

/// What a `cover://localhost/cover/{server id}/{cover id}?size=&v=` request asks for.
#[derive(Clone, Copy)]
pub(crate) struct CoverRequest<'a> {
    pub(crate) server_id: &'a str,
    /// Still percent-encoded: it goes into the upstream query as is.
    pub(crate) cover_id: &'a str,
    pub(crate) size: u32,
    pub(crate) revision: Option<i64>,
}

/// `/cover/{server}/{id}` -> (decoded server id, encoded cover id). An older URL without the
/// server segment names no server, so it is refused rather than served from whichever is set.
pub(crate) fn parse_cover_path(path: &str) -> Option<(String, &str)> {
    let (server, id) = path.strip_prefix("/cover/")?.split_once('/')?;
    let server_id = percent_decode(server);
    (!server_id.is_empty() && !id.is_empty() && !id.contains('/')).then_some((server_id, id))
}

pub(crate) fn cover_routes(base_url: String, alt_url: Option<String>) -> Vec<String> {
    let mut routes = vec![base_url];
    if let Some(alt) = alt_url.filter(|alt| !alt.is_empty() && !routes.contains(alt)) {
        routes.push(alt);
    }
    routes
}

/// Later covers go straight to the route that answered instead of waiting out the
/// request timeout on one that is unreachable.
pub(crate) fn promote_route(routes: &mut [String], route: &str) {
    if let Some(index) = routes.iter().position(|r| r == route) {
        routes[..=index].rotate_right(1);
    }
}

// Bounds concurrent cover-art requests; without it a burst of grid requests (rapid
// sidebar switching) can thread-storm the process into an unrecoverable SIGKILL.
pub(crate) const MAX_COVER_REQUESTS: usize = 16;

// In-memory cache capped at this many entries, cleared on overflow (simple,
// avoids LRU overhead). Disk cache (unbounded lookup, bounded by eviction
// sweep in `evict_disk_cache_if_needed`) backs it for cross-restart persistence.
pub(crate) const MAX_COVER_CACHE_ENTRIES: usize = 500;
// An entry count is no memory bound when one image can be 1000x another.
pub(crate) const MAX_COVER_CACHE_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const MAX_DISK_CACHE_ENTRIES: usize = 2000;

/// Cache key -> (image bytes, content type), shared across the scheme handler threads.
pub(crate) type ImageCache = Arc<Mutex<HashMap<String, (Vec<u8>, String)>>>;

/// Stores `entry`, clearing the cache first if it would pass the entry or byte cap. An entry
/// bigger than the whole byte budget is not kept.
pub(crate) fn remember_in_cache(cache: &ImageCache, key: String, entry: (Vec<u8>, String)) {
    if entry.0.len() > MAX_COVER_CACHE_BYTES {
        return;
    }
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    let replaced = cache.get(&key).map_or(0, |(bytes, _)| bytes.len());
    let held: usize = cache.values().map(|(bytes, _)| bytes.len()).sum::<usize>() - replaced;
    let is_new_key = !cache.contains_key(&key);
    if (is_new_key && cache.len() >= MAX_COVER_CACHE_ENTRIES)
        || held + entry.0.len() > MAX_COVER_CACHE_BYTES
    {
        cache.clear();
    }
    cache.insert(key, entry);
}

#[derive(Clone)]
pub(crate) struct CoverState {
    pub(crate) cache: ImageCache,
    pub(crate) artist_image_cache: ImageCache,
    pub(crate) proxy_configs: Arc<ProxyConfigs>,
    pub(crate) request_sem: Arc<tokio::sync::Semaphore>,
    pub(crate) http_client: reqwest::blocking::Client,
    /// Downloads chosen covers: same as `http_client`, but follows only https redirects.
    pub(crate) override_http_client: reqwest::blocking::Client,
    pub(crate) overrides: CoverOverrides,
}

// App-data-relative dir for the on-disk cover/artist-image cache tier. Set once in
// `.setup()` (AppHandle not available before then); read from the scheme handler.
pub(crate) static COVER_CACHE_DIR: std::sync::OnceLock<std::path::PathBuf> =
    std::sync::OnceLock::new();

// Filesystems cap a name at 255 bytes; this leaves room for the `.ct` and `.part` suffixes.
pub(crate) const MAX_CACHE_FILE_NAME_BYTES: usize = 200;

/// Cache keys can contain filename-unsafe characters; replace anything outside a safe set
/// (not hash) so files stay debuggable; only a name past the budget ends in a hash.
/// `kind` namespaces keys so a collision can't cross types.
pub(crate) fn sanitize_cache_key(kind: &str, key: &str) -> String {
    let safe: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let name = format!("{kind}-{safe}");
    if name.len() <= MAX_CACHE_FILE_NAME_BYTES {
        return name;
    }
    // Sanitizing never emits `~`, so an overflow name can't equal any in-budget one.
    let digest = Sha256::digest(key.as_bytes());
    let tag: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    let prefix_len = MAX_CACHE_FILE_NAME_BYTES - 1 - tag.len();
    format!("{}~{tag}", &name[..prefix_len])
}

pub(crate) fn disk_cache_read(
    dir: &std::path::Path,
    kind: &str,
    key: &str,
) -> Option<(Vec<u8>, String)> {
    let safe = sanitize_cache_key(kind, key);
    let bytes = std::fs::read(dir.join(&safe)).ok()?;
    let content_type = std::fs::read_to_string(dir.join(format!("{safe}.ct")))
        .unwrap_or_else(|_| "image/jpeg".into());
    Some((bytes, content_type))
}

pub(crate) fn disk_cache_write(
    dir: &std::path::Path,
    kind: &str,
    key: &str,
    bytes: &[u8],
    content_type: &str,
) {
    let safe = sanitize_cache_key(kind, key);
    let _ = std::fs::write(dir.join(&safe), bytes);
    let _ = std::fs::write(dir.join(format!("{safe}.ct")), content_type);
    // Full directory scan is real I/O - only worth doing once every so often
    // rather than on every single cache-miss write on the cover-serving hot path.
    static WRITE_COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    if WRITE_COUNT
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        .is_multiple_of(32)
    {
        evict_disk_cache_if_needed(dir);
    }
}

/// Sweeps the disk cache down to `MAX_DISK_CACHE_ENTRIES`, deleting oldest-mtime files
/// first; LRU-ish rather than a full clear since disk persistence is the point, and called
/// periodically rather than every write since it's a full directory scan.
pub(crate) fn evict_disk_cache_if_needed(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut images: Vec<(std::path::PathBuf, std::time::SystemTime)> = entries
        .flatten()
        .filter(|e| !e.file_name().to_string_lossy().ends_with(".ct"))
        .filter_map(|e| {
            e.metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .map(|t| (e.path(), t))
        })
        .collect();
    if images.len() <= MAX_DISK_CACHE_ENTRIES {
        return;
    }
    images.sort_by_key(|(_, mtime)| *mtime);
    let excess = images.len() - MAX_DISK_CACHE_ENTRIES;
    for (path, _) in images.into_iter().take(excess) {
        let mut sidecar = path.clone().into_os_string();
        sidecar.push(".ct");
        let _ = std::fs::remove_file(sidecar);
        let _ = std::fs::remove_file(&path);
    }
}

/// Minimal percent-decoder for the artist-image loopback route — the full source
/// URL (with its own query string) is percent-encoded into a single path segment
/// on the JS side via encodeURIComponent, so it must be decoded before re-fetching.
pub(crate) fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(byte) = u8::from_str_radix(hex, 16) {
                    out.push(byte);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tauri::command]
pub fn set_cover_proxy_config(
    state: tauri::State<'_, CoverState>,
    server_id: String,
    base_url: String,
    alt_url: Option<String>,
    auth_params: String,
) {
    state.proxy_configs.set(
        server_id,
        CoverProxyConfig {
            routes: cover_routes(base_url, alt_url),
            auth_params,
        },
    );
}

// `getBlurredBackdrop` loads covers with `crossOrigin = "anonymous"` to read pixels via
// canvas; needs Access-Control-Allow-Origin on every response, including errors, or a
// failed fetch surfaces as an opaque network error instead of the real status.
pub(crate) fn cover_error_response(status: u16) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .body(Vec::new())
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

/// Navidrome's size 0 is the stored original, asked for to measure it rather than show it, and
/// often megabytes: kept in neither cache.
pub(crate) const ORIGINAL_COVER_SIZE: u32 = 0;

pub(crate) fn is_cached_cover_size(size: u32) -> bool {
    size != ORIGINAL_COVER_SIZE
}

fn query_param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    query.split('&').find_map(|kv| {
        let mut parts = kv.splitn(2, '=');
        (parts.next() == Some(name)).then(|| parts.next()).flatten()
    })
}

pub(crate) fn cover_image_response(
    bytes: Vec<u8>,
    content_type: &str,
) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", content_type)
        .header("Cache-Control", "public, max-age=604800")
        .header("Access-Control-Allow-Origin", "*")
        .body(bytes)
        .unwrap_or_else(|_| cover_error_response(500))
}

fn fetch_artist_original(
    client: &reqwest::blocking::Client,
    source_url: &str,
) -> Result<(Vec<u8>, String), u16> {
    let resp = client.get(source_url).send().map_err(|_| 502u16)?;
    if !resp.status().is_success() {
        return Err(resp.status().as_u16());
    }
    let declared_ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let bytes = resp.bytes().map_err(|_| 502u16)?.to_vec();
    // Subsonic answers a rejected id with a 200 and a JSON envelope, and the caches are keyed
    // by URL, so one bad answer would be served as the artist's portrait until cleared.
    if !is_image_response(declared_ct.as_deref(), &bytes) {
        return Err(502);
    }
    // The stand-in only names the cache entry; the guard above saw what was declared.
    Ok((
        bytes,
        declared_ct.unwrap_or_else(|| "image/jpeg".to_string()),
    ))
}

/// A cover missing from both caches whose server's config hasn't been handed over yet.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct NeedsProxyConfig {
    pub(crate) server_id: String,
}

/// Handles a `cover://` request: in-memory cache -> on-disk cache -> upstream fetch,
/// populating both on a miss. Runs on a `spawn_blocking` thread gated by `CoverState.request_sem`;
/// never waits for a config, the caller does that with the permit released.
pub(crate) fn handle_cover_request(
    state: &CoverState,
    request: &tauri::http::Request<Vec<u8>>,
) -> Result<tauri::http::Response<Vec<u8>>, NeedsProxyConfig> {
    let path = request.uri().path();
    let query = request.uri().query().unwrap_or("");

    if let Some(encoded) = path.strip_prefix("/artist-image/") {
        let source_url = percent_decode(encoded);
        if source_url.is_empty() {
            return Ok(cover_error_response(400));
        }
        let loaded = load_artist_image(
            &state.artist_image_cache,
            COVER_CACHE_DIR.get().map(std::path::PathBuf::as_path),
            &source_url,
            artist_image_size(query),
            || fetch_artist_original(&state.http_client, &source_url),
        );
        return Ok(match loaded {
            Ok((bytes, content_type)) => cover_image_response(bytes, &content_type),
            Err(status) => cover_error_response(status),
        });
    }

    let Some((server_id, id)) = parse_cover_path(path) else {
        return Ok(cover_error_response(404));
    };
    let size = query_param(query, "size")
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(300);
    let request = CoverRequest {
        server_id: &server_id,
        cover_id: id,
        size,
        revision: query_param(query, "v").and_then(|v| v.parse::<i64>().ok()),
    };
    // Ahead of both caches, which keep the server's cover so going back to it needs no refetch.
    if let Some((bytes, content_type)) = read_override(&state.overrides, &state.cache, &request) {
        return Ok(cover_image_response(bytes, &content_type));
    }
    // Two servers can share a cover id (same library, same Navidrome hash), not the image.
    let cache_key = format!("{server_id}:{id}:{size}");
    let is_cached = is_cached_cover_size(size);
    let cached = is_cached
        .then(|| {
            state
                .cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&cache_key)
                .cloned()
        })
        .flatten();
    let (bytes, content_type) = if let Some(entry) = cached {
        entry
    } else if let Some(entry) = COVER_CACHE_DIR
        .get()
        .filter(|_| is_cached)
        .and_then(|dir| disk_cache_read(dir, "cover", &cache_key))
    {
        remember_in_cache(&state.cache, cache_key.clone(), entry.clone());
        entry
    } else {
        match state.proxy_configs.get(&server_id) {
            None => return Err(NeedsProxyConfig { server_id }),
            Some(cfg) => {
                // Only a transport failure moves on to the next route: an HTTP answer
                // means the server was reached and would say the same on the other one.
                let answered = cfg.routes.iter().find_map(|route| {
                    let fetch_url = format!(
                        "{}/rest/getCoverArt?{}&id={}&size={}",
                        route, cfg.auth_params, id, size
                    );
                    let resp = state.http_client.get(&fetch_url).send().ok()?;
                    Some((route, resp))
                });
                if let Some((route, _)) = &answered {
                    if cfg.routes.first() != Some(*route) {
                        state.proxy_configs.promote(&server_id, route);
                    }
                }
                match answered.map(|(_, resp)| resp) {
                    Some(resp) if resp.status().is_success() => {
                        let declared_ct = resp
                            .headers()
                            .get(reqwest::header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        // Same stand-in, same reason: it names the cache entry, it does not
                        // testify about the body.
                        let ct = declared_ct
                            .clone()
                            .unwrap_or_else(|| "image/jpeg".to_string());
                        match resp.bytes() {
                            Ok(b) => {
                                let b = b.to_vec();
                                // Same guard as `fetch_artist_original`: the disk cache under
                                // `{id}:{size}` outlives the session, so an error envelope
                                // written here is a permanently broken cover.
                                if !is_image_response(declared_ct.as_deref(), &b) {
                                    return Ok(cover_error_response(502));
                                }
                                if is_cached {
                                    if let Some(dir) = COVER_CACHE_DIR.get() {
                                        disk_cache_write(dir, "cover", &cache_key, &b, &ct);
                                    }
                                    remember_in_cache(
                                        &state.cache,
                                        cache_key.clone(),
                                        (b.clone(), ct.clone()),
                                    );
                                }
                                (b, ct)
                            }
                            Err(_) => return Ok(cover_error_response(502)),
                        }
                    }
                    _ => return Ok(cover_error_response(502)),
                }
            }
        }
    };
    Ok(cover_image_response(bytes, &content_type))
}

type CoverHttpRequest = tauri::http::Request<Vec<u8>>;

async fn run_with_permit(
    state: &CoverState,
    request: &Arc<CoverHttpRequest>,
) -> Result<tauri::http::Response<Vec<u8>>, NeedsProxyConfig> {
    let permit = state.request_sem.clone().acquire_owned().await;
    let (state, request) = (state.clone(), Arc::clone(request));
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        handle_cover_request(&state, &request)
    })
    .await
    .unwrap_or_else(|_| Ok(cover_error_response(500)))
}

/// Serves a `cover://` request. A cover that needs a config not handed over yet gives its
/// permit back, waits up to `PROXY_CONFIG_WAIT` for it, then takes a permit again.
pub(crate) async fn serve_cover_request(
    state: CoverState,
    request: Arc<CoverHttpRequest>,
) -> tauri::http::Response<Vec<u8>> {
    let needed = match run_with_permit(&state, &request).await {
        Ok(response) => return response,
        Err(needed) => needed,
    };
    if !state
        .proxy_configs
        .wait_until_set(&needed.server_id, PROXY_CONFIG_WAIT)
        .await
    {
        return cover_error_response(503);
    }
    run_with_permit(&state, &request)
        .await
        .unwrap_or_else(|_| cover_error_response(503))
}

#[cfg(test)]
mod tests {
    use super::{
        cover_routes, disk_cache_read, disk_cache_write, evict_disk_cache_if_needed,
        handle_cover_request, is_cached_cover_size, parse_cover_path, percent_decode,
        promote_route, remember_in_cache, sanitize_cache_key, serve_cover_request,
        CoverProxyConfig, CoverState, ImageCache, NeedsProxyConfig, ProxyConfigs,
        MAX_CACHE_FILE_NAME_BYTES, MAX_COVER_CACHE_BYTES, MAX_COVER_CACHE_ENTRIES,
        MAX_DISK_CACHE_ENTRIES,
    };
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// Unique scratch dir per test, removed on drop. Avoids pulling in `tempfile`
    /// as a dev-dependency for a handful of directories.
    struct ScratchDir(PathBuf);

    impl ScratchDir {
        fn new(label: &str) -> Self {
            static SEQ: AtomicU32 = AtomicU32::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "canon-cover-cache-test-{label}-{}-{n}",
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

    fn entry_of(len: usize) -> (Vec<u8>, String) {
        (vec![0u8; len], "image/jpeg".to_string())
    }

    #[test]
    fn the_memory_cache_stays_within_its_byte_budget() {
        let cache: ImageCache = Arc::default();
        let quarter = MAX_COVER_CACHE_BYTES / 4;
        for n in 0..6 {
            remember_in_cache(&cache, format!("k{n}"), entry_of(quarter));
            let held: usize = cache.lock().unwrap().values().map(|(b, _)| b.len()).sum();
            assert!(held <= MAX_COVER_CACHE_BYTES);
            assert!(cache.lock().unwrap().contains_key(&format!("k{n}")));
        }
    }

    #[test]
    fn an_image_bigger_than_the_whole_budget_is_not_kept() {
        let cache: ImageCache = Arc::default();
        remember_in_cache(&cache, "small".into(), entry_of(10));
        remember_in_cache(&cache, "huge".into(), entry_of(MAX_COVER_CACHE_BYTES + 1));
        let cache = cache.lock().unwrap();
        assert!(!cache.contains_key("huge"));
        assert!(cache.contains_key("small"));
    }

    #[test]
    fn the_memory_cache_still_caps_its_entry_count() {
        let cache: ImageCache = Arc::default();
        for n in 0..=MAX_COVER_CACHE_ENTRIES {
            remember_in_cache(&cache, format!("k{n}"), entry_of(1));
        }
        assert!(cache.lock().unwrap().len() <= MAX_COVER_CACHE_ENTRIES);
    }

    #[test]
    fn recaching_a_held_key_at_the_entry_cap_keeps_the_others() {
        let cache: ImageCache = Arc::default();
        for n in 0..MAX_COVER_CACHE_ENTRIES {
            remember_in_cache(&cache, format!("k{n}"), entry_of(1));
        }
        remember_in_cache(&cache, "k0".into(), entry_of(2));
        assert_eq!(cache.lock().unwrap().len(), MAX_COVER_CACHE_ENTRIES);
    }

    // ── sanitize_cache_key ────────────────────────────────────────────────────

    #[test]
    fn only_a_scaled_cover_is_cached_never_the_unscaled_original() {
        assert!(!is_cached_cover_size(0));
        assert!(is_cached_cover_size(64));
        assert!(is_cached_cover_size(300));
    }

    fn config(route: &str) -> CoverProxyConfig {
        CoverProxyConfig {
            routes: vec![route.to_string()],
            auth_params: String::new(),
        }
    }

    #[test]
    fn a_cover_path_names_its_server_and_keeps_the_cover_id_encoded() {
        assert_eq!(
            parse_cover_path("/cover/srv%2F1/al%2Fx_ff"),
            Some(("srv/1".to_string(), "al%2Fx_ff"))
        );
    }

    #[test]
    fn a_cover_path_without_a_server_is_refused() {
        assert_eq!(parse_cover_path("/cover/al-1"), None);
        assert_eq!(parse_cover_path("/cover//al-1"), None);
        assert_eq!(parse_cover_path("/cover/srv/"), None);
        assert_eq!(parse_cover_path("/cover/srv/al/1"), None);
        assert_eq!(parse_cover_path("/artist-image/x"), None);
    }

    #[test]
    fn each_server_keeps_its_own_proxy_config_after_another_is_set() {
        let configs = ProxyConfigs::default();
        configs.set("a".into(), config("http://a"));
        configs.set("b".into(), config("http://b"));
        let routes = |id| configs.get(id).map(|c| c.routes);
        assert_eq!(routes("a"), Some(vec!["http://a".to_string()]));
        assert_eq!(routes("b"), Some(vec!["http://b".to_string()]));
    }

    fn test_cover_state() -> CoverState {
        CoverState {
            cache: Arc::default(),
            artist_image_cache: Arc::default(),
            proxy_configs: Arc::default(),
            request_sem: Arc::new(tokio::sync::Semaphore::new(1)),
            http_client: reqwest::blocking::Client::new(),
            override_http_client: reqwest::blocking::Client::new(),
            overrides: Arc::default(),
        }
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("test runtime")
            .block_on(future)
    }

    #[test]
    fn a_request_waits_for_its_servers_config_to_arrive() {
        let configs = Arc::new(ProxyConfigs::default());
        let setter = Arc::clone(&configs);
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            setter.set("other".into(), config("http://other"));
            std::thread::sleep(Duration::from_millis(30));
            setter.set("a".into(), config("http://a"));
        });
        let arrived = block_on(configs.wait_until_set("a", Duration::from_secs(5)));
        handle.join().unwrap();
        assert!(arrived);
        assert_eq!(
            configs.get("a").map(|c| c.routes),
            Some(vec!["http://a".to_string()])
        );
    }

    #[test]
    fn a_request_gives_up_once_its_servers_config_never_arrives() {
        let configs = ProxyConfigs::default();
        configs.set("other".into(), config("http://other"));
        let started = Instant::now();
        assert!(!block_on(
            configs.wait_until_set("a", Duration::from_millis(40))
        ));
        assert!(started.elapsed() >= Duration::from_millis(40));
    }

    #[test]
    fn a_cover_whose_config_is_missing_asks_for_it_instead_of_waiting_on_a_permit() {
        let state = test_cover_state();
        let request = tauri::http::Request::builder()
            .uri("cover://localhost/cover/missing/al-1?size=300")
            .body(Vec::new())
            .unwrap();
        let started = Instant::now();
        assert_eq!(
            handle_cover_request(&state, &request).err(),
            Some(NeedsProxyConfig {
                server_id: "missing".into()
            })
        );
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_cover_waiting_for_its_config_leaves_the_permit_to_others() {
        let state = test_cover_state();
        let request = |uri: &str| {
            Arc::new(
                tauri::http::Request::builder()
                    .uri(uri)
                    .body(Vec::new())
                    .unwrap(),
            )
        };
        let waiting = tauri::async_runtime::spawn(serve_cover_request(
            state.clone(),
            request("cover://localhost/cover/missing/al-1?size=300"),
        ));
        std::thread::sleep(Duration::from_millis(50));
        let started = Instant::now();
        let other = block_on(serve_cover_request(
            state.clone(),
            request("cover://localhost/artist-image/"),
        ));
        assert_eq!(other.status(), 400);
        assert!(started.elapsed() < Duration::from_secs(2));
        waiting.abort();
    }

    #[test]
    fn promoting_a_route_touches_only_that_servers_config() {
        let configs = ProxyConfigs::default();
        let both = |primary: &str, alt: &str| CoverProxyConfig {
            routes: vec![primary.to_string(), alt.to_string()],
            auth_params: String::new(),
        };
        configs.set("a".into(), both("http://a", "http://a-alt"));
        configs.set("b".into(), both("http://a", "http://a-alt"));
        configs.promote("a", "http://a-alt");
        let first = |id| configs.get(id).unwrap().routes[0].clone();
        assert_eq!(first("a"), "http://a-alt");
        assert_eq!(first("b"), "http://a");
    }

    #[test]
    fn cover_routes_try_the_primary_first_then_the_alternate() {
        assert_eq!(
            cover_routes("http://a".into(), Some("http://b".into())),
            vec!["http://a".to_string(), "http://b".to_string()]
        );
    }

    #[test]
    fn cover_routes_skip_a_missing_empty_or_duplicate_alternate() {
        let only_primary = vec!["http://a".to_string()];
        assert_eq!(cover_routes("http://a".into(), None), only_primary);
        assert_eq!(
            cover_routes("http://a".into(), Some(String::new())),
            only_primary
        );
        assert_eq!(
            cover_routes("http://a".into(), Some("http://a".into())),
            only_primary
        );
    }

    #[test]
    fn promote_route_moves_the_route_that_answered_to_the_front() {
        let mut routes = vec!["http://a".to_string(), "http://b".to_string()];
        promote_route(&mut routes, "http://b");
        assert_eq!(routes, vec!["http://b".to_string(), "http://a".to_string()]);
        promote_route(&mut routes, "http://zzz");
        assert_eq!(routes, vec!["http://b".to_string(), "http://a".to_string()]);
    }

    #[test]
    fn sanitize_cache_key_prefixes_the_kind_so_the_two_caches_cannot_collide() {
        assert_eq!(
            sanitize_cache_key("cover", "al-123:300"),
            "cover-al-123_300"
        );
        assert_ne!(
            sanitize_cache_key("cover", "same"),
            sanitize_cache_key("artist-image", "same")
        );
    }

    #[test]
    fn sanitize_cache_key_keeps_only_ascii_alphanumerics_dot_underscore_and_hyphen() {
        assert_eq!(sanitize_cache_key("k", "a.b_c-d9Z"), "k-a.b_c-d9Z");
        assert_eq!(
            sanitize_cache_key("k", "a/b?c:d&e=f #g"),
            "k-a_b_c_d_e_f__g"
        );
    }

    #[test]
    fn a_traversal_key_sanitizes_to_a_single_path_component() {
        let safe = sanitize_cache_key("cover", "../../../etc/passwd");
        assert_eq!(safe, "cover-.._.._.._etc_passwd");
        assert!(!safe.contains('/') && !safe.contains('\\'));
        assert_eq!(
            Path::new(&safe).components().count(),
            1,
            "a sanitized key must never introduce a directory hop"
        );
        // The concrete guarantee that matters: joining it stays inside the cache dir.
        let joined = Path::new("/tmp/cover-cache").join(&safe);
        assert_eq!(joined.parent(), Some(Path::new("/tmp/cover-cache")));
    }

    #[test]
    fn a_windows_style_traversal_key_also_sanitizes_to_a_single_component() {
        let safe = sanitize_cache_key("cover", r"..\..\windows\system32");
        assert_eq!(safe, "cover-.._.._windows_system32");
        assert_eq!(Path::new(&safe).components().count(), 1);
    }

    #[test]
    fn a_key_that_is_only_dot_segments_still_yields_a_usable_filename() {
        // "cover-.." and "cover-." are ordinary names, not the parent/current dir.
        for key in ["..", ".", "/", ""] {
            let safe = sanitize_cache_key("cover", key);
            let joined = Path::new("/tmp/cover-cache").join(&safe);
            assert_eq!(
                joined.parent(),
                Some(Path::new("/tmp/cover-cache")),
                "key {key:?} escaped the cache dir as {safe:?}"
            );
        }
    }

    #[test]
    fn null_bytes_in_a_key_are_replaced_so_the_filename_stays_valid() {
        let safe = sanitize_cache_key("cover", "ab\0cd\0");
        assert_eq!(safe, "cover-ab_cd_");
        assert!(!safe.contains('\0'));
    }

    #[test]
    fn control_and_whitespace_characters_in_a_key_are_replaced() {
        assert_eq!(sanitize_cache_key("k", "a\tb\nc\rd e"), "k-a_b_c_d_e");
    }

    #[test]
    fn non_ascii_characters_are_replaced_one_underscore_per_character_not_per_byte() {
        // "é" is two UTF-8 bytes but one char; per-byte mapping would give two underscores.
        assert_eq!(sanitize_cache_key("k", "Beyoncé"), "k-Beyonc_");
        assert_eq!(sanitize_cache_key("k", "日本語"), "k-___");
        assert_eq!(sanitize_cache_key("k", "Mötley Crüe"), "k-M_tley_Cr_e");
    }

    #[test]
    fn a_long_key_round_trips_through_the_disk_cache() {
        let scratch = ScratchDir::new("long-key");
        let long = "a".repeat(5000);
        disk_cache_write(scratch.path(), "cover", &long, b"img", "image/png");
        assert_eq!(
            disk_cache_read(scratch.path(), "cover", &long),
            Some((b"img".to_vec(), "image/png".to_string()))
        );
    }

    #[test]
    fn long_keys_differing_only_at_the_end_get_distinct_names_within_the_budget() {
        let first = format!("{}1", "a".repeat(5000));
        let second = format!("{}2", "a".repeat(5000));
        let first_name = sanitize_cache_key("cover", &first);
        let second_name = sanitize_cache_key("cover", &second);
        assert_ne!(first_name, second_name);
        for name in [&first_name, &second_name] {
            assert!(name.starts_with("cover-aaa"));
            assert!(format!("{name}.ct").len() <= 255);
        }
    }

    #[test]
    fn a_key_at_the_budget_keeps_its_readable_name() {
        let at_budget = "a".repeat(MAX_CACHE_FILE_NAME_BYTES - "cover-".len());
        assert_eq!(
            sanitize_cache_key("cover", &at_budget),
            format!("cover-{at_budget}")
        );
        let over_budget = format!("{at_budget}a");
        assert_eq!(
            sanitize_cache_key("cover", &over_budget).len(),
            MAX_CACHE_FILE_NAME_BYTES
        );
    }

    // ── percent_decode ────────────────────────────────────────────────────────

    #[test]
    fn percent_decode_turns_percent_20_into_a_space() {
        assert_eq!(
            percent_decode("The%20Velvet%20Underground"),
            "The Velvet Underground"
        );
    }

    #[test]
    fn percent_decode_turns_percent_2f_into_a_slash_in_either_hex_case() {
        assert_eq!(
            percent_decode("https%3A%2F%2Fhost%2Fimg.jpg"),
            "https://host/img.jpg"
        );
        assert_eq!(percent_decode("a%2fb"), "a/b");
    }

    #[test]
    fn percent_decode_leaves_an_invalid_hex_escape_untouched() {
        assert_eq!(percent_decode("100%ZZ"), "100%ZZ");
        assert_eq!(percent_decode("%GG-%2G"), "%GG-%2G");
    }

    #[test]
    fn percent_decode_leaves_a_truncated_escape_at_the_end_untouched() {
        assert_eq!(percent_decode("done%"), "done%");
        assert_eq!(percent_decode("done%2"), "done%2");
        assert_eq!(percent_decode("%"), "%");
    }

    #[test]
    fn percent_decode_reassembles_multi_byte_utf8_from_consecutive_escapes() {
        assert_eq!(percent_decode("Beyonc%C3%A9"), "Beyoncé");
        assert_eq!(percent_decode("%E6%97%A5%E6%9C%AC"), "日本");
    }

    #[test]
    fn percent_decode_passes_through_input_with_nothing_to_decode() {
        assert_eq!(percent_decode(""), "");
        assert_eq!(percent_decode("plain-ascii_123"), "plain-ascii_123");
    }

    #[test]
    fn percent_decode_replaces_bytes_that_do_not_form_valid_utf8() {
        // %FF is not a valid UTF-8 sequence; lossy decoding substitutes U+FFFD
        // rather than failing, so the route always gets a String back.
        assert_eq!(percent_decode("a%FFb"), "a\u{FFFD}b");
    }

    #[test]
    fn percent_decode_decodes_a_percent_sign_that_was_itself_encoded() {
        assert_eq!(percent_decode("50%2520"), "50%20");
    }
    // ── disk cover cache ──────────────────────────────────────────────────────

    #[test]
    fn a_disk_cache_write_is_readable_back_with_its_bytes_and_content_type() {
        let scratch = ScratchDir::new("roundtrip");
        disk_cache_write(
            scratch.path(),
            "cover",
            "al-1:300",
            b"\x89PNG-ish",
            "image/png",
        );

        let (bytes, content_type) =
            disk_cache_read(scratch.path(), "cover", "al-1:300").expect("entry just written");
        assert_eq!(bytes, b"\x89PNG-ish");
        assert_eq!(content_type, "image/png");
    }

    #[test]
    fn a_disk_cache_read_misses_for_a_key_that_was_never_written() {
        let scratch = ScratchDir::new("miss");
        assert!(disk_cache_read(scratch.path(), "cover", "nope").is_none());
    }

    #[test]
    fn the_kind_namespace_keeps_a_cover_and_an_artist_image_with_the_same_key_apart() {
        let scratch = ScratchDir::new("kinds");
        disk_cache_write(
            scratch.path(),
            "cover",
            "shared",
            b"cover-bytes",
            "image/jpeg",
        );
        disk_cache_write(
            scratch.path(),
            "artist-image",
            "shared",
            b"artist-bytes",
            "image/webp",
        );

        assert_eq!(
            disk_cache_read(scratch.path(), "cover", "shared").unwrap(),
            (b"cover-bytes".to_vec(), "image/jpeg".to_string())
        );
        assert_eq!(
            disk_cache_read(scratch.path(), "artist-image", "shared").unwrap(),
            (b"artist-bytes".to_vec(), "image/webp".to_string())
        );
    }

    #[test]
    fn a_disk_cache_read_defaults_to_jpeg_when_the_content_type_sidecar_is_missing() {
        let scratch = ScratchDir::new("no-sidecar");
        let safe = sanitize_cache_key("cover", "al-9");
        std::fs::write(scratch.path().join(&safe), b"raw").unwrap();

        let (bytes, content_type) = disk_cache_read(scratch.path(), "cover", "al-9").unwrap();
        assert_eq!(bytes, b"raw");
        assert_eq!(content_type, "image/jpeg");
    }

    #[test]
    fn a_traversal_key_writes_inside_the_cache_dir_rather_than_above_it() {
        let scratch = ScratchDir::new("traversal");
        let nested = scratch.path().join("cover-cache");
        std::fs::create_dir_all(&nested).unwrap();

        disk_cache_write(&nested, "cover", "../escaped", b"payload", "image/jpeg");

        assert!(
            !scratch.path().join("escaped").exists(),
            "sanitization must keep the write inside the cache dir"
        );
        assert_eq!(
            disk_cache_read(&nested, "cover", "../escaped").unwrap().0,
            b"payload"
        );
    }

    #[test]
    fn eviction_leaves_the_cache_untouched_while_it_is_under_the_cap() {
        let scratch = ScratchDir::new("under-cap");
        for i in 0..5 {
            disk_cache_write(
                scratch.path(),
                "cover",
                &format!("al-{i}"),
                b"x",
                "image/jpeg",
            );
        }
        evict_disk_cache_if_needed(scratch.path());

        for i in 0..5 {
            assert!(
                disk_cache_read(scratch.path(), "cover", &format!("al-{i}")).is_some(),
                "entry al-{i} must survive an under-cap sweep"
            );
        }
    }

    #[test]
    fn eviction_deletes_the_oldest_mtime_entries_and_their_sidecars_down_to_the_cap() {
        let scratch = ScratchDir::new("evict");
        let over_by = 3usize;
        let total = MAX_DISK_CACHE_ENTRIES + over_by;

        // Written directly rather than through disk_cache_write, which would fire its
        // own periodic sweep partway through and make the starting state ambiguous.
        for i in 0..total {
            let safe = sanitize_cache_key("cover", &format!("al-{i}"));
            std::fs::write(scratch.path().join(&safe), b"x").unwrap();
            std::fs::write(scratch.path().join(format!("{safe}.ct")), "image/jpeg").unwrap();
        }

        // Backdate exactly `over_by` entries so the eviction order is unambiguous
        // rather than dependent on filesystem mtime granularity.
        let ancient = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        let oldest: Vec<String> = (0..over_by).map(|i| format!("al-{i}")).collect();
        for key in &oldest {
            let safe = sanitize_cache_key("cover", key);
            let f = std::fs::OpenOptions::new()
                .write(true)
                .open(scratch.path().join(&safe))
                .unwrap();
            f.set_modified(ancient).unwrap();
        }

        evict_disk_cache_if_needed(scratch.path());

        for key in &oldest {
            assert!(
                disk_cache_read(scratch.path(), "cover", key).is_none(),
                "{key} was the oldest and should have been evicted"
            );
            let safe = sanitize_cache_key("cover", key);
            assert!(
                !scratch.path().join(format!("{safe}.ct")).exists(),
                "{key}'s content-type sidecar must be removed with its image"
            );
        }
        for i in over_by..total {
            assert!(
                disk_cache_read(scratch.path(), "cover", &format!("al-{i}")).is_some(),
                "al-{i} is within the cap and must survive"
            );
        }

        let remaining = std::fs::read_dir(scratch.path())
            .unwrap()
            .flatten()
            .filter(|e| !e.file_name().to_string_lossy().ends_with(".ct"))
            .count();
        assert_eq!(remaining, MAX_DISK_CACHE_ENTRIES);
    }

    #[test]
    fn eviction_on_an_unreadable_directory_is_a_no_op_rather_than_a_panic() {
        evict_disk_cache_if_needed(Path::new("/definitely/not/a/real/cover/cache/dir"));
    }
}
