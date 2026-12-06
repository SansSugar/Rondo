use std::borrow::Cow;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ExtendedColorType, ImageFormat};
use parking_lot::Mutex;

use crate::library::db::LibraryDatabase;
use crate::library::metadata::read_embedded_cover;

static CACHE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

const HOT_COVER_CACHE_CAPACITY: usize = 6;

struct HotCoverEntry {
    hash: String,
    tier: CoverSizeTier,
    mime: &'static str,
    bytes: Vec<u8>,
}

static HOT_COVER_CACHE: OnceLock<Mutex<Vec<HotCoverEntry>>> = OnceLock::new();

fn hot_cover_cache() -> &'static Mutex<Vec<HotCoverEntry>> {
    HOT_COVER_CACHE.get_or_init(|| Mutex::new(Vec::with_capacity(HOT_COVER_CACHE_CAPACITY)))
}

/// 同步查询内容寻址封面进程内热缓存（供 `rondo-cover://` 协议零 IO 秒回，哈希不可变故无脏数据风险）。
pub fn lookup_hot_cover_cache(hash: &str, tier: CoverSizeTier) -> Option<(&'static str, Vec<u8>)> {
    if !is_valid_cover_hash(hash) {
        return None;
    }
    let mut cache = hot_cover_cache().lock();
    let idx = cache
        .iter()
        .position(|entry| entry.hash == hash && entry.tier == tier)?;
    let entry = cache.remove(idx);
    let result = (entry.mime, entry.bytes.clone());
    cache.push(entry);
    Some(result)
}

fn insert_hot_cover_cache(hash: &str, tier: CoverSizeTier, mime: &'static str, bytes: Vec<u8>) {
    if !is_valid_cover_hash(hash) || bytes.is_empty() || bytes.len() > 512 * 1024 {
        return;
    }
    let mut cache = hot_cover_cache().lock();
    if let Some(idx) = cache
        .iter()
        .position(|entry| entry.hash == hash && entry.tier == tier)
    {
        cache.remove(idx);
    } else if cache.len() >= HOT_COVER_CACHE_CAPACITY {
        cache.remove(0);
    }
    cache.push(HotCoverEntry {
        hash: hash.to_string(),
        tier,
        mime,
        bytes,
    });
}

/// 预读指定内容哈希的 `Stage`（大封面）与 `Thumb`（唱片机中心小封面）字节至进程内热缓存。
pub fn prewarm_cover_hot_cache(cache_dir: &Path, hash: &str) {
    if !is_valid_cover_hash(hash) {
        return;
    }
    for tier in [CoverSizeTier::Stage, CoverSizeTier::Thumb] {
        if lookup_hot_cover_cache(hash, tier).is_some() {
            continue;
        }
        if let Some((mime, path)) = find_cached_cover_file(cache_dir, hash, tier) {
            if let Ok(bytes) = std::fs::read(path) {
                if !bytes.is_empty() {
                    insert_hot_cover_cache(hash, tier, mime, bytes);
                }
            }
        }
    }
}

const CACHED_COVER_EXTENSIONS: &[(&str, &str)] = &[
    ("jpg", "image/jpeg"),
    ("png", "image/png"),
    ("webp", "image/webp"),
    ("gif", "image/gif"),
    ("bmp", "image/bmp"),
];

const SIDECAR_COVER_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "bmp"];

/// 封面双规格档位：`Thumb` 供列表/歌单网格使用，`Stage` 供主舞台黑胶唱机使用。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoverSizeTier {
    Thumb,
    Stage,
}

impl CoverSizeTier {
    pub fn from_opt_str(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("thumb") => Self::Thumb,
            _ => Self::Stage,
        }
    }

    pub fn from_str_strict(raw: &str) -> Option<Self> {
        match raw {
            "thumb" => Some(Self::Thumb),
            "stage" => Some(Self::Stage),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Thumb => "thumb",
            Self::Stage => "stage",
        }
    }

    fn spec(self) -> (u32, u8, usize) {
        match self {
            Self::Thumb => (256, 84, 32 * 1024),
            Self::Stage => (720, 88, 128 * 1024),
        }
    }
}

/// 基于封面原始字节计算 64-bit FNV-1a 内容哈希（16 位小写十六进制）。
pub fn compute_cover_hash(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h ^= bytes.len() as u64;
    h = h.wrapping_mul(0x100000001b3);
    format!("{h:016x}")
}

/// 严格校验 16 位小写十六进制哈希字符串，彻底防止目录穿越与非法路径注入。
pub fn is_valid_cover_hash(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn build_cover_protocol_url(hash: &str, tier: CoverSizeTier) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("http://rondo-cover.localhost/{hash}/{}", tier.as_str())
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("rondo-cover://localhost/{hash}/{}", tier.as_str())
    }
}

pub fn detect_cover_image_mime(bytes: &[u8], path: Option<&Path>) -> &'static str {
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
    match path
        .and_then(|p| p.extension())
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("gif") => "image/gif",
        _ => "image/jpeg",
    }
}

fn mime_to_ext(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        _ => "jpg",
    }
}

fn find_cached_cover_file(
    cache_dir: &Path,
    hash: &str,
    tier: CoverSizeTier,
) -> Option<(&'static str, PathBuf)> {
    if !is_valid_cover_hash(hash) {
        return None;
    }
    for &(ext, mime) in CACHED_COVER_EXTENSIONS {
        let candidate = cache_dir.join(format!("{hash}_{}.{ext}", tier.as_str()));
        if candidate.is_file() {
            return Some((mime, candidate));
        }
    }
    None
}

fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建封面缓存目录失败: {e}"))?;
    }
    let seq = CACHE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".tmp_{}_{}_{}",
        std::process::id(),
        seq,
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("cover")
    );
    let tmp_path = target.with_file_name(tmp_name);
    if let Err(e) = std::fs::write(&tmp_path, bytes) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("写入封面缓存临时文件失败: {e}"));
    }
    if let Err(e) = std::fs::rename(&tmp_path, target) {
        let _ = std::fs::remove_file(&tmp_path);
        // 并发线程已写入同一内容寻址文件时直接复用
        if target.is_file() {
            return Ok(());
        }
        return Err(format!("提交封面缓存文件失败: {e}"));
    }
    Ok(())
}

/// 一次解码并生成缺失的 `Thumb` 与 `Stage` 双规格磁盘缓存；解码失败时降级原样落盘防止丢图。
pub fn ensure_cover_files_cached(
    cache_dir: &Path,
    hash: &str,
    raw_bytes: &[u8],
    raw_mime: &str,
) -> Result<(), String> {
    if !is_valid_cover_hash(hash) {
        return Err("无效的封面哈希键".to_string());
    }
    if raw_bytes.is_empty() {
        return Err("封面字节为空".to_string());
    }

    let mut missing_tiers = Vec::with_capacity(2);
    for tier in [CoverSizeTier::Thumb, CoverSizeTier::Stage] {
        if find_cached_cover_file(cache_dir, hash, tier).is_none() {
            missing_tiers.push(tier);
        }
    }
    if missing_tiers.is_empty() {
        return Ok(());
    }

    match image::load_from_memory(raw_bytes) {
        Ok(img) => {
            let has_transparency = img.color().has_alpha() && {
                let rgba = img.to_rgba8();
                rgba.pixels().any(|p| p.0[3] < 255)
            };

            let passthrough_ext = match raw_mime {
                "image/jpeg" => Some("jpg"),
                "image/png" => Some("png"),
                "image/webp" => Some("webp"),
                _ => None,
            };

            for tier in missing_tiers {
                let (max_dim, quality, passthrough_limit) = tier.spec();
                if img.width() <= max_dim
                    && img.height() <= max_dim
                    && raw_bytes.len() <= passthrough_limit
                {
                    if let Some(ext) = passthrough_ext {
                        let target = cache_dir.join(format!("{hash}_{}.{ext}", tier.as_str()));
                        write_bytes_atomic(&target, raw_bytes)?;
                        continue;
                    }
                }

                let resized: Cow<'_, image::DynamicImage> =
                    if img.width() > max_dim || img.height() > max_dim {
                        Cow::Owned(img.resize(max_dim, max_dim, FilterType::Triangle))
                    } else {
                        Cow::Borrowed(&img)
                    };

                if has_transparency {
                    let mut out = Vec::new();
                    resized
                        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
                        .map_err(|e| format!("编码透明 PNG 缩略图失败: {e}"))?;
                    let target = cache_dir.join(format!("{hash}_{}.png", tier.as_str()));
                    write_bytes_atomic(&target, &out)?;
                } else {
                    let rgb = resized.to_rgb8();
                    let mut out = Vec::new();
                    let mut encoder = JpegEncoder::new_with_quality(&mut out, quality);
                    encoder
                        .encode(
                            rgb.as_raw(),
                            rgb.width(),
                            rgb.height(),
                            ExtendedColorType::Rgb8,
                        )
                        .map_err(|e| format!("编码 JPEG 缩略图失败: {e}"))?;
                    let target = cache_dir.join(format!("{hash}_{}.jpg", tier.as_str()));
                    write_bytes_atomic(&target, &out)?;
                }
            }
        }
        Err(_) => {
            let ext = mime_to_ext(raw_mime);
            for tier in missing_tiers {
                let target = cache_dir.join(format!("{hash}_{}.{ext}", tier.as_str()));
                write_bytes_atomic(&target, raw_bytes)?;
            }
        }
    }

    Ok(())
}

fn read_file_size_and_mtime(path: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    let mtime = meta
        .modified()
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    Some((size, mtime))
}

fn parse_sidecar_sig(sig: &str, file_size: u64, mtime: u64) -> Option<(&str, u64, u64)> {
    let prefix = format!("sidecar|{file_size}|{mtime}|");
    let rest = sig.strip_prefix(&prefix)?;
    let mut parts = rest.rsplitn(3, '|');
    let s_mtime = parts.next()?.parse::<u64>().ok()?;
    let s_size = parts.next()?.parse::<u64>().ok()?;
    let sidecar_path = parts.next()?;
    if sidecar_path.is_empty() {
        return None;
    }
    Some((sidecar_path, s_size, s_mtime))
}

/// 按“手动绑定 -> 音频内嵌 -> 非 CUE 同级同名”优先级解析曲目封面并生成内容寻址哈希。
pub fn resolve_cover_hash(
    db: &LibraryDatabase,
    cache_dir: &Path,
    track_id: i64,
    tier: CoverSizeTier,
) -> Result<Option<String>, String> {
    let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
    let Some(track) = track_opt else {
        return Ok(None);
    };

    let cached_mapping = db.get_track_cover_cache(track_id).ok().flatten();

    if let Ok(Some((_, Some(bound_cover)))) = db.get_track_media_binding(track_id) {
        let bound_path = Path::new(&bound_cover);
        if let Some((b_size, b_mtime)) = read_file_size_and_mtime(bound_path) {
            let sig = format!("bound|{bound_cover}|{b_size}|{b_mtime}");
            if let Some((ref cached_sig, Some(ref cached_hash))) = cached_mapping {
                if cached_sig == &sig
                    && find_cached_cover_file(cache_dir, cached_hash, tier).is_some()
                {
                    return Ok(Some(cached_hash.clone()));
                }
            }

            if let Ok(bytes) = std::fs::read(bound_path) {
                if !bytes.is_empty() {
                    let hash = compute_cover_hash(&bytes);
                    let mime = detect_cover_image_mime(&bytes, Some(bound_path));
                    ensure_cover_files_cached(cache_dir, &hash, &bytes, mime)?;
                    let _ = db.set_track_cover_cache(track_id, &sig, Some(&hash));
                    return Ok(Some(hash));
                }
            }
        }
    }

    let audio_path = Path::new(&track.file_path);

    if let Some((ref cached_sig, ref cached_hash_opt)) = cached_mapping {
        let embedded_sig = format!("embedded|{}|{}", track.file_size, track.mtime);
        if cached_sig == &embedded_sig {
            if let Some(ref hash) = cached_hash_opt {
                if find_cached_cover_file(cache_dir, hash, tier).is_some() {
                    return Ok(Some(hash.clone()));
                }
            }
        } else if let Some((sidecar_path, s_size, s_mtime)) =
            parse_sidecar_sig(cached_sig, track.file_size, track.mtime)
        {
            if read_file_size_and_mtime(Path::new(sidecar_path)) == Some((s_size, s_mtime)) {
                if let Some(ref hash) = cached_hash_opt {
                    if find_cached_cover_file(cache_dir, hash, tier).is_some() {
                        return Ok(Some(hash.clone()));
                    }
                }
            }
        } else if cached_sig == &format!("none|{}|{}", track.file_size, track.mtime)
            && cached_hash_opt.is_none()
        {
            if track.cue_sheet_path.is_some() {
                return Ok(None);
            }
            let any_sidecar_exists = SIDECAR_COVER_EXTENSIONS
                .iter()
                .any(|ext| audio_path.with_extension(ext).is_file());
            if !any_sidecar_exists {
                return Ok(None);
            }
        }
    }

    if let Some(cover) = read_embedded_cover(audio_path) {
        if !cover.data.is_empty() {
            let hash = compute_cover_hash(&cover.data);
            ensure_cover_files_cached(cache_dir, &hash, &cover.data, &cover.mime_type)?;
            let sig = format!("embedded|{}|{}", track.file_size, track.mtime);
            let _ = db.set_track_cover_cache(track_id, &sig, Some(&hash));
            return Ok(Some(hash));
        }
    }

    if track.cue_sheet_path.is_none() {
        for ext in SIDECAR_COVER_EXTENSIONS {
            let sidecar = audio_path.with_extension(ext);
            if let Some((s_size, s_mtime)) = read_file_size_and_mtime(&sidecar) {
                if let Ok(bytes) = std::fs::read(&sidecar) {
                    if !bytes.is_empty() {
                        let hash = compute_cover_hash(&bytes);
                        let mime = detect_cover_image_mime(&bytes, Some(&sidecar));
                        ensure_cover_files_cached(cache_dir, &hash, &bytes, mime)?;
                        let sig = format!(
                            "sidecar|{}|{}|{}|{}|{}",
                            track.file_size,
                            track.mtime,
                            sidecar.to_string_lossy(),
                            s_size,
                            s_mtime
                        );
                        let _ = db.set_track_cover_cache(track_id, &sig, Some(&hash));
                        return Ok(Some(hash));
                    }
                }
            }
        }
    }

    let sig = format!("none|{}|{}", track.file_size, track.mtime);
    let _ = db.set_track_cover_cache(track_id, &sig, None);
    Ok(None)
}

/// 按“手动绑定 -> 音频内嵌 -> 非 CUE 同级同名”优先级解析曲目封面并生成内容寻址协议 URL。
pub fn resolve_cover_url(
    db: &LibraryDatabase,
    cache_dir: &Path,
    track_id: i64,
    tier: CoverSizeTier,
) -> Result<Option<String>, String> {
    Ok(resolve_cover_hash(db, cache_dir, track_id, tier)?
        .map(|hash| build_cover_protocol_url(&hash, tier)))
}

/// 读取（或在缺失时按内容寻址缓存）曲目对应的 256×256 缩略图字节，供 SMTC 等轻量消费者直接复用。
pub fn load_thumb_cover_bytes_for_track(
    db: &LibraryDatabase,
    cache_dir: &Path,
    track_id: i64,
) -> Option<Vec<u8>> {
    let hash = resolve_cover_hash(db, cache_dir, track_id, CoverSizeTier::Thumb)
        .ok()
        .flatten()?;
    let (_, path) = find_cached_cover_file(cache_dir, &hash, CoverSizeTier::Thumb)?;
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() {
        None
    } else {
        Some(bytes)
    }
}

/// 供 `rondo-cover://` 自定义协议读取封面字节；若磁盘缓存被意外清除则按哈希反查曲库自愈重建。
pub fn load_cached_cover_response(
    cache_dir: &Path,
    db: Option<&LibraryDatabase>,
    hash: &str,
    tier: CoverSizeTier,
) -> Option<(&'static str, Vec<u8>)> {
    if !is_valid_cover_hash(hash) {
        return None;
    }

    if let Some((mime, path)) = find_cached_cover_file(cache_dir, hash, tier) {
        if let Ok(bytes) = std::fs::read(path) {
            if !bytes.is_empty() {
                insert_hot_cover_cache(hash, tier, mime, bytes.clone());
                return Some((mime, bytes));
            }
        }
    }

    let db = db?;
    let track_id = db.find_any_track_id_by_cover_hash(hash).ok().flatten()?;
    let _ = resolve_cover_url(db, cache_dir, track_id, tier).ok()?;

    let (mime, path) = find_cached_cover_file(cache_dir, hash, tier)?;
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() {
        return None;
    }
    insert_hot_cover_cache(hash, tier, mime, bytes.clone());
    Some((mime, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::models::Track;
    use image::{ImageBuffer, Rgba};

    fn make_temp_dir(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rondo_cover_cache_{name}_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_cover_hash_validation_rejects_traversal() {
        assert!(is_valid_cover_hash("0123456789abcdef"));
        assert!(!is_valid_cover_hash("../etc/passwd"));
        assert!(!is_valid_cover_hash("0123456789abcde"));
        assert!(!is_valid_cover_hash("0123456789ABCDEF"));
        assert!(!is_valid_cover_hash("0123456789abcdeg"));
    }

    #[test]
    fn test_resize_jpeg_and_preserve_alpha_png() {
        let dir = make_temp_dir("resize");

        // 1. 大尺寸纯不透明 PNG 应缩放并转为更轻量的 JPEG
        let opaque = ImageBuffer::from_fn(1000, 1000, |x, y| {
            Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255])
        });
        let mut opaque_png = Vec::new();
        image::DynamicImage::ImageRgba8(opaque)
            .write_to(&mut Cursor::new(&mut opaque_png), ImageFormat::Png)
            .unwrap();
        let hash_opaque = compute_cover_hash(&opaque_png);
        ensure_cover_files_cached(&dir, &hash_opaque, &opaque_png, "image/png").unwrap();

        let (mime_thumb, path_thumb) =
            find_cached_cover_file(&dir, &hash_opaque, CoverSizeTier::Thumb).unwrap();
        assert_eq!(mime_thumb, "image/jpeg");
        let thumb_img = image::open(path_thumb).unwrap();
        assert_eq!(thumb_img.width(), 256);
        assert_eq!(thumb_img.height(), 256);

        let (mime_stage, path_stage) =
            find_cached_cover_file(&dir, &hash_opaque, CoverSizeTier::Stage).unwrap();
        assert_eq!(mime_stage, "image/jpeg");
        let stage_img = image::open(path_stage).unwrap();
        assert_eq!(stage_img.width(), 720);
        assert_eq!(stage_img.height(), 720);

        // 2. 含真实半透明通道 PNG 必须保留 PNG 格式与 Alpha 通道
        let alpha = ImageBuffer::from_fn(900, 600, |x, _| {
            if x < 100 {
                Rgba([255, 0, 0, 0])
            } else {
                Rgba([0, 128, 255, 255])
            }
        });
        let mut alpha_png = Vec::new();
        image::DynamicImage::ImageRgba8(alpha)
            .write_to(&mut Cursor::new(&mut alpha_png), ImageFormat::Png)
            .unwrap();
        let hash_alpha = compute_cover_hash(&alpha_png);
        ensure_cover_files_cached(&dir, &hash_alpha, &alpha_png, "image/png").unwrap();

        let (mime_alpha_thumb, path_alpha_thumb) =
            find_cached_cover_file(&dir, &hash_alpha, CoverSizeTier::Thumb).unwrap();
        assert_eq!(mime_alpha_thumb, "image/png");
        let decoded_alpha = image::open(path_alpha_thumb).unwrap();
        assert_eq!(decoded_alpha.width(), 256);
        assert!(decoded_alpha.color().has_alpha());

        // 3. 损坏字节不能丢图，必须降级原样落盘
        let broken = b"not-a-valid-image-payload";
        let hash_broken = compute_cover_hash(broken);
        ensure_cover_files_cached(&dir, &hash_broken, broken, "image/jpeg").unwrap();
        let (mime_broken, bytes_broken) =
            load_cached_cover_response(&dir, None, &hash_broken, CoverSizeTier::Thumb).unwrap();
        assert_eq!(mime_broken, "image/jpeg");
        assert_eq!(bytes_broken, broken);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_resolve_cover_url_dedup_priority_and_self_heal() {
        let dir = make_temp_dir("resolve");
        let cache_dir = dir.join("cache");
        let db = LibraryDatabase::new(dir.join("library.db")).unwrap();

        let img_buf = ImageBuffer::from_fn(300, 300, |_, _| Rgba([40, 100, 200, 255]));
        let mut png_bytes = Vec::new();
        image::DynamicImage::ImageRgba8(img_buf)
            .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
            .unwrap();

        let audio1 = dir.join("song1.flac");
        let audio2 = dir.join("song2.flac");
        let audio_no_cover = dir.join("nocover.flac");
        std::fs::write(&audio1, b"fake1").unwrap();
        std::fs::write(&audio2, b"fake2").unwrap();
        std::fs::write(&audio_no_cover, b"fake3").unwrap();
        std::fs::write(dir.join("song1.png"), &png_bytes).unwrap();
        std::fs::write(dir.join("song2.png"), &png_bytes).unwrap();

        let make_track = |p: &Path| Track {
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
            file_size: 5,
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

        let id1 = db.upsert_track(&make_track(&audio1)).unwrap();
        let id2 = db.upsert_track(&make_track(&audio2)).unwrap();
        let id3 = db.upsert_track(&make_track(&audio_no_cover)).unwrap();

        // 同图不同曲目必须生成完全一致的协议 URL，以供歌单四宫格去重
        let url1 = resolve_cover_url(&db, &cache_dir, id1, CoverSizeTier::Thumb)
            .unwrap()
            .expect("应解析出封面 URL");
        let url2 = resolve_cover_url(&db, &cache_dir, id2, CoverSizeTier::Thumb)
            .unwrap()
            .expect("应解析出封面 URL");
        assert_eq!(url1, url2);
        assert!(url1.ends_with("/thumb"));

        // 无封面曲目必须返回 None（不可返回 404 URL）
        assert!(resolve_cover_url(&db, &cache_dir, id3, CoverSizeTier::Thumb)
            .unwrap()
            .is_none());

        // 磁盘缓存被外部删掉时，协议层按哈希反查曲库应能自愈重建
        let hash = compute_cover_hash(&png_bytes);
        std::fs::remove_dir_all(&cache_dir).unwrap();
        let (mime, healed_bytes) =
            load_cached_cover_response(&cache_dir, Some(&db), &hash, CoverSizeTier::Thumb)
                .expect("应能自愈重建封面缓存");
        assert_eq!(mime, "image/jpeg");
        assert!(!healed_bytes.is_empty());

        // 手动绑定更高优先级封面后，失效缓存应立即切换为新封面
        let bound = dir.join("custom.png");
        let bound_buf = ImageBuffer::from_fn(120, 120, |_, _| Rgba([220, 40, 40, 255]));
        let mut bound_bytes = Vec::new();
        image::DynamicImage::ImageRgba8(bound_buf)
            .write_to(&mut Cursor::new(&mut bound_bytes), ImageFormat::Png)
            .unwrap();
        std::fs::write(&bound, &bound_bytes).unwrap();
        db.set_track_cover_binding(id1, &bound.to_string_lossy())
            .unwrap();
        db.delete_track_cover_cache(id1).unwrap();

        let url_bound = resolve_cover_url(&db, &cache_dir, id1, CoverSizeTier::Stage)
            .unwrap()
            .unwrap();
        assert_ne!(url_bound, url1);
        assert!(url_bound.ends_with("/stage"));

        // SMTC 等轻量消费者可直接读取 256x256 缩略图字节缓存；无封面曲目返回 None
        let thumb_bytes = load_thumb_cover_bytes_for_track(&db, &cache_dir, id2)
            .expect("应命中 Thumb 缩略图缓存");
        assert!(!thumb_bytes.is_empty());
        assert!(load_thumb_cover_bytes_for_track(&db, &cache_dir, id3).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
