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
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                app.state::<watch::WatchState>().forget(window.label());
                app.state::<term::TermState>().close_window(window.label());
            }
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// The standard macOS menu without "Close Window": its ⌘W accelerator would close the app
/// instead of reaching the editor, where ⌘W closes the active tab (VS Code behaviour).
#[cfg(target_os = "macos")]
fn app_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, PredefinedMenuItem as P, Submenu};
    let app_name = app.package_info().name.clone();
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
            &P::quit(app, None)?,
        ],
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
    Menu::with_items(app, &[&app_menu, &edit, &window])
}
