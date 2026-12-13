use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::library::models::Track;

static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// 剥离 Windows 扩展长路径前缀（优先处理 `\\?\UNC\`，避免误剥成 `UNC\...`）。
pub(crate) fn strip_win_extended_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\unc\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        trimmed.to_string()
    }
}

/// 归一化待落库存储的本地路径：剥离 `\\?\` / `\\?\UNC\` 前缀并裁剪目录末尾多余分隔符（保留原大小写与盘符/UNC 根）。
pub(crate) fn normalize_path_for_storage(raw: &str) -> String {
    let mut out = strip_win_extended_prefix(raw);
    while out.len() > 1 && (out.ends_with('/') || out.ends_with('\\')) {
        let bytes = out.as_bytes();
        // 保留 Windows 盘符根目录如 C:\ 或 C:/
        if out.len() == 3 && bytes[1] == b':' {
            break;
        }
        // 保留 UNC 根前缀 \\
        if out == r"\\" {
            break;
        }
        out.pop();
    }
    out
}

/// 归一化用于路径相等/前缀比较的 Unicode 小写键：剥离扩展前缀、统一斜杠 `/`、裁剪末尾多余斜杠并做全 Unicode 小写折叠。
pub(crate) fn normalize_path_key(raw: &str) -> String {
    let mut out = strip_win_extended_prefix(raw).replace('\\', "/");
    while out.len() > 1 && out.ends_with('/') {
        let bytes = out.as_bytes();
        // 保留 Windows 盘符根如 C:/
        if out.len() == 3 && bytes[1] == b':' {
            break;
        }
        // 保留 UNC 根前缀 //
        if out == "//" {
            break;
        }
        out.pop();
    }
    out.to_lowercase()
}

/// 构造用于目录前缀匹配的归一化路径前缀（确保非空且以 `/` 结尾，如 `d:/music/` 或 `c:/`）。
pub(crate) fn normalize_dir_prefix_key(raw: &str) -> Option<String> {
    let norm = normalize_path_key(raw);
    if norm.is_empty() {
        return None;
    }
    if norm.ends_with('/') {
        Some(norm)
    } else {
        Some(format!("{norm}/"))
    }
}

/// 将路径规范化为 Windows 反斜杠风格（供 Win32 Shell / COM 接口调用）。
pub(crate) fn normalize_win_path_str(raw: &str) -> String {
    let stripped = strip_win_extended_prefix(raw);
    stripped.replace('/', "\\")
}

/// 归一化磁盘文件路径用于跨路径比较（能 `canonicalize` 时优先解析真实路径，再统一按 Unicode 小写键比对）。
pub(crate) fn normalize_compare_path(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    normalize_path_key(&resolved.to_string_lossy())
}

/// 检测目录是否具备实际写权限（在目录内创建并立即删除轻量探针文件）。
pub(crate) fn probe_dir_writable(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let probe_path = dir.join(format!(".rondo_write_probe_{}_{}.tmp", std::process::id(), seq));
    let mut file = File::create(&probe_path)?;
    file.write_all(b"ok")?;
    drop(file);
    let _ = std::fs::remove_file(&probe_path);
    Ok(())
}

fn is_transient_win_lock_error(err: &std::io::Error) -> bool {
    #[cfg(target_os = "windows")]
    {
        // ERROR_ACCESS_DENIED (5) 与 ERROR_SHARING_VIOLATION (32) 常由杀毒软件、索引或同步客户端短暂占用引发
        matches!(err.raw_os_error(), Some(5 | 32))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = err;
        false
    }
}

/// 使用单步 `std::fs::rename` 原子覆盖目标文件，对 Windows 瞬态文件共享锁内置指数短退避重试（15/30/60/120ms）。
pub(crate) fn atomic_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let (Ok(canon_src), Ok(canon_dst)) = (std::fs::canonicalize(src), std::fs::canonicalize(dst)) {
        if canon_src == canon_dst {
            return Ok(());
        }
    }

    const BACKOFF_MS: [u64; 4] = [15, 30, 60, 120];
    let mut attempt = 0usize;
    loop {
        match std::fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(err) if attempt < BACKOFF_MS.len() && is_transient_win_lock_error(&err) => {
                std::thread::sleep(Duration::from_millis(BACKOFF_MS[attempt]));
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

/// 先写入同目录唯一临时文件，再通过 `atomic_replace_file` 单步原子提交（`sync = true` 时执行 `sync_all` 刷盘）。
pub(crate) fn write_bytes_atomic(
    dst: &Path,
    tmp_prefix: &str,
    bytes: &[u8],
    sync: bool,
) -> std::io::Result<()> {
    if let Some(parent) = dst.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dst.with_file_name(format!(".{tmp_prefix}.{}.{}.tmp", std::process::id(), seq));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(bytes)?;
        if sync {
            file.sync_all()?;
        }
        drop(file);
        atomic_replace_file(&tmp_path, dst)
    })();

    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
}

/// 通过同目录临时文件中转并单步原子提交的方式安全复制文件，避免拷贝中途失败破坏已有目标。
pub(crate) fn atomic_copy_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let (Ok(canon_src), Ok(canon_dst)) = (std::fs::canonicalize(src), std::fs::canonicalize(dst)) {
        if canon_src == canon_dst {
            return Ok(());
        }
    }
    if let Some(parent) = dst.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let leaf = dst
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp_path = dst.with_file_name(format!(".rondo_copy_{}_{}_{}.tmp", std::process::id(), seq, leaf));

    let res = (|| -> std::io::Result<()> {
        std::fs::copy(src, &tmp_path)?;
        atomic_replace_file(&tmp_path, dst)
    })();

    if res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    res
}

/// 带硬体积上限读取本地文件；超过 `max_bytes` 时返回 `Ok(None)` 而非把超大文件读爆内存。
pub(crate) fn read_file_bounded(path: &Path, max_bytes: usize) -> std::io::Result<Option<Vec<u8>>> {
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "target is not a regular file",
        ));
    }
    if meta.len() > max_bytes as u64 {
        return Ok(None);
    }

    let file = File::open(path)?;
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    let limit = (max_bytes as u64).saturating_add(1);
    file.take(limit).read_to_end(&mut buf)?;
    if buf.len() > max_bytes {
        return Ok(None);
    }
    Ok(Some(buf))
}

/// 判定文件名主干是否命中 Windows 保留设备名（不区分大小写，包含带扩展点前缀如 `CON.foo`）。
pub(crate) fn is_windows_reserved_stem(stem: &str) -> bool {
    let trimmed = stem.trim();
    let base = trimmed.split('.').next().unwrap_or(trimmed).trim();
    let upper = base.to_ascii_uppercase();
    WINDOWS_RESERVED_NAMES.contains(&upper.as_str())
}

/// 清洗单段文件名主干：替换非法路径字符与控制字符，裁除首尾点号/空白，并转义 Windows 保留设备名。
pub(crate) fn sanitize_filename_stem(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_control() {
                '_'
            } else {
                match c {
                    '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
                    _ => c,
                }
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').trim().to_string();
    if trimmed.is_empty() {
        return String::new();
    }
    if is_windows_reserved_stem(&trimmed) {
        format!("_{trimmed}")
    } else {
        trimmed
    }
}

/// 统一计算曲目对应词封归档路径：独立曲目沿用同级同名主干；CUE 分轨统一使用 `{idx:02} - {title}.{ext}` 隔离防覆盖。
pub(crate) fn resolve_track_media_target_path(track: &Track, ext: &str) -> Result<PathBuf, String> {
    let audio_path = Path::new(&track.file_path);
    if track.cue_sheet_path.is_some() || track.cue_index.unwrap_or(0) > 0 {
        let parent = audio_path
            .parent()
            .ok_or_else(|| "无法定位曲目所在目录".to_string())?;
        let idx = track.cue_index.or(track.track_number).unwrap_or(1);
        let cleaned = sanitize_filename_stem(&track.title);
        let file_name = if cleaned.is_empty() {
            let audio_stem = audio_path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(sanitize_filename_stem)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "track".to_string());
            format!("{audio_stem}_track_{idx:02}.{ext}")
        } else {
            format!("{idx:02} - {cleaned}.{ext}")
        };
        Ok(parent.join(file_name))
    } else {
        Ok(audio_path.with_extension(ext))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_path_normalization_handles_unc_and_unicode() {
        assert_eq!(
            normalize_path_for_storage(r"\\?\UNC\Server\Share\Музыка\"),
            r"\\Server\Share\Музыка"
        );
        assert_eq!(
            normalize_path_key(r"\\?\UNC\Server\Share\Музыка\"),
            "//server/share/музыка"
        );
        assert_eq!(
            normalize_path_key(r"\\?\D:\Été\ÄÖÜ\Song.FLAC"),
            "d:/été/äöü/song.flac"
        );
        assert_eq!(normalize_path_for_storage(r"C:\"), r"C:\");
        assert_eq!(normalize_dir_prefix_key(r"C:\"), Some("c:/".to_string()));
        assert_eq!(
            normalize_dir_prefix_key(r"D:\Музыка\"),
            Some("d:/музыка/".to_string())
        );
        assert_eq!(
            normalize_win_path_str(r"\\?\UNC\Nas/Music/Test.flac"),
            r"\\Nas\Music\Test.flac"
        );
    }

    #[test]
    fn test_sanitize_filename_stem_blocks_control_and_reserved_names() {
        assert_eq!(sanitize_filename_stem("CON"), "_CON");
        assert_eq!(sanitize_filename_stem("nul.bak"), "_nul.bak");
        assert_eq!(sanitize_filename_stem("A\x00B\x1FC/D:E"), "A_B_C_D_E");
        assert_eq!(sanitize_filename_stem("..."), "");
    }

    #[test]
    fn test_read_file_bounded_and_atomic_copy() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rondo_fs_utils_{nanos}"));
        probe_dir_writable(&dir).unwrap();

        let src = dir.join("src.bin");
        let dst = dir.join("dst.bin");
        write_bytes_atomic(&src, "src", b"hello world", true).unwrap();
        assert_eq!(read_file_bounded(&src, 11).unwrap(), Some(b"hello world".to_vec()));
        assert_eq!(read_file_bounded(&src, 5).unwrap(), None);

        atomic_copy_file(&src, &dst).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"hello world");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
