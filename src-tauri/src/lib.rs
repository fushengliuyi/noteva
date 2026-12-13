mod allowed;
mod commands;
mod error;
mod fs;
mod security;
mod storage;

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{Manager, WindowEvent};

use crate::allowed::AllowedPaths;
use crate::storage::db::AppDb;

pub struct AppState {
    pub db: Mutex<AppDb>,
    /// Paths the user explicitly opened in this session (editor-first trust model).
    pub allowed: Mutex<AllowedPaths>,
    /// Files/folders passed on the command line ("Open with Noteva", Explorer double-click).
    /// The frontend takes these once after mounting.
    pub pending_open_paths: Mutex<Vec<String>>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .expect("failed to resolve OS app data directory");
            let db = AppDb::open(&app_data_dir).expect("failed to initialize Noteva AppData SQLite");

            // Editor-first launch: `noteva path/to/file.md` (or Explorer "Open with")
            // grants exactly those paths and hands them to the UI.
            let mut allowed = AllowedPaths::default();
            let mut pending = Vec::new();
            for raw in std::env::args_os().skip(1) {
                let path = PathBuf::from(&raw);
                if !path.exists() {
                    continue;
                }
                if let Ok(canon) = allowed.grant(&path) {
                    pending.push(crate::security::display_root_path(&canon));
                }
            }

            app.manage(AppState {
                db: Mutex::new(db),
                allowed: Mutex::new(allowed),
                pending_open_paths: Mutex::new(pending),
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Dropping files/folders onto the window is an explicit user action:
            // grant those exact paths here, in Rust, before the webview's JS drop
            // handler runs and asks to open them.
            if let WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let state = window.state::<AppState>();
                let granted = state.allowed.lock();
                if let Ok(mut allowed) = granted {
                    for path in paths {
                        let _ = allowed.grant(path);
                    }
                };
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::picker::pick_open_file,
            commands::picker::pick_open_folder,
            commands::picker::pick_save_location,
            commands::picker::authorize_path,
            commands::window::open_new_window,
            commands::paths::take_pending_open_paths,
            commands::session::save_session,
            commands::session::load_session,
            commands::paths::path_disk_fingerprint,
            commands::paths::read_path_document,
            commands::paths::write_path_document,
            commands::paths::scan_folder_tree,
            commands::paths::search_folder_text,
            commands::paths::list_recent_files,
            commands::paths::remove_recent_file,
            commands::paths::write_path_crash_draft,
            commands::paths::list_path_crash_drafts,
            commands::paths::clear_path_crash_draft,
            commands::paths::save_image_asset_for_path,
            commands::paths::rename_path,
            commands::paths::trash_path,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Noteva desktop application");
}
