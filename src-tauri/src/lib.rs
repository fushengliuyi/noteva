mod allowed;
mod commands;
mod error;
mod fs;
mod security;
mod storage;
mod sync;

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::Manager;

use crate::allowed::AllowedPaths;
use crate::fs::atomic::ExpectedWrites;
use crate::fs::watcher::WorkspaceWatcher;
use crate::storage::db::AppDb;

pub struct AppState {
    pub db: Mutex<AppDb>,
    pub app_data_dir: PathBuf,
    pub expected_writes: ExpectedWrites,
    pub watcher: Mutex<Option<WorkspaceWatcher>>,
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
                app_data_dir,
                expected_writes: ExpectedWrites::default(),
                watcher: Mutex::new(None),
                allowed: Mutex::new(allowed),
                pending_open_paths: Mutex::new(pending),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::workspace::open_workspace,
            commands::workspace::add_workspace_root,
            commands::workspace::remove_workspace_root,
            commands::workspace::list_recent_workspaces,
            commands::workspace::set_workspace_pinned,
            commands::workspace::save_workspace_ui_state,
            commands::workspace::remove_recent_workspace,
            commands::workspace::read_workspace_tree,
            commands::workspace::search_workspace_text,
            commands::workspace::open_new_window,
            commands::document::read_document,
            commands::document::save_document_atomic,
            commands::document::create_entry,
            commands::document::rename_entry,
            commands::document::trash_entry,
            commands::document::save_image_asset,
            commands::paths::authorize_path,
            commands::paths::take_pending_open_paths,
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
            commands::document::write_crash_draft,
            commands::document::list_crash_drafts,
            commands::document::clear_crash_draft,
            commands::snapshot::create_snapshot,
            commands::snapshot::list_snapshots,
            commands::snapshot::read_snapshot_content,
            commands::snapshot::set_snapshot_pinned,
            commands::snapshot::restore_snapshot,
            commands::sync::get_sync_binding,
            commands::sync::check_local_git_repo,
            commands::sync::github_start_device_flow,
            commands::sync::github_poll_device_flow,
            commands::sync::github_connect_with_pat,
            commands::sync::github_list_repos,
            commands::sync::preview_github_sync,
            commands::sync::bind_github_sync,
            commands::sync::disconnect_github_sync,
            commands::sync::run_github_sync,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Noteva desktop application");
}
