mod commands;
mod controls;
mod drag;
mod hover;
mod layout;
mod monitor;
mod state;
mod ui_sync;
#[cfg(target_os = "windows")]
mod win32;

#[cfg(test)]
mod tests;

pub use commands::*;
pub(crate) use commands::init_lyric_window_frame_on_create;
pub use state::{LyricWindowManager, LyricWindowState, TrayMenuHandles};
pub(crate) use state::{TOOLBAR_CAPSULE_WIDTH_DP, TOOLBAR_HEIGHT_DP};
