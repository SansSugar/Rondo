use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::Manager;

use crate::locale::is_system_chinese;
use crate::single_instance;

const MAX_CRASH_LOG_BYTES: usize = 256 * 1024;
const KEEP_CRASH_LOG_TAIL_BYTES: usize = 192 * 1024;

/// 将 UNIX 秒数格式化为 `YYYY-MM-DD HH:MM:SS UTC`（无外部时间库依赖，基于 Howard Hinnant civil-from-days 算法）。
fn format_utc_timestamp(unix_secs: u64) -> String {
    let secs_of_day = unix_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let min = (secs_of_day % 3_600) / 60;
    let sec = secs_of_day % 60;

    let z = (unix_secs / 86_400) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02} {hour:02}:{min:02}:{sec:02} UTC")
}

/// 以附带 UTC 时间戳与软件版本的有界追加模式写入崩溃/致命错误日志，超过 256 KiB 时截断保留最近记录。
pub(crate) fn append_bounded_crash_log(log_path: &Path, level: &str, message: &str) {
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let ts = format_utc_timestamp(now_secs);
    let version = env!("CARGO_PKG_VERSION");
    let entry = format!("[{ts}] [v{version}] [{level}] {message}\n");

    let existing_len = std::fs::metadata(log_path).map(|m| m.len() as usize).unwrap_or(0);
    if existing_len.saturating_add(entry.len()) > MAX_CRASH_LOG_BYTES {
        let mut kept = Vec::new();
        if let Ok(existing) = std::fs::read(log_path) {
            let keep_target = KEEP_CRASH_LOG_TAIL_BYTES.saturating_sub(entry.len());
            if keep_target > 0 && existing.len() > keep_target {
                let start = existing.len() - keep_target;
                let slice = &existing[start..];
                let aligned = slice
                    .iter()
                    .position(|&b| b == b'\n')
                    .map(|idx| &slice[idx + 1..])
                    .unwrap_or(slice);
                kept.extend_from_slice(aligned);
            } else if keep_target > 0 {
                kept.extend_from_slice(&existing);
            }
        }
        kept.extend_from_slice(entry.as_bytes());
        let _ = std::fs::write(log_path, kept);
        return;
    }

    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = file.write_all(entry.as_bytes());
    }
}

fn cleanup_guard_and_exit(app: &tauri::AppHandle, code: i32) -> ! {
    if let Some(guard) = app.try_state::<single_instance::SingleInstanceGuard>() {
        guard.release();
    }
    app.cleanup_before_exit();
    std::process::exit(code);
}

#[cfg(target_os = "windows")]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(target_os = "windows")]
pub(crate) fn has_webview2_runtime(exe_dir: &Path) -> bool {
    if exe_dir.join("msedgewebview2.exe").is_file() {
        return true;
    }

    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, REG_SZ,
    };

    fn query_non_empty_pv(root: HKEY, subkey: &str) -> bool {
        let wide_key = to_wide_null(subkey);
        let wide_val = to_wide_null("pv");
        let mut hkey = HKEY::default();
        let open_res =
            unsafe { RegOpenKeyExW(root, PCWSTR(wide_key.as_ptr()), 0, KEY_READ, &mut hkey) };
        if open_res.0 != 0 || hkey.is_invalid() {
            return false;
        }

        let mut reg_type = 0u32;
        let mut byte_len = 0u32;
        let query_res = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(wide_val.as_ptr()),
                None,
                Some(&mut reg_type as *mut u32 as *mut _),
                None,
                Some(&mut byte_len),
            )
        };

        let mut has_value = false;
        if query_res.0 == 0 && reg_type == REG_SZ.0 && byte_len > 2 {
            let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
            let mut read_bytes = (buf.len() * 2) as u32;
            let read_res = unsafe {
                RegQueryValueExW(
                    hkey,
                    PCWSTR(wide_val.as_ptr()),
                    None,
                    Some(&mut reg_type as *mut u32 as *mut _),
                    Some(buf.as_mut_ptr() as *mut u8),
                    Some(&mut read_bytes),
                )
            };
            if read_res.0 == 0 {
                let actual_u16 = (read_bytes as usize / 2).min(buf.len());
                let ver = String::from_utf16_lossy(&buf[..actual_u16]);
                let trimmed = ver.trim_end_matches('\0').trim();
                has_value = !trimmed.is_empty() && trimmed != "0.0.0.0";
            }
        }

        unsafe {
            let _ = RegCloseKey(hkey);
        }
        has_value
    }

    const CLIENT_SUBKEY_WOW64: &str =
        r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    const CLIENT_SUBKEY_NATIVE: &str =
        r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

    query_non_empty_pv(HKEY_LOCAL_MACHINE, CLIENT_SUBKEY_WOW64)
        || query_non_empty_pv(HKEY_LOCAL_MACHINE, CLIENT_SUBKEY_NATIVE)
        || query_non_empty_pv(HKEY_CURRENT_USER, CLIENT_SUBKEY_NATIVE)
}

#[cfg(target_os = "windows")]
pub(crate) fn prompt_missing_webview2_and_exit(app: &tauri::AppHandle) -> ! {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO, SW_SHOWNORMAL,
    };

    const WEBVIEW2_URL: &str = "https://developer.microsoft.com/microsoft-edge/webview2/";
    let is_zh = is_system_chinese();
    let title = to_wide_null(if is_zh {
        "Rondo 缺少 WebView2 运行环境"
    } else {
        "Rondo - WebView2 Runtime Missing"
    });
    let body = to_wide_null(if is_zh {
        "未检测到 Microsoft Edge WebView2 Runtime，Rondo 需要此组件才能正常显示界面。\n\n\
         是否立即打开微软官方下载页面？\n\
         请在页面中下载并安装「常青引导程序」，完成后重新启动 Rondo 即可。"
    } else {
        "Microsoft Edge WebView2 Runtime was not detected. Rondo requires it to display its interface.\n\n\
         Open Microsoft's official download page now?\n\
         Download and install the Evergreen Bootstrapper, then relaunch Rondo."
    });

    let choice = unsafe {
        MessageBoxW(
            None,
            PCWSTR(body.as_ptr()),
            PCWSTR(title.as_ptr()),
            MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND,
        )
    };

    if choice == IDYES {
        let url_wide = to_wide_null(WEBVIEW2_URL);
        unsafe {
            ShellExecuteW(
                HWND::default(),
                w!("open"),
                PCWSTR(url_wide.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            );
        }
    }

    cleanup_guard_and_exit(app, 1);
}

pub(crate) fn show_startup_fatal_error(
    app: &tauri::AppHandle,
    log_path: &Path,
    message: &str,
) -> ! {
    append_bounded_crash_log(log_path, "FATAL", message);
    eprintln!("FATAL: {message}");

    #[cfg(target_os = "windows")]
    {
        use windows::core::PCWSTR;
        use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

        let is_zh = is_system_chinese();
        let title = to_wide_null(if is_zh {
            "Rondo 启动失败"
        } else {
            "Rondo Startup Error"
        });
        let body = to_wide_null(&if is_zh {
            format!("{message}\n\n错误日志已写入:\n{}", log_path.display())
        } else {
            format!("{message}\n\nError log written to:\n{}", log_path.display())
        });
        unsafe {
            MessageBoxW(
                None,
                PCWSTR(body.as_ptr()),
                PCWSTR(title.as_ptr()),
                MB_OK | MB_ICONERROR,
            );
        }
    }

    cleanup_guard_and_exit(app, 1);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_format_utc_timestamp() {
        assert_eq!(format_utc_timestamp(0), "1970-01-01 00:00:00 UTC");
        assert_eq!(format_utc_timestamp(1_700_000_000), "2023-11-14 22:13:20 UTC");
    }

    #[test]
    fn test_append_bounded_crash_log_truncates_safely() {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("rondo_crash_log_test_{}.log", std::process::id()));
        let _ = std::fs::remove_file(&path);

        append_bounded_crash_log(&path, "PANIC", "first failure");
        append_bounded_crash_log(&path, "FATAL", "second failure");
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(content.contains("[PANIC] first failure"));
        assert!(content.contains("[FATAL] second failure"));

        // 写入超额体积验证有界截断
        let big_line = "x".repeat(120 * 1024);
        append_bounded_crash_log(&path, "PANIC", &big_line);
        append_bounded_crash_log(&path, "PANIC", &big_line);
        append_bounded_crash_log(&path, "PANIC", "latest marker");
        let after = std::fs::read_to_string(&path).unwrap();
        assert!(after.len() <= MAX_CRASH_LOG_BYTES);
        assert!(after.contains("latest marker"));

        let _ = std::fs::remove_file(&path);
    }
}
