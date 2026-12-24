import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AppConfig,
  AudioBackendType,
  AudioOutputDevice,
  AudioOutputStatus,
  GlobalHotkeyConfig,
  GlobalHotkeyEntryStatus,
  HotkeyConfig,
  LyricMode,
  SettingsConfig,
  SpectrumMode,
  ThemeMode,
} from "../types/settings";

export const DEFAULT_DOCK_BUTTON_ORDER: string[] = [
  "library",
  "desktop-lyric",
  "favorite",
  "mode",
  "playback",
  "volume",
  "eq",
  "more",
  "settings",
];

export const DEFAULT_GLOBAL_HOTKEYS: GlobalHotkeyConfig = {
  playPause: "Ctrl + Alt + Space",
  previous: "Ctrl + Alt + S",
  next: "Ctrl + Alt + F",
  volumeUp: "Ctrl + Alt + E",
  volumeDown: "Ctrl + Alt + D",
  toggleMute: "Ctrl + Alt + X",
  abRepeat: "Ctrl + Alt + R",
  toggleLyric: "Ctrl + Alt + C",
};

export const DEFAULT_SETTINGS: SettingsConfig = {
  audioBackend: "WASAPI_Shared",
  audioDeviceId: null,
  bufferLatencyMs: 50,
  gaplessPlayback: true,
  syncBoundMediaToLibrary: true,
  gaussianBokehBackground: true,
  themeMode: "system",
  language: "system",
  spectrumMode: "pillars",
  lyricWindowVisible: false,
  lyricPreferredMode: "taskbar",
  taskbarLyricFontSize: 18,
  desktopLyricFontSize: 28,
  desktopLyricAlwaysOnTop: true,
  lyricLocked: false,
  lyricAutoHideOnFullscreen: true,
  hotkeys: {
    playPause: "Space",
    previous: "Ctrl + S",
    next: "Ctrl + F",
    volumeUp: "Ctrl + E",
    volumeDown: "Ctrl + D",
    toggleMute: "Ctrl + X",
    abRepeat: "Ctrl + R",
  },
  globalHotkeysEnabled: true,
  globalHotkeys: { ...DEFAULT_GLOBAL_HOTKEYS },
};

interface SettingsState extends SettingsConfig {
  taskbarAutoHide: boolean;
  dockButtonOrder: string[];
  globalHotkeyStatuses: GlobalHotkeyEntryStatus[];
  audioDevices: AudioOutputDevice[];
  isLoadingAudioDevices: boolean;
  isHydrated: boolean;
  /** 从后端 `./data/config.json` 快照水合到本地 Store（纯状态写入，不回发 IPC） */
  hydrateFromAppConfig: (cfg: AppConfig) => void;
  fetchAudioDevices: (backendOverride?: AudioBackendType) => Promise<AudioOutputDevice[]>;
  setAudioBackend: (backend: AudioBackendType) => Promise<AudioOutputStatus | null>;
  setAudioDevice: (deviceId: string | null) => Promise<AudioOutputStatus | null>;
  setBufferLatency: (ms: number) => void;
  setGaplessPlayback: (enabled: boolean) => void;
  setSyncBoundMediaToLibrary: (enabled: boolean) => void;
  setGaussianBokehBackground: (enabled: boolean) => void;
  setThemeMode: (mode: ThemeMode) => void;
  setLanguage: (language: string) => void;
  setSpectrumMode: (mode: SpectrumMode) => void;
  setLyricPreferredMode: (mode: LyricMode) => void;
  setTaskbarLyricFontSize: (size: number) => void;
  setDesktopLyricFontSize: (size: number) => void;
  setDesktopLyricAlwaysOnTop: (alwaysOnTop: boolean) => void;
  setLyricLocked: (locked: boolean) => void;
  setLyricAutoHideOnFullscreen: (enabled: boolean) => void;
  setDockButtonOrder: (order: string[]) => void;
  setGlobalHotkeysEnabled: (enabled: boolean) => Promise<GlobalHotkeyEntryStatus[]>;
  updateGlobalHotkey: (
    action: keyof GlobalHotkeyConfig,
    key: string
  ) => Promise<GlobalHotkeyEntryStatus[]>;
  refreshGlobalHotkeyStatus: () => Promise<void>;
  resetGlobalHotkeys: () => Promise<GlobalHotkeyEntryStatus[]>;
  applyGlobalHotkeyStatuses: (statuses: GlobalHotkeyEntryStatus[]) => void;
  /** 合并后端下发的歌词窗口状态字段，无变更时跳过状态更新与持久化 */
  applyBackendLyricState: (partial: {
    visible?: boolean;
    preferredMode?: string;
    locked?: boolean;
    autoHideFullscreen?: boolean;
    alwaysOnTop?: boolean;
    taskbarAutoHide?: boolean;
  }) => void;
  updateHotkey: (action: keyof HotkeyConfig, key: string) => void;
  resetHotkeys: () => void;
  resetAllSettings: () => Promise<void>;
}

let settingsPersistTimer: ReturnType<typeof setTimeout> | null = null;
let latencyReconfigureTimer: ReturnType<typeof setTimeout> | null = null;

function extractSettings(state: SettingsConfig): SettingsConfig {
  return {
    audioBackend: state.audioBackend,
    audioDeviceId: state.audioDeviceId,
    bufferLatencyMs: state.bufferLatencyMs,
    gaplessPlayback: state.gaplessPlayback,
    syncBoundMediaToLibrary: state.syncBoundMediaToLibrary,
    gaussianBokehBackground: state.gaussianBokehBackground,
    themeMode: state.themeMode,
    language: state.language,
    spectrumMode: state.spectrumMode,
    lyricWindowVisible: state.lyricWindowVisible,
    lyricPreferredMode: state.lyricPreferredMode,
    taskbarLyricFontSize: state.taskbarLyricFontSize,
    desktopLyricFontSize: state.desktopLyricFontSize,
    desktopLyricAlwaysOnTop: state.desktopLyricAlwaysOnTop,
    lyricLocked: state.lyricLocked,
    lyricAutoHideOnFullscreen: state.lyricAutoHideOnFullscreen,
    hotkeys: { ...state.hotkeys },
    globalHotkeysEnabled: state.globalHotkeysEnabled,
    globalHotkeys: { ...state.globalHotkeys },
  };
}

function scheduleSettingsPersist(settings: SettingsConfig, immediate = true) {
  if (settingsPersistTimer !== null) {
    clearTimeout(settingsPersistTimer);
    settingsPersistTimer = null;
  }
  if (immediate) {
    invoke("update_settings_config", { settings }).catch(() => {});
    return;
  }
  settingsPersistTimer = setTimeout(() => {
    settingsPersistTimer = null;
    invoke("update_settings_config", { settings }).catch(() => {});
  }, 80);
}

function areArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areSettingsEqual(a: SettingsConfig, b: SettingsConfig): boolean {
  return (
    a.audioBackend === b.audioBackend &&
    a.audioDeviceId === b.audioDeviceId &&
    a.bufferLatencyMs === b.bufferLatencyMs &&
    a.gaplessPlayback === b.gaplessPlayback &&
    a.syncBoundMediaToLibrary === b.syncBoundMediaToLibrary &&
    a.gaussianBokehBackground === b.gaussianBokehBackground &&
    a.themeMode === b.themeMode &&
    a.language === b.language &&
    a.spectrumMode === b.spectrumMode &&
    a.lyricWindowVisible === b.lyricWindowVisible &&
    a.lyricPreferredMode === b.lyricPreferredMode &&
    a.taskbarLyricFontSize === b.taskbarLyricFontSize &&
    a.desktopLyricFontSize === b.desktopLyricFontSize &&
    a.desktopLyricAlwaysOnTop === b.desktopLyricAlwaysOnTop &&
    a.lyricLocked === b.lyricLocked &&
    a.lyricAutoHideOnFullscreen === b.lyricAutoHideOnFullscreen &&
    a.hotkeys.playPause === b.hotkeys.playPause &&
    a.hotkeys.previous === b.hotkeys.previous &&
    a.hotkeys.next === b.hotkeys.next &&
    a.hotkeys.volumeUp === b.hotkeys.volumeUp &&
    a.hotkeys.volumeDown === b.hotkeys.volumeDown &&
    a.hotkeys.toggleMute === b.hotkeys.toggleMute &&
    a.hotkeys.abRepeat === b.hotkeys.abRepeat &&
    a.globalHotkeysEnabled === b.globalHotkeysEnabled &&
    a.globalHotkeys.playPause === b.globalHotkeys.playPause &&
    a.globalHotkeys.previous === b.globalHotkeys.previous &&
    a.globalHotkeys.next === b.globalHotkeys.next &&
    a.globalHotkeys.volumeUp === b.globalHotkeys.volumeUp &&
    a.globalHotkeys.volumeDown === b.globalHotkeys.volumeDown &&
    a.globalHotkeys.toggleMute === b.globalHotkeys.toggleMute &&
    a.globalHotkeys.abRepeat === b.globalHotkeys.abRepeat &&
    a.globalHotkeys.toggleLyric === b.globalHotkeys.toggleLyric
  );
}

function isMainWindow(): boolean {
  try {
    return getCurrentWindow().label === "main";
  } catch {
    return false;
  }
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  ...DEFAULT_SETTINGS,
  taskbarAutoHide: false,
  dockButtonOrder: [...DEFAULT_DOCK_BUTTON_ORDER],
  globalHotkeyStatuses: [],
  audioDevices: [],
  isLoadingAudioDevices: false,
  isHydrated: false,

  hydrateFromAppConfig: (cfg) => {
    const cur = get();
    const rawTheme = cfg.settings?.themeMode;
    const themeMode: ThemeMode =
      rawTheme === "light" || rawTheme === "dark" || rawTheme === "system"
        ? rawTheme
        : DEFAULT_SETTINGS.themeMode;
    const rawLang = cfg.settings?.language?.trim();
    const language = rawLang && /^[A-Za-z0-9_-]{1,32}$/.test(rawLang)
      ? rawLang
      : DEFAULT_SETTINGS.language;
    const rawSpectrumMode = cfg.settings?.spectrumMode;
    const spectrumMode: SpectrumMode =
      rawSpectrumMode === "ribbon" || rawSpectrumMode === "pillars"
        ? rawSpectrumMode
        : DEFAULT_SETTINGS.spectrumMode;
    const nextSettings: SettingsConfig = {
      ...DEFAULT_SETTINGS,
      ...cfg.settings,
      themeMode,
      language,
      spectrumMode,
      lyricWindowVisible: Boolean(cfg.settings?.lyricWindowVisible),
      audioDeviceId: cfg.settings?.audioDeviceId?.trim() || null,
      hotkeys: {
        ...DEFAULT_SETTINGS.hotkeys,
        ...(cfg.settings?.hotkeys ?? {}),
      },
      globalHotkeys: {
        ...DEFAULT_GLOBAL_HOTKEYS,
        ...(cfg.settings?.globalHotkeys ?? {}),
      },
    };
    const nextOrder =
      Array.isArray(cfg.dockButtonOrder) &&
      cfg.dockButtonOrder.length === DEFAULT_DOCK_BUTTON_ORDER.length
        ? cfg.dockButtonOrder
        : cur.dockButtonOrder;

    if (
      cur.isHydrated &&
      areSettingsEqual(cur, nextSettings) &&
      areArraysEqual(cur.dockButtonOrder, nextOrder)
    ) {
      return;
    }

    set({
      ...nextSettings,
      dockButtonOrder: [...nextOrder],
      isHydrated: true,
    });
  },

  fetchAudioDevices: async (backendOverride) => {
    set({ isLoadingAudioDevices: true });
    try {
      const targetBackend = backendOverride ?? get().audioBackend;
      const list = await invoke<AudioOutputDevice[]>("list_audio_output_devices", {
        backend: targetBackend,
      });
      set({ audioDevices: list });
      return list;
    } catch {
      return [];
    } finally {
      set({ isLoadingAudioDevices: false });
    }
  },

  setAudioBackend: async (audioBackend) => {
    const prevBackend = get().audioBackend;
    const prevDeviceId = get().audioDeviceId;
    const bufferLatencyMs = get().bufferLatencyMs;
    set({ audioBackend });
    try {
      const status = await invoke<AudioOutputStatus>("reconfigure_audio_output", {
        backend: audioBackend,
        bufferLatencyMs,
        deviceId: prevDeviceId,
      });
      const effectiveBackend =
        status?.effectiveBackend && status.effectiveBackend !== "Null"
          ? status.effectiveBackend
          : audioBackend;
      set({
        audioBackend: effectiveBackend,
        audioDeviceId: status?.effectiveDeviceId ?? null,
      });
      if (status?.effectiveBackend !== "Null") {
        void get().fetchAudioDevices(effectiveBackend);
      }
      return status;
    } catch (err) {
      set({ audioBackend: prevBackend });
      throw err;
    }
  },

  setAudioDevice: async (deviceId) => {
    const prevDeviceId = get().audioDeviceId;
    const audioBackend = get().audioBackend;
    const bufferLatencyMs = get().bufferLatencyMs;
    const normalizedId = deviceId?.trim() || null;
    set({ audioDeviceId: normalizedId });
    try {
      const status = await invoke<AudioOutputStatus>("reconfigure_audio_output", {
        backend: audioBackend,
        bufferLatencyMs,
        deviceId: normalizedId,
      });
      const effectiveBackend =
        status?.effectiveBackend && status.effectiveBackend !== "Null"
          ? status.effectiveBackend
          : audioBackend;
      set({
        audioBackend: effectiveBackend,
        audioDeviceId: status?.effectiveDeviceId ?? null,
      });
      if (status?.deviceFallback && status.effectiveBackend !== "Null") {
        void get().fetchAudioDevices(effectiveBackend);
      }
      return status;
    } catch (err) {
      set({ audioDeviceId: prevDeviceId });
      throw err;
    }
  },

  setBufferLatency: (bufferLatencyMs) => {
    set({ bufferLatencyMs });
    if (latencyReconfigureTimer !== null) {
      clearTimeout(latencyReconfigureTimer);
    }
    latencyReconfigureTimer = setTimeout(() => {
      latencyReconfigureTimer = null;
      const backend = get().audioBackend;
      const deviceId = get().audioDeviceId;
      invoke<AudioOutputStatus>("reconfigure_audio_output", {
        backend,
        bufferLatencyMs,
        deviceId,
      }).catch((err) => {
        console.error("重配音频缓冲延迟失败:", err);
      });
    }, 250);
  },

  setGaplessPlayback: (gaplessPlayback) => {
    set({ gaplessPlayback });
    invoke("set_gapless_playback", { enabled: gaplessPlayback }).catch((err) => {
      console.error("设置无缝切歌失败:", err);
    });
  },

  setSyncBoundMediaToLibrary: (syncBoundMediaToLibrary) => {
    set({ syncBoundMediaToLibrary });
    scheduleSettingsPersist(extractSettings({ ...get(), syncBoundMediaToLibrary }), true);
  },

  setGaussianBokehBackground: (gaussianBokehBackground) => {
    set({ gaussianBokehBackground });
    scheduleSettingsPersist(extractSettings({ ...get(), gaussianBokehBackground }), true);
  },

  setThemeMode: (themeMode) => {
    set({ themeMode });
    scheduleSettingsPersist(extractSettings({ ...get(), themeMode }), true);
  },

  setLanguage: (language) => {
    const normalized = language.trim() || "system";
    set({ language: normalized });
    scheduleSettingsPersist(extractSettings({ ...get(), language: normalized }), true);
  },

  setSpectrumMode: (spectrumMode) => {
    set({ spectrumMode });
    scheduleSettingsPersist(extractSettings({ ...get(), spectrumMode }), true);
  },

  setLyricPreferredMode: (lyricPreferredMode) => {
    set({ lyricPreferredMode });
    invoke("set_lyric_window_mode", { mode: lyricPreferredMode }).catch(() => {});
  },

  setTaskbarLyricFontSize: (taskbarLyricFontSize) => {
    set({ taskbarLyricFontSize });
    scheduleSettingsPersist(extractSettings({ ...get(), taskbarLyricFontSize }), false);
  },

  setDesktopLyricFontSize: (desktopLyricFontSize) => {
    set({ desktopLyricFontSize });
    scheduleSettingsPersist(extractSettings({ ...get(), desktopLyricFontSize }), false);
  },

  setDesktopLyricAlwaysOnTop: (desktopLyricAlwaysOnTop) => {
    set({ desktopLyricAlwaysOnTop });
    invoke("set_lyric_window_always_on_top", { enabled: desktopLyricAlwaysOnTop }).catch(() => {});
  },

  setLyricLocked: (lyricLocked) => {
    set({ lyricLocked });
    invoke("set_lyric_window_locked", { locked: lyricLocked }).catch(() => {});
  },

  setLyricAutoHideOnFullscreen: (lyricAutoHideOnFullscreen) => {
    set({ lyricAutoHideOnFullscreen });
    invoke("set_lyric_auto_hide_fullscreen", { enabled: lyricAutoHideOnFullscreen }).catch(() => {});
  },

  setDockButtonOrder: (order) => {
    set({ dockButtonOrder: [...order] });
    invoke("update_dock_button_order", { order }).catch(() => {});
  },

  setGlobalHotkeysEnabled: async (globalHotkeysEnabled) => {
    set({ globalHotkeysEnabled });
    try {
      const statuses = await invoke<GlobalHotkeyEntryStatus[]>("sync_global_hotkeys", {
        enabled: globalHotkeysEnabled,
        hotkeys: get().globalHotkeys,
      });
      set({ globalHotkeyStatuses: statuses });
      return statuses;
    } catch {
      return [];
    }
  },

  updateGlobalHotkey: async (action, key) => {
    const nextGlobalHotkeys = { ...get().globalHotkeys, [action]: key };
    set({ globalHotkeys: nextGlobalHotkeys });
    try {
      const statuses = await invoke<GlobalHotkeyEntryStatus[]>("sync_global_hotkeys", {
        enabled: get().globalHotkeysEnabled,
        hotkeys: nextGlobalHotkeys,
      });
      set({ globalHotkeyStatuses: statuses });
      return statuses;
    } catch {
      return [];
    }
  },

  refreshGlobalHotkeyStatus: async () => {
    try {
      const statuses = await invoke<GlobalHotkeyEntryStatus[]>("get_global_hotkey_status");
      set({ globalHotkeyStatuses: statuses });
    } catch {
      // 非 Tauri 环境忽略
    }
  },

  resetGlobalHotkeys: async () => {
    const nextGlobalHotkeys = { ...DEFAULT_GLOBAL_HOTKEYS };
    set({ globalHotkeys: nextGlobalHotkeys });
    try {
      const statuses = await invoke<GlobalHotkeyEntryStatus[]>("sync_global_hotkeys", {
        enabled: get().globalHotkeysEnabled,
        hotkeys: nextGlobalHotkeys,
      });
      set({ globalHotkeyStatuses: statuses });
      return statuses;
    } catch {
      return [];
    }
  },

  applyGlobalHotkeyStatuses: (statuses) => {
    if (Array.isArray(statuses)) {
      set({ globalHotkeyStatuses: statuses });
    }
  },

  applyBackendLyricState: (partial) => {
    const cur = get();
    const nextMode: LyricMode =
      partial.preferredMode === "desktop"
        ? "desktop"
        : partial.preferredMode === "taskbar"
        ? "taskbar"
        : cur.lyricPreferredMode;
    const nextLocked = partial.locked ?? cur.lyricLocked;
    const nextAutoHide = partial.autoHideFullscreen ?? cur.lyricAutoHideOnFullscreen;
    const nextAlwaysOnTop = partial.alwaysOnTop ?? cur.desktopLyricAlwaysOnTop;
    const nextTaskbarAutoHide = partial.taskbarAutoHide ?? cur.taskbarAutoHide;
    const nextVisible = partial.visible ?? cur.lyricWindowVisible;

    const persistentChanged =
      nextMode !== cur.lyricPreferredMode ||
      nextLocked !== cur.lyricLocked ||
      nextAutoHide !== cur.lyricAutoHideOnFullscreen ||
      nextAlwaysOnTop !== cur.desktopLyricAlwaysOnTop;

    if (
      !persistentChanged &&
      nextTaskbarAutoHide === cur.taskbarAutoHide &&
      nextVisible === cur.lyricWindowVisible
    ) {
      return;
    }

    // 后端 LyricWindowManager 已在模式/锁定/置顶/全屏避让变更时直写 config.json，此处仅同步前端状态避免反向重复广播
    set({
      lyricPreferredMode: nextMode,
      lyricLocked: nextLocked,
      lyricAutoHideOnFullscreen: nextAutoHide,
      desktopLyricAlwaysOnTop: nextAlwaysOnTop,
      taskbarAutoHide: nextTaskbarAutoHide,
      lyricWindowVisible: nextVisible,
    });
  },

  updateHotkey: (action, key) => {
    const newHotkeys = { ...get().hotkeys, [action]: key };
    set({ hotkeys: newHotkeys });
    scheduleSettingsPersist(extractSettings({ ...get(), hotkeys: newHotkeys }), true);
  },

  resetHotkeys: () => {
    const nextHotkeys = { ...DEFAULT_SETTINGS.hotkeys };
    set({ hotkeys: nextHotkeys });
    scheduleSettingsPersist(extractSettings({ ...get(), hotkeys: nextHotkeys }), true);
  },

  resetAllSettings: async () => {
    if (settingsPersistTimer !== null) {
      clearTimeout(settingsPersistTimer);
      settingsPersistTimer = null;
    }
    if (latencyReconfigureTimer !== null) {
      clearTimeout(latencyReconfigureTimer);
      latencyReconfigureTimer = null;
    }
    set({ ...DEFAULT_SETTINGS });
    await invoke("reset_settings_config").catch(() => {});
    void get().fetchAudioDevices(DEFAULT_SETTINGS.audioBackend);
    await get().refreshGlobalHotkeyStatus();
  },
}));

// 跨窗口监听 Rust 广播的配置更新事件与主窗口歌词状态同步
if (typeof window !== "undefined") {
  try {
    listen<AppConfig>("config://updated", (event) => {
      if (event.payload) {
        useSettingsStore.getState().hydrateFromAppConfig(event.payload);
      }
    }).catch(() => {});

    if (isMainWindow()) {
      // 主窗口初始歌词窗口态由 get_startup_bootstrap 统一带回，此处仅监听后续状态广播
      listen<{
        visible?: boolean;
        preferredMode?: string;
        locked?: boolean;
        autoHideFullscreen?: boolean;
        alwaysOnTop?: boolean;
        taskbarAutoHide?: boolean;
      }>("lyric://window-state", (event) => {
        if (event.payload) {
          useSettingsStore.getState().applyBackendLyricState(event.payload);
        }
      }).catch(() => {});
    }
  } catch {
    // 非 Tauri 运行环境忽略
  }
}
