use std::path::{Path, PathBuf};
use serde::Serialize;
use tauri::Manager;

/// 前端展示用的运行时路径与模式信息快照。
#[derive(Clone, Debug, Serialize)]
pub struct AppRuntimeInfo {
    pub version: String,
    pub is_portable: bool,
    pub data_dir: String,
    pub webview_dir: String,
    pub exe_path: String,
}

/// 统一的应用路径解析结果（按便携模式 / 安装模式隔离业务数据与 WebView2 缓存）。
#[derive(Clone, Debug)]
pub struct AppPaths {
    pub is_portable: bool,
    pub data_dir: PathBuf,
    pub webview_dir: PathBuf,
    pub exe_dir: PathBuf,
}

impl AppPaths {
    pub fn config_path(&self) -> PathBuf {
        self.data_dir.join("config.json")
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join("library.db")
    }

    pub fn playlists_dir(&self) -> PathBuf {
        self.data_dir.join("playlists")
    }

    pub fn panic_log_path(&self) -> PathBuf {
        self.data_dir.join("panic.log")
    }
}

/// 判定当前是否应当进入便携模式。
///
/// 开发构建（`is_debug = true`）始终启用便携模式，防止调试时污染本机已安装版的 AppData；
/// Release 构建当可执行文件同级存在 `.portable` 标记或 `data` 目录时启用便携模式。
pub fn should_use_portable_mode(exe_dir: &Path, is_debug: bool) -> bool {
    if is_debug {
        return true;
    }
    exe_dir.join(".portable").exists() || exe_dir.join("data").is_dir()
}

/// 解析应用运行期数据目录与 WebView2 缓存目录。
pub fn resolve_app_paths(app: &tauri::AppHandle) -> AppPaths {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));

    if should_use_portable_mode(&exe_dir, cfg!(debug_assertions)) {
        let data_dir = exe_dir.join("data");
        let webview_dir = data_dir.join("webview");
        return AppPaths {
            is_portable: true,
            data_dir,
            webview_dir,
            exe_dir,
        };
    }

    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| exe_dir.join("data"));
    let webview_dir = app
        .path()
        .app_local_data_dir()
        .map(|d| d.join("webview"))
        .unwrap_or_else(|_| data_dir.join("webview"));

    AppPaths {
        is_portable: false,
        data_dir,
        webview_dir,
        exe_dir,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rondo_app_paths_{label}_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_should_use_portable_mode() {
        let dir_empty = make_temp_dir("empty");
        assert!(!should_use_portable_mode(&dir_empty, false));
        assert!(should_use_portable_mode(&dir_empty, true));

        let dir_dot_portable = make_temp_dir("dot_portable");
        File::create(dir_dot_portable.join(".portable")).unwrap();
        assert!(should_use_portable_mode(&dir_dot_portable, false));

        let dir_with_data = make_temp_dir("with_data");
        std::fs::create_dir_all(dir_with_data.join("data")).unwrap();
        assert!(should_use_portable_mode(&dir_with_data, false));

        let dir_with_data_file = make_temp_dir("with_data_file");
        File::create(dir_with_data_file.join("data")).unwrap();
        assert!(!should_use_portable_mode(&dir_with_data_file, false));

        let _ = std::fs::remove_dir_all(&dir_empty);
        let _ = std::fs::remove_dir_all(&dir_dot_portable);
        let _ = std::fs::remove_dir_all(&dir_with_data);
        let _ = std::fs::remove_dir_all(&dir_with_data_file);
    }

    #[test]
    fn test_app_paths_derived_locations() {
        let paths = AppPaths {
            is_portable: true,
            data_dir: PathBuf::from("D:/Rondo/data"),
            webview_dir: PathBuf::from("D:/Rondo/data/webview"),
            exe_dir: PathBuf::from("D:/Rondo"),
        };
        assert_eq!(paths.config_path(), PathBuf::from("D:/Rondo/data/config.json"));
        assert_eq!(paths.db_path(), PathBuf::from("D:/Rondo/data/library.db"));
        assert_eq!(paths.playlists_dir(), PathBuf::from("D:/Rondo/data/playlists"));
        assert_eq!(paths.panic_log_path(), PathBuf::from("D:/Rondo/data/panic.log"));
    }
}
