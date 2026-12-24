use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use super::schema::default_dock_button_order;
use super::{
    AppConfig, ConfigManager, LibrarySortConfig, LibraryViewSortState, LibraryVisualSortRule,
    PlaybackSessionPatch, DEFAULT_DOCK_BUTTON_ORDER,
};

fn temp_config_path(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    std::env::temp_dir()
        .join(format!("rondo_test_{name}_{nanos}"))
        .join("config.json")
}

#[test]
fn test_config_default_and_clamp() {
    assert_eq!(AppConfig::clamp_volume(1.5), 1.0);
    assert_eq!(AppConfig::clamp_volume(-0.2), 0.0);
    assert_eq!(AppConfig::clamp_volume(f32::NAN), 1.0);
    assert!((AppConfig::clamp_volume(0.42) - 0.42).abs() < 1e-6);
}

#[test]
fn test_config_sanitize_invalid_values() {
    let mut cfg = AppConfig::default();
    cfg.volume = f32::INFINITY;
    cfg.settings.audio_backend = "InvalidDriver".to_string();
    cfg.settings.audio_device_id = Some("   ".to_string());
    cfg.settings.buffer_latency_ms = 9999;
    cfg.settings.theme_mode = "sepia".to_string();
    cfg.settings.spectrum_mode = "waveform".to_string();
    cfg.settings.lyric_preferred_mode = "unknown".to_string();
    cfg.settings.taskbar_lyric_font_size = 2;
    cfg.settings.desktop_lyric_font_size = 99;
    cfg.eq.active_preset = "UnknownPreset".to_string();
    cfg.eq.bands[0] = 30.0;
    cfg.eq.bands[1] = -25.0;
    cfg.eq.custom_bands[2] = f32::NAN;
    cfg.playback.play_mode = "broken-mode".to_string();
    cfg.dock_button_order = vec!["playback".to_string(), "playback".to_string()];
    cfg.settings.global_hotkeys.play_pause = "Space".to_string();
    cfg.settings.global_hotkeys.previous = "".to_string();

    cfg.sanitize();

    assert!((cfg.volume - 1.0).abs() < 1e-6);
    assert_eq!(cfg.settings.audio_backend, "WASAPI_Shared");
    assert_eq!(cfg.settings.audio_device_id, None);
    assert_eq!(cfg.settings.buffer_latency_ms, 500);
    assert_eq!(cfg.settings.theme_mode, "system");
    assert_eq!(cfg.settings.spectrum_mode, "pillars");
    assert_eq!(cfg.settings.lyric_preferred_mode, "taskbar");
    assert_eq!(cfg.settings.taskbar_lyric_font_size, 14);
    assert_eq!(cfg.settings.desktop_lyric_font_size, 36);
    assert_eq!(cfg.eq.active_preset, "Flat");
    assert!((cfg.eq.bands[0] - 12.0).abs() < 1e-6);
    assert!((cfg.eq.bands[1] - (-12.0)).abs() < 1e-6);
    assert!((cfg.eq.custom_bands[2] - 0.0).abs() < 1e-6);
    assert_eq!(cfg.playback.play_mode, "repeat-all");
    assert_eq!(cfg.dock_button_order, default_dock_button_order());
    assert_eq!(cfg.settings.global_hotkeys.play_pause, "Ctrl + Alt + Space");
    assert_eq!(cfg.settings.global_hotkeys.previous, "");
    assert!(cfg.settings.global_hotkeys_enabled);
}

#[test]
fn test_library_sort_config_sanitize() {
    let mut sort_cfg = LibrarySortConfig::default();
    sort_cfg.all.base_order = "invalid".to_string();
    sort_cfg.all.visual_sort = Some(LibraryVisualSortRule {
        field: "last_played".to_string(),
        direction: "desc".to_string(),
    });
    sort_cfg.favorites.base_order = "track_number".to_string();
    sort_cfg.favorites.visual_sort = Some(LibraryVisualSortRule {
        field: "title".to_string(),
        direction: "invalid".to_string(),
    });
    sort_cfg.playlists.insert(
        "12".to_string(),
        LibraryViewSortState {
            base_order: "track_number".to_string(),
            visual_sort: Some(LibraryVisualSortRule {
                field: "duration".to_string(),
                direction: "desc".to_string(),
            }),
        },
    );
    sort_cfg.playlists.insert(
        "bad-key".to_string(),
        LibraryViewSortState::default(),
    );
    sort_cfg.sanitize();

    assert_eq!(sort_cfg.all.base_order, "added");
    assert!(sort_cfg.all.visual_sort.is_none());
    assert_eq!(sort_cfg.favorites.base_order, "track_number");
    assert_eq!(
        sort_cfg.favorites.visual_sort.as_ref().unwrap().field,
        "title"
    );
    assert_eq!(
        sort_cfg.favorites.visual_sort.as_ref().unwrap().direction,
        "asc"
    );
    assert_eq!(sort_cfg.playlists.len(), 1);
    assert_eq!(sort_cfg.playlists["12"].base_order, "track_number");
    assert_eq!(
        sort_cfg.playlists["12"].visual_sort.as_ref().unwrap().field,
        "duration"
    );

    // 验证旧版 config.json 中的遗留字段可安全反序列化并回退默认值
    let legacy_json = r#"{
        "all": { "field": "title", "direction": "asc" },
        "favorites": { "field": "default", "direction": "asc" },
        "recent": { "field": "last_played", "direction": "desc" },
        "playlist": { "field": "default", "direction": "asc" }
    }"#;
    let mut parsed: LibrarySortConfig =
        serde_json::from_str(legacy_json).expect("应兼容旧版排序配置 JSON");
    parsed.sanitize();
    assert_eq!(parsed.all.base_order, "added");
    assert!(parsed.all.visual_sort.is_none());
    assert!(parsed.playlists.is_empty());
}

#[test]
fn test_legacy_acoustic_eq_preset_migration() {
    let mut cfg = AppConfig::default();
    cfg.eq.active_preset = "Acoustic".to_string();
    cfg.sanitize();
    assert_eq!(cfg.eq.active_preset, "Electronic");
}

#[test]
fn test_language_config_sanitization() {
    let mut cfg = AppConfig::default();
    assert_eq!(cfg.settings.language, "system");

    cfg.settings.language = " ja-JP ".to_string();
    cfg.sanitize();
    assert_eq!(cfg.settings.language, "ja-JP");

    cfg.settings.language = "invalid/path;drop".to_string();
    cfg.sanitize();
    assert_eq!(cfg.settings.language, "system");

    cfg.settings.language = "   ".to_string();
    cfg.sanitize();
    assert_eq!(cfg.settings.language, "system");
}

#[test]
fn test_legacy_volume_only_config_compat() {
    let path = temp_config_path("legacy_volume");
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&path, r#"{"volume": 0.42}"#).unwrap();

    let mgr = ConfigManager::new(path.clone());
    let cfg = mgr.snapshot();
    assert!((cfg.volume - 0.42).abs() < 1e-6);
    assert!(!cfg.muted);
    assert_eq!(cfg.settings.audio_backend, "WASAPI_Shared");
    assert_eq!(cfg.settings.buffer_latency_ms, 50);
    assert_eq!(cfg.settings.theme_mode, "system");
    assert_eq!(cfg.settings.spectrum_mode, "pillars");
    assert!(!cfg.settings.lyric_window_visible);
    assert_eq!(cfg.eq.active_preset, "Flat");
    assert_eq!(cfg.playback.play_mode, "repeat-all");
    assert_eq!(cfg.dock_button_order.len(), DEFAULT_DOCK_BUTTON_ORDER.len());

    if let Some(parent) = path.parent() {
        let _ = fs::remove_dir_all(parent);
    }
}

#[test]
fn test_config_save_flush_and_reload() {
    let path = temp_config_path("save_reload");
    {
        let mgr = ConfigManager::new(path.clone());
        assert!((mgr.volume() - 1.0).abs() < 1e-6);
        assert!(!mgr.is_muted());
        mgr.schedule_save_volume_state(0.35, true);
        mgr.flush();
    }

    let mgr2 = ConfigManager::new(path.clone());
    assert!((mgr2.volume() - 0.35).abs() < 1e-6);
    assert!(mgr2.is_muted());

    if let Some(parent) = path.parent() {
        let _ = fs::remove_dir_all(parent);
    }
}

#[test]
fn test_config_full_save_flush_and_reload() {
    let path = temp_config_path("full_reload");
    {
        let mgr = ConfigManager::new(path.clone());
        mgr.update(|cfg| {
            cfg.volume = 0.68;
            cfg.settings.audio_backend = "DirectSound".to_string();
            cfg.settings.audio_device_id =
                Some("dsound:00112233445566778899aabbccddeeff".to_string());
            cfg.settings.buffer_latency_ms = 120;
            cfg.settings.taskbar_lyric_font_size = 17;
            cfg.settings.desktop_lyric_font_size = 24;
            cfg.settings.spectrum_mode = "ribbon".to_string();
            cfg.settings.lyric_window_visible = true;
            cfg.settings.lyric_locked = true;
            cfg.eq.enabled = false;
            cfg.eq.replay_gain_enabled = true;
            cfg.eq.active_preset = "Custom".to_string();
            cfg.eq.bands[0] = 3.5;
            cfg.eq.custom_bands[0] = 3.5;
            cfg.dock_button_order = vec![
                "settings".to_string(),
                "playback".to_string(),
                "mode".to_string(),
                "favorite".to_string(),
                "volume".to_string(),
                "eq".to_string(),
                "library".to_string(),
                "desktop-lyric".to_string(),
                "more".to_string(),
            ];
        });
        mgr.update_playback_session(PlaybackSessionPatch {
            last_track_id: Some(42),
            queue_track_ids: Some(vec![41, 42, 43]),
            queue_context_name: Some("夜听歌单".to_string()),
            play_mode: Some("shuffle".to_string()),
            ..Default::default()
        });
        mgr.flush();
    }

    let mgr2 = ConfigManager::new(path.clone());
    let loaded = mgr2.snapshot();
    assert!((loaded.volume - 0.68).abs() < 1e-6);
    assert_eq!(loaded.settings.audio_backend, "DirectSound");
    assert_eq!(
        loaded.settings.audio_device_id.as_deref(),
        Some("dsound:00112233445566778899aabbccddeeff")
    );
    assert_eq!(loaded.settings.buffer_latency_ms, 120);
    assert_eq!(loaded.settings.taskbar_lyric_font_size, 17);
    assert_eq!(loaded.settings.desktop_lyric_font_size, 24);
    assert_eq!(loaded.settings.spectrum_mode, "ribbon");
    assert!(loaded.settings.lyric_window_visible);
    assert!(loaded.settings.lyric_locked);
    assert!(!loaded.eq.enabled);
    assert!(loaded.eq.replay_gain_enabled);
    assert_eq!(loaded.eq.active_preset, "Custom");
    assert!((loaded.eq.bands[0] - 3.5).abs() < 1e-6);
    assert!((loaded.eq.custom_bands[0] - 3.5).abs() < 1e-6);
    assert_eq!(loaded.playback.last_track_id, Some(42));
    assert_eq!(loaded.playback.queue_track_ids, vec![41, 42, 43]);
    assert_eq!(loaded.playback.queue_context_name, "夜听歌单");
    assert_eq!(loaded.playback.play_mode, "shuffle");
    assert_eq!(loaded.dock_button_order[0], "settings");

    // 验证通过 update_playback_session 可清空队列
    mgr2.update_playback_session(PlaybackSessionPatch {
        queue_track_ids: Some(Vec::new()),
        ..Default::default()
    });
    mgr2.flush();
    assert!(ConfigManager::new(path.clone())
        .snapshot()
        .playback
        .queue_track_ids
        .is_empty());

    if let Some(parent) = path.parent() {
        let _ = fs::remove_dir_all(parent);
    }
}

#[test]
fn test_corrupted_config_creates_backup_before_fallback() {
    let path = temp_config_path("corrupt_backup");
    let dir = path.parent().unwrap().to_path_buf();
    fs::create_dir_all(&dir).unwrap();
    let broken_json = r#"{"volume": 0.42, "broken": "#;
    fs::write(&path, broken_json).unwrap();

    let mgr = ConfigManager::new(path.clone());
    assert!((mgr.volume() - 1.0).abs() < 1e-6);

    let backups: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("config.json.bak.")
        })
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(fs::read_to_string(backups[0].path()).unwrap(), broken_json);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_concurrent_update_and_immediate_flush_preserves_latest() {
    let path = temp_config_path("concurrent_flush");
    let mgr = Arc::new(ConfigManager::new(path.clone()));

    let handles: Vec<_> = (0..8)
        .map(|worker| {
            let mgr_ref = mgr.clone();
            std::thread::spawn(move || {
                for step in 1..=20 {
                    let vol = ((worker * 20 + step) as f32) / 160.0;
                    mgr_ref.schedule_save_volume(vol);
                    if step % 5 == 0 {
                        mgr_ref.flush();
                    }
                }
            })
        })
        .collect();

    for h in handles {
        h.join().unwrap();
    }
    mgr.schedule_save_volume(0.77);
    mgr.flush();

    let mgr2 = ConfigManager::new(path.clone());
    assert!((mgr2.volume() - 0.77).abs() < 1e-6);

    if let Some(parent) = path.parent() {
        let _ = fs::remove_dir_all(parent);
    }
}

#[test]
fn test_legacy_config_migrates_queue_to_separate_file() {
    let path = temp_config_path("migrate_queue");
    let dir = path.parent().unwrap().to_path_buf();
    fs::create_dir_all(&dir).unwrap();

    let legacy_json = serde_json::json!({
        "volume": 0.55,
        "playback": {
            "lastTrackId": 10,
            "lastPositionMs": 5000,
            "queueTrackIds": [10, 20, 0, -1, 30],
            "unshuffledQueueTrackIds": [30, 10, 20],
            "queueContextName": "测试列表",
            "playMode": "shuffle"
        }
    });
    fs::write(&path, serde_json::to_string_pretty(&legacy_json).unwrap()).unwrap();

    let mgr = ConfigManager::new(path.clone());
    let snap = mgr.snapshot();
    assert_eq!(snap.playback.queue_track_ids, vec![10, 20, 30]);
    assert_eq!(snap.playback.unshuffled_queue_track_ids, vec![30, 10, 20]);
    assert!(mgr.snapshot_core().playback.queue_track_ids.is_empty());

    mgr.flush();

    let queue_path = dir.join("playback_queue.json");
    assert!(queue_path.is_file());
    let slim_cfg: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(
        slim_cfg["playback"]["queueTrackIds"],
        serde_json::json!([])
    );
    assert_eq!(
        slim_cfg["playback"]["unshuffledQueueTrackIds"],
        serde_json::json!([])
    );

    let mgr_reloaded = ConfigManager::new(path.clone());
    let snap2 = mgr_reloaded.snapshot();
    assert_eq!(snap2.playback.queue_track_ids, vec![10, 20, 30]);
    assert_eq!(snap2.playback.unshuffled_queue_track_ids, vec![30, 10, 20]);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_update_fast_skips_disk_when_unchanged_and_separates_queue_io() {
    let path = temp_config_path("fast_io_split");
    let dir = path.parent().unwrap().to_path_buf();
    let queue_path = dir.join("playback_queue.json");

    let mgr = ConfigManager::new(path.clone());
    let (session, broadcast) = mgr.update_playback_session(PlaybackSessionPatch {
        queue_track_ids: Some(vec![101, 102]),
        unshuffled_queue_track_ids: Some(vec![102, 101]),
        play_mode: Some("repeat-one".to_string()),
        ..Default::default()
    });
    assert_eq!(session.queue_track_ids, vec![101, 102]);
    assert!(broadcast.is_some());
    mgr.flush();
    assert!(path.is_file());
    assert!(queue_path.is_file());

    // 删除队列文件作为探针：若后续仅改音量/进度不触碰队列，playback_queue.json 不应被重写
    fs::remove_file(&queue_path).unwrap();

    mgr.update_fast(|_| false);
    mgr.flush();
    assert!(!queue_path.exists());

    mgr.update_fast_lazy(|cfg| {
        cfg.playback.last_track_id = Some(101);
        true
    });
    mgr.schedule_save_volume(0.62);
    mgr.flush();
    assert!(!queue_path.exists());

    let reloaded = ConfigManager::new(path.clone()).snapshot();
    assert!((reloaded.volume - 0.62).abs() < 1e-6);
    assert_eq!(reloaded.playback.last_track_id, Some(101));

    let _ = fs::remove_dir_all(&dir);
}
