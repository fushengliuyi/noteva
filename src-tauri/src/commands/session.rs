use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{State, Window};

/// Only the main window owns the global session row; secondary windows
/// ("noteva-…") must never read or overwrite it.
const MAIN_WINDOW_LABEL: &str = "main";

use crate::error::AppError;
use crate::AppState;

/// One tab in the Hot Exit snapshot. Content is only meaningful for unsaved
/// buffers (untitled drafts and dirty files); clean file tabs can be reopened
/// from disk. Session data lives exclusively in AppData.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTabSnapshot {
    pub path: Option<String>,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub encoding: String,
    #[serde(default)]
    pub eol: String,
    #[serde(default)]
    pub dirty: bool,
    /// Disk sha256 the buffered content was based on at snapshot time.
    #[serde(default)]
    pub base_disk_sha256: String,
    #[serde(default)]
    pub untitled_seq: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub folder: Option<String>,
    pub active_tab: Option<String>,
    #[serde(default = "default_sidebar_open")]
    pub sidebar_open: bool,
    #[serde(default)]
    pub tabs: Vec<SessionTabSnapshot>,
}

fn default_sidebar_open() -> bool {
    true
}

/// Persist the current session. Every path in the snapshot must already be
/// trusted this session: the snapshot is written by our own frontend, but it
/// must never become a way to grant arbitrary paths on the next launch.
#[tauri::command]
pub fn save_session(
    window: Window,
    snapshot: SessionSnapshot,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Ok(());
    }
    {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        if let Some(folder) = snapshot.folder.as_deref() {
            if !allowed.is_allowed(Path::new(folder)) {
                return Err(AppError::PathOutsideWorkspace(folder.to_string()));
            }
        }
        for tab in &snapshot.tabs {
            if let Some(path) = tab.path.as_deref() {
                if !allowed.is_allowed(Path::new(path)) {
                    return Err(AppError::PathOutsideWorkspace(path.to_string()));
                }
            }
        }
    }

    let payload = serde_json::to_string(&snapshot)
        .map_err(|err| AppError::InvalidPath(format!("Serialize session: {err}")))?;
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.save_session(&payload)
}

/// Read the previous session and re-grant the paths it names. Only paths that
/// Noteva itself recorded are granted, and only while they still exist; a
/// deleted file is silently skipped later by the frontend.
#[tauri::command]
pub fn load_session(
    window: Window,
    state: State<'_, AppState>,
) -> Result<Option<SessionSnapshot>, AppError> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Ok(None);
    }
    let raw = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.load_session()?
    };
    let Some(raw) = raw else { return Ok(None) };
    let Ok(snapshot) = serde_json::from_str::<SessionSnapshot>(&raw) else {
        return Ok(None);
    };

    let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
    if let Some(folder) = snapshot.folder.as_deref() {
        if Path::new(folder).is_dir() {
            let _ = allowed.grant(Path::new(folder));
        }
    }
    for tab in &snapshot.tabs {
        if let Some(path) = tab.path.as_deref() {
            if Path::new(path).is_file() {
                let _ = allowed.grant(Path::new(path));
            }
        }
    }
    drop(allowed);

    Ok(Some(snapshot))
}
