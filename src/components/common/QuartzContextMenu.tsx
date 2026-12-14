import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence, useIsPresent } from "framer-motion";
import { isWindowJustFocused } from "../../utils/windowFocusGrace";
import { ContextInlineInputItem } from "./contextMenu/ContextInlineInputItem";
import { SubMenuPopup } from "./contextMenu/SubMenuPopup";
import {
  MAIN_MENU_WIDTH,
  MenuCoords,
  SAME_SPOT_TOLERANCE_PX,
  computeFlippedMainMenuCoords,
} from "./contextMenu/menuPosition";

export type ContextMenuItem =
  | {
      type: "action";
      label: string;
      icon?: React.ReactNode;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onClick: () => void;
    }
  | {
      type: "submenu";
      label: string;
      icon?: React.ReactNode;
      children: ContextMenuItem[];
    }
  | {
      type: "inline-input";
      placeholder: string;
      triggerLabel: string;
      triggerIcon?: React.ReactNode;
      onSubmit: (value: string) => Promise<void> | void;
    }
  | {
      type: "separator";
    };

export interface QuartzContextMenuProps {
  open: boolean;
  menuKey: number;
  x: number;
  y: number;
  items: ContextMenuItem[];
  onDismiss: (reason?: "outside-pointer" | "other") => void;
  /** 外部遮罩解除并等待浏览器重算 :hover 后触发，用于无闪烁释放宿主行高亮 */
  onReleaseHighlight?: (menuKey: number) => void;
  /** 退出动画与高亮释放均完成后触发，用于安全卸载宿主菜单状态 */
  onExitComplete?: (menuKey: number) => void;
}

const ContextMenuSurface: React.FC<{
  x: number;
  y: number;
  items: ContextMenuItem[];
  onDismiss: () => void;
}> = ({ x, y, items, onDismiss }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const isPresent = useIsPresent();
  const isSubMenuEditingRef = useRef(false);
  const [coords, setCoords] = useState<MenuCoords>(() =>
    computeFlippedMainMenuCoords(x, y, MAIN_MENU_WIDTH, 200)
  );
  const [activeSubMenu, setActiveSubMenu] = useState<{
    rect: DOMRect;
    children: ContextMenuItem[];
  } | null>(null);

  const handleSubMenuEditingChange = useCallback((editing: boolean) => {
    isSubMenuEditingRef.current = editing;
  }, []);

  const isSubMenuInputLocked = () => {
    if (isSubMenuEditingRef.current) return true;
    const activeEl = document.activeElement as HTMLElement | null;
    return Boolean(
      activeEl?.tagName === "INPUT" && activeEl.closest('[data-quartz-submenu="true"]')
    );
  };

  // 使用 offsetWidth/offsetHeight 读取未受缩放动画影响的真实布局尺寸
  useLayoutEffect(() => {
    if (!containerRef.current) return;
    const width = containerRef.current.offsetWidth || MAIN_MENU_WIDTH;
    const height = containerRef.current.offsetHeight || 200;
    setCoords(computeFlippedMainMenuCoords(x, y, width, height));
  }, [x, y, items]);

  return (
    <>
      <motion.div
        ref={containerRef}
        data-quartz-menu="true"
        initial={{
          opacity: 0,
          scale: 0.92,
          y: coords.originY === "top" ? -4 : 4,
        }}
        animate={{
          opacity: 1,
          scale: 1,
          y: 0,
        }}
        exit={{
          opacity: 0,
          scale: 0.95,
          y: coords.originY === "top" ? -2 : 2,
          transition: { duration: 0.1, ease: [0.4, 0, 1, 1] },
        }}
        transition={{
          type: "spring",
          stiffness: 480,
          damping: 30,
          mass: 0.8,
        }}
        style={{
          left: coords.left,
          top: coords.top,
          transformOrigin: `${coords.originX} ${coords.originY}`,
        }}
        className="fixed z-[10000] min-w-[168px] max-w-[244px] w-max rounded-xl p-1 select-none overflow-hidden"
      >
        {/* 独立毛玻璃背景层，避免按钮悬停重绘触发背景模糊重采样 */}
        <div
          className="absolute inset-0 rounded-xl backdrop-blur-[24px] backdrop-saturate-[180%] border border-slate-900/[0.12] dark:border-white/[0.13] shadow-[inset_0_1px_0_rgba(255,255,255,0.95),0_16px_36px_-6px_rgba(15,23,42,0.22),0_4px_12px_-2px_rgba(15,23,42,0.10)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.10),0_18px_38px_-6px_rgba(0,0,0,0.58),0_4px_12px_-2px_rgba(0,0,0,0.34)] pointer-events-none"
          style={{
            background: "var(--quartz-menu-bg)",
            transform: "translateZ(0)",
          }}
        />

        <div className="relative z-10 flex flex-col gap-0.5">
          {items.map((item, idx) => {
            if (item.type === "separator") {
              return <div key={idx} className="my-1 mx-1.5 quartz-divider" />;
            }

            if (item.type === "submenu") {
              return (
                <div
                  key={idx}
                  onMouseEnter={(e) => {
                    if (isSubMenuInputLocked()) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    setActiveSubMenu({ rect, children: item.children });
                  }}
                  className="quartz-hover-surface quartz-hover-subtle w-full h-7 px-2 rounded-lg flex items-center justify-between text-left text-xs text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white transition-colors duration-150 group select-none"
                >
                  <div className="relative z-10 flex items-center gap-2 min-w-0 flex-1 mr-1">
                    {item.icon && (
                      <span className="shrink-0 w-4 h-4 text-slate-500 dark:text-slate-400 flex items-center justify-center">
                        {item.icon}
                      </span>
                    )}
                    <span className="truncate flex-1 font-medium">{item.label}</span>
                  </div>
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.1"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="relative z-10 text-slate-400 dark:text-slate-500 group-hover:text-slate-600 dark:group-hover:text-slate-300 shrink-0"
                  >
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </div>
              );
            }

            if (item.type === "inline-input") {
              return (
                <ContextInlineInputItem
                  key={idx}
                  placeholder={item.placeholder}
                  triggerLabel={item.triggerLabel}
                  triggerIcon={item.triggerIcon}
                  onSubmit={item.onSubmit}
                  onClose={onDismiss}
                />
              );
            }

            if (item.type === "action") {
              return (
                <button
                  key={idx}
                  type="button"
                  disabled={item.disabled}
                  data-hover-disabled={item.disabled ? "true" : undefined}
                  onMouseEnter={() => {
                    if (isSubMenuInputLocked()) return;
                    setActiveSubMenu(null);
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!item.disabled) {
                      item.onClick();
                      onDismiss();
                    }
                  }}
                  className={`group quartz-hover-surface w-full h-7 px-2 rounded-lg flex items-center justify-between text-left text-xs transition-colors duration-150 focus:outline-none select-none ${
                    item.disabled
                      ? "opacity-40 text-slate-400 dark:text-slate-500"
                      : item.danger
                      ? "quartz-hover-danger text-slate-700 dark:text-slate-200 hover:text-red-600 dark:hover:text-red-400"
                      : "quartz-hover-subtle text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white"
                  }`}
                >
                  <div className="relative z-10 flex items-center gap-2 min-w-0 flex-1 mr-1">
                    {item.icon && (
                      <span
                        className={`shrink-0 w-4 h-4 flex items-center justify-center transition-colors duration-150 ${
                          item.danger
                            ? "text-slate-400 group-hover:text-red-600 dark:group-hover:text-red-400"
                            : "text-slate-500 dark:text-slate-400"
                        }`}
                      >
                        {item.icon}
                      </span>
                    )}
                    <span className="truncate flex-1 font-medium">{item.label}</span>
                  </div>
                  {item.shortcut && (
                    <span className="relative z-10 text-[10px] text-slate-400 dark:text-slate-500 font-sans tabular-nums ml-2 shrink-0">
                      {item.shortcut}
                    </span>
                  )}
                </button>
              );
            }

            return null;
          })}
        </div>
      </motion.div>

      {/* 绑定 isPresent 使子菜单随主菜单同步退场，避免延迟滞留 */}
      <AnimatePresence>
        {isPresent && activeSubMenu && (
          <SubMenuPopup
            key="submenu-active"
            parentRect={activeSubMenu.rect}
            items={activeSubMenu.children}
            onClose={onDismiss}
            onEditingChange={handleSubMenuEditingChange}
          />
        )}
      </AnimatePresence>
    </>
  );
};

/**
 * 通用右键上下文菜单，通过 Portal 挂载至 document.body。
 * 支持视口边缘自动翻转、二级子菜单、内联输入项及外部点击防穿透消费。
 */
export const QuartzContextMenu: React.FC<QuartzContextMenuProps> = ({
  open,
  menuKey,
  x,
  y,
  items,
  onDismiss,
  onReleaseHighlight,
  onExitComplete,
}) => {
  const [isConsumingOutsideClick, setIsConsumingOutsideClick] = useState(false);
  const consumingPointerIdRef = useRef<number | null>(null);
  const consumeSafetyTimerRef = useRef<number | null>(null);
  const isRelayingRef = useRef(false);
  // 汇合门控：必须等退出动画与双帧高亮释放均完成后才触发 onExitComplete，防止提前卸载残留孤儿行高亮
  const exitCompletedRef = useRef(false);
  const highlightReleasedRef = useRef(false);
  const prevCycleRef = useRef<{ open: boolean; menuKey: number }>({ open, menuKey });

  if (
    prevCycleRef.current.menuKey !== menuKey ||
    (open && !prevCycleRef.current.open)
  ) {
    exitCompletedRef.current = false;
    highlightReleasedRef.current = false;
  }
  prevCycleRef.current = { open, menuKey };

  const isOverlayBlocking = open || isConsumingOutsideClick;

  // 待遮罩恢复 pointer-events-none 并经双帧 rAF 完成 :hover 重算后再释放行高亮，避免双段闪烁
  useEffect(() => {
    if (isOverlayBlocking) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        highlightReleasedRef.current = true;
        onReleaseHighlight?.(menuKey);
        if (exitCompletedRef.current) {
          onExitComplete?.(menuKey);
        }
      });
    });
    return () => {
      if (raf1) window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [isOverlayBlocking, menuKey, onReleaseHighlight, onExitComplete]);

  const clearOutsideConsume = useCallback(() => {
    if (consumeSafetyTimerRef.current !== null) {
      window.clearTimeout(consumeSafetyTimerRef.current);
      consumeSafetyTimerRef.current = null;
    }
    consumingPointerIdRef.current = null;
    setIsConsumingOutsideClick(false);
  }, []);

  useEffect(() => {
    if (open) {
      clearOutsideConsume();
    }
  }, [open, menuKey, clearOutsideConsume]);

  useEffect(() => {
    return () => {
      if (consumeSafetyTimerRef.current !== null) {
        window.clearTimeout(consumeSafetyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open && !isConsumingOutsideClick) return;

    const handleGlobalContextMenu = (e: MouseEvent) => {
      if (isRelayingRef.current) return;

      const elements = document.elementsFromPoint(e.clientX, e.clientY);

      if (open && elements.some((el) => el.closest?.("[data-quartz-menu='true']"))) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      let targetEl: HTMLElement | null = null;
      for (const el of elements) {
        const matched = el.closest?.('[data-context-menu-target="true"]') as HTMLElement | null;
        if (matched) {
          targetEl = matched;
          break;
        }
      }

      if (targetEl) {
        e.preventDefault();
        e.stopPropagation();

        if (
          open &&
          targetEl.getAttribute("data-context-active") === "true" &&
          Math.hypot(e.clientX - x, e.clientY - y) <= SAME_SPOT_TOLERANCE_PX
        ) {
          return;
        }

        clearOutsideConsume();

        isRelayingRef.current = true;
        try {
          const evt = new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: e.clientX,
            clientY: e.clientY,
            button: 2,
          });
          targetEl.dispatchEvent(evt);
        } finally {
          isRelayingRef.current = false;
        }
        return;
      }

      e.preventDefault();
      e.stopPropagation();
      clearOutsideConsume();
      if (open) {
        onDismiss();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!open || e.key !== "Escape") return;
      if (e.isComposing) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl?.tagName === "INPUT" && activeEl.closest("[data-quartz-menu='true']")) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    };

    window.addEventListener("contextmenu", handleGlobalContextMenu, { capture: true });
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener("contextmenu", handleGlobalContextMenu, { capture: true });
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [open, x, y, isConsumingOutsideClick, onDismiss, clearOutsideConsume]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className={`fixed inset-0 z-[10000] ${
        isOverlayBlocking ? "pointer-events-auto" : "pointer-events-none"
      }`}
      onPointerDown={(e) => {
        const isInsideMenu = !!(e.target as Element)?.closest?.("[data-quartz-menu='true']");
        if (isInsideMenu) return;

        if (isConsumingOutsideClick) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }

        if (!open) return;

        if (isWindowJustFocused()) {
          e.stopPropagation();
          return;
        }

        if (e.button === 0 || e.button === 1) {
          e.preventDefault();
          e.stopPropagation();
          consumingPointerIdRef.current = e.pointerId;
          setIsConsumingOutsideClick(true);
          if (consumeSafetyTimerRef.current !== null) {
            window.clearTimeout(consumeSafetyTimerRef.current);
          }
          // 兜底释放：防止指针移出窗口外松开导致未触发 pointerup/click 而锁死遮罩
          consumeSafetyTimerRef.current = window.setTimeout(clearOutsideConsume, 250);
          onDismiss("outside-pointer");
        }
      }}
      onPointerUp={(e) => {
        if (!isConsumingOutsideClick) return;
        e.preventDefault();
        e.stopPropagation();
        if (
          consumingPointerIdRef.current === null ||
          e.pointerId === consumingPointerIdRef.current
        ) {
          window.setTimeout(clearOutsideConsume, 0);
        }
      }}
      onMouseUp={(e) => {
        if (!isConsumingOutsideClick) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={(e) => {
        if (!isConsumingOutsideClick) return;
        e.preventDefault();
        e.stopPropagation();
        clearOutsideConsume();
      }}
      onPointerCancel={() => {
        if (isConsumingOutsideClick) {
          clearOutsideConsume();
        }
      }}
      onWheel={(e) => {
        if (!(e.target as Element)?.closest?.("[data-quartz-menu='true']")) {
          e.stopPropagation();
        }
      }}
    >
      <div className={open ? "pointer-events-auto" : "pointer-events-none"}>
        <AnimatePresence
          key={menuKey}
          onExitComplete={() => {
            exitCompletedRef.current = true;
            if (highlightReleasedRef.current) {
              onExitComplete?.(menuKey);
            }
          }}
        >
          {open && (
            <ContextMenuSurface
              key={`surface-${menuKey}`}
              x={x}
              y={y}
              items={items}
              onDismiss={onDismiss}
            />
          )}
        </AnimatePresence>
      </div>
    </div>,
    document.body
  );
};
