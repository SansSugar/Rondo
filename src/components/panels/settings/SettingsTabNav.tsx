import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { animate, motion, useMotionValue } from "framer-motion";
import { useModalEntered } from "../UnifiedStageModal";
import { TranslationKey, useTranslation } from "../../../i18n";
import { SettingsTabId } from "./types";

const SETTINGS_TABS: Array<{ id: SettingsTabId; labelKey: TranslationKey; icon: React.ReactNode }> = [
  {
    id: "library",
    labelKey: "settings.tabs.library",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
      </svg>
    ),
  },
  {
    id: "lyrics",
    labelKey: "settings.tabs.lyrics",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="4" />
        <circle cx="8.5" cy="8.5" r="2.5" />
        <line x1="14" y1="7.5" x2="17.5" y2="7.5" />
        <line x1="14" y1="10.5" x2="16.5" y2="10.5" />
        <line x1="6.5" y1="15" x2="17.5" y2="15" />
        <line x1="6.5" y1="18" x2="13.5" y2="18" />
      </svg>
    ),
  },
  {
    id: "audio",
    labelKey: "settings.tabs.audio",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
        <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
      </svg>
    ),
  },
  {
    id: "ui",
    labelKey: "settings.tabs.ui",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
        <line x1="8" y1="21" x2="16" y2="21" />
        <line x1="12" y1="17" x2="12" y2="21" />
      </svg>
    ),
  },
  {
    id: "about",
    labelKey: "settings.tabs.about",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="10" />
        <path d="M12 16v-4" />
        <path d="M12 8h.01" />
      </svg>
    ),
  },
];

export const SettingsTabNav: React.FC<{
  activeTab: SettingsTabId;
  onSelectTab: (tab: SettingsTabId) => void;
  onReset: () => void;
}> = React.memo(({ activeTab, onSelectTab, onReset }) => {
  const isModalEntered = useModalEntered();
  const { t } = useTranslation();
  const tabBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const hasMeasuredRef = useRef(false);
  const indicatorY = useMotionValue(0);
  const indicatorHeight = useMotionValue(36);
  const activeAnimRef = useRef<{ stop: () => void } | null>(null);
  const [indicatorReady, setIndicatorReady] = useState(false);

  useLayoutEffect(() => {
    const el = tabBtnRefs.current[activeTab];
    if (!el) return;
    const nextY = el.offsetTop;
    const nextH = el.offsetHeight;

    if (!hasMeasuredRef.current || !isModalEntered) {
      hasMeasuredRef.current = true;
      activeAnimRef.current?.stop();
      activeAnimRef.current = null;
      indicatorY.set(nextY);
      indicatorHeight.set(nextH);
      setIndicatorReady(true);
      return;
    }

    indicatorHeight.set(nextH);
    // 切换目标时不提前 stop()，避免打断连点时清零速度产生顿挫，由 animate 接管并继承速度
    activeAnimRef.current = animate(indicatorY, nextY, {
      type: "spring",
      stiffness: 520,
      damping: 36,
      mass: 0.7,
    });
  }, [activeTab, isModalEntered, indicatorY, indicatorHeight]);

  useEffect(() => {
    return () => {
      activeAnimRef.current?.stop();
      activeAnimRef.current = null;
    };
  }, []);

  return (
    <div
      style={{ background: "var(--quartz-sidebar-bg)" }}
      className="w-48 border-r border-slate-900/[0.085] dark:border-white/[0.085] shadow-[inset_-1px_0_0_rgba(255,255,255,0.75)] dark:shadow-[inset_-1px_0_0_rgba(255,255,255,0.06)] flex flex-col justify-between shrink-0"
    >
      <div className="p-3.5">
        <div className="relative flex flex-col gap-1.5">
          {/* 单常驻 GPU 激活滑块：基于 offsetTop 弹簧位移，高频切换时避免节点重建与 FLIP 测量 */}
          <motion.div
            aria-hidden="true"
            style={{
              y: indicatorY,
              height: indicatorHeight,
              opacity: indicatorReady ? 1 : 0,
            }}
            className="pointer-events-none absolute top-0 left-0 right-0 quartz-active-tile rounded-[10px] z-0 flex items-center transform-gpu will-change-transform"
          >
            <span
              style={{
                background: "var(--ambient-accent, #D97706)",
                boxShadow: "0 0 6px var(--ambient-glow, rgba(217, 119, 6, 0.4))",
              }}
              className="w-[3px] h-3.5 rounded-full ml-1.5"
            />
          </motion.div>

          {SETTINGS_TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabBtnRefs.current[tab.id] = node;
                }}
                type="button"
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  onSelectTab(tab.id);
                }}
                onClick={(e) => {
                  // 鼠标左键已在 pointerdown 立即切换，避免快速扫过按钮松手越界导致 click 被吞；onClick 仅承接键盘与合成触发
                  if (e.detail === 0) {
                    onSelectTab(tab.id);
                  }
                }}
                data-hover-disabled={isActive ? "true" : undefined}
                className={`quartz-hover-surface relative w-full h-[36px] flex items-center gap-2.5 pl-3 pr-3 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
                  isActive
                    ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                    : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
                }`}
              >
                <span
                  style={isActive ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                  className="relative z-10 shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8] transition-colors"
                >
                  {tab.icon}
                </span>
                <span className="relative z-10 truncate">{t(tab.labelKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <div className="quartz-divider" />
        <div className="p-3.5 flex items-center">
          <button
            type="button"
            onClick={onReset}
            className="group quartz-hover-surface quartz-hover-danger relative w-full h-[34px] flex items-center gap-2.5 pl-3 pr-3 rounded-[10px] text-xs font-medium text-[#475569] dark:text-[#94A3B8] hover:text-red-600 dark:hover:text-red-400 transition-colors focus:outline-none"
          >
            <span className="relative z-10 shrink-0 flex items-center justify-center w-4 h-4 text-slate-400 dark:text-[#64748B] group-hover:text-red-600 dark:group-hover:text-red-400 transition-colors">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
            </span>
            <span className="relative z-10 truncate">{t("settings.resetAll")}</span>
          </button>
        </div>
      </div>
    </div>
  );
});
