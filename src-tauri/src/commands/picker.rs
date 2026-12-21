use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::error::AppError;
use crate::security::display_root_path;
use crate::AppState;

use super::run_blocking;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedPath {
    pub path: String,
    pub is_dir: bool,
    pub name: String,
}

fn authorized_from(canon: &Path) -> AuthorizedPath {
    AuthorizedPath {
        path: display_root_path(canon),
        is_dir: canon.is_dir(),
        name: canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string(),
    }
}

/// Run a blocking native dialog on a blocking-pool thread. Called directly
/// inside an async command, the dialog would park one of Tauri's Tokio worker
/// threads for as long as the user keeps the window open.
async fn run_dialog<T, F>(work: F) -> Result<Option<T>, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Option<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| AppError::Io(std::io::Error::other(err.to_string())))
}

/// Grant the dialog's OS-verified choice and record it as recently opened.
fn grant_chosen(state: &State<'_, AppState>, chosen: Option<PathBuf>) -> Result<Option<AuthorizedPath>, AppError> {
    let Some(path) = chosen else { return Ok(None) };
    let canon = {
        let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.grant(&path)?
    };
    let result = authorized_from(&canon);

    // Only remember files that actually exist. A save-dialog target that has not
    // been written yet becomes a recent entry when the writer records it.
    if !result.is_dir && canon.exists() {
        if let Ok(db) = state.db.lock() {
            let _ = db.record_recent_file(&result.path, &result.name);
        }
    }
    Ok(Some(result))
}

/// Open-file dialog, run by Rust so the chosen path is granted before the
/// frontend ever sees it (the JS dialog plugin's capability is removed).
#[tauri::command]
pub async fn pick_open_file(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("打开文件")
            .add_filter("Markdown", &["md", "markdown"])
            .add_filter("所有文件", &["*"])
            .blocking_pick_file()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;
    grant_chosen(&state, chosen)
}

#[tauri::command]
pub async fn pick_open_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("打开文件夹")
            .blocking_pick_folder()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;
    grant_chosen(&state, chosen)
}

/// Save dialog for an untitled buffer. A name without an extension gets
/// `.md` appended (the buffer is a Markdown document by default). The
/// frontend may pass a full suggested path when a folder is open; split it
/// into a starting directory plus file name so the OS dialog shows it
/// correctly.
#[tauri::command]
pub async fn pick_save_location(
    app: AppHandle,
    default_name: String,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let suggested = if Path::new(&default_name).extension().is_some() {
        default_name
    } else {
        format!("{default_name}.md")
    };
    let suggested_path = Path::new(&suggested);
    let file_name = suggested_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| suggested.clone());
    let directory = suggested_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.to_path_buf());

    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        let mut dialog = dialog_app
            .dialog()
            .file()
            .set_title("保存文件")
            .add_filter("Markdown", &["md", "markdown"])
            .add_filter("所有文件", &["*"])
            .set_file_name(file_name);
        if let Some(directory) = directory {
            dialog = dialog.set_directory(directory);
        }
        dialog
            .blocking_save_file()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;

    // The dialog only pre-fills the *suggested* name. When the user types a
    // fresh name without a suffix (e.g. 「周报」), Windows keeps it extensionless,
    // so the saved document would lose its Markdown identity. Append `.md` to
    // exactly that name; explicit extensions the user typed (notes.txt,
    // query.sql) are left untouched.
    let chosen = chosen.map(|mut path| {
        if path.extension().is_none() {
            path.set_extension("md");
        }
        path
    });
    grant_chosen(&state, chosen)
}

/// Save dialog for HTML export. Like the document save dialog the chosen path
/// is granted server-side, but exports are not recorded as recent notes.
#[tauri::command]
pub async fn pick_export_html_location(
    app: AppHandle,
    default_name: String,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let suggested = if Path::new(&default_name).extension().is_some() {
        default_name
    } else {
        format!("{default_name}.html")
    };
    let suggested_path = Path::new(&suggested);
    let file_name = suggested_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| suggested.clone());
    let directory = suggested_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.to_path_buf());

    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        let mut dialog = dialog_app
            .dialog()
            .file()
            .set_title("导出 HTML")
            .add_filter("HTML", &["html", "htm"])
            .add_filter("所有文件", &["*"])
            .set_file_name(file_name);
        if let Some(directory) = directory {
            dialog = dialog.set_directory(directory);
        }
        dialog
            .blocking_save_file()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;

    let Some(mut path) = chosen else { return Ok(None) };
    if path.extension().is_none() {
        path.set_extension("html");
    }
    let canon = {
        let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.grant(&path)?
    };
    Ok(Some(authorized_from(&canon)))
}

/// Re-authorize a path the frontend already knows about (folder-tree click,
/// recent entry, search result). Trust is NOT granted on request: the path
/// must either already be covered by this session's allow-list or appear in
/// our own recent-files table. Everything else is refused.
#[tauri::command]
pub async fn authorize_path(
    app: AppHandle,
    path: String,
) -> Result<AuthorizedPath, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let requested = PathBuf::from(&path);

        let already_allowed = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.is_allowed(&requested)
        };

        let canon = if already_allowed {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.ensure(&requested)?
        } else {
            let trusted_recent = {
                let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
                db.list_recent_files()?
                    .iter()
                    .any(|r| crate::allowed::same_path(Path::new(&r.path), &requested))
            };
            if !trusted_recent {
                return Err(AppError::PathOutsideWorkspace(path));
            }
            let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.grant(&requested)?
        };

        let result = authorized_from(&canon);
        if !result.is_dir && canon.exists() {
            if let Ok(db) = state.db.lock() {
                // Re-recording also bumps the timestamp, keeping a re-opened
                // recent entry at the top of the list.
                let _ = db.record_recent_file(&result.path, &result.name);
            }
        }
        Ok(result)
    })
    .await
}
