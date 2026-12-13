use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::error::AppError;
use crate::security::display_root_path;
use crate::AppState;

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

fn pick(app: &AppHandle, title: &str, folder: bool) -> Option<PathBuf> {
    let dialog = app.dialog().file().set_title(title);
    let picked = if folder {
        dialog.blocking_pick_folder()
    } else {
        dialog.blocking_pick_file()
    }?;
    picked.into_path().ok()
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
    let chosen = pick(&app, "打开文件", false);
    grant_chosen(&state, chosen)
}

#[tauri::command]
pub async fn pick_open_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let chosen = pick(&app, "打开文件夹", true);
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
    let mut dialog = app.dialog().file().set_title("保存文件").set_file_name(file_name);
    if let Some(parent) = suggested_path.parent() {
        if !parent.as_os_str().is_empty() {
            dialog = dialog.set_directory(parent);
        }
    }
    let chosen = dialog.blocking_save_file();
    let chosen = chosen.and_then(|picked| picked.into_path().ok());
    grant_chosen(&state, chosen)
}

/// Re-authorize a path the frontend already knows about (folder-tree click,
/// recent entry, search result). Trust is NOT granted on request: the path
/// must either already be covered by this session's allow-list or appear in
/// our own recent-files table. Everything else is refused.
#[tauri::command]
pub fn authorize_path(path: String, state: State<'_, AppState>) -> Result<AuthorizedPath, AppError> {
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
            // Re-recording also bumps the timestamp, keeping a re-opened recent
            // entry at the top of the list.
            let _ = db.record_recent_file(&result.path, &result.name);
        }
    }
    Ok(result)
}
