use std::collections::HashSet;
use serde::Serialize;

#[cfg(target_os = "windows")]
use crate::library::fs_utils::normalize_compare_path;
use crate::locale::format_i18n;
#[cfg(target_os = "windows")]
use crate::locale::format_i18n_param;

/// 支持注册为 Windows HKCU 文件关联的音频与分轨后缀白名单。
pub const SUPPORTED_EXTENSIONS: &[&str] = &["flac", "wav", "mp3", "ogg", "cue"];

#[cfg(target_os = "windows")]
const APP_PROG_ID: &str = "Rondo.Audio";
#[cfg(target_os = "windows")]
const LEGACY_PROG_ID: &str = "Rondo Audio File";
#[cfg(target_os = "windows")]
const APP_NAME: &str = "Rondo";

#[cfg(target_os = "windows")]
fn app_description(is_zh: bool) -> &'static str {
    if is_zh {
        "Rondo 本地无损音乐播放器"
    } else {
        "Rondo Local Lossless Music Player"
    }
}

#[cfg(target_os = "windows")]
fn prog_id_description(is_zh: bool) -> &'static str {
    if is_zh {
        "Rondo 音频文件"
    } else {
        "Rondo Audio File"
    }
}

/// 单个后缀的当前关联与默认应用状态。
#[derive(Clone, Debug, Serialize)]
pub struct FormatAssociationItem {
    pub ext: String,
    pub registered: bool,
    pub is_default: bool,
}

/// 完整的 HKCU 音频文件关联状态快照。
#[derive(Clone, Debug, Serialize)]
pub struct FileAssociationStatus {
    pub supported: bool,
    pub has_any_registered: bool,
    pub registered_exe_path: Option<String>,
    pub current_exe_path: String,
    pub path_mismatch: bool,
    pub items: Vec<FormatAssociationItem>,
}

/// 清洗并白名单过滤输入后缀列表，保持 `SUPPORTED_EXTENSIONS` 顺序并去重。
pub fn normalize_extensions(extensions: Vec<String>) -> Vec<String> {
    let requested: HashSet<String> = extensions
        .into_iter()
        .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|s| SUPPORTED_EXTENSIONS.contains(&s.as_str()))
        .collect();

    SUPPORTED_EXTENSIONS
        .iter()
        .filter(|ext| requested.contains(**ext))
        .map(|ext| (*ext).to_string())
        .collect()
}

/// 从注册表命令行字符串（如 `"D:\Rondo\Rondo.exe" "%1"`）中提取可执行文件路径。
pub fn extract_exe_path_from_command(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        let exe = rest[..end].trim();
        if exe.is_empty() {
            None
        } else {
            Some(exe.to_string())
        }
    } else {
        let first = trimmed.split_whitespace().next()?.trim();
        if first.is_empty() {
            None
        } else {
            Some(first.to_string())
        }
    }
}

/// 判断注册表 ProgID 是否属于 Rondo（精确匹配自注册 ProgID、历史 NSIS ProgID 与 Applications 项）。
pub fn matches_rondo_prog_id(prog: &str) -> bool {
    prog.eq_ignore_ascii_case("Rondo.Audio")
        || prog.eq_ignore_ascii_case("Rondo Audio File")
        || prog.eq_ignore_ascii_case("Applications\\rondo.exe")
}

#[cfg(target_os = "windows")]
mod win32_impl {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows::core::{PCWSTR, w};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, HWND, WIN32_ERROR};
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_SZ, RegCloseKey,
        RegCreateKeyW, RegDeleteKeyW, RegDeleteTreeW, RegDeleteValueW, RegOpenKeyExW,
        RegQueryValueExW, RegSetValueExW,
    };
    use windows::Win32::UI::Shell::{
        SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify, ShellExecuteW,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    struct RegKeyGuard(HKEY);

    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                unsafe {
                    let _ = RegCloseKey(self.0);
                }
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn win32_err_msg(action: &str, err: WIN32_ERROR) -> String {
        format_i18n_param(
            "fileAssocRegistryFailed",
            "detail",
            &format!("{action} (0x{:08X})", err.0),
        )
    }

    fn create_hkcu_subkey(subkey: &str) -> Result<RegKeyGuard, String> {
        let wide = to_wide_null(subkey);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegCreateKeyW(
                HKEY_CURRENT_USER,
                PCWSTR(wide.as_ptr()),
                &mut hkey,
            )
        };
        if status != WIN32_ERROR(0) {
            return Err(win32_err_msg(&format!("RegCreateKeyW {subkey}"), status));
        }
        Ok(RegKeyGuard(hkey))
    }

    fn open_hkcu_subkey(subkey: &str, access: windows::Win32::System::Registry::REG_SAM_FLAGS) -> Result<Option<RegKeyGuard>, String> {
        let wide = to_wide_null(subkey);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(wide.as_ptr()),
                0,
                access,
                &mut hkey,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != WIN32_ERROR(0) {
            return Err(win32_err_msg(&format!("RegOpenKeyExW {subkey}"), status));
        }
        Ok(Some(RegKeyGuard(hkey)))
    }

    fn set_reg_sz(hkey: HKEY, value_name: Option<&str>, data: &str) -> Result<(), String> {
        let name_wide = value_name.map(to_wide_null);
        let name_ptr = name_wide
            .as_ref()
            .map_or(PCWSTR::null(), |v| PCWSTR(v.as_ptr()));
        let data_wide = to_wide_null(data);
        let bytes = unsafe {
            std::slice::from_raw_parts(
                data_wide.as_ptr() as *const u8,
                data_wide.len() * std::mem::size_of::<u16>(),
            )
        };
        let status = unsafe { RegSetValueExW(hkey, name_ptr, 0, REG_SZ, Some(bytes)) };
        if status != WIN32_ERROR(0) {
            return Err(win32_err_msg("RegSetValueExW", status));
        }
        Ok(())
    }

    fn query_reg_sz(hkey: HKEY, value_name: Option<&str>) -> Option<String> {
        let name_wide = value_name.map(to_wide_null);
        let name_ptr = name_wide
            .as_ref()
            .map_or(PCWSTR::null(), |v| PCWSTR(v.as_ptr()));
        let mut reg_type = 0u32;
        let mut byte_len = 0u32;
        let query_len_status = unsafe {
            RegQueryValueExW(
                hkey,
                name_ptr,
                None,
                Some(&mut reg_type as *mut u32 as *mut _),
                None,
                Some(&mut byte_len),
            )
        };
        if query_len_status != WIN32_ERROR(0)
            || byte_len == 0
            || (reg_type != REG_SZ.0 && reg_type != REG_EXPAND_SZ.0)
        {
            return None;
        }

        let u16_len = (byte_len as usize).div_ceil(2);
        let mut buf = vec![0u16; u16_len];
        let mut read_bytes = (buf.len() * 2) as u32;
        let status = unsafe {
            RegQueryValueExW(
                hkey,
                name_ptr,
                None,
                Some(&mut reg_type as *mut u32 as *mut _),
                Some(buf.as_mut_ptr() as *mut u8),
                Some(&mut read_bytes),
            )
        };
        if status != WIN32_ERROR(0) || (reg_type != REG_SZ.0 && reg_type != REG_EXPAND_SZ.0) {
            return None;
        }
        let actual_u16_len = (read_bytes as usize / 2).min(buf.len());
        let slice = &buf[..actual_u16_len];
        let nul_trimmed = match slice.iter().position(|&c| c == 0) {
            Some(pos) => &slice[..pos],
            None => slice,
        };
        Some(std::ffi::OsString::from_wide(nul_trimmed).to_string_lossy().into_owned())
    }

    fn delete_reg_value_if_exists(subkey: &str, value_name: &str) -> Result<(), String> {
        let Some(guard) = open_hkcu_subkey(subkey, KEY_WRITE)? else {
            return Ok(());
        };
        let name_wide = to_wide_null(value_name);
        let status = unsafe { RegDeleteValueW(guard.0, PCWSTR(name_wide.as_ptr())) };
        if status != WIN32_ERROR(0) && status != ERROR_FILE_NOT_FOUND {
            return Err(win32_err_msg(
                &format!("RegDeleteValueW {subkey}\\{value_name}"),
                status,
            ));
        }
        Ok(())
    }

    fn delete_reg_tree_if_exists(subkey: &str) -> Result<(), String> {
        let wide = to_wide_null(subkey);
        let status = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(wide.as_ptr())) };
        if status != WIN32_ERROR(0) && status != ERROR_FILE_NOT_FOUND {
            return Err(win32_err_msg(&format!("RegDeleteTreeW {subkey}"), status));
        }
        Ok(())
    }

    fn notify_assoc_changed() {
        unsafe {
            SHChangeNotify(
                SHCNE_ASSOCCHANGED,
                SHCNF_IDLIST,
                None,
                None,
            );
        }
    }

    fn current_exe_string() -> Result<String, String> {
        let exe_path = std::env::current_exe()
            .map_err(|e| format_i18n_param("fileAssocExePathFailed", "detail", &e.to_string()))?;
        exe_path
            .to_str()
            .map(|s| s.to_string())
            .ok_or_else(|| format_i18n("fileAssocExePathInvalidUtf8"))
    }

    fn paths_equal_normalized(a: &str, b: &str) -> bool {
        normalize_compare_path(std::path::Path::new(a))
            == normalize_compare_path(std::path::Path::new(b))
    }

    fn read_command_exe_path(subkey: &str) -> Option<String> {
        let guard = open_hkcu_subkey(subkey, KEY_READ).ok().flatten()?;
        let cmd = query_reg_sz(guard.0, None)?;
        extract_exe_path_from_command(&cmd)
    }

    fn read_registered_exe_path() -> Option<String> {
        let cmd_subkey = format!("Software\\Classes\\{APP_PROG_ID}\\shell\\open\\command");
        read_command_exe_path(&cmd_subkey)
    }

    fn is_ext_registered_in_capabilities(ext: &str) -> bool {
        let assoc_subkey = format!("Software\\{APP_NAME}\\Capabilities\\FileAssociations");
        let Ok(Some(guard)) = open_hkcu_subkey(&assoc_subkey, KEY_READ) else {
            return false;
        };
        let dot_ext = format!(".{ext}");
        query_reg_sz(guard.0, Some(&dot_ext))
            .map(|val| val == APP_PROG_ID)
            .unwrap_or(false)
    }

    fn is_ext_user_default(ext: &str) -> bool {
        // Windows 11 24H2 优先读取 UserChoiceLatest\ProgId；存在时不再回退已过时的旧 UserChoice
        let latest_subkey = format!(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.{ext}\\UserChoiceLatest\\ProgId"
        );
        if let Ok(Some(guard)) = open_hkcu_subkey(&latest_subkey, KEY_READ) {
            if let Some(prog) = query_reg_sz(guard.0, Some("ProgId")) {
                return matches_rondo_prog_id(&prog);
            }
        }

        let user_choice_subkey = format!(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.{ext}\\UserChoice"
        );
        let Ok(Some(guard)) = open_hkcu_subkey(&user_choice_subkey, KEY_READ) else {
            return false;
        };
        query_reg_sz(guard.0, Some("ProgId"))
            .map(|prog| matches_rondo_prog_id(&prog))
            .unwrap_or(false)
    }

    pub fn get_file_association_status() -> Result<FileAssociationStatus, String> {
        let current_exe_path = current_exe_string()?;
        let registered_exe_path = read_registered_exe_path();
        let path_mismatch = registered_exe_path
            .as_ref()
            .map(|reg| !paths_equal_normalized(reg, &current_exe_path))
            .unwrap_or(false);

        let items: Vec<FormatAssociationItem> = SUPPORTED_EXTENSIONS
            .iter()
            .map(|&ext| {
                let registered = is_ext_registered_in_capabilities(ext);
                let is_default = is_ext_user_default(ext);
                FormatAssociationItem {
                    ext: ext.to_string(),
                    registered,
                    is_default,
                }
            })
            .collect();

        let has_any_registered =
            registered_exe_path.is_some() || items.iter().any(|item| item.registered);

        Ok(FileAssociationStatus {
            supported: true,
            has_any_registered,
            registered_exe_path,
            current_exe_path,
            path_mismatch,
            items,
        })
    }

    pub fn apply_file_associations(
        extensions: Vec<String>,
        is_zh: bool,
    ) -> Result<FileAssociationStatus, String> {
        let clean_exts = normalize_extensions(extensions);
        if clean_exts.is_empty() {
            return clear_file_associations();
        }

        let exe_str = current_exe_string()?;

        // 1. 注册 HKCU ProgID（定义图标与打开命令）
        let prog_subkey = format!("Software\\Classes\\{APP_PROG_ID}");
        let prog_key = create_hkcu_subkey(&prog_subkey)?;
        set_reg_sz(prog_key.0, None, prog_id_description(is_zh))?;

        let icon_key = create_hkcu_subkey(&format!("{prog_subkey}\\DefaultIcon"))?;
        set_reg_sz(icon_key.0, None, &format!("\"{exe_str}\",0"))?;

        let cmd_key = create_hkcu_subkey(&format!("{prog_subkey}\\shell\\open\\command"))?;
        set_reg_sz(cmd_key.0, None, &format!("\"{exe_str}\" \"%1\""))?;

        // 2. 注册 Windows 10/11 应用能力列表（让 Rondo 出现在系统“默认应用”列表中）
        let cap_subkey = format!("Software\\{APP_NAME}\\Capabilities");
        let cap_key = create_hkcu_subkey(&cap_subkey)?;
        set_reg_sz(cap_key.0, Some("ApplicationName"), APP_NAME)?;
        set_reg_sz(cap_key.0, Some("ApplicationDescription"), app_description(is_zh))?;
        set_reg_sz(cap_key.0, Some("ApplicationIcon"), &format!("\"{exe_str}\",0"))?;

        let assoc_subkey = format!("{cap_subkey}\\FileAssociations");
        let assoc_key = create_hkcu_subkey(&assoc_subkey)?;

        let reg_apps_key = create_hkcu_subkey("Software\\RegisteredApplications")?;
        set_reg_sz(reg_apps_key.0, Some(APP_NAME), &cap_subkey)?;

        // 3. 写入选中的后缀并清理取消勾选的旧后缀绑定
        let selected_set: HashSet<&str> = clean_exts.iter().map(|s| s.as_str()).collect();
        for &ext in SUPPORTED_EXTENSIONS {
            let dot_ext = format!(".{ext}");
            let open_with_subkey = format!("Software\\Classes\\{dot_ext}\\OpenWithProgids");
            if selected_set.contains(ext) {
                let open_with_key = create_hkcu_subkey(&open_with_subkey)?;
                set_reg_sz(open_with_key.0, Some(APP_PROG_ID), "")?;
                set_reg_sz(assoc_key.0, Some(&dot_ext), APP_PROG_ID)?;
            } else {
                delete_reg_value_if_exists(&assoc_subkey, &dot_ext)?;
                delete_reg_value_if_exists(&open_with_subkey, APP_PROG_ID)?;
            }
        }

        notify_assoc_changed();
        get_file_association_status()
    }

    pub fn clear_file_associations() -> Result<FileAssociationStatus, String> {
        delete_reg_tree_if_exists(&format!("Software\\Classes\\{APP_PROG_ID}"))?;
        delete_reg_tree_if_exists(&format!("Software\\Classes\\{LEGACY_PROG_ID}"))?;
        if let Ok(current_exe) = current_exe_string() {
            let app_cmd_subkey = "Software\\Classes\\Applications\\Rondo.exe\\shell\\open\\command";
            if let Some(app_exe) = read_command_exe_path(app_cmd_subkey) {
                if paths_equal_normalized(&app_exe, &current_exe)
                    || !std::path::Path::new(&app_exe).is_file()
                {
                    delete_reg_tree_if_exists("Software\\Classes\\Applications\\Rondo.exe")?;
                }
            }
        }
        delete_reg_tree_if_exists(&format!("Software\\{APP_NAME}\\Capabilities"))?;
        let app_root_wide = to_wide_null(&format!("Software\\{APP_NAME}"));
        unsafe {
            // 仅当 Software\Rondo 为空键时清理，保留可能存在的其他应用设置子键
            let _ = RegDeleteKeyW(HKEY_CURRENT_USER, PCWSTR(app_root_wide.as_ptr()));
        }
        delete_reg_value_if_exists("Software\\RegisteredApplications", APP_NAME)?;

        for &ext in SUPPORTED_EXTENSIONS {
            let open_with_subkey = format!("Software\\Classes\\.{ext}\\OpenWithProgids");
            delete_reg_value_if_exists(&open_with_subkey, APP_PROG_ID)?;
            delete_reg_value_if_exists(&open_with_subkey, LEGACY_PROG_ID)?;
        }

        notify_assoc_changed();
        get_file_association_status()
    }

    pub fn repair_association_path_if_needed() {
        #[cfg(not(debug_assertions))]
        {
            let Ok(current_exe) = current_exe_string() else {
                return;
            };
            let Some(registered_exe) = read_registered_exe_path() else {
                return;
            };
            if paths_equal_normalized(&registered_exe, &current_exe) {
                return;
            }
            // 原已注册的 exe 仍存在时不静默抢占（避免临时运行便携版劫持安装版关联）
            if std::path::Path::new(&registered_exe).is_file() {
                return;
            }

            let prog_subkey = format!("Software\\Classes\\{APP_PROG_ID}");
            if let Ok(icon_key) = create_hkcu_subkey(&format!("{prog_subkey}\\DefaultIcon")) {
                let _ = set_reg_sz(icon_key.0, None, &format!("\"{current_exe}\",0"));
            }
            if let Ok(cmd_key) = create_hkcu_subkey(&format!("{prog_subkey}\\shell\\open\\command")) {
                let _ = set_reg_sz(cmd_key.0, None, &format!("\"{current_exe}\" \"%1\""));
            }
            let cap_subkey = format!("Software\\{APP_NAME}\\Capabilities");
            if let Ok(Some(cap_key)) = open_hkcu_subkey(&cap_subkey, KEY_WRITE) {
                let _ = set_reg_sz(cap_key.0, Some("ApplicationIcon"), &format!("\"{current_exe}\",0"));
            }
            notify_assoc_changed();
            tracing::info!(
                "检测到关联路径漂移，已更新 HKCU 关联命令路径: {} -> {}",
                registered_exe,
                current_exe
            );
        }
    }

    pub fn open_windows_default_apps() -> Result<(), String> {
        let deep_link_ret = unsafe {
            ShellExecuteW(
                HWND::default(),
                w!("open"),
                w!("ms-settings:defaultapps?registeredAppUser=Rondo"),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (deep_link_ret.0 as usize) > 32 {
            return Ok(());
        }

        let fallback_ret = unsafe {
            ShellExecuteW(
                HWND::default(),
                w!("open"),
                w!("ms-settings:defaultapps"),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (fallback_ret.0 as usize) <= 32 {
            return Err(format_i18n_param(
                "fileAssocOpenSettingsFailed",
                "detail",
                &(fallback_ret.0 as usize).to_string(),
            ));
        }
        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
mod win32_impl {
    use super::*;

    pub fn get_file_association_status() -> Result<FileAssociationStatus, String> {
        let current_exe_path = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let items = SUPPORTED_EXTENSIONS
            .iter()
            .map(|&ext| FormatAssociationItem {
                ext: ext.to_string(),
                registered: false,
                is_default: false,
            })
            .collect();
        Ok(FileAssociationStatus {
            supported: false,
            has_any_registered: false,
            registered_exe_path: None,
            current_exe_path,
            path_mismatch: false,
            items,
        })
    }

    pub fn apply_file_associations(
        _extensions: Vec<String>,
        _is_zh: bool,
    ) -> Result<FileAssociationStatus, String> {
        Err(format_i18n("fileAssocUnsupported"))
    }

    pub fn clear_file_associations() -> Result<FileAssociationStatus, String> {
        get_file_association_status()
    }

    pub fn repair_association_path_if_needed() {}

    pub fn open_windows_default_apps() -> Result<(), String> {
        Err(format_i18n("fileAssocOpenUnsupported"))
    }
}

pub use win32_impl::{
    apply_file_associations, clear_file_associations, get_file_association_status,
    open_windows_default_apps, repair_association_path_if_needed,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_extensions() {
        let input = vec![
            ".MP3".to_string(),
            "flac".to_string(),
            "  ogg ".to_string(),
            "mp4".to_string(),
            "mp3".to_string(),
            ".Cue".to_string(),
        ];
        assert_eq!(
            normalize_extensions(input),
            vec![
                "flac".to_string(),
                "mp3".to_string(),
                "ogg".to_string(),
                "cue".to_string(),
            ]
        );
    }

    #[test]
    fn test_extract_exe_path_from_command() {
        assert_eq!(
            extract_exe_path_from_command(r#""D:\Apps\Rondo\Rondo.exe" "%1""#),
            Some(r"D:\Apps\Rondo\Rondo.exe".to_string())
        );
        assert_eq!(
            extract_exe_path_from_command(r#"C:\Rondo\rondo.exe %1"#),
            Some(r"C:\Rondo\rondo.exe".to_string())
        );
        assert_eq!(extract_exe_path_from_command("   "), None);
    }

    #[test]
    fn test_matches_rondo_prog_id() {
        assert!(matches_rondo_prog_id("Rondo.Audio"));
        assert!(matches_rondo_prog_id("rondo.audio"));
        assert!(matches_rondo_prog_id("Rondo Audio File"));
        assert!(matches_rondo_prog_id(r"Applications\rondo.exe"));
        assert!(!matches_rondo_prog_id("RondoEditor.Doc"));
        assert!(!matches_rondo_prog_id("RondomPlayer"));
        assert!(!matches_rondo_prog_id("Rondo.Audio.v2"));
    }
}
