mod fsops;
mod git;
mod term;
mod transcription;
mod watch;
mod window;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(watch::WatchState::default());
            app.manage(term::TermState::default());
            app.manage(transcription::TranscriptionState::new(app.handle()));
            #[cfg(target_os = "macos")]
            app.set_menu(app_menu(app.handle())?)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id() == QUIT_MENU_ID {
                transcription::quit_from_menu(app);
            }
            if event.id() == "new-window" {
                if let Err(e) = window::new_window(app, vec![]) {
                    eprintln!("new window: {e}");
                }
            }
        })
        .on_window_event(|window, event| match event {
            // Closing the last window quits: during a transcription it asks
            // first (F8).
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if transcription::request_close(window) {
                    api.prevent_close();
                }
            }
            tauri::WindowEvent::Destroyed => {
                let app = window.app_handle();
                app.state::<watch::WatchState>().forget(window.label());
                app.state::<term::TermState>().close_window(window.label());
                transcription::window_destroyed(app, window.label());
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            fsops::list_tree,
            fsops::read_text,
            fsops::write_text,
            fsops::path_exists,
            fsops::write_binary,
            fsops::read_binary,
            fsops::copy_into_vault,
            fsops::absolute_path,
            fsops::create_dir,
            fsops::rename_path,
            fsops::delete_path,
            git::git,
            watch::watch_vault,
            watch::unwatch_vault,
            term::term_open,
            term::term_write,
            term::term_resize,
            term::term_close,
            window::open_window,
            transcription::transcription_available,
            transcription::transcription_models,
            transcription::transcription_start,
            transcription::transcription_stop,
            transcription::transcription_status,
            transcription::transcription_pending_sessions,
            transcription::transcription_recover,
            transcription::transcription_discard,
            transcription::transcription_retry_download,
            transcription::transcription_model_download,
            transcription::transcription_model_cancel,
            transcription::transcription_model_delete,
            transcription::transcription_confirm_quit,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // `app.exit`, the last window gone and any other exit source
            // (⌘Q is the custom menu item, see `app_menu`): during a
            // transcription, ask first (F8).
            if let tauri::RunEvent::ExitRequested { api, .. } = event
                && transcription::request_quit(app)
            {
                api.prevent_exit();
            }
        });
}

/// The id of the custom Quit item.
const QUIT_MENU_ID: &str = "notey-quit";

/// The standard macOS menu without "Close Window": its ⌘W accelerator would close the app
/// instead of reaching the editor, where ⌘W closes the active tab (VS Code behaviour).
///
/// Quit is a custom item with the predefined one's label, place and ⌘Q: the predefined item
/// calls `terminate:`, which quits without `RunEvent::ExitRequested`, so a running
/// transcription could not ask first (F8, see `transcription::quit_from_menu`).
#[cfg(target_os = "macos")]
fn app_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem as P, Submenu};
    let app_name = app.package_info().name.clone();
    let quit = MenuItem::with_id(
        app,
        QUIT_MENU_ID,
        format!("Quit {app_name}"),
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    let app_menu = Submenu::with_items(
        app,
        &app_name,
        true,
        &[
            &P::about(app, None, None)?,
            &P::separator(app)?,
            &P::services(app, None)?,
            &P::separator(app)?,
            &P::hide(app, None)?,
            &P::hide_others(app, None)?,
            &P::show_all(app, None)?,
            &P::separator(app)?,
            &quit,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[&MenuItem::with_id(app, "new-window", "New Window", true, Some("CmdOrCtrl+Shift+N"))?],
    )?;
    // Edit items keep ⌘C / ⌘V / ⌘Z working in the webview.
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &P::undo(app, None)?,
            &P::redo(app, None)?,
            &P::separator(app)?,
            &P::cut(app, None)?,
            &P::copy(app, None)?,
            &P::paste(app, None)?,
            &P::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[&P::minimize(app, None)?, &P::maximize(app, None)?, &P::separator(app)?, &P::fullscreen(app, None)?],
    )?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &window])
}
