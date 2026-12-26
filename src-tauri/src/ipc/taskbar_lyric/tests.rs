use std::time::{Duration, Instant};

use super::layout::*;
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

fn tb_bottom() -> PhysicalRect {
    PhysicalRect {
        left: 0,
        top: 1032,
        right: 1920,
        bottom: 1080,
    }
}

#[test]
fn win11_left_taskbar_centers_lyric_on_taskbar() {
    // 左侧任务栏：图标集中在 [12, 420]，托盘在 [1700, 1920]，中心 960 空闲
    let gaps = vec![(432, 1688)];
    let (l, w) = select_horizontal_slot(tb_bottom(), &gaps, false, 160, 264)
        .expect("should find centered slot");
    assert_eq!(w, 264);
    assert_eq!(l + w / 2, 960);
}

#[test]
fn win11_centered_taskbar_prefers_left_gap_even_when_right_gap_is_wider() {
    // 居中任务栏：左侧空隙 [180, 680]（宽 500），右侧空隙 [1220, 1800]（宽 580）
    let gaps = vec![(180, 680), (1220, 1800)];
    let (l, w) = select_horizontal_slot(tb_bottom(), &gaps, true, 160, 264)
        .expect("should pick left gap");
    assert_eq!(w, 264);
    // 停靠于左侧空隙居中：180 + (500 - 264) / 2 = 298
    assert!(l + w <= 680);
    assert_eq!(l, 298);
}

#[test]
fn win11_centered_taskbar_falls_back_to_right_only_when_left_too_narrow() {
    // 左侧仅剩 100px (< 160px)，右侧有 500px
    let gaps = vec![(180, 280), (1220, 1720)];
    let (l, w) = select_horizontal_slot(tb_bottom(), &gaps, true, 160, 264)
        .expect("should fallback to right gap");
    assert_eq!(w, 264);
    assert!(l >= 1220);
}

#[test]
fn vertical_left_and_right_taskbars_pick_vertical_slot_and_toolbar_side() {
    let tb_left = PhysicalRect {
        left: 0,
        top: 0,
        right: 48,
        bottom: 1080,
    };
    let gaps = vec![(320, 880)];
    let (t, h) = select_vertical_slot(tb_left, &gaps, false, 140, 264)
        .expect("should find vertical slot");
    assert_eq!(h, 264);
    assert_eq!(t + h / 2, 540);

    let work = PhysicalRect {
        left: 48,
        top: 0,
        right: 1920,
        bottom: 1080,
    };
    let ((tb_x, tb_y, tb_w, tb_h), side) = LyricWindowManager::compute_target_toolbar_rect(
        (0, t, 48, h),
        1.0,
        1.0,
        Some(work),
        Some(TaskbarEdge::Left),
    );
    assert_eq!(side, ToolbarSide::Right);
    assert_eq!(tb_x, 48);
    assert_eq!(tb_w, TOOLBAR_HEIGHT_DP as i32);
    assert_eq!(tb_h, TOOLBAR_CAPSULE_WIDTH_DP as i32);
    assert_eq!(tb_y, t + (h - TOOLBAR_CAPSULE_WIDTH_DP as i32) / 2);

    let work_r = PhysicalRect {
        left: 0,
        top: 0,
        right: 1872,
        bottom: 1080,
    };
    let ((rtb_x, rtb_y, rtb_w, rtb_h), rside) = LyricWindowManager::compute_target_toolbar_rect(
        (1872, t, 48, h),
        1.0,
        1.0,
        Some(work_r),
        Some(TaskbarEdge::Right),
    );
    assert_eq!(rside, ToolbarSide::Left);
    assert_eq!(rtb_x, 1872 - TOOLBAR_HEIGHT_DP as i32);
    assert_eq!(rtb_w, TOOLBAR_HEIGHT_DP as i32);
    assert_eq!(rtb_h, TOOLBAR_CAPSULE_WIDTH_DP as i32);
    assert_eq!(rtb_y, t + (h - TOOLBAR_CAPSULE_WIDTH_DP as i32) / 2);
}

fn make_probe(edge: TaskbarEdge, taskbar_rect: PhysicalRect, slot_rect: Option<PhysicalRect>, slot_len: f64, is_autohide: bool) -> TaskbarSlotProbe {
    TaskbarSlotProbe {
        taskbar_rect,
        edge,
        is_centered_pref: false,
        is_autohide,
        slot_rect,
        slot_width_dp: if edge.is_vertical() { 48.0 } else { slot_len },
        slot_height_dp: if edge.is_vertical() { slot_len } else { 48.0 },
        slot_length_dp: slot_len,
        taskbar_height_dp: 48.0,
        tb_scale: 1.0,
    }
}

#[test]
fn drag_snap_bottom_taskbar_respects_one_third_box_edge_threshold() {
    let tb = tb_bottom(); // top=1032, bottom=1080 (height=48 -> 1/3=16 -> ready_y=1048)
    let slot = Some(PhysicalRect { left: 828, top: 1032, right: 1092, bottom: 1080 });
    let probe = make_probe(TaskbarEdge::Bottom, tb, slot, 264.0, false);
    let box_sz = (360.0, 76.0); // win=760x112 -> pad_v=18 (box.bottom = win.bottom - 18)

    // 1. 方框下边缘 (1028 - 18 = 1010) < 1032 - 16 = 1016：None
    let win_far = PhysicalRect { left: 580, top: 916, right: 1340, bottom: 1028 };
    assert_eq!(
        evaluate_drag_snap_stage(win_far, (960, 972), &probe, 1.0, box_sz),
        DragSnapStage::None
    );

    // 2. 方框下边缘 (1058 - 18 = 1040) 已入任务栏但未过 1/3 高度 (1048)：Approaching
    let win_approaching = PhysicalRect { left: 580, top: 946, right: 1340, bottom: 1058 };
    assert_eq!(
        evaluate_drag_snap_stage(win_approaching, (960, 1002), &probe, 1.0, box_sz),
        DragSnapStage::Approaching
    );

    // 3. 方框下边缘 (1066 - 18 = 1048) 恰好越过任务栏 1/3 高度 (1032 + 16 = 1048)：Ready
    let win_ready = PhysicalRect { left: 580, top: 954, right: 1340, bottom: 1066 };
    assert_eq!(
        evaluate_drag_snap_stage(win_ready, (960, 1010), &probe, 1.0, box_sz),
        DragSnapStage::Ready
    );

    // 4. 在副屏水平区域（box.left >= 1920）即使 Y 深度足够也不触发主屏任务栏吸附
    let win_other_screen = PhysicalRect { left: 1940, top: 954, right: 2700, bottom: 1066 };
    assert_eq!(
        evaluate_drag_snap_stage(win_other_screen, (2320, 1010), &probe, 1.0, box_sz),
        DragSnapStage::None
    );
}

#[test]
fn drag_snap_top_and_vertical_taskbars_thresholds() {
    let box_sz = (360.0, 76.0); // win=760x112 -> pad_h=200, pad_v=18

    let tb_top = PhysicalRect { left: 0, top: 0, right: 1920, bottom: 48 };
    let probe_top = make_probe(
        TaskbarEdge::Top,
        tb_top,
        Some(PhysicalRect { left: 828, top: 0, right: 1092, bottom: 48 }),
        264.0,
        false,
    );
    // top=48 -> box.top = 66 > 48+16 (64) -> None
    assert_eq!(
        evaluate_drag_snap_stage(
            PhysicalRect { left: 580, top: 48, right: 1340, bottom: 160 },
            (960, 104),
            &probe_top,
            1.0,
            box_sz
        ),
        DragSnapStage::None
    );
    // top=22 -> box.top = 40 (32 < 40 <= 64) -> Approaching
    assert_eq!(
        evaluate_drag_snap_stage(
            PhysicalRect { left: 580, top: 22, right: 1340, bottom: 134 },
            (960, 78),
            &probe_top,
            1.0,
            box_sz
        ),
        DragSnapStage::Approaching
    );
    // top=14 -> box.top = 32 <= 48 - 16 (32) -> Ready
    assert_eq!(
        evaluate_drag_snap_stage(
            PhysicalRect { left: 580, top: 14, right: 1340, bottom: 126 },
            (960, 70),
            &probe_top,
            1.0,
            box_sz
        ),
        DragSnapStage::Ready
    );

    let tb_left = PhysicalRect { left: 0, top: 0, right: 48, bottom: 1080 };
    let probe_left = make_probe(
        TaskbarEdge::Left,
        tb_left,
        Some(PhysicalRect { left: 0, top: 400, right: 48, bottom: 664 }),
        264.0,
        false,
    );
    // box.left = -160 + 200 = 40 (32 < 40 <= 64) 且光标在栏外 x=200 -> Approaching
    assert_eq!(
        evaluate_drag_snap_stage(
            PhysicalRect { left: -160, top: 480, right: 600, bottom: 592 },
            (200, 536),
            &probe_left,
            1.0,
            box_sz
        ),
        DragSnapStage::Approaching
    );
    // box.left = -168 + 200 = 32 <= 48 - 16 (32) -> Ready
    assert_eq!(
        evaluate_drag_snap_stage(
            PhysicalRect { left: -168, top: 480, right: 592, bottom: 592 },
            (200, 536),
            &probe_left,
            1.0,
            box_sz
        ),
        DragSnapStage::Ready
    );
    // box.left = -150 + 200 = 50 (> 32) 但光标越过 1/3 宽度 x=24 <= 32 -> Ready
    assert_eq!(
        evaluate_drag_snap_stage(
            PhysicalRect { left: -150, top: 480, right: 610, bottom: 592 },
            (24, 536),
            &probe_left,
            1.0,
            box_sz
        ),
        DragSnapStage::Ready
    );

    let tb_right = PhysicalRect { left: 1872, top: 0, right: 1920, bottom: 1080 };
    let probe_right = make_probe(
        TaskbarEdge::Right,
        tb_right,
        Some(PhysicalRect { left: 1872, top: 400, right: 1920, bottom: 664 }),
        264.0,
        false,
    );
    // box.right = 2080 - 200 = 1880 (1856 <= 1880 < 1888) 且光标在栏外 x=1700 -> Approaching
    assert_eq!(
        evaluate_drag_snap_stage(
            PhysicalRect { left: 1320, top: 480, right: 2080, bottom: 592 },
            (1700, 536),
            &probe_right,
            1.0,
            box_sz
        ),
        DragSnapStage::Approaching
    );
    // box.right = 2088 - 200 = 1888 >= 1872 + 16 (1888) -> Ready
    assert_eq!(
        evaluate_drag_snap_stage(
            PhysicalRect { left: 1328, top: 480, right: 2088, bottom: 592 },
            (1700, 536),
            &probe_right,
            1.0,
            box_sz
        ),
        DragSnapStage::Ready
    );
}

#[test]
fn drag_snap_blocks_autohide_or_insufficient_slot() {
    let tb = tb_bottom();
    let win_ready = PhysicalRect { left: 580, top: 976, right: 1340, bottom: 1088 };
    let box_sz = (360.0, 76.0);

    let probe_autohide = make_probe(
        TaskbarEdge::Bottom,
        tb,
        Some(PhysicalRect { left: 828, top: 1032, right: 1092, bottom: 1080 }),
        264.0,
        true,
    );
    assert_eq!(
        evaluate_drag_snap_stage(win_ready, (960, 1032), &probe_autohide, 1.0, box_sz),
        DragSnapStage::None
    );

    let probe_no_slot = make_probe(TaskbarEdge::Bottom, tb, None, 0.0, false);
    assert_eq!(
        evaluate_drag_snap_stage(win_ready, (960, 1032), &probe_no_slot, 1.0, box_sz),
        DragSnapStage::None
    );

    let probe_narrow = make_probe(
        TaskbarEdge::Bottom,
        tb,
        Some(PhysicalRect { left: 880, top: 1032, right: 1000, bottom: 1080 }),
        120.0,
        false,
    );
    assert_eq!(
        evaluate_drag_snap_stage(win_ready, (960, 1032), &probe_narrow, 1.0, box_sz),
        DragSnapStage::None
    );
}

#[test]
fn desktop_toolbar_applies_transparent_pad_inset_without_affecting_taskbar() {
    let work = PhysicalRect { left: 0, top: 0, right: 1920, bottom: 1032 };
    let ((_, desktop_tb_y, _, _), desktop_side) = LyricWindowManager::compute_target_toolbar_rect(
        (580, 600, 760, 124),
        1.0,
        1.0,
        Some(work),
        None,
    );
    assert_eq!(desktop_side, ToolbarSide::Top);
    assert_eq!(desktop_tb_y, 600 - TOOLBAR_HEIGHT_DP as i32 + 17);

    let ((_, taskbar_tb_y, _, _), taskbar_side) = LyricWindowManager::compute_target_toolbar_rect(
        (828, 1032, 264, 48),
        1.0,
        1.0,
        Some(work),
        Some(TaskbarEdge::Bottom),
    );
    assert_eq!(taskbar_side, ToolbarSide::Top);
    assert_eq!(taskbar_tb_y, 1032 - TOOLBAR_HEIGHT_DP as i32);
}

#[test]
fn desktop_hover_trigger_width_matches_taskbar_and_bridges_toolbar() {
    let desktop_rc = PhysicalRect {
        left: 580,
        top: 600,
        right: 580 + 760,
        bottom: 600 + 124,
    };
    let taskbar_rc = PhysicalRect {
        left: 828,
        top: 1032,
        right: 828 + 264,
        bottom: 1080,
    };

    let desk_hot = compute_hover_trigger_rect(desktop_rc, "desktop", "bottom", 1.0, 1.0);
    let tb_hot = compute_hover_trigger_rect(taskbar_rc, "taskbar", "bottom", 1.0, 1.0);

    assert_eq!(desk_hot.width(), TASKBAR_HOVER_WIDTH_DP as i32);
    assert_eq!(tb_hot.width(), TASKBAR_HOVER_WIDTH_DP as i32);
    assert_eq!(desk_hot.left + desk_hot.width() / 2, desktop_rc.left + desktop_rc.width() / 2);
    // 垂直方向与桌面工具栏底缘 (600 - 44 + 17 + 44 = 617) 零间隙桥接
    assert_eq!(desk_hot.top, 617);
    assert_eq!(desk_hot.bottom, 707);
    // 左右两侧空白透明区不得触发呼出工具栏
    assert!(!desk_hot.contains(600, 662));
    assert!(!desk_hot.contains(1300, 662));
    assert!(desk_hot.contains(960, 662));
}

#[test]
fn desktop_display_scale_matches_4k_150_baseline_and_adapts_other_monitors() {
    // 4K @ 150% -> 2560x1440 dp -> 1.0
    assert!((compute_desktop_display_scale(3840, 2160, 1.5) - 1.0).abs() < 1e-6);
    // 2K @ 100% -> 2560x1440 dp -> 1.0
    assert!((compute_desktop_display_scale(2560, 1440, 1.0) - 1.0).abs() < 1e-6);
    // 1080p @ 100% -> 1920x1080 dp -> 0.75
    assert!((compute_desktop_display_scale(1920, 1080, 1.0) - 0.75).abs() < 1e-6);
    // 4K @ 100% -> 3840x2160 dp -> 1.50
    assert!((compute_desktop_display_scale(3840, 2160, 1.0) - 1.5).abs() < 1e-6);
    // 1080p @ 125% -> 864dp -> clamped to 0.68
    assert!((compute_desktop_display_scale(1920, 1080, 1.25) - 0.68).abs() < 1e-6);
}

#[cfg(target_os = "windows")]
#[test]
fn system_overlay_class_covers_win11_taskbar_context_menus() {
    assert!(win32_impl::is_system_overlay_class("#32768"));
    assert!(win32_impl::is_system_overlay_class("Xaml_WindowedPopupClass"));
    assert!(win32_impl::is_system_overlay_class("PopupHost"));
    assert!(win32_impl::is_system_overlay_class("XamlExplorerHostIslandWindow"));
    assert!(!win32_impl::is_system_overlay_class("CabinetWClass"));
    assert!(!win32_impl::is_system_overlay_class("Shell_TrayWnd"));
}

#[test]
fn visibility_exit_delays_effective_hide_and_cancels_on_restore() {
    let mut rt = RuntimeInternal::new();
    rt.state.visible = true;
    rt.state.hover_active = true;
    LyricWindowManager::recompute_visibility(&mut rt);
    assert!(rt.state.effective_visible);
    assert!(!rt.state.visibility_exiting);

    // 触发关闭退场：立即进入 visibility_exiting，保持 effective_visible 与工具栏退出窗口期
    rt.state.visible = false;
    LyricWindowManager::begin_visibility_exit(&mut rt);
    assert!(!rt.state.visible);
    assert!(rt.state.visibility_exiting);
    assert!(rt.state.effective_visible);
    assert!(!rt.state.hover_active);
    assert!(rt.visibility_exit_deadline.is_some());
    assert!(rt.toolbar_hide_deadline.is_some());
    assert!(
        rt.toolbar_hide_deadline.unwrap() < rt.visibility_exit_deadline.unwrap(),
        "工具栏退场窗口应早于歌词本体结束"
    );

    // 退场期间重新显示：立即取消退场并恢复显示
    rt.state.visible = true;
    LyricWindowManager::recompute_visibility(&mut rt);
    assert!(!rt.state.visibility_exiting);
    assert!(rt.state.effective_visible);
    assert!(rt.visibility_exit_deadline.is_none());

    // 全屏自动隐藏同样触发退场期，并在截止时间到期后落回 effective_visible = false
    rt.state.fullscreen_hidden = true;
    LyricWindowManager::begin_visibility_exit(&mut rt);
    assert!(rt.state.visibility_exiting);
    assert!(rt.state.effective_visible);
    rt.visibility_exit_deadline = Some(Instant::now() - Duration::from_millis(1));
    LyricWindowManager::recompute_visibility(&mut rt);
    assert!(!rt.state.visibility_exiting);
    assert!(!rt.state.effective_visible);
    assert!(rt.visibility_exit_deadline.is_none());
}

#[test]
fn taskbar_thickness_change_bypasses_slot_hysteresis() {
    let tb_default = PhysicalRect {
        left: 0,
        top: 1032,
        right: 1920,
        bottom: 1080,
    };
    let slot_default = PhysicalRect {
        left: 828,
        top: 1032,
        right: 1092,
        bottom: 1080,
    };
    let probe_same_tb = make_probe(
        TaskbarEdge::Bottom,
        tb_default,
        Some(PhysicalRect {
            left: 832,
            top: 1032,
            right: 1096,
            bottom: 1080,
        }),
        264.0,
        false,
    );
    assert!(should_reuse_anchored_slot(
        tb_default,
        TaskbarEdge::Bottom,
        slot_default,
        &probe_same_tb,
        probe_same_tb.slot_rect.unwrap(),
    ));

    // 水平任务栏从默认 (48px) 切换为小任务栏 (40px)：横轴厚度变化 <= 8px 时绝不可复用旧槽位
    let tb_small = PhysicalRect {
        left: 0,
        top: 1040,
        right: 1920,
        bottom: 1080,
    };
    let slot_small = PhysicalRect {
        left: 828,
        top: 1040,
        right: 1092,
        bottom: 1080,
    };
    let probe_small = make_probe(
        TaskbarEdge::Bottom,
        tb_small,
        Some(slot_small),
        264.0,
        false,
    );
    assert!(!should_reuse_anchored_slot(
        tb_default,
        TaskbarEdge::Bottom,
        slot_default,
        &probe_small,
        slot_small,
    ));
}

#[test]
fn inactive_xaml_host_is_not_treated_as_taskbar_popup() {
    // 即使窗口尺寸够大且在 Shell_TrayWnd 之上，只要既不是前台也不是壳层前景态，就不得判定为弹出菜单
    assert!(!is_active_xaml_taskbar_popup(false, false, false, 320, 400, 32, 24));
    // 在任务栏 Z 序下方时也不得判定为弹出菜单
    assert!(!is_active_xaml_taskbar_popup(true, true, true, 320, 400, 32, 24));
    // 真正作为前景或在任务栏前景态且位于任务栏之上时判定为弹出菜单
    assert!(is_active_xaml_taskbar_popup(false, true, false, 320, 400, 32, 24));
    assert!(is_active_xaml_taskbar_popup(false, false, true, 320, 400, 32, 24));
}

#[cfg(target_os = "windows")]
#[test]
fn lyric_tool_exstyle_strips_appwindow_and_keeps_tool_noactivate() {
    use windows::Win32::UI::WindowsAndMessaging::{
        WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };

    assert_ne!(win32_impl::STRIP_NONCLIENT_EXSTYLE & WS_EX_APPWINDOW.0, 0);
    assert_ne!(win32_impl::ADD_TOOL_EXSTYLE & WS_EX_TOOLWINDOW.0, 0);
    assert_ne!(win32_impl::ADD_TOOL_EXSTYLE & WS_EX_NOACTIVATE.0, 0);
}
