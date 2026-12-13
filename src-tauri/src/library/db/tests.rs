use std::time::{SystemTime, UNIX_EPOCH};
use rusqlite::Connection;

use crate::library::models::Track;
use super::{LibraryDatabase, SCHEMA_VERSION};

#[test]
fn test_database_crud() {
    let db = LibraryDatabase::new(":memory:").expect("应能创建内存数据库");

    let track = Track {
        id: 0,
        file_path: "C:/music/test.flac".to_string(),
        title: "晴天".to_string(),
        artist: "周杰伦".to_string(),
        album: "叶惠美".to_string(),
        genre: Some("Pop".to_string()),
        year: Some(2003),
        track_number: Some(3),
        duration_ms: 269000,
        bitrate: Some(890),
        sample_rate: Some(44100),
        channels: Some(2),
        bit_depth: Some(16),
        format: "FLAC".to_string(),
        file_size: 30_000_000,
        mtime: 1600000000,
        cue_sheet_path: None,
        cue_index: None,
        cue_start_ms: None,
        cue_end_ms: None,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    };

    let id = db.upsert_track(&track).expect("应成功插入");
    assert!(id > 0);

    let tracks = db.get_all_tracks().expect("应成功读取");
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0].title, "晴天");
    assert_eq!(tracks[0].is_favorite, false);

    let fav = db.toggle_favorite(tracks[0].id).expect("应成功切换收藏");
    assert_eq!(fav, true);

    let tracks_after = db.get_all_tracks().expect("应成功读取");
    assert_eq!(tracks_after[0].is_favorite, true);

    let pl_id = db.create_playlist("我的喜爱", None).expect("应创建歌单");
    db.add_track_to_playlist(pl_id, tracks[0].id).expect("应添加至歌单");

    let pls = db.get_playlists().expect("应读取歌单");
    assert_eq!(pls.len(), 1);
    assert_eq!(pls[0].track_count, 1);

    let pl_tracks = db.get_playlist_tracks(pl_id).expect("应获取歌单歌曲");
    assert_eq!(pl_tracks.len(), 1);
    assert_eq!(pl_tracks[0].id, tracks[0].id);

    db.rename_playlist(pl_id, "周杰伦精选").expect("应成功重命名歌单");
    let pls_renamed = db.get_playlists().expect("应读取重命名后的歌单");
    assert_eq!(pls_renamed[0].name, "周杰伦精选");

    let track2 = Track {
        id: 0,
        file_path: "C:/music/test2.flac".to_string(),
        title: "七里香".to_string(),
        artist: "周杰伦".to_string(),
        album: "七里香".to_string(),
        genre: None,
        year: Some(2004),
        track_number: Some(1),
        duration_ms: 300000,
        bitrate: None,
        sample_rate: None,
        channels: None,
        bit_depth: None,
        format: "FLAC".to_string(),
        file_size: 25_000_000,
        mtime: 1600000000,
        cue_sheet_path: None,
        cue_index: Some(0),
        cue_start_ms: None,
        cue_end_ms: None,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    };
    let id2 = db.upsert_track(&track2).expect("应成功插入 track2");
    let added_count = db.add_tracks_to_playlist(pl_id, &[id2]).expect("应成功批量添加");
    assert_eq!(added_count, 1);

    let pl_tracks2 = db.get_playlist_tracks(pl_id).expect("应获取歌单所有2首歌曲");
    assert_eq!(pl_tracks2.len(), 2);
    assert_eq!(pl_tracks2[0].id, tracks[0].id);
    assert_eq!(pl_tracks2[1].id, id2);

    db.reorder_playlist_tracks(pl_id, &[id2, tracks[0].id]).expect("应成功重排");
    let pl_tracks_reordered = db.get_playlist_tracks(pl_id).expect("应获取重排后的歌曲");
    assert_eq!(pl_tracks_reordered[0].id, id2);
    assert_eq!(pl_tracks_reordered[1].id, tracks[0].id);

    db.batch_set_favorites(&[id2], true).expect("应成功批量添加收藏");
    let tracks_fav = db.get_all_tracks().expect("应成功读取");
    let track2_fav = tracks_fav.iter().find(|t| t.id == id2).unwrap();
    assert_eq!(track2_fav.is_favorite, true);

    db.batch_set_favorites(&[tracks[0].id, id2], false).expect("应成功批量取消收藏");
    let tracks_unfav = db.get_all_tracks().expect("应成功读取");
    assert!(tracks_unfav.iter().all(|t| !t.is_favorite));

    db.add_tracks_to_playlist(pl_id, &[id2]).expect("应成功重新添加");
    assert_eq!(db.get_playlist_tracks(pl_id).unwrap().len(), 2);
    let removed_count = db.remove_tracks_from_playlist(pl_id, &[id2]).expect("应成功批量移除");
    assert_eq!(removed_count, 1);
    assert_eq!(db.get_playlist_tracks(pl_id).unwrap().len(), 1);

    db.remove_track_from_playlist(pl_id, tracks[0].id).expect("应成功移除单曲");
    assert_eq!(db.get_playlist_tracks(pl_id).unwrap().len(), 0);

    let (deleted_name, _) = db.delete_playlist(pl_id).expect("应成功删除歌单");
    assert_eq!(deleted_name, "周杰伦精选");
    assert_eq!(db.get_playlists().unwrap().len(), 0);
    assert_eq!(db.get_playlist_tracks(pl_id).unwrap().len(), 0);
}

#[test]
fn test_get_track_by_file_path_case_insensitive() {
    let db = LibraryDatabase::new(":memory:").expect("内存数据库初始化失败");
    let track = Track {
        id: 0,
        file_path: "D:\\Music\\Lossless\\Track01.FLAC".to_string(),
        title: "Track 01".to_string(),
        artist: "Tester".to_string(),
        album: "Test Album".to_string(),
        genre: None,
        year: None,
        track_number: Some(1),
        duration_ms: 180_000,
        bitrate: None,
        sample_rate: Some(44100),
        channels: Some(2),
        bit_depth: Some(16),
        format: "FLAC".to_string(),
        file_size: 1024,
        mtime: 100,
        cue_sheet_path: None,
        cue_index: Some(0),
        cue_start_ms: None,
        cue_end_ms: None,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    };
    let id = db.upsert_track(&track).expect("upsert failed");
    db.toggle_favorite(id).expect("favorite failed");

    let found = db
        .get_track_by_file_path("d:\\music\\lossless\\track01.flac")
        .expect("query failed")
        .expect("should match case-insensitively");
    assert_eq!(found.id, id);
    assert!(found.is_favorite);
}

#[test]
fn test_play_history_crud() {
    let db = LibraryDatabase::new(":memory:").expect("内存数据库初始化失败");
    let make_track = |path: &str, title: &str| Track {
        id: 0,
        file_path: path.to_string(),
        title: title.to_string(),
        artist: "Tester".to_string(),
        album: "Test Album".to_string(),
        genre: None,
        year: None,
        track_number: Some(1),
        duration_ms: 180_000,
        bitrate: None,
        sample_rate: Some(44100),
        channels: Some(2),
        bit_depth: Some(16),
        format: "FLAC".to_string(),
        file_size: 1024,
        mtime: 100,
        cue_sheet_path: None,
        cue_index: Some(0),
        cue_start_ms: None,
        cue_end_ms: None,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    };

    let id1 = db.upsert_track(&make_track("C:/m/1.flac", "Song 1")).unwrap();
    let id2 = db.upsert_track(&make_track("C:/m/2.flac", "Song 2")).unwrap();
    let id3 = db.upsert_track(&make_track("C:/m/3.flac", "Song 3")).unwrap();

    // 验证 A -> B -> C -> A 去重置顶：列表长度保持 3 且顺序严格为 [A, C, B]
    db.record_track_play(id1).expect("record id1 failed");
    db.record_track_play(id2).expect("record id2 failed");
    db.record_track_play(id3).expect("record id3 failed");
    db.record_track_play(id1).expect("record id1 again failed");

    let recents = db.get_recent_tracks(50).expect("query recents failed");
    assert_eq!(recents.len(), 3);
    assert_eq!(recents[0].track.id, id1);
    assert_eq!(recents[0].play_count, 2);
    assert_eq!(recents[1].track.id, id3);
    assert_eq!(recents[2].track.id, id2);

    let removed = db.remove_recent_tracks(&[id1]).expect("remove recent failed");
    assert_eq!(removed, 1);
    let recents_after = db.get_recent_tracks(50).unwrap();
    assert_eq!(recents_after.len(), 2);
    assert_eq!(recents_after[0].track.id, id3);
    assert_eq!(recents_after[1].track.id, id2);

    db.clear_recent_tracks().expect("clear recents failed");
    assert!(db.get_recent_tracks(50).unwrap().is_empty());
}

#[test]
fn test_track_media_bindings_crud_and_cascade() {
    let db = LibraryDatabase::new(":memory:").expect("内存数据库初始化失败");
    let track = Track {
        id: 0,
        file_path: "D:/Music/demo.flac".to_string(),
        title: "Demo".to_string(),
        artist: "Artist".to_string(),
        album: "Album".to_string(),
        genre: None,
        year: None,
        track_number: Some(1),
        duration_ms: 120_000,
        bitrate: None,
        sample_rate: None,
        channels: None,
        bit_depth: None,
        format: "FLAC".to_string(),
        file_size: 1024,
        mtime: 100,
        cue_sheet_path: None,
        cue_index: Some(0),
        cue_start_ms: None,
        cue_end_ms: None,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    };
    let tid = db.upsert_track(&track).expect("upsert failed");
    assert!(db.get_track_media_binding(tid).unwrap().is_none());

    db.set_track_lyric_binding(tid, "D:/Lyrics/demo.lrc")
        .expect("set lyric binding failed");
    assert_eq!(
        db.get_track_media_binding(tid).unwrap(),
        Some((Some("D:/Lyrics/demo.lrc".to_string()), None))
    );

    db.set_track_cover_binding(tid, "D:/Covers/demo.png")
        .expect("set cover binding failed");
    assert_eq!(
        db.get_track_media_binding(tid).unwrap(),
        Some((
            Some("D:/Lyrics/demo.lrc".to_string()),
            Some("D:/Covers/demo.png".to_string()),
        ))
    );

    db.set_track_lyric_binding(tid, "D:/Music/demo.lrc")
        .expect("update lyric binding failed");
    assert_eq!(
        db.get_track_media_binding(tid).unwrap(),
        Some((
            Some("D:/Music/demo.lrc".to_string()),
            Some("D:/Covers/demo.png".to_string()),
        ))
    );

    db.delete_tracks_by_ids(&[tid]).expect("delete track failed");
    assert!(db.get_track_media_binding(tid).unwrap().is_none());
}

#[test]
fn test_legacy_null_cue_index_migration_and_dedup() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("rondo_db_mig_{nanos}"));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("legacy.db");

    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE tracks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_path TEXT NOT NULL,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                album TEXT NOT NULL,
                genre TEXT,
                year INTEGER,
                track_number INTEGER,
                duration_ms INTEGER NOT NULL,
                bitrate INTEGER,
                sample_rate INTEGER,
                channels INTEGER,
                bit_depth INTEGER,
                format TEXT NOT NULL,
                file_size INTEGER NOT NULL,
                mtime INTEGER NOT NULL,
                cue_sheet_path TEXT,
                cue_index INTEGER,
                cue_start_ms INTEGER,
                cue_end_ms INTEGER,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            INSERT INTO tracks (file_path, title, artist, album, duration_ms, format, file_size, mtime, cue_index, created_at, updated_at)
            VALUES
                ('D:\Music\A.flac', 'A1', 'Art', 'Alb', 1000, 'FLAC', 10, 1, NULL, 1, 1),
                ('d:/music/a.flac', 'A2', 'Art', 'Alb', 1000, 'FLAC', 10, 1, NULL, 2, 2);
            "#,
        )
        .unwrap();
    }

    let db = LibraryDatabase::new(&db_path).expect("旧库迁移不应触发 UNIQUE 冲突");
    let tracks = db.get_all_tracks().unwrap();
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0].cue_index, Some(0));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_upsert_track_returns_real_id_across_case_and_slash() {
    let db = LibraryDatabase::new(":memory:").unwrap();
    let mut t = Track {
        id: 0,
        file_path: "D:\\Music\\Song.flac".to_string(),
        title: "First".to_string(),
        artist: "Art".to_string(),
        album: "Alb".to_string(),
        genre: None,
        year: None,
        track_number: Some(1),
        duration_ms: 1000,
        bitrate: None,
        sample_rate: None,
        channels: None,
        bit_depth: None,
        format: "FLAC".to_string(),
        file_size: 100,
        mtime: 10,
        cue_sheet_path: None,
        cue_index: Some(0),
        cue_start_ms: None,
        cue_end_ms: None,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    };
    let id1 = db.upsert_track(&t).unwrap();

    let mut other = t.clone();
    other.file_path = "D:\\Music\\Other.flac".to_string();
    let id_other = db.upsert_track(&other).unwrap();
    assert_ne!(id1, id_other);

    // 大小写与斜杠变化再更新首曲，必须返回原 id1 而不是 last_insert_rowid() 的 id_other
    t.file_path = "d:/music/song.flac".to_string();
    t.title = "Updated".to_string();
    let id1_again = db.upsert_track(&t).unwrap();
    assert_eq!(id1_again, id1);
    assert_eq!(db.get_all_tracks().unwrap().len(), 2);
}

#[test]
fn test_remove_monitored_folder_escapes_sql_wildcards_and_clean_missing_cue() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("rondo_db_wild_{nanos}"));
    let dir_underscore = tmp_dir.join("Music_1");
    let dir_alpha = tmp_dir.join("MusicA1");
    let dir_percent = tmp_dir.join("Music%1");
    std::fs::create_dir_all(&dir_underscore).unwrap();
    std::fs::create_dir_all(&dir_alpha).unwrap();
    std::fs::create_dir_all(&dir_percent).unwrap();

    let db = LibraryDatabase::new(":memory:").unwrap();
    let fid_u = db
        .add_monitored_folder(&dir_underscore.to_string_lossy())
        .unwrap();
    let fid_u_dup = db
        .add_monitored_folder(&format!("{}\\", dir_underscore.to_string_lossy()))
        .unwrap();
    assert_eq!(fid_u, fid_u_dup);

    let make = |p: std::path::PathBuf, cue: Option<std::path::PathBuf>, idx: u32| Track {
        id: 0,
        file_path: p.to_string_lossy().to_string(),
        title: "T".to_string(),
        artist: "A".to_string(),
        album: "Al".to_string(),
        genre: None,
        year: None,
        track_number: Some(1),
        duration_ms: 1000,
        bitrate: None,
        sample_rate: None,
        channels: None,
        bit_depth: None,
        format: "FLAC".to_string(),
        file_size: 10,
        mtime: 1,
        cue_sheet_path: cue.map(|c| c.to_string_lossy().to_string()),
        cue_index: Some(idx),
        cue_start_ms: None,
        cue_end_ms: None,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    };

    let f_alpha = dir_alpha.join("keep.flac");
    let f_percent = dir_percent.join("keep.flac");
    let f_u = dir_underscore.join("del.flac");
    std::fs::write(&f_alpha, b"1").unwrap();
    std::fs::write(&f_percent, b"2").unwrap();
    std::fs::write(&f_u, b"3").unwrap();

    db.upsert_track(&make(f_u, None, 0)).unwrap();
    db.upsert_track(&make(f_alpha.clone(), None, 0)).unwrap();
    db.upsert_track(&make(f_percent.clone(), None, 0)).unwrap();

    db.remove_monitored_folder(fid_u).unwrap();
    let remain = db.get_all_tracks().unwrap();
    assert_eq!(remain.len(), 2);

    // 添加一条音频存在但 .cue 已缺失的分轨记录，验证 clean_missing_tracks 能准确清除
    let missing_cue = dir_alpha.join("gone.cue");
    db.upsert_track(&make(f_alpha, Some(missing_cue), 1))
        .unwrap();
    assert_eq!(db.get_all_tracks().unwrap().len(), 3);
    let cleaned = db.clean_missing_tracks().unwrap();
    assert_eq!(cleaned, 1);
    assert_eq!(db.get_all_tracks().unwrap().len(), 2);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_expression_indexes_query_plan_and_read_write_split() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("rondo_db_idx_{nanos}"));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("library.db");

    {
        let db = LibraryDatabase::new(&db_path).expect("初始化真实文件库失败");
        let track = Track {
            id: 0,
            file_path: "D:\\Music\\Album\\Track01.flac".to_string(),
            title: "Track 01".to_string(),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            genre: None,
            year: Some(2024),
            track_number: Some(1),
            duration_ms: 200_000,
            bitrate: None,
            sample_rate: Some(44100),
            channels: Some(2),
            bit_depth: Some(16),
            format: "FLAC".to_string(),
            file_size: 12345,
            mtime: 999,
            cue_sheet_path: Some("D:\\Music\\Album\\Album.cue".to_string()),
            cue_index: Some(1),
            cue_start_ms: Some(0),
            cue_end_ms: Some(200_000),
            is_favorite: false,
            favorite_added_at: None,
            created_at: 0,
            updated_at: 0,
        };
        let tid = db.upsert_track(&track).expect("写入曲目失败");

        // 验证读写分离：写入后经只读连接立即可见
        let fetched = db
            .get_track_by_id(tid)
            .expect("只读连接查询失败")
            .expect("写入后应立即可见");
        assert_eq!(fetched.title, "Track 01");
        assert!(db.has_track_path("d:/music/album/track01.flac").unwrap());
        assert!(db.has_track_path("d:/music/album/album.cue").unwrap());
        assert_eq!(
            db.get_tracks_by_cue_sheet("d:/music/album/album.cue")
                .unwrap()
                .len(),
            1
        );

        // 验证 cover_cache 映射表 CRUD
        assert!(db.get_track_cover_cache(tid).unwrap().is_none());
        db.set_track_cover_cache(tid, "embedded|12345|999", Some("0123456789abcdef"))
            .unwrap();
        assert_eq!(
            db.get_track_cover_cache(tid).unwrap(),
            Some((
                "embedded|12345|999".to_string(),
                Some("0123456789abcdef".to_string())
            ))
        );
        assert_eq!(
            db.find_any_track_id_by_cover_hash("0123456789abcdef").unwrap(),
            Some(tid)
        );
        db.delete_track_cover_cache(tid).unwrap();
        assert!(db.get_track_cover_cache(tid).unwrap().is_none());

        // 验证 EXPLAIN QUERY PLAN 命中表达式索引与默认排序覆盖索引
        let explain = |sql: &str| -> String {
            let conn = db.read_conn.lock();
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(3))
                .unwrap()
                .filter_map(|r| r.ok())
                .collect::<Vec<_>>();
            rows.join(" | ")
        };

        let plan_upsert = explain(
            "SELECT id FROM tracks WHERE norm_file_path = 'd:/x.flac' AND cue_index = 0 LIMIT 1",
        );
        assert!(
            plan_upsert.contains("idx_tracks_v3_norm_path_cue"),
            "upsert 查询应命中 idx_tracks_v3_norm_path_cue，实际计划: {plan_upsert}"
        );

        let plan_has_file = explain(
            "SELECT 1 FROM tracks WHERE norm_file_path = 'd:/x.flac' LIMIT 1",
        );
        assert!(
            plan_has_file.contains("idx_tracks_v3_norm_path_cue"),
            "has_track_path 文件探测应命中 idx_tracks_v3_norm_path_cue，实际计划: {plan_has_file}"
        );

        let plan_cue = explain(
            "SELECT id FROM tracks WHERE norm_cue_sheet_path = 'd:/a.cue'",
        );
        assert!(
            plan_cue.contains("idx_tracks_v3_norm_cue_sheet"),
            "CUE 查询应命中 idx_tracks_v3_norm_cue_sheet，实际计划: {plan_cue}"
        );

        let plan_all = explain(
            "SELECT t.id FROM tracks t LEFT JOIN favorites f ON t.id = f.track_id ORDER BY t.artist COLLATE NOCASE, t.album COLLATE NOCASE, t.track_number, t.title COLLATE NOCASE",
        );
        assert!(
            plan_all.contains("idx_tracks_default_sort") && !plan_all.contains("TEMP B-TREE"),
            "get_all_tracks 应使用 idx_tracks_default_sort 避免临时排序，实际计划: {plan_all}"
        );

        let ver: i32 = db
            .read_conn
            .lock()
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, SCHEMA_VERSION);
    }

    // 二次打开应直接跳过迁移且保留全部数据
    let db2 = LibraryDatabase::new(&db_path).expect("二次打开失败");
    assert_eq!(db2.get_all_tracks().unwrap().len(), 1);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn test_unicode_monitored_folder_removal_nested_protection_and_cache_invalidation() {
    let db = LibraryDatabase::new(":memory:").unwrap();

    let fid_unicode = db.add_monitored_folder(r"D:\Музыка\Été").unwrap();
    let fid_unicode_dup = db.add_monitored_folder(r"d:/музыка/été/").unwrap();
    assert_eq!(fid_unicode, fid_unicode_dup);

    let fid_parent = db.add_monitored_folder(r"D:\Music").unwrap();
    let fid_child = db.add_monitored_folder(r"D:\Music\Lossless").unwrap();

    let make = |path: &str, size: u64, mtime: u64, start: Option<u32>, end: Option<u32>| Track {
        id: 0,
        file_path: path.to_string(),
        title: "T".to_string(),
        artist: "A".to_string(),
        album: "Al".to_string(),
        genre: None,
        year: None,
        track_number: Some(1),
        duration_ms: 1000,
        bitrate: None,
        sample_rate: None,
        channels: None,
        bit_depth: None,
        format: "FLAC".to_string(),
        file_size: size,
        mtime,
        cue_sheet_path: None,
        cue_index: Some(0),
        cue_start_ms: start,
        cue_end_ms: end,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    };

    let t_unicode = make(r"D:\МУЗЫКА\ÉTÉ\Track.flac", 100, 10, None, None);
    let t_parent = make(r"D:\Music\Root.flac", 200, 20, None, None);
    let t_child = make(r"D:\Music\Lossless\HiRes.flac", 300, 30, None, None);

    let id_unicode = db.upsert_track(&t_unicode).unwrap();
    let id_parent = db.upsert_track(&t_parent).unwrap();
    let id_child = db.upsert_track(&t_child).unwrap();

    // 验证非 ASCII 大写路径移除可正确清理其下曲目
    assert!(db.has_track_path(r"d:/музыка/été/track.flac").unwrap());
    db.remove_monitored_folder(fid_unicode).unwrap();
    assert!(db.get_track_by_id(id_unicode).unwrap().is_none());

    // 验证嵌套监控目录：移除父目录时，仍被子监控目录覆盖的曲目必须保留
    db.remove_monitored_folder(fid_parent).unwrap();
    assert!(db.get_track_by_id(id_parent).unwrap().is_none());
    assert!(db.get_track_by_id(id_child).unwrap().is_some());

    // 验证音频变更触发波形与封面缓存同步失效
    db.save_track_waveform(id_child, &[0.2, 0.8, 0.5]).unwrap();
    db.set_track_cover_cache(id_child, "embedded|300|30", Some("0123456789abcdef"))
        .unwrap();
    assert!(db.get_track_waveform(id_child).unwrap().is_some());
    assert!(db.get_track_cover_cache(id_child).unwrap().is_some());

    // 元数据不变时保留缓存
    db.upsert_track(&t_child).unwrap();
    assert!(db.get_track_waveform(id_child).unwrap().is_some());
    assert!(db.get_track_cover_cache(id_child).unwrap().is_some());

    // 文件大小或修改时间变化时，旧波形与封面缓存立即清除
    let mut t_child_modified = t_child;
    t_child_modified.mtime = 99;
    db.upsert_track(&t_child_modified).unwrap();
    assert!(db.get_track_waveform(id_child).unwrap().is_none());
    assert!(db.get_track_cover_cache(id_child).unwrap().is_none());

    let _ = fid_child;
}
