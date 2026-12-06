import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { motion, useIsPresent } from "framer-motion";
import { DEFAULT_SETTINGS, useSettingsStore } from "../../../stores/useSettingsStore";
import { toast } from "../../../stores/useToastStore";
import {
  GlobalHotkeyConfig,
  GlobalHotkeyEntryStatus,
  GlobalHotkeyProbeResult,
  HotkeyConfig,
  ThemeMode,
} from "../../../types/settings";
import { useModalEntered } from "../UnifiedStageModal";
import { QuartzSelect, QuartzSelectOption } from "../../common/QuartzSelect";
import { QuartzSwitch } from "../../common/QuartzSwitch";
import { QuartzTooltip } from "../../common/QuartzTooltip";
import { TranslationKey, useTranslation } from "../../../i18n";
import {
  formatKeyboardEventToCombo,
  formatLiveModifiers,
  getReservedGlobalHotkeyWarning,
  isValidGlobalHotkey,
  setHotkeyRecordingActive,
} from "../../../utils/hotkeyUtils";

const HOTKEY_LIST: Array<{ key: keyof HotkeyConfig; labelKey: TranslationKey }> = [
  { key: "playPause", labelKey: "settings.ui.hotkeys.playPause" },
  { key: "previous", labelKey: "settings.ui.hotkeys.previous" },
  { key: "next", labelKey: "settings.ui.hotkeys.next" },
  { key: "volumeUp", labelKey: "settings.ui.hotkeys.volumeUp" },
  { key: "volumeDown", labelKey: "settings.ui.hotkeys.volumeDown" },
  { key: "toggleMute", labelKey: "settings.ui.hotkeys.toggleMute" },
  { key: "abRepeat", labelKey: "settings.ui.hotkeys.abRepeat" },
];

const GLOBAL_HOTKEY_LIST: Array<{ key: keyof GlobalHotkeyConfig; labelKey: TranslationKey }> = [
  { key: "playPause", labelKey: "settings.ui.hotkeys.playPause" },
  { key: "previous", labelKey: "settings.ui.hotkeys.previous" },
  { key: "next", labelKey: "settings.ui.hotkeys.next" },
  { key: "volumeUp", labelKey: "settings.ui.hotkeys.volumeUp" },
  { key: "volumeDown", labelKey: "settings.ui.hotkeys.volumeDown" },
  { key: "toggleMute", labelKey: "settings.ui.hotkeys.toggleMute" },
  { key: "abRepeat", labelKey: "settings.ui.hotkeys.abRepeat" },
  { key: "toggleLyric", labelKey: "settings.ui.hotkeys.toggleLyric" },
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

const THEME_MODE_OPTIONS: Array<{ id: ThemeMode; labelKey: TranslationKey }> = [
  { id: "system", labelKey: "settings.ui.themeSystem" },
  { id: "light", labelKey: "settings.ui.themeLight" },
  { id: "dark", labelKey: "settings.ui.themeDark" },
];

export const UiSettingsTab: React.FC = () => {
  const {
    gaussianBokehBackground,
    themeMode,
    language,
    hotkeys,
    globalHotkeysEnabled,
    globalHotkeys,
    globalHotkeyStatuses,
    setGaussianBokehBackground,
    setThemeMode,
    setLanguage,
    updateHotkey,
    resetHotkeys,
    setGlobalHotkeysEnabled,
    updateGlobalHotkey,
    resetGlobalHotkeys,
    refreshGlobalHotkeyStatus,
    applyGlobalHotkeyStatuses,
  } = useSettingsStore();

  const isModalEntered = useModalEntered();
  const isPresent = useIsPresent();
  const { t, locales, formatBackendMessage } = useTranslation();

  const languageSelectOptions = useMemo<QuartzSelectOption[]>(() => {
    return [
      {
        value: "system",
        label: t("settings.ui.languageSystem"),
        dividerAfter: true,
      },
      ...locales.map((item) => ({
        value: item.code,
        label: item.nativeName,
      })),
    ];
  }, [locales, t]);

  const [recordingTarget, setRecordingTarget] = useState<RecordingHotkeyTarget>(null);
  const [liveModPreview, setLiveModPreview] = useState<string>("");

  const recordingTargetRef = useRef(recordingTarget);
  recordingTargetRef.current = recordingTarget;
  const hotkeysRef = useRef(hotkeys);
  hotkeysRef.current = hotkeys;
  const globalHotkeysRef = useRef(globalHotkeys);
  globalHotkeysRef.current = globalHotkeys;

  useEffect(() => {
    refreshGlobalHotkeyStatus();
  }, [refreshGlobalHotkeyStatus]);

  useEffect(() => {
    if (!isPresent) {
      setRecordingTarget(null);
      setLiveModPreview("");
    }
  }, [isPresent]);

  const isRecordingGlobal = recordingTarget?.scope === "global";

  // 录制全局热键期间挂起后端 RegisterHotKey，避免已有热键拦截新键组合
  useEffect(() => {
    if (!isRecordingGlobal) return;
    invoke("set_global_hotkeys_suspended", { suspended: true }).catch(() => {});
    return () => {
      invoke<GlobalHotkeyEntryStatus[]>("set_global_hotkeys_suspended", { suspended: false })
        .then(applyGlobalHotkeyStatuses)
        .catch(() => {});
    };
  }, [isRecordingGlobal, applyGlobalHotkeyStatuses]);

  const recordingTargetKey = recordingTarget
    ? `${recordingTarget.scope}:${recordingTarget.key}`
    : "";

  useEffect(() => {
    if (!recordingTargetKey) {
      setLiveModPreview("");
      return;
    }

    setHotkeyRecordingActive(true);

    const modifierCodes = new Set([
      "ControlLeft",
      "ControlRight",
      "ShiftLeft",
      "ShiftRight",
      "AltLeft",
      "AltRight",
      "MetaLeft",
      "MetaRight",
    ]);
    const nonMetaModifierCodes = new Set([
      "ControlLeft",
      "ControlRight",
      "ShiftLeft",
      "ShiftRight",
      "AltLeft",
      "AltRight",
    ]);

    const pressedCodes = new Set<string>();
    let awaitingKeyRelease = false;
    let isProcessing = false;

    const rejectCurrentInput = (message: string) => {
      setLiveModPreview("");
      toast.error(message);
      // 报错后暂停接收键盘输入，直到当前按下的按键全部松开再开启新一轮录制与检测
      if (pressedCodes.size > 0) {
        awaitingKeyRelease = true;
      }
    };

    const handleRecordKeyDown = async (e: KeyboardEvent) => {
      const target = recordingTargetRef.current;
      if (!target || e.isComposing) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      if (e.code) {
        pressedCodes.add(e.code);
      }

      if (e.key === "Escape") {
        if (e.repeat) return;
        setLiveModPreview("");
        setRecordingTarget(null);
        return;
      }

      if (isProcessing || awaitingKeyRelease || e.repeat) {
        return;
      }

      if (e.key === "Backspace" || e.key === "Delete") {
        isProcessing = true;
        setLiveModPreview("");
        try {
          if (target.scope === "global") {
            await invoke("set_global_hotkeys_suspended", { suspended: false }).catch(() => {});
            await updateGlobalHotkey(target.key, "");
            toast.info(t("settings.ui.toastGlobalCleared"));
          } else {
            const defaultKey = DEFAULT_SETTINGS.hotkeys[target.key];
            updateHotkey(target.key, defaultKey);
            toast.info(t("settings.ui.toastWindowReset"));
          }
          setRecordingTarget(null);
        } finally {
          isProcessing = false;
        }
        return;
      }

      if (e.metaKey || e.code === "MetaLeft" || e.code === "MetaRight") {
        rejectCurrentInput(t("settings.ui.errWinKeyUnsupported"));
        return;
      }

      if (nonMetaModifierCodes.has(e.code)) {
        setLiveModPreview(formatLiveModifiers(e));
        return;
      }

      const combo = formatKeyboardEventToCombo(e);
      setLiveModPreview("");
      if (!combo) {
        rejectCurrentInput(t("settings.ui.errKeyUnsupported"));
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
          rejectCurrentInput(t("settings.ui.errWindowDuplicate", { label: t(conflictItem.labelKey) }));
          return;
        }
        updateHotkey(target.key, combo);
        setRecordingTarget(null);
        return;
      }

      if (!isValidGlobalHotkey(combo)) {
        rejectCurrentInput(t("settings.ui.errGlobalNeedModifier"));
        return;
      }

      const reservedWarning = getReservedGlobalHotkeyWarning(combo);
      if (reservedWarning) {
        rejectCurrentInput(reservedWarning);
        return;
      }

      const currentGlobalHotkeys = globalHotkeysRef.current;
      const conflictGlobal = GLOBAL_HOTKEY_LIST.find(
        (item) =>
          item.key !== target.key &&
          (currentGlobalHotkeys[item.key] || "").trim().toLowerCase() === combo.toLowerCase()
      );
      if (conflictGlobal) {
        rejectCurrentInput(t("settings.ui.errGlobalDuplicate", { label: t(conflictGlobal.labelKey) }));
        return;
      }

      isProcessing = true;
      try {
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
            rejectCurrentInput(
              probe.reason
                ? formatBackendMessage(probe.reason)
                : t("settings.ui.errGlobalOccupied", { combo })
            );
            return;
          }
        } catch {
          // 非 Tauri 环境回退至保存流程校验
        }

        await invoke("set_global_hotkeys_suspended", { suspended: false }).catch(() => {});
        const statuses = await updateGlobalHotkey(target.key, combo);
        const entryStatus = statuses.find((s) => s.action === target.key);
        if (entryStatus?.conflict) {
          toast.error(
            entryStatus.error
              ? formatBackendMessage(entryStatus.error, "settings.ui.errGlobalConflictFallback")
              : t("settings.ui.errGlobalConflictFallback")
          );
        }
        setRecordingTarget(null);
      } finally {
        isProcessing = false;
      }
    };

    const handleRecordKeyUp = (e: KeyboardEvent) => {
      if (e.code) {
        pressedCodes.delete(e.code);
      }
      const hasAnyModifier = e.ctrlKey || e.altKey || e.shiftKey || e.metaKey;
      if (!hasAnyModifier) {
        for (const code of modifierCodes) {
          pressedCodes.delete(code);
        }
      }

      if (!recordingTargetRef.current) return;

      if (awaitingKeyRelease) {
        if (pressedCodes.size === 0 && !hasAnyModifier) {
          awaitingKeyRelease = false;
        }
        return;
      }

      setLiveModPreview(formatLiveModifiers(e));
    };

    const handleWindowBlur = () => {
      pressedCodes.clear();
      awaitingKeyRelease = false;
      setLiveModPreview("");
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (!recordingTargetRef.current) return;
      // 主键点击任意可编程快捷键行时交由按钮 onClick 处理，避免提前清空导致同点击误重入或破坏切换逻辑
      if (
        e.button === 0 &&
        e.target instanceof Element &&
        e.target.closest("[data-hotkey-record-row]")
      ) {
        return;
      }
      pressedCodes.clear();
      awaitingKeyRelease = false;
      setLiveModPreview("");
      setRecordingTarget(null);
    };

    window.addEventListener("keydown", handleRecordKeyDown, { capture: true });
    window.addEventListener("keyup", handleRecordKeyUp, { capture: true });
    window.addEventListener("pointerdown", handlePointerDown, { capture: true });
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleRecordKeyDown, { capture: true });
      window.removeEventListener("keyup", handleRecordKeyUp, { capture: true });
      window.removeEventListener("pointerdown", handlePointerDown, { capture: true });
      window.removeEventListener("blur", handleWindowBlur);
      setHotkeyRecordingActive(false);
    };
  }, [recordingTargetKey, updateHotkey, updateGlobalHotkey, applyGlobalHotkeyStatuses, t, formatBackendMessage]);

  const handleResetWindowHotkeys = () => {
    setRecordingTarget(null);
    setLiveModPreview("");
    resetHotkeys();
    toast.info(t("settings.ui.toastWindowResetAll"));
  };

  const handleResetGlobalHotkeys = async () => {
    const wasRecordingGlobal = recordingTargetRef.current?.scope === "global";
    setRecordingTarget(null);
    setLiveModPreview("");
    if (wasRecordingGlobal) {
      await invoke("set_global_hotkeys_suspended", { suspended: false }).catch(() => {});
    }
    const statuses = await resetGlobalHotkeys();
    if (!globalHotkeysEnabled) {
      toast.info(t("settings.ui.toastGlobalResetAll"));
      return;
    }
    const conflicts = GLOBAL_HOTKEY_LIST.filter((item) => {
      const st = statuses.find((s) => s.action === item.key);
      return Boolean(st?.conflict);
    });
    if (conflicts.length > 0) {
      toast.error(
        t("settings.ui.toastGlobalResetAllWithConflicts", {
          count: conflicts.length,
          labels: conflicts.map((c) => t(c.labelKey)).join(t("settings.ui.listSeparator")),
        })
      );
    } else {
      toast.info(t("settings.ui.toastGlobalResetAll"));
    }
  };

  return (
    <div key="tab-ui" className="flex flex-col gap-5 pb-4">
      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {t("settings.ui.appearanceHeading")}
        </h4>

        <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
          <div className="p-3.5 flex items-center justify-between gap-4">
            <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] min-w-0 truncate">
              {t("settings.ui.languageTitle")}
            </span>
            <QuartzSelect
              value={language}
              options={languageSelectOptions}
              onChange={setLanguage}
              ariaLabel={t("settings.ui.languageTitle")}
              className="shrink-0"
            />
          </div>

          <div className="p-3.5 flex items-center justify-between gap-4">
            <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] min-w-0 truncate">
              {t("settings.ui.themeTitle")}
            </span>
            <div className="quartz-segmented-track inline-flex items-center p-0.5 rounded-[10px] shrink-0">
              {THEME_MODE_OPTIONS.map((option) => {
                const isActive = themeMode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setThemeMode(option.id)}
                    className={`relative px-2.5 h-[24px] rounded-lg text-[11px] flex items-center justify-center transition-colors select-none whitespace-nowrap ${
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
                    <span className="relative z-10">{t(option.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="p-3.5 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                {t("settings.ui.bokehTitle")}
              </span>
              <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5">
                {t("settings.ui.bokehDesc")}
              </p>
            </div>
            <div className="shrink-0">
              <QuartzSwitch
                checked={gaussianBokehBackground}
                onChange={setGaussianBokehBackground}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("settings.ui.windowHotkeysHeading")}
            </h4>
            <p className="text-xs text-slate-500 dark:text-[#94A3B8] mt-0.5">
              {t("settings.ui.windowHotkeysDesc")}
            </p>
          </div>
          <button
            type="button"
            onClick={handleResetWindowHotkeys}
            className="group quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0 whitespace-nowrap"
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
            <span>{t("common.resetDefault")}</span>
          </button>
        </div>
        <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
          {HOTKEY_LIST.map((item) => {
            const rawKey = hotkeys[item.key] || "";
            const parts = rawKey.split("+").map((s) => s.trim()).filter(Boolean);
            const isRecording =
              recordingTarget?.scope === "window" && recordingTarget.key === item.key;

            return (
              <button
                key={item.key}
                type="button"
                data-hotkey-record-row="true"
                onClick={() => {
                  setLiveModPreview("");
                  setRecordingTarget(
                    isRecording ? null : { scope: "window", key: item.key }
                  );
                }}
                className="quartz-hover-surface w-full min-h-[40px] px-4 py-2 flex items-center justify-between gap-3 text-xs text-left focus:outline-none"
              >
                <span className="relative z-10 text-slate-700 dark:text-[#E2E8F0] font-medium select-none min-w-0 truncate">
                  {t(item.labelKey)}
                </span>

                <div className="relative z-10 flex items-center gap-1.5 shrink-0 max-w-[65%] select-none">
                  {isRecording ? (
                    <span
                      style={{ color: "var(--ambient-accent, #D97706)" }}
                      className="text-[11px] font-medium truncate"
                    >
                      {liveModPreview
                        ? `${liveModPreview} + ...`
                        : t("settings.ui.recordWindowHint")}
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
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("settings.ui.globalHotkeysHeading")}
            </h4>
            <p className="text-xs text-slate-500 dark:text-[#94A3B8] mt-0.5">
              {t("settings.ui.globalHotkeysDesc")}
            </p>
          </div>
          <button
            type="button"
            onClick={handleResetGlobalHotkeys}
            className="group quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0 whitespace-nowrap"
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
            <span>{t("common.resetDefault")}</span>
          </button>
        </div>

        <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
          <div className="p-3.5 flex items-center justify-between gap-4">
            <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] min-w-0 truncate">
              {t("settings.ui.enableGlobalHotkeys")}
            </span>
            <div className="shrink-0">
              <QuartzSwitch
                checked={globalHotkeysEnabled}
                onChange={async (next) => {
                  const wasRecordingGlobal = recordingTargetRef.current?.scope === "global";
                  setRecordingTarget(null);
                  setLiveModPreview("");
                  if (wasRecordingGlobal) {
                    await invoke("set_global_hotkeys_suspended", { suspended: false }).catch(() => {});
                  }
                  const statuses = await setGlobalHotkeysEnabled(next);
                  if (next) {
                    const conflicts = GLOBAL_HOTKEY_LIST.filter((item) => {
                      const combo = (globalHotkeys[item.key] || "").trim();
                      const st = statuses.find((s) => s.action === item.key);
                      return Boolean(combo && st?.conflict);
                    });
                    if (conflicts.length > 0) {
                      toast.error(
                        t("settings.ui.toastGlobalEnabledWithConflicts", {
                          count: conflicts.length,
                          labels: conflicts
                            .map((c) => t(c.labelKey))
                            .join(t("settings.ui.listSeparator")),
                        })
                      );
                    } else {
                      toast.success(t("settings.ui.toastGlobalEnabled"));
                    }
                  }
                }}
              />
            </div>
          </div>

          {GLOBAL_HOTKEY_LIST.map((item) => {
            const rawKey = globalHotkeys[item.key] || "";
            const parts = rawKey.split("+").map((s) => s.trim()).filter(Boolean);
            const isRecording =
              recordingTarget?.scope === "global" && recordingTarget.key === item.key;
            const entryStatus = globalHotkeyStatuses.find(
              (s) => s.action === item.key
            );
            const hasConflict =
              globalHotkeysEnabled && Boolean(rawKey) && Boolean(entryStatus?.conflict);
            const localizedEntryError = entryStatus?.error
              ? formatBackendMessage(entryStatus.error, "settings.ui.conflictDefaultTip")
              : t("settings.ui.conflictDefaultTip");
            const conflictBadgeText =
              entryStatus?.error?.startsWith("i18n:hotkeyDuplicate") ||
              entryStatus?.error?.includes("软件") ||
              entryStatus?.error?.includes("重复")
                ? t("settings.ui.conflictBadgeDuplicate")
                : t("settings.ui.conflictBadgeSystem");

            return (
              <button
                key={item.key}
                type="button"
                data-hotkey-record-row="true"
                onClick={() => {
                  setLiveModPreview("");
                  setRecordingTarget(
                    isRecording ? null : { scope: "global", key: item.key }
                  );
                }}
                className={`quartz-hover-surface w-full min-h-[40px] px-4 py-2 flex items-center justify-between gap-3 text-xs text-left focus:outline-none ${
                  globalHotkeysEnabled ? "" : "opacity-60"
                }`}
              >
                <span className="relative z-10 text-slate-700 dark:text-[#E2E8F0] font-medium select-none min-w-0 truncate">
                  {t(item.labelKey)}
                </span>

                <div className="relative z-10 flex items-center gap-2 shrink-0 max-w-[68%] select-none">
                  {hasConflict && !isRecording && (
                    <QuartzTooltip
                      content={localizedEntryError}
                      placement="top"
                    >
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10.5px] font-semibold bg-red-500/10 dark:bg-red-500/15 text-red-600 dark:text-red-400 border border-red-500/20 dark:border-red-500/25 whitespace-nowrap">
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
                      style={{ color: "var(--ambient-accent, #D97706)" }}
                      className="text-[11px] font-medium truncate"
                    >
                      {liveModPreview
                        ? `${liveModPreview} + ...`
                        : t("settings.ui.recordGlobalHint")}
                    </span>
                  ) : parts.length === 0 ? (
                    <span className="text-[11px] text-slate-400 dark:text-[#64748B] font-normal">
                      {t("settings.ui.unbound")}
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
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
