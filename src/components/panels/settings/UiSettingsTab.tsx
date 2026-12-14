import React, { useMemo } from "react";
import { motion, useIsPresent } from "framer-motion";
import { useSettingsStore } from "../../../stores/useSettingsStore";
import { ThemeMode } from "../../../types/settings";
import { useModalEntered } from "../UnifiedStageModal";
import { QuartzSelect, QuartzSelectOption } from "../../common/QuartzSelect";
import { QuartzSwitch } from "../../common/QuartzSwitch";
import { QuartzTooltip } from "../../common/QuartzTooltip";
import { TranslationKey, useTranslation } from "../../../i18n";
import { HotkeyKeyCap } from "./ui/HotkeyKeyCap";
import {
  GLOBAL_HOTKEY_LIST,
  HOTKEY_LIST,
  useHotkeyRecorder,
} from "./ui/useHotkeyRecorder";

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

  const {
    recordingTarget,
    liveModPreview,
    toggleRecordingTarget,
    handleResetWindowHotkeys,
    handleResetGlobalHotkeys,
    handleToggleGlobalHotkeysEnabled,
  } = useHotkeyRecorder({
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
  });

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
            const parts = rawKey
              .split("+")
              .map((s) => s.trim())
              .filter(Boolean);
            const isRecording =
              recordingTarget?.scope === "window" && recordingTarget.key === item.key;

            return (
              <button
                key={item.key}
                type="button"
                data-hotkey-record-row="true"
                onClick={() => toggleRecordingTarget({ scope: "window", key: item.key })}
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
                        <HotkeyKeyCap keyName={p} />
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
                onChange={handleToggleGlobalHotkeysEnabled}
              />
            </div>
          </div>

          {GLOBAL_HOTKEY_LIST.map((item) => {
            const rawKey = globalHotkeys[item.key] || "";
            const parts = rawKey
              .split("+")
              .map((s) => s.trim())
              .filter(Boolean);
            const isRecording =
              recordingTarget?.scope === "global" && recordingTarget.key === item.key;
            const entryStatus = globalHotkeyStatuses.find((s) => s.action === item.key);
            const hasConflict =
              globalHotkeysEnabled && Boolean(rawKey) && Boolean(entryStatus?.conflict);
            const localizedEntryError = entryStatus?.error
              ? formatBackendMessage(entryStatus.error, "settings.ui.conflictDefaultTip")
              : t("settings.ui.conflictDefaultTip");
            const conflictBadgeText = entryStatus?.error?.startsWith("i18n:hotkeyDuplicate")
              ? t("settings.ui.conflictBadgeDuplicate")
              : t("settings.ui.conflictBadgeSystem");

            return (
              <button
                key={item.key}
                type="button"
                data-hotkey-record-row="true"
                onClick={() => toggleRecordingTarget({ scope: "global", key: item.key })}
                className={`quartz-hover-surface w-full min-h-[40px] px-4 py-2 flex items-center justify-between gap-3 text-xs text-left focus:outline-none ${
                  globalHotkeysEnabled ? "" : "opacity-60"
                }`}
              >
                <span className="relative z-10 text-slate-700 dark:text-[#E2E8F0] font-medium select-none min-w-0 truncate">
                  {t(item.labelKey)}
                </span>

                <div className="relative z-10 flex items-center gap-2 shrink-0 max-w-[68%] select-none">
                  {hasConflict && !isRecording && (
                    <QuartzTooltip content={localizedEntryError} placement="top">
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
                          <HotkeyKeyCap keyName={p} />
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
