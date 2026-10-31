mod fsops;
mod git;
mod term;
mod watch;

use std::sync::atomic::{AtomicU32, Ordering};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

static NEXT_WINDOW: AtomicU32 = AtomicU32::new(1);

/// Opens a new window with `vault` (or the welcome screen). A vault that is already open
/// in another window focuses that window instead.
fn new_window(app: &AppHandle, vault: Option<String>) -> Result<(), String> {
    if let Some(v) = &vault {
        if let Some(label) = app.state::<watch::WatchState>().window_with(std::path::Path::new(v)) {
            if let Some(w) = app.get_webview_window(&label) {
                let _ = w.unminimize();
                return w.set_focus().map_err(|e| e.to_string());
            }
        }
    }
    let label = loop {
        let l = format!("vault-{}", NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
        if app.get_webview_window(&l).is_none() {
            break l;
        }
    };
    // The new window learns its vault before the UI starts.
    let init = format!("window.__NOTEY_WINDOW__ = {{ vault: {} }};", serde_json::to_string(&vault).map_err(|e| e.to_string())?);
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("Notey")
        .inner_size(1400.0, 900.0)
        .min_inner_size(900.0, 560.0)
        .initialization_script(&init);
    // Cascade from the focused window (or any) so the new one does not hide it exactly.
    let windows = app.webview_windows();
    if let Some(w) = windows.values().find(|w| w.is_focused().unwrap_or(false)).or_else(|| windows.values().next()) {
        if let (Ok(pos), Ok(scale)) = (w.outer_position(), w.scale_factor()) {
            let pos = pos.to_logical::<f64>(scale);
            builder = builder.position(pos.x + 28.0, pos.y + 28.0);
        }
    }
    builder.build().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_window(app: AppHandle, vault: Option<String>) -> Result<(), String> {
    new_window(&app, vault)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(watch::WatchState::default());
            app.manage(term::TermState::default());
            #[cfg(target_os = "macos")]
            app.set_menu(app_menu(app.handle())?)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id() == "new-window" {
                if let Err(e) = new_window(app, None) {
                    eprintln!("new window: {e}");
                }
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                let app = window.app_handle();
                app.state::<watch::WatchState>().drop_window(window.label());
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
            open_window,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// The standard macOS menu without "Close Window": its ⌘W accelerator would close the app
/// instead of reaching the editor, where ⌘W closes the active tab (VS Code behaviour).
#[cfg(target_os = "macos")]
fn app_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem as P, Submenu};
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
