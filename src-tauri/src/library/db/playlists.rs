use rusqlite::{params, Result as SqlResult};

use crate::library::models::{Playlist, Track};
use super::{current_timestamp, LibraryDatabase};

impl LibraryDatabase {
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
}
