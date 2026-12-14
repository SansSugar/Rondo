import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { DEFAULT_SETTINGS } from "../../../../stores/useSettingsStore";
import { toast } from "../../../../stores/useToastStore";
import {
  GlobalHotkeyConfig,
  GlobalHotkeyEntryStatus,
  GlobalHotkeyProbeResult,
  HotkeyConfig,
} from "../../../../types/settings";
import { TranslationKey, useTranslation } from "../../../../i18n";
import {
  formatKeyboardEventToCombo,
  formatLiveModifiers,
  getReservedGlobalHotkeyWarning,
  isValidGlobalHotkey,
  setHotkeyRecordingActive,
} from "../../../../utils/hotkeyUtils";

export const HOTKEY_LIST: Array<{ key: keyof HotkeyConfig; labelKey: TranslationKey }> = [
  { key: "playPause", labelKey: "settings.ui.hotkeys.playPause" },
  { key: "previous", labelKey: "settings.ui.hotkeys.previous" },
  { key: "next", labelKey: "settings.ui.hotkeys.next" },
  { key: "volumeUp", labelKey: "settings.ui.hotkeys.volumeUp" },
  { key: "volumeDown", labelKey: "settings.ui.hotkeys.volumeDown" },
  { key: "toggleMute", labelKey: "settings.ui.hotkeys.toggleMute" },
  { key: "abRepeat", labelKey: "settings.ui.hotkeys.abRepeat" },
];

export const GLOBAL_HOTKEY_LIST: Array<{ key: keyof GlobalHotkeyConfig; labelKey: TranslationKey }> = [
  { key: "playPause", labelKey: "settings.ui.hotkeys.playPause" },
  { key: "previous", labelKey: "settings.ui.hotkeys.previous" },
  { key: "next", labelKey: "settings.ui.hotkeys.next" },
  { key: "volumeUp", labelKey: "settings.ui.hotkeys.volumeUp" },
  { key: "volumeDown", labelKey: "settings.ui.hotkeys.volumeDown" },
  { key: "toggleMute", labelKey: "settings.ui.hotkeys.toggleMute" },
  { key: "abRepeat", labelKey: "settings.ui.hotkeys.abRepeat" },
  { key: "toggleLyric", labelKey: "settings.ui.hotkeys.toggleLyric" },
];

export type RecordingHotkeyTarget =
  | { scope: "window"; key: keyof HotkeyConfig }
  | { scope: "global"; key: keyof GlobalHotkeyConfig }
  | null;

export interface UseHotkeyRecorderParams {
  isPresent: boolean;
  hotkeys: HotkeyConfig;
  globalHotkeysEnabled: boolean;
  globalHotkeys: GlobalHotkeyConfig;
  updateHotkey: (action: keyof HotkeyConfig, key: string) => void;
  resetHotkeys: () => void;
  setGlobalHotkeysEnabled: (enabled: boolean) => Promise<GlobalHotkeyEntryStatus[]>;
  updateGlobalHotkey: (
    action: keyof GlobalHotkeyConfig,
    combo: string
  ) => Promise<GlobalHotkeyEntryStatus[]>;
  resetGlobalHotkeys: () => Promise<GlobalHotkeyEntryStatus[]>;
  refreshGlobalHotkeyStatus: () => Promise<void>;
  applyGlobalHotkeyStatuses: (statuses: GlobalHotkeyEntryStatus[]) => void;
}

/**
 * 窗口快捷键与系统全局热键录制 Hook：
 * 管理录制态生命周期、后端 RegisterHotKey 挂起与可用性探针、冲突校验及重置动作。
 */
export function useHotkeyRecorder({
  isPresent,
  hotkeys,
  globalHotkeysEnabled,
  globalHotkeys,
  updateHotkey,
  resetHotkeys,
  setGlobalHotkeysEnabled,
  updateGlobalHotkey,
  resetGlobalHotkeys,
  refreshGlobalHotkeyStatus,
  applyGlobalHotkeyStatuses,
}: UseHotkeyRecorderParams) {
  const { t, formatBackendMessage } = useTranslation();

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
          rejectCurrentInput(
            t("settings.ui.errWindowDuplicate", { label: t(conflictItem.labelKey) })
          );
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
        rejectCurrentInput(
          t("settings.ui.errGlobalDuplicate", { label: t(conflictGlobal.labelKey) })
        );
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
      // 主键点击任意可编程快捷键行时交由按钮 onClick 处理，避免提前清空导致同点击误重入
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
  }, [
    recordingTargetKey,
    updateHotkey,
    updateGlobalHotkey,
    applyGlobalHotkeyStatuses,
    t,
    formatBackendMessage,
  ]);

  const toggleRecordingTarget = (next: NonNullable<RecordingHotkeyTarget>) => {
    setLiveModPreview("");
    setRecordingTarget((prev) =>
      prev && prev.scope === next.scope && prev.key === next.key ? null : next
    );
  };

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

  const handleToggleGlobalHotkeysEnabled = async (next: boolean) => {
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
            labels: conflicts.map((c) => t(c.labelKey)).join(t("settings.ui.listSeparator")),
          })
        );
      } else {
        toast.success(t("settings.ui.toastGlobalEnabled"));
      }
    }
  };

  return {
    recordingTarget,
    liveModPreview,
    toggleRecordingTarget,
    handleResetWindowHotkeys,
    handleResetGlobalHotkeys,
    handleToggleGlobalHotkeysEnabled,
  };
}
