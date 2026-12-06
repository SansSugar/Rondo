use std::path::Path;
use rusqlite::{params, Connection, OptionalExtension, Result as SqlResult};

use crate::library::models::{MonitoredFolder, Track};
use super::{current_timestamp, escape_sql_like, normalize_path_for_storage, LibraryDatabase};

impl LibraryDatabase {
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
}
