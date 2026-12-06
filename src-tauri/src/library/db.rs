use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Result as SqlResult, TransactionBehavior};

use crate::library::models::{MonitoredFolder, Playlist, RecentTrack, Track};

const SCHEMA_VERSION: i32 = 2;

/// 便携化 SQLite3 曲库访问层（对应 `./data/library.db`），采用 WAL 单写多读分离（内存库复用同一连接）。
pub struct LibraryDatabase {
    conn: Arc<Mutex<Connection>>,
    read_conn: Arc<Mutex<Connection>>,
}

fn current_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn current_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// 剥离 Windows 扩展路径前缀并裁剪目录末尾多余分隔符（保留盘符或根目录）。
pub(crate) fn normalize_path_for_storage(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        trimmed.to_string()
    };

    let mut out = stripped;
    while out.len() > 1 && (out.ends_with('/') || out.ends_with('\\')) {
        let bytes = out.as_bytes();
        // 保留 Windows 盘符根目录如 C:\ 或 C:/
        if out.len() == 3 && bytes[1] == b':' {
            break;
        }
        // 保留 UNC 根前缀 \\
        if out == r"\\" {
            break;
        }
        out.pop();
    }
    out
}

fn escape_sql_like(input: &str, escape_char: char) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch == escape_char || ch == '%' || ch == '_' {
            out.push(escape_char);
        }
        out.push(ch);
    }
    out
}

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

    fn upsert_track_with_conn(conn: &Connection, track: &Track, now: u64) -> SqlResult<i64> {
        let cue_idx = track.cue_index.unwrap_or(0);
        let stored_path = normalize_path_for_storage(&track.file_path);
        let stored_cue_sheet = track
            .cue_sheet_path
            .as_deref()
            .map(normalize_path_for_storage);

        let existing_id: Option<i64> = {
            let mut stmt = conn.prepare_cached(
                r#"
                SELECT id FROM tracks
                WHERE LOWER(REPLACE(file_path, '/', '\')) = LOWER(REPLACE(?1, '/', '\'))
                  AND COALESCE(cue_index, 0) = ?2
                LIMIT 1
                "#,
            )?;
            stmt.query_row(params![stored_path, cue_idx], |row| row.get(0))
                .optional()?
        };

        if let Some(id) = existing_id {
            let mut stmt = conn.prepare_cached(
                r#"
                UPDATE tracks SET
                    file_path = ?1,
                    title = ?2,
                    artist = ?3,
                    album = ?4,
                    genre = ?5,
                    year = ?6,
                    track_number = ?7,
                    duration_ms = ?8,
                    bitrate = ?9,
                    sample_rate = ?10,
                    channels = ?11,
                    bit_depth = ?12,
                    format = ?13,
                    file_size = ?14,
                    mtime = ?15,
                    cue_sheet_path = ?16,
                    cue_index = ?17,
                    cue_start_ms = ?18,
                    cue_end_ms = ?19,
                    updated_at = ?20
                WHERE id = ?21
                "#,
            )?;
            stmt.execute(params![
                stored_path,
                track.title,
                track.artist,
                track.album,
                track.genre,
                track.year,
                track.track_number,
                track.duration_ms,
                track.bitrate,
                track.sample_rate,
                track.channels,
                track.bit_depth,
                track.format,
                track.file_size,
                track.mtime,
                stored_cue_sheet,
                cue_idx,
                track.cue_start_ms,
                track.cue_end_ms,
                now,
                id,
            ])?;
            return Ok(id);
        }

        let mut stmt = conn.prepare_cached(
            r#"
            INSERT INTO tracks (
                file_path, title, artist, album, genre, year, track_number,
                duration_ms, bitrate, sample_rate, channels, bit_depth,
                format, file_size, mtime, cue_sheet_path, cue_index,
                cue_start_ms, cue_end_ms, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)
            ON CONFLICT(file_path, cue_index) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                album = excluded.album,
                genre = excluded.genre,
                year = excluded.year,
                track_number = excluded.track_number,
                duration_ms = excluded.duration_ms,
                bitrate = excluded.bitrate,
                sample_rate = excluded.sample_rate,
                channels = excluded.channels,
                bit_depth = excluded.bit_depth,
                format = excluded.format,
                file_size = excluded.file_size,
                mtime = excluded.mtime,
                cue_sheet_path = excluded.cue_sheet_path,
                cue_start_ms = excluded.cue_start_ms,
                cue_end_ms = excluded.cue_end_ms,
                updated_at = excluded.updated_at
            RETURNING id;
            "#,
        )?;
        stmt.query_row(
            params![
                stored_path,
                track.title,
                track.artist,
                track.album,
                track.genre,
                track.year,
                track.track_number,
                track.duration_ms,
                track.bitrate,
                track.sample_rate,
                track.channels,
                track.bit_depth,
                track.format,
                track.file_size,
                track.mtime,
                stored_cue_sheet,
                cue_idx,
                track.cue_start_ms,
                track.cue_end_ms,
                now,
                now,
            ],
            |row| row.get(0),
        )
    }

    /// 按 `(file_path, cue_index)`（忽略大小写与斜杠差异）幂等插入或更新曲目，返回真实行 ID。
    pub fn upsert_track(&self, track: &Track) -> SqlResult<i64> {
        let conn = self.conn.lock();
        let now = current_timestamp();
        Self::upsert_track_with_conn(&conn, track, now)
    }

    /// 在单事务内批量幂等插入或更新曲目，返回成功处理条数。
    pub fn upsert_tracks_batch(&self, tracks: &[Track]) -> SqlResult<usize> {
        if tracks.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let now = current_timestamp();
        let mut count = 0usize;
        for track in tracks {
            Self::upsert_track_with_conn(&tx, track, now)?;
            count += 1;
        }
        tx.commit()?;
        Ok(count)
    }

    /// 获取全部曲目（附带收藏标记与收藏时间），按艺术家、专辑、音轨号、标题排序。
    pub fn get_all_tracks(&self) -> SqlResult<Vec<Track>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT 
                t.id, t.file_path, t.title, t.artist, t.album, t.genre, t.year, t.track_number,
                t.duration_ms, t.bitrate, t.sample_rate, t.channels, t.bit_depth,
                t.format, t.file_size, t.mtime, t.cue_sheet_path, t.cue_index,
                t.cue_start_ms, t.cue_end_ms, t.created_at, t.updated_at,
                CASE WHEN f.track_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite,
                f.added_at AS favorite_added_at
            FROM tracks t
            LEFT JOIN favorites f ON t.id = f.track_id
            ORDER BY t.artist COLLATE NOCASE, t.album COLLATE NOCASE, t.track_number, t.title COLLATE NOCASE;
            "#,
        )?;

        let rows = stmt.query_map([], Self::map_track_row)?;

        let mut tracks = Vec::new();
        for r in rows {
            tracks.push(r?);
        }
        Ok(tracks)
    }

    /// 按 ID 查询单首曲目（附带收藏标记与收藏时间）。
    pub fn get_track_by_id(&self, id: i64) -> SqlResult<Option<Track>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT 
                t.id, t.file_path, t.title, t.artist, t.album, t.genre, t.year, t.track_number,
                t.duration_ms, t.bitrate, t.sample_rate, t.channels, t.bit_depth,
                t.format, t.file_size, t.mtime, t.cue_sheet_path, t.cue_index,
                t.cue_start_ms, t.cue_end_ms, t.created_at, t.updated_at,
                CASE WHEN f.track_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite,
                f.added_at AS favorite_added_at
            FROM tracks t
            LEFT JOIN favorites f ON t.id = f.track_id
            WHERE t.id = ?1;
            "#,
        )?;

        let mut rows = stmt.query_map(params![id], Self::map_track_row)?;

        if let Some(res) = rows.next() {
            Ok(Some(res?))
        } else {
            Ok(None)
        }
    }

    fn map_track_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Track> {
        let is_fav_int: i32 = row.get(22)?;
        Ok(Track {
            id: row.get(0)?,
            file_path: row.get(1)?,
            title: row.get(2)?,
            artist: row.get(3)?,
            album: row.get(4)?,
            genre: row.get(5)?,
            year: row.get(6)?,
            track_number: row.get(7)?,
            duration_ms: row.get(8)?,
            bitrate: row.get(9)?,
            sample_rate: row.get(10)?,
            channels: row.get(11)?,
            bit_depth: row.get(12)?,
            format: row.get(13)?,
            file_size: row.get(14)?,
            mtime: row.get(15)?,
            cue_sheet_path: row.get(16)?,
            cue_index: row.get(17)?,
            cue_start_ms: row.get(18)?,
            cue_end_ms: row.get(19)?,
            created_at: row.get(20)?,
            updated_at: row.get(21)?,
            is_favorite: is_fav_int == 1,
            favorite_added_at: row.get(23)?,
        })
    }

    /// 按文件路径（忽略大小写与斜杠差异）查询独立音频曲目（排除 CUE 虚拟分轨）。
    pub fn get_track_by_file_path(&self, file_path: &str) -> SqlResult<Option<Track>> {
        let conn = self.read_conn.lock();
        let norm_input = normalize_path_for_storage(file_path);
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT
                t.id, t.file_path, t.title, t.artist, t.album, t.genre, t.year, t.track_number,
                t.duration_ms, t.bitrate, t.sample_rate, t.channels, t.bit_depth,
                t.format, t.file_size, t.mtime, t.cue_sheet_path, t.cue_index,
                t.cue_start_ms, t.cue_end_ms, t.created_at, t.updated_at,
                CASE WHEN f.track_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite,
                f.added_at AS favorite_added_at
            FROM tracks t
            LEFT JOIN favorites f ON t.id = f.track_id
            WHERE LOWER(REPLACE(t.file_path, '/', '\')) = LOWER(REPLACE(?1, '/', '\'))
              AND COALESCE(t.cue_index, 0) = 0
            LIMIT 1;
            "#,
        )?;

        let mut rows = stmt.query_map(params![norm_input], Self::map_track_row)?;
        if let Some(res) = rows.next() {
            Ok(Some(res?))
        } else {
            Ok(None)
        }
    }

    /// 按 `.cue` 索引路径（忽略大小写与斜杠差异）按音轨序查询全部分轨曲目。
    pub fn get_tracks_by_cue_sheet(&self, cue_sheet_path: &str) -> SqlResult<Vec<Track>> {
        let conn = self.read_conn.lock();
        let norm_input = normalize_path_for_storage(cue_sheet_path);
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT
                t.id, t.file_path, t.title, t.artist, t.album, t.genre, t.year, t.track_number,
                t.duration_ms, t.bitrate, t.sample_rate, t.channels, t.bit_depth,
                t.format, t.file_size, t.mtime, t.cue_sheet_path, t.cue_index,
                t.cue_start_ms, t.cue_end_ms, t.created_at, t.updated_at,
                CASE WHEN f.track_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite,
                f.added_at AS favorite_added_at
            FROM tracks t
            LEFT JOIN favorites f ON t.id = f.track_id
            WHERE LOWER(REPLACE(COALESCE(t.cue_sheet_path, ''), '/', '\')) = LOWER(REPLACE(?1, '/', '\'))
            ORDER BY t.cue_index ASC;
            "#,
        )?;

        let rows = stmt.query_map(params![norm_input], Self::map_track_row)?;
        let mut tracks = Vec::new();
        for r in rows {
            tracks.push(r?);
        }
        Ok(tracks)
    }

    /// 校验指定本地路径是否已登记在曲库中（独立曲目路径或 CUE 索引路径，忽略大小写与斜杠差异）。
    pub fn has_track_path(&self, file_path: &str) -> SqlResult<bool> {
        let conn = self.read_conn.lock();
        let norm_input = normalize_path_for_storage(file_path);

        // 拆分为两次独立索引探测，避免单条 OR 条件迫使 SQLite 放弃表达式索引退化为全表扫描
        let by_file: Option<i64> = {
            let mut stmt = conn.prepare_cached(
                r#"
                SELECT 1
                FROM tracks
                WHERE LOWER(REPLACE(file_path, '/', '\')) = LOWER(REPLACE(?1, '/', '\'))
                LIMIT 1
                "#,
            )?;
            stmt.query_row(params![norm_input], |row| row.get(0))
                .optional()?
        };
        if by_file.is_some() {
            return Ok(true);
        }

        let by_cue: Option<i64> = {
            let mut stmt = conn.prepare_cached(
                r#"
                SELECT 1
                FROM tracks
                WHERE LOWER(REPLACE(COALESCE(cue_sheet_path, ''), '/', '\')) = LOWER(REPLACE(?1, '/', '\'))
                LIMIT 1
                "#,
            )?;
            stmt.query_row(params![norm_input], |row| row.get(0))
                .optional()?
        };
        Ok(by_cue.is_some())
    }

    /// 切换曲目收藏状态，返回切换后的状态。
    pub fn toggle_favorite(&self, track_id: i64) -> SqlResult<bool> {
        let conn = self.conn.lock();
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM favorites WHERE track_id = ?1",
                params![track_id],
                |_| Ok(()),
            )
            .is_ok();

        if exists {
            conn.execute("DELETE FROM favorites WHERE track_id = ?1", params![track_id])?;
            Ok(false)
        } else {
            let now = current_timestamp();
            conn.execute(
                "INSERT INTO favorites (track_id, added_at) VALUES (?1, ?2)",
                params![track_id, now],
            )?;
            Ok(true)
        }
    }

    /// 在单事务内批量设置曲目收藏状态，返回受影响行数。
    pub fn batch_set_favorites(&self, track_ids: &[i64], is_favorite: bool) -> SqlResult<usize> {
        if track_ids.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let mut affected = 0;
        if is_favorite {
            let now = current_timestamp();
            let mut stmt = tx.prepare_cached("INSERT OR IGNORE INTO favorites (track_id, added_at) VALUES (?1, ?2)")?;
            for &id in track_ids {
                affected += stmt.execute(params![id, now])?;
            }
        } else {
            let mut stmt = tx.prepare_cached("DELETE FROM favorites WHERE track_id = ?1")?;
            for &id in track_ids {
                affected += stmt.execute(params![id])?;
            }
        }
        tx.commit()?;
        Ok(affected)
    }

    /// 创建歌单并返回新建 ID；重名时因 UNIQUE 约束返回错误。
    pub fn create_playlist(&self, name: &str, path: Option<&str>) -> SqlResult<i64> {
        let conn = self.conn.lock();
        let now = current_timestamp();
        conn.execute(
            "INSERT INTO playlists (name, path, created_at, updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![name, path, now, now],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// 获取全部歌单及其曲目数量，按名称不区分大小写排序。
    pub fn get_playlists(&self) -> SqlResult<Vec<Playlist>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT p.id, p.name, p.path, COUNT(pt.track_id) AS track_count, p.created_at, p.updated_at
            FROM playlists p
            LEFT JOIN playlist_tracks pt ON p.id = pt.playlist_id
            GROUP BY p.id
            ORDER BY p.name COLLATE NOCASE;
            "#,
        )?;

        let rows = stmt.query_map([], |row| {
            Ok(Playlist {
                id: row.get(0)?,
                name: row.get(1)?,
                path: row.get(2)?,
                track_count: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })?;

        let mut playlists = Vec::new();
        for r in rows {
            playlists.push(r?);
        }
        Ok(playlists)
    }

    /// 将单首曲目追加到歌单末尾，已存在时忽略。
    pub fn add_track_to_playlist(&self, playlist_id: i64, track_id: i64) -> SqlResult<()> {
        let conn = self.conn.lock();
        let next_pos: u32 = conn.query_row(
            "SELECT COALESCE(MAX(position), 0) + 1 FROM playlist_tracks WHERE playlist_id = ?1",
            params![playlist_id],
            |row| row.get(0),
        )?;

        conn.execute(
            r#"
            INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position)
            VALUES (?1, ?2, ?3);
            "#,
            params![playlist_id, track_id, next_pos],
        )?;
        Ok(())
    }

    /// 从歌单移除单首曲目并刷新歌单 `updated_at`。
    pub fn remove_track_from_playlist(&self, playlist_id: i64, track_id: i64) -> SqlResult<()> {
        let conn = self.conn.lock();
        conn.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2",
            params![playlist_id, track_id],
        )?;
        let now = current_timestamp();
        let _ = conn.execute(
            "UPDATE playlists SET updated_at = ?1 WHERE id = ?2",
            params![now, playlist_id],
        );
        Ok(())
    }

    /// 在单事务内批量从歌单移除曲目，返回实际移除行数。
    pub fn remove_tracks_from_playlist(&self, playlist_id: i64, track_ids: &[i64]) -> SqlResult<usize> {
        if track_ids.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let mut removed = 0;
        {
            let mut stmt = tx.prepare_cached("DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2")?;
            for &tid in track_ids {
                removed += stmt.execute(params![playlist_id, tid])?;
            }
        }
        let now = current_timestamp();
        let _ = tx.execute(
            "UPDATE playlists SET updated_at = ?1 WHERE id = ?2",
            params![now, playlist_id],
        );
        tx.commit()?;
        Ok(removed)
    }

    /// 获取歌单内全部曲目，按 `position` 升序排列。
    pub fn get_playlist_tracks(&self, playlist_id: i64) -> SqlResult<Vec<Track>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT 
                t.id, t.file_path, t.title, t.artist, t.album, t.genre, t.year, t.track_number,
                t.duration_ms, t.bitrate, t.sample_rate, t.channels, t.bit_depth,
                t.format, t.file_size, t.mtime, t.cue_sheet_path, t.cue_index,
                t.cue_start_ms, t.cue_end_ms, t.created_at, t.updated_at,
                CASE WHEN f.track_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite,
                f.added_at AS favorite_added_at
            FROM playlist_tracks pt
            INNER JOIN tracks t ON pt.track_id = t.id
            LEFT JOIN favorites f ON t.id = f.track_id
            WHERE pt.playlist_id = ?1
            ORDER BY pt.position ASC;
            "#,
        )?;

        let rows = stmt.query_map(params![playlist_id], Self::map_track_row)?;

        let mut tracks = Vec::new();
        for r in rows {
            tracks.push(r?);
        }
        Ok(tracks)
    }

    /// 删除歌单（外键级联清理关联曲目），返回已删除歌单的 `(name, path)`。
    pub fn delete_playlist(&self, playlist_id: i64) -> SqlResult<(String, Option<String>)> {
        let conn = self.conn.lock();
        let (name, path): (String, Option<String>) = conn.query_row(
            "SELECT name, path FROM playlists WHERE id = ?1",
            params![playlist_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;

        conn.execute("DELETE FROM playlists WHERE id = ?1", params![playlist_id])?;
        Ok((name, path))
    }

    /// 重命名歌单；与已有名称冲突时返回 UNIQUE 约束错误。
    pub fn rename_playlist(&self, playlist_id: i64, new_name: &str) -> SqlResult<()> {
        let conn = self.conn.lock();
        let now = current_timestamp();
        conn.execute(
            "UPDATE playlists SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![new_name, now, playlist_id],
        )?;
        Ok(())
    }

    /// 更新歌单关联的本地 `.m3u8` 文件路径。
    pub fn update_playlist_path(&self, playlist_id: i64, path: Option<&str>) -> SqlResult<()> {
        let conn = self.conn.lock();
        let now = current_timestamp();
        conn.execute(
            "UPDATE playlists SET path = ?1, updated_at = ?2 WHERE id = ?3",
            params![path, now, playlist_id],
        )?;
        Ok(())
    }

    /// 在单事务内按顺序批量追加曲目到歌单末尾（重复项忽略），返回实际新增行数。
    pub fn add_tracks_to_playlist(&self, playlist_id: i64, track_ids: &[i64]) -> SqlResult<usize> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let mut max_pos: u32 = tx.query_row(
            "SELECT COALESCE(MAX(position), 0) FROM playlist_tracks WHERE playlist_id = ?1",
            params![playlist_id],
            |row| row.get(0),
        )?;

        let mut inserted_count = 0;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?1, ?2, ?3)",
            )?;
            for &tid in track_ids {
                max_pos += 1;
                let affected = stmt.execute(params![playlist_id, tid, max_pos])?;
                inserted_count += affected;
            }
        }

        let now = current_timestamp();
        tx.execute(
            "UPDATE playlists SET updated_at = ?1 WHERE id = ?2",
            params![now, playlist_id],
        )?;

        tx.commit()?;
        Ok(inserted_count)
    }

    /// 清空歌单内全部曲目关联。
    pub fn clear_playlist_tracks(&self, playlist_id: i64) -> SqlResult<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM playlist_tracks WHERE playlist_id = ?1", params![playlist_id])?;
        let now = current_timestamp();
        let _ = conn.execute("UPDATE playlists SET updated_at = ?1 WHERE id = ?2", params![now, playlist_id]);
        Ok(())
    }

    /// 按传入 `track_ids` 顺序覆写歌单内曲目的 `position`（从 1 递增）。
    pub fn reorder_playlist_tracks(&self, playlist_id: i64, track_ids: &[i64]) -> SqlResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "UPDATE playlist_tracks SET position = ?1 WHERE playlist_id = ?2 AND track_id = ?3",
            )?;
            for (idx, &tid) in track_ids.iter().enumerate() {
                stmt.execute(params![idx as i64 + 1, playlist_id, tid])?;
            }
        }
        let now = current_timestamp();
        tx.execute(
            "UPDATE playlists SET updated_at = ?1 WHERE id = ?2",
            params![now, playlist_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// 注册监控目录（规范化路径并忽略大小写/斜杠差异去重），返回真实行 ID。
    pub fn add_monitored_folder(&self, path: &str) -> SqlResult<i64> {
        let conn = self.conn.lock();
        let normalized = normalize_path_for_storage(path);
        if let Some(existing_id) = conn
            .query_row(
                r#"
                SELECT id FROM monitored_folders
                WHERE LOWER(REPLACE(RTRIM(RTRIM(path, '/'), '\'), '/', '\'))
                    = LOWER(REPLACE(RTRIM(RTRIM(?1, '/'), '\'), '/', '\'))
                LIMIT 1
                "#,
                params![normalized],
                |row| row.get(0),
            )
            .optional()?
        {
            return Ok(existing_id);
        }

        conn.query_row(
            "INSERT INTO monitored_folders (path, is_monitored, last_scanned_at) VALUES (?1, 1, 0) RETURNING id",
            params![normalized],
            |row| row.get(0),
        )
    }

    /// 获取全部已注册的监控目录。
    pub fn get_monitored_folders(&self) -> SqlResult<Vec<MonitoredFolder>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached("SELECT id, path, is_monitored, last_scanned_at FROM monitored_folders")?;
        let rows = stmt.query_map([], |row| {
            let is_monitored_int: i32 = row.get(2)?;
            Ok(MonitoredFolder {
                id: row.get(0)?,
                path: row.get(1)?,
                is_monitored: is_monitored_int == 1,
                last_scanned_at: row.get(3)?,
            })
        })?;

        let mut folders = Vec::new();
        for r in rows {
            folders.push(r?);
        }
        Ok(folders)
    }

    /// 在单事务内移除监控目录，并通过转义 LIKE 通配符精确前缀匹配级联删除其下全部曲目记录。
    pub fn remove_monitored_folder(&self, id: i64) -> SqlResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;

        let folder_path: Option<String> = tx
            .query_row(
                "SELECT path FROM monitored_folders WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;

        if let Some(folder) = folder_path {
            tx.execute("DELETE FROM monitored_folders WHERE id = ?1", params![id])?;

            let mut norm = normalize_path_for_storage(&folder)
                .replace('\\', "/")
                .to_lowercase();
            while norm.len() > 1 && norm.ends_with('/') {
                norm.pop();
            }

            if !norm.is_empty() {
                let prefix = if norm.ends_with('/') {
                    norm
                } else {
                    format!("{norm}/")
                };
                let pattern = format!("{}%", escape_sql_like(&prefix, '!'));

                tx.execute(
                    r#"
                    DELETE FROM tracks
                    WHERE REPLACE(LOWER(file_path), '\', '/') LIKE ?1 ESCAPE '!'
                       OR REPLACE(LOWER(COALESCE(cue_sheet_path, '')), '\', '/') LIKE ?1 ESCAPE '!'
                    "#,
                    params![pattern],
                )?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    /// 无锁检查磁盘音频或关联 `.cue` 是否缺失，并在单事务内批量清理失效曲目记录，返回清理数量。
    pub fn clean_missing_tracks(&self) -> SqlResult<usize> {
        let all_tracks = self.get_all_tracks()?;
        let missing_ids: Vec<i64> = all_tracks
            .into_iter()
            .filter(|track| {
                let audio_missing = !Path::new(&track.file_path).is_file();
                let cue_missing = track
                    .cue_sheet_path
                    .as_deref()
                    .is_some_and(|cue| !Path::new(cue).is_file());
                audio_missing || cue_missing
            })
            .map(|track| track.id)
            .collect();

        self.delete_tracks_by_ids(&missing_ids)
    }

    /// 批量删除指定 ID 的曲目记录（外键级联清理收藏、歌单关联、波形缓存与播放历史），返回实际删除条数。
    pub fn delete_tracks_by_ids(&self, ids: &[i64]) -> SqlResult<usize> {
        if ids.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let mut deleted_count = 0;
        {
            let mut stmt = tx.prepare_cached("DELETE FROM tracks WHERE id = ?1")?;
            for &id in ids {
                deleted_count += stmt.execute(params![id])?;
            }
        }
        tx.commit()?;
        Ok(deleted_count)
    }

    /// 更新指定监控目录的最近扫描时间戳。
    pub fn update_monitored_folder_scanned_at(&self, id: i64) -> SqlResult<()> {
        let conn = self.conn.lock();
        let now = current_timestamp();
        conn.execute(
            "UPDATE monitored_folders SET last_scanned_at = ?1 WHERE id = ?2",
            params![now, id],
        )?;
        Ok(())
    }

    /// 读取曲目缓存的波形包络数组；未命中、JSON 损坏或空数组时返回 `Ok(None)`。
    pub fn get_track_waveform(&self, track_id: i64) -> SqlResult<Option<Vec<f32>>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached("SELECT peaks_json FROM track_waveforms WHERE track_id = ?1")?;
        let json_opt: Option<String> = stmt
            .query_row(params![track_id], |row| row.get(0))
            .optional()?;

        match json_opt {
            Some(json_str) => match serde_json::from_str::<Vec<f32>>(&json_str) {
                Ok(peaks) if !peaks.is_empty() => Ok(Some(peaks)),
                _ => Ok(None),
            },
            None => Ok(None),
        }
    }

    /// 写入或覆盖曲目的波形包络缓存。
    pub fn save_track_waveform(&self, track_id: i64, peaks: &[f32]) -> SqlResult<()> {
        let json_str = serde_json::to_string(peaks).unwrap_or_else(|_| "[]".to_string());
        let now = current_timestamp() as i64;
        let conn = self.conn.lock();
        conn.execute(
            r#"
            INSERT INTO track_waveforms (track_id, peaks_json, updated_at)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(track_id) DO UPDATE SET
                peaks_json = excluded.peaks_json,
                updated_at = excluded.updated_at
            "#,
            params![track_id, json_str, now],
        )?;
        Ok(())
    }

    /// 记录一次有效播放：使用严格单调递增毫秒时间戳覆盖更新同一 `track_id` 使其置顶去重，并裁剪保留最新 200 条记录。
    pub fn record_track_play(&self, track_id: i64) -> SqlResult<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;

        let max_ts: i64 = tx.query_row(
            "SELECT COALESCE(MAX(last_played_at), 0) FROM play_history",
            [],
            |row| row.get(0),
        )?;
        let now_ms = (current_timestamp_ms() as i64).max(max_ts.saturating_add(1));

        tx.execute(
            r#"
            INSERT INTO play_history (track_id, play_count, last_played_at, first_played_at)
            VALUES (?1, 1, ?2, ?2)
            ON CONFLICT(track_id) DO UPDATE SET
                play_count = play_count + 1,
                last_played_at = excluded.last_played_at
            "#,
            params![track_id, now_ms],
        )?;

        tx.execute(
            r#"
            DELETE FROM play_history
            WHERE track_id NOT IN (
                SELECT track_id FROM play_history ORDER BY last_played_at DESC, track_id DESC LIMIT 200
            )
            "#,
            [],
        )?;

        tx.commit()?;
        Ok(())
    }

    /// 获取最近播放曲目列表（按最近播放时间降序）。
    pub fn get_recent_tracks(&self, limit: usize) -> SqlResult<Vec<RecentTrack>> {
        let conn = self.read_conn.lock();
        let clamped_limit = limit.clamp(1, 200) as i64;
        let mut stmt = conn.prepare_cached(
            r#"
            SELECT
                t.id, t.file_path, t.title, t.artist, t.album, t.genre, t.year, t.track_number,
                t.duration_ms, t.bitrate, t.sample_rate, t.channels, t.bit_depth,
                t.format, t.file_size, t.mtime, t.cue_sheet_path, t.cue_index,
                t.cue_start_ms, t.cue_end_ms, t.created_at, t.updated_at,
                CASE WHEN f.track_id IS NOT NULL THEN 1 ELSE 0 END AS is_favorite,
                f.added_at AS favorite_added_at,
                ph.play_count, ph.last_played_at
            FROM play_history ph
            INNER JOIN tracks t ON ph.track_id = t.id
            LEFT JOIN favorites f ON t.id = f.track_id
            ORDER BY ph.last_played_at DESC, ph.track_id DESC
            LIMIT ?1;
            "#,
        )?;

        let rows = stmt.query_map(params![clamped_limit], |row| {
            let track = Self::map_track_row(row)?;
            Ok(RecentTrack {
                track,
                play_count: row.get(24)?,
                last_played_at: row.get(25)?,
            })
        })?;

        let mut list = Vec::new();
        for r in rows {
            list.push(r?);
        }
        Ok(list)
    }

    /// 在单事务内移除指定曲目的最近播放记录，返回受影响行数。
    pub fn remove_recent_tracks(&self, track_ids: &[i64]) -> SqlResult<usize> {
        if track_ids.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let mut removed = 0;
        {
            let mut stmt = tx.prepare_cached("DELETE FROM play_history WHERE track_id = ?1")?;
            for &tid in track_ids {
                removed += stmt.execute(params![tid])?;
            }
        }
        tx.commit()?;
        Ok(removed)
    }

    /// 清空全部最近播放记录。
    pub fn clear_recent_tracks(&self) -> SqlResult<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM play_history", [])?;
        Ok(())
    }

    /// 查询曲目手动绑定的歌词与封面路径 `(lyric_path, cover_path)`。
    pub fn get_track_media_binding(
        &self,
        track_id: i64,
    ) -> SqlResult<Option<(Option<String>, Option<String>)>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT lyric_path, cover_path FROM track_media_bindings WHERE track_id = ?1",
        )?;
        stmt.query_row(params![track_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()
    }

    /// 保存或更新曲目手动绑定的歌词文件路径（保留已有封面绑定）。
    pub fn set_track_lyric_binding(&self, track_id: i64, lyric_path: &str) -> SqlResult<()> {
        let conn = self.conn.lock();
        let now = current_timestamp() as i64;
        conn.execute(
            r#"
            INSERT INTO track_media_bindings (track_id, lyric_path, cover_path, updated_at)
            VALUES (?1, ?2, NULL, ?3)
            ON CONFLICT(track_id) DO UPDATE SET
                lyric_path = excluded.lyric_path,
                updated_at = excluded.updated_at;
            "#,
            params![track_id, lyric_path, now],
        )?;
        Ok(())
    }

    /// 保存或更新曲目手动绑定的封面图片路径（保留已有歌词绑定）。
    pub fn set_track_cover_binding(&self, track_id: i64, cover_path: &str) -> SqlResult<()> {
        let conn = self.conn.lock();
        let now = current_timestamp() as i64;
        conn.execute(
            r#"
            INSERT INTO track_media_bindings (track_id, lyric_path, cover_path, updated_at)
            VALUES (?1, NULL, ?2, ?3)
            ON CONFLICT(track_id) DO UPDATE SET
                cover_path = excluded.cover_path,
                updated_at = excluded.updated_at;
            "#,
            params![track_id, cover_path, now],
        )?;
        Ok(())
    }

    /// 读取曲目封面缓存映射 `(source_sig, cover_hash)`。
    pub fn get_track_cover_cache(&self, track_id: i64) -> SqlResult<Option<(String, Option<String>)>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT source_sig, cover_hash FROM track_cover_cache WHERE track_id = ?1",
        )?;
        stmt.query_row(params![track_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()
    }

    /// 写入或更新曲目封面缓存映射。
    pub fn set_track_cover_cache(
        &self,
        track_id: i64,
        source_sig: &str,
        cover_hash: Option<&str>,
    ) -> SqlResult<()> {
        let conn = self.conn.lock();
        let now = current_timestamp() as i64;
        let mut stmt = conn.prepare_cached(
            r#"
            INSERT INTO track_cover_cache (track_id, source_sig, cover_hash, updated_at)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(track_id) DO UPDATE SET
                source_sig = excluded.source_sig,
                cover_hash = excluded.cover_hash,
                updated_at = excluded.updated_at;
            "#,
        )?;
        stmt.execute(params![track_id, source_sig, cover_hash, now])?;
        Ok(())
    }

    /// 删除指定曲目的封面缓存映射记录。
    pub fn delete_track_cover_cache(&self, track_id: i64) -> SqlResult<()> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached("DELETE FROM track_cover_cache WHERE track_id = ?1")?;
        stmt.execute(params![track_id])?;
        Ok(())
    }

    /// 根据封面内容哈希反向查找任意一首关联曲目 ID，用于在磁盘缓存被外部删除时按需自愈重建。
    pub fn find_any_track_id_by_cover_hash(&self, cover_hash: &str) -> SqlResult<Option<i64>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT track_id FROM track_cover_cache WHERE cover_hash = ?1 LIMIT 1",
        )?;
        stmt.query_row(params![cover_hash], |row| row.get(0))
            .optional()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
                "SELECT id FROM tracks WHERE LOWER(REPLACE(file_path, '/', '\\')) = LOWER(REPLACE('d:/x.flac', '/', '\\')) AND COALESCE(cue_index, 0) = 0 LIMIT 1",
            );
            assert!(
                plan_upsert.contains("idx_tracks_norm_path_cue"),
                "upsert 查询应命中 idx_tracks_norm_path_cue，实际计划: {plan_upsert}"
            );

            let plan_has_file = explain(
                "SELECT 1 FROM tracks WHERE LOWER(REPLACE(file_path, '/', '\\')) = LOWER(REPLACE('d:/x.flac', '/', '\\')) LIMIT 1",
            );
            assert!(
                plan_has_file.contains("idx_tracks_norm_path_cue"),
                "has_track_path 文件探测应命中 idx_tracks_norm_path_cue，实际计划: {plan_has_file}"
            );

            let plan_cue = explain(
                "SELECT id FROM tracks WHERE LOWER(REPLACE(COALESCE(cue_sheet_path, ''), '/', '\\')) = LOWER(REPLACE('d:/a.cue', '/', '\\'))",
            );
            assert!(
                plan_cue.contains("idx_tracks_norm_cue_sheet"),
                "CUE 查询应命中 idx_tracks_norm_cue_sheet，实际计划: {plan_cue}"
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
}
