use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OpenFlags, Result as SqlResult, Transaction, TransactionBehavior};

use crate::library::fs_utils::normalize_path_key;

use super::{LibraryDatabase, SCHEMA_VERSION};

fn table_has_column(tx: &Transaction<'_>, table: &str, column: &str) -> SqlResult<bool> {
    let mut stmt = tx.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name.eq_ignore_ascii_case(column) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_column(tx: &Transaction<'_>, table: &str, column: &str, col_type: &str) -> SqlResult<()> {
    if !table_has_column(tx, table, column)? {
        tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {col_type};"))?;
    }
    Ok(())
}

/// 迁移至 v3：补齐 Unicode 归一化路径列与 CUE 文件 stat 列，回填历史记录并基于完整 Unicode 小写键去重后构建索引。
fn migrate_to_v3(tx: &Transaction<'_>) -> SqlResult<()> {
    ensure_column(tx, "tracks", "norm_file_path", "TEXT")?;
    ensure_column(tx, "tracks", "norm_cue_sheet_path", "TEXT")?;
    ensure_column(tx, "tracks", "cue_file_size", "INTEGER")?;
    ensure_column(tx, "tracks", "cue_mtime", "INTEGER")?;

    let rows: Vec<(i64, String, Option<String>, Option<u32>)> = {
        let mut stmt = tx.prepare(
            "SELECT id, file_path, cue_sheet_path, cue_index FROM tracks ORDER BY id ASC",
        )?;
        let mapped = stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?;
        let mut out = Vec::new();
        for item in mapped {
            out.push(item?);
        }
        out
    };

    let mut seen_keys: HashSet<(String, u32)> = HashSet::with_capacity(rows.len());
    let mut dup_ids: Vec<i64> = Vec::new();
    let mut updates: Vec<(i64, String, Option<String>, u32)> = Vec::with_capacity(rows.len());

    for (id, file_path, cue_sheet_path, cue_index_opt) in rows {
        let cue_idx = cue_index_opt.unwrap_or(0);
        let norm_file = normalize_path_key(&file_path);
        let norm_cue = cue_sheet_path.as_deref().map(normalize_path_key);
        if seen_keys.insert((norm_file.clone(), cue_idx)) {
            updates.push((id, norm_file, norm_cue, cue_idx));
        } else {
            dup_ids.push(id);
        }
    }

    if !dup_ids.is_empty() {
        let mut del_stmt = tx.prepare("DELETE FROM tracks WHERE id = ?1")?;
        for id in dup_ids {
            del_stmt.execute(params![id])?;
        }
    }

    {
        let mut upd_stmt = tx.prepare(
            "UPDATE tracks SET norm_file_path = ?1, norm_cue_sheet_path = ?2, cue_index = ?3 WHERE id = ?4",
        )?;
        for (id, norm_file, norm_cue, cue_idx) in updates {
            upd_stmt.execute(params![norm_file, norm_cue, cue_idx, id])?;
        }
    }

    tx.execute_batch(
        r#"
        DROP INDEX IF EXISTS idx_tracks_norm_path_cue;
        DROP INDEX IF EXISTS idx_tracks_norm_cue_sheet;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_v3_norm_path_cue
            ON tracks(norm_file_path, cue_index);
        CREATE INDEX IF NOT EXISTS idx_tracks_v3_norm_cue_sheet
            ON tracks(norm_cue_sheet_path);
        "#,
    )?;

    Ok(())
}

/// 迁移至 v4：新增人声活跃概率曲线缓存表。
fn migrate_to_v4(tx: &Transaction<'_>) -> SqlResult<()> {
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS track_vocal_curves (
            track_id INTEGER PRIMARY KEY,
            frame_ms INTEGER NOT NULL,
            probs_u8 BLOB NOT NULL,
            updated_at INTEGER NOT NULL,
            FOREIGN KEY(track_id) REFERENCES tracks(id) ON DELETE CASCADE
        );
        "#,
    )?;
    Ok(())
}

/// 迁移至 v5：扩展 40ms 双通道人声曲线表（新增抗颤音音节通量 `flux_u8` 列并清空旧版 80ms 单通道缓存）。
fn migrate_to_v5(tx: &Transaction<'_>) -> SqlResult<()> {
    ensure_column(tx, "track_vocal_curves", "flux_u8", "BLOB")?;
    tx.execute("DELETE FROM track_vocal_curves", [])?;
    Ok(())
}

/// 迁移至 v6：人声模型升级至 v3 2D-CRNN，清空旧版 v2 曲线缓存以触发重新分析。
fn migrate_to_v6(tx: &Transaction<'_>) -> SqlResult<()> {
    tx.execute("DELETE FROM track_vocal_curves", [])?;
    Ok(())
}

impl LibraryDatabase {
    /// 打开或初始化 SQLite 数据库（启用 WAL、内存映射与 `user_version` 版本化一次性迁移），并建立 1 写 1 读分离通道。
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
            if current_ver < 2 {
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
                        norm_file_path TEXT,
                        norm_cue_sheet_path TEXT,
                        cue_file_size INTEGER,
                        cue_mtime INTEGER,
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

                    UPDATE tracks SET cue_index = 0 WHERE cue_index IS NULL;

                    UPDATE play_history SET last_played_at = last_played_at * 1000 WHERE last_played_at < 1000000000000;
                    UPDATE play_history SET first_played_at = first_played_at * 1000 WHERE first_played_at < 1000000000000;

                    CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
                    CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
                    CREATE INDEX IF NOT EXISTS idx_tracks_file_path ON tracks(file_path);
                    CREATE INDEX IF NOT EXISTS idx_tracks_cue_sheet ON tracks(cue_sheet_path);
                    CREATE INDEX IF NOT EXISTS idx_play_history_last_played ON play_history(last_played_at DESC);
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_unique_file_cue ON tracks(file_path, cue_index);
                    CREATE INDEX IF NOT EXISTS idx_tracks_default_sort
                        ON tracks(artist COLLATE NOCASE, album COLLATE NOCASE, track_number, title COLLATE NOCASE);
                    CREATE INDEX IF NOT EXISTS idx_track_cover_cache_hash ON track_cover_cache(cover_hash);
                    "#,
                )?;
            }

            if current_ver < 3 {
                migrate_to_v3(&tx)?;
            }

            if current_ver < 4 {
                migrate_to_v4(&tx)?;
            }

            if current_ver < 5 {
                migrate_to_v5(&tx)?;
            }

            if current_ver < 6 {
                migrate_to_v6(&tx)?;
            }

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
