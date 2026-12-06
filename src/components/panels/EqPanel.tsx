import React, { useState } from "react";
import { motion } from "framer-motion";
import { useEqStore, EQ_FREQUENCIES_LABELS } from "../../stores/useEqStore";
import { EqPreset } from "../../types/audio";
import { UnifiedStageModal, useModalEntered } from "./UnifiedStageModal";
import { QuartzSwitch } from "../common/QuartzSwitch";
import { QuartzTooltip } from "../common/QuartzTooltip";
import { useTranslation } from "../../i18n";
import {
  EqCurveCanvas,
  EQ_CANVAS_PADDING_LEFT,
  EQ_CANVAS_PADDING_RIGHT,
} from "./eq/EqCurveCanvas";

interface EqPanelProps {
  isOpen?: boolean;
  headless?: boolean;
  suspended?: boolean;
  onClose: (collapseTarget?: "dock" | "cover") => void;
  openedFromTooltip?: boolean;
  shouldRestoreHoverOnDockExit?: () => boolean;
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
}

const PRESET_LIST: Array<{ id: EqPreset | "Custom"; labelKey: string }> = [
  { id: "Flat", labelKey: "eq.presets.Flat" },
  { id: "Electronic", labelKey: "eq.presets.Electronic" },
  { id: "Pop", labelKey: "eq.presets.Pop" },
  { id: "Rock", labelKey: "eq.presets.Rock" },
  { id: "Classical", labelKey: "eq.presets.Classical" },
  { id: "Vocal", labelKey: "eq.presets.Vocal" },
  { id: "DeepBass", labelKey: "eq.presets.DeepBass" },
  { id: "Custom", labelKey: "eq.presets.Custom" },
];

const EqPresetBar: React.FC<{
  activePreset: EqPreset | "Custom";
  setPreset: (preset: EqPreset | "Custom") => void;
}> = ({ activePreset, setPreset }) => {
  const isModalEntered = useModalEntered();
  const { t } = useTranslation();

  return (
    <div className="px-6 pt-3 pb-1 shrink-0 flex items-center">
      <div className="quartz-segmented-track inline-flex items-center p-1 rounded-full overflow-x-auto max-w-full">
        {PRESET_LIST.map((preset) => {
          const isActive = activePreset === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => setPreset(preset.id)}
              className="relative px-3.5 py-1.5 rounded-full text-xs transition-all duration-150 active:scale-[0.97] flex flex-col items-center justify-center focus:outline-none select-none shrink-0 whitespace-nowrap"
            >
              {isActive && (
                <motion.div
                  layoutId={isModalEntered ? "activeEqPresetPill" : undefined}
                  initial={false}
                  className="absolute inset-0 quartz-active-tile rounded-full z-0 flex flex-col items-center justify-end pb-[3px]"
                  transition={{ type: "spring", stiffness: 460, damping: 32, mass: 0.8 }}
                >
                  <div
                    style={{ background: "var(--ambient-accent, #D97706)" }}
                    className="w-3.5 h-[2px] rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.12)]"
                  />
                </motion.div>
              )}
              <span
                className={`relative z-10 transition-colors duration-150 ${
                  isActive
                    ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                    : "text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9] font-medium"
                }`}
              >
                {t(preset.labelKey)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

/** 10 段均衡器与 ReplayGain 响度均衡配置面板。 */
export const EqPanel: React.FC<EqPanelProps> = ({
  headless = false,
  suspended = false,
  onClose,
  openedFromTooltip,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
}) => {
  const {
    enabled,
    preampEnabled,
    replayGainEnabled,
    activePreset,
    bands,
    setBand,
    setPreset,
    toggleEnabled,
    togglePreamp,
    toggleReplayGain,
    resetToFlat,
  } = useEqStore();

  const { t } = useTranslation();
  const [hoveredBand, setHoveredBand] = useState<number | null>(null);

  const panelBody = (
    <>
      <EqPresetBar activePreset={activePreset} setPreset={setPreset} />

      <div className="flex-1 min-h-0 p-6 flex flex-col items-center justify-center">
        <EqCurveCanvas
          bands={bands}
          enabled={enabled}
          suspended={suspended}
          hoveredBand={hoveredBand}
          onHoveredBandChange={setHoveredBand}
          onBandChange={setBand}
        />

        {/* 频段标签定位公式与 Canvas paddingLeft/paddingRight 保持同步 */}
        <div className="relative w-full h-5 mt-2.5 text-[10.5px] font-sans font-medium tabular-nums text-slate-500 dark:text-[#94A3B8] shrink-0">
          <div className="relative w-full h-full">
            {EQ_FREQUENCIES_LABELS.map((freq, idx) => (
              <span
                key={freq}
                style={{
                  left: `calc(${EQ_CANVAS_PADDING_LEFT}px + (100% - ${EQ_CANVAS_PADDING_LEFT + EQ_CANVAS_PADDING_RIGHT}px) * ${idx / (EQ_FREQUENCIES_LABELS.length - 1)})`,
                }}
                className={`absolute top-0 -translate-x-1/2 whitespace-nowrap transition-colors duration-150 ${
                  hoveredBand === idx ? "text-[#0F172A] dark:text-[#F1F5F9] font-bold" : ""
                }`}
              >
                {freq}
              </span>
            ))}
          </div>
        </div>
      </div>

      <div
        style={{ background: "var(--quartz-sidebar-bg)" }}
        className="h-[52px] py-2.5 px-6 border-t border-slate-900/[0.085] dark:border-white/[0.085] flex items-center justify-between shrink-0"
      >
        <div className="flex items-center gap-4 min-w-0">
          <QuartzSwitch
            checked={enabled}
            onChange={() => toggleEnabled()}
            label={t("eq.enable")}
          />

          <div className="w-[1px] h-4 bg-slate-900/[0.10] dark:bg-white/[0.12] shrink-0" />

          <QuartzSwitch
            checked={replayGainEnabled}
            onChange={() => toggleReplayGain()}
            label={t("eq.replayGain")}
          />

          <div className="w-[1px] h-4 bg-slate-900/[0.10] dark:bg-white/[0.12] shrink-0" />

          <QuartzTooltip content={t("eq.preampTooltip")} placement="right">
            <QuartzSwitch
              checked={preampEnabled}
              onChange={() => togglePreamp()}
              label={t("eq.preamp")}
            />
          </QuartzTooltip>
        </div>

        <button
          type="button"
          onClick={() => resetToFlat()}
          className="group quartz-btn quartz-btn-secondary px-3.5 shrink-0 whitespace-nowrap"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.0"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] transition-colors shrink-0"
          >
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
          <span>{t("eq.resetFlat")}</span>
        </button>
      </div>
    </>
  );

  if (headless) {
    return panelBody;
  }

  return (
    <UnifiedStageModal
      id="eq"
      title={t("eq.title")}
      icon={
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
          <line x1="5" y1="20" x2="5" y2="14.5" /><line x1="5" y1="9.5" x2="5" y2="4" />
          <circle cx="5" cy="12" r="2" />
          <line x1="12" y1="20" x2="12" y2="10.5" /><line x1="12" y1="5.5" x2="12" y2="4" />
          <circle cx="12" cy="8" r="2" />
          <line x1="19" y1="20" x2="19" y2="17.5" /><line x1="19" y1="12.5" x2="19" y2="4" />
          <circle cx="19" cy="15" r="2" />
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
