use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::error::AppError;
use crate::fs::atomic::{
    modified_ms, read_text_document, write_binary_atomic, write_file_atomic, ReadDocumentPayload,
    WriteDocumentPayload,
};
use crate::fs::search::{search_workspace, SearchMatch};
use crate::fs::tree::{scan_any_tree, FileNode};
use crate::security::display_root_path;
use crate::storage::db::RecentFileRecord;
use crate::AppState;

use super::run_blocking;

/// Let the asset protocol serve images from the document's own folder.
/// `tauri.conf.json` ships an empty asset scope; every folder becomes loadable
/// only here, as a result of the user having opened a document inside it.
fn allow_asset_dir(app: &AppHandle, file: &Path) {
    if let Some(parent) = file.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    let state = app.state::<AppState>();
    let folders = match state.allowed.lock() {
        Ok(allowed) => allowed.folder_roots(),
        Err(_) => Vec::new(),
    };
    for folder in folders {
        let _ = app.asset_protocol_scope().allow_directory(folder, true);
    }
}

/// Cheap on-disk fingerprint for external-change detection. No file contents
/// cross the IPC boundary; the frontend compares this against what it last
/// read or wrote. A missing file reports `exists: false` so a tab whose file
/// was deleted outside Noteva can keep its buffer and warn the user.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskFingerprint {
    pub exists: bool,
    pub modified_ms: u64,
    pub size_bytes: u64,
}

#[tauri::command]
pub async fn path_disk_fingerprint(
    path: String,
    state: State<'_, AppState>,
) -> Result<DiskFingerprint, AppError> {
    let target = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&path))?
    };
    run_blocking(move || match std::fs::metadata(&target) {
        Ok(metadata) => Ok(DiskFingerprint {
            exists: true,
            modified_ms: modified_ms(&metadata),
            size_bytes: metadata.len(),
        }),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(DiskFingerprint {
            exists: false,
            modified_ms: 0,
            size_bytes: 0,
        }),
        Err(err) => Err(AppError::Io(err)),
    })
    .await
}

/// Files/folders passed on the command line at launch ("Open with Noteva").
/// The frontend consumes these once after mounting.
#[tauri::command]
pub fn take_pending_open_paths(
    state: State<'_, AppState>,
) -> Result<Vec<String>, AppError> {
    let mut pending = state
        .pending_open_paths
        .lock()
        .map_err(|_| AppError::LockPoisoned)?;
    Ok(std::mem::take(&mut *pending))
}

#[tauri::command]
pub async fn read_path_document(
    app: AppHandle,
    path: String,
    state: State<'_, AppState>,
) -> Result<ReadDocumentPayload, AppError> {
    let target = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&path))?
    };
    allow_asset_dir(&app, &target);
    run_blocking(move || read_text_document(&target)).await
}

#[tauri::command]
pub async fn write_path_document(
    app: AppHandle,
    path: String,
    content: String,
    eol: String,
    encoding: String,
    expected_disk_sha256: Option<String>,
    state: State<'_, AppState>,
) -> Result<WriteDocumentPayload, AppError> {
    let target = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&path))?
    };

    // Saving into a folder the user opened is fine; brand-new files get their
    // exact target authorized by the save dialog before this call.
    if let Some(parent) = target.parent() {
        if !parent.exists() {
            return Err(AppError::InvalidPath(format!(
                "Folder does not exist: {}",
                parent.display()
            )));
        }
    }

    let display = display_root_path(&target);
    let name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let target_for_write = target.clone();
    let result = run_blocking(move || {
        write_file_atomic(
            &target_for_write,
            &content,
            &eol,
            &encoding,
            expected_disk_sha256.as_deref(),
        )
    })
    .await?;

    allow_asset_dir(&app, &target);
    if let Ok(db) = state.db.lock() {
        let _ = db.clear_path_crash_draft(&display);
        let _ = db.record_recent_file(&display, &name);
    }
    Ok(result)
}

/// Write an exported artifact (HTML, etc.) to a user-picked path. The target
/// must already be authorized by a save dialog; it is replaced atomically.
#[tauri::command]
pub async fn write_export_file(
    path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<String, AppError> {
    let target = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&path))?
    };
    if let Some(parent) = target.parent() {
        if !parent.exists() {
            return Err(AppError::InvalidPath(format!(
                "Folder does not exist: {}",
                parent.display()
            )));
        }
    }
    if target.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "Target is a folder: {}",
            target.display()
        )));
    }
    let display = display_root_path(&target);
    let target_for_write = target.clone();
    run_blocking(move || write_binary_atomic(&target_for_write, content.as_bytes())).await?;
    Ok(display)
}

#[tauri::command]
pub async fn scan_folder_tree(
    root_path: String,
    state: State<'_, AppState>,
) -> Result<Vec<FileNode>, AppError> {
    let root = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&root_path))?
    };
    run_blocking(move || scan_any_tree(&root)).await
}

#[tauri::command]
pub async fn search_folder_text(
    root_path: String,
    query: String,
    state: State<'_, AppState>,
) -> Result<Vec<SearchMatch>, AppError> {
    let root = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&root_path))?
    };
    let root_display = display_root_path(&root);
    let mut matches = run_blocking(move || search_workspace(&root, &query)).await?;
    for m in matches.iter_mut() {
        m.root_path = root_display.clone();
    }
    Ok(matches)
}

#[tauri::command]
pub async fn list_recent_files(app: AppHandle) -> Result<Vec<RecentFileRecord>, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.list_recent_files()
    })
    .await
}

#[tauri::command]
pub async fn remove_recent_file(app: AppHandle, path: String) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.remove_recent_file(&path)
    })
    .await
}

#[tauri::command]
pub async fn list_pinned_files(app: AppHandle) -> Result<Vec<String>, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.list_pinned_files()
    })
    .await
}

/// Pin or unpin a document inside the opened folder. Pins are stored only in
/// AppData (`state.db`); nothing is written into the user's folder.
#[tauri::command]
pub async fn set_file_pinned(
    app: AppHandle,
    path: String,
    pinned: bool,
) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let target = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.ensure(Path::new(&path))?
        };
        let display = display_root_path(&target);
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_file_pinned(&display, pinned)
    })
    .await
}

#[tauri::command]
pub async fn write_path_crash_draft(
    app: AppHandle,
    path: String,
    content: String,
    base_disk_sha256: String,
) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.write_path_crash_draft(&path, &content, &base_disk_sha256)
    })
    .await
}

#[tauri::command]
pub async fn list_path_crash_drafts(
    app: AppHandle,
) -> Result<Vec<serde_json::Value>, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.list_path_crash_drafts()
    })
    .await
}

#[tauri::command]
pub async fn clear_path_crash_draft(
    app: AppHandle,
    path: String,
) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.clear_path_crash_draft(&path)
    })
    .await
}

#[tauri::command]
pub async fn save_image_asset_for_path(
    app: AppHandle,
    doc_path: String,
    original_name: String,
    base64_data: String,
    state: State<'_, AppState>,
) -> Result<crate::fs::assets::SavedImageAsset, AppError> {
    let (target, attachment) = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        let target = allowed.ensure(Path::new(&doc_path))?;
        let attachment = crate::fs::assets::resolve_attachment_target(&target, &allowed)?;
        (target, attachment)
    };
    let saved = run_blocking(move || {
        crate::fs::assets::save_image_asset_to_folder(&attachment, &original_name, &base64_data)
    })
    .await?;
    allow_asset_dir(&app, &target);
    Ok(saved)
}

/// Archive a dragged local image beside the document without a base64 round
/// trip. The dropped source was granted by the window's DragDrop handler and
/// the document by whatever opened it; both are re-validated here so neither
/// path can be trusted on request alone.
#[tauri::command]
pub async fn archive_image_asset_for_path(
    app: AppHandle,
    doc_path: String,
    source_path: String,
    state: State<'_, AppState>,
) -> Result<crate::fs::assets::SavedImageAsset, AppError> {
    let (doc_target, source_target, attachment) = {
        let allowed = state
            .allowed
            .lock()
            .map_err(|_| AppError::LockPoisoned)?;
        let doc_target = allowed.ensure(Path::new(&doc_path))?;
        let source_target = allowed.ensure(Path::new(&source_path))?;
        let attachment = crate::fs::assets::resolve_attachment_target(&doc_target, &allowed)?;
        (doc_target, source_target, attachment)
    };
    let saved = run_blocking(move || {
        crate::fs::assets::archive_image_asset_from_path(&source_target, &attachment)
    })
    .await?;
    allow_asset_dir(&app, &doc_target);
    Ok(saved)
}

/// Windows reserved device names, case-insensitive and regardless of extension
/// (`CON.txt` is just as reserved as `CON`).
const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Validate a user-typed entry name before it is joined onto a granted parent.
/// Blocks path separators, control characters, reserved device names, and the
/// trailing dots/spaces Windows silently strips (which would make the created
/// path differ from what the user asked for).
fn validate_entry_name(name: &str) -> Result<String, AppError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidPath("Name cannot be empty".to_string()));
    }
    if trimmed.chars().count() > 200 {
        return Err(AppError::InvalidPath("Name is too long".to_string()));
    }
    if trimmed == "." || trimmed == ".." || trimmed.ends_with('.') {
        return Err(AppError::InvalidPath(format!(
            "Name is not allowed: {trimmed}"
        )));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return Err(AppError::InvalidPath(format!(
            "Name contains characters that are not allowed: {trimmed}"
        )));
    }
    let stem = trimmed.split('.').next().unwrap_or("");
    if RESERVED_WINDOWS_NAMES.contains(&stem.to_ascii_uppercase().as_str()) {
        return Err(AppError::InvalidPath(format!(
            "Name is reserved by Windows: {trimmed}"
        )));
    }
    Ok(trimmed.to_string())
}

/// Create an empty document or a folder inside a folder the user opened.
/// Files are created with `create_new` so an existing path can never be
/// truncated; extension-less names become Markdown documents.
#[tauri::command]
pub async fn create_path_entry(
    parent_dir: String,
    name: String,
    kind: String,
    state: State<'_, AppState>,
) -> Result<String, AppError> {
    let parent = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&parent_dir))?
    };
    run_blocking(move || {
        if !parent.is_dir() {
            return Err(AppError::InvalidPath(format!(
                "Not a folder: {}",
                parent.display()
            )));
        }
        match kind.as_str() {
            "file" => {
                let mut file_name = validate_entry_name(&name)?;
                if Path::new(&file_name).extension().is_none() {
                    file_name.push_str(".md");
                }
                let target = parent.join(&file_name);
                if target.exists() {
                    return Err(AppError::InvalidPath(format!(
                        "Target already exists: {}",
                        target.display()
                    )));
                }
                std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&target)?;
                Ok(display_root_path(&target))
            }
            "folder" => {
                let dir_name = validate_entry_name(&name)?;
                let target = parent.join(&dir_name);
                if target.exists() {
                    return Err(AppError::InvalidPath(format!(
                        "Target already exists: {}",
                        target.display()
                    )));
                }
                std::fs::create_dir(&target)?;
                Ok(display_root_path(&target))
            }
            other => Err(AppError::InvalidPath(format!(
                "Unknown entry kind: {other}"
            ))),
        }
    })
    .await
}

/// Reveal an authorized file or folder in the OS file manager.
#[tauri::command]
pub async fn reveal_in_file_manager(
    app: AppHandle,
    path: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let target = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&path))?
    };
    run_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .reveal_item_in_dir(&target)
            .map_err(|err| AppError::Io(std::io::Error::other(err.to_string())))
    })
    .await
}

/// Read a local image referenced by an open document as a `data:` URI for the
/// standalone HTML export. The document itself is authorized by the session
/// allow-list; the image is resolved through the same authorization rules as
/// the editor (document folder, `../attachments` inside an opened folder, or
/// an explicitly authorized legacy absolute path).
#[tauri::command]
pub async fn read_image_data_url(
    app: AppHandle,
    doc_path: String,
    rel_path: String,
) -> Result<String, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let target = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed
                .resolve_image_for_document(Path::new(&doc_path), &rel_path)?
                .ok_or_else(|| AppError::PathOutsideWorkspace(rel_path.clone()))?
        };
        crate::fs::assets::image_data_url_from_path(&target)
    })
    .await
}

/// Authorize a document's image reference for display. The frontend receives
/// an absolute path only when it exists and stays inside the document folder
/// or a session-allowed folder; otherwise it gets `null` and shows a calm
/// placeholder without touching the document.
#[tauri::command]
pub async fn authorize_document_image(
    app: AppHandle,
    doc_path: String,
    src: String,
) -> Result<Option<String>, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let resolved = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.resolve_image_for_document(Path::new(&doc_path), &src)?
        };
        Ok(resolved.map(|path| display_root_path(&path)))
    })
    .await
}

#[tauri::command]
pub async fn rename_path(
    app: AppHandle,
    old_path: String,
    new_path: String,
) -> Result<String, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let src = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.ensure(Path::new(&old_path))?
        };
        // The destination does not exist yet and, for a file opened on its own,
        // its parent folder was never granted (only the file itself was).
        // Renames in the UI are always in-place, so require the source's own
        // directory and grant the new path below once it exists. This also
        // stops a rename from becoming a way to move a trusted file outside
        // its directory.
        let new = Path::new(&new_path);
        let src_parent = src
            .parent()
            .ok_or_else(|| AppError::InvalidPath(old_path.clone()))?;
        let new_parent = new
            .parent()
            .ok_or_else(|| AppError::InvalidPath(new_path.clone()))?;
        let same_parent = match (
            std::fs::canonicalize(src_parent),
            std::fs::canonicalize(new_parent),
        ) {
            (Ok(left), Ok(right)) => left == right,
            _ => false,
        };
        if !same_parent {
            return Err(AppError::PathOutsideWorkspace(new_path.clone()));
        }
        let file_name = new
            .file_name()
            .ok_or_else(|| AppError::InvalidPath(new_path.clone()))?;
        let dst = src_parent.join(file_name);
        if dst.exists() {
            return Err(AppError::InvalidPath(format!(
                "Target already exists: {}",
                new_path
            )));
        }
        std::fs::rename(&src, &dst)?;
        if let Ok(mut allowed) = state.allowed.lock() {
            allowed.revoke(&src);
            let _ = allowed.grant(&dst);
        }
        let old_display = crate::security::display_root_path(&src);
        let display = crate::security::display_root_path(&dst);
        if let Ok(db) = state.db.lock() {
            let name = dst
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            let _ = db.remove_recent_file(&old_display);
            let _ = db.record_recent_file(&display, &name);
            let _ = db.rename_pinned_under(&old_display, &display);
        }
        Ok(display)
    })
    .await
}

#[tauri::command]
pub async fn trash_path(app: AppHandle, path: String) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let target = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.ensure(Path::new(&path))?
        };
        trash::delete(&target).map_err(|e| AppError::Trash(e.to_string()))?;
        if let Ok(db) = state.db.lock() {
            let display = crate::security::display_root_path(&target);
            let _ = db.remove_recent_file(&display);
            let _ = db.remove_pinned_under(&display);
        }
        Ok(())
    })
    .await
}

/// Move a document into another (authorized) sub-folder. Both endpoints are
/// validated through the allow-list; an existing destination name is refused
/// so a drag can never overwrite another file. Open tabs, recents, and pins
/// are migrated by the caller/frontend after this returns the new path.
#[tauri::command]
pub async fn move_path_entry(
    app: AppHandle,
    source_path: String,
    dest_dir: String,
) -> Result<String, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let (src, dest) = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            (
                allowed.ensure(Path::new(&source_path))?,
                allowed.ensure(Path::new(&dest_dir))?,
            )
        };
        if !src.exists() {
            return Err(AppError::InvalidPath(format!(
                "Source does not exist: {source_path}"
            )));
        }
        if !src.is_file() {
            return Err(AppError::InvalidPath(format!(
                "Only files can be moved: {source_path}"
            )));
        }
        if !dest.is_dir() {
            return Err(AppError::InvalidPath(format!(
                "Not a folder: {dest_dir}"
            )));
        }
        let file_name = src
            .file_name()
            .ok_or_else(|| AppError::InvalidPath(source_path.clone()))?
            .to_os_string();
        let src_parent = src
            .parent()
            .and_then(|parent| std::fs::canonicalize(parent).ok());
        let dest_canon = std::fs::canonicalize(&dest)?;
        if let Some(parent) = &src_parent {
            if crate::allowed::same_path(parent, &dest_canon) {
                return Err(AppError::InvalidPath(
                    "Source is already in the target folder".to_string(),
                ));
            }
        }
        let target = dest_canon.join(&file_name);
        if target.exists() {
            return Err(AppError::InvalidPath(format!(
                "Target already exists: {}",
                target.display()
            )));
        }
        std::fs::rename(&src, &target)?;
        if let Ok(mut allowed) = state.allowed.lock() {
            allowed.revoke(&src);
            let _ = allowed.grant(&target);
        }
        let display_src = display_root_path(&src);
        let display = display_root_path(&target);
        let name = target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        if let Ok(db) = state.db.lock() {
            let _ = db.remove_recent_file(&display_src);
            let _ = db.record_recent_file(&display, &name);
            let _ = db.rename_pinned_under(&display_src, &display);
        }
        Ok(display)
    })
    .await
}

/// Scan the opened folder's `assets/` images and return only those that no
/// Markdown document in the folder references.
#[tauri::command]
pub async fn find_unused_assets(
    root_path: String,
    state: State<'_, AppState>,
) -> Result<Vec<crate::fs::assets::UnusedAsset>, AppError> {
    let root = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&root_path))?
    };
    run_blocking(move || crate::fs::assets::find_unused_assets(&root)).await
}

/// Move explicitly confirmed image files to the OS recycle bin. Every path is
/// re-validated against the opened root and must be an image inside an
/// `assets/` folder or an Obsidian-configured attachment folder; there is
/// deliberately no permanent-delete path.
#[tauri::command]
pub async fn trash_unused_assets(
    root_path: String,
    rel_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<String>, AppError> {
    let root = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.ensure(Path::new(&root_path))?
    };
    let scan_root = root.clone();
    let configured_dirs =
        run_blocking(move || crate::fs::assets::configured_attachment_dirs(&scan_root)).await?;
    let mut viewed = std::collections::HashSet::new();
    let mut targets: Vec<(String, std::path::PathBuf)> = Vec::new();
    for rel in rel_paths {
        let key = rel.replace('\\', "/").to_lowercase();
        if !viewed.insert(key) {
            continue;
        }
        let target = crate::allowed::resolve_existing_within(&root, &rel)?;
        if !target.is_file() {
            return Err(AppError::InvalidPath(format!("Not a file: {rel}")));
        }
        let name = target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        if crate::fs::assets::image_ext(name).is_none() {
            return Err(AppError::InvalidPath(format!(
                "Not a supported image: {rel}"
            )));
        }
        let relative = target
            .strip_prefix(&root)
            .map_err(|_| AppError::PathOutsideWorkspace(rel.clone()))?;
        let relative_str = relative.to_string_lossy().replace('\\', "/");
        if !crate::fs::assets::is_asset_rel_path(&relative_str, &configured_dirs) {
            return Err(AppError::InvalidPath(format!(
                "Not inside an assets or attachment folder: {rel}"
            )));
        }
        targets.push((rel, target));
    }
    let displays: Vec<(String, String)> = targets
        .iter()
        .map(|(rel, target)| (rel.clone(), display_root_path(target)))
        .collect();
    let trashed = run_blocking(move || -> Result<Vec<String>, AppError> {
        let mut done = Vec::new();
        for (rel, target) in targets {
            trash::delete(&target).map_err(|e| AppError::Trash(e.to_string()))?;
            done.push(rel);
        }
        Ok(done)
    })
    .await?;
    if let Ok(db) = state.db.lock() {
        for (rel, display) in &displays {
            if trashed.iter().any(|done| done == rel) {
                let _ = db.remove_recent_file(display);
                let _ = db.remove_pinned_file(display);
            }
        }
    }
    Ok(trashed)
}

#[cfg(test)]
mod tests {
    use super::validate_entry_name;

    #[test]
    fn entry_names_are_trimmed_and_kept() {
        assert_eq!(validate_entry_name("  计划  ").unwrap(), "计划");
        assert_eq!(validate_entry_name("notes.md").unwrap(), "notes.md");
        assert_eq!(validate_entry_name("项目 笔记").unwrap(), "项目 笔记");
    }

    #[test]
    fn entry_names_reject_unsafe_input() {
        for bad in [
            "", "   ", ".", "..", "a/b", "a\\b", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b",
            "name.", "CON", "con.txt", "LPT9.md", "a\nb",
        ] {
            assert!(
                validate_entry_name(bad).is_err(),
                "{bad:?} should be rejected"
            );
        }
    }
}
