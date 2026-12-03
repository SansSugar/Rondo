use serde::{Deserialize, Serialize};

pub const EQ_BAND_COUNT: usize = 10;
/// ISO 标准 1 倍频程 10 段均衡器中心频率（单位：Hz），顺序须与 C 侧 `g_rondo_eq_frequencies` 保持一致。
pub const EQ_FREQUENCIES: [f32; EQ_BAND_COUNT] = [
    31.25, 62.5, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

/// 10 段均衡器预设。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EqPreset {
    Flat,
    #[serde(alias = "Acoustic")]
    Electronic,
    Pop,
    Rock,
    Classical,
    Vocal,
    DeepBass,
}

impl EqPreset {
    /// 返回各频段增益（单位：dB），顺序对应 `EQ_FREQUENCIES`。
    pub fn gains_db(&self) -> [f32; EQ_BAND_COUNT] {
        match self {
            EqPreset::Flat => [0.0; EQ_BAND_COUNT],
            EqPreset::Electronic => [4.5, 4.0, 2.0, 0.0, -1.5, 0.5, 2.0, 3.5, 4.0, 3.0],
            EqPreset::Pop => [1.5, 2.5, 2.5, 1.0, -0.5, 0.5, 2.0, 3.0, 2.5, 1.5],
            EqPreset::Rock => [4.0, 3.5, 2.0, -0.5, -1.5, 0.0, 2.0, 3.5, 4.0, 2.5],
            EqPreset::Classical => [2.5, 2.0, 1.5, 0.5, -0.5, -0.5, 0.5, 2.0, 3.0, 2.5],
            EqPreset::Vocal => [-2.0, -1.5, -0.5, 1.5, 3.0, 4.0, 3.0, 1.5, 0.0, -1.5],
            EqPreset::DeepBass => [6.0, 5.5, 4.0, 2.0, 0.5, -0.5, -1.0, -1.0, -0.5, 0.0],
        }
    }
}

/// 区间循环三态状态机（时间单位：毫秒）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AbRepeatState {
    /// 未启用。
    Idle,
    /// 已标记起点 A，等待标记终点 B。
    MarkedA { point_a_ms: u32 },
    /// A/B 区间均已确立，循环运行中。
    ActiveLoop { point_a_ms: u32, point_b_ms: u32 },
}

impl Default for AbRepeatState {
    fn default() -> Self {
        AbRepeatState::Idle
    }
}

impl AbRepeatState {
    /// 单键三态流转：`Idle -> MarkedA -> ActiveLoop -> Idle`。若标记 B 点时当前位置不晚于 A 点，自动对调为 `[current_pos_ms, point_a_ms]`。
    pub fn cycle_next(&self, current_pos_ms: u32) -> Self {
        match self {
            AbRepeatState::Idle => AbRepeatState::MarkedA {
                point_a_ms: current_pos_ms,
            },
            AbRepeatState::MarkedA { point_a_ms } => {
                if current_pos_ms > *point_a_ms {
                    AbRepeatState::ActiveLoop {
                        point_a_ms: *point_a_ms,
                        point_b_ms: current_pos_ms,
                    }
                } else {
                    AbRepeatState::ActiveLoop {
                        point_a_ms: current_pos_ms,
                        point_b_ms: *point_a_ms,
                    }
                }
            }
            AbRepeatState::ActiveLoop { .. } => AbRepeatState::Idle,
        }
    }

    pub fn is_active(&self) -> bool {
        matches!(self, AbRepeatState::ActiveLoop { .. })
    }
}

/// 将 ReplayGain 增益（dB）换算为线性倍率：`10^(gain_db / 20)`。
pub fn replay_gain_to_linear(gain_db: f32) -> f32 {
    10.0f32.powf(gain_db / 20.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ab_repeat_state_machine() {
        let state0 = AbRepeatState::Idle;
        assert_eq!(state0, AbRepeatState::Idle);

        let state1 = state0.cycle_next(1000);
        assert_eq!(state1, AbRepeatState::MarkedA { point_a_ms: 1000 });

        let state2 = state1.cycle_next(3500);
        assert_eq!(
            state2,
            AbRepeatState::ActiveLoop {
                point_a_ms: 1000,
                point_b_ms: 3500
            }
        );
        assert!(state2.is_active());

        let state3 = state2.cycle_next(4000);
        assert_eq!(state3, AbRepeatState::Idle);
    }

    #[test]
    fn test_replay_gain() {
        assert!((replay_gain_to_linear(0.0) - 1.0).abs() < 1e-4);
        assert!((replay_gain_to_linear(-6.0206) - 0.5).abs() < 1e-3);
    }
}
