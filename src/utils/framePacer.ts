/**
 * 全局与主舞台 VSync 同相位动画节拍器：
 * - 自动持续探测显示器原生刷新率（P25 抗掉帧估算，并在窗口缩放/恢复可见时复校）
 * - 背景持续舞台动画（subscribeStageFrame：唱机旋转、频谱、卡拉 OK、散景光斑、外发光、间奏圆点）始终锁死 60Hz，
 *   并在无视觉变更的稳态听歌期跳过高刷屏中间空 VSync，保持极低 CPU 负载
 * - 凡涉及明显视觉内容变更的动画（人为交互引发的菜单/面板开关与内部切页、悬停力场、拖拽/滚轮/按键，
 *   以及歌词自动/手动滚动与切歌过渡）自动直通显示器原生刷新率（零跳帧、零非整数分频抖动），动画结束后自动回落 60Hz
 */

type FrameCallback = (now: number) => void;

const TARGET_60_MS = 1000 / 60;
const NEEDS_60_PACING_THRESHOLD_MS = 14.5; // > ~69Hz 才需要在稳态期做 60Hz 限频

const INTERACTIVE_HOVER_SELECTOR =
  ".daylight-quartz-island, .album-frame-mount, [data-quartz-menu='true'], .quartz-popover-bubble, [role='dialog'], [role='menu'], [role='listbox'], button, a, input, select, [role='slider'], [role='switch'], [role='tab']";

const hasWindow = typeof window !== "undefined";
const nativeRAF: (cb: FrameRequestCallback) => number = hasWindow
  ? window.requestAnimationFrame.bind(window)
  : () => 0;
const nativeCAF: (id: number) => void = hasWindow
  ? window.cancelAnimationFrame.bind(window)
  : () => {};

// 持久化背景舞台订阅者（始终锁死 60Hz）
const stageCallbacks = new Set<FrameCallback>();
// 一次性 rAF 队列（供被封装的 window.requestAnimationFrame 与 Framer Motion 使用）
const rafQueue = new Map<number, FrameRequestCallback>();
let nextRafHandle = 1;

let scheduledRafId: number | null = null;
let sleepTimerId: number | null = null;
let wokeFromSleep = false;
let lastDispatchTs = 0;
let nextTargetTs = 0;
let lastStageDispatchTs = 0;

// 原生刷新率直通窗口截止时间戳（由交互、歌词滚动、切歌等视觉变更续期，静止后自动回落 60Hz）
let nativeRefreshUntil = 0;

// 显示器刷新率探测状态
let nativeFrameMs = TARGET_60_MS;
let detectedDisplayHz = 60;
let needs60Pacing = false;
let probeActive = false;
let probeLastTs = 0;
let probeSamples: number[] = [];
let probeRafId: number | null = null;

// 动态追踪 setTimeout 实际唤醒超调量，防止低精度时钟下睡过头
let timerOvershootMs = 1.0;

let isGlobalInstalled = false;

function hasAnyPendingWork(): boolean {
  return stageCallbacks.size > 0 || rafQueue.size > 0;
}

function isNativeRefreshActive(now: number): boolean {
  return now < nativeRefreshUntil;
}

function finalizeProbe(samples: number[]): void {
  if (samples.length < 4) return;
  const sorted = [...samples].sort((a, b) => a - b);
  // 取第 25 百分位抗偶发掉帧污染（掉帧只会拉大间隔，不会小于物理刷新周期）
  const p25Idx = Math.max(0, Math.floor(sorted.length * 0.25));
  const estMs = sorted[p25Idx];
  if (estMs >= 2.0 && estMs <= 25.0) {
    nativeFrameMs = estMs;
    detectedDisplayHz = Math.round(1000 / estMs);
    needs60Pacing = estMs < NEEDS_60_PACING_THRESHOLD_MS;
  }
}

function startDisplayRefreshProbe(): void {
  if (!hasWindow || probeActive || document.visibilityState === "hidden") return;
  probeActive = true;
  probeLastTs = 0;
  probeSamples = [];

  const step = (ts: number) => {
    probeRafId = null;
    if (document.visibilityState === "hidden") {
      probeActive = false;
      return;
    }
    if (probeLastTs > 0) {
      const dt = ts - probeLastTs;
      if (dt >= 2.0 && dt <= 30.0) {
        probeSamples.push(dt);
      }
    }
    probeLastTs = ts;
    if (probeSamples.length >= 10) {
      finalizeProbe(probeSamples);
      probeActive = false;
      return;
    }
    probeRafId = nativeRAF(step);
  };

  probeRafId = nativeRAF(step);
}

function clearScheduledPump(): void {
  if (scheduledRafId !== null) {
    nativeCAF(scheduledRafId);
    scheduledRafId = null;
  }
  if (sleepTimerId !== null) {
    window.clearTimeout(sleepTimerId);
    sleepTimerId = null;
  }
}

function scheduleNextPump(now: number): void {
  if (!hasAnyPendingWork() || scheduledRafId !== null || sleepTimerId !== null) {
    return;
  }

  // 视觉内容变更窗口期或 60Hz 显示器：零休眠零跳帧直通显示器原生刷新率
  if (!needs60Pacing || isNativeRefreshActive(now)) {
    wokeFromSleep = false;
    scheduledRafId = nativeRAF(onVsync);
    return;
  }

  const perfNow = performance.now();
  const execElapsed = Math.max(0, perfNow - now);
  const desiredTarget = nextTargetTs > now ? nextTargetTs : now + TARGET_60_MS;
  const remaining = desiredTarget - now - execElapsed;

  // 稳态 60Hz：睡到前一个空 VSync 彻底过去后再挂 nativeRAF，确保一次唤醒即命中目标 VSync
  const leadMs = Math.max(1.5, nativeFrameMs * 0.35 + timerOvershootMs);
  const sleepMs = Math.floor(remaining - leadMs);

  if (remaining > nativeFrameMs * 1.1 && sleepMs >= 2) {
    const requestedAt = perfNow;
    sleepTimerId = window.setTimeout(() => {
      sleepTimerId = null;
      const actualElapsed = performance.now() - requestedAt;
      const overshoot = Math.max(0, Math.min(10, actualElapsed - sleepMs));
      timerOvershootMs = timerOvershootMs * 0.8 + overshoot * 0.2;

      if (hasAnyPendingWork() && scheduledRafId === null) {
        wokeFromSleep = true;
        scheduledRafId = nativeRAF(onVsync);
      }
    }, sleepMs);
  } else {
    wokeFromSleep = false;
    scheduledRafId = nativeRAF(onVsync);
  }
}

function dispatchFrame(now: number): void {
  let pendingRafs: Array<[number, FrameRequestCallback]> | null = null;
  if (rafQueue.size > 0) {
    pendingRafs = Array.from(rafQueue.entries());
    rafQueue.clear();
  }

  // 背景舞台持续动画（唱机/频谱/卡拉 OK/散景/间奏圆点）即便在原生高刷交互期间也严格锁死 60Hz
  const shouldDispatchStage =
    stageCallbacks.size > 0 &&
    (lastStageDispatchTs === 0 ||
      now - lastStageDispatchTs >= TARGET_60_MS - Math.min(nativeFrameMs * 0.48, 4.5));
  const stageSnapshot = shouldDispatchStage ? Array.from(stageCallbacks) : null;
  if (shouldDispatchStage) {
    lastStageDispatchTs = now;
  }

  if (pendingRafs) {
    for (let i = 0; i < pendingRafs.length; i++) {
      const cb = pendingRafs[i][1];
      try {
        cb(now);
      } catch (err) {
        console.error("[framePacer] rAF callback error:", err);
      }
    }
  }

  if (stageSnapshot) {
    for (let i = 0; i < stageSnapshot.length; i++) {
      const cb = stageSnapshot[i];
      if (stageCallbacks.has(cb)) {
        try {
          cb(now);
        } catch (err) {
          console.error("[framePacer] stage callback error:", err);
        }
      }
    }
  }
}

function onVsync(now: number): void {
  scheduledRafId = null;
  const fromSleep = wokeFromSleep;
  wokeFromSleep = false;

  if (!hasAnyPendingWork()) {
    lastDispatchTs = 0;
    nextTargetTs = 0;
    lastStageDispatchTs = 0;
    return;
  }

  // 原生刷新率直通期或 60Hz 显示器：每帧直接派发并同步重置 60Hz 基准相位
  if (!needs60Pacing || isNativeRefreshActive(now)) {
    lastDispatchTs = now;
    nextTargetTs = now + TARGET_60_MS;
    dispatchFrame(now);
    scheduleNextPump(now);
    return;
  }

  if (nextTargetTs === 0 || now - nextTargetTs > TARGET_60_MS * 1.5) {
    lastDispatchTs = now;
    nextTargetTs = now + TARGET_60_MS;
    dispatchFrame(now);
    scheduleNextPump(now);
    return;
  }

  const acceptSlack = Math.min(TARGET_60_MS * 0.45, nativeFrameMs * 0.48);
  const readyAfterSleep = fromSleep && now - lastDispatchTs >= TARGET_60_MS * 0.65;

  if (readyAfterSleep || now + acceptSlack >= nextTargetTs) {
    lastDispatchTs = now;
    nextTargetTs += TARGET_60_MS;
    if (nextTargetTs < now - TARGET_60_MS * 0.5) {
      nextTargetTs = now + TARGET_60_MS;
    }
    dispatchFrame(now);
    scheduleNextPump(now);
  } else {
    scheduleNextPump(now);
  }
}

function ensurePumpRunning(): void {
  if (scheduledRafId !== null || sleepTimerId !== null) return;
  const now = performance.now();
  if (!needs60Pacing || isNativeRefreshActive(now)) {
    wokeFromSleep = false;
    scheduledRafId = nativeRAF(onVsync);
    return;
  }
  if (lastDispatchTs > 0 && nextTargetTs > now) {
    scheduleNextPump(now);
  } else {
    wokeFromSleep = false;
    scheduledRafId = nativeRAF(onVsync);
  }
}

/**
 * 激活显示器原生刷新率直通窗口（零跳帧跟随当前屏幕刷新率，结束后自动回落 60Hz 稳态）。
 * 适用于人为交互、面板/菜单开关与切页、歌词滚动及切歌过渡等一切明显视觉内容变更动画。
 */
export function boostNativeFrameRate(durationMs: number = 900): void {
  if (!needs60Pacing) return;
  const now = performance.now();
  const nextDeadline = now + durationMs;
  if (nextDeadline > nativeRefreshUntil) {
    nativeRefreshUntil = nextDeadline;
  }
  // 若当前正处于 60Hz 休眠，立刻打断休眠直连下一个原生 VSync，保证零首帧延迟
  if (sleepTimerId !== null) {
    clearScheduledPump();
    if (hasAnyPendingWork()) {
      wokeFromSleep = false;
      scheduledRafId = nativeRAF(onVsync);
    }
  }
}

export const boostInteractiveFrameRate = boostNativeFrameRate;
export const boostLyricScrollFrameRate = boostNativeFrameRate;

/** 订阅主舞台持续背景帧回调（始终锁死 60Hz，无活跃订阅者时自动停泵）。 */
export function subscribeStageFrame(cb: FrameCallback): () => void {
  stageCallbacks.add(cb);
  ensurePumpRunning();
  return () => {
    stageCallbacks.delete(cb);
    if (!hasAnyPendingWork()) {
      clearScheduledPump();
      lastDispatchTs = 0;
      nextTargetTs = 0;
      lastStageDispatchTs = 0;
    }
  };
}

/** 返回当前探测到的刷新率与节拍器状态（只读诊断用）。 */
export function getFramePacerInfo() {
  const now = hasWindow ? performance.now() : 0;
  const nativeActive = isNativeRefreshActive(now);
  return {
    detectedDisplayHz,
    nativeFrameMs: Number(nativeFrameMs.toFixed(2)),
    activeMode: !needs60Pacing || nativeActive ? "native" : "60hz",
    activeTargetHz: !needs60Pacing || nativeActive ? detectedDisplayHz : 60,
    timerOvershootMs: Number(timerOvershootMs.toFixed(2)),
    stageSubscribers: stageCallbacks.size,
    queuedRafs: rafQueue.size,
  };
}

function installInteractionListeners(): void {
  const opts: AddEventListenerOptions = { capture: true, passive: true };
  let lastHoverBoostAt = 0;

  const boostClickOrMenu = () => boostNativeFrameRate(950);
  const boostKeyOrWheel = () => boostNativeFrameRate(850);

  window.addEventListener("pointerdown", boostClickOrMenu, opts);
  window.addEventListener("pointerup", boostClickOrMenu, opts);
  window.addEventListener("click", boostClickOrMenu, opts);
  window.addEventListener("contextmenu", boostClickOrMenu, opts);
  window.addEventListener("keydown", boostKeyOrWheel, opts);
  window.addEventListener("wheel", boostKeyOrWheel, opts);

  // 指针移动仅在拖拽中或位于交互控件/底栏/唱机视差/面板浮层上时直通原生刷新率，避免划过空白背景浪费性能
  window.addEventListener(
    "pointermove",
    (e: PointerEvent) => {
      if (!needs60Pacing) return;
      const now = performance.now();
      if (now - lastHoverBoostAt < 120) return;

      if (e.buttons !== 0) {
        lastHoverBoostAt = now;
        boostNativeFrameRate(500);
        return;
      }

      const target = e.target as Element | null;
      if (target && typeof target.closest === "function" && target.closest(INTERACTIVE_HOVER_SELECTOR)) {
        lastHoverBoostAt = now;
        boostNativeFrameRate(450);
      }
    },
    opts
  );
}

/**
 * 安装全局 rAF 节拍封装：必须在应用入口首个 import（早于 framer-motion）执行，
 * 使静默背景动画锁死 60Hz，同时一切视觉变更动画（交互/面板/切歌/歌词滚动）原生满血跟随显示器刷新率。
 */
export function installGlobalFramePacer(): void {
  if (!hasWindow || isGlobalInstalled) return;
  isGlobalInstalled = true;

  window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextRafHandle++;
    rafQueue.set(id, cb);
    ensurePumpRunning();
    return id;
  };

  window.cancelAnimationFrame = (id: number): void => {
    if (rafQueue.delete(id) && !hasAnyPendingWork()) {
      clearScheduledPump();
      lastDispatchTs = 0;
      nextTargetTs = 0;
      lastStageDispatchTs = 0;
    }
  };

  startDisplayRefreshProbe();
  installInteractionListeners();

  // 窗口跨屏/分辨率变更或从最小化恢复时重校刷新率
  let reProbeTimer: number | null = null;
  const scheduleReProbe = () => {
    if (reProbeTimer !== null) window.clearTimeout(reProbeTimer);
    reProbeTimer = window.setTimeout(() => {
      reProbeTimer = null;
      startDisplayRefreshProbe();
    }, 300);
  };
  window.addEventListener("resize", scheduleReProbe);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      lastDispatchTs = 0;
      nextTargetTs = 0;
      lastStageDispatchTs = 0;
      scheduleReProbe();
    } else if (probeRafId !== null) {
      nativeCAF(probeRafId);
      probeRafId = null;
      probeActive = false;
    }
  });

  (window as unknown as { __RONDO_FRAME_PACER__?: typeof getFramePacerInfo }).__RONDO_FRAME_PACER__ =
    getFramePacerInfo;
}

// 模块加载时立即安装（作为 main.tsx 首个 import，严格抢在 framer-motion 捕获 requestAnimationFrame 之前生效）
installGlobalFramePacer();
