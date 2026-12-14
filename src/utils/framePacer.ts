/**
 * 主舞台 60Hz 同相位动画节拍器：
 * - 自动识别标准 60Hz 与高刷屏（120/144/160/240Hz）
 * - 60Hz 屏直连 rAF（零跳帧）；高刷屏在两帧间通过短休眠跳过中间 VSync 再挂接 rAF，
 *   既保持每帧严格 VSync 对齐无撕裂，又彻底消除跳过帧的空转 BeginMainFrame/Style/Swap
 * - 所有注册的主舞台动画强制落在同一 VSync 帧合批提交，无活跃订阅者时自动停泵
 */

type FrameCallback = (now: number) => void;

const HIGH_REFRESH_THRESHOLD_MS = 13.5;
const HIGH_REFRESH_SLEEP_MS = 11;
const MIN_FRAME_INTERVAL_MS = 15.0;

const callbacks = new Set<FrameCallback>();
let rafId: number | null = null;
let sleepTimerId: number | null = null;
let lastDispatchTime = 0;

// 启动后采样数帧原生 rAF 间隔，判定是否为高刷显示器
let probeLastTs = 0;
let probeSamples = 0;
let probeHighCount = 0;
let isHighRefresh: boolean | null = null;

function scheduleNext(now: number): void {
  if (callbacks.size === 0 || rafId !== null || sleepTimerId !== null) {
    return;
  }
  if (isHighRefresh) {
    const elapsedSinceDispatch = performance.now() - now;
    const delay = Math.max(4, Math.round(HIGH_REFRESH_SLEEP_MS - elapsedSinceDispatch));
    sleepTimerId = window.setTimeout(() => {
      sleepTimerId = null;
      if (callbacks.size > 0 && rafId === null) {
        rafId = requestAnimationFrame(tick);
      }
    }, delay);
  } else {
    rafId = requestAnimationFrame(tick);
  }
}

function tick(now: number): void {
  rafId = null;
  if (callbacks.size === 0) {
    return;
  }

  if (isHighRefresh === null) {
    if (probeLastTs > 0) {
      const rawDt = now - probeLastTs;
      if (rawDt > 1 && rawDt < 40) {
        probeSamples++;
        if (rawDt < HIGH_REFRESH_THRESHOLD_MS) {
          probeHighCount++;
        }
        if (probeSamples >= 5) {
          isHighRefresh = probeHighCount >= 4;
        }
      }
    }
    probeLastTs = now;
  }

  if (lastDispatchTime === 0 || now - lastDispatchTime >= MIN_FRAME_INTERVAL_MS) {
    lastDispatchTime = now;
    const snapshot = Array.from(callbacks);
    for (let i = 0; i < snapshot.length; i++) {
      const cb = snapshot[i];
      if (callbacks.has(cb)) {
        cb(now);
      }
    }
    scheduleNext(now);
  } else {
    // 仍在高刷探测期或提前唤醒时直接等待下一个 VSync
    rafId = requestAnimationFrame(tick);
  }
}

export function subscribeStageFrame(cb: FrameCallback): () => void {
  callbacks.add(cb);
  if (rafId === null && sleepTimerId === null) {
    rafId = requestAnimationFrame(tick);
  }
  return () => {
    callbacks.delete(cb);
    if (callbacks.size === 0) {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (sleepTimerId !== null) {
        window.clearTimeout(sleepTimerId);
        sleepTimerId = null;
      }
      lastDispatchTime = 0;
    }
  };
}
