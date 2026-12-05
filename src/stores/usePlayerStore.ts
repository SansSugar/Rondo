import { create } from "zustand";
import { invoke, Channel } from "@tauri-apps/api/core";
import { AbRepeatState, RealtimeFrame, PlayerSnapshot } from "../types/audio";

interface PlayerState {
  isPlaying: boolean;
  /** 当前播放进度（ms） */
  positionMs: number;
  /** 当前曲目时长（ms） */
  durationMs: number;
  /** 线性音量增益，范围 [0.0, 1.0] */
  volume: number;
  isMuted: boolean;
  currentFile: string | null;
  abState: AbRepeatState;
  /** 128 柱归一化频谱数据 */
  spectrum: number[];
  isStreamInitialized: boolean;
  /** 主窗口最小化或隐藏至托盘期间置 true，暂停前景动画但保持 DOM/Canvas 缓冲区不销毁 */
  isWindowSuspended: boolean;
  onTrackEnded: (() => void) | null;

  setOnTrackEnded: (callback: (() => void) | null) => void;
  setWindowSuspended: (suspended: boolean) => void;
  /** 初始化 60fps 实时推流通道并并发拉取一次状态快照；重复调用直接跳过 */
  initStream: () => Promise<void>;
  /** 在切歌前重置进度并开启 300ms 过渡锁，屏蔽旧音频流残留帧 */
  prepareTrackSwitch: (expectedDurationMs: number) => void;
  playTrack: (path: string) => Promise<void>;
  togglePlay: () => Promise<void>;
  stop: () => Promise<void>;
  /** 跳转播放位置（ms），乐观更新前端状态并触发 250ms 残留帧防抖 */
  seek: (positionMs: number) => Promise<void>;
  setVolume: (volume: number) => Promise<void>;
  setMuted: (muted: boolean) => Promise<void>;
  toggleMute: () => Promise<void>;
  cycleAbRepeat: () => Promise<void>;
}

// 模块级状态，避免组件重渲染重置切歌与 Seek 防抖计时
let globalLastTrackEndedTime = 0;
let isSwitchingTrack = false;
let lastSeekTimestamp = 0;
let lastSeekTargetMs = 0;
let lastVolumeActionTimestamp = 0;
let lastMuteActionTimestamp = 0;
let lastPlayStateActionTimestamp = 0;

export const usePlayerStore = create<PlayerState>((set, get) => ({
  isPlaying: false,
  positionMs: 0,
  durationMs: 0,
  volume: 1.0,
  isMuted: false,
  currentFile: null,
  abState: "Idle",
  spectrum: new Array(128).fill(0),
  isStreamInitialized: false,
  isWindowSuspended: false,
  onTrackEnded: null,

  setOnTrackEnded: (callback) => set({ onTrackEnded: callback }),
  setWindowSuspended: (suspended) => {
    if (get().isWindowSuspended !== suspended) {
      set({ isWindowSuspended: suspended });
    }
  },

  prepareTrackSwitch: (expectedDurationMs: number) => {
    isSwitchingTrack = true;
    lastSeekTimestamp = 0;
    lastSeekTargetMs = 0;
    lastPlayStateActionTimestamp = 0;
    set({
      positionMs: 0,
      durationMs: expectedDurationMs,
      isPlaying: true,
    });
    // 300ms 切歌过渡锁，防止切歌瞬间旧音频流的残留帧反弹冲刷新状态
    setTimeout(() => {
      isSwitchingTrack = false;
    }, 300);
  },

  initStream: async () => {
    if (get().isStreamInitialized) return;

    // 同步立即置位，阻断 React.StrictMode 或并发调用创建多信道
    set({ isStreamInitialized: true });

    try {
      // 并发拉取初始快照，确保首帧立即同步持久化音量与 AB 状态
      invoke<PlayerSnapshot>("get_player_snapshot")
        .then((snapshot) => {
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

      const channel = new Channel<RealtimeFrame>();
      channel.onmessage = (frame: RealtimeFrame) => {
        if (isSwitchingTrack) {
          return;
        }

        // Seek 后 250ms 内屏蔽与目标偏差 > 800ms 的残留旧帧，避免进度条与歌词回弹
        const nowMs = performance.now();
        const isSeekDebouncing =
          nowMs - lastSeekTimestamp < 250 &&
          Math.abs(frame.position_ms - lastSeekTargetMs) > 800;

        const effectivePos = isSeekDebouncing ? lastSeekTargetMs : frame.position_ms;
        const effectiveVolume =
          nowMs - lastVolumeActionTimestamp < 150 ? get().volume : frame.volume;
        const effectiveMuted =
          nowMs - lastMuteActionTimestamp < 150 ? get().isMuted : frame.is_muted;
        const effectiveIsPlaying =
          nowMs - lastPlayStateActionTimestamp < 150 ? get().isPlaying : frame.is_playing;

        set({
          positionMs: effectivePos,
          durationMs: frame.duration_ms,
          isPlaying: effectiveIsPlaying,
          volume: effectiveVolume,
          isMuted: effectiveMuted,
          abState: frame.ab_state,
          spectrum: frame.spectrum.length > 0 ? frame.spectrum : get().spectrum,
        });

        // 曲目自然结束判定：优先采用底层 is_ended，兜底检查 position_ms >= duration_ms，并以 1500ms 节流防重复触发
        const isEnded =
          Boolean(frame.is_ended) ||
          (frame.duration_ms > 0 && frame.position_ms >= frame.duration_ms);

        const now = Date.now();
        if (isEnded && now - globalLastTrackEndedTime > 1500) {
          globalLastTrackEndedTime = now;
          const onEnded = get().onTrackEnded;
          if (onEnded) {
            onEnded();
          }
        }
      };

      await invoke("start_realtime_stream", { channel });
    } catch (err) {
      console.error("Failed to initialize realtime channel:", err);
      set({ isStreamInitialized: false });
    }
  },

  playTrack: async (path: string) => {
    try {
      const snapshot = await invoke<PlayerSnapshot>("play_track", { path });
      set({
        isPlaying: snapshot.is_playing,
        positionMs: snapshot.position_ms,
        durationMs: snapshot.duration_ms,
        volume: snapshot.volume,
        isMuted: snapshot.is_muted,
        currentFile: snapshot.current_file,
        abState: snapshot.ab_state,
      });
    } catch (err) {
      console.error("Failed to play track:", err);
    }
  },

  togglePlay: async () => {
    const prevPlaying = get().isPlaying;
    const nextPlaying = !prevPlaying;
    // 乐观切换播放态并短时屏蔽在途旧推流帧，避免等待后端 IPC 与系统媒体状态同步导致按钮反馈迟滞
    lastPlayStateActionTimestamp = performance.now();
    set({ isPlaying: nextPlaying });
    try {
      if (prevPlaying) {
        await invoke("pause_track");
      } else {
        await invoke("resume_track");
      }
    } catch (err) {
      lastPlayStateActionTimestamp = 0;
      set({ isPlaying: prevPlaying });
      console.error("Failed to toggle play:", err);
    }
  },

  stop: async () => {
    try {
      await invoke("stop_track");
      set({ isPlaying: false, positionMs: 0 });
    } catch (err) {
      console.error("Failed to stop track:", err);
    }
  },

  seek: async (positionMs: number) => {
    lastSeekTimestamp = performance.now();
    lastSeekTargetMs = positionMs;
    // 乐观更新进度，消除 IPC 往返导致的 UI 滞后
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
