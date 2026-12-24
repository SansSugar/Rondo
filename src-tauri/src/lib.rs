use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;
use parking_lot::Mutex;
use tauri::Manager;

mod app;

pub mod app_paths;
pub mod audio;
pub mod config;
pub mod file_associations;
pub mod hotkey;
pub mod ipc;
pub mod library;
pub mod locale;
pub mod single_instance;
pub mod updater;
pub mod vocal_vad;
pub mod windows_integration;

pub(crate) use app::startup::persist_and_flush_on_exit;
pub(crate) use app::windows::build_lyric_windows_on_main_thread;

use app::startup::{
    handle_forwarded_instance_args, install_panic_hook, show_startup_fatal_error,
    spawn_background_init, spawn_file_association_repair, spawn_startup_library_scan,
    update_panic_log_path, StartupInitBundle,
};
#[cfg(target_os = "windows")]
use app::startup::{has_webview2_runtime, prompt_missing_webview2_and_exit};
use app::tray::setup_system_tray;
use app::windows::{build_main_window, handle_cover_protocol_request, handle_window_event, show_main_window};

use app_paths::resolve_app_paths;
use config::ConfigManager;
use hotkey::GlobalHotkeyManager;
use ipc::{
    add_track_to_playlist, add_tracks_to_playlist, adjust_track_lyric_offset, apply_file_associations, batch_set_tracks_favorite,
    bind_track_cover_dialog, bind_track_lyric_dialog, clean_missing_tracks, clear_file_associations, clear_playlist_tracks, clear_recent_tracks,
    create_library_playlist, cycle_ab_repeat, delete_library_playlist, export_playlist_to_m3u8, extract_track_cover,
    fetch_and_apply_online_cover, fetch_and_apply_online_lyric, get_app_config, get_audio_output_status,
    get_file_association_status, get_global_hotkey_status, get_library_playlists,
    get_library_tracks, get_monitored_folders, get_playback_queue_ids, get_player_snapshot,
    get_playlist_tracks, get_recent_tracks, get_startup_bootstrap, get_track_lyrics, get_track_vocal_curve, get_track_waveform,
    list_audio_output_devices, open_windows_default_apps, pause_track, pick_folder, play_library_track,
    preload_next_library_track, probe_global_hotkey, reconfigure_audio_output, remove_monitored_folder, remove_recent_tracks,
    remove_track_from_playlist, remove_tracks_from_playlist, rename_library_playlist, reorder_playlist_tracks, reset_settings_config, resume_track,
    reveal_track_in_explorer, scan_library_folder, search_online_metadata,
    seek_track, set_eq_band, set_eq_enabled, set_eq_preamp_enabled, set_eq_preset, set_gapless_playback, set_global_hotkeys_suspended,
    set_replay_gain, set_track_muted, set_track_volume,
    finish_lyric_window_drag, get_lyric_window_state, pull_out_to_desktop_lyric,
    set_lyric_auto_hide_fullscreen, set_lyric_window_always_on_top, set_lyric_window_locked,
    set_lyric_window_mode, set_lyric_window_visible, start_lyric_window_drag,
    start_realtime_stream, stop_track, sync_global_hotkeys, sync_locale_texts,
    take_pending_launch_tracks,
    toggle_lyric_window, toggle_track_favorite,
    update_dock_button_order, update_eq_config, update_library_sort_config, update_playback_session, update_settings_config,
    AppAudioState, LyricWindowManager, StreamManager,
};
use library::models::Track;
use locale::{is_system_chinese, BackendLocaleTexts, LocaleTextsState};
use windows_integration::WindowsIntegrationManager;

#[tauri::command]
fn app_minimize(window: tauri::Window) {
    let _ = window.minimize();
    if let Some(st) = window.app_handle().try_state::<AppAudioState>() {
        st.stream_mgr.wake();
    }
}

#[tauri::command]
fn app_toggle_maximize(window: tauri::Window) {
    if let Ok(is_max) = window.is_maximized() {
        if is_max {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
    }
}

#[tauri::command]
fn app_close(window: tauri::Window) {
    // 关闭按钮仅隐藏至系统托盘以保持后台播放
    let _ = window.hide();
    if let Some(st) = window.app_handle().try_state::<AppAudioState>() {
        st.stream_mgr.wake();
    }
}

#[tauri::command]
fn app_exit(app: tauri::AppHandle) {
    persist_and_flush_on_exit(&app);
    app.exit(0);
}

#[tauri::command]
fn app_start_dragging(window: tauri::Window) {
    let _ = window.start_dragging();
}

pub fn run() {
    install_panic_hook();
    tracing_subscriber::fmt::init();

    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("rondo-cover", move |ctx, request, responder| {
            handle_cover_protocol_request(ctx.app_handle().clone(), request, responder);
        })
        .setup(|app| {
            let app_paths = resolve_app_paths(app.handle());
            let early_forwarded_args: Arc<Mutex<Vec<(Vec<String>, String)>>> =
                Arc::new(Mutex::new(Vec::new()));
            let early_forwarded_for_cb = early_forwarded_args.clone();

            match single_instance::acquire_or_forward(
                app.handle().clone(),
                &app_paths.data_dir,
                move |app_handle, argv, cwd| {
                    tracing::info!("检测到同数据目录新实例启动，将已有实例窗口置顶唤醒");
                    if app_handle.try_state::<AppAudioState>().is_some() {
                        handle_forwarded_instance_args(app_handle, &argv, &cwd);
                    } else {
                        show_main_window(app_handle);
                        early_forwarded_for_cb.lock().push((argv, cwd));
                    }
                },
            ) {
                single_instance::AcquireResult::Forwarded => {
                    app.handle().cleanup_before_exit();
                    std::process::exit(0);
                }
                single_instance::AcquireResult::Primary(guard) => {
                    app.manage(guard);
                }
            }

            #[cfg(target_os = "windows")]
            if !has_webview2_runtime(&app_paths.exe_dir) {
                tracing::error!("未检测到 WebView2 Runtime，弹出官方下载引导");
                prompt_missing_webview2_and_exit(app.handle());
            }

            let is_zh_sys = is_system_chinese();
            if let Err(err) = library::fs_utils::probe_dir_writable(&app_paths.data_dir) {
                show_startup_fatal_error(
                    app.handle(),
                    &app_paths.panic_log_path(),
                    &if is_zh_sys {
                        format!(
                            "应用数据目录不可写 ({}): {err}\n\n请检查目录写权限，或将便携版移至具备写入权限的文件夹。",
                            app_paths.data_dir.display()
                        )
                    } else {
                        format!(
                            "Application data directory is not writable ({}): {err}\n\nPlease check folder write permissions or move the portable copy to a writable folder.",
                            app_paths.data_dir.display()
                        )
                    },
                );
            }
            if let Err(err) = library::fs_utils::probe_dir_writable(&app_paths.webview_dir) {
                show_startup_fatal_error(
                    app.handle(),
                    &app_paths.panic_log_path(),
                    &if is_zh_sys {
                        format!(
                            "WebView 缓存目录不可写 ({}): {err}\n\n请检查目录写权限，或将便携版移至具备写入权限的文件夹。",
                            app_paths.webview_dir.display()
                        )
                    } else {
                        format!(
                            "WebView cache directory is not writable ({}): {err}\n\nPlease check folder write permissions or move the portable copy to a writable folder.",
                            app_paths.webview_dir.display()
                        )
                    },
                );
            }
            update_panic_log_path(app_paths.panic_log_path());
            app.manage(app_paths.clone());

            let db_path = app_paths.db_path();
            let config_path = app_paths.config_path();
            let config_mgr = Arc::new(ConfigManager::new(config_path));
            let initial_cfg = config_mgr.snapshot_core();

            let raw_cli_args: Vec<String> = std::env::args().skip(1).collect();
            let current_dir = std::env::current_dir().ok();

            let bg_init_handle = spawn_background_init(
                config_mgr.clone(),
                initial_cfg,
                db_path,
                app_paths.covers_cache_dir(),
                raw_cli_args,
                current_dir,
                is_zh_sys,
            );

            // 主线程并行创建主 WebView2 窗口并注入 data_directory，副窗（desktop-lyric / lyric-toolbar）按需懒创建
            if let Err(err) = build_main_window(app, &app_paths) {
                #[cfg(target_os = "windows")]
                {
                    let err_lower = err.to_string().to_ascii_lowercase();
                    if !has_webview2_runtime(&app_paths.exe_dir)
                        || err_lower.contains("webview")
                    {
                        tracing::error!("WebView2 窗口初始化失败，触发官方下载引导: {err}");
                        prompt_missing_webview2_and_exit(app.handle());
                    }
                }
                show_startup_fatal_error(
                    app.handle(),
                    &app_paths.panic_log_path(),
                    &if is_zh_sys {
                        format!("应用窗口初始化失败: {err}")
                    } else {
                        format!("Failed to initialize application window: {err}")
                    },
                );
            }

            let StartupInitBundle {
                engine,
                db,
                startup_cfg,
                launch_pending,
                initial_integration_track,
                prewarmed_media,
            } = match bg_init_handle {
                Ok(handle) => match handle.join() {
                    Ok(Ok(bundle)) => bundle,
                    Ok(Err(msg)) => {
                        show_startup_fatal_error(app.handle(), &app_paths.panic_log_path(), &msg);
                    }
                    Err(_) => {
                        show_startup_fatal_error(
                            app.handle(),
                            &app_paths.panic_log_path(),
                            if is_zh_sys {
                                "启动初始化线程异常中止"
                            } else {
                                "Startup initialization thread terminated unexpectedly"
                            },
                        );
                    }
                },
                Err(err) => {
                    show_startup_fatal_error(
                        app.handle(),
                        &app_paths.panic_log_path(),
                        &if is_zh_sys {
                            format!("启动初始化线程创建失败: {err}")
                        } else {
                            format!("Failed to spawn startup initialization thread: {err}")
                        },
                    );
                }
            };

            let win_integration = WindowsIntegrationManager::new(
                app.handle().clone(),
                db.clone(),
                app_paths.covers_cache_dir(),
            );
            let pending_launch_tracks: Arc<Mutex<Vec<Track>>> = Arc::new(Mutex::new(launch_pending));
            let prewarmed_media = Arc::new(Mutex::new(prewarmed_media));
            let frontend_ready = Arc::new(AtomicBool::new(false));

            let config_mgr_for_lyric = config_mgr.clone();
            let stream_mgr = Arc::new(StreamManager::new());
            let startup_scan_db = db.clone();
            let audio_state = AppAudioState {
                engine,
                stream_mgr,
                db: db.clone(),
                config_mgr,
                win_integration: win_integration.clone(),
                pending_launch_tracks,
                prewarmed_media,
                frontend_ready,
                play_request_seq: Arc::new(AtomicU64::new(0)),
                vocal_coordinator: Arc::new(vocal_vad::VocalCurveCoordinator::new()),
                app_paths: app_paths.clone(),
            };

            app.manage(audio_state);

            let buffered_forwarded = std::mem::take(&mut *early_forwarded_args.lock());
            for (argv, cwd) in buffered_forwarded {
                handle_forwarded_instance_args(app.handle(), &argv, &cwd);
            }

            spawn_startup_library_scan(
                app.handle().clone(),
                startup_scan_db,
                app_paths.covers_cache_dir(),
            );

            if let Some((ref track, pos_ms, dur_ms, is_playing)) = initial_integration_track {
                let custom_cover = db
                    .get_track_media_binding(track.id)
                    .ok()
                    .flatten()
                    .and_then(|(_, c)| c)
                    .map(std::path::PathBuf::from);
                win_integration.on_track_changed(track, pos_ms, dur_ms, is_playing, custom_cover);
            }

            let hotkey_mgr = GlobalHotkeyManager::new(
                app.handle().clone(),
                startup_cfg.settings.global_hotkeys_enabled,
                startup_cfg.settings.global_hotkeys.clone(),
            );
            app.manage(hotkey_mgr);

            let locale_state = LocaleTextsState::new(
                BackendLocaleTexts::default_for_preference(&startup_cfg.settings.language),
            );
            app.manage(locale_state.clone());

            let lyric_mgr = LyricWindowManager::new();
            lyric_mgr.bind_config_manager(config_mgr_for_lyric);
            lyric_mgr.bind_locale_state(locale_state.clone());
            lyric_mgr.apply_initial_preferences(
                startup_cfg.settings.lyric_window_visible,
                &startup_cfg.settings.lyric_preferred_mode,
                startup_cfg.settings.lyric_locked,
                startup_cfg.settings.lyric_auto_hide_on_fullscreen,
                startup_cfg.settings.desktop_lyric_always_on_top,
                startup_cfg.desktop_lyric_pos,
            );
            app.manage(lyric_mgr.clone());

            setup_system_tray(app, &locale_state, &lyric_mgr)?;

            lyric_mgr.start_monitor(app.handle().clone());
            spawn_file_association_repair();

            Ok(())
        })
        .on_window_event(|window, event| {
            handle_window_event(window, event);
        })
        .invoke_handler(tauri::generate_handler![
            pause_track,
            resume_track,
            stop_track,
            seek_track,
            set_track_volume,
            set_track_muted,
            set_eq_band,
            set_eq_preset,
            set_eq_enabled,
            set_eq_preamp_enabled,
            set_replay_gain,
            cycle_ab_repeat,
            get_player_snapshot,
            get_startup_bootstrap,
            get_playback_queue_ids,
            start_realtime_stream,
            get_library_tracks,
            scan_library_folder,
            pick_folder,
            toggle_track_favorite,
            batch_set_tracks_favorite,
            get_library_playlists,
            create_library_playlist,
            get_playlist_tracks,
            delete_library_playlist,
            rename_library_playlist,
            add_track_to_playlist,
            add_tracks_to_playlist,
            remove_track_from_playlist,
            remove_tracks_from_playlist,
            clear_playlist_tracks,
            clear_recent_tracks,
            reorder_playlist_tracks,
            reveal_track_in_explorer,
            export_playlist_to_m3u8,
            extract_track_cover,
            play_library_track,
            get_recent_tracks,
            remove_recent_tracks,
            get_monitored_folders,
            remove_monitored_folder,
            clean_missing_tracks,
            search_online_metadata,
            fetch_and_apply_online_lyric,
            fetch_and_apply_online_cover,
            get_track_lyrics,
            get_track_waveform,
            get_track_vocal_curve,
            adjust_track_lyric_offset,
            bind_track_lyric_dialog,
            bind_track_cover_dialog,
            app_minimize,
            app_toggle_maximize,
            app_close,
            app_exit,
            get_lyric_window_state,
            toggle_lyric_window,
            set_lyric_window_visible,
            set_lyric_window_mode,
            set_lyric_window_locked,
            set_lyric_auto_hide_fullscreen,
            set_lyric_window_always_on_top,
            pull_out_to_desktop_lyric,
            start_lyric_window_drag,
            finish_lyric_window_drag,
            app_start_dragging,
            get_app_config,
            update_settings_config,
            reset_settings_config,
            update_eq_config,
            update_library_sort_config,
            update_playback_session,
            update_dock_button_order,
            reconfigure_audio_output,
            list_audio_output_devices,
            set_gapless_playback,
            get_audio_output_status,
            preload_next_library_track,
            sync_global_hotkeys,
            sync_locale_texts,
            get_global_hotkey_status,
            set_global_hotkeys_suspended,
            probe_global_hotkey,
            take_pending_launch_tracks,
            get_file_association_status,
            apply_file_associations,
            clear_file_associations,
            open_windows_default_apps,
            updater::get_app_version,
            updater::open_external_url,
            updater::check_for_updates,
            updater::install_app_update
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit) {
                persist_and_flush_on_exit(app_handle);
            }
        });
}
