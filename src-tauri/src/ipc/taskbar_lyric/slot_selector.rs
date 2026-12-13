use super::constants::{PhysicalRect, TaskbarEdge, SLOT_HYSTERESIS_PHYS};
use super::state::TaskbarSlotProbe;

pub(super) fn slots_nearly_equal(a: PhysicalRect, b: PhysicalRect, tol: i32) -> bool {
    (a.left - b.left).abs() <= tol
        && (a.top - b.top).abs() <= tol
        && (a.right - b.right).abs() <= tol
        && (a.bottom - b.bottom).abs() <= tol
}

// 仅在任务栏外框与停靠边完全一致且横轴厚度零变化时，才允许对主轴应用 8px 迟滞防抖
pub(super) fn should_reuse_anchored_slot(
    prev_tb_rect: PhysicalRect,
    prev_edge: TaskbarEdge,
    prev_slot: PhysicalRect,
    new_probe: &TaskbarSlotProbe,
    new_slot: PhysicalRect,
) -> bool {
    if prev_tb_rect != new_probe.taskbar_rect || prev_edge != new_probe.edge {
        return false;
    }
    let same_orient =
        (new_slot.width() > new_slot.height()) == (prev_slot.width() > prev_slot.height());
    if !same_orient {
        return false;
    }
    if new_probe.edge.is_vertical() {
        new_slot.left == prev_slot.left
            && new_slot.right == prev_slot.right
            && (new_slot.top - prev_slot.top).abs() <= SLOT_HYSTERESIS_PHYS
            && (new_slot.height() - prev_slot.height()).abs() <= SLOT_HYSTERESIS_PHYS
    } else {
        new_slot.top == prev_slot.top
            && new_slot.bottom == prev_slot.bottom
            && (new_slot.left - prev_slot.left).abs() <= SLOT_HYSTERESIS_PHYS
            && (new_slot.width() - prev_slot.width()).abs() <= SLOT_HYSTERESIS_PHYS
    }
}

// 判定 Win11 任务栏 XAML 浮层窗口是否属于真实打开的右键/系统弹出菜单，避免未激活的残留宿主误触发
pub(super) fn is_active_xaml_taskbar_popup(
    passed_taskbar: bool,
    is_fg_window: bool,
    fg_is_taskbar_or_shell: bool,
    width: i32,
    height: i32,
    min_w: i32,
    min_h: i32,
) -> bool {
    !passed_taskbar
        && width > min_w
        && height > min_h
        && (is_fg_window || fg_is_taskbar_or_shell)
}

pub(super) fn merge_occupied_and_extract_gaps(
    axis_start: i32,
    axis_end: i32,
    mut occupied: Vec<(i32, i32)>,
    pad: i32,
    min_len_phys: i32,
) -> Vec<(i32, i32)> {
    let mut free_gaps = Vec::new();
    if occupied.is_empty() {
        let gl = axis_start + pad;
        let gr = axis_end - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
        return free_gaps;
    }

    occupied.sort_by_key(|a| a.0);
    let mut merged: Vec<(i32, i32)> = Vec::with_capacity(occupied.len());
    for (l, r) in occupied {
        if let Some(last) = merged.last_mut() {
            if l <= last.1 + pad {
                last.1 = last.1.max(r);
                continue;
            }
        }
        merged.push((l, r));
    }

    if let Some(first) = merged.first() {
        let gl = axis_start + pad;
        let gr = first.0 - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    for win in merged.windows(2) {
        let gl = win[0].1 + pad;
        let gr = win[1].0 - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    if let Some(last) = merged.last() {
        let gl = last.1 + pad;
        let gr = axis_end - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    free_gaps
}

// 水平任务栏选槽策略：
// - 左侧任务栏（!is_centered_pref）：优先居中于任务栏中心，其次取最宽空隙居中；
// - 居中任务栏（is_centered_pref）：优先取中心线左侧最宽空隙并居中停靠，避免仅因右侧更宽而被挤至右侧。
pub(super) fn select_horizontal_slot(
    rc_tb: PhysicalRect,
    free_gaps: &[(i32, i32)],
    is_centered_pref: bool,
    min_w_phys: i32,
    ideal_w_phys: i32,
) -> Option<(i32, i32)> {
    let valid_gaps: Vec<(i32, i32)> = free_gaps
        .iter()
        .copied()
        .filter(|&(gl, gr)| gr - gl >= min_w_phys)
        .collect();
    if valid_gaps.is_empty() {
        return None;
    }

    let tb_center_x = rc_tb.left + rc_tb.width() / 2;

    if is_centered_pref {
        if let Some(&(gl, gr)) = valid_gaps
            .iter()
            .filter(|&&(gl, gr)| (gl + gr) / 2 < tb_center_x && gl < tb_center_x - min_w_phys / 2)
            .max_by_key(|&&(l, r)| r - l)
        {
            let gw = gr - gl;
            let w = gw.min(ideal_w_phys);
            let l = gl + (gw - w) / 2;
            return Some((l, w));
        }
        let &(gl, gr) = valid_gaps.iter().max_by_key(|&&(l, r)| r - l)?;
        let gw = gr - gl;
        let w = gw.min(ideal_w_phys);
        let l = gl + (gw - w) / 2;
        return Some((l, w));
    }

    if let Some(&(gl, gr)) = valid_gaps
        .iter()
        .find(|&&(gl, gr)| gl <= tb_center_x - min_w_phys / 2 && gr >= tb_center_x + min_w_phys / 2)
    {
        let gw = gr - gl;
        let w = gw.min(ideal_w_phys);
        let l = (tb_center_x - w / 2).clamp(gl, gr - w);
        return Some((l, w));
    }

    let &(gl, gr) = valid_gaps.iter().max_by_key(|&&(l, r)| r - l)?;
    let gw = gr - gl;
    let w = gw.min(ideal_w_phys);
    let l = gl + (gw - w) / 2;
    Some((l, w))
}

pub(super) fn select_vertical_slot(
    rc_tb: PhysicalRect,
    free_gaps: &[(i32, i32)],
    is_centered_pref: bool,
    min_h_phys: i32,
    ideal_h_phys: i32,
) -> Option<(i32, i32)> {
    let valid_gaps: Vec<(i32, i32)> = free_gaps
        .iter()
        .copied()
        .filter(|&(gt, gb)| gb - gt >= min_h_phys)
        .collect();
    if valid_gaps.is_empty() {
        return None;
    }

    let tb_center_y = rc_tb.top + rc_tb.height() / 2;

    if is_centered_pref {
        if let Some(&(gt, gb)) = valid_gaps
            .iter()
            .filter(|&&(gt, gb)| (gt + gb) / 2 < tb_center_y && gt < tb_center_y - min_h_phys / 2)
            .max_by_key(|&&(t, b)| b - t)
        {
            let gh = gb - gt;
            let h = gh.min(ideal_h_phys);
            let t = gt + (gh - h) / 2;
            return Some((t, h));
        }
    } else if let Some(&(gt, gb)) = valid_gaps
        .iter()
        .find(|&&(gt, gb)| gt <= tb_center_y - min_h_phys / 2 && gb >= tb_center_y + min_h_phys / 2)
    {
        let gh = gb - gt;
        let h = gh.min(ideal_h_phys);
        let t = (tb_center_y - h / 2).clamp(gt, gb - h);
        return Some((t, h));
    }

    let &(gt, gb) = valid_gaps.iter().max_by_key(|&&(t, b)| b - t)?;
    let gh = gb - gt;
    let h = gh.min(ideal_h_phys);
    let t = gt + (gh - h) / 2;
    Some((t, h))
}
