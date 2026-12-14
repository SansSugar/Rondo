/**
 * 60fps 音频瞬态遥测总线：复用固定 TypedArray 与快照对象，零每帧堆分配，
 * 避免高频播放进度与频谱帧进入 Zustand 状态树引发全局订阅者比对与 GC 抖动。
 */

export interface RealtimeTelemetry {
  readonly positionMs: number;
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly spectrum: Float32Array;
  readonly spectrumLength: number;
  readonly trackId: number | null;
}

type TelemetryListener = (data: RealtimeTelemetry) => void;

const SPECTRUM_CAPACITY = 128;
const INV_255 = 1 / 255;
const spectrumBuf = new Float32Array(SPECTRUM_CAPACITY);
const listeners = new Set<TelemetryListener>();

const telemetryState = {
  positionMs: 0,
  durationMs: 0,
  isPlaying: false,
  spectrum: spectrumBuf,
  spectrumLength: 0,
  trackId: null as number | null,
};
let lastUserSeekTimestamp = 0;

function emitTelemetry(): void {
  listeners.forEach((fn) => fn(telemetryState));
}

export const realtimeBus = {
  get positionMs(): number {
    return telemetryState.positionMs;
  },
  get durationMs(): number {
    return telemetryState.durationMs;
  },
  get isPlaying(): boolean {
    return telemetryState.isPlaying;
  },
  get spectrum(): Float32Array {
    return telemetryState.spectrum;
  },
  get spectrumLength(): number {
    return telemetryState.spectrumLength;
  },
  get trackId(): number | null {
    return telemetryState.trackId;
  },
  get lastUserSeekAt(): number {
    return lastUserSeekTimestamp;
  },

  /** 标记用户刚刚触发了主动 Seek，供唱臂循迹等订阅者区分主动跳转与单曲循环自动归位。 */
  markUserSeek(): void {
    lastUserSeekTimestamp = performance.now();
  },

  /** 推送一帧来自后端 Channel 的实时进度与频谱数据。 */
  push(
    positionMs: number,
    durationMs: number,
    rawSpectrum: ArrayLike<number>,
    isPlaying: boolean,
    isQuantizedU8 = true,
    trackId?: number | null
  ): void {
    telemetryState.positionMs = positionMs;
    telemetryState.durationMs = durationMs;
    telemetryState.isPlaying = isPlaying;
    if (trackId !== undefined) {
      telemetryState.trackId = trackId;
    }

    const rawLen = rawSpectrum.length;
    if (rawLen > 0) {
      const len = Math.min(SPECTRUM_CAPACITY, rawLen);
      const scale = isQuantizedU8 ? INV_255 : 1;
      for (let i = 0; i < len; i++) {
        spectrumBuf[i] = (rawSpectrum[i] || 0) * scale;
      }
      if (len < SPECTRUM_CAPACITY) {
        spectrumBuf.fill(0, len);
      }
      telemetryState.spectrumLength = len;
    }

    emitTelemetry();
  },

  /** 同步离散动作（切歌、Seek、暂停/恢复、停止或快照恢复）至实时总线。 */
  syncDiscrete(patch: {
    positionMs?: number;
    durationMs?: number;
    isPlaying?: boolean;
    clearSpectrum?: boolean;
    trackId?: number | null;
  }): void {
    let changed = false;
    if (patch.positionMs !== undefined && patch.positionMs !== telemetryState.positionMs) {
      telemetryState.positionMs = patch.positionMs;
      changed = true;
    }
    if (patch.durationMs !== undefined && patch.durationMs !== telemetryState.durationMs) {
      telemetryState.durationMs = patch.durationMs;
      changed = true;
    }
    if (patch.isPlaying !== undefined && patch.isPlaying !== telemetryState.isPlaying) {
      telemetryState.isPlaying = patch.isPlaying;
      changed = true;
    }
    if (patch.trackId !== undefined && patch.trackId !== telemetryState.trackId) {
      telemetryState.trackId = patch.trackId;
      changed = true;
    }
    if (patch.clearSpectrum) {
      if (telemetryState.spectrumLength !== 0) {
        spectrumBuf.fill(0);
        telemetryState.spectrumLength = 0;
        changed = true;
      }
    }
    if (changed) {
      emitTelemetry();
    }
  },

  subscribe(listener: TelemetryListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
