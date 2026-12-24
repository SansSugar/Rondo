fn main() {
    // 声明 vendor C 源码与图标资源依赖监听，防止改动后 Cargo 跳过重编译
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=capabilities/default.json");
    println!("cargo:rerun-if-changed=capabilities/lyric-windows.json");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    println!("cargo:rerun-if-changed=icons/128x128@2x.png");
    println!("cargo:rerun-if-changed=../vendor/rondo_audio_internal.h");
    println!("cargo:rerun-if-changed=../vendor/miniaudio_impl.c");
    println!("cargo:rerun-if-changed=../vendor/rondo_dsp_node.c");
    println!("cargo:rerun-if-changed=../vendor/rondo_device_enum.c");
    println!("cargo:rerun-if-changed=../vendor/rondo_waveform.c");
    println!("cargo:rerun-if-changed=../vendor/rondo_vocal_decode.c");
    println!("cargo:rerun-if-changed=../vendor/miniaudio.h");
    println!("cargo:rerun-if-changed=../vendor/stb_vorbis.c");

    let mut build = cc::Build::new();
    build
        .file("../vendor/miniaudio_impl.c")
        .file("../vendor/rondo_dsp_node.c")
        .file("../vendor/rondo_device_enum.c")
        .file("../vendor/rondo_waveform.c")
        .file("../vendor/rondo_vocal_decode.c")
        .include("../vendor")
        .define("MA_NO_ENCODING", None)
        .define("MA_NO_GENERATION", None);

    if cfg!(target_env = "msvc") {
        build
            .flag("/O2")
            .flag("/Oi")
            .flag("/Ot")
            .flag("/Gw");
    }

    build.compile("miniaudio");

    // miniaudio Windows 音频后端（WASAPI/WinMM/COM）依赖的系统库
    #[cfg(target_os = "windows")]
    {
        println!("cargo:rustc-link-lib=winmm");
        println!("cargo:rustc-link-lib=ole32");
        println!("cargo:rustc-link-lib=user32");
        println!("cargo:rustc-link-lib=advapi32");
    }

    // Tauri v2 启用 AppManifest::commands 后，__app-acl__ 会对全部应用命令启用默认拒绝校验；
    // 因此必须在此完整登记与 lib.rs generate_handler! 1:1 对应的全部命令，再由 capabilities 按窗口最小授权。
    let all_app_commands: &[&str] = &[
        "pause_track",
        "resume_track",
        "stop_track",
        "seek_track",
        "set_track_volume",
        "set_track_muted",
        "set_eq_band",
        "set_eq_preset",
        "set_eq_enabled",
        "set_eq_preamp_enabled",
        "set_replay_gain",
        "cycle_ab_repeat",
        "get_player_snapshot",
        "get_startup_bootstrap",
        "get_playback_queue_ids",
        "start_realtime_stream",
        "get_library_tracks",
        "scan_library_folder",
        "pick_folder",
        "toggle_track_favorite",
        "batch_set_tracks_favorite",
        "get_library_playlists",
        "create_library_playlist",
        "get_playlist_tracks",
        "delete_library_playlist",
        "rename_library_playlist",
        "add_track_to_playlist",
        "add_tracks_to_playlist",
        "remove_track_from_playlist",
        "remove_tracks_from_playlist",
        "clear_playlist_tracks",
        "clear_recent_tracks",
        "reorder_playlist_tracks",
        "reveal_track_in_explorer",
        "export_playlist_to_m3u8",
        "extract_track_cover",
        "play_library_track",
        "get_recent_tracks",
        "remove_recent_tracks",
        "get_monitored_folders",
        "remove_monitored_folder",
        "clean_missing_tracks",
        "search_online_metadata",
        "fetch_and_apply_online_lyric",
        "fetch_and_apply_online_cover",
        "get_track_lyrics",
        "get_track_waveform",
        "get_track_vocal_curve",
        "adjust_track_lyric_offset",
        "bind_track_lyric_dialog",
        "bind_track_cover_dialog",
        "app_minimize",
        "app_toggle_maximize",
        "app_close",
        "app_exit",
        "get_lyric_window_state",
        "toggle_lyric_window",
        "set_lyric_window_visible",
        "set_lyric_window_mode",
        "set_lyric_window_locked",
        "set_lyric_auto_hide_fullscreen",
        "set_lyric_window_always_on_top",
        "pull_out_to_desktop_lyric",
        "start_lyric_window_drag",
        "finish_lyric_window_drag",
        "app_start_dragging",
        "get_app_config",
        "update_settings_config",
        "reset_settings_config",
        "update_eq_config",
        "update_library_sort_config",
        "update_playback_session",
        "update_dock_button_order",
        "reconfigure_audio_output",
        "list_audio_output_devices",
        "set_gapless_playback",
        "get_audio_output_status",
        "preload_next_library_track",
        "sync_global_hotkeys",
        "sync_locale_texts",
        "get_global_hotkey_status",
        "set_global_hotkeys_suspended",
        "probe_global_hotkey",
        "take_pending_launch_tracks",
        "get_file_association_status",
        "apply_file_associations",
        "clear_file_associations",
        "open_windows_default_apps",
        "get_app_version",
        "open_external_url",
        "check_for_updates",
        "install_app_update",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(all_app_commands)),
    )
    .expect("failed to run tauri-build");
}
