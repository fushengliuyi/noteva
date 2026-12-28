mod allowed;
mod commands;
mod error;
mod fs;
mod security;
mod storage;
mod tray;
mod window_show;
mod window_state;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{Emitter, Manager, WindowEvent};

use crate::allowed::AllowedPaths;
use crate::storage::db::AppDb;

pub const EVENT_THEME_CHANGED: &str = "app:theme-changed";
pub const EVENT_KEYBINDINGS_CHANGED: &str = "app:keybindings-changed";

pub struct AppState {
    pub db: Mutex<AppDb>,
    /// Paths the user explicitly opened in this session (editor-first trust model).
    pub allowed: Mutex<AllowedPaths>,
    /// Files/folders passed on the command line ("Open with Noteva", Explorer double-click).
    /// The frontend takes these once after mounting.
    pub pending_open_paths: Mutex<Vec<String>>,
    /// Cancel flags for in-flight import jobs, keyed by `jobId`.
    pub import_jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Cancel flags for in-flight folder ZIP export jobs, keyed by `jobId`.
    pub export_jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Runtime state for the global quick-note shortcut and singleton window.
    pub quick_note: Mutex<commands::quick_note::QuickNoteRuntime>,
    /// Process-wide serialization lock for quick-note file writes.
    pub quick_note_write: Mutex<()>,
    /// Lock-free mirror of the persisted openPresentation setting (0/1/2).
    /// Read by the single-instance callback without touching SQLite.
    pub open_presentation: AtomicU8,
    /// Lock-free mirror of the persisted tray `enabled` preference.
    pub tray_enabled: AtomicBool,
    /// Lock-free mirror of whether the first close-to-tray hint was shown.
    pub tray_first_hint_shown: AtomicBool,
    /// Whether tray icons can be created on this platform/build.
    pub tray_available: AtomicBool,
    /// Most recent `CloseRequested` action per primary window label, consumed
    /// by the frontend through `take_pending_close_action`.
    pub close_pending: Mutex<crate::tray::PendingCloseActions>,
    /// Broadcast quit handshake state (short lock scopes only).
    pub quit: Mutex<crate::tray::QuitSession>,
    /// Set once `finalize_quit` has started; makes repeated exit requests no-ops.
    pub quit_done: AtomicBool,
    /// Set by the frontend once its close-request listener is registered.
    pub frontend_ready: AtomicBool,
}

/// Runs in the running instance when another Noteva process starts
/// (Explorer double-click on `.md`, `noteva.exe <path>`, "Open with Noteva"):
/// grant exactly the forwarded paths, present the existing main window, and
/// hand the paths to the frontend as `app:open-paths` so they open as tabs.
/// A pathless second launch keeps the original raise+focus behavior; launches
/// carrying files follow the persisted quiet-open presentation (never focusing)
/// and never infer broader filesystem access than the second launch asked for.
#[cfg(desktop)]
fn handle_second_instance(app: &tauri::AppHandle, argv: Vec<String>, cwd: String) {
    let mut opened = Vec::new();
    let state = app.state::<AppState>();
    if let Ok(mut allowed) = state.allowed.lock() {
        for raw in argv.into_iter().skip(1) {
            // Command-line flags are not files and are ignored.
            if raw.starts_with('-') {
                continue;
            }
            let candidate = PathBuf::from(&raw);
            let resolved = if candidate.is_absolute() {
                candidate
            } else {
                PathBuf::from(&cwd).join(candidate)
            };
            if !resolved.exists() {
                continue;
            }
            if let Ok(canon) = allowed.grant(&resolved) {
                opened.push(crate::security::display_root_path(&canon));
            }
        }
    }
    // The allowed-path guard is released above; reading the in-memory mirror
    // and presenting the window never holds a state lock.
    let presentation = if opened.is_empty() {
        None
    } else {
        Some(window_show::current_presentation(state.inner()))
    };
    if let Some(window) = app.get_webview_window("main") {
        match presentation {
            None => {
                // Pathless second launch keeps the existing raise+focus behavior.
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            Some(mode) => window_show::present_main_window(app, &window, mode),
        }
    }
    if !opened.is_empty() {
        let _ = app.emit("app:open-paths", opened);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    // Single instance must be registered before every other plugin: a second
    // process forwards its argv to this one and exits instead of stacking up
    // windows and racing on state.db / crash-recovery.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(
            handle_second_instance,
        ));
    }
    builder
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(commands::quick_note::on_global_shortcut)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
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
                import_jobs: Mutex::new(HashMap::new()),
                export_jobs: Mutex::new(HashMap::new()),
                quick_note: Mutex::new(commands::quick_note::QuickNoteRuntime::default()),
                quick_note_write: Mutex::new(()),
                open_presentation: AtomicU8::new(0),
                tray_enabled: AtomicBool::new(true),
                tray_first_hint_shown: AtomicBool::new(false),
                tray_available: AtomicBool::new(false),
                close_pending: Mutex::new(Default::default()),
                quit: Mutex::new(Default::default()),
                quit_done: AtomicBool::new(false),
                frontend_ready: AtomicBool::new(false),
            });
            // Register the persisted quick-note target/shortcut on the main
            // thread, before the UI makes its first IPC call.
            commands::quick_note::startup_load(app.handle());
            // Seed tray preference mirrors and create the tray icon when
            // enabled (Windows only). Read failure falls back to defaults.
            {
                match app.state::<AppState>().db.lock() {
                    Ok(db) => tray::startup_load(app.handle(), &db),
                    Err(_) => eprintln!("[noteva-tray] database lock poisoned during startup"),
                };
            }
            // Seed the lock-free openPresentation mirror from AppData. Read
            // failure falls back to OtherScreen and is never fatal.
            {
                let state = app.state::<AppState>();
                match state.db.lock() {
                    Ok(db) => window_show::startup_load(app.handle(), &db),
                    Err(_) => eprintln!(
                        "[noteva-window-show] database lock poisoned during startup"
                    ),
                };
            }
            // Sweep expired entries, orphan payloads, and stale `.staging/`
            // contents off the UI thread. Errors are logged, never fatal.
            let cleanup_handle = app.handle().clone();
            std::thread::spawn(move || {
                let state = cleanup_handle.state::<AppState>();
                match state.db.lock() {
                    Ok(db) => {
                        if let Err(err) = commands::trash::startup_cleanup_core(
                            &db,
                            storage::db::now_ms(),
                        ) {
                            eprintln!("[noteva-trash] startup cleanup failed: {err}");
                        }
                    }
                    Err(_) => eprintln!("[noteva-trash] startup cleanup lock poisoned"),
                };
            });
            window_state::restore(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                // Dropping files/folders onto the window is an explicit user action:
                // grant those exact paths here, in Rust, before the webview's JS drop
                // handler runs and asks to open them.
                WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                    let state = window.state::<AppState>();
                    let granted = state.allowed.lock();
                    if let Ok(mut allowed) = granted {
                        for path in paths {
                            let _ = allowed.grant(path);
                        }
                    };
                }
                WindowEvent::CloseRequested { api, .. } => {
                    let app = window.app_handle();
                    let label = window.label();
                    if label == "quick-note" {
                        if !commands::quick_note::is_exiting() {
                            api.prevent_close();
                            let _ = window.hide();
                        }
                        return;
                    }
                    if label == "main" || label.starts_with("noteva-") {
                        window_state::save(window, app);
                        let state = app.state::<AppState>();
                        if !state.frontend_ready.load(Ordering::Acquire) {
                            // Very early startup fallback (v0.6.17 behavior):
                            // only this path exits synchronously.
                            let other_primary = tray::has_other_primary(
                                app.webview_windows().keys().map(|s| s.as_str()),
                                label,
                            );
                            if !other_primary && !commands::quick_note::is_exiting() {
                                commands::quick_note::mark_exiting();
                                app.exit(0);
                            }
                            return;
                        }
                        api.prevent_close();
                        let quit_pending = state
                            .quit
                            .lock()
                            .map(|session| session.is_pending())
                            .unwrap_or(false);
                        let action = tray::decide_close_action(
                            quit_pending,
                            tray::has_other_primary(
                                app.webview_windows().keys().map(|s| s.as_str()),
                                label,
                            ),
                            tray::tray_active(state.inner()),
                        );
                        tray::store_close_action(state.inner(), label, action);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::picker::pick_open_file,
            commands::picker::pick_html_file,
            commands::picker::pick_open_folder,
            commands::picker::pick_restore_folder,
            commands::picker::pick_import_source_folder,
            commands::picker::pick_import_target_folder,
            commands::picker::pick_save_location,
            commands::picker::pick_export_html_location,
            commands::picker::pick_export_markdown_location,
            commands::picker::pick_folder_zip_location,
            commands::picker::authorize_path,
            commands::window::open_new_window,
            commands::window::get_open_presentation,
            commands::window::set_open_presentation,
            commands::tray::get_tray_settings,
            commands::tray::set_tray_settings,
            commands::tray::hide_window_to_tray,
            commands::tray::quit_app,
            commands::tray::take_pending_close_action,
            commands::tray::close_flow_ready,
            commands::tray::begin_quit,
            commands::tray::confirm_quit,
            commands::tray::finish_close_quit,
            commands::tray::cancel_quit,
            commands::paths::take_pending_open_paths,
            commands::session::save_session,
            commands::session::load_session,
            commands::paths::revoke_folder_root,
            commands::paths::path_disk_fingerprint,
            commands::paths::read_path_document,
            commands::paths::write_path_document,
            commands::paths::write_export_file,
            commands::paths::export_markdown_copy,
            commands::paths::scan_folder_tree,
            commands::paths::search_folder_text,
            commands::paths::list_recent_files,
            commands::paths::remove_recent_file,
            commands::paths::write_path_crash_draft,
            commands::paths::list_path_crash_drafts,
            commands::paths::clear_path_crash_draft,
            commands::paths::save_image_asset_for_path,
            commands::paths::archive_image_asset_for_path,
            commands::paths::create_path_entry,
            commands::paths::reveal_in_file_manager,
            commands::paths::read_image_data_url,
            commands::paths::authorize_document_image,
            commands::paths::copy_image_to_clipboard,
            commands::paths::clipboard_sequence_number,
            commands::paths::read_note_summary,
            commands::paths::read_note_preview,
            commands::overview::read_folder_overview,
            commands::overview::get_folder_overview_prefs,
            commands::overview::set_folder_overview_prefs,
            commands::settings::get_editor_prefs,
            commands::settings::set_editor_prefs,
            commands::paths::read_html_source,
            commands::paths::rename_path,
            commands::paths::trash_path,
            commands::paths::list_pinned_files,
            commands::paths::set_file_pinned,
            commands::paths::get_sidebar_sort_prefs,
            commands::paths::set_sidebar_sort_mode,
            commands::paths::set_folder_sort_override,
            commands::paths::set_manual_sort_order,
            commands::paths::move_path_entry,
            commands::paths::find_unused_assets,
            commands::paths::trash_unused_assets,
            commands::comments::save_comment,
            commands::comments::list_comments,
            commands::comments::resolve_comment,
            commands::comments::delete_comment,
            commands::comments::relocate_comment,
            commands::comments::list_folder_comments,
            commands::templates::create_template_document,
            commands::import::analyze_import_source,
            commands::import::execute_import,
            commands::import::import_paths_into_folder,
            commands::import::cancel_import,
            commands::export_zip::export_folder_zip,
            commands::export_zip::cancel_export_zip,
            commands::trash::trash_entry,
            commands::trash::list_trash,
            commands::trash::restore_trash,
            commands::trash::purge_trash,
            commands::trash::empty_trash,
            commands::trash::cleanup_expired_trash,
            commands::trash::get_trash_settings,
            commands::trash::set_trash_settings,
            commands::themes::get_appearance_settings,
            commands::themes::set_appearance_settings,
            commands::themes::list_custom_themes,
            commands::themes::read_custom_theme,
            commands::themes::save_custom_theme,
            commands::themes::import_theme_css,
            commands::themes::pick_theme_css_file,
            commands::themes::delete_custom_theme,
            commands::themes::open_themes_dir,
            commands::keybindings::get_keybindings_overrides,
            commands::keybindings::set_keybindings_overrides,
            commands::quick_note::get_quick_note_settings,
            commands::quick_note::set_quick_note_settings,
            commands::quick_note::get_quick_note_runtime_status,
            commands::quick_note::pick_quick_note_folder,
            commands::quick_note::use_open_folder_quick_notes,
            commands::quick_note::save_quick_note,
            commands::quick_note::get_quick_note_draft,
            commands::quick_note::save_quick_note_draft,
            commands::quick_note::clear_quick_note_draft,
            commands::quick_note::show_quick_note_window,
            commands::quick_note::hide_quick_note_window,
            commands::quick_note::begin_quick_note_drag,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Noteva desktop application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                commands::quick_note::shutdown(app);
            }
        });
}
