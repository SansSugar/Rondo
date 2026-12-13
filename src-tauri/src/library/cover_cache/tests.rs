use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use image::{ImageBuffer, ImageFormat, Rgba};

use crate::library::db::LibraryDatabase;
use crate::library::models::Track;

use super::{
    compute_cover_hash, ensure_cover_files_cached, find_cached_cover_file, gc_orphan_cover_cache,
    is_valid_cover_hash, load_cached_cover_response, load_thumb_cover_bytes_for_track,
    resolve_cover_url, CoverSizeTier,
};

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
fn test_resize_jpeg_preserve_alpha_and_decode_fallback_guard() {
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

    // 3. 非图片魔数的垃圾字节必须拒绝落盘
    let garbage = b"not-a-valid-image-payload";
    let hash_garbage = compute_cover_hash(garbage);
    assert!(ensure_cover_files_cached(&dir, &hash_garbage, garbage, "image/jpeg").is_err());
    assert!(find_cached_cover_file(&dir, &hash_garbage, CoverSizeTier::Thumb).is_none());

    // 4. 合法 JPEG 魔数但无法完整解码的小体积图像允许降级原样落盘兜底
    let truncated_jpg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
    let hash_trunc = compute_cover_hash(&truncated_jpg);
    ensure_cover_files_cached(&dir, &hash_trunc, &truncated_jpg, "image/jpeg").unwrap();
    let (mime_trunc, bytes_trunc) =
        load_cached_cover_response(&dir, None, &hash_trunc, CoverSizeTier::Thumb).unwrap();
    assert_eq!(mime_trunc, "image/jpeg");
    assert_eq!(bytes_trunc, truncated_jpg);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_singleflight_concurrent_cover_caching() {
    let dir = make_temp_dir("singleflight");
    let img_buf = ImageBuffer::from_fn(400, 400, |x, y| {
        Rgba([(x % 256) as u8, (y % 256) as u8, 90, 255])
    });
    let mut png_bytes = Vec::new();
    image::DynamicImage::ImageRgba8(img_buf)
        .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
        .unwrap();
    let hash = compute_cover_hash(&png_bytes);
    let shared_bytes = Arc::new(png_bytes);

    let handles: Vec<_> = (0..8)
        .map(|_| {
            let dir_c = dir.clone();
            let hash_c = hash.clone();
            let bytes_c = Arc::clone(&shared_bytes);
            std::thread::spawn(move || {
                ensure_cover_files_cached(&dir_c, &hash_c, &bytes_c, "image/png").unwrap();
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }

    assert!(find_cached_cover_file(&dir, &hash, CoverSizeTier::Thumb).is_some());
    assert!(find_cached_cover_file(&dir, &hash, CoverSizeTier::Stage).is_some());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn test_resolve_cover_url_dedup_priority_self_heal_and_gc() {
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

    // 验证孤儿缓存 GC：创建孤儿文件并删除 id2 后仅保留仍被 id1 引用的绑定封面缓存
    let orphan_file = cache_dir.join("deadbeef01234567_thumb.jpg");
    std::fs::write(&orphan_file, b"orphan").unwrap();
    db.delete_tracks_by_ids(&[id2]).unwrap();
    let gc_removed = gc_orphan_cover_cache(&db, &cache_dir);
    assert!(gc_removed >= 3); // orphan_file + old song1/2 thumb & stage
    assert!(!orphan_file.exists());
    assert!(find_cached_cover_file(&cache_dir, &hash, CoverSizeTier::Thumb).is_none());
    let bound_hash = compute_cover_hash(&bound_bytes);
    assert!(find_cached_cover_file(&cache_dir, &bound_hash, CoverSizeTier::Stage).is_some());

    let _ = std::fs::remove_dir_all(&dir);
}
