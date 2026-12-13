use tauri::State;

use crate::commands::workspace::resolve_workspace_root;
use crate::error::AppError;
use crate::fs::atomic::{read_text_document, write_file_atomic, WriteDocumentPayload};
use crate::security::resolve_new_within;
use crate::storage::db::SnapshotRecord;
use crate::AppState;

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn create_snapshot(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    content: String,
    encoding: String,
    trigger_reason: String,
    label: Option<String>,
    pinned: Option<bool>,
    state: State<'_, AppState>,
) -> Result<SnapshotRecord, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.create_snapshot(
        &workspace_id,
        &root_path,
        &rel_path,
        &content,
        &encoding,
        &trigger_reason,
        label.as_deref(),
        pinned.unwrap_or(false),
    )
}

#[tauri::command]
pub fn list_snapshots(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<Vec<SnapshotRecord>, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.list_snapshots(&workspace_id, &root_path, &rel_path)
}

#[tauri::command]
pub fn read_snapshot_content(
    snapshot_id: String,
    state: State<'_, AppState>,
) -> Result<String, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.read_snapshot_text(&snapshot_id)
}

#[tauri::command]
pub fn set_snapshot_pinned(
    snapshot_id: String,
    pinned: bool,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.set_snapshot_pinned(&snapshot_id, pinned)
}

#[tauri::command]
pub fn restore_snapshot(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    snapshot_id: String,
    eol: String,
    encoding: String,
    state: State<'_, AppState>,
) -> Result<WriteDocumentPayload, AppError> {
    let root = resolve_workspace_root(&state, &workspace_id, &root_path)?;
    let restored_text = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.read_snapshot_text(&snapshot_id)?
    };

    let target = resolve_new_within(&root, &rel_path)?;
    // Always preserve current state before restoring so recovery is 100% reversible.
    if target.exists() {
        if let Ok(current) = read_text_document(&target) {
            if let Ok(db) = state.db.lock() {
                let _ = db.create_snapshot(
                    &workspace_id,
                    &root_path,
                    &rel_path,
                    &current.content,
                    &current.encoding,
                    "pre_restore",
                    Some("版本恢复前自动备份"),
                    false,
                );
            }
        }
    }

    write_file_atomic(
        &target,
        &restored_text,
        &eol,
        &encoding,
        None,
        Some(&state.expected_writes),
    )
}
