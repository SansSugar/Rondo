use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager,
};

use crate::ipc::{LyricWindowManager, TrayMenuHandles};
use crate::locale::LocaleTextsState;

use super::startup::persist_and_flush_on_exit;
use super::windows::show_main_window;

pub(crate) fn setup_system_tray(
    app: &tauri::App,
    locale_state: &LocaleTextsState,
    lyric_mgr: &LyricWindowManager,
) -> tauri::Result<()> {
    let initial_tray = locale_state.snapshot().tray;
    let toggle_lyric_item = MenuItem::with_id(
        app,
        "toggle_lyric",
        &initial_tray.show_lyric,
        true,
        None::<&str>,
    )?;
    let toggle_lock_item = MenuItem::with_id(
        app,
        "toggle_lyric_lock",
        &initial_tray.lock_lyric,
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let prev_item =
        MenuItem::with_id(app, "prev_track", &initial_tray.previous, true, None::<&str>)?;
    let play_pause_item = MenuItem::with_id(
        app,
        "play_pause",
        &initial_tray.play_pause,
        true,
        None::<&str>,
    )?;
    let next_item =
        MenuItem::with_id(app, "next_track", &initial_tray.next, true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let exit_item = MenuItem::with_id(app, "exit", &initial_tray.exit, true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &toggle_lyric_item,
            &toggle_lock_item,
            &sep1,
            &prev_item,
            &play_pause_item,
            &next_item,
            &sep2,
            &exit_item,
        ],
    )?;

    lyric_mgr.bind_tray_handles(TrayMenuHandles {
        toggle_lyric: toggle_lyric_item,
        toggle_lock: toggle_lock_item,
        prev_track: prev_item,
        play_pause: play_pause_item,
        next_track: next_item,
        exit: exit_item,
    });

    let mut builder = TrayIconBuilder::new()
        .tooltip("Rondo")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            match event.id.as_ref() {
                "prev_track" => {
                    let _ = app.emit("player://control-action", "previous");
                }
                "play_pause" => {
                    let _ = app.emit("player://control-action", "toggle_play");
                }
                "next_track" => {
                    let _ = app.emit("player://control-action", "next");
                }
                "toggle_lyric" => {
                    let mgr = app.state::<LyricWindowManager>();
                    let _ = mgr.toggle_visible(app);
                }
                "toggle_lyric_lock" => {
                    let mgr = app.state::<LyricWindowManager>();
                    let cur = mgr.snapshot();
                    let _ = mgr.set_locked(app, !cur.locked);
                }
                "exit" => {
                    persist_and_flush_on_exit(app);
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _tray = builder.build(app)?;
    Ok(())
}
