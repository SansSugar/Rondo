use std::path::Path;
use std::sync::Arc;
use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags, Result as SqlResult, TransactionBehavior};

use super::{LibraryDatabase, SCHEMA_VERSION};

impl LibraryDatabase {
    /// 打开或初始化 SQLite 数据库（启用 WAL、内存映射与 `user_version` 版本化一次性迁移），并建立读写分离通道。
    pub fn new<P: AsRef<Path>>(db_path: P) -> SqlResult<Self> {
        let path = db_path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(parent);
            }
        }

        let mut conn = Connection::open(path)?;
        conn.execute_batch(
            r#"
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA cache_size = -16384;
            PRAGMA temp_store = MEMORY;
            PRAGMA mmap_size = 67108864;
            "#,
        )?;

        let current_ver: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if current_ver < SCHEMA_VERSION {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(
                r#"
                CREATE TABLE IF NOT EXISTS tracks (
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
                    updated_at INTEGER NOT NULL,
                    UNIQUE(file_path, cue_index)
                );

                CREATE TABLE IF NOT EXISTS favorites (
                    track_id INTEGER PRIMARY KEY,
                    added_at INTEGER NOT NULL,
                    FOREIGN KEY(track_id) REFERENCES tracks(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS playlists (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL UNIQUE,
                    path TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS playlist_tracks (
                    playlist_id INTEGER NOT NULL,
                    track_id INTEGER NOT NULL,
                    position INTEGER NOT NULL,
                    PRIMARY KEY (playlist_id, track_id),
                    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
                    FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS monitored_folders (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    path TEXT NOT NULL UNIQUE,
                    is_monitored INTEGER NOT NULL DEFAULT 1,
                    last_scanned_at INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS track_waveforms (
                    track_id INTEGER PRIMARY KEY,
                    peaks_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    FOREIGN KEY(track_id) REFERENCES tracks(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS play_history (
                    track_id INTEGER PRIMARY KEY,
                    play_count INTEGER NOT NULL DEFAULT 1,
                    last_played_at INTEGER NOT NULL,
                    first_played_at INTEGER NOT NULL,
                    FOREIGN KEY(track_id) REFERENCES tracks(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS track_media_bindings (
                    track_id INTEGER PRIMARY KEY,
                    lyric_path TEXT,
                    cover_path TEXT,
                    updated_at INTEGER NOT NULL,
                    FOREIGN KEY(track_id) REFERENCES tracks(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS track_cover_cache (
                    track_id INTEGER PRIMARY KEY,
                    source_sig TEXT NOT NULL,
                    cover_hash TEXT,
                    updated_at INTEGER NOT NULL,
                    FOREIGN KEY(track_id) REFERENCES tracks(id) ON DELETE CASCADE
                );

                -- 必须在构建唯一表达式索引前完成历史去重与 NULL 归一化，避免触发约束冲突
                DELETE FROM tracks WHERE id NOT IN (
                    SELECT MIN(id) FROM tracks
                    GROUP BY LOWER(REPLACE(file_path, '/', '\')), COALESCE(cue_index, 0)
                );

                UPDATE tracks SET cue_index = 0 WHERE cue_index IS NULL;

                UPDATE play_history SET last_played_at = last_played_at * 1000 WHERE last_played_at < 1000000000000;
                UPDATE play_history SET first_played_at = first_played_at * 1000 WHERE first_played_at < 1000000000000;

                CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
                CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
                CREATE INDEX IF NOT EXISTS idx_tracks_file_path ON tracks(file_path);
                CREATE INDEX IF NOT EXISTS idx_tracks_cue_sheet ON tracks(cue_sheet_path);
                CREATE INDEX IF NOT EXISTS idx_play_history_last_played ON play_history(last_played_at DESC);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_unique_file_cue ON tracks(file_path, cue_index);
                CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_norm_path_cue
                    ON tracks(LOWER(REPLACE(file_path, '/', '\')), COALESCE(cue_index, 0));
                CREATE INDEX IF NOT EXISTS idx_tracks_norm_cue_sheet
                    ON tracks(LOWER(REPLACE(COALESCE(cue_sheet_path, ''), '/', '\')));
                CREATE INDEX IF NOT EXISTS idx_tracks_default_sort
                    ON tracks(artist COLLATE NOCASE, album COLLATE NOCASE, track_number, title COLLATE NOCASE);
                CREATE INDEX IF NOT EXISTS idx_track_cover_cache_hash ON track_cover_cache(cover_hash);
                "#,
            )?;
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            tx.commit()?;
        }

        let path_str = path.to_string_lossy();
        let is_memory = path_str == ":memory:" || path_str.starts_with("file::memory:");
        let conn = Arc::new(Mutex::new(conn));
        let read_conn = if is_memory {
            // SQLite 每个 :memory: 连接相互独立，内存库必须复用同一连接句柄
            Arc::clone(&conn)
        } else {
            let rconn = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            rconn.execute_batch(
                r#"
                PRAGMA busy_timeout = 5000;
                PRAGMA query_only = ON;
                PRAGMA cache_size = -8192;
                PRAGMA temp_store = MEMORY;
                PRAGMA mmap_size = 67108864;
                "#,
            )?;
            Arc::new(Mutex::new(rconn))
        };

        Ok(Self { conn, read_conn })
    }
}
