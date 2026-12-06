/**
 * AB 区间复读状态（对应 Rust 侧枚举的 serde 序列化形态，点位单位为毫秒）。
 */
export type AbRepeatState =
  | { Idle: null }
  | { MarkedA: { point_a_ms: number } }
  | { ActiveLoop: { point_a_ms: number; point_b_ms: number } }
  | "Idle";

/** 后端经 Tauri Channel 推送的 60fps 实时播放状态帧。 */
export interface RealtimeFrame {
  /** 当前播放位置（ms） */
  position_ms: number;
  /** 当前曲目总时长（ms） */
  duration_ms: number;
  is_playing: boolean;
  is_ended?: boolean;
  track_id?: number | null;
  /** 线性音量增益，范围 [0.0, 1.0] */
  volume: number;
  is_muted: boolean;
  ab_state: AbRepeatState;
  /** 后端量化频谱幅值数组（默认 128 柱，`0..=255` 整数，接收端归一化至 `[0.0, 1.0]`） */
  spectrum: number[];
}

/** 播放器低频状态快照（用于冷启动与切歌后的初始同步）。 */
export interface PlayerSnapshot {
  is_playing: boolean;
  /** 当前播放位置（ms） */
  position_ms: number;
  /** 当前曲目总时长（ms） */
  duration_ms: number;
  /** 线性音量增益，范围 [0.0, 1.0] */
  volume: number;
  is_muted: boolean;
  current_file: string | null;
  ab_state: AbRepeatState;
  track_id?: number | null;
}

/** 内置 10 段双二阶均衡器预设名，须与后端枚举名称一致。 */
export type EqPreset =
  | "Flat"
  | "Electronic"
  | "Pop"
  | "Rock"
  | "Classical"
  | "Vocal"
  | "DeepBass";
