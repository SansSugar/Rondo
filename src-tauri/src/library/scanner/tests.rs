use std::collections::HashSet;
use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::library::db::LibraryDatabase;

use super::{
    build_single_audio_track, extract_audio_paths_from_args, import_audio_paths, scan_directory,
    sync_monitored_folders_on_startup, StartupScanSummary,
};

fn write_wav_with_duration_secs(path: &Path, seconds: u32) {
    let sample_rate = 44100u32;
    let channels = 2u16;
    let bits_per_sample = 16u16;
    let block_align = channels * (bits_per_sample / 8);
    let byte_rate = sample_rate * block_align as u32;
    let data_len = if seconds == 0 {
        4u32
    } else {
        byte_rate * seconds
    };

    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36u32 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&channels.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&byte_rate.to_le_bytes());
    wav.extend_from_slice(&block_align.to_le_bytes());
    wav.extend_from_slice(&bits_per_sample.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.resize(44 + data_len as usize, 0);
    let mut f = File::create(path).unwrap();
    f.write_all(&wav).unwrap();
}

fn write_minimal_wav(path: &Path) {
    write_wav_with_duration_secs(path, 0);
}

#[test]
fn test_extract_audio_paths_from_args() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("rondo_scanner_args_{nanos}"));
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let mp3_file = tmp_dir.join("song.mp3");
    let cue_file = tmp_dir.join("album.cue");
    let txt_file = tmp_dir.join("notes.txt");
    File::create(&mp3_file).unwrap();
    File::create(&cue_file).unwrap();
    File::create(&txt_file).unwrap();

    let args = vec![
        "--minimized".to_string(),
        "".to_string(),
        "song.mp3".to_string(),
        mp3_file.to_string_lossy().to_uppercase(),
        cue_file.to_string_lossy().to_string(),
        txt_file.to_string_lossy().to_string(),
        "missing.flac".to_string(),
    ];

    let extracted = extract_audio_paths_from_args(&args, Some(&tmp_dir));
    assert_eq!(extracted.len(), 2);
    assert_eq!(extracted[0], mp3_file);
    assert_eq!(extracted[1], cue_file);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_sync_monitored_folders_on_startup() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("rondo_startup_scan_{nanos}"));
    let music_dir = tmp_dir.join("music");
    let unmounted_dir = tmp_dir.join("unmounted");
    std::fs::create_dir_all(&music_dir).unwrap();

    let db = LibraryDatabase::new(tmp_dir.join("library.db")).unwrap();
    let wav_keep = music_dir.join("keep.wav");
    let wav_delete = music_dir.join("delete.wav");
    write_minimal_wav(&wav_keep);
    write_minimal_wav(&wav_delete);

    db.add_monitored_folder(&music_dir.to_string_lossy()).unwrap();
    db.add_monitored_folder(&unmounted_dir.to_string_lossy())
        .unwrap();
    assert_eq!(scan_directory(&music_dir, &db), 2);

    // 插入一条位于未挂载目录的历史曲目，验证目录不存在时不会被误删
    let mut unmounted_track = build_single_audio_track(&wav_keep).unwrap();
    unmounted_track.file_path = unmounted_dir
        .join("offline.wav")
        .to_string_lossy()
        .to_string();
    db.upsert_track(&unmounted_track).unwrap();

    // 模拟关闭期间：删除 delete.wav，新增 added.wav，保留 keep.wav
    std::fs::remove_file(&wav_delete).unwrap();
    let wav_add = music_dir.join("added.wav");
    write_minimal_wav(&wav_add);

    let summary = sync_monitored_folders_on_startup(&db);
    assert_eq!(summary.added_or_updated, 1);
    assert_eq!(summary.removed, 1);

    // 再次无变动扫描应全部跳过
    let second = sync_monitored_folders_on_startup(&db);
    assert_eq!(second, StartupScanSummary::default());

    let tracks = db.get_all_tracks().unwrap();
    let paths: HashSet<String> = tracks.into_iter().map(|t| t.file_path).collect();
    assert!(paths.contains(&wav_keep.to_string_lossy().to_string()));
    assert!(paths.contains(&wav_add.to_string_lossy().to_string()));
    assert!(paths.contains(&unmounted_track.file_path));
    assert!(!paths.contains(&wav_delete.to_string_lossy().to_string()));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_scan_directory_ignores_orphan_cue_and_preserves_track_number() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("rondo_scan_cue_{nanos}"));
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let db = LibraryDatabase::new(":memory:").unwrap();

    // 1. 孤立 CUE 不应入库
    std::fs::write(
        tmp_dir.join("orphan.cue"),
        "FILE \"missing.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"Ghost\"\n    INDEX 01 00:00:00\n",
    )
    .unwrap();

    // 2. 合法 CUE + 大小写不同引用，必须保留原轨号 3 与 5，且不能把底包整轨重复入库
    let wav_path = tmp_dir.join("Album.WAV");
    write_minimal_wav(&wav_path);
    std::fs::write(
        tmp_dir.join("Album.cue"),
        "TITLE \"Live\"\nPERFORMER \"Band\"\nFILE \"album.wav\" WAVE\n  TRACK 03 AUDIO\n    TITLE \"Track Three\"\n    INDEX 01 00:00:00\n  TRACK 05 AUDIO\n    TITLE \"Track Five\"\n    INDEX 01 00:01:00\n",
    )
    .unwrap();

    let count = scan_directory(&tmp_dir, &db);
    assert_eq!(count, 2);

    let all = db.get_all_tracks().unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].track_number, Some(3));
    assert_eq!(all[0].cue_index, Some(3));
    assert_eq!(all[1].track_number, Some(5));
    assert_eq!(all[1].cue_index, Some(5));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_sync_monitored_folders_cue_shortcut_same_second_edit_and_cleanup() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("rondo_cue_shortcut_{nanos}"));
    let music_dir = tmp_dir.join("album");
    std::fs::create_dir_all(&music_dir).unwrap();

    let db = LibraryDatabase::new(tmp_dir.join("library.db")).unwrap();
    db.add_monitored_folder(&music_dir.to_string_lossy()).unwrap();

    let wav_path = music_dir.join("Album.wav");
    let cue_path = music_dir.join("Album.cue");
    write_minimal_wav(&wav_path);

    // 先不放 CUE 扫描入库整轨，随后放入 CUE 再次手动 scan_directory 应自动清理整轨
    assert_eq!(scan_directory(&music_dir, &db), 1);
    assert_eq!(db.get_all_tracks().unwrap().len(), 1);
    assert!(db.get_all_tracks().unwrap()[0].cue_sheet_path.is_none());

    std::fs::write(
        &cue_path,
        "TITLE \"Live\"\nPERFORMER \"Band\"\nFILE \"Album.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"One\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Two\"\n    INDEX 01 00:01:00\n",
    )
    .unwrap();

    assert_eq!(scan_directory(&music_dir, &db), 2);
    assert_eq!(db.get_all_tracks().unwrap().len(), 2);
    assert!(db
        .get_all_tracks()
        .unwrap()
        .iter()
        .all(|t| t.cue_sheet_path.is_some()));

    // 双击已被 CUE 纳管的底包整轨，应直接返回分轨组而不插入重复整轨
    let opened = import_audio_paths(&[wav_path.clone()], &db);
    assert_eq!(opened.len(), 2);
    assert_eq!(db.get_all_tracks().unwrap().len(), 2);

    // 二次无变动启动扫描应走精确 (cue_file_size, cue_mtime) 短路且不误删任何分轨
    let summary = sync_monitored_folders_on_startup(&db);
    assert_eq!(summary, StartupScanSummary::default());
    assert_eq!(db.get_all_tracks().unwrap().len(), 2);

    // 同秒内修改 CUE 内容（改变文件大小）必须打破短路并更新曲目
    std::fs::write(
        &cue_path,
        "TITLE \"Live\"\nPERFORMER \"Band\"\nFILE \"Album.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"One Updated Longer Title\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Two\"\n    INDEX 01 00:01:00\n",
    )
    .unwrap();
    let summary_edited = sync_monitored_folders_on_startup(&db);
    assert_eq!(summary_edited.added_or_updated, 2);
    let updated_tracks = db.get_all_tracks().unwrap();
    assert!(updated_tracks
        .iter()
        .any(|t| t.title == "One Updated Longer Title"));

    // 删除 .cue 后启动扫描应清理全部分轨并重扫底包整轨
    std::fs::remove_file(&cue_path).unwrap();
    let summary_after_del_cue = sync_monitored_folders_on_startup(&db);
    assert_eq!(summary_after_del_cue.removed, 2);
    assert_eq!(summary_after_del_cue.added_or_updated, 1);
    let remain = db.get_all_tracks().unwrap();
    assert_eq!(remain.len(), 1);
    assert!(remain[0].cue_sheet_path.is_none());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_cue_timestamps_clamped_and_out_of_bounds_tracks_filtered() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("rondo_cue_clamp_{nanos}"));
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let db = LibraryDatabase::new(":memory:").unwrap();
    let wav_path = tmp_dir.join("FiveSec.wav");
    write_wav_with_duration_secs(&wav_path, 5);

    // Track 01: 0s~3s (合法)
    // Track 02: 3s~10s (超出 5s 尾部 -> end_ms 应钳制到 5000ms)
    // Track 03: 10s~EOF (起点 >= 5s -> 应被过滤)
    std::fs::write(
        tmp_dir.join("FiveSec.cue"),
        "TITLE \"Short\"\nPERFORMER \"Tester\"\nFILE \"FiveSec.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"Valid 1\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Clamped 2\"\n    INDEX 01 00:03:00\n  TRACK 03 AUDIO\n    TITLE \"Out Of Bounds 3\"\n    INDEX 01 00:10:00\n",
    )
    .unwrap();

    let count = scan_directory(&tmp_dir, &db);
    assert_eq!(count, 2);
    let tracks = db.get_tracks_by_cue_sheet(&tmp_dir.join("FiveSec.cue").to_string_lossy()).unwrap();
    assert_eq!(tracks.len(), 2);
    assert_eq!(tracks[0].cue_start_ms, Some(0));
    assert_eq!(tracks[0].cue_end_ms, Some(3000));
    assert_eq!(tracks[0].duration_ms, 3000);
    assert_eq!(tracks[1].cue_start_ms, Some(3000));
    assert_eq!(tracks[1].cue_end_ms, Some(5000));
    assert_eq!(tracks[1].duration_ms, 2000);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}
