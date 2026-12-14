export const MAIN_MENU_WIDTH = 168;
export const SUB_MENU_WIDTH = 156;
export const MENU_EDGE_MARGIN = 8;
export const SAME_SPOT_TOLERANCE_PX = 8;

export interface MenuCoords {
  left: number;
  top: number;
  originX: "left" | "right";
  originY: "top" | "bottom";
}

export function computeFlippedMainMenuCoords(
  cursorX: number,
  cursorY: number,
  width: number,
  height: number
): MenuCoords {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;

  let left = Math.max(MENU_EDGE_MARGIN, cursorX);
  let originX: "left" | "right" = "left";
  if (cursorX + width > vw - MENU_EDGE_MARGIN) {
    // 优先向左翻转，使菜单右上角贴齐鼠标横坐标，防止光标落入菜单内部
    left = Math.max(MENU_EDGE_MARGIN, cursorX - width);
    originX = "right";
  }

  let top = Math.max(MENU_EDGE_MARGIN, cursorY);
  let originY: "top" | "bottom" = "top";
  if (cursorY + height > vh - MENU_EDGE_MARGIN) {
    // 优先向上翻转，使菜单底边贴齐鼠标纵坐标
    top = Math.max(MENU_EDGE_MARGIN, cursorY - height);
    originY = "bottom";
  }

  return { left, top, originX, originY };
}

export function computeFlippedSubMenuCoords(
  parentRect: DOMRect,
  width: number,
  height: number
): MenuCoords {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;

  let left = parentRect.right + 4;
  let originX: "left" | "right" = "left";
  if (left + width > vw - MENU_EDGE_MARGIN) {
    left = Math.max(MENU_EDGE_MARGIN, parentRect.left - width - 4);
    originX = "right";
  }

  let top = Math.max(MENU_EDGE_MARGIN, parentRect.top - 4);
  let originY: "top" | "bottom" = "top";
  if (top + height > vh - MENU_EDGE_MARGIN) {
    // 底部溢出时优先与父菜单项底边对齐并向上展开
    top = Math.max(
      MENU_EDGE_MARGIN,
      Math.min(parentRect.bottom + 4 - height, vh - height - MENU_EDGE_MARGIN)
    );
    originY = "bottom";
  }

  return { left, top, originX, originY };
}
