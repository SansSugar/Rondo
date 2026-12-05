import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence, useIsPresent } from "framer-motion";
import { isWindowJustFocused } from "../../utils/windowFocusGrace";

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

const ContextInlineInputItem: React.FC<{
  placeholder: string;
  triggerLabel: string;
  triggerIcon?: React.ReactNode;
  onSubmit: (value: string) => Promise<void> | void;
  onClose: () => void;
}> = ({ placeholder, triggerLabel, triggerIcon, onSubmit, onClose }) => {
  const [isEditing, setIsEditing] = useState(false);
  const [val, setVal] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isEditing) return;
    const rafId = requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(rafId);
  }, [isEditing]);

  const handleCommit = async () => {
    const trimmed = val.trim();
    if (!trimmed || isSubmitting) return;
    try {
      setIsSubmitting(true);
      await onSubmit(trimmed);
      onClose();
    } catch {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="relative w-full h-7">
      <AnimatePresence initial={false}>
        {!isEditing ? (
          <motion.button
            key="trigger"
            type="button"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
            onClick={(e) => {
              e.stopPropagation();
              setIsEditing(true);
            }}
            className="group quartz-hover-surface quartz-hover-subtle absolute inset-0 w-full h-7 px-2 rounded-lg flex items-center justify-between text-left text-xs text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white transition-colors duration-150 focus:outline-none select-none transform-gpu"
          >
            <div className="relative z-10 flex items-center gap-2 min-w-0 flex-1">
              {triggerIcon && (
                <span className="shrink-0 w-4 h-4 flex items-center justify-center text-slate-500 dark:text-slate-400">
                  {triggerIcon}
                </span>
              )}
              <span className="truncate flex-1 font-medium">{triggerLabel}</span>
            </div>
          </motion.button>
        ) : (
          <motion.div
            key="input"
            initial={{ opacity: 0, scaleX: 0.88, scaleY: 0.92 }}
            animate={{ opacity: 1, scaleX: 1, scaleY: 1 }}
            exit={{ opacity: 0, scaleX: 0.88, scaleY: 0.92 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            style={{ transformOrigin: "left center" }}
            onClick={(e) => e.stopPropagation()}
            className="absolute inset-0 flex items-center px-0.5 transform-gpu"
          >
            <input
              ref={inputRef}
              type="text"
              placeholder={placeholder}
              value={val}
              disabled={isSubmitting}
              onChange={(e) => setVal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (e.nativeEvent.isComposing) return;
                  e.stopPropagation();
                  handleCommit();
                } else if (e.key === "Escape") {
                  e.stopPropagation();
                  setIsEditing(false);
                }
              }}
              onBlur={() => {
                if (!val.trim() && !isSubmitting) {
                  setIsEditing(false);
                }
              }}
              style={{
                caretColor: "var(--ambient-accent, #D97706)",
              }}
              className="quartz-input w-full h-6 px-2 text-[11px] rounded-lg"
            />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

const SUB_MENU_WIDTH = 156;
const MENU_EDGE_MARGIN = 8;
const SAME_SPOT_TOLERANCE_PX = 8;

interface MenuCoords {
  left: number;
  top: number;
  originX: "left" | "right";
  originY: "top" | "bottom";
}

function computeFlippedMainMenuCoords(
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

function computeFlippedSubMenuCoords(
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

const SubMenuPopup: React.FC<{
  parentRect: DOMRect;
  items: ContextMenuItem[];
  onClose: () => void;
}> = ({ parentRect, items, onClose }) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<MenuCoords>(() =>
    computeFlippedSubMenuCoords(parentRect, SUB_MENU_WIDTH, 200)
  );

  useLayoutEffect(() => {
    if (!menuRef.current) return;
    // 读取未受缩放动画影响的真实布局尺寸
    const width = menuRef.current.offsetWidth || SUB_MENU_WIDTH;
    const height = menuRef.current.offsetHeight || 200;
    setCoords(computeFlippedSubMenuCoords(parentRect, width, height));
  }, [parentRect]);

  return (
    <motion.div
      ref={menuRef}
      data-quartz-menu="true"
      initial={{
        opacity: 0,
        scale: 0.94,
        x: coords.originX === "left" ? -6 : 6,
      }}
      animate={{
        opacity: 1,
        scale: 1,
        x: 0,
      }}
      exit={{
        opacity: 0,
        scale: 0.95,
        x: coords.originX === "left" ? -4 : 4,
        transition: { duration: 0.1, ease: [0.4, 0, 1, 1] },
      }}
      transition={{
        type: "spring",
        stiffness: 480,
        damping: 32,
        mass: 0.8,
      }}
      style={{
        left: coords.left,
        top: coords.top,
        transformOrigin: `${coords.originX} ${coords.originY}`,
      }}
      className="fixed z-[10001] min-w-[156px] max-w-[232px] w-max max-h-[300px] overflow-hidden rounded-xl p-1 select-none"
    >
      {/* 独立毛玻璃背景层，避免按钮悬停重绘触发背景模糊重采样 */}
      <div
        className="absolute inset-0 rounded-xl backdrop-blur-[24px] backdrop-saturate-[180%] border border-slate-900/[0.12] dark:border-white/[0.13] shadow-[inset_0_1px_0_rgba(255,255,255,0.95),0_16px_36px_-6px_rgba(15,23,42,0.22),0_4px_12px_-2px_rgba(15,23,42,0.10)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.10),0_18px_38px_-6px_rgba(0,0,0,0.58),0_4px_12px_-2px_rgba(0,0,0,0.34)] pointer-events-none"
        style={{
          background: "var(--quartz-menu-bg)",
          transform: "translateZ(0)",
        }}
      />

      <div className="relative z-10 flex flex-col gap-0.5 overflow-y-auto max-h-[292px]">
        {items.map((item, idx) => {
          if (item.type === "separator") {
            return <div key={idx} className="my-1 mx-1.5 quartz-divider" />;
          }
          if (item.type === "inline-input") {
            return (
              <ContextInlineInputItem
                key={idx}
                placeholder={item.placeholder}
                triggerLabel={item.triggerLabel}
                triggerIcon={item.triggerIcon}
                onSubmit={item.onSubmit}
                onClose={onClose}
              />
            );
          }
          if (item.type === "action") {
            return (
              <button
                key={idx}
                disabled={item.disabled}
                data-hover-disabled={item.disabled ? "true" : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!item.disabled) {
                    item.onClick();
                    onClose();
                  }
                }}
                className={`group quartz-hover-surface w-full h-7 px-2 rounded-lg flex items-center justify-between text-left text-xs transition-colors duration-150 focus:outline-none select-none ${
                  item.disabled
                    ? "opacity-40 text-slate-400 dark:text-slate-500 cursor-not-allowed"
                    : item.danger
                    ? "quartz-hover-danger text-slate-700 dark:text-slate-200 hover:text-red-600 dark:hover:text-red-400"
                    : "quartz-hover-subtle text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white"
                }`}
              >
                <div className="relative z-10 flex items-center gap-2 min-w-0 flex-1 mr-1">
                  {item.icon && (
                    <span
                      className={`shrink-0 w-4 h-4 flex items-center justify-center transition-colors duration-150 ${
                        item.danger ? "text-slate-400 group-hover:text-red-600 dark:group-hover:text-red-400" : "text-slate-500 dark:text-slate-400"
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
  );
};

const MAIN_MENU_WIDTH = 168;

const ContextMenuSurface: React.FC<{
  x: number;
  y: number;
  items: ContextMenuItem[];
  onDismiss: () => void;
}> = ({ x, y, items, onDismiss }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const isPresent = useIsPresent();
  const [coords, setCoords] = useState<MenuCoords>(() =>
    computeFlippedMainMenuCoords(x, y, MAIN_MENU_WIDTH, 200)
  );
  const [activeSubMenu, setActiveSubMenu] = useState<{
    rect: DOMRect;
    children: ContextMenuItem[];
  } | null>(null);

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
                    const rect = e.currentTarget.getBoundingClientRect();
                    setActiveSubMenu({ rect, children: item.children });
                  }}
                  className="quartz-hover-surface quartz-hover-subtle w-full h-7 px-2 rounded-lg flex items-center justify-between text-left text-xs text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white transition-colors duration-150 group cursor-default select-none"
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
                  disabled={item.disabled}
                  data-hover-disabled={item.disabled ? "true" : undefined}
                  onMouseEnter={() => setActiveSubMenu(null)}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!item.disabled) {
                      item.onClick();
                      onDismiss();
                    }
                  }}
                  className={`group quartz-hover-surface w-full h-7 px-2 rounded-lg flex items-center justify-between text-left text-xs transition-colors duration-150 focus:outline-none select-none ${
                    item.disabled
                      ? "opacity-40 text-slate-400 dark:text-slate-500 cursor-not-allowed"
                      : item.danger
                      ? "quartz-hover-danger text-slate-700 dark:text-slate-200 hover:text-red-600 dark:hover:text-red-400"
                      : "quartz-hover-subtle text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white"
                  }`}
                >
                  <div className="relative z-10 flex items-center gap-2 min-w-0 flex-1 mr-1">
                    {item.icon && (
                      <span
                        className={`shrink-0 w-4 h-4 flex items-center justify-center transition-colors duration-150 ${
                          item.danger ? "text-slate-400 group-hover:text-red-600 dark:group-hover:text-red-400" : "text-slate-500 dark:text-slate-400"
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

  // 新菜单开启或抢占重定位时，立即清除遗留的外部点击消费锁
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

      // 右键点击菜单内部时仅拦截原生菜单，不穿透至底层目标
      if (open && elements.some((el) => el.closest?.("[data-quartz-menu='true']"))) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      // 穿透遮罩命中底层可右键目标元素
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

        // 同一活跃目标 8px 内重复右键时保持原位，避免关闭重开闪烁
        if (
          open &&
          targetEl.getAttribute("data-context-active") === "true" &&
          Math.hypot(e.clientX - x, e.clientY - y) <= SAME_SPOT_TOLERANCE_PX
        ) {
          return;
        }

        clearOutsideConsume();

        // 同步重派发 contextmenu 至底层目标，实现无延迟切换与重定位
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
      // 焦点位于内联输入框时交由输入框自身处理 Escape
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

        // 消费态期间继续阻挡任何连点穿透
        if (isConsumingOutsideClick) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }

        if (!open) return;

        // 失焦唤醒窗口的伴生点击：保持菜单且阻挡该点击穿透到底层
        if (isWindowJustFocused()) {
          e.stopPropagation();
          return;
        }

        // 仅左键/中键关闭菜单，右键交由 contextmenu 监听统一路由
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
          // 延迟至当前任务末尾，确保紧随其后的合成 click 事件同样被遮罩消耗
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
        // 仅阻止菜单外部的滚轮传递，保留多歌单时二级子菜单内部的纵向滚动
        if (!(e.target as Element)?.closest?.("[data-quartz-menu='true']")) {
          e.stopPropagation();
        }
      }}
    >
      {/* open=false 时立即切断退场子树的指针事件，避免 AnimatePresence 冻结旧 props 阻挡底层交互 */}
      <div className={open ? "pointer-events-auto" : "pointer-events-none"}>
        {/* 按 menuKey 隔离 AnimatePresence，防止快速切换或打断退场时出现双菜单重影 */}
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
