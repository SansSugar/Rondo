use std::path::{Path, PathBuf};
use tauri::Manager;

use crate::library::fs_utils::probe_dir_writable;

const APP_DATA_FOLDER_NAME: &str = "Rondo";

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

    pub fn covers_cache_dir(&self) -> PathBuf {
        self.data_dir.join("cache").join("covers")
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.data_dir.join("updates")
    }
}

/// 判定当前是否强制要求便携模式（Debug 开发构建或存在 `.portable` 显式标记）。
fn is_forced_portable_mode(exe_dir: &Path, is_debug: bool) -> bool {
    is_debug || exe_dir.join(".portable").exists()
}

/// 判定当前是否应当进入便携模式。
///
/// 开发构建（`is_debug = true`）始终启用便携模式，防止调试时污染本机已安装版的 AppData；
/// Release 构建当可执行文件同级存在 `.portable` 标记或 `data` 目录时启用便携模式。
pub fn should_use_portable_mode(exe_dir: &Path, is_debug: bool) -> bool {
    is_forced_portable_mode(exe_dir, is_debug) || exe_dir.join("data").is_dir()
}

fn non_empty_path_opt(path: Option<PathBuf>) -> Option<PathBuf> {
    path.filter(|p| !p.as_os_str().is_empty())
}

fn resolve_installed_dirs(
    roaming_data_base: Option<PathBuf>,
    appdata_env: Option<PathBuf>,
    local_appdata_env: Option<PathBuf>,
    exe_dir: &Path,
) -> (PathBuf, PathBuf) {
    let data_dir = non_empty_path_opt(roaming_data_base)
        .or_else(|| non_empty_path_opt(appdata_env))
        .or_else(|| non_empty_path_opt(local_appdata_env))
        .map(|base| base.join(APP_DATA_FOLDER_NAME))
        .unwrap_or_else(|| exe_dir.join("data"));
    // 统一收口到 Roaming\Rondo\webview，避免与 NSIS 仅当前用户默认安装目录 (%LOCALAPPDATA%\Rondo) 重叠
    let webview_dir = data_dir.join("webview");
    (data_dir, webview_dir)
}

/// 解析应用运行期数据目录与 WebView2 缓存目录。
pub fn resolve_app_paths(app: &tauri::AppHandle) -> AppPaths {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));

    let forced_portable = is_forced_portable_mode(&exe_dir, cfg!(debug_assertions));
    if forced_portable {
        let data_dir = exe_dir.join("data");
        let webview_dir = data_dir.join("webview");
        return AppPaths {
            is_portable: true,
            data_dir,
            webview_dir,
            exe_dir,
        };
    }

    if exe_dir.join("data").is_dir() {
        let portable_data_dir = exe_dir.join("data");
        match probe_dir_writable(&portable_data_dir) {
            Ok(()) => {
                let webview_dir = portable_data_dir.join("webview");
                return AppPaths {
                    is_portable: true,
                    data_dir: portable_data_dir,
                    webview_dir,
                    exe_dir,
                };
            }
            Err(err) => {
                tracing::warn!(
                    "检测到同级 data 目录 ({}) 不可写，非强制便携模式下安全回退至用户数据目录: {err}",
                    portable_data_dir.display()
                );
            }
        }
    }

    let appdata_env = std::env::var_os("APPDATA").map(PathBuf::from);
    let local_appdata_env = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let (data_dir, webview_dir) = resolve_installed_dirs(
        app.path().data_dir().ok(),
        appdata_env,
        local_appdata_env,
        &exe_dir,
    );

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
        assert_eq!(
            paths.covers_cache_dir(),
            PathBuf::from("D:/Rondo/data/cache/covers")
        );
    }

    #[test]
    fn test_resolve_installed_dirs() {
        let exe_dir = PathBuf::from("C:/Program Files/Rondo");
        let (data_dir, webview_dir) = resolve_installed_dirs(
            Some(PathBuf::from("C:/Users/Test/AppData/Roaming")),
            Some(PathBuf::from("C:/Env/Roaming")),
            Some(PathBuf::from("C:/Env/Local")),
            &exe_dir,
        );
        assert_eq!(data_dir, PathBuf::from("C:/Users/Test/AppData/Roaming/Rondo"));
        assert_eq!(
            webview_dir,
            PathBuf::from("C:/Users/Test/AppData/Roaming/Rondo/webview")
        );

        let (appdata_data, appdata_webview) = resolve_installed_dirs(
            None,
            Some(PathBuf::from("C:/Env/Roaming")),
            Some(PathBuf::from("C:/Env/Local")),
            &exe_dir,
        );
        assert_eq!(appdata_data, PathBuf::from("C:/Env/Roaming/Rondo"));
        assert_eq!(appdata_webview, PathBuf::from("C:/Env/Roaming/Rondo/webview"));

        let (local_data, local_webview) = resolve_installed_dirs(
            None,
            None,
            Some(PathBuf::from("C:/Env/Local")),
            &exe_dir,
        );
        assert_eq!(local_data, PathBuf::from("C:/Env/Local/Rondo"));
        assert_eq!(local_webview, PathBuf::from("C:/Env/Local/Rondo/webview"));

        let (fallback_data, fallback_webview) =
            resolve_installed_dirs(None, None, None, &exe_dir);
        assert_eq!(fallback_data, PathBuf::from("C:/Program Files/Rondo/data"));
        assert_eq!(
            fallback_webview,
            PathBuf::from("C:/Program Files/Rondo/data/webview")
        );
    }
}
