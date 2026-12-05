import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";

export interface QuartzSelectOption {
  value: string;
  label: string;
  hint?: string;
  dividerAfter?: boolean;
}

interface QuartzSelectProps {
  value: string;
  options: QuartzSelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  className?: string;
  menuMinWidth?: number;
}

interface PopupCoords {
  left?: number;
  right?: number;
  top: number;
  minWidth: number;
  maxWidth: number;
  openUpward: boolean;
}

const VIEWPORT_MARGIN = 10;
const SELECT_MAX_WIDTH = 216;

/**
 * 通用 Quartz 石英风格下拉选择器。
 * 弹出菜单通过 Portal 挂载至 document.body 并采用独立 z-0 毛玻璃层隔离，避免被卡片 overflow-hidden 裁切或引发悬停闪烁。
 */
export const QuartzSelect: React.FC<QuartzSelectProps> = ({
  value,
  options,
  onChange,
  ariaLabel,
  className = "",
  menuMinWidth = 0,
}) => {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<PopupCoords>({
    right: 0,
    top: 0,
    minWidth: menuMinWidth,
    maxWidth: SELECT_MAX_WIDTH,
    openUpward: false,
  });

  const selectedOption = options.find((opt) => opt.value === value) ?? options[0];

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    // 通过静态外包容器测量位置与宽高，确保菜单边缘始终严格对齐触发按钮
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxWidth = Math.min(SELECT_MAX_WIDTH, Math.max(120, vw - VIEWPORT_MARGIN * 2));
    const minWidth = Math.min(maxWidth, Math.max(menuMinWidth, rect.width));
    const estimatedMenuWidth = Math.min(maxWidth, Math.max(minWidth, menuRef.current?.offsetWidth ?? minWidth));
    const estimatedHeight = Math.min(260, options.length * 35 + 16);

    const canAlignRight =
      rect.right - estimatedMenuWidth >= VIEWPORT_MARGIN &&
      rect.right <= vw - VIEWPORT_MARGIN;

    const spaceBelow = vh - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    const top = openUpward
      ? Math.max(VIEWPORT_MARGIN, rect.top - 6)
      : Math.min(vh - VIEWPORT_MARGIN, rect.bottom + 6);

    if (canAlignRight) {
      setCoords({
        right: vw - rect.right,
        top,
        minWidth,
        maxWidth,
        openUpward,
      });
    } else {
      const left = Math.max(
        VIEWPORT_MARGIN,
        Math.min(rect.left, vw - estimatedMenuWidth - VIEWPORT_MARGIN)
      );
      setCoords({
        left,
        top,
        minWidth,
        maxWidth,
        openUpward,
      });
    }
  }, [menuMinWidth, options.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        (triggerRef.current && triggerRef.current.contains(target)) ||
        (menuRef.current && menuRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    const handleReposition = () => updatePosition();

    window.addEventListener("pointerdown", handlePointerDown, { capture: true });
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, { capture: true });
      window.removeEventListener("keydown", handleKeyDown, { capture: true });
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, { capture: true });
    };
  }, [open, updatePosition]);

  return (
    <>
      <div ref={anchorRef} className="relative inline-flex shrink-0">
        <button
          ref={triggerRef}
          type="button"
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className={`group quartz-btn quartz-btn-secondary quartz-select-trigger h-8 w-auto max-w-[216px] justify-between px-3 gap-1.5 ${className}`}
        >
          <span className="truncate text-xs font-medium text-[#0F172A] dark:text-[#F1F5F9]">
            {selectedOption?.label ?? value}
          </span>
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.0"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`shrink-0 text-slate-400 dark:text-[#94A3B8] transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
              open ? "rotate-180" : ""
            }`}
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>
      </div>

      {typeof document !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {open && (
              <motion.div
                ref={menuRef}
                role="listbox"
                aria-label={ariaLabel}
                initial={{
                  opacity: 0,
                  scaleX: 0.96,
                  scaleY: 0.84,
                  y: coords.openUpward ? 10 : -10,
                }}
                animate={{
                  opacity: 1,
                  scaleX: 1,
                  scaleY: 1,
                  y: 0,
                  transition: {
                    type: "spring",
                    stiffness: 360,
                    damping: 26,
                    mass: 0.85,
                    opacity: { duration: 0.14, ease: "easeOut" },
                  },
                }}
                exit={{
                  opacity: 0,
                  scaleX: 0.96,
                  scaleY: 0.86,
                  y: coords.openUpward ? 8 : -8,
                  transition: {
                    duration: 0.17,
                    ease: [0.32, 0.72, 0, 1],
                  },
                }}
                style={{
                  left: coords.left,
                  right: coords.right,
                  top: coords.openUpward ? undefined : coords.top,
                  bottom: coords.openUpward ? window.innerHeight - coords.top : undefined,
                  width: "max-content",
                  minWidth: coords.minWidth,
                  maxWidth: coords.maxWidth,
                  transformOrigin: coords.openUpward
                    ? coords.right !== undefined
                      ? "bottom right"
                      : "bottom left"
                    : coords.right !== undefined
                    ? "top right"
                    : "top left",
                }}
                className="fixed z-[10010] rounded-xl p-1 select-none"
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-xl bg-white/[0.98] dark:bg-[#192132]/[0.97] backdrop-blur-[24px] border border-slate-900/[0.16] dark:border-white/[0.16] shadow-[inset_0_1px_0_#FFFFFF,0_16px_38px_-6px_rgba(15,23,42,0.22),0_6px_16px_-3px_rgba(15,23,42,0.10),0_0_0_1px_rgba(15,23,42,0.04)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_20px_42px_-6px_rgba(0,0,0,0.65),0_6px_16px_-3px_rgba(0,0,0,0.36)]"
                  style={{
                    transform: "translateZ(0)",
                  }}
                />

                <div
                  className="relative z-10 flex flex-col gap-0.5 max-h-[248px] overflow-y-auto rounded-lg custom-scrollbar"
                  style={{ scrollbarGutter: "auto" }}
                >
                  {options.map((option) => {
                    const isSelected = option.value === value;
                    return (
                      <React.Fragment key={option.value}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-hover-disabled={isSelected ? "true" : undefined}
                          onClick={() => {
                            onChange(option.value);
                            setOpen(false);
                          }}
                          className={`quartz-hover-surface quartz-hover-subtle relative w-full min-h-[33px] px-[9px] py-1 rounded-lg flex items-center justify-between gap-1.5 text-left text-xs focus:outline-none ${
                            isSelected
                              ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                              : "text-[#475569] dark:text-[#CBD5E1] hover:text-[#0F172A] dark:hover:text-[#F8FAFC] font-medium"
                          }`}
                        >
                          <div className="relative z-10 flex items-center gap-1.5 min-w-0 flex-1">
                            <span className="truncate">{option.label}</span>
                            {option.hint && (
                              <span className="text-[10.5px] font-normal text-slate-400 dark:text-[#64748B] truncate shrink-0 max-w-[84px]">
                                {option.hint}
                              </span>
                            )}
                          </div>
                          {isSelected ? (
                            <svg
                              width="13"
                              height="13"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.1"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              style={{ color: "var(--ambient-accent, #D97706)" }}
                              className="relative z-10 shrink-0"
                            >
                              <polyline points="18.5 7.5 10 16 5.5 11.5" />
                            </svg>
                          ) : (
                            <span aria-hidden="true" className="relative z-10 w-[13px] h-[13px] shrink-0" />
                          )}
                        </button>
                        {option.dividerAfter && (
                          <div className="my-0.5 mx-1.5 quartz-divider" />
                        )}
                      </React.Fragment>
                    );
                  })}
                </div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </>
  );
};
