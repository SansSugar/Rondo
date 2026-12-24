mod media_meta;
mod playlists;
mod schema;
mod tracks;

#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use parking_lot::Mutex;
use rusqlite::Connection;

use crate::library::models::Track;

pub(super) const SCHEMA_VERSION: i32 = 5;

/// 便携化 SQLite3 曲库访问层（对应 `./data/library.db`），采用 WAL 单写单读读写分离（1 写连接 + 1 只读连接，内存库复用同一连接）。
pub struct LibraryDatabase {
    pub(super) conn: Arc<Mutex<Connection>>,
    pub(super) read_conn: Arc<Mutex<Connection>>,
}

pub(super) fn current_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub(super) fn current_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl LibraryDatabase {
    pub(super) fn map_track_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Track> {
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
}
