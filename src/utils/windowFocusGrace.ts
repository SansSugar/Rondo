import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * 窗口失焦重聚焦容差管理器。
 *
 * 用于防止窗口在失焦状态下被点击唤醒时，误触发点击外部关闭（Click-Outside-to-Close）。
 * 仅作用于外部关闭监听，不拦截全局鼠标事件，从而保证播放/暂停、切歌、音量等控件在失焦态下仍可单次点击生效。
 */

let lastFocusTime = 0;
let isCurrentlyFocused = typeof document !== "undefined" ? document.hasFocus() : true;

if (typeof window !== "undefined") {
  window.addEventListener("blur", () => {
    isCurrentlyFocused = false;
  });

  window.addEventListener("focus", () => {
    isCurrentlyFocused = true;
    lastFocusTime = performance.now();
  });

  // 结合 Tauri 原生窗口焦点事件作为系统级双保险
  try {
    getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (!focused) {
          isCurrentlyFocused = false;
        } else {
          isCurrentlyFocused = true;
          lastFocusTime = performance.now();
        }
      })
      .catch(() => {
        // 降级使用原生 DOM focus/blur
      });
  } catch {
    // 降级使用原生 DOM focus/blur
  }
}

/**
 * 判断当前是否处于失焦态或刚重获焦点的容差窗口内（无 DOM 环境返回 `false`）。
 *
 * @param graceWindowMs 聚焦后容差时长（ms），默认 250ms
 */
export function isWindowJustFocused(graceWindowMs: number = 250): boolean {
  if (typeof document === "undefined") return false;

  if (!document.hasFocus() || !isCurrentlyFocused) {
    return true;
  }

  const now = performance.now();
  if (lastFocusTime > 0 && now - lastFocusTime <= graceWindowMs) {
    return true;
  }

  return false;
}
