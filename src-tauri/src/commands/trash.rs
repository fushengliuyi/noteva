use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use crate::allowed::AllowedPaths;
use crate::error::AppError;
use crate::fs::atomic::write_binary_atomic;
use crate::fs::trash::{
    copy_regular_file, copy_tree_into, clear_readonly_flag, expires_at_for, metadata_is_link,
    refill_tree, remove_path_force, remove_quietly, rename_with_retries, trash_io, trash_root_join,
    unique_conflict_name,
};
use crate::security::display_root_path;
use crate::storage::db::{now_ms, AppDb, TrashEntryRecord};
use crate::AppState;

use super::paths::remove_document_records;
use super::run_blocking;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrashEntry {
    pub id: String,
    pub display_name: String,
    pub original_path: String,
    pub kind: String,
    pub root_path: Option<String>,
    pub deleted_at: i64,
    pub expires_at: Option<i64>,
    pub size_bytes: u64,
    pub child_count: u64,
    pub payload_missing: bool,
    pub can_restore_in_place: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreTrashPayload {
    pub entry_id: String,
    pub restored_path: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renamed_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EmptyTrashPayload {
    pub purged_count: u64,
    pub freed_bytes: u64,
    pub failed_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupTrashPayload {
    pub purged_count: u64,
    pub freed_bytes: u64,
    pub failed_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrashSettings {
    pub retention_days: Option<u32>,
}

pub(crate) struct ResolvedTrashSource {
    pub link_path: PathBuf,
    pub is_dir: bool,
    pub display_name: String,
    pub original_path: String,
    pub root_path: Option<String>,
    pub can_restore_in_place: bool,
}

fn path_in_scope(key: &str, root_key: &str) -> bool {
    !root_key.is_empty() && (key == root_key || key.starts_with(&format!("{root_key}/")))
}

fn longest_folder_root(allowed: &AllowedPaths, original_path: &str) -> Option<String> {
    let key = crate::allowed::path_key(Path::new(original_path));
    let mut best: Option<(usize, String)> = None;
    for root in allowed.folder_roots() {
        let display = display_root_path(&root);
        let root_key = crate::allowed::path_key(Path::new(&display));
        if path_in_scope(&key, &root_key) {
            let length = root_key.len();
            if best.as_ref().map(|(best_len, _)| length > *best_len).unwrap_or(true) {
                best = Some((length, display));
            }
        }
    }
    best.map(|(_, display)| display)
}

pub(crate) fn resolve_trash_source(
    allowed: &AllowedPaths,
    path: &str,
) -> Result<ResolvedTrashSource, AppError> {
    let checked = allowed.ensure_no_follow_final(Path::new(path))?;
    if checked.is_symlink {
        return Err(AppError::TrashLinkUnsupported);
    }
    let link_path = checked.link_path;
    let meta = match fs::symlink_metadata(&link_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Err(AppError::TrashSourceMissing),
        Err(err) => return Err(trash_io(err)),
    };
    if metadata_is_link(&meta) {
        return Err(AppError::TrashLinkUnsupported);
    }
    if !meta.is_file() && !meta.is_dir() {
        return Err(AppError::TrashLinkUnsupported);
    }
    let display_name = link_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| AppError::InvalidPath(path.to_string()))?;
    let original_path = display_root_path(&link_path);
    let root_path = longest_folder_root(allowed, &original_path);
    let can_restore_in_place = link_path
        .parent()
        .map(|parent| parent.exists() && allowed.ensure(parent).is_ok())
        .unwrap_or(false);
    Ok(ResolvedTrashSource {
        link_path,
        is_dir: meta.is_dir(),
        display_name,
        original_path,
        root_path,
        can_restore_in_place,
    })
}

fn payload_is_present(payload: &Path, kind: &str) -> bool {
    match fs::symlink_metadata(payload) {
        Ok(meta) if !metadata_is_link(&meta) => match kind {
            "file" => meta.is_file(),
            "dir" => meta.is_dir(),
            _ => false,
        },
        _ => false,
    }
}

fn entry_from_record(
    record: &TrashEntryRecord,
    payload_missing: bool,
    can_restore_in_place: bool,
) -> TrashEntry {
    TrashEntry {
        id: record.id.clone(),
        display_name: record.display_name.clone(),
        original_path: record.original_path.clone(),
        kind: record.kind.clone(),
        root_path: record.root_path.clone(),
        deleted_at: record.deleted_at,
        expires_at: record.expires_at,
        size_bytes: record.size_bytes.max(0) as u64,
        child_count: record.child_count.max(0) as u64,
        payload_missing,
        can_restore_in_place,
    }
}

fn can_restore_in_place(allowed: &AllowedPaths, record: &TrashEntryRecord) -> bool {
    Path::new(&record.original_path)
        .parent()
        .map(|parent| parent.exists() && allowed.ensure(parent).is_ok())
        .unwrap_or(false)
}

fn payload_missing_for(db: &AppDb, record: &TrashEntryRecord) -> bool {
    let trash_root = db.app_data_dir().join("trash");
    let Ok(payload) = trash_root_join(&trash_root, &record.payload_name) else {
        return true;
    };
    !payload_is_present(&payload, &record.kind)
}

pub(crate) fn list_trash_core(
    db: &AppDb,
    allowed: &AllowedPaths,
) -> Result<Vec<TrashEntry>, AppError> {
    let records = db.list_trash_entries()?;
    Ok(records
        .iter()
        .map(|record| {
            entry_from_record(
                record,
                payload_missing_for(db, record),
                can_restore_in_place(allowed, record),
            )
        })
        .collect())
}

pub(crate) fn trash_entry_resolved(
    db: &AppDb,
    source: ResolvedTrashSource,
    now: i64,
) -> Result<TrashEntry, AppError> {
    let trash_root = db.app_data_dir().join("trash");
    let staging_root = trash_root.join(".staging");
    fs::create_dir_all(&staging_root).map_err(trash_io)?;
    let retention = db.get_trash_retention_days()?;
    let id = Uuid::new_v4().to_string();
    let payload_name = Uuid::new_v4().to_string();
    let staging_path = staging_root.join(format!("{payload_name}.tmp"));

    let (kind, size_bytes, child_count) = if source.is_dir {
        match copy_tree_into(&source.link_path, &staging_path) {
            Ok(stats) => ("dir", stats.size_bytes, stats.child_count),
            Err(err) => {
                remove_quietly(&staging_path);
                return Err(err);
            }
        }
    } else {
        match copy_regular_file(&source.link_path, &staging_path) {
            Ok(size_bytes) => ("file", size_bytes, 0),
            Err(err) => {
                remove_quietly(&staging_path);
                return Err(err);
            }
        }
    };

    let payload_path = match trash_root_join(&trash_root, &payload_name) {
        Ok(path) => path,
        Err(err) => {
            remove_quietly(&staging_path);
            return Err(err);
        }
    };
    if let Err(err) = rename_with_retries(&staging_path, &payload_path) {
        remove_quietly(&staging_path);
        return Err(trash_io(err));
    }

    let record = TrashEntryRecord {
        id: id.clone(),
        original_path: source.original_path.clone(),
        original_path_key: crate::allowed::path_key(Path::new(&source.original_path)),
        display_name: source.display_name.clone(),
        kind: kind.to_string(),
        root_path: source.root_path.clone(),
        deleted_at: now,
        expires_at: expires_at_for(now, retention),
        size_bytes: size_bytes.min(i64::MAX as u64) as i64,
        child_count: child_count.min(i64::MAX as u64) as i64,
        payload_name: payload_name.clone(),
    };
    if let Err(err) = db.insert_trash_entry(&record) {
        remove_quietly(&payload_path);
        return Err(err);
    }

    if source.is_dir {
        if let Err(err) = remove_path_force(&source.link_path) {
            match refill_tree(&source.link_path, &payload_path) {
                Ok(()) => {
                    let _ = db.delete_trash_entry(&id);
                    remove_quietly(&payload_path);
                    return Err(trash_io(err));
                }
                Err(_) => {
                    return Err(trash_io(format!(
                        "{err}；源目录可能不完整，完整副本已保留在回收站，可还原到原位置或新位置"
                    )));
                }
            }
        }
    } else {
        let original_permissions = fs::symlink_metadata(&source.link_path)
            .ok()
            .map(|meta| meta.permissions());
        if original_permissions
            .as_ref()
            .map(|permissions| permissions.readonly())
            .unwrap_or(false)
        {
            clear_readonly_flag(&source.link_path);
        }
        if let Err(err) = fs::remove_file(&source.link_path) {
            if let Some(permissions) = original_permissions {
                if permissions.readonly() {
                    let _ = fs::set_permissions(&source.link_path, permissions);
                }
            }
            let _ = db.delete_trash_entry(&id);
            remove_quietly(&payload_path);
            return Err(trash_io(err));
        }
    }

    remove_document_records(db, &source.link_path);
    Ok(entry_from_record(
        &record,
        false,
        source.can_restore_in_place,
    ))
}

fn resolve_restore_target(
    allowed: &AllowedPaths,
    record: &TrashEntryRecord,
    target_dir: Option<&str>,
) -> Result<PathBuf, AppError> {
    let original_parent = Path::new(&record.original_path).parent();
    match target_dir {
        None => {
            let parent = original_parent.ok_or(AppError::TrashParentMissing)?;
            if !parent.is_dir() {
                return Err(AppError::TrashParentMissing);
            }
            let resolved = allowed
                .ensure(parent)
                .map_err(|_| AppError::TrashNotAuthorized)?;
            if !resolved.is_dir() {
                return Err(AppError::TrashParentMissing);
            }
            Ok(resolved)
        }
        Some(dir) => {
            if dir.trim().is_empty() {
                return Err(AppError::TrashTargetNotAuthorized);
            }
            let resolved = allowed
                .ensure(Path::new(dir))
                .map_err(|_| AppError::TrashTargetNotAuthorized)?;
            if !resolved.is_dir() {
                return Err(AppError::TrashTargetNotAuthorized);
            }
            Ok(resolved)
        }
    }
}

fn move_payload_to_staging(trash_root: &Path, payload: &Path) -> Option<PathBuf> {
    let staging_root = trash_root.join(".staging");
    if let Err(err) = fs::create_dir_all(&staging_root) {
        eprintln!("[noteva-trash] create staging failed: {err}");
        return None;
    }
    let staged = staging_root.join(format!("restore-{}.tmp", Uuid::new_v4()));
    match rename_with_retries(payload, &staged) {
        Ok(()) => Some(staged),
        Err(err) => {
            eprintln!("[noteva-trash] staging restored payload failed: {err}");
            None
        }
    }
}

fn write_file_restore(
    payload: &Path,
    target_parent: &Path,
    display_name: &str,
) -> Result<(String, PathBuf), AppError> {
    let chosen = unique_conflict_name(target_parent, display_name, "file")?;
    let target = target_parent.join(&chosen);
    let bytes = fs::read(payload).map_err(trash_io)?;
    write_binary_atomic(&target, &bytes).map_err(trash_io)?;
    Ok((chosen, target))
}

fn write_dir_restore(
    payload: &Path,
    target_parent: &Path,
    display_name: &str,
) -> Result<(String, PathBuf), AppError> {
    let mut chosen = unique_conflict_name(target_parent, display_name, "dir")?;
    let temp_dir = target_parent.join(format!(".noteva-restore-{}.tmp", Uuid::new_v4()));
    if let Err(err) = copy_tree_into(payload, &temp_dir) {
        remove_quietly(&temp_dir);
        return Err(err);
    }
    let mut target = target_parent.join(&chosen);
    if let Err(first_err) = rename_with_retries(&temp_dir, &target) {
        if !target.exists() {
            remove_quietly(&temp_dir);
            return Err(trash_io(first_err));
        }
        // A concurrent entry claimed the name after the conflict probe: pick
        // a fresh `(n)` once, then refuse rather than overwrite.
        let next_name = match unique_conflict_name(target_parent, display_name, "dir") {
            Ok(name) => name,
            Err(err) => {
                remove_quietly(&temp_dir);
                return Err(err);
            }
        };
        let next_target = target_parent.join(&next_name);
        match rename_with_retries(&temp_dir, &next_target) {
            Ok(()) => {
                chosen = next_name;
                target = next_target;
            }
            Err(second_err) => {
                remove_quietly(&temp_dir);
                if next_target.exists() {
                    return Err(AppError::TrashConflict);
                }
                return Err(trash_io(second_err));
            }
        }
    }
    Ok((chosen, target))
}

pub(crate) fn restore_trash_core(
    db: &AppDb,
    allowed: &AllowedPaths,
    id: &str,
    target_dir: Option<&str>,
) -> Result<RestoreTrashPayload, AppError> {
    let record = db.get_trash_entry(id)?.ok_or(AppError::TrashNotFound)?;
    let trash_root = db.app_data_dir().join("trash");
    let payload = trash_root_join(&trash_root, &record.payload_name)?;
    if !payload_is_present(&payload, &record.kind) {
        return Err(AppError::TrashPayloadMissing);
    }
    let target_parent = resolve_restore_target(allowed, &record, target_dir)?;
    let (chosen_name, target_path) = if record.kind == "dir" {
        write_dir_restore(&payload, &target_parent, &record.display_name)?
    } else {
        write_file_restore(&payload, &target_parent, &record.display_name)?
    };

    // Move the payload aside first so a row-delete failure can put it back,
    // while a payload-removal failure still never blocks removing the row
    // (leftovers are collected at startup). Startup clears `.staging/` too.
    let staged_payload = move_payload_to_staging(&trash_root, &payload);
    match db.delete_trash_entry(&record.id) {
        Ok(_) => {
            if let Some(staged) = staged_payload {
                remove_quietly(&staged);
            }
        }
        Err(err) => {
            remove_quietly(&target_path);
            if let Some(staged) = staged_payload {
                let _ = rename_with_retries(&staged, &payload);
            }
            return Err(err);
        }
    }

    let display_name = record.display_name.clone();
    let renamed_to = if chosen_name == display_name {
        None
    } else {
        Some(chosen_name)
    };
    Ok(RestoreTrashPayload {
        entry_id: record.id,
        restored_path: display_root_path(&target_path),
        display_name,
        renamed_to,
    })
}

fn purge_record(db: &AppDb, record: &TrashEntryRecord) -> Result<(), AppError> {
    let trash_root = db.app_data_dir().join("trash");
    let payload = match trash_root_join(&trash_root, &record.payload_name) {
        Ok(path) => Some(path),
        Err(AppError::TrashPayloadMissing) => None,
        Err(err) => return Err(err),
    };
    if let Some(payload) = payload {
        remove_path_force(&payload).map_err(trash_io)?;
    }
    db.delete_trash_entry(&record.id)?;
    Ok(())
}

pub(crate) fn purge_trash_core(db: &AppDb, id: &str) -> Result<(), AppError> {
    let record = db.get_trash_entry(id)?.ok_or(AppError::TrashNotFound)?;
    purge_record(db, &record)
}

fn purge_many(db: &AppDb, records: Vec<TrashEntryRecord>) -> (u64, u64, u64) {
    let mut purged_count = 0u64;
    let mut freed_bytes = 0u64;
    let mut failed_count = 0u64;
    for record in records {
        match purge_record(db, &record) {
            Ok(()) => {
                purged_count += 1;
                freed_bytes = freed_bytes.saturating_add(record.size_bytes.max(0) as u64);
            }
            Err(err) => {
                failed_count += 1;
                eprintln!("[noteva-trash] purge {} failed: {err}", record.id);
            }
        }
    }
    (purged_count, freed_bytes, failed_count)
}

pub(crate) fn empty_trash_core(db: &AppDb) -> Result<EmptyTrashPayload, AppError> {
    let records = db.list_trash_entries()?;
    let (purged_count, freed_bytes, failed_count) = purge_many(db, records);
    Ok(EmptyTrashPayload {
        purged_count,
        freed_bytes,
        failed_count,
    })
}

pub(crate) fn cleanup_expired_trash_core(
    db: &AppDb,
    now: i64,
) -> Result<CleanupTrashPayload, AppError> {
    let records = db.list_expired_trash_entries(now)?;
    let (purged_count, freed_bytes, failed_count) = purge_many(db, records);
    Ok(CleanupTrashPayload {
        purged_count,
        freed_bytes,
        failed_count,
    })
}

pub(crate) fn get_trash_settings_core(db: &AppDb) -> Result<TrashSettings, AppError> {
    Ok(TrashSettings {
        retention_days: db.get_trash_retention_days()?,
    })
}

pub(crate) fn set_trash_settings_core(
    db: &AppDb,
    retention_days: Option<u32>,
) -> Result<TrashSettings, AppError> {
    db.set_trash_retention_days(retention_days)?;
    get_trash_settings_core(db)
}

/// Background startup sweep: expired entries, orphan payloads not referenced
/// by any row, and any leftover `.staging/` contents. Failures are logged and
/// never panic or block window creation.
pub(crate) fn startup_cleanup_core(db: &AppDb, now: i64) -> Result<(), AppError> {
    let _ = cleanup_expired_trash_core(db, now)?;
    let trash_root = db.app_data_dir().join("trash");
    if !trash_root.is_dir() {
        return Ok(());
    }

    let staging_root = trash_root.join(".staging");
    if staging_root.is_dir() {
        match fs::read_dir(&staging_root) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    if let Err(err) = remove_path_force(&entry.path()) {
                        eprintln!(
                            "[noteva-trash] clear staging {} failed: {err}",
                            entry.path().display()
                        );
                    }
                }
            }
            Err(err) => eprintln!("[noteva-trash] read staging failed: {err}"),
        }
    }

    let known: HashSet<String> = db
        .list_trash_entries()?
        .into_iter()
        .map(|record| record.payload_name)
        .collect();
    match fs::read_dir(&trash_root) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name == ".staging" || known.contains(&name) {
                    continue;
                }
                match remove_path_force(&entry.path()) {
                    Ok(()) => eprintln!("[noteva-trash] removed orphan payload {name}"),
                    Err(err) => eprintln!("[noteva-trash] remove orphan {name} failed: {err}"),
                }
            }
        }
        Err(err) => eprintln!("[noteva-trash] read trash root failed: {err}"),
    }
    Ok(())
}

#[tauri::command]
pub async fn trash_entry(app: AppHandle, path: String) -> Result<TrashEntry, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let source = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            resolve_trash_source(&allowed, &path)?
        };
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        trash_entry_resolved(&db, source, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn list_trash(app: AppHandle) -> Result<Vec<TrashEntry>, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        list_trash_core(&db, &allowed)
    })
    .await
}

#[tauri::command]
pub async fn restore_trash(
    app: AppHandle,
    id: String,
    target_dir: Option<String>,
) -> Result<RestoreTrashPayload, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        restore_trash_core(&db, &allowed, &id, target_dir.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn purge_trash(app: AppHandle, id: String) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        purge_trash_core(&db, &id)
    })
    .await
}

#[tauri::command]
pub async fn empty_trash(app: AppHandle) -> Result<EmptyTrashPayload, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        empty_trash_core(&db)
    })
    .await
}

#[tauri::command]
pub async fn cleanup_expired_trash(app: AppHandle) -> Result<CleanupTrashPayload, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        cleanup_expired_trash_core(&db, now_ms())
    })
    .await
}

#[tauri::command]
pub async fn get_trash_settings(app: AppHandle) -> Result<TrashSettings, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        get_trash_settings_core(&db)
    })
    .await
}

#[tauri::command]
pub async fn set_trash_settings(
    app: AppHandle,
    retention_days: Option<u32>,
) -> Result<TrashSettings, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        set_trash_settings_core(&db, retention_days)
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use super::{
        cleanup_expired_trash_core, empty_trash_core, get_trash_settings_core, list_trash_core,
        purge_trash_core, resolve_trash_source, restore_trash_core, set_trash_settings_core,
        startup_cleanup_core, trash_entry_resolved,
    };
    use crate::allowed::AllowedPaths;
    use crate::error::AppError;
    use crate::fs::trash::clear_readonly_flag;
    use crate::storage::db::AppDb;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-trash-cmd-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn setup() -> (PathBuf, PathBuf, AppDb, AllowedPaths) {
        let appdata = temp_dir("app");
        let root = temp_dir("root");
        let db = AppDb::open(&appdata).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();
        (appdata, root, db, allowed)
    }

    fn cleanup(appdata: &Path, root: &Path, db: AppDb) {
        drop(db);
        let _ = fs::remove_dir_all(appdata);
        let _ = fs::remove_dir_all(root);
    }

    fn delete(db: &AppDb, allowed: &AllowedPaths, path: &Path, now: i64) -> super::TrashEntry {
        let source = resolve_trash_source(allowed, &path.to_string_lossy()).unwrap();
        trash_entry_resolved(db, source, now).unwrap()
    }

    #[test]
    fn delete_and_restore_file_preserves_bytes_and_row_metadata() {
        let (appdata, root, db, allowed) = setup();
        let file = root.join("note.md");
        let bytes = b"\xEF\xBB\xBFline1\r\nline2\n\0tail".to_vec();
        fs::write(&file, &bytes).unwrap();

        let entry = delete(&db, &allowed, &file, 1_000);
        assert_eq!(entry.kind, "file");
        assert_eq!(entry.display_name, "note.md");
        assert_eq!(entry.size_bytes, bytes.len() as u64);
        assert_eq!(entry.child_count, 0);
        assert_eq!(entry.expires_at, Some(1_000 + 30 * 86_400_000));
        assert!(!entry.payload_missing);
        assert!(entry.can_restore_in_place);
        assert_eq!(
            entry.root_path.as_deref(),
            Some(crate::security::display_root_path(&fs::canonicalize(&root).unwrap()).as_str())
        );
        assert!(!file.exists());

        let listed = list_trash_core(&db, &allowed).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0], entry);

        // Simulated restart: rows and payloads persist; fresh allow-list
        // rejects in-place restore until the user grants the folder again.
        drop(db);
        let db = AppDb::open(&appdata).unwrap();
        let fresh_allowed = AllowedPaths::default();
        let persisted = list_trash_core(&db, &fresh_allowed).unwrap();
        assert_eq!(persisted.len(), 1);
        assert!(!persisted[0].can_restore_in_place);
        assert!(matches!(
            restore_trash_core(&db, &fresh_allowed, &entry.id, None),
            Err(AppError::TrashNotAuthorized)
        ));

        let restored = restore_trash_core(&db, &allowed, &entry.id, None).unwrap();
        assert_eq!(restored.entry_id, entry.id);
        assert_eq!(restored.display_name, "note.md");
        assert_eq!(restored.renamed_to, None);
        assert!(restored.restored_path.ends_with("note.md"));
        assert_eq!(fs::read(&file).unwrap(), bytes);
        assert!(db.get_trash_entry(&entry.id).unwrap().is_none());
        assert!(list_trash_core(&db, &allowed).unwrap().is_empty());
        cleanup(&appdata, &root, db);
    }

    #[test]
    fn delete_and_restore_folder_includes_empty_dirs_and_readonly_files() {
        let (appdata, root, db, allowed) = setup();
        let folder = root.join("Docs");
        fs::create_dir_all(folder.join("nested/empty")).unwrap();
        fs::write(folder.join("a.txt"), b"hello").unwrap();
        let readonly = folder.join("readonly.txt");
        fs::write(&readonly, b"rodata").unwrap();
        let mut perms = fs::metadata(&readonly).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&readonly, perms).unwrap();

        let entry = delete(&db, &allowed, &folder, 2_000);
        assert_eq!(entry.kind, "dir");
        assert_eq!(entry.size_bytes, 5 + 6);
        assert_eq!(entry.child_count, 2);
        assert!(!folder.exists());

        fs::create_dir_all(folder.join("nested/empty")).unwrap();
        fs::write(folder.join("blocker.txt"), b"existing").unwrap();
        let restored = restore_trash_core(&db, &allowed, &entry.id, None).unwrap();
        assert_eq!(restored.display_name, "Docs");
        assert_eq!(restored.renamed_to.as_deref(), Some("Docs (2)"));
        let renamed = root.join("Docs (2)");
        assert_eq!(fs::read(renamed.join("a.txt")).unwrap(), b"hello");
        assert_eq!(fs::read(renamed.join("readonly.txt")).unwrap(), b"rodata");
        assert!(renamed.join("nested/empty").is_dir());
        // Existing original folder was never overwritten.
        assert_eq!(fs::read(folder.join("blocker.txt")).unwrap(), b"existing");
        // Restored does not carry the readonly attribute.
        assert!(!fs::metadata(renamed.join("readonly.txt"))
            .unwrap()
            .permissions()
            .readonly());
        clear_readonly_flag(&renamed.join("readonly.txt"));
        assert!(!fs::metadata(renamed.join("readonly.txt"))
            .unwrap()
            .permissions()
            .readonly());
        cleanup(&appdata, &root, db);
    }

    #[test]
    fn empty_folder_roundtrips_with_zero_stats() {
        let (appdata, root, db, allowed) = setup();
        let folder = root.join("Empty");
        fs::create_dir_all(&folder).unwrap();
        let entry = delete(&db, &allowed, &folder, 3_000);
        assert_eq!(entry.kind, "dir");
        assert_eq!(entry.size_bytes, 0);
        assert_eq!(entry.child_count, 0);
        assert!(!folder.exists());
        let restored = restore_trash_core(&db, &allowed, &entry.id, None).unwrap();
        assert_eq!(restored.renamed_to, None);
        assert!(folder.is_dir());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
        cleanup(&appdata, &root, db);
    }

    #[test]
    fn restore_conflict_increments_parenthesized_names_without_overwriting() {
        let (appdata, root, db, allowed) = setup();
        let file = root.join("report.md");
        fs::write(&file, b"original-A").unwrap();
        let entry = delete(&db, &allowed, &file, 4_000);
        fs::write(&file, b"new-B").unwrap();
        fs::write(root.join("report (2).md"), b"new-C").unwrap();

        let restored = restore_trash_core(&db, &allowed, &entry.id, None).unwrap();
        assert_eq!(restored.entry_id, entry.id);
        assert_eq!(restored.renamed_to.as_deref(), Some("report (3).md"));
        assert_eq!(fs::read(&file).unwrap(), b"new-B");
        assert_eq!(fs::read(root.join("report (2).md")).unwrap(), b"new-C");
        assert_eq!(fs::read(root.join("report (3).md")).unwrap(), b"original-A");
        cleanup(&appdata, &root, db);
    }

    #[test]
    fn restore_errors_for_parent_missing_target_unauthorized_and_missing_payload() {
        let (appdata, root, db, allowed) = setup();
        let nested = root.join("sub");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("a.md");
        fs::write(&file, b"data").unwrap();
        let entry = delete(&db, &allowed, &file, 5_000);
        fs::remove_dir(&nested).unwrap();

        assert!(matches!(
            restore_trash_core(&db, &allowed, &entry.id, None),
            Err(AppError::TrashParentMissing)
        ));

        let target = temp_dir("target");
        assert!(matches!(
            restore_trash_core(&db, &allowed, &entry.id, Some(&target.to_string_lossy())),
            Err(AppError::TrashTargetNotAuthorized)
        ));
        let mut allowed_with_target = AllowedPaths::default();
        allowed_with_target.grant(&target).unwrap();
        let restored = restore_trash_core(
            &db,
            &allowed_with_target,
            &entry.id,
            Some(&target.to_string_lossy()),
        )
        .unwrap();
        assert_eq!(fs::read(target.join("a.md")).unwrap(), b"data");
        assert_eq!(restored.renamed_to, None);

        let second = root.join("second.md");
        fs::write(&second, b"second").unwrap();
        let second_entry = delete(&db, &allowed, &second, 6_000);
        assert!(matches!(
            restore_trash_core(&db, &allowed, "missing-id", None),
            Err(AppError::TrashNotFound)
        ));
        let payload_path = {
            let record = db.get_trash_entry(&second_entry.id).unwrap().unwrap();
            appdata.join("trash").join(record.payload_name)
        };
        fs::remove_file(&payload_path).unwrap();
        let listed = list_trash_core(&db, &allowed).unwrap();
        let row = listed.iter().find(|item| item.id == second_entry.id).unwrap();
        assert!(row.payload_missing);
        assert!(matches!(
            restore_trash_core(&db, &allowed, &second_entry.id, None),
            Err(AppError::TrashPayloadMissing)
        ));
        // Purge removes the row even when the payload is gone.
        purge_trash_core(&db, &second_entry.id).unwrap();
        assert!(db.get_trash_entry(&second_entry.id).unwrap().is_none());
        fs::remove_dir_all(&target).unwrap();
        cleanup(&appdata, &root, db);
    }

    #[test]
    fn source_validation_rejects_missing_unauthorized_and_links() {
        let (appdata, root, db, allowed) = setup();
        let missing = root.join("missing.md");
        assert!(matches!(
            resolve_trash_source(&allowed, &missing.to_string_lossy()),
            Err(AppError::TrashSourceMissing)
        ));
        let outside = temp_dir("outside");
        let outside_file = outside.join("x.md");
        fs::write(&outside_file, b"x").unwrap();
        assert!(matches!(
            resolve_trash_source(&allowed, &outside_file.to_string_lossy()),
            Err(AppError::PathOutsideWorkspace(_))
        ));

        let real = root.join("real-dir");
        fs::create_dir_all(&real).unwrap();
        fs::write(real.join("keep.md"), b"keep").unwrap();
        let link = root.join("linked-dir");
        if crate::allowed::test_support::try_create_dir_link(&link, &real) {
            assert!(matches!(
                resolve_trash_source(&allowed, &link.to_string_lossy()),
                Err(AppError::TrashLinkUnsupported)
            ));
            assert!(link.exists());
            assert!(real.join("keep.md").exists());
        }
        let folder = root.join("with-link-subtree");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("plain.txt"), b"plain").unwrap();
        let sub_link = folder.join("nested-link");
        let created = crate::allowed::test_support::try_create_dir_link(&sub_link, &real);
        if created {
            let source = resolve_trash_source(&allowed, &folder.to_string_lossy()).unwrap();
            assert!(matches!(
                trash_entry_resolved(&db, source, 7_000),
                Err(AppError::TrashLinkUnsupported)
            ));
            assert!(folder.join("plain.txt").exists());
            assert!(db.list_trash_entries().unwrap().is_empty());
            // Staging was cleaned.
            let staging = appdata.join("trash/.staging");
            if staging.exists() {
                assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
            }
        }
        fs::remove_dir_all(&outside).unwrap();
        cleanup(&appdata, &root, db);
    }

    #[test]
    fn settings_purge_empty_expiry_and_startup_cleanup() {
        let (appdata, root, db, allowed) = setup();
        assert_eq!(get_trash_settings_core(&db).unwrap().retention_days, Some(30));

        let first = root.join("first.md");
        let second = root.join("second.md");
        let third = root.join("third.md");
        fs::write(&first, b"11111").unwrap();
        fs::write(&second, b"222").unwrap();
        fs::write(&third, b"3333").unwrap();
        let one = delete(&db, &allowed, &first, 1_000);
        let two = delete(&db, &allowed, &second, 2_000);

        let settings = set_trash_settings_core(&db, Some(7)).unwrap();
        assert_eq!(settings.retention_days, Some(7));
        let row_one = db.get_trash_entry(&one.id).unwrap().unwrap();
        assert_eq!(row_one.expires_at, Some(1_000 + 7 * 86_400_000));
        assert!(matches!(
            set_trash_settings_core(&db, Some(12)),
            Err(AppError::TrashInvalidRetention)
        ));
        let never = set_trash_settings_core(&db, None).unwrap();
        assert_eq!(never.retention_days, None);
        assert_eq!(db.get_trash_entry(&two.id).unwrap().unwrap().expires_at, None);
        let seven = set_trash_settings_core(&db, Some(7)).unwrap();
        assert_eq!(seven.retention_days, Some(7));

        // Make the first entry expired by setting retention low is impossible
        // (only 7/30/90 allowed), so age it via the row directly.
        db.delete_trash_entry(&one.id).unwrap();
        let aged = super::TrashEntryRecord {
            id: uuid::Uuid::new_v4().to_string(),
            original_path: crate::security::display_root_path(&fs::canonicalize(root.join("first.md")).unwrap_or_else(|_| root.join("first.md"))),
            original_path_key: "aged".to_string(),
            display_name: "aged.md".to_string(),
            kind: "file".to_string(),
            root_path: None,
            deleted_at: 1_000,
            expires_at: Some(2_000),
            size_bytes: 4,
            child_count: 0,
            payload_name: uuid::Uuid::new_v4().to_string(),
        };
        let aged_payload = appdata.join("trash").join(&aged.payload_name);
        fs::write(&aged_payload, b"aged").unwrap();
        db.insert_trash_entry(&aged).unwrap();

        let cleanup_result = cleanup_expired_trash_core(&db, 2_000).unwrap();
        assert_eq!(cleanup_result.purged_count, 1);
        assert_eq!(cleanup_result.freed_bytes, 4);
        assert_eq!(cleanup_result.failed_count, 0);
        assert!(!aged_payload.exists());
        assert!(db.get_trash_entry(&aged.id).unwrap().is_none());

        // Orphans and staging leftovers are swept at startup; valid payload
        // for a remaining row survives.
        let orphan = appdata.join("trash").join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&orphan).unwrap();
        fs::write(orphan.join("junk.txt"), b"junk").unwrap();
        let staging = appdata.join("trash/.staging");
        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("half.tmp"), b"half").unwrap();
        let record_two = db.get_trash_entry(&two.id).unwrap().unwrap();
        let payload_two = appdata.join("trash").join(&record_two.payload_name);
        assert!(payload_two.exists());
        startup_cleanup_core(&db, 2_000).unwrap();
        assert!(!orphan.exists());
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
        assert!(payload_two.exists());

        let emptied = empty_trash_core(&db).unwrap();
        assert_eq!(emptied.purged_count, 1);
        assert_eq!(emptied.freed_bytes, 3);
        assert_eq!(emptied.failed_count, 0);
        assert!(db.list_trash_entries().unwrap().is_empty());
        assert!(!payload_two.exists());
        cleanup(&appdata, &root, db);
    }

    #[test]
    fn delete_source_failure_rolls_back_row_and_payload() {
        let (appdata, root, db, allowed) = setup();
        let file = root.join("locked.md");
        fs::write(&file, b"locked-content").unwrap();

        // Keep the source readable (so the staging copy succeeds) while
        // blocking deletion: Windows allows shared reads but no delete, Unix
        // removes write permission from the parent directory.
        #[cfg(windows)]
        let _lock = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(&file)
                .unwrap()
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&root).unwrap().permissions();
            perms.set_mode(0o555);
            fs::set_permissions(&root, perms).unwrap();
        }

        let source = resolve_trash_source(&allowed, &file.to_string_lossy()).unwrap();
        let result = trash_entry_resolved(&db, source, 8_000);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&root).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&root, perms).unwrap();
        }

        assert!(matches!(result, Err(AppError::TrashIoError(_))));
        assert_eq!(fs::read(&file).unwrap(), b"locked-content");
        assert!(db.list_trash_entries().unwrap().is_empty());
        let leftovers: Vec<String> = fs::read_dir(appdata.join("trash"))
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .filter(|name| name != ".staging")
                    .collect()
            })
            .unwrap_or_default();
        assert!(leftovers.is_empty(), "leftover payloads: {leftovers:?}");
        #[cfg(windows)]
        drop(_lock);
        cleanup(&appdata, &root, db);
    }
}
