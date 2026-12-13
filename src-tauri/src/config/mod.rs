mod manager;
mod schema;

#[cfg(test)]
mod tests;

pub use manager::ConfigManager;
pub use schema::{
    AppConfig, EqConfig, GlobalHotkeyConfig, HotkeyConfig, LibrarySortConfig,
    LibraryViewSortState, LibraryVisualSortRule, PlaybackSessionConfig, PlaybackSessionPatch,
    SettingsConfig, DEFAULT_DOCK_BUTTON_ORDER, EQ_BAND_COUNT,
};
