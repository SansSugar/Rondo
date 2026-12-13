mod resolver;

#[cfg(test)]
mod tests;

use std::borrow::Cow;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ExtendedColorType, GenericImageView, ImageFormat, ImageReader, Limits};
use parking_lot::Mutex;

use crate::library::fs_utils::atomic_replace_file;
use crate::library::online_match::is_valid_image_magic;

pub use resolver::{
    gc_orphan_cover_cache, load_cached_cover_response, load_thumb_cover_bytes_for_track,
    resolve_cover_hash, resolve_cover_url,
};

static CACHE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

const HOT_COVER_CACHE_CAPACITY: usize = 6;
const SINGLEFLIGHT_SHARDS: usize = 32;
const MAX_DECODE_DIMENSION: u32 = 8192;
const MAX_DECODE_ALLOC_BYTES: u64 = 128 * 1024 * 1024;
const MAX_FALLBACK_RAW_BYTES: usize = 2 * 1024 * 1024;

struct HotCoverEntry {
    hash: String,
    tier: CoverSizeTier,
    mime: &'static str,
    bytes: Vec<u8>,
}

static HOT_COVER_CACHE: OnceLock<Mutex<Vec<HotCoverEntry>>> = OnceLock::new();
static COVER_ENCODE_SHARDS: OnceLock<[Mutex<()>; SINGLEFLIGHT_SHARDS]> = OnceLock::new();

fn hot_cover_cache() -> &'static Mutex<Vec<HotCoverEntry>> {
    HOT_COVER_CACHE.get_or_init(|| Mutex::new(Vec::with_capacity(HOT_COVER_CACHE_CAPACITY)))
}

fn cover_encode_shard(hash: &str) -> &'static Mutex<()> {
    let shards = COVER_ENCODE_SHARDS.get_or_init(|| std::array::from_fn(|_| Mutex::new(())));
    let mut idx = 0usize;
    for &b in hash.as_bytes() {
        idx = idx.wrapping_mul(31).wrapping_add(b as usize);
    }
    &shards[idx % SINGLEFLIGHT_SHARDS]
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

pub(super) fn insert_hot_cover_cache(
    hash: &str,
    tier: CoverSizeTier,
    mime: &'static str,
    bytes: Vec<u8>,
) {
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

pub(super) const CACHED_COVER_EXTENSIONS: &[(&str, &str)] = &[
    ("jpg", "image/jpeg"),
    ("png", "image/png"),
    ("webp", "image/webp"),
    ("gif", "image/gif"),
    ("bmp", "image/bmp"),
];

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

pub(super) fn find_cached_cover_file(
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

fn write_cover_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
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
    if let Err(e) = atomic_replace_file(&tmp_path, target) {
        let _ = std::fs::remove_file(&tmp_path);
        // 并发线程已写入同一内容寻址文件时直接复用
        if target.is_file() {
            return Ok(());
        }
        return Err(format!("提交封面缓存文件失败: {e}"));
    }
    Ok(())
}

/// 零拷贝检测解码后的图像是否包含真实透明像素，避免 `img.to_rgba8()` 全分辨率像素缓冲深拷贝。
fn image_has_transparency(img: &image::DynamicImage) -> bool {
    if !img.color().has_alpha() {
        return false;
    }
    if let Some(rgba) = img.as_rgba8() {
        return rgba.pixels().any(|p| p.0[3] < 255);
    }
    if let Some(la) = img.as_luma_alpha8() {
        return la.pixels().any(|p| p.0[1] < 255);
    }
    if let Some(rgba16) = img.as_rgba16() {
        return rgba16.pixels().any(|p| p.0[3] < u16::MAX);
    }
    if let Some(la16) = img.as_luma_alpha16() {
        return la16.pixels().any(|p| p.0[1] < u16::MAX);
    }
    img.pixels().any(|(_, _, rgba)| rgba.0[3] < 255)
}

fn decode_image_with_limits(raw_bytes: &[u8]) -> Result<image::DynamicImage, image::ImageError> {
    let mut reader = ImageReader::new(Cursor::new(raw_bytes)).with_guessed_format()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DECODE_DIMENSION);
    limits.max_image_height = Some(MAX_DECODE_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);
    reader.limits(limits);
    reader.decode()
}

/// 按哈希分片单飞去重并生成缺失的 `Thumb` 与 `Stage` 双规格磁盘缓存；
/// 解码受分辨率与内存上限保护，仅当魔数合法且体积 `<= 2 MiB` 时才允许原样落盘兜底。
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

    // 无锁快速路径：双档均已存在时直接返回
    if find_cached_cover_file(cache_dir, hash, CoverSizeTier::Thumb).is_some()
        && find_cached_cover_file(cache_dir, hash, CoverSizeTier::Stage).is_some()
    {
        return Ok(());
    }

    // 分片单飞互斥锁：确保同一专辑大图并发请求时仅由 1 个线程解码重编码，避免内存尖峰
    let _guard = cover_encode_shard(hash).lock();

    let mut missing_tiers = Vec::with_capacity(2);
    for tier in [CoverSizeTier::Thumb, CoverSizeTier::Stage] {
        if find_cached_cover_file(cache_dir, hash, tier).is_none() {
            missing_tiers.push(tier);
        }
    }
    if missing_tiers.is_empty() {
        return Ok(());
    }

    match decode_image_with_limits(raw_bytes) {
        Ok(img) => {
            let has_transparency = image_has_transparency(&img);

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
                        write_cover_bytes_atomic(&target, raw_bytes)?;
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
                    write_cover_bytes_atomic(&target, &out)?;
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
                    write_cover_bytes_atomic(&target, &out)?;
                }
            }
        }
        Err(decode_err) => {
            if !is_valid_image_magic(raw_bytes) || raw_bytes.len() > MAX_FALLBACK_RAW_BYTES {
                return Err(format!(
                    "封面解码失败且不满足安全兜底条件 (size={} bytes): {decode_err}",
                    raw_bytes.len()
                ));
            }
            let ext = mime_to_ext(raw_mime);
            for tier in missing_tiers {
                let target = cache_dir.join(format!("{hash}_{}.{ext}", tier.as_str()));
                write_cover_bytes_atomic(&target, raw_bytes)?;
            }
        }
    }

    Ok(())
}
