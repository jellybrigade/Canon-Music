mod artist_image;
mod audio;
mod cover;
mod cover_override;
mod crash_report;
mod exit_log;
mod keychain;
mod library_read;
mod library_write;
mod net_probe;
mod quit;
mod settings_backup;
mod stream_classify;
mod streaming;
mod tray;
mod upnp;
use audio::{AudioState, PosTracker};
use cover::{serve_cover_request, CoverState, ImageCache, COVER_CACHE_DIR, MAX_COVER_REQUESTS};
use exit_log::ExitTrigger;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;
use tauri::Manager;
use tray::{build_tray_menu, TrayState};

// Set once app data dir is known (in `.setup()`); read by the panic hook, which runs
// before any AppHandle exists and can't resolve the path itself.
static CRASH_FILE_PATH: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

#[tauri::command]
fn read_crash_report() -> Option<String> {
    crash_report::read_crash_report(CRASH_FILE_PATH.get()?)
}

// Only after a successful send: closing Feedback unsent must offer the report again next launch.
#[tauri::command]
fn clear_crash_report(report: String) {
    if let Some(path) = CRASH_FILE_PATH.get() {
        crash_report::clear_crash_report(path, &report);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Background threads panic silently by default; log every panic so failures are
    // diagnosable instead of surfacing later as an unrelated-looking crash elsewhere.
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[panic] {info}");
        // Single write on a rare event, no perf cost on the normal path. Lets the
        // frontend surface a crash report + logs in Feedback on next launch.
        if let Some(path) = CRASH_FILE_PATH.get() {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = std::fs::write(path, format!("[unix:{ts}] {info}"));
        }
    }));

    // WebKitGTK renders a native GTK overlay scrollbar (thick on hover) on top of
    // the CSS ::-webkit-scrollbar. Disable it so only the styled thin bar shows.
    #[cfg(target_os = "linux")]
    std::env::set_var("GTK_OVERLAY_SCROLLING", "0");

    // Targeted NVIDIA quirk instead of blanket CPU-render fallback; no-op on Intel/AMD.
    // Opt out with CANON_WEBKIT_GPU_ACCEL=1.
    #[cfg(target_os = "linux")]
    if std::env::var("CANON_WEBKIT_GPU_ACCEL").is_err() {
        webkit2gtk_nvidia_quirk::apply_workaround_with_options(
            webkit2gtk_nvidia_quirk::ApplyWorkaroundOptions::default(),
        );
    }

    // Non-fatal: if no audio device is available the app still opens, play commands
    // return an error instead of crashing.
    let output_lost = Arc::new(AtomicBool::new(false));
    let output = audio::output::open_output(&output_lost, None, None)
        .inspect_err(|e| eprintln!("Audio output unavailable: {e}"))
        .ok();
    let visualizer = Arc::new(audio::visualizer::VisualizerTap::default());
    if let Some(output) = &output {
        visualizer.set_output_lead(output.lead());
    }
    let output = Arc::new(Mutex::new(output));

    // Served via a registered `cover://` scheme handler instead of a loopback TCP server,
    // so the thread-storm/SIGKILL bug class in known-issues.md is structurally impossible here.
    let cover_cache: ImageCache = Arc::new(Mutex::new(HashMap::new()));
    let artist_image_cache: ImageCache = Arc::new(Mutex::new(HashMap::new()));
    let cover_client_builder = || {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(30))
            .user_agent(concat!(
                "Canon/",
                env!("CARGO_PKG_VERSION"),
                " ( https://github.com/jellybrigade/canon )"
            ))
    };
    let cover_http_client = cover_client_builder()
        .build()
        .expect("cover proxy http client failed");
    let cover_override_http_client = cover_client_builder()
        .redirect(cover_override::https_only_redirects())
        .build()
        .expect("cover download http client failed");

    let builder = tauri::Builder::default();

    // Second launch focuses the existing window instead of spawning a duplicate
    // process/window (doubled resource use, potential lock contention on the shared
    // SQLite DB). Release builds only so dev hot-reload relaunches aren't blocked.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }));

    builder
        .register_asynchronous_uri_scheme_protocol("cover", |ctx, request, responder| {
            let state = ctx.app_handle().state::<CoverState>().inner().clone();
            tauri::async_runtime::spawn(async move {
                responder.respond(serve_cover_request(state, Arc::new(request)).await);
            });
        })
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_sql::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AudioState {
            output,
            output_lost,
            sink: Arc::new(Mutex::new(None)),
            play_id: Arc::new(AtomicU64::new(0)),
            pos: Arc::new(Mutex::new(PosTracker { play_start: None, offset: 0.0, speed: 1.0 })),
            volume: Arc::new(Mutex::new(1.0_f32)),
            replay_gain: Arc::new(audio::gain::SharedGain::new(1.0)),
            speed: Arc::new(Mutex::new(1.0_f32)),
            prefetch_cache: Arc::new(Mutex::new(HashMap::new())),
            fade_gen: Arc::new(AtomicU64::new(0)),
            pause_pending: Arc::new(AtomicBool::new(false)),
            gapless_queued: Arc::new(AtomicBool::new(false)),
            gapless_started: Arc::new(AtomicU64::new(0)),
            gapless_handoff: Arc::new(Mutex::new(None)),
            visualizer,
            rebuffering: Arc::new(AtomicBool::new(false)),
            downloads: Arc::default(),
            next_track: Arc::new(Mutex::new(None)),
            audible: Arc::default(),
        })
        .manage(TrayState { close_to_tray: AtomicBool::new(false) })
        .manage(quit::QuitState::default())
        .manage(library_read::LibraryReadStore::default())
        .manage(library_write::LibraryWriteStore::default())
        .manage(CoverState {
            cache: cover_cache,
            artist_image_cache,
            proxy_configs: Arc::default(),
            request_sem: Arc::new(tokio::sync::Semaphore::new(MAX_COVER_REQUESTS)),
            http_client: cover_http_client,
            override_http_client: cover_override_http_client,
            overrides: Arc::default(),
        })
        .setup(|app| {
            if let Ok(data_dir) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all(&data_dir);
                let _ = CRASH_FILE_PATH.set(data_dir.join("crash.txt"));
                exit_log::begin_session(data_dir.join(exit_log::EXIT_LOG_FILE));
                let cover_cache_dir = data_dir.join("cover-cache");
                let _ = std::fs::create_dir_all(&cover_cache_dir);
                let _ = COVER_CACHE_DIR.set(cover_cache_dir);
                let _ = cover_override::COVER_OVERRIDE_DIR.set(data_dir.join("cover-overrides"));
            }

            #[cfg(unix)]
            exit_log::watch_signals();

            // Clean up orphaned spill files from prior crashes.
            if let Ok(spill_dir) = app.path().app_data_dir().map(|d| d.join("stream-spill")) {
                if let Ok(entries) = std::fs::read_dir(&spill_dir) {
                    for entry in entries.flatten() {
                        let _ = std::fs::remove_file(entry.path());
                    }
                }
            }
            std::thread::spawn(audio::waveform::sweep_orphaned_waveform_files);

            use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
            let menu = build_tray_menu(app.handle(), "Not playing", false)?;
            let _tray = TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Canon")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => {
                        exit_log::record(ExitTrigger::TrayQuit);
                        quit::request_quit(app);
                    }
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    id => { let _ = app.emit("tray-action", id); }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            if w.is_visible().unwrap_or(false) {
                                let _ = w.hide();
                            } else {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                    }
                })
                .build(app)?;
            // Hidden by default; TS calls tray_set_visible when setting is on
            _tray.set_visible(false)?;

            // wry doesn't wire this up itself; without it a WebProcess crash (e.g. the
            // GTK compositor race) kills the whole app instead of just reloading.
            #[cfg(target_os = "linux")]
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.with_webview(|webview| {
                    use webkit2gtk::WebViewExt;
                    webview.inner().connect_web_process_terminated(|view, reason| {
                        eprintln!("[webprocess-terminated] reason={reason:?} - reloading instead of exiting");
                        view.reload();
                    });
                });
            }

            // Created hidden and shown once from on_page_load, never unmapped: mapping an
            // unpainted WebKitGTK webview, or an unmap/remap cycle, triggers the focus-loss
            // crash. Forced visible after 5s in case the frontend never loads.
            if let Some(w) = app.get_webview_window("main") {
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(5));
                    if !w.is_visible().unwrap_or(true) {
                        eprintln!("[startup] page load never fired after 5s - showing window anyway");
                        let _ = w.show();
                    }
                });
            }

            Ok(())
        })
        .on_page_load(|window, payload| {
            // A reloaded page never ran the old one's cleanup, so its visualizer would keep the tap copying.
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                if let Some(state) = window.app_handle().try_state::<AudioState>() {
                    state.visualizer.set_active(false);
                }
                if let Some(state) = window.app_handle().try_state::<quit::QuitState>() {
                    state.forget_listener();
                }
            }
            // Fires on every reload, not just the first (window is created hidden); show() on an
            // already-visible window is a no-op, and nothing hides it, so a reload can't unmap it.
            let _ = window.show();
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let is_close_to_tray = window
                    .app_handle()
                    .try_state::<TrayState>()
                    .is_some_and(|state| state.close_to_tray.load(Ordering::Relaxed));
                if is_close_to_tray {
                    exit_log::record(ExitTrigger::WindowCloseToTray);
                    let _ = window.hide();
                } else {
                    exit_log::record(ExitTrigger::WindowCloseQuits);
                    quit::request_quit(window.app_handle());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            keychain::set_credential,
            keychain::get_credential,
            keychain::delete_credential,
            audio::playback::audio_play,
            audio::playback::audio_enqueue_next,
            audio::playback::audio_withdraw_next,
            audio::playback::audio_prefetch,
            audio::control::audio_pause,
            audio::control::audio_resume,
            audio::control::audio_stop,
            audio::control::audio_get_pos,
            audio::control::audio_volume,
            audio::control::audio_replay_gain,
            audio::control::audio_set_speed,
            audio::control::audio_seek,
            audio::waveform::audio_extract_waveform,
            audio::waveform::audio_stop_waveform_batch,
            audio::waveform::audio_keep_waveforms,
            audio::visualizer::audio_visualizer_set_active,
            audio::visualizer::audio_visualizer_levels,
            upnp::discover_upnp_renderers,
            upnp::upnp_soap,
            tray::tray_update,
            tray::tray_set_visible,
            tray::tray_set_close_to_tray,
            quit::quit_listener_ready,
            quit::quit_listener_gone,
            quit::quit_ready,
            cover::set_cover_proxy_config,
            cover_override::sync_cover_overrides,
            cover_override::save_album_cover_override,
            cover_override::use_album_cover_override,
            cover_override::discard_album_cover_file,
            cover_override::clear_album_cover_override,
            net_probe::probe_server,
            net_probe::diagnose_request,
            exit_log::take_previous_exit,
            read_crash_report,
            clear_crash_report,
            settings_backup::save_settings_backup,
            library_read::albums::get_albums,
            library_read::artists::get_artists,
            library_read::tracks::get_tracks,
            library_read::tracks::get_all_tracks,
            library_read::genres::get_genres,
            library_read::genres::get_recent_genres,
            library_read::loved::get_loved,
            library_read::playlists::get_playlists,
            library_read::playlists::get_playlist_cover,
            library_read::tags::get_unmapped_tag_count,
            library_write::album_genres::replace_album_genres,
            library_write::artist_aliases::merge_artist,
            library_write::genre_carry::carry_genre_renames,
            library_write::genre_carry::repair_dangling_genre_id,
            library_write::loved::replace_loved,
            library_write::migrations::apply_migration_block,
            library_write::playlists::playlist_append_tracks,
            library_write::playlists::playlist_remove_track,
            library_write::playlists::playlist_delete,
            library_write::playlists::playlist_replace_tracks,
            library_write::server_purge::purge_server,
            library_write::tag_mappings::save_tag_mapping,
            library_write::tag_mappings::delete_tag_mapping,
            library_write::tag_mappings::set_rap_to_hip_hop,
            library_write::user_tree::delete_user_tree_node,
            library_write::track_remap::remap_track_ids,
            library_write::track_remap::carry_track_rows,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app, event| match event {
            tauri::RunEvent::ExitRequested { code, .. } => {
                exit_log::record(ExitTrigger::ExitRequested(code));
            }
            tauri::RunEvent::Exit => exit_log::record(ExitTrigger::EventLoopEnded),
            _ => {}
        });
}
