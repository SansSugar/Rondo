import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { EqPreset } from "../types/audio";
import { EqConfig } from "../types/settings";

export const EQ_FREQUENCIES_LABELS = [
  "31Hz",
  "62Hz",
  "125Hz",
  "250Hz",
  "500Hz",
  "1kHz",
  "2kHz",
  "4kHz",
  "8kHz",
  "16kHz",
];

export const PRESET_GAINS: Record<EqPreset, number[]> = {
  Flat: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
  Electronic: [4.5, 4.0, 2.0, 0.0, -1.5, 0.5, 2.0, 3.5, 4.0, 3.0],
  Pop: [1.5, 2.5, 2.5, 1.0, -0.5, 0.5, 2.0, 3.0, 2.5, 1.5],
  Rock: [4.0, 3.5, 2.0, -0.5, -1.5, 0.0, 2.0, 3.5, 4.0, 2.5],
  Classical: [2.5, 2.0, 1.5, 0.5, -0.5, -0.5, 0.5, 2.0, 3.0, 2.5],
  Vocal: [-2.0, -1.5, -0.5, 1.5, 3.0, 4.0, 3.0, 1.5, 0.0, -1.5],
  DeepBass: [6.0, 5.5, 4.0, 2.0, 0.5, -0.5, -1.0, -1.0, -0.5, 0.0],
};

const isBandsMatching = (a: number[], b: number[]): boolean => {
  return a.every((val, idx) => Math.abs(val - b[idx]) < 0.05);
};

const findMatchingPreset = (bands: number[]): EqPreset | null => {
  const keys = Object.keys(PRESET_GAINS) as EqPreset[];
  for (const k of keys) {
    if (isBandsMatching(bands, PRESET_GAINS[k])) {
      return k;
    }
  }
  return null;
};

let eqPersistTimer: ReturnType<typeof setTimeout> | null = null;

function buildEqPayload(
  state: Pick<EqConfig, "enabled" | "preampEnabled" | "replayGainEnabled" | "activePreset" | "bands" | "customBands">
): EqConfig {
  return {
    enabled: state.enabled,
    preampEnabled: state.preampEnabled,
    replayGainEnabled: state.replayGainEnabled,
    activePreset: state.activePreset,
    bands: [...state.bands],
    customBands: [...state.customBands],
  };
}

function scheduleEqPersist(eq: EqConfig, immediate = true) {
  if (eqPersistTimer !== null) {
    clearTimeout(eqPersistTimer);
    eqPersistTimer = null;
  }
  if (immediate) {
    invoke("update_eq_config", { eq }).catch((err) => {
      console.error("Failed to persist EQ config:", err);
    });
    return;
  }
  eqPersistTimer = setTimeout(() => {
    eqPersistTimer = null;
    invoke("update_eq_config", { eq }).catch((err) => {
      console.error("Failed to persist EQ config:", err);
    });
  }, 120);
}

interface EqState {
  enabled: boolean;
  preampEnabled: boolean;
  replayGainEnabled: boolean;
  activePreset: EqPreset | "Custom";
  /** 10 段均衡器增益，单位 dB，范围 [-12.0, +12.0] */
  bands: number[];
  /** 用户自定义 10 段增益快照（dB），供从预设切回 Custom 时恢复 */
  customBands: number[];

  /** 从后端 `./data/config.json` 恢复均衡器与 ReplayGain 配置（纯状态写入） */
  hydrateFromConfig: (eq: EqConfig) => void;
  /** 设置单段增益（钳制在 [-12.0, +12.0] dB，保留 0.1 dB 精度）；若结果与某内置预设偏差均 < 0.05 dB 则自动切至该预设，否则归入 Custom */
  setBand: (index: number, gainDb: number) => Promise<void>;
  /** 批量更新全部 10 段增益并逐段下发后端，同步更新预设匹配状态 */
  setBandsBulk: (bands: number[]) => Promise<void>;
  /** 切换均衡器预设；传入 `"Custom"` 时恢复 `customBands` 并逐段同步至后端 */
  setPreset: (preset: EqPreset | "Custom") => Promise<void>;
  toggleEnabled: () => Promise<void>;
  togglePreamp: () => Promise<void>;
  /** 切换 ReplayGain 响度均衡开关（按曲目内嵌标签动态均衡，无标签曲目保持 0 dB） */
  toggleReplayGain: () => Promise<void>;
  resetToFlat: () => Promise<void>;
}

export const useEqStore = create<EqState>((set, get) => ({
  enabled: true,
  preampEnabled: false,
  replayGainEnabled: false,
  activePreset: "Flat",
  bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  customBands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],

  hydrateFromConfig: (eq) => {
    const validBands =
      Array.isArray(eq.bands) && eq.bands.length === 10
        ? eq.bands.map((g) => Math.max(-12.0, Math.min(12.0, Number.isFinite(g) ? g : 0)))
        : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const validCustom =
      Array.isArray(eq.customBands) && eq.customBands.length === 10
        ? eq.customBands.map((g) => Math.max(-12.0, Math.min(12.0, Number.isFinite(g) ? g : 0)))
        : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const rawPreset = eq.activePreset as string | undefined;
    const normalizedPreset: EqPreset | "Custom" =
      rawPreset === "Acoustic" ? "Electronic" : (eq.activePreset ?? "Flat");
    set({
      enabled: Boolean(eq.enabled),
      preampEnabled: Boolean(eq.preampEnabled),
      replayGainEnabled: Boolean(eq.replayGainEnabled),
      activePreset: normalizedPreset,
      bands: validBands,
      customBands: validCustom,
    });
  },

  setBand: async (index: number, gainDb: number) => {
    const clampedGain = Math.max(-12.0, Math.min(12.0, parseFloat(gainDb.toFixed(1))));
    const newBands = [...get().bands];
    newBands[index] = clampedGain;

    const matched = findMatchingPreset(newBands);
    if (matched) {
      set({ bands: newBands, activePreset: matched });
    } else {
      set({ bands: newBands, customBands: newBands, activePreset: "Custom" });
    }

    try {
      await invoke("set_eq_band", { bandIdx: index, gainDb: clampedGain });
    } catch (err) {
      console.error("Failed to set EQ band:", err);
    }

    scheduleEqPersist(buildEqPayload(get()), false);
  },

  setBandsBulk: async (bands: number[]) => {
    const clamped = bands.map((g) => Math.max(-12.0, Math.min(12.0, parseFloat(g.toFixed(1)))));
    const matched = findMatchingPreset(clamped);
    if (matched) {
      set({ bands: clamped, activePreset: matched });
    } else {
      set({ bands: clamped, customBands: clamped, activePreset: "Custom" });
    }

    for (let i = 0; i < clamped.length; i++) {
      try {
        await invoke("set_eq_band", { bandIdx: i, gainDb: clamped[i] });
      } catch (err) {
        console.error("Failed to set EQ band in bulk:", err);
      }
    }

    scheduleEqPersist(buildEqPayload(get()), true);
  },

  setPreset: async (preset: EqPreset | "Custom") => {
    if (preset === "Custom") {
      const custom = get().customBands;
      set({ bands: [...custom], activePreset: "Custom" });
      for (let i = 0; i < custom.length; i++) {
        try {
          await invoke("set_eq_band", { bandIdx: i, gainDb: custom[i] });
        } catch (err) {
          console.error("Failed to restore custom EQ band:", err);
        }
      }
      scheduleEqPersist(buildEqPayload(get()), true);
      return;
    }

    const gains = PRESET_GAINS[preset] || PRESET_GAINS.Flat;
    set({ bands: [...gains], activePreset: preset });

    try {
      await invoke("set_eq_preset", { preset });
    } catch (err) {
      console.error("Failed to set EQ preset:", err);
    }

    scheduleEqPersist(buildEqPayload(get()), true);
  },

  toggleEnabled: async () => {
    const next = !get().enabled;
    set({ enabled: next });

    try {
      await invoke("set_eq_enabled", { enabled: next });
    } catch (err) {
      console.error("Failed to toggle EQ enabled:", err);
    }

    scheduleEqPersist(buildEqPayload(get()), true);
  },

  togglePreamp: async () => {
    const next = !get().preampEnabled;
    set({ preampEnabled: next });

    try {
      await invoke("set_eq_preamp_enabled", { enabled: next });
    } catch (err) {
      console.error("Failed to toggle EQ preamp:", err);
    }

    scheduleEqPersist(buildEqPayload(get()), true);
  },

  toggleReplayGain: async () => {
    const next = !get().replayGainEnabled;
    set({ replayGainEnabled: next });

    try {
      await invoke("set_replay_gain", { enabled: next });
    } catch (err) {
      console.error("Failed to toggle ReplayGain:", err);
    }

    scheduleEqPersist(buildEqPayload(get()), true);
  },

  resetToFlat: async () => {
    const flat = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    set({ bands: flat, customBands: flat, activePreset: "Flat" });

    try {
      await invoke("set_eq_preset", { preset: "Flat" });
    } catch (err) {
      console.error("Failed to reset EQ to Flat:", err);
    }

    scheduleEqPersist(buildEqPayload(get()), true);
  },
}));
