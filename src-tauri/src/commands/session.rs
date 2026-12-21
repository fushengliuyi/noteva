use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Window};

/// Only the main window owns the global session row; secondary windows
/// ("noteva-…") must never read or overwrite it.
const MAIN_WINDOW_LABEL: &str = "main";

use crate::error::AppError;
use crate::AppState;

use super::run_blocking;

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
    /// Pinned tabs stay at the left of their pane and resist accidental close.
    #[serde(default)]
    pub pinned: bool,
    /// Last reading scroll position in pixels. Optional so older snapshots
    /// (written before scroll memory existed) deserialize cleanly.
    #[serde(default)]
    pub scroll_top: f64,
}

/// Saved two-pane split layout. Tab identifiers are absolute paths or
/// `untitled:<n>`; unknown identifiers are ignored by the frontend on restore.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSplitSnapshot {
    #[serde(default = "default_split_ratio")]
    pub ratio: f64,
    #[serde(default = "default_active_pane")]
    pub active_pane: String,
    #[serde(default)]
    pub left_order: Vec<String>,
    #[serde(default)]
    pub right_order: Vec<String>,
    #[serde(default)]
    pub left_active: Option<String>,
    #[serde(default)]
    pub right_active: Option<String>,
}

fn default_split_ratio() -> f64 {
    0.5
}

fn default_active_pane() -> String {
    "left".to_string()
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
    #[serde(default)]
    pub split: Option<SessionSplitSnapshot>,
}

fn default_sidebar_open() -> bool {
    true
}

/// Persist the current session. Every path in the snapshot must already be
/// trusted this session: the snapshot is written by our own frontend, but it
/// must never become a way to grant arbitrary paths on the next launch.
#[tauri::command]
pub async fn save_session(
    window: Window,
    app: AppHandle,
    snapshot: SessionSnapshot,
) -> Result<(), AppError> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Ok(());
    }
    run_blocking(move || {
        let state = app.state::<AppState>();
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
    })
    .await
}

/// Read the previous session and re-grant the paths it names. Only paths that
/// Noteva itself recorded are granted, and only while they still exist; a
/// deleted file is silently skipped later by the frontend.
#[tauri::command]
pub async fn load_session(
    window: Window,
    app: AppHandle,
) -> Result<Option<SessionSnapshot>, AppError> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Ok(None);
    }
    run_blocking(move || {
        let state = app.state::<AppState>();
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
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_snapshot_without_new_fields_deserializes_with_defaults() {
        let raw = r#"{
            "folder": null,
            "activeTab": "a.md",
            "sidebarOpen": true,
            "tabs": [{
                "path": "C:/notes/a.md",
                "fileName": "a.md",
                "content": "",
                "encoding": "utf-8",
                "eol": "lf",
                "dirty": false
            }]
        }"#;
        let snapshot: SessionSnapshot = serde_json::from_str(raw).unwrap();
        assert!(snapshot.split.is_none());
        assert_eq!(snapshot.tabs.len(), 1);
        assert!(!snapshot.tabs[0].pinned);
        assert_eq!(snapshot.tabs[0].scroll_top, 0.0);
    }

    #[test]
    fn snapshot_round_trips_pinned_split_and_scroll() {
        let snapshot = SessionSnapshot {
            folder: None,
            active_tab: Some("a.md".into()),
            sidebar_open: false,
            tabs: vec![SessionTabSnapshot {
                path: Some("C:/notes/a.md".into()),
                file_name: "a.md".into(),
                content: String::new(),
                encoding: "utf-8".into(),
                eol: "lf".into(),
                dirty: false,
                base_disk_sha256: String::new(),
                untitled_seq: None,
                pinned: true,
                scroll_top: 640.5,
            }],
            split: Some(SessionSplitSnapshot {
                ratio: 0.35,
                active_pane: "right".into(),
                left_order: vec!["C:/notes/a.md".into()],
                right_order: vec!["untitled:2".into()],
                left_active: Some("C:/notes/a.md".into()),
                right_active: Some("untitled:2".into()),
            }),
        };
        let raw = serde_json::to_string(&snapshot).unwrap();
        let back: SessionSnapshot = serde_json::from_str(&raw).unwrap();
        assert!(back.tabs[0].pinned);
        assert_eq!(back.tabs[0].scroll_top, 640.5);
        let split = back.split.unwrap();
        assert_eq!(split.ratio, 0.35);
        assert_eq!(split.active_pane, "right");
        assert_eq!(split.left_order, vec!["C:/notes/a.md".to_string()]);
        assert_eq!(split.right_order, vec!["untitled:2".to_string()]);
        assert_eq!(split.right_active.as_deref(), Some("untitled:2"));
    }

    #[test]
    fn partial_split_object_gets_safe_defaults() {
        let raw = r#"{
            "folder": null,
            "activeTab": null,
            "tabs": [],
            "split": {}
        }"#;
        let snapshot: SessionSnapshot = serde_json::from_str(raw).unwrap();
        let split = snapshot.split.unwrap();
        assert_eq!(split.ratio, 0.5);
        assert_eq!(split.active_pane, "left");
        assert!(split.left_order.is_empty());
        assert!(split.right_order.is_empty());
        assert!(split.left_active.is_none());
    }
}
