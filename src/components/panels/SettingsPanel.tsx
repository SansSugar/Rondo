import React, { useState, useEffect, useRef, useCallback } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { UnifiedStageModal } from "./UnifiedStageModal";
import { useTranslation } from "../../i18n";
import {
  SettingsLaunchIntent,
  SettingsTabId,
  WINUI_ENTRANCE_EASE,
  WINUI_EXIT_EASE,
  WINUI_PAGE_ENTER_OFFSET_Y,
} from "./settings/types";
import { SettingsTabNav } from "./settings/SettingsTabNav";
import { LibrarySettingsTab } from "./settings/LibrarySettingsTab";
import { LyricsSettingsTab } from "./settings/LyricsSettingsTab";
import { AudioSettingsTab } from "./settings/AudioSettingsTab";
import { UiSettingsTab } from "./settings/UiSettingsTab";
import { AboutSettingsTab } from "./settings/AboutSettingsTab";

export type { SettingsTabId, SettingsLaunchIntent } from "./settings/types";

interface SettingsPanelProps {
  isOpen?: boolean;
  headless?: boolean;
  launchIntent?: SettingsLaunchIntent | null;
  onClose: (collapseTarget?: "dock" | "cover") => void;
  openedFromTooltip?: boolean;
  shouldRestoreHoverOnDockExit?: () => boolean;
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
}

// 仅在软件运行期内存保留关闭面板前的导航栏与当前页面滚动位置；面板内切页或软件彻底重启后重置
let sessionActiveSettingsTab: SettingsTabId = "library";
let lastHandledLaunchSeq = -1;
let sessionSettingsScrollTop = 0;

/** 系统设置面板（曲库源管理、在线歌词与封面、音频输出、界面与快捷键、关于）。 */
export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  headless = false,
  launchIntent = null,
  onClose,
  openedFromTooltip,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
}) => {
  const resetAllSettings = useSettingsStore((s) => s.resetAllSettings);
  const { t } = useTranslation();

  const hasFreshLaunchIntent = Boolean(
    launchIntent && launchIntent.seq !== lastHandledLaunchSeq
  );

  const [activeTab, setActiveTab] = useState<SettingsTabId>(() =>
    hasFreshLaunchIntent && launchIntent ? launchIntent.tab : sessionActiveSettingsTab
  );
  const activeTabRef = useRef<SettingsTabId>(activeTab);
  const tabScrollElRef = useRef<HTMLDivElement | null>(null);
  const shouldResetScrollOnMountRef = useRef(
    Boolean(
      hasFreshLaunchIntent &&
        launchIntent &&
        (launchIntent.tab !== sessionActiveSettingsTab || launchIntent.expandOnlineSearch)
    )
  );
  const [isOnlineSearchExpanded, setIsOnlineSearchExpanded] = useState<boolean>(() =>
    Boolean(hasFreshLaunchIntent && launchIntent?.expandOnlineSearch)
  );

  const handleSelectTab = useCallback((nextTab: SettingsTabId) => {
    sessionActiveSettingsTab = nextTab;
    const prevTab = activeTabRef.current;
    if (prevTab === nextTab) return;
    sessionSettingsScrollTop = 0;
    activeTabRef.current = nextTab;
    setActiveTab(nextTab);
  }, []);

  const handleToggleOnlineSearch = useCallback(() => {
    setIsOnlineSearchExpanded((prev) => !prev);
  }, []);

  useEffect(() => {
    if (!launchIntent || launchIntent.seq === lastHandledLaunchSeq) return;
    lastHandledLaunchSeq = launchIntent.seq;
    shouldResetScrollOnMountRef.current = false;
    sessionActiveSettingsTab = launchIntent.tab;
    if (launchIntent.expandOnlineSearch) {
      setIsOnlineSearchExpanded(true);
    }
    if (launchIntent.tab !== activeTabRef.current) {
      sessionSettingsScrollTop = 0;
      activeTabRef.current = launchIntent.tab;
      setActiveTab(launchIntent.tab);
    } else if (launchIntent.expandOnlineSearch) {
      sessionSettingsScrollTop = 0;
      if (tabScrollElRef.current) {
        tabScrollElRef.current.scrollTop = 0;
      }
    }
  }, [launchIntent]);

  const attachTabScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      tabScrollElRef.current = node;
      if (node && activeTabRef.current === activeTab) {
        node.scrollTop = shouldResetScrollOnMountRef.current ? 0 : sessionSettingsScrollTop;
      }
    },
    [activeTab]
  );

  const panelBody = (
    <div className="flex-1 min-h-0 flex overflow-hidden">
      <SettingsTabNav
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        onReset={resetAllSettings}
      />

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {/* 仿 Win11 设置切页：外层 overflow-hidden 裁剪上浮轨迹，每页自带独立滚动层避免切页时滚动条抖动 */}
        <div className="flex-1 min-h-0 relative overflow-hidden">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={activeTab}
              ref={attachTabScrollRef}
              onScroll={(e) => {
                if (activeTabRef.current === activeTab) {
                  sessionSettingsScrollTop = e.currentTarget.scrollTop;
                }
              }}
              initial={{ opacity: 0, y: WINUI_PAGE_ENTER_OFFSET_Y }}
              animate={{
                opacity: 1,
                y: 0,
                transition: {
                  y: { duration: 0.28, ease: WINUI_ENTRANCE_EASE },
                  opacity: { duration: 0.06, ease: "easeOut" },
                },
              }}
              exit={{
                opacity: 0,
                transition: {
                  duration: 0.08,
                  ease: WINUI_EXIT_EASE,
                },
              }}
              className="h-full overflow-y-auto custom-scrollbar px-6 pt-5 pb-8"
            >
              {activeTab === "library" && <LibrarySettingsTab />}
              {activeTab === "lyrics" && (
                <LyricsSettingsTab
                  isOnlineSearchExpanded={isOnlineSearchExpanded}
                  onToggleOnlineSearch={handleToggleOnlineSearch}
                />
              )}
              {activeTab === "audio" && <AudioSettingsTab />}
              {activeTab === "ui" && <UiSettingsTab />}
              {activeTab === "about" && <AboutSettingsTab />}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </div>
  );

  if (headless) {
    return panelBody;
  }

  return (
    <UnifiedStageModal
      id="settings"
      title={t("settings.title")}
      icon={
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      }
      onClose={onClose}
      maxWidthClass="max-w-3xl"
      maxHeightPx={508}
      openedFromTooltip={openedFromTooltip}
      shouldRestoreHoverOnDockExit={shouldRestoreHoverOnDockExit}
      onRestoreTooltipInstant={onRestoreTooltipInstant}
    >
      {panelBody}
    </UnifiedStageModal>
  );
};
