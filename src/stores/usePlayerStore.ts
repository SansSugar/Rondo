import { create } from "zustand";
import { invoke, Channel } from "@tauri-apps/api/core";
import { AbRepeatState, RealtimeFrame, PlayerSnapshot } from "../types/audio";
import { realtimeBus } from "./realtimeBus";

interface PlayerState {
  isPlaying: boolean;
  /** 低频同步的播放进度（ms），以 1Hz 整数秒与离散操作更新；60fps 瞬态进度由 realtimeBus 承载 */
  positionMs: number;
  /** 当前曲目时长（ms） */
  durationMs: number;
  /** 线性音量增益，范围 [0.0, 1.0] */
  volume: number;
  isMuted: boolean;
  currentFile: string | null;
  abState: AbRepeatState;
  isStreamInitialized: boolean;
  /** 主窗口最小化或隐藏至托盘期间置 true，暂停前景动画但保持 DOM/Canvas 缓冲区不销毁 */
  isWindowSuspended: boolean;
  onTrackEnded: (() => void) | null;

  setOnTrackEnded: (callback: (() => void) | null) => void;
  setWindowSuspended: (suspended: boolean) => void;
  /** 同步低频状态快照与 realtimeBus 瞬态字段，供切歌、恢复会话与无间隙切歌统一调用 */
  syncPlayerState: (
    patch: Partial<
      Pick<
        PlayerState,
        "isPlaying" | "positionMs" | "durationMs" | "volume" | "isMuted" | "currentFile" | "abState"
      >
    >
  ) => void;
  /** 初始化 60fps 实时推流通道并按需并发拉取一次状态快照；重复调用直接跳过 */
  initStream: (options?: { skipInitialSnapshot?: boolean }) => Promise<void>;
  /** 在切歌前重置进度并开启 300ms 过渡锁，屏蔽旧音频流残留帧 */
  prepareTrackSwitch: (expectedDurationMs: number, expectedTrackId?: number) => void;
  /** 在切歌完成或失败回滚时立即解除过渡锁，避免丢弃引擎停机/新曲首帧 */
  releaseTrackSwitchLock: () => void;
  /** 标记进入新一轮播放会话（无缝切歌/手动切歌/定位），重置播毕去重键 */
  markTrackSessionChanged: () => void;
  togglePlay: () => Promise<void>;
  stop: () => Promise<void>;
  /** 跳转播放位置（ms），乐观更新前端状态并触发 250ms 残留帧防抖 */
  seek: (positionMs: number) => Promise<void>;
  setVolume: (volume: number) => Promise<void>;
  setMuted: (muted: boolean) => Promise<void>;
  toggleMute: () => Promise<void>;
  cycleAbRepeat: () => Promise<void>;
}

function isAbRepeatStateEqual(a: AbRepeatState, b: AbRepeatState): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
    return false;
  }
  if ("Idle" in a && "Idle" in b) return true;
  if ("MarkedA" in a && "MarkedA" in b) {
    return a.MarkedA.point_a_ms === b.MarkedA.point_a_ms;
  }
  if ("ActiveLoop" in a && "ActiveLoop" in b) {
    return (
      a.ActiveLoop.point_a_ms === b.ActiveLoop.point_a_ms &&
      a.ActiveLoop.point_b_ms === b.ActiveLoop.point_b_ms
    );
  }
  return false;
}

// 模块级状态，避免组件重渲染重置切歌与 Seek 防抖计时
let isSwitchingTrack = false;
let switchLockTimer: ReturnType<typeof setTimeout> | null = null;
let switchingExpectedTrackId: number | null = null;
let trackSessionSeq = 0;
let lastEndedSessionKey: string | null = null;
let lastSeekTimestamp = 0;
let lastSeekTargetMs = 0;
let lastVolumeActionTimestamp = 0;
let lastMuteActionTimestamp = 0;
let lastPlayStateActionTimestamp = 0;

function clearSwitchLockTimer(): void {
  if (switchLockTimer !== null) {
    clearTimeout(switchLockTimer);
    switchLockTimer = null;
  }
}

export const usePlayerStore = create<PlayerState>((set, get) => ({
  isPlaying: false,
  positionMs: 0,
  durationMs: 0,
  volume: 1.0,
  isMuted: false,
  currentFile: null,
  abState: "Idle",
  isStreamInitialized: false,
  isWindowSuspended: false,
  onTrackEnded: null,

  setOnTrackEnded: (callback) => set({ onTrackEnded: callback }),
  setWindowSuspended: (suspended) => {
    if (get().isWindowSuspended !== suspended) {
      set({ isWindowSuspended: suspended });
    }
  },

  syncPlayerState: (patch) => {
    realtimeBus.syncDiscrete({
      positionMs: patch.positionMs,
      durationMs: patch.durationMs,
      isPlaying: patch.isPlaying,
    });
    set(patch);
  },

  prepareTrackSwitch: (expectedDurationMs: number, expectedTrackId?: number) => {
    clearSwitchLockTimer();
    isSwitchingTrack = true;
    switchingExpectedTrackId = expectedTrackId ?? null;
    trackSessionSeq += 1;
    lastEndedSessionKey = null;
    lastSeekTimestamp = 0;
    lastSeekTargetMs = 0;
    lastPlayStateActionTimestamp = 0;
    realtimeBus.syncDiscrete({
      positionMs: 0,
      durationMs: expectedDurationMs,
      isPlaying: true,
      clearSpectrum: true,
      trackId: expectedTrackId ?? null,
    });
    set({
      positionMs: 0,
      durationMs: expectedDurationMs,
      isPlaying: true,
    });
    // 300ms 切歌过渡兜底锁，防止切歌瞬间旧音频流的残留帧反弹冲刷新状态
    switchLockTimer = setTimeout(() => {
      switchLockTimer = null;
      isSwitchingTrack = false;
      switchingExpectedTrackId = null;
    }, 300);
  },

  releaseTrackSwitchLock: () => {
    clearSwitchLockTimer();
    isSwitchingTrack = false;
    switchingExpectedTrackId = null;
  },

  markTrackSessionChanged: () => {
    trackSessionSeq += 1;
    lastEndedSessionKey = null;
  },

  initStream: async (options?: { skipInitialSnapshot?: boolean }) => {
    if (get().isStreamInitialized) return;

    // 同步立即置位，阻断 React.StrictMode 或并发调用创建多信道
    set({ isStreamInitialized: true });

    try {
      if (!options?.skipInitialSnapshot) {
        // 并发拉取初始快照，确保首帧立即同步持久化音量与 AB 状态
        invoke<PlayerSnapshot>("get_player_snapshot")
          .then((snapshot) => {
            realtimeBus.syncDiscrete({
              positionMs: snapshot.position_ms,
              durationMs: snapshot.duration_ms,
              isPlaying: snapshot.is_playing,
            });
            set({
              isPlaying: snapshot.is_playing,
              positionMs: snapshot.position_ms,
              durationMs: snapshot.duration_ms,
              volume: snapshot.volume,
              isMuted: snapshot.is_muted,
              currentFile: snapshot.current_file,
              abState: snapshot.ab_state,
            });
          })
          .catch(() => {});
      }

      const channel = new Channel<RealtimeFrame>();
      channel.onmessage = (frame: RealtimeFrame) => {
        if (isSwitchingTrack) {
          if (
            switchingExpectedTrackId !== null &&
            frame.track_id === switchingExpectedTrackId
          ) {
            clearSwitchLockTimer();
            isSwitchingTrack = false;
            switchingExpectedTrackId = null;
          } else {
            return;
          }
        }

        // Seek 后 250ms 内屏蔽与目标偏差 > 800ms 的残留旧帧，避免进度条与歌词回弹
        const nowMs = performance.now();
        const isSeekDebouncing =
          nowMs - lastSeekTimestamp < 250 &&
          Math.abs(frame.position_ms - lastSeekTargetMs) > 800;

        const prev = get();
        const effectivePos = isSeekDebouncing ? lastSeekTargetMs : frame.position_ms;
        const effectiveVolume =
          nowMs - lastVolumeActionTimestamp < 150 ? prev.volume : frame.volume;
        const effectiveMuted =
          nowMs - lastMuteActionTimestamp < 150 ? prev.isMuted : frame.is_muted;
        const effectiveIsPlaying =
          nowMs - lastPlayStateActionTimestamp < 150 ? prev.isPlaying : frame.is_playing;

        realtimeBus.push(
          effectivePos,
          frame.duration_ms,
          frame.spectrum,
          effectiveIsPlaying,
          true,
          frame.track_id ?? null
        );

        const prevSec = Math.floor(prev.positionMs / 1000);
        const nextSec = Math.floor(effectivePos / 1000);
        const posDiscreteChanged =
          prevSec !== nextSec || (prev.positionMs > 0 && effectivePos === 0);

        const patch: Partial<PlayerState> = {};
        let hasStoreChange = false;

        if (posDiscreteChanged) {
          patch.positionMs = effectivePos;
          hasStoreChange = true;
        }
        if (prev.durationMs !== frame.duration_ms) {
          patch.durationMs = frame.duration_ms;
          hasStoreChange = true;
        }
        if (prev.isPlaying !== effectiveIsPlaying) {
          patch.isPlaying = effectiveIsPlaying;
          hasStoreChange = true;
        }
        if (Math.abs(prev.volume - effectiveVolume) > 1e-5) {
          patch.volume = effectiveVolume;
          hasStoreChange = true;
        }
        if (prev.isMuted !== effectiveMuted) {
          patch.isMuted = effectiveMuted;
          hasStoreChange = true;
        }
        if (!isAbRepeatStateEqual(prev.abState, frame.ab_state)) {
          patch.abState = frame.ab_state;
          hasStoreChange = true;
        }

        if (hasStoreChange) {
          set(patch);
        }

        // 曲目自然结束判定：优先采用底层 is_ended，兜底检查 position_ms >= duration_ms；按播放会话序号与曲目 ID 精确去重，不误杀短音轨
        const isEnded =
          Boolean(frame.is_ended) ||
          (frame.duration_ms > 0 && frame.position_ms >= frame.duration_ms);

        if (isEnded) {
          const endedKey = `${trackSessionSeq}:${frame.track_id ?? "none"}`;
          if (lastEndedSessionKey !== endedKey) {
            lastEndedSessionKey = endedKey;
            const onEnded = get().onTrackEnded;
            if (onEnded) {
              onEnded();
            }
          }
        } else if (lastEndedSessionKey !== null) {
          lastEndedSessionKey = null;
        }
      };

      await invoke("start_realtime_stream", { channel });
    } catch (err) {
      console.error("Failed to initialize realtime channel:", err);
      set({ isStreamInitialized: false });
    }
  },

  togglePlay: async () => {
    const prevPlaying = get().isPlaying;
    const nextPlaying = !prevPlaying;
    // 乐观切换播放态并短时屏蔽在途旧推流帧，避免等待后端 IPC 与系统媒体状态同步导致按钮反馈迟滞
    lastPlayStateActionTimestamp = performance.now();
    realtimeBus.syncDiscrete({ isPlaying: nextPlaying });
    set({ isPlaying: nextPlaying });
    try {
      if (prevPlaying) {
        await invoke("pause_track");
      } else {
        await invoke("resume_track");
      }
    } catch (err) {
      lastPlayStateActionTimestamp = 0;
      realtimeBus.syncDiscrete({ isPlaying: prevPlaying });
      set({ isPlaying: prevPlaying });
      console.error("Failed to toggle play:", err);
    }
  },

  stop: async () => {
    clearSwitchLockTimer();
    isSwitchingTrack = false;
    switchingExpectedTrackId = null;
    trackSessionSeq += 1;
    lastEndedSessionKey = null;
    try {
      await invoke("stop_track");
      realtimeBus.syncDiscrete({
        positionMs: 0,
        isPlaying: false,
        clearSpectrum: true,
      });
      set({ isPlaying: false, positionMs: 0 });
    } catch (err) {
      console.error("Failed to stop track:", err);
    }
  },

  seek: async (positionMs: number) => {
    lastSeekTimestamp = performance.now();
    lastSeekTargetMs = positionMs;
    trackSessionSeq += 1;
    lastEndedSessionKey = null;
    realtimeBus.markUserSeek();
    // 乐观更新进度，消除 IPC 往返导致的 UI 滞后
    realtimeBus.syncDiscrete({ positionMs });
    set({ positionMs });
    try {
      await invoke("seek_track", { positionMs });
    } catch (err) {
      console.error("Failed to seek track:", err);
    }
  },

  setVolume: async (volume: number) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    const shouldUnmute = get().isMuted;
    const now = performance.now();
    lastVolumeActionTimestamp = now;
    if (shouldUnmute) {
      lastMuteActionTimestamp = now;
      set({ volume: clamped, isMuted: false });
    } else {
      set({ volume: clamped });
    }
    try {
      await invoke("set_track_volume", {
        volume: clamped,
        ...(shouldUnmute ? { unmute: true } : {}),
      });
    } catch (err) {
      console.error("Failed to set volume:", err);
    }
  },

  setMuted: async (muted: boolean) => {
    lastMuteActionTimestamp = performance.now();
    set({ isMuted: muted });
    try {
      await invoke("set_track_muted", { muted });
    } catch (err) {
      console.error("Failed to set muted:", err);
    }
  },

  toggleMute: async () => {
    await get().setMuted(!get().isMuted);
  },

  cycleAbRepeat: async () => {
    try {
      const nextState = await invoke<AbRepeatState>("cycle_ab_repeat");
      set({ abState: nextState });
    } catch (err) {
      console.error("Failed to cycle AB repeat:", err);
    }
  },
}));
