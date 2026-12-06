use std::path::Path;
use lofty::config::ParseOptions;
use lofty::file::TaggedFile;
use lofty::picture::PictureType;
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::{ItemKey, Tag};

use crate::audio::ReplayGainInfo;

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

fn collect_ordered_tags(tagged_file: &TaggedFile) -> Vec<&Tag> {
    let mut ordered_tags = Vec::new();
    if let Some(primary) = tagged_file.primary_tag() {
        ordered_tags.push(primary);
    }
    for tag in tagged_file.tags() {
        if !ordered_tags
            .iter()
            .any(|existing| std::ptr::eq(*existing, tag))
        {
            ordered_tags.push(tag);
        }
    }
    ordered_tags
}

fn clean_non_empty(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn detect_embedded_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        return "image/png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.starts_with(b"BM") {
        return "image/bmp";
    }
    if bytes.starts_with(b"GIF8") {
        return "image/gif";
    }
    "image/jpeg"
}

/// 遍历全部可用标签区并按字段回退读取音频标签信息与技术属性；空字符串自动视为缺失。
pub fn read_audio_metadata(path: &Path) -> Option<AudioMetadata> {
    let opts = ParseOptions::new()
        .read_properties(true)
        .read_cover_art(false);
    let tagged_file = Probe::open(path).ok()?.options(opts).read().ok()?;
    let ordered_tags = collect_ordered_tags(&tagged_file);
    let properties = tagged_file.properties();

    let mut title: Option<String> = None;
    let mut artist: Option<String> = None;
    let mut album: Option<String> = None;
    let mut genre: Option<String> = None;
    let mut year: Option<u32> = None;
    let mut track_number: Option<u32> = None;

    for tag in ordered_tags {
        if title.is_none() {
            title = tag.title().and_then(|s| clean_non_empty(&s));
        }
        if artist.is_none() {
            artist = tag.artist().and_then(|s| clean_non_empty(&s));
        }
        if album.is_none() {
            album = tag.album().and_then(|s| clean_non_empty(&s));
        }
        if genre.is_none() {
            genre = tag.genre().and_then(|s| clean_non_empty(&s));
        }
        if year.is_none() {
            year = tag.year().filter(|&y| y > 0);
        }
        if track_number.is_none() {
            track_number = tag.track().filter(|&n| n > 0);
        }
    }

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

/// 遍历全部标签区提取内嵌封面，优先选择 `CoverFront`，缺失 MIME 时结合图片魔数识别后降级为 `image/jpeg`。
pub fn read_embedded_cover(path: &Path) -> Option<CoverArt> {
    let opts = ParseOptions::new()
        .read_properties(false)
        .read_cover_art(true);
    let tagged_file = Probe::open(path).ok()?.options(opts).read().ok()?;
    let ordered_tags = collect_ordered_tags(&tagged_file);

    let mut fallback_pic = None;
    let mut chosen_pic = None;

    for tag in ordered_tags {
        for pic in tag.pictures() {
            if pic.data().is_empty() {
                continue;
            }
            if pic.pic_type() == PictureType::CoverFront {
                chosen_pic = Some(pic);
                break;
            }
            if fallback_pic.is_none() {
                fallback_pic = Some(pic);
            }
        }
        if chosen_pic.is_some() {
            break;
        }
    }

    let pic = chosen_pic.or(fallback_pic)?;
    let data = pic.data().to_vec();
    let mime_type = match pic.mime_type() {
        Some(m) => m.as_str().to_string(),
        None => detect_embedded_image_mime(&data).to_string(),
    };

    Some(CoverArt { mime_type, data })
}

/// 从音频标签中提取内嵌歌词文本（支持标准 `Lyrics` 及常见 `LYRICS` / `UNSYNCEDLYRICS` / `USLT` 标签）。
pub fn read_embedded_lyrics(path: &Path) -> Option<String> {
    let opts = ParseOptions::new()
        .read_properties(false)
        .read_cover_art(false);
    let tagged_file = Probe::open(path).ok()?.options(opts).read().ok()?;
    let ordered_tags = collect_ordered_tags(&tagged_file);

    for tag in ordered_tags {
        for item in tag.items() {
            let is_lyric_key = match item.key() {
                ItemKey::Lyrics => true,
                ItemKey::Unknown(desc) => {
                    desc.eq_ignore_ascii_case("LYRICS")
                        || desc.eq_ignore_ascii_case("UNSYNCEDLYRICS")
                        || desc.eq_ignore_ascii_case("USLT")
                }
                _ => false,
            };
            if !is_lyric_key {
                continue;
            }
            if let Some(val) = item.value().text().and_then(clean_non_empty) {
                return Some(val);
            }
        }
    }

    None
}

fn parse_replay_gain_db_str(raw: &str) -> Option<f32> {
    let trimmed = raw.trim();
    let without_unit = trimmed
        .strip_suffix("dB")
        .or_else(|| trimmed.strip_suffix("DB"))
        .or_else(|| trimmed.strip_suffix("db"))
        .unwrap_or(trimmed)
        .trim();
    let val = without_unit.parse::<f32>().ok()?;
    if val.is_finite() {
        Some(val)
    } else {
        None
    }
}

fn parse_replay_gain_peak_str(raw: &str) -> Option<f32> {
    let val = raw.trim().parse::<f32>().ok()?;
    if val.is_finite() && val > 0.0 {
        Some(val)
    } else {
        None
    }
}

/// 解析 RFC 7845 `R128_TRACK_GAIN` / `R128_ALBUM_GAIN`（Q7.8 定点数，+5 dB 转换至 ReplayGain 参考电平）。
fn parse_r128_gain_db_str(raw: &str) -> Option<f32> {
    let q78 = raw.trim().parse::<i32>().ok()?;
    Some((q78 as f32 / 256.0) + 5.0)
}

/// 从音频标签读取 ReplayGain 响度增益（优先 Track，其次 R128 Track，最后 Album）。
pub fn read_replay_gain_info(path: &Path) -> Option<ReplayGainInfo> {
    let opts = ParseOptions::new()
        .read_properties(false)
        .read_cover_art(false);
    let tagged_file = Probe::open(path).ok()?.options(opts).read().ok()?;
    let ordered_tags = collect_ordered_tags(&tagged_file);

    let mut track_gain: Option<f32> = None;
    let mut track_peak: Option<f32> = None;
    let mut r128_track_gain: Option<f32> = None;
    let mut album_gain: Option<f32> = None;
    let mut album_peak: Option<f32> = None;
    let mut r128_album_gain: Option<f32> = None;

    for tag in ordered_tags {
        for item in tag.items() {
            let Some(val) = item.value().text() else {
                continue;
            };
            match item.key() {
                ItemKey::ReplayGainTrackGain => {
                    if track_gain.is_none() {
                        track_gain = parse_replay_gain_db_str(val);
                    }
                }
                ItemKey::ReplayGainTrackPeak => {
                    if track_peak.is_none() {
                        track_peak = parse_replay_gain_peak_str(val);
                    }
                }
                ItemKey::ReplayGainAlbumGain => {
                    if album_gain.is_none() {
                        album_gain = parse_replay_gain_db_str(val);
                    }
                }
                ItemKey::ReplayGainAlbumPeak => {
                    if album_peak.is_none() {
                        album_peak = parse_replay_gain_peak_str(val);
                    }
                }
                ItemKey::Unknown(desc) => {
                    if desc.eq_ignore_ascii_case("REPLAYGAIN_TRACK_GAIN") && track_gain.is_none() {
                        track_gain = parse_replay_gain_db_str(val);
                    } else if desc.eq_ignore_ascii_case("REPLAYGAIN_TRACK_PEAK")
                        && track_peak.is_none()
                    {
                        track_peak = parse_replay_gain_peak_str(val);
                    } else if desc.eq_ignore_ascii_case("R128_TRACK_GAIN")
                        && r128_track_gain.is_none()
                    {
                        r128_track_gain = parse_r128_gain_db_str(val);
                    } else if desc.eq_ignore_ascii_case("REPLAYGAIN_ALBUM_GAIN")
                        && album_gain.is_none()
                    {
                        album_gain = parse_replay_gain_db_str(val);
                    } else if desc.eq_ignore_ascii_case("REPLAYGAIN_ALBUM_PEAK")
                        && album_peak.is_none()
                    {
                        album_peak = parse_replay_gain_peak_str(val);
                    } else if desc.eq_ignore_ascii_case("R128_ALBUM_GAIN")
                        && r128_album_gain.is_none()
                    {
                        r128_album_gain = parse_r128_gain_db_str(val);
                    }
                }
                _ => {}
            }
        }
    }

    if let Some(gain_db) = track_gain.or(r128_track_gain) {
        return Some(ReplayGainInfo {
            gain_db,
            peak: track_peak,
        });
    }
    if let Some(gain_db) = album_gain.or(r128_album_gain) {
        return Some(ReplayGainInfo {
            gain_db,
            peak: album_peak,
        });
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_replay_gain_tags() {
        assert_eq!(parse_replay_gain_db_str("-6.50 dB"), Some(-6.5));
        assert_eq!(parse_replay_gain_db_str("+2.3db"), Some(2.3));
        assert_eq!(parse_replay_gain_db_str("invalid"), None);
        assert_eq!(parse_replay_gain_db_str("NaN"), None);

        assert_eq!(parse_replay_gain_peak_str("0.988123"), Some(0.988123));
        assert_eq!(parse_replay_gain_peak_str("0.0"), None);

        // R128 Q7.8: -1280 => -5.0 LU + 5.0 = 0.0 dB ReplayGain
        assert_eq!(parse_r128_gain_db_str("-1280"), Some(0.0));
        assert_eq!(parse_r128_gain_db_str("256"), Some(6.0));
    }

    #[test]
    fn test_clean_non_empty_and_embedded_image_magic() {
        assert_eq!(clean_non_empty("   \t "), None);
        assert_eq!(clean_non_empty("  Hello "), Some("Hello".to_string()));
        assert_eq!(
            detect_embedded_image_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            "image/png"
        );
        assert_eq!(detect_embedded_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(detect_embedded_image_mime(b"RIFF1234WEBP"), "image/webp");
    }
}
