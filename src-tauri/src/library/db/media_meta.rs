use std::collections::HashSet;
use std::path::Path;
use rusqlite::{params, OptionalExtension, Result as SqlResult};

use crate::library::fs_utils::normalize_compare_path;
use crate::library::models::RecentTrack;
use super::{current_timestamp, current_timestamp_ms, LibraryDatabase};

impl LibraryDatabase {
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

    /// 读取曲目缓存的 40ms 人声双通道曲线 `(frame_ms, probs_u8, flux_u8)`；未命中或为空时返回 `Ok(None)`。
    pub fn get_track_vocal_curve(
        &self,
        track_id: i64,
    ) -> SqlResult<Option<(u32, Vec<u8>, Vec<u8>)>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT frame_ms, probs_u8, flux_u8 FROM track_vocal_curves WHERE track_id = ?1",
        )?;
        let row_opt: Option<(i64, Vec<u8>, Option<Vec<u8>>)> = stmt
            .query_row(params![track_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .optional()?;
        match row_opt {
            Some((frame_ms, probs, Some(flux)))
                if frame_ms > 0 && !probs.is_empty() && flux.len() == probs.len() =>
            {
                Ok(Some((frame_ms as u32, probs, flux)))
            }
            _ => Ok(None),
        }
    }

    /// 写入或覆盖曲目的 40ms 人声双通道曲线缓存（活跃概率 + 抗颤音音节通量）。
    pub fn save_track_vocal_curve(
        &self,
        track_id: i64,
        frame_ms: u32,
        probs_u8: &[u8],
        flux_u8: &[u8],
    ) -> SqlResult<()> {
        let now = current_timestamp() as i64;
        let conn = self.conn.lock();
        conn.execute(
            r#"
            INSERT INTO track_vocal_curves (track_id, frame_ms, probs_u8, flux_u8, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5)
            ON CONFLICT(track_id) DO UPDATE SET
                frame_ms = excluded.frame_ms,
                probs_u8 = excluded.probs_u8,
                flux_u8 = excluded.flux_u8,
                updated_at = excluded.updated_at
            "#,
            params![track_id, frame_ms as i64, probs_u8, flux_u8, now],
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

    /// 读取曲库中当前仍被引用的全部有效封面内容哈希集合（供磁盘封面缓存孤儿文件 GC 使用）。
    pub fn get_all_referenced_cover_hashes(&self) -> SqlResult<HashSet<String>> {
        let conn = self.read_conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT cover_hash FROM track_cover_cache WHERE cover_hash IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut set = HashSet::new();
        for r in rows {
            set.insert(r?);
        }
        Ok(set)
    }

    /// 检查给定本地词封路径是否已在 `track_media_bindings` 中被除 `exclude_track_id` 外的其他曲目手动绑定。
    pub fn is_media_path_bound_to_other_track(
        &self,
        path: &Path,
        exclude_track_id: i64,
        is_lyric: bool,
    ) -> SqlResult<bool> {
        let target_key = normalize_compare_path(path);
        let conn = self.read_conn.lock();
        let sql = if is_lyric {
            "SELECT lyric_path FROM track_media_bindings WHERE track_id != ?1 AND lyric_path IS NOT NULL"
        } else {
            "SELECT cover_path FROM track_media_bindings WHERE track_id != ?1 AND cover_path IS NOT NULL"
        };
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map(params![exclude_track_id], |row| row.get::<_, String>(0))?;
        for r in rows {
            let bound = r?;
            if normalize_compare_path(Path::new(&bound)) == target_key {
                return Ok(true);
            }
        }
        Ok(false)
    }
}
