use std::path::{Component, Path};

/// 归一化用于单实例隔离键的数据目录路径，消除分隔符、冗余 `.`/`..` 与大小写差异。
pub fn normalize_scope_key(data_dir: &Path) -> String {
    let raw = data_dir.to_string_lossy();
    let stripped = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    };

    let mut stack: Vec<String> = Vec::new();
    let mut prefix: Option<String> = None;
    let normalized_path = Path::new(&stripped);

    for comp in normalized_path.components() {
        match comp {
            Component::Prefix(p) => {
                prefix = Some(p.as_os_str().to_string_lossy().into_owned());
            }
            Component::RootDir => {
                if prefix.is_none() {
                    prefix = Some(String::new());
                }
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if !stack.is_empty() {
                    stack.pop();
                }
            }
            Component::Normal(seg) => {
                stack.push(seg.to_string_lossy().into_owned());
            }
        }
    }

    let mut out = if let Some(p) = prefix {
        if stack.is_empty() {
            format!("{p}\\")
        } else {
            format!("{p}\\{}", stack.join("\\"))
        }
    } else {
        stack.join("\\")
    };

    out = out.replace('/', "\\");
    while out.len() > 3 && out.ends_with('\\') {
        out.pop();
    }

    if cfg!(target_os = "windows") {
        out = out.to_lowercase();
    }
    out
}

/// 基于确定性 FNV-1a 64 位哈希生成按数据目录隔离的单实例标识。
pub fn instance_scope_id(data_dir: &Path) -> String {
    const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
    const FNV_PRIME: u64 = 0x00000100000001b3;

    let key = normalize_scope_key(data_dir);
    let mut hash = FNV_OFFSET_BASIS;
    for byte in key.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("com.rondo.player-{hash:016x}")
}

#[cfg(target_os = "windows")]
mod imp {
    use super::instance_scope_id;
    use parking_lot::Mutex;
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::AppHandle;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS, HANDLE, HWND,
        LPARAM, LRESULT, WPARAM,
    };
    use windows::Win32::System::DataExchange::COPYDATASTRUCT;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Threading::{CreateMutexW, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, ChangeWindowMessageFilterEx, CreateWindowExW, DefWindowProcW,
        DestroyWindow, FindWindowExW, GetWindowLongPtrW, GetWindowThreadProcessId,
        RegisterClassExW, SendMessageTimeoutW, SetWindowLongPtrW, CREATESTRUCTW, GWLP_USERDATA,
        HWND_MESSAGE, MSGFLT_ALLOW, SMTO_NORMAL, WINDOW_EX_STYLE, WINDOW_STYLE, WM_COPYDATA,
        WM_CREATE, WM_DESTROY, WNDCLASSEXW, WNDCLASS_STYLES,
    };

    const WMCOPYDATA_SINGLE_INSTANCE_DATA_NUL: usize = 1543;
    const MAX_COPYDATA_BYTES: u32 = 1024 * 1024;
    const FORWARD_TIMEOUT_MS: u32 = 10_000;

    type ForwardCallback = Box<dyn Fn(&AppHandle, Vec<String>, String) + Send + Sync + 'static>;

    struct UserData {
        app: AppHandle,
        callback: ForwardCallback,
    }

    pub struct SingleInstanceGuard {
        app: AppHandle,
        main_thread_id: u32,
        handles: Mutex<Option<(isize, isize)>>,
    }

    impl SingleInstanceGuard {
        pub fn release(&self) {
            if let Some((mutex, hwnd)) = self.handles.lock().take() {
                // CreateMutexW 以 bInitialOwner = false 创建，任意线程 CloseHandle 即可干净释放内核对象
                if mutex != 0 {
                    unsafe {
                        let _ = CloseHandle(HANDLE(mutex as *mut c_void));
                    }
                }
                if hwnd != 0 {
                    let current_tid = unsafe { GetCurrentThreadId() };
                    if current_tid == self.main_thread_id {
                        unsafe {
                            let _ = DestroyWindow(HWND(hwnd as *mut c_void));
                        }
                    } else {
                        let (tx, rx) = mpsc::channel::<()>();
                        if self
                            .app
                            .run_on_main_thread(move || {
                                unsafe {
                                    let _ = DestroyWindow(HWND(hwnd as *mut c_void));
                                }
                                let _ = tx.send(());
                            })
                            .is_ok()
                        {
                            let _ = rx.recv_timeout(Duration::from_millis(500));
                        }
                    }
                }
            }
        }
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            self.release();
        }
    }

    pub enum AcquireResult {
        Primary(SingleInstanceGuard),
        Forwarded,
    }

    fn encode_wide(s: impl AsRef<OsStr>) -> Vec<u16> {
        s.as_ref()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn forward_to_existing_instance(class_name: &[u16], window_name: &[u16]) {
        let mut hwnd = HWND::default();
        for _ in 0..40 {
            if let Ok(found) = unsafe {
                FindWindowExW(
                    HWND_MESSAGE,
                    None,
                    PCWSTR(class_name.as_ptr()),
                    PCWSTR(window_name.as_ptr()),
                )
            } {
                if !found.0.is_null() {
                    hwnd = found;
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }

        if !hwnd.0.is_null() {
            unsafe {
                let mut pid = 0u32;
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                if pid != 0 {
                    let _ = AllowSetForegroundWindow(pid);
                }

                let mut data = std::env::current_dir()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                for arg in std::env::args_os() {
                    data.push('\0');
                    data.push_str(&arg.to_string_lossy());
                }

                let bytes = data.as_bytes();
                let send_len = bytes.len().min(MAX_COPYDATA_BYTES as usize);
                let cds = COPYDATASTRUCT {
                    dwData: WMCOPYDATA_SINGLE_INSTANCE_DATA_NUL,
                    cbData: send_len as u32,
                    lpData: bytes.as_ptr() as *mut c_void,
                };

                let sent = SendMessageTimeoutW(
                    hwnd,
                    WM_COPYDATA,
                    WPARAM(0),
                    LPARAM(&cds as *const COPYDATASTRUCT as isize),
                    SMTO_NORMAL,
                    FORWARD_TIMEOUT_MS,
                    None,
                );
                if sent.0 == 0 {
                    tracing::warn!(
                        "单实例参数转发超时或失败 ({FORWARD_TIMEOUT_MS}ms, error {:?})",
                        GetLastError()
                    );
                }
            }
        } else {
            tracing::warn!("检测到同数据目录实例正在运行，但未在 1000ms 内定位消息窗口");
        }
    }

    pub fn acquire_or_forward<F>(app: AppHandle, data_dir: &Path, callback: F) -> AcquireResult
    where
        F: Fn(&AppHandle, Vec<String>, String) + Send + Sync + 'static,
    {
        let id = instance_scope_id(data_dir);
        let class_name = encode_wide(format!("{id}-sic"));
        let window_name = encode_wide(format!("{id}-siw"));
        let mutex_name = encode_wide(format!("{id}-sim"));
        let main_thread_id = unsafe { GetCurrentThreadId() };

        // bInitialOwner = false：仅靠内核对象引用计数表征活跃主实例，释放时无需线程绑定的 ReleaseMutex
        let hmutex = match unsafe { CreateMutexW(None, false, PCWSTR(mutex_name.as_ptr())) } {
            Ok(h) => h,
            Err(err) => {
                // 管理员主实例已创建同名互斥锁时，普通权限子实例会收到 ERROR_ACCESS_DENIED，必须转入参数转发而非双开
                if err.code() == ERROR_ACCESS_DENIED.to_hresult() {
                    forward_to_existing_instance(&class_name, &window_name);
                    return AcquireResult::Forwarded;
                }
                tracing::warn!("创建单实例互斥锁失败，降级继续启动: {err}");
                return AcquireResult::Primary(SingleInstanceGuard {
                    app,
                    main_thread_id,
                    handles: Mutex::new(None),
                });
            }
        };

        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            unsafe {
                let _ = CloseHandle(hmutex);
            }
            forward_to_existing_instance(&class_name, &window_name);
            return AcquireResult::Forwarded;
        }

        let userdata = Box::into_raw(Box::new(UserData {
            app: app.clone(),
            callback: Box::new(callback),
        }));

        let hwnd = create_event_target_window(&class_name, &window_name, userdata);
        if hwnd.0.is_null() {
            unsafe {
                drop(Box::from_raw(userdata));
            }
            tracing::warn!("创建单实例消息窗口失败，仍以主实例继续运行");
        }

        AcquireResult::Primary(SingleInstanceGuard {
            app,
            main_thread_id,
            handles: Mutex::new(Some((hmutex.0 as isize, hwnd.0 as isize))),
        })
    }

    unsafe extern "system" fn single_instance_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CREATE => {
                let cs = &*(lparam.0 as *const CREATESTRUCTW);
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, cs.lpCreateParams as isize);
                LRESULT(0)
            }
            WM_COPYDATA => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const UserData;
                if ptr.is_null() {
                    return LRESULT(0);
                }
                let cds = &*(lparam.0 as *const COPYDATASTRUCT);
                if cds.dwData != WMCOPYDATA_SINGLE_INSTANCE_DATA_NUL {
                    return LRESULT(1);
                }
                if cds.cbData > MAX_COPYDATA_BYTES {
                    tracing::warn!(
                        "忽略超大单实例 WM_COPYDATA 载荷 ({} bytes > {} bytes)",
                        cds.cbData,
                        MAX_COPYDATA_BYTES
                    );
                    return LRESULT(0);
                }
                let bytes = if cds.lpData.is_null() || cds.cbData == 0 {
                    &[][..]
                } else {
                    std::slice::from_raw_parts(cds.lpData as *const u8, cds.cbData as usize)
                };
                let data = String::from_utf8_lossy(bytes);
                let mut parts = data.split('\0');
                let cwd = parts.next().unwrap_or_default().to_string();
                let args: Vec<String> = parts.map(|s| s.to_string()).collect();

                let userdata = &*ptr;
                (userdata.callback)(&userdata.app, args, cwd);
                LRESULT(1)
            }
            WM_DESTROY => {
                let ptr = SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0) as *mut UserData;
                if !ptr.is_null() {
                    drop(Box::from_raw(ptr));
                }
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn create_event_target_window(
        class_name: &[u16],
        window_name: &[u16],
        userdata: *const UserData,
    ) -> HWND {
        unsafe {
            let hinstance = GetModuleHandleW(None).unwrap_or_default();
            let wnd_class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: WNDCLASS_STYLES(0),
                lpfnWndProc: Some(single_instance_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinstance.into(),
                hIcon: Default::default(),
                hCursor: Default::default(),
                hbrBackground: Default::default(),
                lpszMenuName: PCWSTR::null(),
                lpszClassName: PCWSTR(class_name.as_ptr()),
                hIconSm: Default::default(),
            };
            RegisterClassExW(&wnd_class);

            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(class_name.as_ptr()),
                PCWSTR(window_name.as_ptr()),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                hinstance,
                Some(userdata as *const c_void),
            );
            match hwnd {
                Ok(h) if !h.0.is_null() => {
                    // 放行低权限 Explorer 转发来的 WM_COPYDATA，避免管理员运行主实例时 UIPI 静默拦截
                    let _ = ChangeWindowMessageFilterEx(h, WM_COPYDATA, MSGFLT_ALLOW, None);
                    h
                }
                _ => HWND::default(),
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use std::path::Path;
    use tauri::AppHandle;

    pub struct SingleInstanceGuard;

    impl SingleInstanceGuard {
        pub fn release(&self) {}
    }

    pub enum AcquireResult {
        Primary(SingleInstanceGuard),
        Forwarded,
    }

    pub fn acquire_or_forward<F>(_app: AppHandle, _data_dir: &Path, _callback: F) -> AcquireResult
    where
        F: Fn(&AppHandle, Vec<String>, String) + Send + Sync + 'static,
    {
        AcquireResult::Primary(SingleInstanceGuard)
    }
}

pub use imp::{acquire_or_forward, AcquireResult, SingleInstanceGuard};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_instance_scope_id_isolates_distinct_data_dirs() {
        let installed = Path::new(r"C:\Users\Alice\AppData\Roaming\com.rondo.player");
        let portable_a = Path::new(r"D:\Apps\RondoPortable\data");
        let portable_b = Path::new(r"E:\USB\Rondo\data");

        let id_installed = instance_scope_id(installed);
        let id_a = instance_scope_id(portable_a);
        let id_b = instance_scope_id(portable_b);

        assert_ne!(id_installed, id_a);
        assert_ne!(id_installed, id_b);
        assert_ne!(id_a, id_b);
    }

    #[test]
    fn test_instance_scope_id_normalizes_equivalent_paths() {
        let p1 = Path::new(r"D:\Apps\Rondo\data\");
        let p2 = Path::new("d:/apps/rondo/data");
        let p3 = Path::new(r"\\?\D:\Apps\Rondo\.\data");

        assert_eq!(instance_scope_id(p1), instance_scope_id(p2));
        assert_eq!(instance_scope_id(p1), instance_scope_id(p3));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_normalize_scope_key_unicode_case() {
        let upper = Path::new(r"D:\MÜSIK\Rondo\data");
        let lower = Path::new(r"d:\müsik\rondo\data");
        assert_eq!(normalize_scope_key(upper), normalize_scope_key(lower));
    }
}
