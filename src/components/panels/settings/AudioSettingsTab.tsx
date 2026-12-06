import React, { useEffect, useMemo, useState } from "react";
import { useSettingsStore } from "../../../stores/useSettingsStore";
import { toast } from "../../../stores/useToastStore";
import { AudioBackendType } from "../../../types/settings";
import { QuartzSlider } from "../../common/QuartzSlider";
import { QuartzSwitch } from "../../common/QuartzSwitch";
import { useResolvedTheme } from "../../../utils/theme";
import { useTranslation } from "../../../i18n";

export const AudioSettingsTab: React.FC = () => {
  const {
    audioBackend,
    audioDeviceId,
    audioDevices,
    isLoadingAudioDevices,
    bufferLatencyMs,
    gaplessPlayback,
    fetchAudioDevices,
    setAudioBackend,
    setAudioDevice,
    setBufferLatency,
    setGaplessPlayback,
  } = useSettingsStore();

  const isDark = useResolvedTheme() === "dark";
  const { t } = useTranslation();
  const [isSwitchingAudioOutput, setIsSwitchingAudioOutput] = useState(false);

  useEffect(() => {
    fetchAudioDevices();
  }, [fetchAudioDevices]);

  const defaultAudioDevice = useMemo(
    () => audioDevices.find((d) => d.isDefault) ?? null,
    [audioDevices]
  );

  const handleSelectAudioBackend = async (backend: AudioBackendType, label: string) => {
    if (isSwitchingAudioOutput) return;
    setIsSwitchingAudioOutput(true);
    try {
      const status = await setAudioBackend(backend);
      if (status?.exclusiveFallback) {
        toast.error(t("settings.audio.toastExclusiveFallback"));
      } else if (status?.deviceFallback) {
        toast.info(t("settings.audio.toastBackendDeviceFallback", { label }));
      } else {
        toast.success(t("settings.audio.toastBackendSwitched", { label }));
      }
    } catch {
      toast.error(t("settings.audio.toastBackendFailed"));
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
        toast.error(t("settings.audio.toastDeviceFallback"));
      } else if (status?.exclusiveFallback) {
        toast.info(t("settings.audio.toastDeviceExclusiveFallback"));
      } else {
        toast.success(
          deviceId
            ? t("settings.audio.toastDeviceSwitched", { label })
            : t("settings.audio.toastDeviceFollowSystem")
        );
      }
    } catch {
      toast.error(t("settings.audio.toastDeviceFailed"));
    } finally {
      setIsSwitchingAudioOutput(false);
    }
  };

  const handleRefreshAudioDevices = async () => {
    const list = await fetchAudioDevices();
    toast.info(
      list.length > 0
        ? t("settings.audio.toastDevicesRefreshed", { count: list.length })
        : t("settings.audio.toastNoDevices")
    );
  };

  return (
    <div key="tab-audio" className="flex flex-col gap-5 pb-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-4">
          <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
            {t("settings.audio.deviceHeading")}
          </h4>
          <button
            type="button"
            onClick={handleRefreshAudioDevices}
            disabled={isLoadingAudioDevices || isSwitchingAudioOutput}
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
            <span>{t("settings.audio.refreshDevices")}</span>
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
            onClick={() => handleSelectAudioDevice(null, t("settings.audio.followSystemDevice"))}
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
                  {t("settings.audio.followSystemDevice")}
                </span>
                {defaultAudioDevice && (
                  <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 truncate leading-tight">
                    {t("settings.audio.currentDefaultDevice", { name: defaultAudioDevice.name })}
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
                        {t("settings.audio.systemDefaultBadge")}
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
          {t("settings.audio.driverHeading")}
        </h4>

        <div className="grid grid-cols-2 gap-2.5">
          {(
            [
              {
                id: "WASAPI_Shared",
                label: t("settings.audio.drivers.WASAPI_Shared.label"),
                desc: t("settings.audio.drivers.WASAPI_Shared.desc"),
              },
              {
                id: "WASAPI_Exclusive",
                label: t("settings.audio.drivers.WASAPI_Exclusive.label"),
                desc: t("settings.audio.drivers.WASAPI_Exclusive.desc"),
              },
              {
                id: "DirectSound",
                label: t("settings.audio.drivers.DirectSound.label"),
                desc: t("settings.audio.drivers.DirectSound.desc"),
              },
              {
                id: "WinMM",
                label: t("settings.audio.drivers.WinMM.label"),
                desc: t("settings.audio.drivers.WinMM.desc"),
              },
            ] as const
          ).map((backend) => {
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
        <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {t("settings.audio.playbackHeading")}
        </h4>

        <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
          <div className="p-3.5 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] truncate">
                  {t("settings.audio.bufferTitle")}
                </span>
                <span className="quartz-badge px-2 py-0.5 text-[11px] font-sans font-semibold text-slate-700 dark:text-[#E2E8F0] shrink-0">
                  {bufferLatencyMs} ms
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setBufferLatency(50);
                  toast.success(t("settings.audio.toastBufferReset"));
                }}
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
              {t("settings.audio.bufferDesc")}
            </p>
          </div>

          <div className="p-3.5 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                {t("settings.audio.gaplessTitle")}
              </span>
              <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5">
                {t("settings.audio.gaplessDesc")}
              </p>
            </div>
            <div className="shrink-0">
              <QuartzSwitch
                checked={gaplessPlayback}
                onChange={setGaplessPlayback}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
