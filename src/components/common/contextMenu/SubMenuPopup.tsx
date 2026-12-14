import React, { useLayoutEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import type { ContextMenuItem } from "../QuartzContextMenu";
import { ContextInlineInputItem } from "./ContextInlineInputItem";
import {
  MenuCoords,
  SUB_MENU_WIDTH,
  computeFlippedSubMenuCoords,
} from "./menuPosition";

export interface SubMenuPopupProps {
  parentRect: DOMRect;
  items: ContextMenuItem[];
  onClose: () => void;
  onEditingChange?: (editing: boolean) => void;
}

/**
 * 上下文菜单二级弹出层：独立 z-0 毛玻璃层隔离，内置 `.custom-scrollbar` 纵向滚动与内联输入态汇报。
 */
export const SubMenuPopup: React.FC<SubMenuPopupProps> = ({
  parentRect,
  items,
  onClose,
  onEditingChange,
}) => {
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
      data-quartz-submenu="true"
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

      <div className="relative z-10 flex flex-col gap-0.5 overflow-y-auto custom-scrollbar max-h-[292px]">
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
                onEditingChange={onEditingChange}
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
                onClick={(e) => {
                  e.stopPropagation();
                  if (!item.disabled) {
                    item.onClick();
                    onClose();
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
  );
};
