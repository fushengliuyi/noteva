use std::path::{Path, PathBuf};

use tauri::{AppHandle, State, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

use crate::error::AppError;
use crate::fs::search::{search_roots, SearchMatch};
use crate::fs::tree::{scan_workspace_tree, RootNode};
use crate::fs::watcher::WorkspaceWatcher;
use crate::security::{canonicalize_workspace_root, display_root_path};
use crate::storage::db::{parse_roots, WorkspaceRecord};
use crate::AppState;

fn normalize_root_key(path: &str) -> String {
    let trimmed = path.trim().replace('\\', "/");
    let stripped = trimmed.trim_end_matches('/');
    #[cfg(windows)]
    {
        stripped.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        stripped.to_string()
    }
}

pub(crate) fn workspace_roots(
    state: &State<'_, AppState>,
    workspace_id: &str,
) -> Result<Vec<String>, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    let ws = db
        .get_workspace(workspace_id)?
        .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
    let roots = parse_roots(&ws.roots_json);
    if roots.is_empty() && !ws.root_path.is_empty() && !ws.root_path.starts_with("multi://") {
        Ok(vec![ws.root_path])
    } else {
        Ok(roots)
    }
}

pub(crate) fn primary_workspace_root(
    state: &State<'_, AppState>,
    workspace_id: &str,
) -> Result<String, AppError> {
    let roots = workspace_roots(state, workspace_id)?;
    roots
        .into_iter()
        .next()
        .ok_or_else(|| AppError::InvalidPath("Workspace has no mounted folders".into()))
}

/// Verify that `root_path` is an explicitly authorized root of `workspace_id`
/// and return its canonical filesystem `PathBuf`.
pub(crate) fn resolve_workspace_root(
    state: &State<'_, AppState>,
    workspace_id: &str,
    root_path: &str,
) -> Result<PathBuf, AppError> {
    let roots = workspace_roots(state, workspace_id)?;
    let requested_key = normalize_root_key(root_path);
    let matched = roots
        .iter()
        .find(|r| normalize_root_key(r) == requested_key)
        .cloned()
        .ok_or_else(|| AppError::PathOutsideWorkspace(root_path.to_string()))?;
    canonicalize_workspace_root(Path::new(&matched))
}

fn remount_watcher(app: AppHandle, state: &State<'_, AppState>, workspace_id: &str) {
    let Ok(roots) = workspace_roots(state, workspace_id) else {
        return;
    };
    let watch_pairs: Vec<(String, PathBuf)> = roots
        .into_iter()
        .map(|r| {
            let p = PathBuf::from(&r);
            (r, p)
        })
        .collect();
    if let Ok(watcher) = WorkspaceWatcher::start(
        app,
        workspace_id.to_string(),
        watch_pairs,
        state.expected_writes.clone(),
    ) {
        if let Ok(mut slot) = state.watcher.lock() {
            *slot = Some(watcher);
        }
    }
}

fn root_label(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_string()
}

#[tauri::command]
pub fn open_workspace(
    app: AppHandle,
    root_path: String,
    workspace_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<WorkspaceRecord, AppError> {
    let record = if let Some(ws_id) = workspace_id {
        let existing = {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.touch_workspace(&ws_id)?
        };
        if let Some(rec) = existing {
            rec
        } else {
            let canon = canonicalize_workspace_root(&PathBuf::from(&root_path))?;
            let display_name = canon
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("Workspace")
                .to_string();
            let canon_str = display_root_path(&canon);
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.upsert_workspace(&canon_str, &display_name)?
        }
    } else {
        let canon = canonicalize_workspace_root(&PathBuf::from(&root_path))?;
        let display_name = canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Workspace")
            .to_string();
        let canon_str = display_root_path(&canon);
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.upsert_workspace(&canon_str, &display_name)?
    };

    remount_watcher(app, &state, &record.id);
    Ok(record)
}

#[tauri::command]
pub fn add_workspace_root(
    app: AppHandle,
    workspace_id: String,
    root_path: String,
    state: State<'_, AppState>,
) -> Result<WorkspaceRecord, AppError> {
    let canon = canonicalize_workspace_root(&PathBuf::from(&root_path))?;
    let canon_str = display_root_path(&canon);
    let canon_key = normalize_root_key(&canon_str);

    let record = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        let ws = db
            .get_workspace(&workspace_id)?
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.clone()))?;
        let mut roots = parse_roots(&ws.roots_json);
        if roots.is_empty() && !ws.root_path.is_empty() && !ws.root_path.starts_with("multi://") {
            roots.push(ws.root_path.clone());
        }
        if !roots.iter().any(|r| normalize_root_key(r) == canon_key) {
            roots.push(canon_str);
        }
        db.set_workspace_roots(&workspace_id, &roots)?
    };

    remount_watcher(app, &state, &workspace_id);
    Ok(record)
}

#[tauri::command]
pub fn remove_workspace_root(
    app: AppHandle,
    workspace_id: String,
    root_path: String,
    state: State<'_, AppState>,
) -> Result<WorkspaceRecord, AppError> {
    let remove_key = normalize_root_key(&root_path);
    let record = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        let ws = db
            .get_workspace(&workspace_id)?
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.clone()))?;
        let roots: Vec<String> = parse_roots(&ws.roots_json)
            .into_iter()
            .filter(|r| normalize_root_key(r) != remove_key)
            .collect();
        db.set_workspace_roots(&workspace_id, &roots)?
    };

    remount_watcher(app, &state, &workspace_id);
    Ok(record)
}

#[tauri::command]
pub fn list_recent_workspaces(
    state: State<'_, AppState>,
) -> Result<Vec<WorkspaceRecord>, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.list_recent_workspaces()
}

#[tauri::command]
pub fn set_workspace_pinned(
    workspace_id: String,
    pinned: bool,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.set_workspace_pinned(&workspace_id, pinned)
}

#[tauri::command]
pub fn save_workspace_ui_state(
    workspace_id: String,
    ui_state_json: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.save_ui_state(&workspace_id, &ui_state_json)
}

#[tauri::command]
pub fn remove_recent_workspace(
    workspace_id: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.remove_workspace(&workspace_id)
}

#[tauri::command]
pub fn read_workspace_tree(
    workspace_id: String,
    include_all_files: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Vec<RootNode>, AppError> {
    let roots = workspace_roots(&state, &workspace_id)?;
    let include_all = include_all_files.unwrap_or(false);
    let mut out = Vec::with_capacity(roots.len());
    for root in roots {
        match scan_workspace_tree(&PathBuf::from(&root), include_all) {
            Ok(children) => out.push(RootNode {
                label: root_label(&root),
                path: root,
                missing: false,
                children,
            }),
            Err(_) => out.push(RootNode {
                label: root_label(&root),
                path: root,
                missing: true,
                children: Vec::new(),
            }),
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn search_workspace_text(
    workspace_id: String,
    query: String,
    state: State<'_, AppState>,
) -> Result<Vec<SearchMatch>, AppError> {
    let roots = workspace_roots(&state, &workspace_id)?;
    let paths: Vec<PathBuf> = roots.into_iter().map(PathBuf::from).collect();
    search_roots(&paths, &query)
}

#[tauri::command]
pub fn open_new_window(app: AppHandle) -> Result<(), AppError> {
    let label = format!("noteva-{}", &Uuid::new_v4().to_string()[..8]);
    WebviewWindowBuilder::new(&app, label, WebviewUrl::App("index.html".into()))
        .title("Noteva")
        .inner_size(1280.0, 840.0)
        .min_inner_size(900.0, 600.0)
        .build()
        .map_err(|e| AppError::InvalidPath(format!("Open window failed: {e}")))?;
    Ok(())
}
