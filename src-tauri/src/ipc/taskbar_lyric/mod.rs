mod animations;
mod commands;
mod constants;
mod controls;
mod drag;
mod environment;
mod hover;
mod layout;
mod monitor;
mod slot_selector;
mod state;
mod tray_and_emit;
mod ui_sync;
#[cfg(target_os = "windows")]
mod win32;

#[cfg(test)]
mod tests;

pub use commands::*;
pub(crate) use commands::init_lyric_window_frame_on_create;
pub(crate) use constants::{TOOLBAR_CAPSULE_WIDTH_DP, TOOLBAR_HEIGHT_DP};
pub use state::{LyricWindowManager, LyricWindowState, TrayMenuHandles};
