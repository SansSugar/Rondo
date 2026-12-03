use std::path::Path;
use lofty::prelude::*;
use lofty::probe::Probe;

/// 音频标签与技术参数快照（`duration_ms` 单位为毫秒，`bitrate` 单位为 kbps）。
pub struct AudioMetadata {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub genre: Option<String>,
    pub year: Option<u32>,
    pub track_number: Option<u32>,
    pub duration_ms: u32,
    pub bitrate: Option<u32>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u8>,
    pub bit_depth: Option<u8>,
    pub format: String,
}

pub struct CoverArt {
    pub mime_type: String,
    pub data: Vec<u8>,
}

/// 读取音频文件的标签信息与音频属性；文件无法打开或格式不支持时返回 `None`。
pub fn read_audio_metadata(path: &Path) -> Option<AudioMetadata> {
    let tagged_file = Probe::open(path).ok()?.read().ok()?;
    let tag = tagged_file.primary_tag().or_else(|| tagged_file.first_tag());
    let properties = tagged_file.properties();

    let title = tag.and_then(|t| t.title().map(|s| s.to_string()));
    let artist = tag.and_then(|t| t.artist().map(|s| s.to_string()));
    let album = tag.and_then(|t| t.album().map(|s| s.to_string()));
    let genre = tag.and_then(|t| t.genre().map(|s| s.to_string()));
    let year = tag.and_then(|t| t.year());
    let track_number = tag.and_then(|t| t.track());

    let duration_ms = properties.duration().as_millis() as u32;
    let bitrate = properties.audio_bitrate();
    let sample_rate = properties.sample_rate();
    let channels = properties.channels();
    let bit_depth = properties.bit_depth();

    let format = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("UNKNOWN")
        .to_uppercase();

    Some(AudioMetadata {
        title,
        artist,
        album,
        genre,
        year,
        track_number,
        duration_ms,
        bitrate,
        sample_rate,
        channels,
        bit_depth,
        format,
    })
}

/// 提取音频标签中首张内嵌封面；缺少 MIME 类型时降级为 `image/jpeg`，无封面返回 `None`。
pub fn read_embedded_cover(path: &Path) -> Option<CoverArt> {
    let tagged_file = Probe::open(path).ok()?.read().ok()?;
    let tag = tagged_file.primary_tag().or_else(|| tagged_file.first_tag())?;
    let pic = tag.pictures().first()?;

    let mime_type = match pic.mime_type() {
        Some(m) => m.as_str().to_string(),
        None => "image/jpeg".to_string(),
    };

    Some(CoverArt {
        mime_type,
        data: pic.data().to_vec(),
    })
}
