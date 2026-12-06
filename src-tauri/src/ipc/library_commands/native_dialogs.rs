use std::path::{Path, PathBuf};
use tauri::{Manager, State};

use crate::ipc::commands::AppAudioState;
use crate::locale::{format_i18n, LocaleTextsState};

pub(super) fn normalize_win_path_str(raw: &str) -> String {
    let replaced = raw.replace('/', "\\");
    if let Some(stripped) = replaced.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{stripped}")
    } else if let Some(stripped) = replaced.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        replaced
    }
}

#[cfg(target_os = "windows")]
pub(super) fn run_file_open_dialog_on_sta_thread(
    owner_hwnd: Option<isize>,
    title: String,
    initial_dir: Option<PathBuf>,
    filters: Vec<(String, String)>,
    pick_folder: bool,
) -> Result<Option<PathBuf>, String> {
    std::thread::Builder::new()
        .name("rondo-file-dialog-sta".to_string())
        .spawn(move || {
            use std::ffi::c_void;
            use windows::core::{HSTRING, PCWSTR};
            use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
            use windows::Win32::System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            };
            use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
            use windows::Win32::UI::Shell::{
                FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName,
                FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST,
                FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
            };

            struct ComStaGuard(bool);
            impl Drop for ComStaGuard {
                fn drop(&mut self) {
                    if self.0 {
                        unsafe {
                            CoUninitialize();
                        }
                    }
                }
            }

            unsafe {
                let init_hr =
                    CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
                if init_hr.is_err() {
                    return Err(format!("初始化文件对话框 STA COM 失败: {init_hr:?}"));
                }
                let _com_guard = ComStaGuard(true);

                let dialog: IFileOpenDialog =
                    CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
                        .map_err(|e| format!("创建 Windows 选择器失败: {e}"))?;

                dialog
                    .SetTitle(&HSTRING::from(title.as_str()))
                    .map_err(|e| format!("设置选择器标题失败: {e}"))?;

                if let Ok(cur_opts) = dialog.GetOptions() {
                    let extra_opts = if pick_folder {
                        FOS_FORCEFILESYSTEM | FOS_PICKFOLDERS | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR
                    } else {
                        FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_NOCHANGEDIR
                    };
                    let _ = dialog.SetOptions(cur_opts | extra_opts);
                }

                if !pick_folder && !filters.is_empty() {
                    let wide_filters: Vec<(HSTRING, HSTRING)> = filters
                        .iter()
                        .map(|(name, spec)| (HSTRING::from(name.as_str()), HSTRING::from(spec.as_str())))
                        .collect();
                    let filter_specs: Vec<COMDLG_FILTERSPEC> = wide_filters
                        .iter()
                        .map(|(name, spec)| COMDLG_FILTERSPEC {
                            pszName: PCWSTR(name.as_ptr()),
                            pszSpec: PCWSTR(spec.as_ptr()),
                        })
                        .collect();
                    dialog
                        .SetFileTypes(&filter_specs)
                        .map_err(|e| format!("配置文件类型过滤失败: {e}"))?;
                    let _ = dialog.SetFileTypeIndex(1);
                }

                if let Some(dir) = initial_dir.as_deref() {
                    if dir.is_dir() {
                        let clean_dir = normalize_win_path_str(&dir.to_string_lossy());
                        if let Ok(folder_item) = SHCreateItemFromParsingName::<_, _, IShellItem>(
                            &HSTRING::from(clean_dir),
                            None,
                        ) {
                            let _ = dialog.SetFolder(&folder_item);
                        }
                    }
                }

                let hwnd = owner_hwnd
                    .map(|h| HWND(h as *mut c_void))
                    .unwrap_or_default();
                if let Err(err) = dialog.Show(hwnd) {
                    if err.code() == windows::core::HRESULT::from_win32(ERROR_CANCELLED.0) {
                        return Ok(None);
                    }
                    return Err(format!("打开选择器失败: {err}"));
                }

                let item = dialog
                    .GetResult()
                    .map_err(|e| format!("获取选中结果失败: {e}"))?;
                let pwstr = item
                    .GetDisplayName(SIGDN_FILESYSPATH)
                    .map_err(|e| format!("读取选中路径失败: {e}"))?;
                let selected = pwstr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(pwstr.0 as *const c_void));

                if selected.trim().is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(PathBuf::from(selected)))
                }
            }
        })
        .map_err(|e| format!("创建文件对话框 STA 线程失败: {e}"))?
        .join()
        .map_err(|_| "文件对话框 STA 线程异常中止".to_string())?
}

#[cfg(not(target_os = "windows"))]
pub(super) fn run_file_open_dialog_on_sta_thread(
    _owner_hwnd: Option<isize>,
    _title: String,
    _initial_dir: Option<PathBuf>,
    _filters: Vec<(String, String)>,
    _pick_folder: bool,
) -> Result<Option<PathBuf>, String> {
    Ok(None)
}

#[cfg(target_os = "windows")]
fn reveal_file_in_explorer_on_sta_thread(clean_path: String) -> Result<(), String> {
    std::thread::Builder::new()
        .name("rondo-reveal-explorer-sta".to_string())
        .spawn(move || {
            use windows::core::HSTRING;
            use windows::Win32::System::Com::{
                CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            };
            use windows::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems};

            struct ComStaGuard;
            impl Drop for ComStaGuard {
                fn drop(&mut self) {
                    unsafe {
                        CoUninitialize();
                    }
                }
            }

            unsafe {
                let init_hr =
                    CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
                if init_hr.is_err() {
                    return Err(format!("初始化资源管理器 STA COM 失败: {init_hr:?}"));
                }
                let _com_guard = ComStaGuard;

                let wide = HSTRING::from(clean_path.as_str());
                let pidl = ILCreateFromPathW(&wide);
                if pidl.is_null() {
                    return Err("无法解析文件路径为 Shell PIDL".to_string());
                }

                let res = SHOpenFolderAndSelectItems(pidl, None, 0);
                ILFree(Some(pidl));
                res.map_err(|e| format!("无法在资源管理器中定位文件: {e}"))
            }
        })
        .map_err(|e| format!("创建资源管理器定位线程失败: {e}"))?
        .join()
        .map_err(|_| "资源管理器定位线程异常中止".to_string())?
}

#[cfg(not(target_os = "windows"))]
fn reveal_file_in_explorer_on_sta_thread(_clean_path: String) -> Result<(), String> {
    Ok(())
}

/// 通过 Win32 原生 `IFileOpenDialog`（`FOS_PICKFOLDERS`）在独立 STA 线程呼出文件夹选择框。
#[tauri::command]
pub async fn pick_folder(
    app: tauri::AppHandle,
    locale_state: State<'_, LocaleTextsState>,
) -> Result<Option<String>, String> {
    let dialog_title = locale_state.snapshot().dialog.pick_folder_title;
    let owner_hwnd = app
        .get_webview_window("main")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize);

    let selected = tauri::async_runtime::spawn_blocking(move || {
        run_file_open_dialog_on_sta_thread(
            owner_hwnd,
            dialog_title,
            None,
            Vec::new(),
            true,
        )
    })
    .await
    .map_err(|e| format!("文件夹选择任务异常: {e}"))??;

    Ok(selected.map(|p| p.to_string_lossy().to_string()))
}

/// 在 Windows 资源管理器中定位并选中指定曲库文件（通过 `SHOpenFolderAndSelectItems` 原生 API，兼容空格与逗号）。
#[tauri::command]
pub async fn reveal_track_in_explorer(
    file_path: String,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let in_library = db
            .has_track_path(&file_path)
            .map_err(|e| format!("校验曲库路径失败: {e}"))?;
        if !in_library {
            return Err(format_i18n("libraryRevealNotInLibrary"));
        }

        let clean_path = normalize_win_path_str(&file_path);
        if !Path::new(&clean_path).exists() {
            return Err(format_i18n("libraryFileMissing"));
        }

        reveal_file_in_explorer_on_sta_thread(clean_path)
    })
    .await
    .map_err(|e| format!("定位文件任务调度失败: {e}"))?
}
