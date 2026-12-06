use std::time::{Duration, Instant};

const TASKBAR_THROTTLE_MS: u64 = 250;
const TASKBAR_PERMILLE_STEP: u64 = 5;

/// 任务栏图标进度条状态模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskbarProgressMode {
    None,
    Normal,
    Paused,
}

/// 任务栏进度刷新节流与可见性脏标记状态。
#[derive(Debug)]
pub struct TaskbarThrottleState {
    last_mode: TaskbarProgressMode,
    last_permille: u64,
    last_sent_at: Option<Instant>,
    pub latest_mode: TaskbarProgressMode,
    pub latest_pos_ms: u32,
    pub latest_dur_ms: u32,
    pub dirty_while_hidden: bool,
}

impl Default for TaskbarThrottleState {
    fn default() -> Self {
        Self {
            last_mode: TaskbarProgressMode::None,
            last_permille: 0,
            last_sent_at: None,
            latest_mode: TaskbarProgressMode::None,
            latest_pos_ms: 0,
            latest_dur_ms: 0,
            dirty_while_hidden: false,
        }
    }
}

impl TaskbarThrottleState {
    pub fn compute_mode(is_playing: bool, has_track: bool) -> TaskbarProgressMode {
        if !has_track {
            TaskbarProgressMode::None
        } else if is_playing {
            TaskbarProgressMode::Normal
        } else {
            TaskbarProgressMode::Paused
        }
    }

    pub fn compute_permille(pos_ms: u32, dur_ms: u32) -> u64 {
        if dur_ms == 0 {
            return 0;
        }
        ((pos_ms.min(dur_ms) as u64) * 1000) / (dur_ms as u64)
    }

    /// 评估本次进度更新是否需要下发至任务栏；`force` 为 `true`（切歌/Seek/恢复显示）时绕过节流。
    pub fn should_dispatch(
        &mut self,
        mode: TaskbarProgressMode,
        pos_ms: u32,
        dur_ms: u32,
        now: Instant,
        force: bool,
    ) -> bool {
        self.latest_mode = mode;
        self.latest_pos_ms = pos_ms;
        self.latest_dur_ms = dur_ms;

        let permille = Self::compute_permille(pos_ms, dur_ms);
        if force || mode != self.last_mode {
            self.last_mode = mode;
            self.last_permille = permille;
            self.last_sent_at = Some(now);
            return true;
        }

        if mode == TaskbarProgressMode::None {
            return false;
        }

        let elapsed_ok = self
            .last_sent_at
            .map(|t| now.duration_since(t) >= Duration::from_millis(TASKBAR_THROTTLE_MS))
            .unwrap_or(true);
        let delta_ok = permille.abs_diff(self.last_permille) >= TASKBAR_PERMILLE_STEP;

        if elapsed_ok && delta_ok {
            self.last_permille = permille;
            self.last_sent_at = Some(now);
            return true;
        }

        false
    }
}

#[cfg(target_os = "windows")]
mod win_impl {
    use super::*;
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::Weak;
    use tauri::{AppHandle, Manager};
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{
        DefSubclassProc, GetWindowSubclass, ITaskbarList3, RemoveWindowSubclass, SetWindowSubclass,
        TaskbarList, TBPF_NOPROGRESS, TBPF_NORMAL, TBPF_PAUSED,
    };
    use windows::Win32::UI::WindowsAndMessaging::{RegisterWindowMessageW, WM_NCDESTROY};

    use super::super::WindowsIntegrationManager;

    const TASKBAR_SUBCLASS_ID: usize = 0x524F_4E44;

    thread_local! {
        static TASKBAR_LIST: RefCell<Option<ITaskbarList3>> = const { RefCell::new(None) };
    }

    struct TaskbarSubclassCtx {
        msg_id: u32,
        manager: Weak<WindowsIntegrationManager>,
    }

    pub(in crate::windows_integration) fn cleanup_taskbar_on_main_thread(main_hwnd_val: isize) {
        TASKBAR_LIST.with(|cell| {
            *cell.borrow_mut() = None;
        });
        if main_hwnd_val != 0 {
            remove_taskbar_subclass(HWND(main_hwnd_val as *mut c_void));
        }
    }

    pub(in crate::windows_integration) fn install_taskbar_subclass(
        hwnd: HWND,
        manager: Weak<WindowsIntegrationManager>,
    ) {
        let msg_id = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
        if msg_id == 0 {
            return;
        }
        let ctx = Box::into_raw(Box::new(TaskbarSubclassCtx { msg_id, manager }));
        let ok = unsafe {
            SetWindowSubclass(
                hwnd,
                Some(taskbar_subclass_proc),
                TASKBAR_SUBCLASS_ID,
                ctx as usize,
            )
        };
        if !ok.as_bool() {
            unsafe {
                drop(Box::from_raw(ctx));
            }
        }
    }

    fn remove_taskbar_subclass(hwnd: HWND) {
        let mut ref_data = 0usize;
        unsafe {
            if GetWindowSubclass(
                hwnd,
                Some(taskbar_subclass_proc),
                TASKBAR_SUBCLASS_ID,
                Some(&mut ref_data),
            )
            .as_bool()
            {
                if RemoveWindowSubclass(hwnd, Some(taskbar_subclass_proc), TASKBAR_SUBCLASS_ID)
                    .as_bool()
                    && ref_data != 0
                {
                    drop(Box::from_raw(ref_data as *mut TaskbarSubclassCtx));
                }
            }
        }
    }

    unsafe extern "system" fn taskbar_subclass_proc(
        hwnd: HWND,
        umsg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid_subclass: usize,
        dw_ref_data: usize,
    ) -> LRESULT {
        if dw_ref_data != 0 {
            let ctx = &*(dw_ref_data as *const TaskbarSubclassCtx);
            if umsg == ctx.msg_id {
                TASKBAR_LIST.with(|cell| {
                    *cell.borrow_mut() = None;
                });
                if let Some(mgr) = ctx.manager.upgrade() {
                    let (mode, pos_ms, dur_ms) = mgr.take_taskbar_resync_snapshot();
                    apply_taskbar_progress_to_hwnd(hwnd, mode, pos_ms, dur_ms);
                }
            } else if umsg == WM_NCDESTROY {
                remove_taskbar_subclass(hwnd);
            }
        }
        DefSubclassProc(hwnd, umsg, wparam, lparam)
    }

    pub(in crate::windows_integration) fn apply_taskbar_progress_on_main_thread(
        app: &AppHandle,
        mode: TaskbarProgressMode,
        pos_ms: u32,
        dur_ms: u32,
    ) {
        let Some(win) = app.get_webview_window("main") else {
            return;
        };
        if !win.is_visible().unwrap_or(false) {
            return;
        }
        let Ok(raw_hwnd) = win.hwnd() else {
            return;
        };
        apply_taskbar_progress_to_hwnd(HWND(raw_hwnd.0 as *mut c_void), mode, pos_ms, dur_ms);
    }

    fn apply_taskbar_progress_to_hwnd(
        hwnd: HWND,
        mode: TaskbarProgressMode,
        pos_ms: u32,
        dur_ms: u32,
    ) {
        TASKBAR_LIST.with(|cell| {
            let mut slot = cell.borrow_mut();
            if slot.is_none() {
                unsafe {
                    if let Ok(list) =
                        CoCreateInstance::<_, ITaskbarList3>(&TaskbarList, None, CLSCTX_INPROC_SERVER)
                    {
                        if list.HrInit().is_ok() {
                            *slot = Some(list);
                        }
                    }
                }
            }

            let failed = if let Some(ref tb) = *slot {
                unsafe {
                    match mode {
                        TaskbarProgressMode::None => tb.SetProgressState(hwnd, TBPF_NOPROGRESS).is_err(),
                        TaskbarProgressMode::Normal => {
                            let total = (dur_ms as u64).max(1);
                            let completed = (pos_ms as u64).min(total);
                            tb.SetProgressState(hwnd, TBPF_NORMAL).is_err()
                                || tb.SetProgressValue(hwnd, completed, total).is_err()
                        }
                        TaskbarProgressMode::Paused => {
                            let total = (dur_ms as u64).max(1);
                            let completed = (pos_ms as u64).min(total);
                            tb.SetProgressState(hwnd, TBPF_PAUSED).is_err()
                                || tb.SetProgressValue(hwnd, completed, total).is_err()
                        }
                    }
                }
            } else {
                false
            };

            if failed {
                *slot = None;
            }
        });
    }
}

#[cfg(target_os = "windows")]
pub(super) use win_impl::{
    apply_taskbar_progress_on_main_thread, cleanup_taskbar_on_main_thread, install_taskbar_subclass,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_taskbar_throttle_state() {
        let mut st = TaskbarThrottleState::default();
        let t0 = Instant::now();

        // 状态由 None -> Normal 立即触发
        assert!(st.should_dispatch(TaskbarProgressMode::Normal, 0, 100_000, t0, false));
        // 100ms 后且进度仅走 0.1%（1 permille），应节流跳过
        assert!(!st.should_dispatch(
            TaskbarProgressMode::Normal,
            100,
            100_000,
            t0 + Duration::from_millis(100),
            false
        ));
        // 300ms 后但进度仅走 0.2%（< 0.5%），仍节流跳过
        assert!(!st.should_dispatch(
            TaskbarProgressMode::Normal,
            200,
            100_000,
            t0 + Duration::from_millis(300),
            false
        ));
        // 300ms 后且进度前进 1.0%（10 permille >= 5），放行更新
        assert!(st.should_dispatch(
            TaskbarProgressMode::Normal,
            1_000,
            100_000,
            t0 + Duration::from_millis(300),
            false
        ));
        // 切换为 Paused 立即触发
        assert!(st.should_dispatch(
            TaskbarProgressMode::Paused,
            1_050,
            100_000,
            t0 + Duration::from_millis(310),
            false
        ));
    }
}
