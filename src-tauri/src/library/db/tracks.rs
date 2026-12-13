use std::collections::HashMap;
use std::path::Path;
use rusqlite::{params, Connection, OptionalExtension, Result as SqlResult};

use crate::library::fs_utils::{
    normalize_dir_prefix_key, normalize_path_for_storage, normalize_path_key,
};
use crate::library::models::{MonitoredFolder, Track};
use super::{current_timestamp, LibraryDatabase};

impl LibraryDatabase {
    fn upsert_track_with_conn(
        conn: &Connection,
        track: &Track,
        now: u64,
        cue_stat: Option<(u64, u64)>,
    ) -> SqlResult<i64> {
        let cue_idx = track.cue_index.unwrap_or(0);
        let stored_path = normalize_path_for_storage(&track.file_path);
        let norm_file_path = normalize_path_key(&stored_path);
        let stored_cue_sheet = track
            .cue_sheet_path
            .as_deref()
            .map(normalize_path_for_storage);
        let norm_cue_sheet_path = stored_cue_sheet.as_deref().map(normalize_path_key);
        let (cue_file_size, cue_mtime) = if stored_cue_sheet.is_some() {
            match cue_stat {
                Some((s, m)) => (Some(s), Some(m)),
                None => (None, None),
            }
        } else {
            (None, None)
        };

        let existing_row: Option<(i64, u64, u64, Option<u32>, Option<u32>)> = {
            let mut stmt = conn.prepare_cached(
                r#"
                SELECT id, file_size, mtime, cue_start_ms, cue_end_ms FROM tracks
                WHERE norm_file_path = ?1
                  AND cue_index = ?2
                LIMIT 1
                "#,
            )?;
            stmt.query_row(params![norm_file_path, cue_idx], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })
            .optional()?
        };

        if let Some((id, prev_size, prev_mtime, prev_start, prev_end)) = existing_row {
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
                    updated_at = ?20,
                    norm_file_path = ?21,
                    norm_cue_sheet_path = ?22,
                    cue_file_size = CASE WHEN ?16 IS NULL THEN NULL ELSE COALESCE(?23, cue_file_size) END,
                    cue_mtime = CASE WHEN ?16 IS NULL THEN NULL ELSE COALESCE(?24, cue_mtime) END
                WHERE id = ?25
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
                norm_file_path,
                norm_cue_sheet_path,
                cue_file_size,
                cue_mtime,
                id,
            ])?;

            // 同名音频被替换或 CUE 起止时间点变更时，使波形与封面缓存同步失效
            let audio_or_cue_changed = prev_size != track.file_size
                || prev_mtime != track.mtime
                || prev_start != track.cue_start_ms
                || prev_end != track.cue_end_ms;
            if audio_or_cue_changed {
                let mut del_wf =
                    conn.prepare_cached("DELETE FROM track_waveforms WHERE track_id = ?1")?;
                del_wf.execute(params![id])?;
                let mut del_cov =
                    conn.prepare_cached("DELETE FROM track_cover_cache WHERE track_id = ?1")?;
                del_cov.execute(params![id])?;
            }
            return Ok(id);
        }

        let mut stmt = conn.prepare_cached(
            r#"
            INSERT INTO tracks (
                file_path, title, artist, album, genre, year, track_number,
                duration_ms, bitrate, sample_rate, channels, bit_depth,
                format, file_size, mtime, cue_sheet_path, cue_index,
                cue_start_ms, cue_end_ms, created_at, updated_at,
                norm_file_path, norm_cue_sheet_path, cue_file_size, cue_mtime
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)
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
                updated_at = excluded.updated_at,
                norm_file_path = excluded.norm_file_path,
                norm_cue_sheet_path = excluded.norm_cue_sheet_path,
                cue_file_size = COALESCE(excluded.cue_file_size, tracks.cue_file_size),
                cue_mtime = COALESCE(excluded.cue_mtime, tracks.cue_mtime)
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
                norm_file_path,
                norm_cue_sheet_path,
                cue_file_size,
                cue_mtime,
            ],
            |row| row.get(0),
        )
    }

    /// 按 `(norm_file_path, cue_index)`（全 Unicode 大小写与斜杠无关）幂等插入或更新曲目，返回真实行 ID。
    pub fn upsert_track(&self, track: &Track) -> SqlResult<i64> {
        let conn = self.conn.lock();
        let now = current_timestamp();
        Self::upsert_track_with_conn(&conn, track, now, None)
    }

    /// 在单事务内批量幂等插入或更新曲目，返回成功处理条数。
    pub fn upsert_tracks_batch(&self, tracks: &[Track]) -> SqlResult<usize> {
        self.upsert_tracks_batch_with_cue_stats(tracks, &HashMap::new())
    }

    /// 在单事务内批量幂等插入或更新曲目，并附带各 `.cue` 文件的 `(size, mtime)` 以便冷启动精确增量短路。
    pub fn upsert_tracks_batch_with_cue_stats(
        &self,
        tracks: &[Track],
        cue_stats: &HashMap<String, (u64, u64)>,
    ) -> SqlResult<usize> {
        if tracks.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let now = current_timestamp();
        let mut count = 0usize;
        for track in tracks {
            let cue_stat = track
                .cue_sheet_path
                .as_deref()
                .and_then(|p| cue_stats.get(&normalize_path_key(p)).copied());
            Self::upsert_track_with_conn(&tx, track, now, cue_stat)?;
            count += 1;
        }
        tx.commit()?;
        Ok(count)
    }

    /// 获取全部 CUE 分轨记录持久化保存的 `(cue_file_size, cue_mtime)` 映射（按 `track_id` 索引）。
    pub fn get_all_cue_track_file_stats(
        &self,
    ) -> SqlResult<HashMap<i64, (Option<u64>, Option<u64>)>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT id, cue_file_size, cue_mtime FROM tracks WHERE cue_sheet_path IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        let mut map = HashMap::new();
        for r in rows {
            let (id, size, mtime) = r?;
            map.insert(id, (size, mtime));
        }
        Ok(map)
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

    /// 按文件路径（全 Unicode 大小写与斜杠无关）查询独立音频曲目（排除 CUE 虚拟分轨）。
    pub fn get_track_by_file_path(&self, file_path: &str) -> SqlResult<Option<Track>> {
        let conn = self.read_conn.lock();
        let norm_key = normalize_path_key(file_path);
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
            WHERE t.norm_file_path = ?1
              AND t.cue_index = 0
            LIMIT 1;
            "#,
        )?;

        let mut rows = stmt.query_map(params![norm_key], Self::map_track_row)?;
        if let Some(res) = rows.next() {
            Ok(Some(res?))
        } else {
            Ok(None)
        }
    }

    /// 按底包音频路径查询其已纳管的全部 CUE 虚拟分轨（按 `cue_index` 升序），避免双击整轨音频重复插入独立整轨。
    pub fn get_cue_tracks_by_audio_path(&self, file_path: &str) -> SqlResult<Vec<Track>> {
        let conn = self.read_conn.lock();
        let norm_key = normalize_path_key(file_path);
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
            WHERE t.norm_file_path = ?1
              AND t.cue_index > 0
            ORDER BY t.cue_index ASC;
            "#,
        )?;

        let rows = stmt.query_map(params![norm_key], Self::map_track_row)?;
        let mut tracks = Vec::new();
        for r in rows {
            tracks.push(r?);
        }
        Ok(tracks)
    }

    /// 按 `.cue` 索引路径（全 Unicode 大小写与斜杠无关）按音轨序查询全部分轨曲目。
    pub fn get_tracks_by_cue_sheet(&self, cue_sheet_path: &str) -> SqlResult<Vec<Track>> {
        let conn = self.read_conn.lock();
        let norm_key = normalize_path_key(cue_sheet_path);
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
            WHERE t.norm_cue_sheet_path = ?1
            ORDER BY t.cue_index ASC;
            "#,
        )?;

        let rows = stmt.query_map(params![norm_key], Self::map_track_row)?;
        let mut tracks = Vec::new();
        for r in rows {
            tracks.push(r?);
        }
        Ok(tracks)
    }

    /// 校验指定本地路径是否已登记在曲库中（独立曲目路径或 CUE 索引路径，全 Unicode 大小写与斜杠无关）。
    pub fn has_track_path(&self, file_path: &str) -> SqlResult<bool> {
        let conn = self.read_conn.lock();
        let norm_key = normalize_path_key(file_path);

        let by_file: Option<i64> = {
            let mut stmt = conn.prepare_cached(
                "SELECT 1 FROM tracks WHERE norm_file_path = ?1 LIMIT 1",
            )?;
            stmt.query_row(params![norm_key], |row| row.get(0))
                .optional()?
        };
        if by_file.is_some() {
            return Ok(true);
        }

        let by_cue: Option<i64> = {
            let mut stmt = conn.prepare_cached(
                "SELECT 1 FROM tracks WHERE norm_cue_sheet_path = ?1 LIMIT 1",
            )?;
            stmt.query_row(params![norm_key], |row| row.get(0))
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
            let mut stmt =
                tx.prepare_cached("INSERT OR IGNORE INTO favorites (track_id, added_at) VALUES (?1, ?2)")?;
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

    /// 注册监控目录（规范化路径并按全 Unicode 大小写/斜杠无关去重），返回真实行 ID。
    pub fn add_monitored_folder(&self, path: &str) -> SqlResult<i64> {
        let conn = self.conn.lock();
        let normalized = normalize_path_for_storage(path);
        let target_key = normalize_path_key(&normalized);

        let existing_id: Option<i64> = {
            let mut stmt = conn.prepare_cached("SELECT id, path FROM monitored_folders")?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))?;
            let mut matched = None;
            for r in rows {
                let (id, stored) = r?;
                if normalize_path_key(&stored) == target_key {
                    matched = Some(id);
                    break;
                }
            }
            matched
        };

        if let Some(id) = existing_id {
            return Ok(id);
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
        let mut stmt =
            conn.prepare_cached("SELECT id, path, is_monitored, last_scanned_at FROM monitored_folders")?;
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

    /// 在单事务内移除监控目录，并使用全 Unicode 归一化路径精确筛选隶属该目录且不被其余活跃监控目录覆盖的曲目进行删除。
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

            if let Some(removed_prefix) = normalize_dir_prefix_key(&folder) {
                let kept_prefixes: Vec<String> = {
                    let mut stmt = tx.prepare_cached(
                        "SELECT path FROM monitored_folders WHERE is_monitored = 1",
                    )?;
                    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
                    let mut list = Vec::new();
                    for r in rows {
                        if let Some(prefix) = normalize_dir_prefix_key(&r?) {
                            list.push(prefix);
                        }
                    }
                    list
                };

                let ids_to_delete: Vec<i64> = {
                    let mut stmt = tx.prepare_cached(
                        "SELECT id, norm_file_path, norm_cue_sheet_path FROM tracks",
                    )?;
                    let rows = stmt.query_map([], |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, Option<String>>(2)?,
                        ))
                    })?;
                    let mut list = Vec::new();
                    for r in rows {
                        let (tid, norm_file, norm_cue) = r?;
                        let matches_prefix = |prefix: &str| {
                            norm_file.as_deref().is_some_and(|p| p.starts_with(prefix))
                                || norm_cue.as_deref().is_some_and(|p| p.starts_with(prefix))
                        };
                        if matches_prefix(&removed_prefix)
                            && !kept_prefixes.iter().any(|kp| matches_prefix(kp))
                        {
                            list.push(tid);
                        }
                    }
                    list
                };

                if !ids_to_delete.is_empty() {
                    let mut del_stmt = tx.prepare_cached("DELETE FROM tracks WHERE id = ?1")?;
                    for tid in ids_to_delete {
                        del_stmt.execute(params![tid])?;
                    }
                }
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
