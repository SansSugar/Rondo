import { measureQuartzTooltipWidth, getPanelTooltipText } from "../../../utils/pillMeasure";
import { TOOLTIP_HEIGHT, TOOLTIP_RADIUS } from "../../../utils/morphMotion";

export type ModalMorphEndpoint =
  | { type: "tooltip"; id: "eq" | "library" | "settings" }
  | { type: "popover"; id: "volume" | "more"; width: number; height: number; radius: number }
  | { type: "cover" };

export interface ModalMorphGeometry {
  tipWidth: number;
  tipHeight: number;
  tipRadius: number;
  targetWidth: number;
  targetHeight: number;
  deltaX: number;
  deltaY: number;
  /** 起点胶囊底边与终态面板底边的垂直偏差（用于全程底边单调锚定，防上移） */
  deltaBottomY: number;
}

export const STAGE_MODAL_LAYOUT_EVENT = "rondo:stage-modal-layout";

export function notifyStageModalLayoutChange(): void {
  window.dispatchEvent(new CustomEvent(STAGE_MODAL_LAYOUT_EVENT));
}

/**
 * 计算面板相对锚点（底栏按钮悬停胶囊或小型二级菜单气泡）的展开/收缩起止几何与中心偏移。
 */
export function computeModalMorphGeometry(
  anchorId: "eq" | "library" | "settings" | "volume" | "more",
  targetRect?: DOMRect | null,
  customPill?: { width: number; height: number; radius: number } | null
): ModalMorphGeometry {
  const tipWidth = customPill
    ? customPill.width
    : measureQuartzTooltipWidth(getPanelTooltipText(anchorId as "eq" | "library" | "settings"));
  const tipHeight = customPill ? customPill.height : TOOLTIP_HEIGHT;
  const tipRadius = customPill ? customPill.radius : TOOLTIP_RADIUS;

  const fallbackW = Math.min(768, Math.max(320, window.innerWidth - 24));
  const fallbackH = Math.min(508, Math.max(240, window.innerHeight - 174));
  const rect =
    targetRect && targetRect.width > 0 && targetRect.height > 0
      ? targetRect
      : ({
          left: (window.innerWidth - fallbackW) / 2,
          top: window.innerHeight - 114 - fallbackH,
          width: fallbackW,
          height: fallbackH,
          bottom: window.innerHeight - 114,
        } as DOMRect);

  const targetWidth = Math.round(rect.width);
  const targetHeight = Math.round(rect.height);

  try {
    const slotEl =
      document.querySelector(`[data-dock-slot="${anchorId}"]`) ??
      document.querySelector(`[data-dock-id="${anchorId}"]`);

    if (slotEl) {
      const slotRect = slotEl.getBoundingClientRect();

      // 胶囊底边需与 ControlIsland 中 bottom: calc(100% + 45px) 对齐，并换算为两者的中心坐标差
      const anchorCenterX = slotRect.left + slotRect.width / 2;
      const anchorBottomY = slotRect.top - 45;
      const anchorCenterY = anchorBottomY - tipHeight / 2;

      const targetCenterX = rect.left + rect.width / 2;
      const targetCenterY = rect.top + rect.height / 2;
      const deltaY = Math.round((anchorCenterY - targetCenterY) * 100) / 100;
      const deltaBottomY = Math.round((deltaY + (tipHeight - targetHeight) * 0.5) * 100) / 100;

      return {
        tipWidth,
        tipHeight,
        tipRadius,
        targetWidth,
        targetHeight,
        deltaX: Math.round((anchorCenterX - targetCenterX) * 100) / 100,
        deltaY,
        deltaBottomY,
      };
    }
  } catch {
    // 降级保护
  }

  return {
    tipWidth,
    tipHeight,
    tipRadius,
    targetWidth,
    targetHeight,
    deltaX: 0,
    deltaY: 0,
    deltaBottomY: Math.round((tipHeight - targetHeight) * 0.5 * 100) / 100,
  };
}

export function computeCoverCollapseDelta(targetRect?: DOMRect | null): { x: number; y: number } {
  try {
    const coverEl = document.querySelector(".album-frame-mount");
    if (coverEl && targetRect && targetRect.width > 0) {
      const coverRect = coverEl.getBoundingClientRect();
      const coverCenterX = coverRect.left + coverRect.width / 2;
      const coverCenterY = coverRect.top + coverRect.height / 2;
      const modalCenterX = targetRect.left + targetRect.width / 2;
      const modalCenterY = targetRect.top + targetRect.height / 2;
      return {
        x: Math.round((coverCenterX - modalCenterX) * 10) / 10,
        y: Math.round((coverCenterY - modalCenterY) * 10) / 10,
      };
    }
  } catch {
    // 降级保护
  }
  return { x: 0, y: 0 };
}

/**
 * 根据底栏按钮相对水平位置判定大型面板互切方向 (+1 向右切入，-1 向左切入)。
 */
export function resolvePanelSwitchDirection(
  prevId: "eq" | "library" | "settings",
  nextId: "eq" | "library" | "settings"
): 1 | -1 {
  try {
    const prevEl =
      document.querySelector(`[data-dock-slot="${prevId}"]`) ??
      document.querySelector(`[data-dock-id="${prevId}"]`);
    const nextEl =
      document.querySelector(`[data-dock-slot="${nextId}"]`) ??
      document.querySelector(`[data-dock-id="${nextId}"]`);
    if (prevEl && nextEl) {
      return nextEl.getBoundingClientRect().left >= prevEl.getBoundingClientRect().left ? 1 : -1;
    }
  } catch {
    // 降级保护
  }
  return 1;
}
