use std::fs;

use tauri::State;

use crate::commands::workspace::resolve_workspace_root;
use crate::error::AppError;
use crate::fs::assets::{save_image_asset_to_workspace, SavedImageAsset};
use crate::fs::atomic::{
    read_text_document, write_file_atomic, ReadDocumentPayload, WriteDocumentPayload,
};
use crate::security::{resolve_existing_within, resolve_new_within};
use crate::storage::db::{now_ms, CrashDraftRecord};
use crate::AppState;

#[tauri::command]
pub fn read_document(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<ReadDocumentPayload, AppError> {
    let root = resolve_workspace_root(&state, &workspace_id, &root_path)?;
    let target = resolve_existing_within(&root, &rel_path)?;
    read_text_document(&target)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn save_document_atomic(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    content: String,
    eol: String,
    encoding: String,
    expected_disk_sha256: Option<String>,
    state: State<'_, AppState>,
) -> Result<WriteDocumentPayload, AppError> {
    let root = resolve_workspace_root(&state, &workspace_id, &root_path)?;
    let target = resolve_new_within(&root, &rel_path)?;
    let result = write_file_atomic(
        &target,
        &content,
        &eol,
        &encoding,
        expected_disk_sha256.as_deref(),
        Some(&state.expected_writes),
    )?;
    if let Ok(db) = state.db.lock() {
        let _ = db.clear_crash_draft(&workspace_id, &root_path, &rel_path);
    }
    Ok(result)
}

#[tauri::command]
pub fn create_entry(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    is_dir: bool,
    initial_content: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let root = resolve_workspace_root(&state, &workspace_id, &root_path)?;
    let target = resolve_new_within(&root, &rel_path)?;
    if target.exists() {
        return Err(AppError::InvalidPath(format!(
            "Entry already exists: {}",
            rel_path
        )));
    }
    if is_dir {
        fs::create_dir_all(&target)?;
    } else {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        write_file_atomic(
            &target,
            initial_content.as_deref().unwrap_or(""),
            "lf",
            "utf-8",
            None,
            Some(&state.expected_writes),
        )?;
    }
    Ok(())
}

#[tauri::command]
pub fn rename_entry(
    workspace_id: String,
    root_path: String,
    old_rel_path: String,
    new_rel_path: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let root = resolve_workspace_root(&state, &workspace_id, &root_path)?;
    let src = resolve_existing_within(&root, &old_rel_path)?;
    let dst = resolve_new_within(&root, &new_rel_path)?;
    if dst.exists() {
        return Err(AppError::InvalidPath(format!(
            "Target already exists: {}",
            new_rel_path
        )));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(src, dst)?;
    if let Ok(db) = state.db.lock() {
        let _ = db.migrate_snapshot_path(&workspace_id, &root_path, &old_rel_path, &new_rel_path);
    }
    Ok(())
}

#[tauri::command]
pub fn trash_entry(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let root = resolve_workspace_root(&state, &workspace_id, &root_path)?;
    let target = resolve_existing_within(&root, &rel_path)?;
    if target.is_file() {
        if let Ok(doc) = read_text_document(&target) {
            if let Ok(db) = state.db.lock() {
                let _ = db.create_snapshot(
                    &workspace_id,
                    &root_path,
                    &rel_path,
                    &doc.content,
                    &doc.encoding,
                    "pre_delete",
                    Some("移入回收站前备份"),
                    false,
                );
            }
        }
    }
    trash::delete(target).map_err(|e| AppError::Trash(e.to_string()))
}

#[tauri::command]
pub fn save_image_asset(
    workspace_id: String,
    root_path: String,
    doc_rel_path: String,
    original_name: String,
    base64_data: String,
    state: State<'_, AppState>,
) -> Result<SavedImageAsset, AppError> {
    let root = resolve_workspace_root(&state, &workspace_id, &root_path)?;
    save_image_asset_to_workspace(&root, &doc_rel_path, &original_name, &base64_data)
}

#[tauri::command]
pub fn write_crash_draft(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    content: String,
    base_disk_sha256: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.write_crash_draft(&CrashDraftRecord {
        workspace_id,
        root_path,
        rel_path,
        content,
        base_disk_sha256,
        updated_at: now_ms(),
    })
}

#[tauri::command]
pub fn list_crash_drafts(
    workspace_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<CrashDraftRecord>, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.list_crash_drafts(&workspace_id)
}

#[tauri::command]
pub fn clear_crash_draft(
    workspace_id: String,
    root_path: String,
    rel_path: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.clear_crash_draft(&workspace_id, &root_path, &rel_path)
}
