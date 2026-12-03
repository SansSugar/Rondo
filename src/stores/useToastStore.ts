import { create } from "zustand";

export type ToastType = "success" | "info" | "loading" | "error";

export interface ToastItem {
  id: string;
  type: ToastType;
  message: string;
  durationMs: number;
  createdAt: number;
  /** 短时间连续触发相同类型与文案通知的合并次数 */
  repeatCount: number;
  /** 单调递增脉冲序列号，用于驱动同文案重复触发或原位更新时的视觉反馈 */
  pulseSeq: number;
}

interface ToastStore {
  activeToast: ToastItem | null;
  addToast: (message: string, type?: ToastType, durationMs?: number) => string;
  updateToast: (id: string, message: string, type?: ToastType, durationMs?: number) => void;
  dismissToast: (id: string) => void;
  clearAll: () => void;
}

let toastCounter = 0;
let pulseCounter = 0;
let dismissTimer: number | null = null;

function resolveDefaultDuration(type: ToastType, durationMs?: number): number {
  const defaultDuration = type === "loading" ? 15000 : type === "error" ? 2500 : 1700;
  return durationMs ?? defaultDuration;
}

function clearDismissTimer(): void {
  if (dismissTimer !== null) {
    window.clearTimeout(dismissTimer);
    dismissTimer = null;
  }
}

function scheduleDismiss(id: string, durationMs: number): void {
  clearDismissTimer();
  if (durationMs <= 0) return;
  dismissTimer = window.setTimeout(() => {
    dismissTimer = null;
    useToastStore.getState().dismissToast(id);
  }, durationMs);
}

export const useToastStore = create<ToastStore>((set, get) => ({
  activeToast: null,

  addToast: (message, type = "info", durationMs) => {
    const finalDuration = resolveDefaultDuration(type, durationMs);
    const current = get().activeToast;

    // 连续触发完全相同的非加载态通知：保持单胶囊原位更新，累加重复计数并重置消失倒计时
    if (
      current &&
      type !== "loading" &&
      current.type === type &&
      current.message === message
    ) {
      const nextPulse = ++pulseCounter;
      set({
        activeToast: {
          ...current,
          durationMs: finalDuration,
          createdAt: Date.now(),
          repeatCount: current.repeatCount + 1,
          pulseSeq: nextPulse,
        },
      });
      scheduleDismiss(current.id, finalDuration);
      return current.id;
    }

    const id = `toast-${Date.now()}-${++toastCounter}`;
    const nextPulse = ++pulseCounter;

    set({
      activeToast: {
        id,
        type,
        message,
        durationMs: finalDuration,
        createdAt: Date.now(),
        repeatCount: 1,
        pulseSeq: nextPulse,
      },
    });

    scheduleDismiss(id, finalDuration);
    return id;
  },

  updateToast: (id, message, type = "success", durationMs) => {
    const finalDuration = resolveDefaultDuration(type, durationMs);
    const current = get().activeToast;
    const nextPulse = ++pulseCounter;

    // 若原加载胶囊仍在位，则原位切换为终态；若期间被其他短通知覆盖，仍展示本次异步任务终态结果
    const targetId = current?.id === id ? current.id : id;
    set({
      activeToast: {
        id: targetId,
        type,
        message,
        durationMs: finalDuration,
        createdAt: Date.now(),
        repeatCount: 1,
        pulseSeq: nextPulse,
      },
    });
    scheduleDismiss(targetId, finalDuration);
  },

  dismissToast: (id) => {
    const current = get().activeToast;
    if (!current || current.id !== id) return;
    clearDismissTimer();
    set({ activeToast: null });
  },

  clearAll: () => {
    clearDismissTimer();
    set({ activeToast: null });
  },
}));

/**
 * 全局通知便捷调用入口（默认展示时长：loading 15000ms、error 2500ms、其余 1700ms）。
 */
export const toast = Object.assign(
  (message: string, type: ToastType = "info", durationMs?: number) =>
    useToastStore.getState().addToast(message, type, durationMs),
  {
    success: (message: string, durationMs?: number) =>
      useToastStore.getState().addToast(message, "success", durationMs),
    info: (message: string, durationMs?: number) =>
      useToastStore.getState().addToast(message, "info", durationMs),
    loading: (message: string, durationMs?: number) =>
      useToastStore.getState().addToast(message, "loading", durationMs),
    error: (message: string, durationMs?: number) =>
      useToastStore.getState().addToast(message, "error", durationMs),
    update: (id: string, message: string, type: ToastType = "success", durationMs?: number) =>
      useToastStore.getState().updateToast(id, message, type, durationMs),
    dismiss: (id: string) =>
      useToastStore.getState().dismissToast(id),
  }
);
