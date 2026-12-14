import React, { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useTranslation } from "../../i18n";

export interface MainTitleBarProps {
  isMaximized: boolean;
  onMaximizedChange: (maximized: boolean) => void;
}

/**
 * 主窗口无边框顶栏：
 * - 监听窗口缩放同步最大化状态
 * - 最小化/最大化按钮遵循 .quartz-hover-surface.quartz-hover-subtle 浮点 opacity 规范
 */
export const MainTitleBar: React.FC<MainTitleBarProps> = ({
  isMaximized,
  onMaximizedChange,
}) => {
  const { t } = useTranslation();

  useEffect(() => {
    let active = true;
    let resizeTimer: number | null = null;
    let unlistenResize: (() => void) | undefined;
    let usingDomResize = false;

    const checkMaximized = async () => {
      try {
        const win = WebviewWindow.getCurrent();
        const max = await win.isMaximized();
        if (active) {
          onMaximizedChange(max);
        }
      } catch {
        // 忽略窗口状态查询异常
      }
    };

    const scheduleCheck = () => {
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        void checkMaximized();
      }, 100);
    };

    void checkMaximized();

    try {
      WebviewWindow.getCurrent()
        .onResized(() => {
          scheduleCheck();
        })
        .then((fn) => {
          if (active) unlistenResize = fn;
          else fn();
        })
        .catch(() => {
          if (active && !usingDomResize) {
            usingDomResize = true;
            window.addEventListener("resize", scheduleCheck);
          }
        });
    } catch {
      usingDomResize = true;
      window.addEventListener("resize", scheduleCheck);
    }

    return () => {
      active = false;
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      unlistenResize?.();
      if (usingDomResize) {
        window.removeEventListener("resize", scheduleCheck);
      }
    };
  }, [onMaximizedChange]);

  const handleMinimize = () => {
    void invoke("app_minimize");
  };

  const handleToggleMaximize = async () => {
    await invoke("app_toggle_maximize");
    try {
      const max = await WebviewWindow.getCurrent().isMaximized();
      onMaximizedChange(max);
    } catch {
      // 忽略窗口状态查询异常
    }
  };

  const handleClose = () => {
    void invoke("app_close");
  };

  const handleHeaderMouseDown = (e: React.MouseEvent) => {
    if (e.button === 0 && !(e.target as HTMLElement).closest("button")) {
      void invoke("app_start_dragging");
    }
  };

  return (
    <header
      onMouseDown={handleHeaderMouseDown}
      className="relative z-30 h-9 px-4 flex items-center justify-between cursor-default"
    >
      <div className="flex items-center gap-2 pointer-events-none">
        <img
          src="/rondo-icon.png"
          alt=""
          draggable={false}
          className="w-4 h-4 rounded-[4px] object-contain select-none"
        />
        <span className="text-xs font-semibold tracking-[0.04em] text-slate-700 dark:text-slate-300">
          Rondo
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={handleMinimize}
          aria-label={t("window.minimize")}
          className="quartz-hover-surface quartz-hover-subtle w-7 h-[26px] rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white active:scale-[0.93] transition-[color,transform] duration-100 ease-out select-none outline-none"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="relative z-10 pointer-events-none"
          >
            <path d="M5 12h14" />
          </svg>
        </button>

        <button
          type="button"
          onClick={handleToggleMaximize}
          aria-label={isMaximized ? t("window.restore") : t("window.maximize")}
          className="quartz-hover-surface quartz-hover-subtle w-7 h-[26px] rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white active:scale-[0.93] transition-[color,transform] duration-100 ease-out select-none outline-none"
        >
          {isMaximized ? (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="relative z-10 pointer-events-none"
            >
              <rect width="11" height="11" x="4" y="9" rx="2" />
              <path d="M9 4h9a2 2 0 0 1 2 2v9" />
            </svg>
          ) : (
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="relative z-10 pointer-events-none"
            >
              <rect width="16" height="16" x="4" y="4" rx="2" />
            </svg>
          )}
        </button>

        <button
          type="button"
          onClick={handleClose}
          aria-label={t("window.closeToTray")}
          className="group relative w-7 h-[26px] rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-white active:scale-[0.93] transition-[color,transform] duration-100 ease-out select-none outline-none overflow-hidden"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[inherit] bg-[#EF4444] opacity-0 group-hover:opacity-100 transition-opacity duration-100 ease-out transform-gpu"
          />
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="relative z-10 pointer-events-none"
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>
    </header>
  );
};
