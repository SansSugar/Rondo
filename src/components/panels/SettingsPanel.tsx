import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AnimatePresence, motion, useMotionValue, animate } from "framer-motion";
import { DEFAULT_SETTINGS, useSettingsStore } from "../../stores/useSettingsStore";
import { useLibraryStore } from "../../stores/useLibraryStore";
import {
  AppRuntimeInfo,
  AudioBackendType,
  FileAssociationStatus,
  GlobalHotkeyConfig,
  GlobalHotkeyEntryStatus,
  GlobalHotkeyProbeResult,
  HotkeyConfig,
  ThemeMode,
} from "../../types/settings";
import { MonitoredFolder } from "../../types/library";
import { UnifiedStageModal, QuartzSwitch, QuartzSlider, useModalEntered } from "./UnifiedStageModal";
import { toast } from "../../stores/useToastStore";
import { QuartzTooltip } from "../common/QuartzTooltip";
import { useResolvedTheme } from "../../utils/theme";
import {
  formatKeyboardEventToCombo,
  formatLiveModifiers,
  getReservedGlobalHotkeyWarning,
  isValidGlobalHotkey,
  setHotkeyRecordingActive,
} from "../../utils/hotkeyUtils";

const ALL_ASSOC_EXTENSIONS = ["flac", "wav", "mp3", "ogg", "cue"] as const;

// 模块级首帧预热缓存：打开面板或切页前即持有一份已知快照，避免异步回填引起页面高度跳变
let cachedMonitoredFolders: MonitoredFolder[] = [];
let cachedRuntimeInfo: AppRuntimeInfo | null = null;
let cachedFileAssocStatus: FileAssociationStatus | null = null;
try {
  invoke<MonitoredFolder[]>("get_monitored_folders")
    .then((list) => {
      cachedMonitoredFolders = list;
    })
    .catch(() => {});
  invoke<AppRuntimeInfo>("get_app_runtime_info")
    .then((info) => {
      cachedRuntimeInfo = info;
    })
    .catch(() => {});
  invoke<FileAssociationStatus>("get_file_association_status")
    .then((status) => {
      cachedFileAssocStatus = status;
    })
    .catch(() => {});
} catch {
  // 非 Tauri 环境静默忽略
}

export interface SettingsLaunchIntent {
  tab: SettingsTabId;
  expandOnlineSearch?: boolean;
  seq: number;
}

interface SettingsPanelProps {
  isOpen?: boolean;
  headless?: boolean;
  launchIntent?: SettingsLaunchIntent | null;
  onClose: (collapseTarget?: "dock" | "cover") => void;
  openedFromTooltip?: boolean;
  shouldRestoreHoverOnDockExit?: () => boolean;
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
}

interface OnlineCandidate {
  id: number;
  title: string;
  artist: string;
  album: string;
  cover_url: string | null;
}

const OnlineCoverThumb: React.FC<{ url: string | null }> = ({ url }) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  if (url && !failed) {
    return (
      <img
        src={url}
        alt="Cover"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="w-10 h-10 rounded-lg object-cover flex-shrink-0 border border-slate-900/[0.09] dark:border-white/[0.10]"
      />
    );
  }

  return (
    <div className="w-10 h-10 rounded-lg bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] flex items-center justify-center text-slate-400 dark:text-[#64748B] flex-shrink-0">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9 18V5l12-2v13" />
        <circle cx="6" cy="18" r="3" />
        <circle cx="18" cy="16" r="3" />
      </svg>
    </div>
  );
};

const HOTKEY_LIST: Array<{ key: keyof HotkeyConfig; label: string }> = [
  { key: "playPause", label: "播放 / 暂停" },
  { key: "previous", label: "上一曲" },
  { key: "next", label: "下一曲" },
  { key: "volumeUp", label: "音量增加" },
  { key: "volumeDown", label: "音量减少" },
  { key: "abRepeat", label: "区间循环" },
  { key: "toggleLibrary", label: "打开 / 关闭音乐库" },
  { key: "toggleEq", label: "打开 / 关闭均衡器" },
];

const GLOBAL_HOTKEY_LIST: Array<{ key: keyof GlobalHotkeyConfig; label: string }> = [
  { key: "playPause", label: "播放 / 暂停" },
  { key: "previous", label: "上一曲" },
  { key: "next", label: "下一曲" },
  { key: "volumeUp", label: "音量增加" },
  { key: "volumeDown", label: "音量减少" },
];

type RecordingHotkeyTarget =
  | { scope: "window"; key: keyof HotkeyConfig }
  | { scope: "global"; key: keyof GlobalHotkeyConfig }
  | null;

function renderKeyCap(keyName: string) {
  const trimmed = keyName.trim();
  const iconProps = { width: 12, height: 12, strokeWidth: 2.1, className: "shrink-0" };

  if (trimmed === "Left") {
    return (
      <kbd className="quartz-kbd">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...iconProps}>
          <path d="m12 19-7-7 7-7" />
          <path d="M19 12H5" />
        </svg>
      </kbd>
    );
  }
  if (trimmed === "Right") {
    return (
      <kbd className="quartz-kbd">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...iconProps}>
          <path d="M5 12h14" />
          <path d="m12 5 7 7-7 7" />
        </svg>
      </kbd>
    );
  }
  if (trimmed === "Up") {
    return (
      <kbd className="quartz-kbd">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...iconProps}>
          <path d="m5 12 7-7 7 7" />
          <path d="M12 19V5" />
        </svg>
      </kbd>
    );
  }
  if (trimmed === "Down") {
    return (
      <kbd className="quartz-kbd">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...iconProps}>
          <path d="M12 5v14" />
          <path d="m19 12-7 7-7-7" />
        </svg>
      </kbd>
    );
  }
  return <kbd className="quartz-kbd">{trimmed}</kbd>;
}

type SettingsTabId = "library" | "lyrics" | "audio" | "ui" | "about";

const THEME_MODE_OPTIONS: Array<{ id: ThemeMode; label: string }> = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

// 仿 Windows 11 设置页（EntranceNavigationTransitionInfo）实测参数：
// 旧页原地 80ms 加速淡出，新页整页从下方 112px 处以 WinUI ControlFastOutSlowIn 曲线 280ms 刚体上浮到位
const WINUI_ENTRANCE_EASE: [number, number, number, number] = [0.1, 0.9, 0.2, 1];
const WINUI_EXIT_EASE: [number, number, number, number] = [0.4, 0, 1, 1];
const WINUI_PAGE_ENTER_OFFSET_Y = 112;

const SETTINGS_TABS: Array<{ id: SettingsTabId; label: string; icon: React.ReactNode }> = [
  {
    id: "library",
    label: "曲库源管理",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
      </svg>
    ),
  },
  {
    id: "lyrics",
    label: "歌词与封面",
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
    label: "音频与输出",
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
    label: "界面与快捷键",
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
    label: "关于 Rondo",
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="10" />
        <path d="M12 16v-4" />
        <path d="M12 8h.01" />
      </svg>
    ),
  },
];

const SettingsTabNav: React.FC<{
  activeTab: SettingsTabId;
  onSelectTab: (tab: SettingsTabId) => void;
  onReset: () => void;
}> = React.memo(({ activeTab, onSelectTab, onReset }) => {
  const isModalEntered = useModalEntered();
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
                <span className="relative z-10 truncate">{tab.label}</span>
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
            <span className="relative z-10 truncate">恢复所有默认设置</span>
          </button>
        </div>
      </div>
    </div>
  );
});

/** 系统设置面板（曲库源管理、在线歌词与封面、音频输出、界面与快捷键、关于）。 */
export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  headless = false,
  launchIntent = null,
  onClose,
  openedFromTooltip,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
}) => {
  const {
    audioBackend,
    audioDeviceId,
    audioDevices,
    isLoadingAudioDevices,
    bufferLatencyMs,
    gaplessPlayback,
    syncBoundMediaToLibrary,
    gaussianBokehBackground,
    themeMode,
    lyricPreferredMode,
    taskbarAutoHide,
    taskbarLyricFontSize,
    desktopLyricFontSize,
    desktopLyricAlwaysOnTop,
    lyricLocked,
    lyricAutoHideOnFullscreen,
    hotkeys,
    globalHotkeysEnabled,
    globalHotkeys,
    globalHotkeyStatuses,
    fetchAudioDevices,
    setAudioBackend,
    setAudioDevice,
    setBufferLatency,
    setGaplessPlayback,
    setSyncBoundMediaToLibrary,
    setGaussianBokehBackground,
    setThemeMode,
    setLyricPreferredMode,
    setTaskbarLyricFontSize,
    setDesktopLyricFontSize,
    setDesktopLyricAlwaysOnTop,
    setLyricLocked,
    setLyricAutoHideOnFullscreen,
    updateHotkey,
    setGlobalHotkeysEnabled,
    updateGlobalHotkey,
    refreshGlobalHotkeyStatus,
    recheckGlobalHotkeys,
    applyGlobalHotkeyStatuses,
    resetAllSettings,
  } = useSettingsStore();

  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const tracks = useLibraryStore((s) => s.tracks);
  const scanFolder = useLibraryStore((s) => s.scanFolder);
  const isModalEntered = useModalEntered();
  const isDark = useResolvedTheme() === "dark";

  const [activeTab, setActiveTab] = useState<SettingsTabId>(() => launchIntent?.tab ?? "library");
  const activeTabRef = useRef<SettingsTabId>(activeTab);
  const [isOnlineSearchExpanded, setIsOnlineSearchExpanded] = useState<boolean>(() =>
    Boolean(launchIntent?.expandOnlineSearch)
  );
  const lastLaunchSeqRef = useRef<number>(launchIntent?.seq ?? -1);

  const [recordingTarget, setRecordingTarget] = useState<RecordingHotkeyTarget>(null);
  const [recordingFeedback, setRecordingFeedback] = useState<{
    scope: "window" | "global";
    key: string;
    message: string;
  } | null>(null);
  const [liveModPreview, setLiveModPreview] = useState<string>("");
  const [isRecheckingHotkeys, setIsRecheckingHotkeys] = useState(false);
  const [isSwitchingAudioOutput, setIsSwitchingAudioOutput] = useState(false);

  const recordingTargetRef = useRef(recordingTarget);
  recordingTargetRef.current = recordingTarget;
  const hotkeysRef = useRef(hotkeys);
  hotkeysRef.current = hotkeys;
  const globalHotkeysRef = useRef(globalHotkeys);
  globalHotkeysRef.current = globalHotkeys;

  const defaultAudioDevice = useMemo(
    () => audioDevices.find((d) => d.isDefault) ?? null,
    [audioDevices]
  );

  const conflictEntries = useMemo(() => {
    if (!globalHotkeysEnabled) return [];
    return GLOBAL_HOTKEY_LIST.flatMap((item) => {
      const combo = (globalHotkeys[item.key] || "").trim();
      if (!combo) return [];
      const status = globalHotkeyStatuses.find((s) => s.action === item.key);
      if (!status?.conflict) return [];
      return [
        {
          ...item,
          combo,
          error: status.error || "该热键已被系统或其他应用占用",
        },
      ];
    });
  }, [globalHotkeysEnabled, globalHotkeys, globalHotkeyStatuses]);

  const handleSelectTab = useCallback((nextTab: SettingsTabId) => {
    const prevTab = activeTabRef.current;
    if (prevTab === nextTab) return;
    activeTabRef.current = nextTab;
    setRecordingTarget(null);
    setRecordingFeedback(null);
    setLiveModPreview("");
    setActiveTab(nextTab);
  }, []);

  useEffect(() => {
    if (!launchIntent || launchIntent.seq === lastLaunchSeqRef.current) return;
    lastLaunchSeqRef.current = launchIntent.seq;
    if (launchIntent.tab !== activeTabRef.current) {
      activeTabRef.current = launchIntent.tab;
      setRecordingTarget(null);
      setRecordingFeedback(null);
      setLiveModPreview("");
      setActiveTab(launchIntent.tab);
    }
    if (launchIntent.expandOnlineSearch) {
      setIsOnlineSearchExpanded(true);
    }
  }, [launchIntent]);

  const [folders, setFolders] = useState<MonitoredFolder[]>(cachedMonitoredFolders);
  const [rescanningFolder, setRescanningFolder] = useState<string | null>(null);
  const [runtimeInfo, setRuntimeInfo] = useState<AppRuntimeInfo | null>(cachedRuntimeInfo);
  const [fileAssocStatus, setFileAssocStatus] = useState<FileAssociationStatus | null>(
    cachedFileAssocStatus
  );
  const [isSettingDefaultApp, setIsSettingDefaultApp] = useState(false);

  const fetchRuntimeInfo = useCallback(async () => {
    try {
      const info = await invoke<AppRuntimeInfo>("get_app_runtime_info");
      cachedRuntimeInfo = info;
      setRuntimeInfo(info);
    } catch (err) {
      console.error("获取运行时信息失败:", err);
    }
  }, []);

  const fetchFileAssocStatus = useCallback(async () => {
    try {
      const status = await invoke<FileAssociationStatus>("get_file_association_status");
      cachedFileAssocStatus = status;
      setFileAssocStatus(status);
    } catch (err) {
      console.error("获取文件关联状态失败:", err);
    }
  }, []);

  useEffect(() => {
    if (activeTab === "ui") {
      refreshGlobalHotkeyStatus();
    } else if (activeTab === "audio") {
      fetchAudioDevices();
    } else if (activeTab === "library") {
      fetchFileAssocStatus();
      window.addEventListener("focus", fetchFileAssocStatus);
      return () => {
        window.removeEventListener("focus", fetchFileAssocStatus);
      };
    } else if (activeTab === "about") {
      fetchRuntimeInfo();
    }
  }, [
    activeTab,
    refreshGlobalHotkeyStatus,
    fetchAudioDevices,
    fetchFileAssocStatus,
    fetchRuntimeInfo,
  ]);

  const isRecordingWindow = recordingTarget?.scope === "window";
  const isRecordingGlobal = recordingTarget?.scope === "global";

  // 录制全局热键期间挂起后端 RegisterHotKey，避免已有热键拦截新键组合（保持当前状态显示，不覆盖冲突横幅）
  useEffect(() => {
    if (!isRecordingGlobal) return;
    invoke("set_global_hotkeys_suspended", { suspended: true }).catch(() => {});
    return () => {
      invoke<GlobalHotkeyEntryStatus[]>("set_global_hotkeys_suspended", { suspended: false })
        .then(applyGlobalHotkeyStatuses)
        .catch(() => {});
    };
  }, [isRecordingGlobal, applyGlobalHotkeyStatuses]);

  useEffect(() => {
    if (!isRecordingWindow && !isRecordingGlobal) {
      setRecordingFeedback(null);
      setLiveModPreview("");
      return;
    }

    setHotkeyRecordingActive(true);

    const handleRecordKeyDown = async (e: KeyboardEvent) => {
      const target = recordingTargetRef.current;
      if (!target || e.isComposing) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      if (e.key === "Escape") {
        setRecordingFeedback(null);
        setLiveModPreview("");
        setRecordingTarget(null);
        return;
      }

      if (e.key === "Backspace" || e.key === "Delete") {
        setRecordingFeedback(null);
        setLiveModPreview("");
        if (target.scope === "global") {
          await invoke("set_global_hotkeys_suspended", { suspended: false }).catch(() => {});
          await updateGlobalHotkey(target.key, "");
          toast.info("已清除该全局热键绑定");
        } else {
          const defaultKey = DEFAULT_SETTINGS.hotkeys[target.key];
          updateHotkey(target.key, defaultKey);
          toast.info("已恢复该项默认快捷键");
        }
        setRecordingTarget(null);
        return;
      }

      if (e.metaKey) {
        setLiveModPreview("");
        setRecordingFeedback({
          scope: target.scope,
          key: target.key,
          message: "不支持将 Win 键作为快捷键，请改用 Ctrl / Alt / Shift",
        });
        return;
      }

      const modCodes = new Set([
        "ControlLeft",
        "ControlRight",
        "ShiftLeft",
        "ShiftRight",
        "AltLeft",
        "AltRight",
      ]);
      if (modCodes.has(e.code)) {
        setLiveModPreview(formatLiveModifiers(e));
        return;
      }

      const combo = formatKeyboardEventToCombo(e);
      setLiveModPreview("");
      if (!combo) {
        setRecordingFeedback({
          scope: target.scope,
          key: target.key,
          message: "不支持该按键，请改用字母、数字、方向键、F1~F12 或媒体键",
        });
        return;
      }

      if (target.scope === "window") {
        const currentHotkeys = hotkeysRef.current;
        const conflictItem = HOTKEY_LIST.find(
          (item) =>
            item.key !== target.key &&
            (currentHotkeys[item.key] || "").trim().toLowerCase() === combo.toLowerCase()
        );
        if (conflictItem) {
          setRecordingFeedback({
            scope: "window",
            key: target.key,
            message: `与「${conflictItem.label}」快捷键重复，请换用其他按键`,
          });
          return;
        }
        setRecordingFeedback(null);
        updateHotkey(target.key, combo);
        setRecordingTarget(null);
        return;
      }

      if (!isValidGlobalHotkey(combo)) {
        setRecordingFeedback({
          scope: "global",
          key: target.key,
          message: "全局热键须包含 Ctrl / Alt / Shift 修饰键或功能 / 媒体键",
        });
        return;
      }

      const reservedWarning = getReservedGlobalHotkeyWarning(combo);
      if (reservedWarning) {
        setRecordingFeedback({
          scope: "global",
          key: target.key,
          message: reservedWarning,
        });
        return;
      }

      const currentGlobalHotkeys = globalHotkeysRef.current;
      const conflictGlobal = GLOBAL_HOTKEY_LIST.find(
        (item) =>
          item.key !== target.key &&
          (currentGlobalHotkeys[item.key] || "").trim().toLowerCase() === combo.toLowerCase()
      );
      if (conflictGlobal) {
        setRecordingFeedback({
          scope: "global",
          key: target.key,
          message: `软件内冲突：该热键已绑定到「${conflictGlobal.label}」`,
        });
        return;
      }

      try {
        const probe = await invoke<GlobalHotkeyProbeResult>("probe_global_hotkey", { combo });
        if (
          !recordingTargetRef.current ||
          recordingTargetRef.current.scope !== "global" ||
          recordingTargetRef.current.key !== target.key
        ) {
          return;
        }
        if (!probe.available || probe.conflict) {
          setRecordingFeedback({
            scope: "global",
            key: target.key,
            message: probe.reason || `「${combo}」已被系统或其他应用占用，请换用其他组合`,
          });
          return;
        }
      } catch {
        // 非 Tauri 环境回退至保存流程校验
      }

      setRecordingFeedback(null);
      await invoke("set_global_hotkeys_suspended", { suspended: false }).catch(() => {});
      const statuses = await updateGlobalHotkey(target.key, combo);
      const entryStatus = statuses.find((s) => s.action === target.key);
      if (entryStatus?.conflict) {
        toast.error(entryStatus.error || "该热键注册存在冲突");
      }
      setRecordingTarget(null);
    };

    const handleRecordKeyUp = (e: KeyboardEvent) => {
      if (!recordingTargetRef.current) return;
      setLiveModPreview(formatLiveModifiers(e));
    };

    const handleWindowBlur = () => {
      setLiveModPreview("");
    };

    window.addEventListener("keydown", handleRecordKeyDown, { capture: true });
    window.addEventListener("keyup", handleRecordKeyUp, { capture: true });
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleRecordKeyDown, { capture: true });
      window.removeEventListener("keyup", handleRecordKeyUp, { capture: true });
      window.removeEventListener("blur", handleWindowBlur);
      setHotkeyRecordingActive(false);
    };
  }, [isRecordingWindow, isRecordingGlobal, updateHotkey, updateGlobalHotkey, applyGlobalHotkeyStatuses]);

  const handleRecheckGlobalHotkeys = async () => {
    if (isRecheckingHotkeys) return;
    setIsRecheckingHotkeys(true);
    try {
      const statuses = await recheckGlobalHotkeys();
      const remaining = GLOBAL_HOTKEY_LIST.filter((item) => {
        const combo = (globalHotkeys[item.key] || "").trim();
        const st = statuses.find((s) => s.action === item.key);
        return Boolean(combo && st?.conflict);
      });
      if (remaining.length === 0) {
        toast.success("全部全局热键检测通过，当前无冲突");
      } else {
        toast.error(`仍有 ${remaining.length} 项全局热键存在冲突，请重新录制`);
      }
    } finally {
      setIsRecheckingHotkeys(false);
    }
  };

  const handleSelectAudioBackend = async (backend: AudioBackendType, label: string) => {
    if (isSwitchingAudioOutput) return;
    setIsSwitchingAudioOutput(true);
    try {
      const status = await setAudioBackend(backend);
      if (status?.exclusiveFallback) {
        toast.error("WASAPI 独占模式初始化失败，已自动回退至 WASAPI 共享模式");
      } else if (status?.deviceFallback) {
        toast.info(`已切换至 ${label}，原设备不可用已回退系统默认设备`);
      } else {
        toast.success(`已切换至 ${label}`);
      }
    } catch {
      toast.error("切换音频驱动失败");
    } finally {
      setIsSwitchingAudioOutput(false);
    }
  };

  const handleSelectAudioDevice = async (deviceId: string | null, label: string) => {
    if (isSwitchingAudioOutput || (audioDeviceId ?? null) === (deviceId ?? null)) return;
    setIsSwitchingAudioOutput(true);
    try {
      const status = await setAudioDevice(deviceId);
      if (status?.deviceFallback) {
        toast.error("所选播放设备不可用，已自动回退至系统默认设备");
      } else if (status?.exclusiveFallback) {
        toast.info("已切换播放设备，WASAPI 独占受限已回退共享模式");
      } else {
        toast.success(
          deviceId ? `已切换输出设备：${label}` : "已切换为跟随系统默认设备"
        );
      }
    } catch {
      toast.error("切换播放输出设备失败");
    } finally {
      setIsSwitchingAudioOutput(false);
    }
  };

  const handleRefreshAudioDevices = async () => {
    const list = await fetchAudioDevices();
    toast.info(
      list.length > 0 ? `已刷新，共检测到 ${list.length} 个播放设备` : "未检测到可用播放设备"
    );
  };

  const isAllFormatsDefault = Boolean(
    fileAssocStatus?.items.length && fileAssocStatus.items.every((item) => item.is_default)
  );

  const handleSetDefaultApp = async () => {
    if (isSettingDefaultApp) return;
    setIsSettingDefaultApp(true);
    try {
      const next = await invoke<FileAssociationStatus>("apply_file_associations", {
        extensions: [...ALL_ASSOC_EXTENSIONS],
      });
      cachedFileAssocStatus = next;
      setFileAssocStatus(next);
      await invoke("open_windows_default_apps");
    } catch (err) {
      toast.error(typeof err === "string" ? err : "无法打开系统默认应用设置");
    } finally {
      setIsSettingDefaultApp(false);
    }
  };

  const folderTrackCountMap = useMemo(() => {
    const map = new Map<number, number>();
    if (folders.length === 0) return map;
    const lowerPaths = tracks.map((t) => t.file_path.toLowerCase());
    for (const f of folders) {
      const prefix = f.path.toLowerCase();
      let count = 0;
      for (let i = 0; i < lowerPaths.length; i++) {
        if (lowerPaths[i].startsWith(prefix)) count += 1;
      }
      map.set(f.id, count);
    }
    return map;
  }, [folders, tracks]);

  const [searchKw, setSearchKw] = useState("");
  const [isSearching, setIsSearching] = useState(false);
  const [candidates, setCandidates] = useState<OnlineCandidate[]>([]);

  const fetchFolders = async () => {
    try {
      const list = await invoke<MonitoredFolder[]>("get_monitored_folders");
      cachedMonitoredFolders = list;
      setFolders(list);
    } catch (err) {
      console.error("获取歌曲目录失败:", err);
    }
  };

  useEffect(() => {
    fetchFolders();
    if (currentTrack) {
      setSearchKw([currentTrack.title, currentTrack.artist].filter(Boolean).join(" ").trim());
    }
  }, [currentTrack]);

  const handlePickAndAddFolder = async () => {
    try {
      const selected = await invoke<string | null>("pick_folder");
      if (selected) {
        const toastId = toast.loading("正在读取目录...");
        const count = await scanFolder(selected);
        await fetchFolders();
        await useLibraryStore.getState().fetchTracks();
        toast.update(toastId, `已读取 ${count} 首歌曲`, "success");
      }
    } catch (err) {
      console.error("添加歌曲文件夹失败:", err);
      toast.error("文件夹选择失败");
    }
  };

  const handleRescanFolder = async (folderPath: string) => {
    const toastId = toast.loading("正在刷新...");
    try {
      setRescanningFolder(folderPath);
      const count = await scanFolder(folderPath);
      await fetchFolders();
      await useLibraryStore.getState().fetchTracks();
      toast.update(toastId, `已刷新，共 ${count} 首歌曲`, "success");
    } catch {
      toast.update(toastId, "刷新失败", "error");
    } finally {
      setRescanningFolder(null);
    }
  };

  // 后端会级联删除该目录下全部曲目索引，移除后需同步刷新曲库状态
  const handleRemoveFolder = async (id: number) => {
    try {
      await invoke("remove_monitored_folder", { id });
      await fetchFolders();
      await useLibraryStore.getState().fetchTracks();
      toast.success("已移除目录与歌曲");
    } catch (err) {
      console.error("移除目录失败:", err);
      toast.error("移除失败");
    }
  };

  const handleCleanInvalid = async () => {
    const toastId = toast.loading("正在清理失效歌曲...");
    try {
      const count = await invoke<number>("clean_missing_tracks");
      await useLibraryStore.getState().fetchTracks();
      toast.update(toastId, `已清理 ${count} 首歌曲`, "success");
    } catch (err) {
      console.error(err);
      toast.update(toastId, "清理失败", "error");
    }
  };

  const doSearchOnline = async (kw: string) => {
    if (!kw.trim()) return;
    setIsSearching(true);
    try {
      const res = await invoke<OnlineCandidate[]>("search_online_metadata", { keyword: kw.trim() });
      setCandidates(res);
      if (res.length === 0) {
        toast.info("未找到匹配歌曲");
      }
    } catch (err) {
      toast.error("网络搜索失败");
    } finally {
      setIsSearching(false);
    }
  };

  const handleSearchOnline = async (e: React.FormEvent) => {
    e.preventDefault();
    await doSearchOnline(searchKw);
  };

  const handleApplyLyric = async (candidateId: number) => {
    if (!currentTrack) {
      toast.info("当前未播放歌曲");
      return;
    }
    const toastId = toast.loading("正在下载歌词...");
    try {
      await invoke("fetch_and_apply_online_lyric", {
        trackId: currentTrack.id,
        onlineSongId: candidateId,
      });
      toast.update(toastId, "歌词已保存并关联", "success");
    } catch (err) {
      toast.update(toastId, "歌词关联失败", "error");
    }
  };

  const handleApplyCover = async (coverUrl: string | null) => {
    if (!coverUrl) return;
    if (!currentTrack) {
      toast.info("当前未播放歌曲");
      return;
    }
    const toastId = toast.loading("正在下载封面...");
    try {
      await invoke("fetch_and_apply_online_cover", {
        trackId: currentTrack.id,
        coverUrl,
      });
      toast.update(toastId, "封面已保存", "success");
    } catch (err) {
      toast.update(toastId, "封面关联失败", "error");
    }
  };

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
                {activeTab === "library" && (
                  <div className="flex flex-col gap-5 pb-4">
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-4">
                  <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                    本地歌曲目录
                  </h4>

                  <button
                    type="button"
                    onClick={handlePickAndAddFolder}
                    className="quartz-btn quartz-btn-primary w-[148px]"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-slate-700 dark:text-[#F8FAFC]">
                      <line x1="12" y1="5" x2="12" y2="19" />
                      <line x1="5" y1="12" x2="19" y2="12" />
                    </svg>
                    <span>添加歌曲文件夹</span>
                  </button>
                </div>

                <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
                  {folders.length === 0 ? (
                    <div className="py-8 px-4 flex flex-col items-center justify-center text-center gap-2.5">
                      <div className="quartz-empty-icon">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                        </svg>
                      </div>
                      <div className="flex flex-col items-center gap-0.5">
                        <span className="text-xs font-semibold text-slate-700 dark:text-[#E2E8F0]">暂未添加歌曲文件夹</span>
                        <span className="text-[11px] text-slate-400 dark:text-[#64748B]">点击右上角添加歌曲文件夹</span>
                      </div>
                    </div>
                  ) : (
                    folders.map((f) => {
                      const folderTrackCount = folderTrackCountMap.get(f.id) ?? 0;

                      const isCurrentRescanning = rescanningFolder === f.path;

                      return (
                        <div
                          key={f.id}
                          className="quartz-hover-surface px-3.5 py-2.5 flex items-center justify-between text-xs"
                        >
                          <div className="relative z-10 flex items-center gap-3 min-w-0 pr-3">
                            <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
                              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                              </svg>
                            </div>
                            <div className="flex flex-col min-w-0">
                              <span className="truncate text-[#0F172A] dark:text-[#F1F5F9] font-medium leading-snug">
                                {f.path}
                              </span>
                              <span className="text-[10.5px] text-slate-500 dark:text-[#94A3B8] font-sans tabular-nums mt-0.5 leading-tight">
                                已读取 {folderTrackCount} 首歌曲
                              </span>
                            </div>
                          </div>

                          <div className="relative z-10 grid grid-cols-2 gap-2 shrink-0 w-[133px]">
                            <button
                              type="button"
                              onClick={() => handleRescanFolder(f.path)}
                              disabled={isCurrentRescanning}
                              className="group quartz-btn quartz-btn-sm quartz-btn-secondary w-full px-2"
                            >
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.1"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                style={isCurrentRescanning ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                                className={
                                  isCurrentRescanning
                                    ? "animate-spin"
                                    : "text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] transition-colors"
                                }
                              >
                                <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                                <path d="M3 3v5h5" />
                                <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                                <path d="M16 21h5v-5" />
                              </svg>
                              <span>刷新</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveFolder(f.id)}
                              className="group quartz-btn quartz-btn-sm quartz-btn-danger-subtle w-full px-2"
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" className="text-slate-400 dark:text-[#94A3B8] group-hover:text-red-600 dark:group-hover:text-red-400 transition-colors">
                                <path d="M3 6h18" />
                                <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                              </svg>
                              <span>移除</span>
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  词封绑定整理
                </h4>
                <div className="quartz-card p-3.5 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <polyline points="14 2 14 8 20 8" />
                        <path d="M12 18v-6" />
                        <path d="m9 15 3-3 3 3" />
                      </svg>
                    </div>
                    <div className="flex flex-col min-w-0">
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] leading-snug">
                        自动归档歌词与封面
                      </span>
                      <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 leading-tight">
                        手动绑定时，复制到歌曲所在目录并按歌曲文件名重命名。
                      </p>
                    </div>
                  </div>
                  <QuartzSwitch
                    checked={syncBoundMediaToLibrary}
                    onChange={setSyncBoundMediaToLibrary}
                  />
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  曲库维护
                </h4>
                <div className="quartz-card p-3.5 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0 pr-3">
                    <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
                        <path d="M14 2v4a2 2 0 0 0 2 2h4" />
                        <path d="m14.5 12.5-5 5" />
                        <path d="m9.5 12.5 5 5" />
                      </svg>
                    </div>
                    <div className="flex flex-col min-w-0">
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] leading-snug">清理失效歌曲</span>
                      <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 leading-tight">
                        从曲库移除原文件已移动或删除的曲目记录。
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleCleanInvalid}
                    className="group quartz-btn quartz-btn-secondary w-[133px]"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
                      <path d="M3 6h18" />
                      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                      <line x1="10" y1="11" x2="10" y2="17" />
                      <line x1="14" y1="11" x2="14" y2="17" />
                    </svg>
                    <span>清理失效歌曲</span>
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  音频文件关联
                </h4>

                <div className="quartz-card p-3.5 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                      </svg>
                    </div>
                    <div className="flex flex-col min-w-0">
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] leading-snug">
                        关联本地音频文件
                      </span>
                      <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 leading-tight">
                        {isAllFormatsDefault
                          ? "FLAC、WAV、MP3、OGG 与 CUE 均已设为默认由 Rondo 打开。"
                          : "支持 FLAC、WAV、MP3、OGG 与 CUE，前往系统设置设为默认即可双击打开。"}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleSetDefaultApp}
                    disabled={isSettingDefaultApp || (fileAssocStatus !== null && !fileAssocStatus.supported)}
                    className="group quartz-btn quartz-btn-secondary w-[133px]"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
                      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                      <polyline points="15 3 21 3 21 9" />
                      <line x1="10" y1="14" x2="21" y2="3" />
                    </svg>
                    <span>{isSettingDefaultApp ? "正在打开..." : "设为默认应用"}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

            {activeTab === "lyrics" && (
              <div key="tab-lyrics" className="flex flex-col gap-5 pb-4">
                <div className="quartz-card overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setIsOnlineSearchExpanded((prev) => !prev)}
                    className="quartz-hover-surface w-full px-3.5 py-3 flex items-center justify-between gap-4 text-left focus:outline-none"
                  >
                    <div className="relative z-10 flex items-center gap-3 min-w-0">
                      <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                          <circle cx="11" cy="11" r="8" />
                          <line x1="21" y1="21" x2="16.65" y2="16.65" />
                        </svg>
                      </div>
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] leading-snug">
                        在线搜索歌词与封面
                      </span>
                    </div>

                    <div className="relative z-10 flex items-center shrink-0">
                      <motion.svg
                        animate={{ rotate: isOnlineSearchExpanded ? 180 : 0 }}
                        transition={{ duration: 0.26, ease: WINUI_ENTRANCE_EASE }}
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.0"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="text-slate-400 dark:text-[#94A3B8] shrink-0 transform-gpu"
                      >
                        <polyline points="6 9 12 15 18 9" />
                      </motion.svg>
                    </div>
                  </button>

                    <AnimatePresence initial={false}>
                      {isOnlineSearchExpanded && (
                        <motion.div
                          key="online-search-collapsible"
                          initial={{ height: 0 }}
                          animate={{
                            height: "auto",
                            transition: {
                              height: { duration: 0.28, ease: WINUI_ENTRANCE_EASE },
                            },
                          }}
                          exit={{
                            height: 0,
                            transition: {
                              height: { duration: 0.24, ease: WINUI_ENTRANCE_EASE },
                            },
                          }}
                          className="overflow-hidden"
                        >
                          <div className="h-px bg-slate-900/[0.07] dark:bg-white/[0.08]" />
                          <div className="p-3.5 flex flex-col gap-3">
                            <form onSubmit={handleSearchOnline} className="flex gap-2">
                              <div className="relative flex-1 flex items-center">
                                <svg
                                  width="13"
                                  height="13"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2.0"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  className="text-slate-400 dark:text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                                >
                                  <circle cx="11" cy="11" r="8" />
                                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                                </svg>
                                <input
                                  type="text"
                                  placeholder="输入歌曲名或歌手名搜索..."
                                  value={searchKw}
                                  onChange={(e) => setSearchKw(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" && e.nativeEvent.isComposing) {
                                      e.preventDefault();
                                    }
                                  }}
                                  className="quartz-input w-full h-8 text-xs pl-8 pr-7 rounded-[10px]"
                                />
                                {searchKw && (
                                  <button
                                    type="button"
                                    onClick={() => setSearchKw("")}
                                    className="quartz-hover-surface quartz-hover-subtle absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full flex items-center justify-center text-slate-400 dark:text-[#64748B] hover:text-slate-700 dark:hover:text-[#F1F5F9] transition-colors"
                                    title="清空搜索"
                                  >
                                    <svg
                                      width="10"
                                      height="10"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2.2"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      className="relative z-10"
                                    >
                                      <line x1="18" y1="6" x2="6" y2="18" />
                                      <line x1="6" y1="6" x2="18" y2="18" />
                                    </svg>
                                  </button>
                                )}
                              </div>
                              <button
                                type="submit"
                                disabled={isSearching}
                                className="quartz-btn quartz-btn-primary px-3.5"
                              >
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="text-slate-700 dark:text-[#F8FAFC] shrink-0">
                                  <circle cx="11" cy="11" r="8" />
                                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                                </svg>
                                <span>{isSearching ? "搜索中..." : "在线搜索"}</span>
                              </button>
                            </form>

                            {candidates.length === 0 ? (
                              <div
                                key="online-search-empty"
                                className="quartz-well rounded-[14px] py-7 px-4 flex flex-col items-center justify-center text-center gap-3"
                              >
                                <div className="quartz-empty-icon">
                                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                                    <rect x="3" y="3" width="18" height="18" rx="4" />
                                    <circle cx="8.5" cy="8.5" r="2.5" />
                                    <line x1="14" y1="7.5" x2="17.5" y2="7.5" />
                                    <line x1="14" y1="10.5" x2="16.5" y2="10.5" />
                                    <line x1="6.5" y1="15" x2="17.5" y2="15" />
                                    <line x1="6.5" y1="18" x2="13.5" y2="18" />
                                  </svg>
                                </div>
                                <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] max-w-md leading-relaxed">
                                  输入歌名或歌手搜索，可将结果应用到当前播放歌曲。
                                </p>
                                {currentTrack && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const kw = [currentTrack.title, currentTrack.artist].filter(Boolean).join(" ").trim();
                                      setSearchKw(kw);
                                      doSearchOnline(kw);
                                    }}
                                    className="group quartz-btn quartz-btn-secondary px-3.5 mt-1"
                                  >
                                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
                                      <path d="M9 18V5l12-2v13" />
                                      <circle cx="6" cy="18" r="3" />
                                      <circle cx="18" cy="16" r="3" />
                                    </svg>
                                    <span className="text-[11px] text-slate-400 dark:text-[#94A3B8] font-normal">搜索当前歌曲:</span>
                                    <span className="font-semibold text-[#0F172A] dark:text-[#F1F5F9] truncate max-w-[200px]">{currentTrack.title}</span>
                                  </button>
                                )}
                              </div>
                            ) : (
                              <div
                                key="online-search-results"
                                className="quartz-well rounded-[14px] overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08] max-h-64 overflow-y-auto custom-scrollbar"
                              >
                                {candidates.map((c) => (
                                  <div
                                    key={c.id}
                                    className="quartz-hover-surface p-2.5 flex items-center justify-between gap-3 text-xs"
                                  >
                                    <div className="relative z-10 flex items-center gap-3 min-w-0">
                                      <OnlineCoverThumb url={c.cover_url} />
                                      <div className="flex flex-col min-w-0">
                                        <span className="font-medium text-slate-800 dark:text-[#F1F5F9] truncate">
                                          {c.title}
                                        </span>
                                        <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] truncate">
                                          {c.artist} · {c.album}
                                        </span>
                                      </div>
                                    </div>

                                    <div className="relative z-10 flex items-center gap-2 flex-shrink-0">
                                      <button
                                        type="button"
                                        onClick={() => handleApplyLyric(c.id)}
                                        className="group quartz-btn quartz-btn-sm quartz-btn-secondary"
                                      >
                                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
                                          <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
                                          <polyline points="14 2 14 8 20 8" />
                                          <line x1="16" y1="13" x2="8" y2="13" />
                                          <line x1="16" y1="17" x2="8" y2="17" />
                                        </svg>
                                        <span>应用歌词</span>
                                      </button>
                                      {c.cover_url && (
                                        <button
                                          type="button"
                                          onClick={() => handleApplyCover(c.cover_url)}
                                          className="group quartz-btn quartz-btn-sm quartz-btn-secondary"
                                        >
                                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
                                            <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
                                            <circle cx="9" cy="9" r="2" />
                                            <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
                                          </svg>
                                          <span>应用封面</span>
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>
                </div>

                <div className="flex flex-col gap-2">
                  <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                    任务栏与桌面歌词
                  </h4>

                  <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
                    <div className="p-3.5 flex items-center justify-between gap-4">
                      <div>
                        <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                          歌词首选展示形态
                        </span>
                        <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5">
                          {taskbarAutoHide
                            ? "系统已开启「自动隐藏任务栏」，当前仅使用桌面悬浮模式。"
                            : "任务栏可用空间不足时，自动切换为桌面悬浮歌词。"}
                        </p>
                      </div>
                      <div className="quartz-segmented-track inline-flex items-center p-0.5 rounded-[10px] shrink-0">
                        <button
                          type="button"
                          disabled={taskbarAutoHide}
                          onClick={() => setLyricPreferredMode("taskbar")}
                          className={`relative px-2.5 h-[24px] rounded-lg text-[11px] flex items-center justify-center transition-colors select-none ${
                            taskbarAutoHide
                              ? "text-slate-400 dark:text-[#64748B] opacity-60 cursor-default"
                              : lyricPreferredMode === "taskbar"
                              ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                              : "text-slate-600 dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9] font-medium"
                          }`}
                        >
                          {!taskbarAutoHide && lyricPreferredMode === "taskbar" && (
                            <motion.div
                              layoutId={isModalEntered ? "activeLyricModeTab" : undefined}
                              initial={false}
                              className="absolute inset-0 quartz-active-tile rounded-lg z-0"
                              transition={{ type: "spring", stiffness: 460, damping: 32, mass: 0.8 }}
                            />
                          )}
                          <span className="relative z-10">任务栏内嵌</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setLyricPreferredMode("desktop")}
                          className={`relative px-2.5 h-[24px] rounded-lg text-[11px] flex items-center justify-center transition-colors select-none ${
                            taskbarAutoHide || lyricPreferredMode === "desktop"
                              ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                              : "text-slate-600 dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9] font-medium"
                          }`}
                        >
                          {(taskbarAutoHide || lyricPreferredMode === "desktop") && (
                            <motion.div
                              layoutId={isModalEntered ? "activeLyricModeTab" : undefined}
                              initial={false}
                              className="absolute inset-0 quartz-active-tile rounded-lg z-0"
                              transition={{ type: "spring", stiffness: 460, damping: 32, mass: 0.8 }}
                            />
                          )}
                          <span className="relative z-10">桌面悬浮</span>
                        </button>
                      </div>
                    </div>

                    <div className="p-3.5 flex flex-col gap-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                            任务栏歌词字号
                          </span>
                          <span className="quartz-badge px-2 py-0.5 text-[11px] font-sans font-semibold text-slate-700 dark:text-[#E2E8F0]">
                            {taskbarLyricFontSize} px
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setTaskbarLyricFontSize(DEFAULT_SETTINGS.taskbarLyricFontSize);
                            toast.success("已恢复任务栏默认字号");
                          }}
                          className="group quartz-btn quartz-btn-sm quartz-btn-secondary"
                        >
                          <svg
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.1"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors"
                          >
                            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                            <path d="M3 3v5h5" />
                          </svg>
                          <span>恢复默认</span>
                        </button>
                      </div>

                      <div className="w-full">
                        <QuartzSlider
                          min={14}
                          max={22}
                          step={1}
                          value={taskbarLyricFontSize}
                          onChange={setTaskbarLyricFontSize}
                          showValue={false}
                        />
                      </div>
                    </div>

                    <div className="p-3.5 flex flex-col gap-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                            桌面悬浮歌词字号
                          </span>
                          <span className="quartz-badge px-2 py-0.5 text-[11px] font-sans font-semibold text-slate-700 dark:text-[#E2E8F0]">
                            {desktopLyricFontSize} px
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setDesktopLyricFontSize(DEFAULT_SETTINGS.desktopLyricFontSize);
                            toast.success("已恢复桌面歌词默认字号");
                          }}
                          className="group quartz-btn quartz-btn-sm quartz-btn-secondary"
                        >
                          <svg
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.1"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors"
                          >
                            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                            <path d="M3 3v5h5" />
                          </svg>
                          <span>恢复默认</span>
                        </button>
                      </div>

                      <div className="w-full">
                        <QuartzSlider
                          min={20}
                          max={36}
                          step={1}
                          value={desktopLyricFontSize}
                          onChange={setDesktopLyricFontSize}
                          showValue={false}
                        />
                      </div>
                    </div>

                    <div className="p-3.5 flex items-center justify-between">
                      <div>
                        <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                          锁定歌词（鼠标穿透）
                        </span>
                        <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5">
                          悬停歌词顶部可点击解锁。
                        </p>
                      </div>
                      <QuartzSwitch checked={lyricLocked} onChange={setLyricLocked} />
                    </div>

                    <div className="p-3.5 flex items-center justify-between">
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                        全屏应用运行时自动隐藏
                      </span>
                      <QuartzSwitch
                        checked={lyricAutoHideOnFullscreen}
                        onChange={setLyricAutoHideOnFullscreen}
                      />
                    </div>

                    <div className="p-3.5 flex items-center justify-between">
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                        桌面歌词窗口始终置顶
                      </span>
                      <QuartzSwitch
                        checked={desktopLyricAlwaysOnTop}
                        onChange={setDesktopLyricAlwaysOnTop}
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === "audio" && (
              <div key="tab-audio" className="flex flex-col gap-5 pb-4">
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-4">
                    <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                      播放输出设备
                    </h4>
                    <button
                      type="button"
                      onClick={handleRefreshAudioDevices}
                      disabled={isLoadingAudioDevices || isSwitchingAudioOutput}
                      className="group quartz-btn quartz-btn-sm quartz-btn-secondary"
                    >
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        style={isLoadingAudioDevices ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                        className={
                          isLoadingAudioDevices
                            ? "animate-spin shrink-0"
                            : "text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors"
                        }
                      >
                        <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                        <path d="M3 3v5h5" />
                        <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                        <path d="M16 21h5v-5" />
                      </svg>
                      <span>刷新设备</span>
                    </button>
                  </div>

                  <div
                    className={`quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08] ${
                      audioDevices.length > 4 ? "max-h-[212px] overflow-y-auto custom-scrollbar" : ""
                    }`}
                  >
                    <button
                      type="button"
                      disabled={isSwitchingAudioOutput}
                      data-hover-disabled={audioDeviceId === null ? "true" : undefined}
                      onClick={() => handleSelectAudioDevice(null, "跟随系统默认设备")}
                      className="quartz-hover-surface w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs text-left focus:outline-none disabled:opacity-60"
                    >
                      <div className="relative z-10 flex items-center gap-3 min-w-0">
                        <div
                          style={
                            audioDeviceId === null
                              ? { color: "var(--ambient-accent, #D97706)" }
                              : undefined
                          }
                          className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8] transition-colors"
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.9"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                            <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                          </svg>
                        </div>
                        <div className="flex flex-col min-w-0">
                          <span
                            className={`truncate leading-snug ${
                              audioDeviceId === null
                                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                                : "text-slate-800 dark:text-[#E2E8F0] font-medium"
                            }`}
                          >
                            跟随系统默认设备
                          </span>
                          {defaultAudioDevice && (
                            <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 truncate leading-tight">
                              当前默认：{defaultAudioDevice.name}
                            </span>
                          )}
                        </div>
                      </div>

                      <div
                        style={
                          audioDeviceId === null
                            ? { borderColor: "var(--ambient-accent, #D97706)" }
                            : undefined
                        }
                        className={`relative z-10 w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition-colors ${
                          audioDeviceId === null
                            ? "border-[var(--ambient-accent,#D97706)]"
                            : "border-slate-900/[0.20] dark:border-white/[0.25] bg-white dark:bg-white/[0.08]"
                        }`}
                      >
                        {audioDeviceId === null && (
                          <div
                            style={{ background: "var(--ambient-accent, #D97706)" }}
                            className="w-2 h-2 rounded-full"
                          />
                        )}
                      </div>
                    </button>

                    {audioDevices.map((dev) => {
                      const isSelected = audioDeviceId === dev.id;
                      return (
                        <button
                          key={dev.id}
                          type="button"
                          disabled={isSwitchingAudioOutput}
                          data-hover-disabled={isSelected ? "true" : undefined}
                          onClick={() => handleSelectAudioDevice(dev.id, dev.name)}
                          className="quartz-hover-surface w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs text-left focus:outline-none disabled:opacity-60"
                        >
                          <div className="relative z-10 flex items-center gap-3 min-w-0">
                            <div
                              style={
                                isSelected
                                  ? { color: "var(--ambient-accent, #D97706)" }
                                  : undefined
                              }
                              className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8] transition-colors"
                            >
                              <svg
                                width="14"
                                height="14"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.9"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <rect x="4" y="2" width="16" height="20" rx="2" />
                                <circle cx="12" cy="14" r="4" />
                                <line x1="12" y1="6" x2="12.01" y2="6" />
                              </svg>
                            </div>
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                title={dev.name}
                                className={`truncate leading-snug ${
                                  isSelected
                                    ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                                    : "text-slate-800 dark:text-[#E2E8F0] font-medium"
                                }`}
                              >
                                {dev.name}
                              </span>
                              {dev.isDefault && (
                                <span className="quartz-badge px-1.5 py-0.5 text-[10px] font-medium text-slate-500 dark:text-[#94A3B8] shrink-0 leading-none">
                                  系统默认
                                </span>
                              )}
                            </div>
                          </div>

                          <div
                            style={
                              isSelected
                                ? { borderColor: "var(--ambient-accent, #D97706)" }
                                : undefined
                            }
                            className={`relative z-10 w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition-colors ${
                              isSelected
                                ? "border-[var(--ambient-accent,#D97706)]"
                                : "border-slate-900/[0.20] dark:border-white/[0.25] bg-white dark:bg-white/[0.08]"
                            }`}
                          >
                            {isSelected && (
                              <div
                                style={{ background: "var(--ambient-accent, #D97706)" }}
                                className="w-2 h-2 rounded-full"
                              />
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                    音频输出驱动
                  </h4>

                  <div className="grid grid-cols-2 gap-2.5">
                    {[
                      { id: "WASAPI_Shared", label: "WASAPI 共享模式", desc: "系统混音 · 低延迟共享" },
                      { id: "WASAPI_Exclusive", label: "WASAPI 独占模式", desc: "独占声卡 · 源码直出" },
                      { id: "DirectSound", label: "DirectSound", desc: "传统 Windows 混音输出" },
                      { id: "WinMM", label: "WinMM", desc: "高兼容性传统音频输出" },
                    ].map((backend) => {
                      const isSelected = audioBackend === backend.id;
                      return (
                        <label
                          key={backend.id}
                          style={
                            isSelected
                              ? {
                                  borderColor: "var(--ambient-accent, #D97706)",
                                  boxShadow: isDark
                                    ? "0 2px 8px -1px rgba(0, 0, 0, 0.35), inset 0 0 0 1px color-mix(in srgb, var(--ambient-accent, #D97706) 24%, transparent)"
                                    : "0 2px 6px -1px rgba(15, 23, 42, 0.07), inset 0 0 0 1px color-mix(in srgb, var(--ambient-accent, #D97706) 16%, transparent)",
                                }
                              : undefined
                          }
                          className={`p-3 rounded-[14px] border flex items-center justify-between text-xs transition-all cursor-pointer ${
                            isSwitchingAudioOutput ? "opacity-60 pointer-events-none" : ""
                          } ${
                            isSelected
                              ? "bg-white dark:bg-[#162033] font-semibold text-[#0F172A] dark:text-[#F1F5F9]"
                              : "border-slate-900/[0.12] dark:border-white/[0.10] bg-white/90 dark:bg-white/[0.04] text-[#475569] dark:text-[#94A3B8] hover:bg-white dark:hover:bg-white/[0.08] hover:border-slate-900/[0.20] dark:hover:border-white/[0.18] shadow-[0_1px_2.5px_rgba(15,23,42,0.04),inset_0_1px_0_#FFFFFF] dark:shadow-[0_1px_3px_rgba(0,0,0,0.3),inset_0_1px_0_rgba(255,255,255,0.05)] hover:shadow-[0_2px_5px_-1px_rgba(15,23,42,0.075),inset_0_1px_0_#FFFFFF] dark:hover:shadow-[0_2px_6px_rgba(0,0,0,0.4)]"
                          }`}
                        >
                          <div className="flex flex-col pr-2 min-w-0">
                            <span
                              className={`truncate ${
                                isSelected
                                  ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                                  : "text-slate-800 dark:text-[#E2E8F0] font-medium"
                              }`}
                            >
                              {backend.label}
                            </span>
                            <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 font-normal truncate leading-tight">
                              {backend.desc}
                            </span>
                          </div>
                          <input
                            type="radio"
                            name="audioBackend"
                            disabled={isSwitchingAudioOutput}
                            checked={isSelected}
                            onChange={() =>
                              handleSelectAudioBackend(backend.id as AudioBackendType, backend.label)
                            }
                            className="sr-only"
                          />
                          <div
                            style={isSelected ? { borderColor: "var(--ambient-accent, #D97706)" } : undefined}
                            className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition-colors ${
                              isSelected
                                ? "border-[var(--ambient-accent,#D97706)]"
                                : "border-slate-900/[0.20] dark:border-white/[0.25] bg-white dark:bg-white/[0.08]"
                            }`}
                          >
                            {isSelected && (
                              <div
                                style={{ background: "var(--ambient-accent, #D97706)" }}
                                className="w-2 h-2 rounded-full"
                              />
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">播放与缓冲控制</h4>

                  <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
                    <div className="p-3.5 flex flex-col gap-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">输出缓冲区</span>
                          <span className="quartz-badge px-2 py-0.5 text-[11px] font-sans font-semibold text-slate-700 dark:text-[#E2E8F0]">
                            {bufferLatencyMs} ms
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setBufferLatency(50);
                            toast.success("已恢复默认延迟");
                          }}
                          className="group quartz-btn quartz-btn-sm quartz-btn-secondary"
                        >
                          <svg
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.1"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors"
                          >
                            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                            <path d="M3 3v5h5" />
                          </svg>
                          <span>恢复默认</span>
                        </button>
                      </div>

                      <div className="w-full">
                        <QuartzSlider
                          min={10}
                          max={500}
                          step={10}
                          value={bufferLatencyMs}
                          onChange={setBufferLatency}
                          showValue={false}
                        />
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] leading-tight">
                        若播放出现爆音或卡顿，可适当调大缓冲数值。
                      </p>
                    </div>

                    <div className="p-3.5 flex items-center justify-between">
                      <div>
                        <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">无缝切换</span>
                        <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5">
                          消除歌曲切换时的静音停顿，实现连贯过渡。
                        </p>
                      </div>
                      <QuartzSwitch
                        checked={gaplessPlayback}
                        onChange={setGaplessPlayback}
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === "ui" && (
              <div key="tab-ui" className="flex flex-col gap-5 pb-4">
                <div className="flex flex-col gap-2">
                  <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                    外观与视觉
                  </h4>

                  <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
                    <div className="p-3.5 flex items-center justify-between gap-4">
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                        外观主题
                      </span>
                      <div className="quartz-segmented-track inline-flex items-center p-0.5 rounded-[10px] shrink-0">
                        {THEME_MODE_OPTIONS.map((option) => {
                          const isActive = themeMode === option.id;
                          return (
                            <button
                              key={option.id}
                              type="button"
                              onClick={() => setThemeMode(option.id)}
                              className={`relative px-2.5 h-[24px] rounded-lg text-[11px] flex items-center justify-center transition-colors select-none ${
                                isActive
                                  ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                                  : "text-slate-600 dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9] font-medium"
                              }`}
                            >
                              {isActive && (
                                <motion.div
                                  layoutId={isModalEntered ? "activeThemeModeTab" : undefined}
                                  initial={false}
                                  className="absolute inset-0 quartz-active-tile rounded-lg z-0"
                                  transition={{ type: "spring", stiffness: 460, damping: 32, mass: 0.8 }}
                                />
                              )}
                              <span className="relative z-10">{option.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="p-3.5 flex items-center justify-between">
                      <div>
                        <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                          封面高斯散景背景
                        </span>
                        <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5">
                          主窗口将根据当前专辑封面呈现动态模糊背景。
                        </p>
                      </div>
                      <QuartzSwitch
                        checked={gaussianBokehBackground}
                        onChange={setGaussianBokehBackground}
                      />
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <div>
                    <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">窗口内快捷键</h4>
                    <p className="text-xs text-slate-500 dark:text-[#94A3B8] mt-0.5">
                      主窗口激活时生效，点击条目可修改快捷键。
                    </p>
                  </div>
                  <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
                    {HOTKEY_LIST.map((item) => {
                      const rawKey = hotkeys[item.key] || "";
                      const parts = rawKey.split("+").map((s) => s.trim()).filter(Boolean);
                      const isRecording =
                        recordingTarget?.scope === "window" && recordingTarget.key === item.key;
                      const rowFeedback =
                        isRecording &&
                        recordingFeedback?.scope === "window" &&
                        recordingFeedback.key === item.key
                          ? recordingFeedback
                          : null;

                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => {
                            setRecordingFeedback(null);
                            setLiveModPreview("");
                            setRecordingTarget(
                              isRecording ? null : { scope: "window", key: item.key }
                            );
                          }}
                          className="quartz-hover-surface w-full min-h-[40px] px-4 py-2 flex flex-col justify-center text-xs text-left focus:outline-none"
                        >
                          <div className="relative z-10 w-full flex items-center justify-between gap-2">
                            <span className="text-slate-700 dark:text-[#E2E8F0] font-medium select-none">
                              {item.label}
                            </span>

                            <div className="flex items-center gap-1.5 shrink-0 select-none">
                              {isRecording ? (
                                <span
                                  style={rowFeedback ? undefined : { color: "var(--ambient-accent, #D97706)" }}
                                  className={`text-[11px] font-medium ${
                                    rowFeedback ? "text-red-600 dark:text-red-400" : ""
                                  }`}
                                >
                                  {liveModPreview
                                    ? `${liveModPreview} + ...`
                                    : "按下快捷键 · Esc 取消 · Backspace 重置"}
                                </span>
                              ) : (
                                parts.map((p, idx) => (
                                  <React.Fragment key={idx}>
                                    {idx > 0 && (
                                      <span className="text-[11px] text-slate-400 dark:text-[#64748B] font-sans mx-0.5 select-none">
                                        +
                                      </span>
                                    )}
                                    {renderKeyCap(p)}
                                  </React.Fragment>
                                ))
                              )}
                            </div>
                          </div>

                          {rowFeedback && (
                            <div className="relative z-10 mt-1 text-[11px] font-medium text-red-600 dark:text-red-400 leading-tight">
                              {rowFeedback.message}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">系统全局热键</h4>
                      <p className="text-xs text-slate-500 dark:text-[#94A3B8] mt-0.5">
                        后台运行或最小化到托盘时仍可控制播放，点击条目可修改。
                      </p>
                    </div>
                    {globalHotkeysEnabled && (
                      <button
                        type="button"
                        onClick={handleRecheckGlobalHotkeys}
                        disabled={isRecheckingHotkeys}
                        className="group quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0"
                      >
                        <svg
                          width="12"
                          height="12"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.1"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          style={isRecheckingHotkeys ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                          className={
                            isRecheckingHotkeys
                              ? "animate-spin shrink-0"
                              : "text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors"
                          }
                        >
                          <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                          <path d="M3 3v5h5" />
                          <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                          <path d="M16 21h5v-5" />
                        </svg>
                        <span>重新检测</span>
                      </button>
                    )}
                  </div>

                  <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
                    <div className="p-3.5 flex items-center justify-between">
                      <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                        启用系统全局热键
                      </span>
                      <QuartzSwitch
                        checked={globalHotkeysEnabled}
                        onChange={async (next) => {
                          setRecordingTarget(null);
                          setRecordingFeedback(null);
                          setLiveModPreview("");
                          const statuses = await setGlobalHotkeysEnabled(next);
                          if (next) {
                            const conflicts = GLOBAL_HOTKEY_LIST.filter((item) => {
                              const combo = (globalHotkeys[item.key] || "").trim();
                              const st = statuses.find((s) => s.action === item.key);
                              return Boolean(combo && st?.conflict);
                            });
                            if (conflicts.length > 0) {
                              toast.error(
                                `全局热键已启用，但有 ${conflicts.length} 项存在冲突：${conflicts
                                  .map((c) => c.label)
                                  .join("、")}`
                              );
                            } else {
                              toast.success("已启用系统全局热键");
                            }
                          }
                        }}
                      />
                    </div>

                    <AnimatePresence initial={false}>
                      {conflictEntries.length > 0 && (
                        <motion.div
                          key="global-hotkey-conflict-banner"
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: "auto", opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                          className="overflow-hidden"
                        >
                          <div className="px-4 py-2.5 bg-red-500/[0.07] dark:bg-red-500/[0.12] flex items-center justify-between gap-3 text-xs">
                            <div className="flex items-start gap-2 min-w-0">
                              <svg
                                width="14"
                                height="14"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.0"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                className="text-red-600 dark:text-red-400 shrink-0 mt-0.5"
                              >
                                <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
                                <line x1="12" y1="9" x2="12" y2="13" />
                                <line x1="12" y1="17" x2="12.01" y2="17" />
                              </svg>
                              <div className="flex flex-col min-w-0">
                                <span className="font-semibold text-red-700 dark:text-red-300 leading-snug">
                                  检测到 {conflictEntries.length} 项全局热键冲突
                                </span>
                                <span className="text-[11px] text-red-600/90 dark:text-red-300/85 truncate leading-tight mt-0.5">
                                  {conflictEntries.map((c) => `${c.label} (${c.combo})`).join(" · ")}
                                </span>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={handleRecheckGlobalHotkeys}
                              disabled={isRecheckingHotkeys}
                              className="quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0"
                            >
                              <span>{isRecheckingHotkeys ? "检测中..." : "重新检测"}</span>
                            </button>
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>

                    {GLOBAL_HOTKEY_LIST.map((item) => {
                      const rawKey = globalHotkeys[item.key] || "";
                      const parts = rawKey.split("+").map((s) => s.trim()).filter(Boolean);
                      const isRecording =
                        recordingTarget?.scope === "global" && recordingTarget.key === item.key;
                      const rowFeedback =
                        isRecording &&
                        recordingFeedback?.scope === "global" &&
                        recordingFeedback.key === item.key
                          ? recordingFeedback
                          : null;
                      const entryStatus = globalHotkeyStatuses.find(
                        (s) => s.action === item.key
                      );
                      const hasConflict =
                        globalHotkeysEnabled && Boolean(rawKey) && Boolean(entryStatus?.conflict);
                      const conflictBadgeText =
                        entryStatus?.error?.includes("软件") || entryStatus?.error?.includes("重复")
                          ? "软件内重复"
                          : "系统占用";

                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => {
                            setRecordingFeedback(null);
                            setLiveModPreview("");
                            setRecordingTarget(
                              isRecording ? null : { scope: "global", key: item.key }
                            );
                          }}
                          className={`quartz-hover-surface w-full min-h-[40px] px-4 py-2 flex flex-col justify-center text-xs text-left focus:outline-none ${
                            globalHotkeysEnabled ? "" : "opacity-60"
                          }`}
                        >
                          <div className="relative z-10 w-full flex items-center justify-between gap-2">
                            <span className="text-slate-700 dark:text-[#E2E8F0] font-medium select-none">
                              {item.label}
                            </span>

                            <div className="flex items-center gap-2 shrink-0 select-none">
                              {hasConflict && !isRecording && (
                                <QuartzTooltip
                                  content={entryStatus?.error || "该热键已被系统或其他应用占用，请点击重新录制"}
                                  placement="top"
                                >
                                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10.5px] font-semibold bg-red-500/10 dark:bg-red-500/15 text-red-600 dark:text-red-400 border border-red-500/20 dark:border-red-500/25">
                                    <svg
                                      width="10.5"
                                      height="10.5"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2.2"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                    >
                                      <circle cx="12" cy="12" r="10" />
                                      <line x1="12" y1="8" x2="12" y2="12" />
                                      <line x1="12" y1="16" x2="12.01" y2="16" />
                                    </svg>
                                    <span>{conflictBadgeText}</span>
                                  </span>
                                </QuartzTooltip>
                              )}
                              {isRecording ? (
                                <span
                                  style={rowFeedback ? undefined : { color: "var(--ambient-accent, #D97706)" }}
                                  className={`text-[11px] font-medium ${
                                    rowFeedback ? "text-red-600 dark:text-red-400" : ""
                                  }`}
                                >
                                  {liveModPreview
                                    ? `${liveModPreview} + ...`
                                    : "按下组合键 · Esc 取消 · Backspace 禁用"}
                                </span>
                              ) : parts.length === 0 ? (
                                <span className="text-[11px] text-slate-400 dark:text-[#64748B] font-normal">
                                  未绑定
                                </span>
                              ) : (
                                <div className="flex items-center gap-1.5">
                                  {parts.map((p, idx) => (
                                    <React.Fragment key={idx}>
                                      {idx > 0 && (
                                        <span className="text-[11px] text-slate-400 dark:text-[#64748B] font-sans mx-0.5 select-none">
                                          +
                                        </span>
                                      )}
                                      {renderKeyCap(p)}
                                    </React.Fragment>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>

                          {rowFeedback && (
                            <div className="relative z-10 mt-1 text-[11px] font-medium text-red-600 dark:text-red-400 leading-tight">
                              {rowFeedback.message}
                            </div>
                          )}
                          {!rowFeedback && hasConflict && !isRecording && entryStatus?.error && (
                            <div className="relative z-10 mt-1 text-[11px] text-red-600/90 dark:text-red-400/90 leading-tight">
                              {entryStatus.error}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {activeTab === "about" && (
              <div
                key="tab-about"
                className="min-h-full flex flex-col items-center justify-center py-6 text-center"
              >
                <div className="w-16 h-16 rounded-2xl bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] flex items-center justify-center shadow-[0_4px_16px_-4px_rgba(15,23,42,0.08)] dark:shadow-[0_6px_18px_-4px_rgba(0,0,0,0.45)]">
                  <img
                    src="/rondo-icon.png"
                    alt="Rondo"
                    className="w-11 h-11 object-contain"
                  />
                </div>
                <div className="flex items-center justify-center gap-2 mt-4">
                  <span className="text-base font-bold text-[#0F172A] dark:text-[#F1F5F9] tracking-tight">
                    Rondo
                  </span>
                  <span className="quartz-badge px-2 py-0.5 text-[11px] font-semibold text-slate-700 dark:text-[#E2E8F0]">
                    v{runtimeInfo?.version ?? "3.0.0"}
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-[#94A3B8] mt-1.5">
                  简洁纯粹的本地无损音乐播放器
                </p>
                <p className="text-[11px] text-slate-400 dark:text-[#64748B] mt-3">
                  支持 FLAC · WAV · MP3 · OGG · CUE
                </p>
              </div>
            )}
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
      title="设置"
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
