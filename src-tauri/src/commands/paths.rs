use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::allowed::{AllowedPaths, LinkCheckedPath};
use crate::error::AppError;
use crate::fs::atomic::{
    modified_ms, read_text_document, write_binary_atomic, write_file_atomic, ReadDocumentPayload,
    WriteDocumentPayload,
};
use crate::fs::export_md::{
    execute_markdown_export, prepare_export_markdown_copy, ExportMarkdownAttachment,
    ExportMarkdownPayload,
};
use crate::fs::relocate::{RelocatedAsset, RelocatedFile};
use crate::fs::search::{search_workspace, SearchMatch};
use crate::fs::tree::{scan_any_tree, FileNode};
use crate::security::display_root_path;
use crate::storage::db::{AppDb, RecentFileRecord, SidebarSortPrefs};
use crate::AppState;

use super::run_blocking;

/// Only a small prefix is read: a card summary is a preview, never the whole
/// note, and a huge/malformed file must not cross the IPC boundary.
pub(crate) const NOTE_SUMMARY_BYTE_CAP: usize = 16 * 1024;
const NOTE_SUMMARY_MAX_LINES: usize = 8;
const NOTE_SUMMARY_MAX_CHARS: usize = 400;
/// Full-text read-only preview of an embedded note. Anything larger is refused
/// outright instead of streaming a partial document into the card preview.
const NOTE_PREVIEW_BYTE_CAP: usize = 256 * 1024;

pub(crate) fn is_markdown_name(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown"))
        .unwrap_or(false)
}

/**
 * Turn a raw prefix into a calm card summary. Any invalid UTF-8 (including a
 * multi-byte character cut by the byte cap) yields `None` instead of a
 * replacement-character string.
 */
pub(crate) fn summarize_note_prefix(bytes: &[u8]) -> Option<String> {
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) if err.error_len().is_none() => {
            std::str::from_utf8(&bytes[..err.valid_up_to()]).ok()?
        }
        Err(_) => return None,
    };
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let picked: Vec<&str> = normalized
        .lines()
        .skip_while(|line| line.trim().is_empty())
        .take(NOTE_SUMMARY_MAX_LINES)
        .collect();
    let joined = picked.join("\n");
    let trimmed = joined.trim_end();
    if trimmed.trim().is_empty() {
        return None;
    }
    let limited: String = trimmed.chars().take(NOTE_SUMMARY_MAX_CHARS).collect();
    let limited = limited.trim_end();
    if limited.is_empty() {
        None
    } else {
        Some(limited.to_string())
    }
}

/// Read at most `cap` bytes from the start of a regular file. Returns the
/// prefix plus whether the file continues past the cap (detected by asking
/// for one extra byte). Non-files and unreadable paths yield `None`.
pub(crate) fn read_note_prefix_capped(path: &Path, cap: usize) -> Option<(Vec<u8>, bool)> {
    let file = std::fs::File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take((cap as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    let truncated = bytes.len() > cap;
    if truncated {
        bytes.truncate(cap);
    }
    Some((bytes, truncated))
}

fn read_note_summary_file(target: &Path) -> Option<String> {
    if !is_markdown_name(target) {
        return None;
    }
    let (bytes, _) = read_note_prefix_capped(target, NOTE_SUMMARY_BYTE_CAP)?;
    summarize_note_prefix(&bytes)
}

fn authorized_note_summary(allowed: &AllowedPaths, path: &Path) -> Option<String> {
    let target = allowed.ensure(path).ok()?;
    read_note_summary_file(&target)
}

/**
 * Read the complete text of an embedded note for the read-only preview.
 * Only ordinary `.md` / `.markdown` files at or below the byte cap qualify;
 * over-cap, missing, non-file, non-UTF-8, and unreadable inputs all yield
 * `None` so the caller can keep showing the card with a quiet hint.
 */
fn read_note_preview_file(target: &Path) -> Option<String> {
    if !is_markdown_name(target) {
        return None;
    }
    let file = std::fs::File::open(target).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > NOTE_PREVIEW_BYTE_CAP as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(NOTE_PREVIEW_BYTE_CAP as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > NOTE_PREVIEW_BYTE_CAP {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    Some(text.replace("\r\n", "\n").replace('\r', "\n"))
}

fn authorized_note_preview(allowed: &AllowedPaths, path: &Path) -> Option<String> {
    let target = allowed.ensure(path).ok()?;
    read_note_preview_file(&target)
}

/// Size ceiling for an HTML block source read (mirrors HTML_PREVIEW_MAX_BYTES).
const HTML_SOURCE_BYTE_CAP: usize = 512 * 1024;

fn is_html_name(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "html" | "htm"))
        .unwrap_or(false)
}

/// Read an authorized `.html` / `.htm` file as UTF-8 source for an embedded
/// HTML block. Explicit failures (denied, wrong extension, over cap, invalid
/// UTF-8) surface as `AppError` so the UI can show a clear message.
fn read_html_source_file(target: &Path) -> Result<String, AppError> {
    if !is_html_name(target) {
        return Err(AppError::InvalidPath(format!(
            "Not an HTML file: {}",
            target.display()
        )));
    }
    let file = std::fs::File::open(target)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(AppError::InvalidPath(format!(
            "Not a file: {}",
            target.display()
        )));
    }
    if meta.len() > HTML_SOURCE_BYTE_CAP as u64 {
        return Err(AppError::HtmlSourceTooLarge(
            target.display().to_string(),
        ));
    }
    let mut bytes = Vec::new();
    file.take(HTML_SOURCE_BYTE_CAP as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > HTML_SOURCE_BYTE_CAP {
        return Err(AppError::HtmlSourceTooLarge(
            target.display().to_string(),
        ));
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| AppError::InvalidPath("HTML file is not valid UTF-8".to_string()))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    Ok(text.replace("\r\n", "\n").replace('\r', "\n"))
}

fn authorized_html_source(allowed: &AllowedPaths, path: &Path) -> Result<String, AppError> {
    let target = allowed.ensure(path)?;
    read_html_source_file(&target)
}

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

/// Turn an authorized link into the concrete file content operations act on.
/// Broken links report `BROKEN_SYMLINK` and directory targets are refused, so
/// neither can turn into a plain-file write for a dangling link.
fn resolve_link_target(checked: &LinkCheckedPath, original: &str) -> Result<PathBuf, AppError> {
    if checked.is_broken {
        return Err(AppError::BrokenSymlink(display_root_path(
            &checked.link_path,
        )));
    }
    if checked.target_is_dir {
        return Err(AppError::InvalidPath(format!("Not a file: {original}")));
    }
    checked
        .canonical_target
        .clone()
        .ok_or_else(|| AppError::BrokenSymlink(display_root_path(&checked.link_path)))
}

fn resolve_document_entry(
    allowed: &AllowedPaths,
    path: &str,
) -> Result<(LinkCheckedPath, PathBuf), AppError> {
    let checked = allowed.ensure_no_follow_final(Path::new(path))?;
    let target = resolve_link_target(&checked, path)?;
    Ok((checked, target))
}

/// Remove a symlink itself: `remove_file` covers file symlinks and POSIX
/// links, `remove_dir` covers Windows Junctions. Never dereferences the link.
fn remove_link_entry(link_path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(link_path) {
        Ok(()) => Ok(()),
        Err(file_err) => std::fs::remove_dir(link_path).map_err(|_| file_err),
    }
}

#[cfg(windows)]
fn create_file_link(link: &Path, target: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_file(target, link)
}

#[cfg(unix)]
fn create_file_link(link: &Path, target: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

fn record_document_saved(db: &AppDb, link_path: &Path) {
    let display = display_root_path(link_path);
    let name = link_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let _ = db.clear_path_crash_draft(&display);
    let _ = db.record_recent_file(&display, name);
}

fn migrate_document_path(db: &AppDb, old_link_path: &Path, new_link_path: &Path) {
    let old_display = display_root_path(old_link_path);
    let new_display = display_root_path(new_link_path);
    let name = new_link_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let _ = db.remove_recent_file(&old_display);
    let _ = db.record_recent_file(&new_display, name);
    let _ = db.rename_pinned_under(&old_display, &new_display);
    let _ = db.rename_sort_state_under(&old_display, &new_display);
    let _ = db.rename_document_created_under(&old_display, &new_display);
    let _ = db.rename_comments_under(
        &crate::storage::db::comment_display_path(&old_display),
        &crate::storage::db::comment_display_path(&new_display),
    );
}

pub(crate) fn remove_document_records(db: &AppDb, link_path: &Path) {
    let display = display_root_path(link_path);
    let _ = db.remove_recent_file(&display);
    let _ = db.remove_pinned_under(&display);
    let _ = db.remove_sort_state_under(&display);
    let _ = db.remove_document_created_under(&display);
    let _ = db.remove_comments_under(&crate::storage::db::comment_display_path(&display));
}

/// Authorize a folder path for sort-state IPC. `ensure_no_follow_final` keeps
/// the final component distinct for children inside a grant; the granted root
/// folder itself is allowed through `ensure`, which still canonicalizes and
/// checks the same allow-list (never widening access).
fn authorize_sort_folder_path(allowed: &AllowedPaths, path: &str) -> Result<String, AppError> {
    let raw = Path::new(path);
    let resolved = match allowed.ensure_no_follow_final(raw) {
        Ok(target) => target.link_path,
        Err(first) => match allowed.ensure(raw) {
            Ok(canonical) => canonical,
            Err(_) => return Err(first),
        },
    };
    Ok(display_root_path(&resolved))
}

fn empty_fingerprint() -> DiskFingerprint {
    DiskFingerprint {
        exists: false,
        modified_ms: 0,
        size_bytes: 0,
    }
}

/// Resolve which concrete path the fingerprint reads: `None` for a broken
/// link (reported as missing), the canonical target otherwise.
fn fingerprint_target_path(
    checked: &LinkCheckedPath,
    original: &str,
) -> Result<Option<PathBuf>, AppError> {
    if checked.is_broken {
        return Ok(None);
    }
    if checked.target_is_dir {
        return Err(AppError::InvalidPath(format!("Not a file: {original}")));
    }
    Ok(Some(
        checked
            .canonical_target
            .clone()
            .unwrap_or_else(|| checked.link_path.clone()),
    ))
}

fn disk_fingerprint_for_target(target: &Path) -> Result<DiskFingerprint, AppError> {
    match std::fs::metadata(target) {
        Ok(metadata) => Ok(DiskFingerprint {
            exists: true,
            modified_ms: modified_ms(&metadata),
            size_bytes: metadata.len(),
        }),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(empty_fingerprint()),
        Err(err) => Err(AppError::Io(err)),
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
        let checked = allowed.ensure_no_follow_final(Path::new(&path))?;
        match fingerprint_target_path(&checked, &path)? {
            Some(target) => target,
            None => return Ok(empty_fingerprint()),
        }
    };
    run_blocking(move || disk_fingerprint_for_target(&target)).await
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
    let (checked, target) = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        resolve_document_entry(&allowed, &path)?
    };
    // The document's own folder is the link's folder, not the target's.
    allow_asset_dir(&app, &checked.link_path);
    let link_display = display_root_path(&checked.link_path);
    let mut payload = run_blocking(move || read_text_document(&target)).await?;
    // First-seen creation time is persisted in AppData state.db; the lock is
    // scoped and dropped before this function returns (never across an await).
    // Filesystems without a creation time fall back to the modification time.
    let fs_created_ms = if payload.created_ms != 0 {
        payload.created_ms
    } else {
        payload.modified_ms
    };
    if let Ok(db) = state.db.lock() {
        if let Ok(effective) = db.record_document_created(&link_display, fs_created_ms) {
            payload.created_ms = effective;
        }
    }
    Ok(payload)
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
    let (checked, target) = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        resolve_document_entry(&allowed, &path)?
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

    let link_path = checked.link_path;
    let link_display = display_root_path(&link_path);
    let target_for_write = target;
    let mut result = run_blocking(move || {
        write_file_atomic(
            &target_for_write,
            &content,
            &eol,
            &encoding,
            expected_disk_sha256.as_deref(),
        )
    })
    .await?;

    allow_asset_dir(&app, &link_path);
    if let Ok(db) = state.db.lock() {
        record_document_saved(&db, &link_path);
        let fs_created_ms = if result.created_ms != 0 {
            result.created_ms
        } else {
            result.modified_ms
        };
        if let Ok(effective) = db.record_document_created(&link_display, fs_created_ms) {
            result.created_ms = effective;
        }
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

/// Export a Markdown copy and its referenced local attachments. The target and
/// its sibling `assets/` folder were granted by the save dialog. The allow-list
/// lock is held only while paths are resolved, then released before any
/// attachment or Markdown I/O starts.
#[tauri::command]
pub async fn export_markdown_copy(
    app: AppHandle,
    target_path: String,
    content: String,
    source_doc_path: Option<String>,
    attachments: Vec<ExportMarkdownAttachment>,
) -> Result<ExportMarkdownPayload, AppError> {
    run_blocking(move || {
        let prepared = {
            let state = app.state::<AppState>();
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            prepare_export_markdown_copy(
                &allowed,
                &target_path,
                source_doc_path.as_deref(),
                &attachments,
            )?
        };
        execute_markdown_export(prepared, &content, &attachments)
    })
    .await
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

/// Drop the session grant for a sidebar root the user closed. Other roots
/// that stay open (including a root nested inside the removed one) are
/// re-granted only when they were already trusted and still exist as a
/// directory before the revoke; nothing new is ever granted. The asset
/// protocol scope is intentionally left untouched: Tauri 2 cannot remove an
/// allowed directory, and a permanent deny would break images if the folder
/// is added back in the same process (known limitation, A-1 / B-19).
fn revoke_folder_root_core(allowed: &mut AllowedPaths, path: &str, keep_roots: &[String]) {
    let keep: Vec<PathBuf> = keep_roots
        .iter()
        .map(PathBuf::from)
        .filter(|p| allowed.is_allowed(p) && p.is_dir())
        .collect(); // decided before the revoke, while they are still trusted
    if !path.trim().is_empty() {
        allowed.revoke(Path::new(path));
    }
    for root in keep {
        if let Ok(canon) = std::fs::canonicalize(&root) {
            let _ = allowed.grant(&canon);
        }
    }
}

/// Remove a sidebar root's session authorization when the root is closed.
#[tauri::command]
pub async fn revoke_folder_root(
    app: AppHandle,
    path: String,
    keep_roots: Vec<String>,
) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        revoke_folder_root_core(&mut allowed, &path, &keep_roots);
        Ok(())
    })
    .await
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
            allowed.ensure_no_follow_final(Path::new(&path))?
        };
        let display = display_root_path(&target.link_path);
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_file_pinned(&display, pinned)
    })
    .await
}

/// Read sidebar sort preferences. Stored only in AppData (`state.db`).
#[tauri::command]
pub async fn get_sidebar_sort_prefs(app: AppHandle) -> Result<SidebarSortPrefs, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.get_sidebar_sort_prefs()
    })
    .await
}

/// Persist the global sidebar sort mode (`name` / `modified` / `manual`).
#[tauri::command]
pub async fn set_sidebar_sort_mode(app: AppHandle, mode: String) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_sidebar_sort_mode(&mode)
    })
    .await
}

/// Persist or clear one folder's independent sort override.
#[tauri::command]
pub async fn set_folder_sort_override(
    app: AppHandle,
    folder_path: String,
    mode: Option<String>,
) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let display = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            authorize_sort_folder_path(&allowed, &folder_path)?
        };
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_folder_sort_override(&display, mode.as_deref())
    })
    .await
}

/// Persist the manual child order of one parent directory.
#[tauri::command]
pub async fn set_manual_sort_order(
    app: AppHandle,
    parent_path: String,
    names: Vec<String>,
) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let display = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            authorize_sort_folder_path(&allowed, &parent_path)?
        };
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_manual_sort_order(&display, &names)
    })
    .await
}

/// Crash drafts share the same normalized `link_path` key as recents, pins and
/// `record_document_saved` clearing, so casing / `\\?\` variants can never
/// leave a stale draft behind.
fn normalized_document_key(
    allowed: &AllowedPaths,
    path: &str,
) -> Result<String, AppError> {
    let checked = allowed.ensure_no_follow_final(Path::new(path))?;
    Ok(display_root_path(&checked.link_path))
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
        let key = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            normalized_document_key(&allowed, &path)?
        };
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.write_path_crash_draft(&key, &content, &base_disk_sha256)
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
        let key = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            normalized_document_key(&allowed, &path)?
        };
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.clear_path_crash_draft(&key)
    })
    .await
}

#[tauri::command]
pub async fn save_image_asset_for_path(
    app: AppHandle,
    doc_path: String,
    original_name: String,
    base64_data: String,
    placement: Option<String>,
    state: State<'_, AppState>,
) -> Result<crate::fs::assets::SavedImageAsset, AppError> {
    let image_placement = crate::fs::assets::ImagePlacement::parse(placement.as_deref());
    let (target, attachment) = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        let target = allowed.ensure(Path::new(&doc_path))?;
        let attachment =
            crate::fs::assets::resolve_attachment_target(&target, &allowed, image_placement)?;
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
    placement: Option<String>,
    state: State<'_, AppState>,
) -> Result<crate::fs::assets::SavedImageAsset, AppError> {
    let image_placement = crate::fs::assets::ImagePlacement::parse(placement.as_deref());
    let (doc_target, source_target, attachment) = {
        let allowed = state
            .allowed
            .lock()
            .map_err(|_| AppError::LockPoisoned)?;
        let doc_target = allowed.ensure(Path::new(&doc_path))?;
        let source_target = allowed.ensure(Path::new(&source_path))?;
        let attachment =
            crate::fs::assets::resolve_attachment_target(&doc_target, &allowed, image_placement)?;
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
pub(crate) fn validate_entry_name(name: &str) -> Result<String, AppError> {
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

/// Result of copying a local image into the OS clipboard as a native bitmap.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopiedImagePayload {
    pub width: u32,
    pub height: u32,
    pub byte_length: u64,
    pub mime: String,
    /// Windows `GetClipboardSequenceNumber()` sampled immediately after the
    /// OS bitmap was written; `None` on platforms without a sequence counter.
    pub clipboard_seq: Option<u32>,
}

/// Copy a document image into the OS clipboard as a native bitmap (RGBA8).
/// The reference goes through the session allow-list and document image
/// rules first; up to 64 MB on disk is decoded with decompression-bomb limits
/// on a blocking worker thread, then handed to the clipboard plugin. Failures
/// map to explicit `AppError`s (`PATH_OUTSIDE_WORKSPACE`, `INVALID_PATH`,
/// `ASSET_TOO_LARGE`, `CLIPBOARD_ERROR`), never a panic or a main-thread stall.
#[tauri::command]
pub async fn copy_image_to_clipboard(
    app: AppHandle,
    doc_path: String,
    rel_path: String,
) -> Result<CopiedImagePayload, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let source = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            crate::fs::assets::resolve_clipboard_image(
                &allowed,
                Path::new(&doc_path),
                &rel_path,
            )?
        };
        let image = crate::fs::assets::read_image_for_clipboard(&source)?;
        let native = tauri::image::Image::new_owned(image.rgba, image.width, image.height);
        {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            app.clipboard()
                .write_image(&native)
                .map_err(|err| AppError::Clipboard(err.to_string()))?;
        }
        let clipboard_seq = clipboard_sequence_value();
        Ok(CopiedImagePayload {
            width: image.width,
            height: image.height,
            byte_length: image.byte_length,
            mime: image.mime.to_string(),
            clipboard_seq,
        })
    })
    .await
}

/// Sample the OS clipboard sequence counter on demand. Sync and O(1): reads a
/// monotonic OS value without touching clipboard contents.
#[tauri::command]
pub fn clipboard_sequence_number() -> Option<u32> {
    clipboard_sequence_value()
}

#[cfg(windows)]
fn clipboard_sequence_value() -> Option<u32> {
    #[link(name = "user32")]
    extern "system" {
        fn GetClipboardSequenceNumber() -> u32;
    }
    // SAFETY: no pointer arguments and no preconditions; the Win32 call only
    // reads a per-window-station counter and returns 0 when it fails.
    let seq = unsafe { GetClipboardSequenceNumber() };
    (seq != 0).then_some(seq)
}

#[cfg(not(windows))]
fn clipboard_sequence_value() -> Option<u32> {
    None
}

/**
 * Read a short, read-only summary prefix for a note embed card. The target
 * must already be inside the session allow-list; every failure (denied,
 * missing, not a file, unreadable, invalid UTF-8) is a quiet `None`, never an
 * error the UI has to surface.
 */
#[tauri::command]
pub async fn read_note_summary(
    app: AppHandle,
    path: String,
) -> Result<Option<String>, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let allowed = match state.allowed.lock() {
            Ok(allowed) => allowed,
            Err(_) => return Ok(None),
        };
        Ok(authorized_note_summary(&allowed, Path::new(&path)))
    })
    .await
}

/**
 * Read the full, read-only text of an embedded note for the in-card preview.
 * The target must already be inside the session allow-list; every failure
 * (denied, missing, not a markdown file, over the byte cap, unreadable,
 * invalid UTF-8) is a quiet `None`, never an error the UI has to surface.
 */
#[tauri::command]
pub async fn read_note_preview(
    app: AppHandle,
    path: String,
) -> Result<Option<String>, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let allowed = match state.allowed.lock() {
            Ok(allowed) => allowed,
            Err(_) => return Ok(None),
        };
        Ok(authorized_note_preview(&allowed, Path::new(&path)))
    })
    .await
}

/**
 * Read the source of an `.html` / `.htm` file for an embedded HTML block. The
 * path must already be authorized by the session allow-list (file dialog or
 * window drag-drop); reads happen on a blocking worker thread.
 */
#[tauri::command]
pub async fn read_html_source(app: AppHandle, path: String) -> Result<String, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        authorized_html_source(&allowed, Path::new(&path))
    })
    .await
}

/// Rename an entry in place. For a symlink only the link name changes; the
/// target's path and bytes are untouched. The allow-list entry, recents, and
/// pins migrate the link path, never the resolved target.
fn rename_entry(
    allowed: &mut AllowedPaths,
    old_path: &str,
    new_path: &str,
) -> Result<(PathBuf, PathBuf), AppError> {
    let checked = allowed.ensure_no_follow_final(Path::new(old_path))?;
    if checked.is_symlink && checked.target_is_dir {
        return Err(AppError::InvalidPath(format!("Not a file: {old_path}")));
    }
    let new = Path::new(new_path);
    let src_parent = checked
        .link_path
        .parent()
        .ok_or_else(|| AppError::InvalidPath(old_path.to_string()))?;
    let new_parent = new
        .parent()
        .ok_or_else(|| AppError::InvalidPath(new_path.to_string()))?;
    let same_parent = match (
        std::fs::canonicalize(src_parent),
        std::fs::canonicalize(new_parent),
    ) {
        (Ok(left), Ok(right)) => crate::allowed::same_path(&left, &right),
        _ => false,
    };
    if !same_parent {
        return Err(AppError::PathOutsideWorkspace(new_path.to_string()));
    }
    let file_name = new
        .file_name()
        .ok_or_else(|| AppError::InvalidPath(new_path.to_string()))?;
    let dst = src_parent.join(file_name);
    // `symlink_metadata` catches existing dangling links too, where `exists()` is false.
    if std::fs::symlink_metadata(&dst).is_ok() {
        return Err(AppError::InvalidPath(format!(
            "Target already exists: {new_path}"
        )));
    }
    std::fs::rename(&checked.link_path, &dst)?;
    allowed.revoke(&checked.link_path);
    let _ = allowed.grant(&dst);
    Ok((checked.link_path, dst))
}

/// Result shared by rename/move: the final display path plus every Markdown
/// file whose relative references were rewritten on disk (with its new
/// content and fingerprint) and every resource moved along with it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocateResult {
    pub final_path: String,
    pub updated_files: Vec<RelocatedFile>,
    pub moved_assets: Vec<RelocatedAsset>,
    pub warnings: Vec<String>,
}

#[tauri::command]
pub async fn rename_path(
    app: AppHandle,
    old_path: String,
    new_path: String,
) -> Result<RelocateResult, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let (src, dst, outcome) = {
            let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            let (src, dst) = rename_entry(&mut allowed, &old_path, &new_path)?;
            // The filesystem rename already happened; rewrite references and
            // move document-scoped asset folders while the same allow-list
            // scope is held.
            let outcome = crate::fs::relocate::relocate_after_rename(&allowed, &src, &dst);
            (src, dst, outcome)
        };
        let display = display_root_path(&dst);
        if let Ok(db) = state.db.lock() {
            migrate_document_path(&db, &src, &dst);
        }
        Ok(RelocateResult {
            final_path: display,
            updated_files: outcome.updated_files,
            moved_assets: outcome.moved_assets,
            warnings: outcome.warnings,
        })
    })
    .await
}

/// Move a symlink to `target` without touching its resolved target. Absolute
/// links (including dangling ones) can simply be renamed. A relative link is
/// recreated at the destination pointing at its canonical target, because
/// moving it verbatim to another directory would change what it points to.
/// The new link is created before the old one is removed, so a platform
/// without symlink permission leaves the original link untouched.
fn move_symlink_entry(
    checked: &LinkCheckedPath,
    target: &Path,
    source_path: &str,
) -> Result<(), AppError> {
    let raw_link = std::fs::read_link(&checked.link_path)?;
    if raw_link.is_absolute() {
        return std::fs::rename(&checked.link_path, target).map_err(AppError::Io);
    }
    let Some(resolved) = checked.canonical_target.clone() else {
        return Err(AppError::InvalidPath(format!(
            "Cannot move a dangling relative symlink: {source_path}"
        )));
    };
    create_file_link(target, &resolved).map_err(|err| {
        AppError::InvalidPath(format!(
            "Cannot recreate symlink at destination: {err}"
        ))
    })?;
    if let Err(err) = remove_link_entry(&checked.link_path) {
        let _ = remove_link_entry(target);
        return Err(AppError::Io(err));
    }
    Ok(())
}

/// Move one file (or file symlink) into another authorized folder. For a
/// symlink only `link_path` moves; the target stays where it is. Returns the
/// old and new link paths for recent/pin migration.
fn move_entry_core(
    allowed: &mut AllowedPaths,
    source_path: &str,
    dest_dir: &str,
) -> Result<(PathBuf, PathBuf), AppError> {
    let checked = allowed.ensure_no_follow_final(Path::new(source_path))?;
    let dest = allowed.ensure(Path::new(dest_dir))?;
    if std::fs::symlink_metadata(&checked.link_path).is_err() {
        return Err(AppError::InvalidPath(format!(
            "Source does not exist: {source_path}"
        )));
    }
    if checked.target_is_dir {
        return Err(AppError::InvalidPath(format!(
            "Only files can be moved: {source_path}"
        )));
    }
    if !dest.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "Not a folder: {dest_dir}"
        )));
    }
    let file_name = checked
        .link_path
        .file_name()
        .ok_or_else(|| AppError::InvalidPath(source_path.to_string()))?
        .to_os_string();
    let src_parent = checked
        .link_path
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
    // `symlink_metadata` catches an existing dangling link at the destination.
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(AppError::InvalidPath(format!(
            "Target already exists: {}",
            target.display()
        )));
    }
    if checked.is_symlink {
        move_symlink_entry(&checked, &target, source_path)?;
    } else {
        let real_target = checked
            .canonical_target
            .clone()
            .unwrap_or_else(|| checked.link_path.clone());
        std::fs::rename(&real_target, &target)?;
    }
    allowed.revoke(&checked.link_path);
    let _ = allowed.grant(&target);
    Ok((checked.link_path, target))
}

/// Trash one validated filesystem entry. Symlinks are trashed as the link
/// itself; if the platform trash operation fails or leaves the link behind,
/// only the link is removed, never its target.
fn trash_validated_entry(entry_path: &Path, is_symlink: bool) -> Result<(), AppError> {
    if is_symlink {
        let trashed_link = match trash::delete(entry_path) {
            Ok(()) => std::fs::symlink_metadata(entry_path).is_err(),
            Err(_) => false,
        };
        if trashed_link {
            return Ok(());
        }
        return remove_link_entry(entry_path).map_err(|e| AppError::Trash(e.to_string()));
    }
    trash::delete(entry_path).map_err(|e| AppError::Trash(e.to_string()))
}

/// Trash an entry while acting on the link itself for symlinks. Directory
/// links/Junctions are rejected before anything touches the disk; real
/// directories keep their previous trash behavior.
fn trash_entry_core(allowed: &AllowedPaths, path: &str) -> Result<PathBuf, AppError> {
    let checked = allowed.ensure_no_follow_final(Path::new(path))?;
    if checked.is_symlink && checked.target_is_dir {
        return Err(AppError::InvalidPath(format!(
            "Only files can be trashed: {path}"
        )));
    }
    trash_validated_entry(&checked.link_path, checked.is_symlink)?;
    Ok(checked.link_path)
}

/// Map a validated relative asset path back to the directory entry the user
/// sees, so a symlink asset is trashed as the link itself and never its
/// target. Falls back to the resolved path when there is no matching link.
fn asset_link_path(root: &Path, rel: &str, resolved: &Path) -> PathBuf {
    let normalized = rel.trim().replace('\\', "/");
    let mut candidate = root.to_path_buf();
    for part in normalized.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if !candidate.pop() || !candidate.starts_with(root) {
                    return resolved.to_path_buf();
                }
            }
            name => candidate.push(name),
        }
    }
    if candidate.starts_with(root) {
        let is_link = std::fs::symlink_metadata(&candidate)
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false);
        if is_link && std::fs::canonicalize(&candidate).ok().as_deref() == Some(resolved) {
            return candidate;
        }
    }
    resolved.to_path_buf()
}

/// Deprecated: documents and folders now use the in-app recycle bin
/// (`commands::trash::trash_entry`). Kept registered for compatibility; the
/// behavior (OS recycle bin, remove document records) is unchanged.
#[tauri::command]
pub async fn trash_path(app: AppHandle, path: String) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let link_path = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            trash_entry_core(&allowed, &path)?
        };
        if let Ok(db) = state.db.lock() {
            remove_document_records(&db, &link_path);
        }
        Ok(())
    })
    .await
}

/// Move a document into another (authorized) sub-folder. Both endpoints are
/// validated through the allow-list; an existing destination name is refused
/// so a drag can never overwrite another file. Document-scoped asset folders
/// and exclusive shared images travel with the document, Markdown relative
/// references are rewritten, and the caller migrates open tabs, recents, and
/// pins from the returned payload. `restore_assets` carries undo hints from a
/// previous move so original resource names are restored when possible.
#[tauri::command]
pub async fn move_path_entry(
    app: AppHandle,
    source_path: String,
    dest_dir: String,
    restore_assets: Option<Vec<RelocatedAsset>>,
) -> Result<RelocateResult, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let (src, target, outcome) = {
            let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            let (src, target) = move_entry_core(&mut allowed, &source_path, &dest_dir)?;
            let hints = restore_assets.as_deref().unwrap_or(&[]);
            let outcome =
                crate::fs::relocate::relocate_after_move_restoring(&allowed, &src, &target, hints);
            (src, target, outcome)
        };
        let display = display_root_path(&target);
        if let Ok(db) = state.db.lock() {
            migrate_document_path(&db, &src, &target);
        }
        Ok(RelocateResult {
            final_path: display,
            updated_files: outcome.updated_files,
            moved_assets: outcome.moved_assets,
            warnings: outcome.warnings,
        })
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
        let resolved = crate::allowed::resolve_existing_within(&root, &rel)?;
        if !resolved.is_file() {
            return Err(AppError::InvalidPath(format!("Not a file: {rel}")));
        }
        let entry_path = asset_link_path(&root, &rel, &resolved);
        let name = entry_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        if crate::fs::assets::image_ext(name).is_none() {
            return Err(AppError::InvalidPath(format!(
                "Not a supported image: {rel}"
            )));
        }
        let relative = entry_path
            .strip_prefix(&root)
            .map_err(|_| AppError::PathOutsideWorkspace(rel.clone()))?;
        let relative_str = relative.to_string_lossy().replace('\\', "/");
        if !crate::fs::assets::is_asset_rel_path(&relative_str, &configured_dirs) {
            return Err(AppError::InvalidPath(format!(
                "Not inside an assets, .assets or attachment folder: {rel}"
            )));
        }
        targets.push((rel, entry_path));
    }
    let displays: Vec<(String, String)> = targets
        .iter()
        .map(|(rel, target)| (rel.clone(), display_root_path(target)))
        .collect();
    let trashed = run_blocking(move || -> Result<Vec<String>, AppError> {
        let mut done = Vec::new();
        for (rel, target) in targets {
            let is_link = std::fs::symlink_metadata(&target)
                .map(|meta| meta.file_type().is_symlink())
                .unwrap_or(false);
            trash_validated_entry(&target, is_link)?;
            done.push(rel);
        }
        Ok(done)
    })
    .await?;
    if let Ok(db) = state.db.lock() {
        cleanup_trashed_asset_records(&db, &displays, &trashed);
    }
    Ok(trashed)
}

/// Drop per-path metadata for assets that were actually moved to the recycle
/// bin. Kept separate from the command so the cleanup hook is unit-testable
/// without driving a Tauri `State`.
fn cleanup_trashed_asset_records(db: &AppDb, displays: &[(String, String)], trashed: &[String]) {
    for (rel, display) in displays {
        if trashed.iter().any(|done| done == rel) {
            let _ = db.remove_recent_file(display);
            let _ = db.remove_pinned_file(display);
            let _ = db.remove_sort_state_under(display);
            let _ = db.remove_document_created_under(display);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use super::{
        asset_link_path, authorize_sort_folder_path, authorized_html_source, authorized_note_preview, authorized_note_summary,
        cleanup_trashed_asset_records,
        disk_fingerprint_for_target, empty_fingerprint, fingerprint_target_path,
        is_html_name, migrate_document_path, move_entry_core, normalized_document_key,
        read_html_source_file, read_note_preview_file,
        read_note_summary_file, record_document_saved, remove_document_records, remove_link_entry,
        rename_entry, resolve_document_entry, revoke_folder_root_core, summarize_note_prefix,
        trash_entry_core, validate_entry_name, CopiedImagePayload, HTML_SOURCE_BYTE_CAP,
        NOTE_PREVIEW_BYTE_CAP,
    };
    use crate::allowed::AllowedPaths;
    use crate::error::AppError;
    use crate::fs::atomic::{read_text_document, write_file_atomic};
    use crate::security::display_root_path;
    use crate::storage::db::AppDb;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-summary-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn temp_db(root: &Path) -> AppDb {
        let dir = root.join("appdata");
        std::fs::create_dir_all(&dir).unwrap();
        AppDb::open(&dir).unwrap()
    }

    fn assert_outside<T: std::fmt::Debug>(result: Result<T, AppError>, label: &str) {
        assert!(
            matches!(result, Err(AppError::PathOutsideWorkspace(_))),
            "{label}: expected PathOutsideWorkspace, got {result:?}"
        );
    }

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

    #[test]
    fn note_summary_strips_bom_crlf_and_leading_blank_lines() {
        let text = "\u{feff}\r\n\r\n  \r\n# 周报\r\n进展\r\n";
        assert_eq!(
            summarize_note_prefix(text.as_bytes()).as_deref(),
            Some("# 周报\n进展")
        );
    }

    #[test]
    fn note_summary_caps_lines_and_characters() {
        let many_lines = (1..=20)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let summary = summarize_note_prefix(many_lines.as_bytes()).unwrap();
        assert_eq!(summary.lines().count(), 8);

        let long = "中".repeat(600);
        let summary = summarize_note_prefix(long.as_bytes()).unwrap();
        assert_eq!(summary.chars().count(), 400);
    }

    #[test]
    fn note_summary_handles_a_byte_cap_inside_a_multibyte_character() {
        let bytes = "你好".as_bytes();
        assert_eq!(summarize_note_prefix(&bytes[..4]).as_deref(), Some("你"));
        assert_eq!(summarize_note_prefix(&bytes[..1]), None);
    }

    #[test]
    fn note_summary_returns_none_for_empty_or_invalid_input() {
        assert_eq!(summarize_note_prefix(b""), None);
        assert_eq!(summarize_note_prefix(b" \r\n\t"), None);
        assert_eq!(summarize_note_prefix(&[0xff, 0xfe, 0x00]), None);
    }

    #[test]
    fn note_summary_file_reads_only_markdown_files_and_prefixes() {
        let dir = temp_dir();
        let note = dir.join("周报.md");
        std::fs::write(&note, "# 周报\n\n正文").unwrap();
        assert_eq!(
            read_note_summary_file(&note).as_deref(),
            Some("# 周报\n\n正文")
        );

        let text = dir.join("notes.txt");
        std::fs::write(&text, "not markdown").unwrap();
        assert_eq!(read_note_summary_file(&text), None);
        assert_eq!(read_note_summary_file(&dir.join("missing.md")), None);

        let folder = dir.join("folder.md");
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(read_note_summary_file(&folder), None);

        let big = dir.join("big.md");
        let body = format!("first line\n{}", "x".repeat(64 * 1024));
        std::fs::write(&big, body).unwrap();
        let summary = read_note_summary_file(&big).unwrap();
        assert!(summary.starts_with("first line\n"));
        assert!(summary.chars().count() <= 400);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn note_summary_enforces_the_allow_list_and_extension() {
        let root = temp_dir();
        let granted = root.join("granted");
        let outside = root.join("outside");
        std::fs::create_dir_all(&granted).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let note = granted.join("周报.md");
        std::fs::write(&note, "# 周报\n正文").unwrap();
        let text = granted.join("notes.txt");
        std::fs::write(&text, "not markdown").unwrap();
        let hidden = outside.join("secret.md");
        std::fs::write(&hidden, "secret").unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&granted).unwrap();
        assert_eq!(
            authorized_note_summary(&allowed, &note).as_deref(),
            Some("# 周报\n正文")
        );
        assert_eq!(authorized_note_summary(&allowed, &text), None);
        assert_eq!(authorized_note_summary(&allowed, &hidden), None);
        let escape = granted.join("..").join("outside").join("secret.md");
        assert_eq!(authorized_note_summary(&allowed, &escape), None);

        // A single-file grant must not authorize a sibling note.
        let sibling = granted.join("兄弟.md");
        std::fs::write(&sibling, "sibling").unwrap();
        let mut single = AllowedPaths::default();
        single.grant(&note).unwrap();
        assert!(authorized_note_summary(&single, &note).is_some());
        assert_eq!(authorized_note_summary(&single, &sibling), None);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn note_summary_reads_only_the_prefix_cap() {
        let dir = temp_dir();
        // The first 16 KiB are blank lines; the body starts after the cap.
        let late = dir.join("late.md");
        let late_body = format!("{}\nlate line\n", "\n".repeat(16 * 1024));
        std::fs::write(&late, late_body).unwrap();
        assert_eq!(read_note_summary_file(&late), None);

        // Eight normal lines fit in the prefix; anything past the byte cap or
        // past the 8-line/400-character limits must not leak into the summary.
        let many = dir.join("many.md");
        let lines = (1..=8)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let many_body = format!("{lines}\n{}\nafter cap\n", "x".repeat(20 * 1024));
        std::fs::write(&many, many_body).unwrap();
        let summary = read_note_summary_file(&many).unwrap();
        assert!(summary.lines().count() <= 8);
        assert!(summary.chars().count() <= 400);
        assert!(!summary.contains("after cap"));
        assert!(summary.starts_with("line 1\nline 2"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn note_preview_reads_full_markdown_and_normalizes_line_endings() {
        let dir = temp_dir();
        let note = dir.join("完整笔记.md");
        std::fs::write(&note, "\u{feff}# 标题\r\n\r\n第一段\r\n第二段\r\n").unwrap();
        assert_eq!(
            read_note_preview_file(&note).as_deref(),
            Some("# 标题\n\n第一段\n第二段\n")
        );

        let markdown = dir.join("UPPER.MARKDOWN");
        std::fs::write(&markdown, "全文").unwrap();
        assert_eq!(read_note_preview_file(&markdown).as_deref(), Some("全文"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn note_preview_rejects_non_markdown_missing_and_directories() {
        let dir = temp_dir();
        let text = dir.join("notes.txt");
        std::fs::write(&text, "not markdown").unwrap();
        assert_eq!(read_note_preview_file(&text), None);
        assert_eq!(read_note_preview_file(&dir.join("missing.md")), None);

        let folder = dir.join("folder.md");
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(read_note_preview_file(&folder), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn note_preview_enforces_the_byte_cap_including_multibyte_text() {
        assert_eq!(NOTE_PREVIEW_BYTE_CAP, 256 * 1024);
        let dir = temp_dir();
        // 256 KiB exactly: 87,381 three-byte chars + one ASCII byte.
        let exact = dir.join("exact.md");
        let mut exact_bytes = "你".repeat((NOTE_PREVIEW_BYTE_CAP - 1) / 3).into_bytes();
        exact_bytes.push(b'a');
        assert_eq!(exact_bytes.len(), NOTE_PREVIEW_BYTE_CAP);
        std::fs::write(&exact, &exact_bytes).unwrap();
        let text = read_note_preview_file(&exact).unwrap();
        assert_eq!(text.len(), NOTE_PREVIEW_BYTE_CAP);
        assert!(text.ends_with('a'));

        // One byte over the cap is refused rather than truncated.
        let over = dir.join("over.md");
        let mut over_bytes = exact_bytes.clone();
        over_bytes.push(b'b');
        std::fs::write(&over, &over_bytes).unwrap();
        assert_eq!(read_note_preview_file(&over), None);

        // A multi-byte character that would be cut by the cap must not produce
        // a replacement-character preview.
        let cut = dir.join("cut.md");
        let mut cut_bytes = "你".repeat(NOTE_PREVIEW_BYTE_CAP / 3).into_bytes();
        cut_bytes.push(0xe4);
        assert!(cut_bytes.len() <= NOTE_PREVIEW_BYTE_CAP);
        std::fs::write(&cut, &cut_bytes).unwrap();
        assert_eq!(read_note_preview_file(&cut), None);

        let invalid = dir.join("invalid.md");
        std::fs::write(&invalid, [0xff, 0xfe, 0x00]).unwrap();
        assert_eq!(read_note_preview_file(&invalid), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn note_preview_enforces_the_allow_list() {
        let root = temp_dir();
        let granted = root.join("granted");
        let outside = root.join("outside");
        std::fs::create_dir_all(&granted).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let note = granted.join("周报.md");
        std::fs::write(&note, "# 周报\n正文").unwrap();
        let text = granted.join("notes.txt");
        std::fs::write(&text, "not markdown").unwrap();
        let hidden = outside.join("secret.md");
        std::fs::write(&hidden, "secret").unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&granted).unwrap();
        assert_eq!(
            authorized_note_preview(&allowed, &note).as_deref(),
            Some("# 周报\n正文")
        );
        assert_eq!(authorized_note_preview(&allowed, &text), None);
        assert_eq!(authorized_note_preview(&allowed, &hidden), None);
        let escape = granted.join("..").join("outside").join("secret.md");
        assert_eq!(authorized_note_preview(&allowed, &escape), None);

        // A single-file grant must not authorize a sibling note.
        let sibling = granted.join("兄弟.md");
        std::fs::write(&sibling, "sibling").unwrap();
        let mut single = AllowedPaths::default();
        single.grant(&note).unwrap();
        assert!(authorized_note_preview(&single, &note).is_some());
        assert_eq!(authorized_note_preview(&single, &sibling), None);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn file_symlink_content_ops_write_target_and_records_use_link_path() {
        let root = temp_dir();
        let vault = root.join("vault");
        fs::create_dir_all(&vault).unwrap();
        let real = vault.join("real.md");
        fs::write(&real, "# 原文\n").unwrap();
        let link = vault.join("link.md");
        if !crate::allowed::test_support::try_create_file_symlink(&link, &real) {
            crate::allowed::test_support::assert_symlink_decision_fallback();
            let _ = fs::remove_dir_all(&root);
            return;
        }
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        let link_str = link.to_str().unwrap();
        let (checked, target) = resolve_document_entry(&allowed, link_str).unwrap();
        let canon_vault = fs::canonicalize(&vault).unwrap();
        let canon_real = fs::canonicalize(&real).unwrap();
        assert!(checked.is_symlink);
        assert!(!checked.is_broken);
        assert!(!checked.target_is_dir);
        assert_eq!(checked.link_path, canon_vault.join("link.md"));
        assert_eq!(target, canon_real);

        assert_eq!(read_text_document(&target).unwrap().content, "# 原文\n");
        write_file_atomic(&target, "更新后的内容\n", "lf", "utf-8", None).unwrap();
        assert_eq!(fs::read_to_string(&real).unwrap(), "更新后的内容\n");
        assert_eq!(fs::read_to_string(&link).unwrap(), "更新后的内容\n");
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::canonicalize(&link).unwrap(), canon_real);

        // Fingerprint reads the canonical target after the save.
        let again = allowed.ensure_no_follow_final(&link).unwrap();
        let fp_target = fingerprint_target_path(&again, link_str).unwrap().unwrap();
        assert_eq!(fp_target, canon_real);
        let fp = disk_fingerprint_for_target(&fp_target).unwrap();
        assert!(fp.exists);
        assert_eq!(fp.size_bytes, "更新后的内容\n".len() as u64);

        // Crash drafts / recents / pins are keyed by the link path.
        let link_display = display_root_path(&checked.link_path);
        let real_display = display_root_path(&canon_real);
        assert_ne!(link_display, real_display);
        let draft_key = normalized_document_key(&allowed, link_str).unwrap();
        assert_eq!(draft_key, link_display);
        assert_ne!(draft_key, real_display);
        let db = temp_db(&root);
        db.write_path_crash_draft(&draft_key, "draft", "base")
            .unwrap();
        assert_eq!(db.list_path_crash_drafts().unwrap().len(), 1);
        // The normalized key matches the one `record_document_saved` clears.
        let saved_key = normalized_document_key(&allowed, link_str).unwrap();
        assert_eq!(saved_key, link_display);
        let pin = allowed.ensure_no_follow_final(Path::new(link_str)).unwrap();
        db.set_file_pinned(&display_root_path(&pin.link_path), true)
            .unwrap();
        record_document_saved(&db, &checked.link_path);
        assert!(db.list_path_crash_drafts().unwrap().is_empty());
        let recent = db.list_recent_files().unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].path, link_display);
        assert_eq!(recent[0].file_name, "link.md");
        let pinned = db.list_pinned_files().unwrap();
        assert_eq!(pinned, vec![link_display.clone()]);
        assert!(recent.iter().all(|r| r.path != real_display));
        assert!(pinned.iter().all(|p| p != &real_display));
        drop(db);

        remove_link_entry(&link).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn broken_and_directory_links_are_rejected_by_content_and_path_ops() {
        let root = temp_dir();
        let vault = root.join("vault");
        let sub = vault.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        let dead = vault.join("dead.md");
        if crate::allowed::test_support::try_create_file_symlink(&dead, &vault.join("missing.md"))
        {
            let dead_str = dead.to_str().unwrap();
            let err = resolve_document_entry(&allowed, dead_str).unwrap_err();
            assert!(matches!(err, AppError::BrokenSymlink(_)), "{err:?}");
            let checked = allowed.ensure_no_follow_final(&dead).unwrap();
            assert!(checked.is_symlink);
            assert!(checked.is_broken);
            assert!(!checked.target_is_dir);
            assert!(fingerprint_target_path(&checked, dead_str)
                .unwrap()
                .is_none());
            assert!(!vault.join("missing.md").exists());
            assert!(fs::symlink_metadata(&dead).unwrap().file_type().is_symlink());
            remove_link_entry(&dead).unwrap();
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        // Directory link / Junction: refused as a non-file and left untouched.
        let dir_link = vault.join("dir-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &dir_link, &sub
        ));
        let dir_str = dir_link.to_str().unwrap();
        let checked = allowed.ensure_no_follow_final(&dir_link).unwrap();
        assert!(checked.is_symlink);
        assert!(checked.target_is_dir);
        assert!(matches!(
            resolve_document_entry(&allowed, dir_str),
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            fingerprint_target_path(&checked, dir_str),
            Err(AppError::InvalidPath(_))
        ));
        let renamed = vault.join("dir-renamed");
        assert!(matches!(
            rename_entry(&mut allowed, dir_str, renamed.to_str().unwrap()),
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            move_entry_core(&mut allowed, dir_str, vault.to_str().unwrap()),
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            trash_entry_core(&allowed, dir_str),
            Err(AppError::InvalidPath(_))
        ));
        assert!(fs::symlink_metadata(&dir_link).is_ok());
        assert!(fs::symlink_metadata(&renamed).is_err());
        assert!(sub.is_dir());

        remove_link_entry(&dir_link).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn broken_link_reports_broken_symlink_and_trashes_safely() {
        let root = temp_dir();
        let vault = root.join("vault");
        let sub = vault.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let gone = vault.join("gone");
        fs::create_dir_all(&gone).unwrap();
        let dead = vault.join("dead-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &dead, &gone
        ));
        fs::remove_dir(&gone).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        let dead_str = dead.to_str().unwrap();

        let checked = allowed.ensure_no_follow_final(&dead).unwrap();
        assert!(checked.is_symlink && checked.is_broken);
        assert!(matches!(
            resolve_document_entry(&allowed, dead_str),
            Err(AppError::BrokenSymlink(_))
        ));
        let fp = fingerprint_target_path(&checked, dead_str).unwrap();
        assert!(fp.is_none());
        let empty = empty_fingerprint();
        assert!(!empty.exists);
        assert_eq!(empty.modified_ms, 0);
        assert_eq!(empty.size_bytes, 0);

        // A broken link can be renamed in place; only the link itself moves.
        let renamed_dest = vault.join("dead-renamed");
        let (old_src, new_dst) =
            rename_entry(&mut allowed, dead_str, renamed_dest.to_str().unwrap()).unwrap();
        assert_eq!(old_src, fs::canonicalize(&vault).unwrap().join("dead-link"));
        assert_eq!(
            new_dst,
            fs::canonicalize(&vault).unwrap().join("dead-renamed")
        );
        assert!(fs::symlink_metadata(&dead).is_err());
        assert!(fs::symlink_metadata(&renamed_dest)
            .unwrap()
            .file_type()
            .is_symlink());
        assert!(allowed
            .ensure_no_follow_final(&renamed_dest)
            .unwrap()
            .is_broken);

        // Moving a dangling link with an absolute target relocates only the link.
        let (moved_src, moved_dst) =
            move_entry_core(&mut allowed, renamed_dest.to_str().unwrap(), sub.to_str().unwrap())
                .unwrap();
        assert_eq!(moved_src, new_dst);
        assert_eq!(moved_dst, fs::canonicalize(&sub).unwrap().join("dead-renamed"));
        assert!(fs::symlink_metadata(&renamed_dest).is_err());
        let moved_checked = allowed.ensure_no_follow_final(&moved_dst).unwrap();
        assert!(moved_checked.is_symlink && moved_checked.is_broken);

        // Trash removes only the broken link.
        let trashed = trash_entry_core(&allowed, moved_dst.to_str().unwrap()).unwrap();
        assert_eq!(trashed, moved_dst);
        assert!(fs::symlink_metadata(&moved_dst).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn file_symlink_rename_move_and_trash_touch_only_the_link() {
        let root = temp_dir();
        let vault = root.join("vault");
        let sub = vault.join("sub");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&sub).unwrap();
        let real = vault.join("real.md");
        fs::write(&real, "real bytes").unwrap();
        let link = vault.join("link.md");
        if !crate::allowed::test_support::try_create_file_symlink(&link, &real) {
            crate::allowed::test_support::assert_symlink_decision_fallback();
            let _ = fs::remove_dir_all(&root);
            return;
        }
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        let canon_vault = fs::canonicalize(&vault).unwrap();
        let canon_sub = fs::canonicalize(&sub).unwrap();
        let canon_real = fs::canonicalize(&real).unwrap();
        let db = temp_db(&root);

        let old_display = display_root_path(&canon_vault.join("link.md"));
        db.record_recent_file(&old_display, "link.md").unwrap();
        db.set_file_pinned(&old_display, true).unwrap();

        // Rename only renames the link.
        let renamed = vault.join("renamed.md");
        let (old_src, renamed_path) = rename_entry(
            &mut allowed,
            link.to_str().unwrap(),
            renamed.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(old_src, canon_vault.join("link.md"));
        assert_eq!(renamed_path, canon_vault.join("renamed.md"));
        assert!(fs::symlink_metadata(&link).is_err());
        assert!(fs::symlink_metadata(&renamed)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::canonicalize(&renamed).unwrap(), canon_real);
        assert_eq!(fs::read_to_string(&real).unwrap(), "real bytes");
        assert_eq!(fs::read_to_string(&renamed).unwrap(), "real bytes");
        migrate_document_path(&db, &old_src, &renamed_path);
        let recent = db.list_recent_files().unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].path, display_root_path(&renamed_path));
        assert_eq!(recent[0].file_name, "renamed.md");
        assert_eq!(
            db.list_pinned_files().unwrap(),
            vec![display_root_path(&renamed_path)]
        );

        // Move only moves the link; real.md stays in the vault root.
        let (moved_src, moved_dst) = move_entry_core(
            &mut allowed,
            renamed.to_str().unwrap(),
            sub.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(moved_src, canon_vault.join("renamed.md"));
        assert_eq!(moved_dst, canon_sub.join("renamed.md"));
        assert!(fs::symlink_metadata(&renamed).is_err());
        assert!(fs::symlink_metadata(&moved_dst)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::canonicalize(&moved_dst).unwrap(), canon_real);
        assert_eq!(fs::read_to_string(&real).unwrap(), "real bytes");
        assert!(!sub.join("real.md").exists());
        migrate_document_path(&db, &moved_src, &moved_dst);
        let moved_display = display_root_path(&moved_dst);
        let recent = db.list_recent_files().unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].path, moved_display);
        assert_eq!(db.list_pinned_files().unwrap(), vec![moved_display.clone()]);

        let (checked, target) =
            resolve_document_entry(&allowed, moved_dst.to_str().unwrap()).unwrap();
        assert!(checked.is_symlink);
        assert_eq!(target, canon_real);

        // Trash only removes the link; the target survives.
        let removed = trash_entry_core(&allowed, moved_dst.to_str().unwrap()).unwrap();
        assert_eq!(removed, canon_sub.join("renamed.md"));
        assert!(fs::symlink_metadata(&moved_dst).is_err());
        assert_eq!(fs::read_to_string(&real).unwrap(), "real bytes");
        assert!(real.is_file());
        remove_document_records(&db, &removed);
        assert!(db.list_recent_files().unwrap().is_empty());
        assert!(db.list_pinned_files().unwrap().is_empty());
        drop(db);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn relative_file_symlink_move_recreates_link_and_broken_relative_fails_cleanly() {
        use std::os::unix::fs::symlink;

        let root = temp_dir();
        let vault = root.join("vault");
        let sub = vault.join("sub");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&sub).unwrap();
        let real = vault.join("real.md");
        fs::write(&real, "relative target").unwrap();
        let link = vault.join("rel-link.md");
        symlink("real.md", &link).unwrap();
        let dead = vault.join("dead-rel.md");
        symlink("missing.md", &dead).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        let canon_real = fs::canonicalize(&real).unwrap();
        let canon_sub = fs::canonicalize(&sub).unwrap();

        let (_, moved) =
            move_entry_core(&mut allowed, link.to_str().unwrap(), sub.to_str().unwrap()).unwrap();
        assert_eq!(moved, canon_sub.join("rel-link.md"));
        assert!(fs::symlink_metadata(&link).is_err());
        assert!(fs::symlink_metadata(&moved)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::canonicalize(&moved).unwrap(), canon_real);
        assert_eq!(fs::read_to_string(&moved).unwrap(), "relative target");
        assert_eq!(fs::read_to_string(&real).unwrap(), "relative target");

        let err = move_entry_core(&mut allowed, dead.to_str().unwrap(), sub.to_str().unwrap())
            .unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");
        assert!(fs::symlink_metadata(&dead).is_ok());
        assert!(fs::symlink_metadata(&sub.join("dead-rel.md")).is_err());

        remove_link_entry(&moved).unwrap();
        remove_link_entry(&dead).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trash_delete_does_not_follow_links_to_their_targets() {
        let root = temp_dir();
        let target_dir = root.join("target-dir");
        fs::create_dir_all(&target_dir).unwrap();
        let real = target_dir.join("real.md");
        fs::write(&real, "keep me").unwrap();
        let link = root.join("link-dir");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &link,
            &target_dir
        ));

        let result = trash::delete(&link);
        match &result {
            Ok(()) => eprintln!("trash::delete moved the link itself; target survived"),
            Err(err) => eprintln!("trash::delete rejected the link: {err}; fallback removes link only"),
        }
        // Whatever the trash crate returns, the target directory and file survive.
        assert!(target_dir.is_dir(), "target dir removed by trash::delete");
        assert!(real.is_file(), "target file removed by trash::delete");
        assert_eq!(fs::read_to_string(&real).unwrap(), "keep me");
        if result.is_err() || fs::symlink_metadata(&link).is_ok() {
            remove_link_entry(&link).unwrap();
        }
        assert!(fs::symlink_metadata(&link).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn escaping_file_symlinks_are_rejected_by_every_command() {
        let root = temp_dir();
        let vault = root.join("vault");
        let sub = vault.join("sub");
        let outside = root.join("outside");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.md");
        fs::write(&secret, "secret").unwrap();
        let escape_link = vault.join("escape.md");
        if !crate::allowed::test_support::try_create_file_symlink(&escape_link, &secret) {
            crate::allowed::test_support::assert_symlink_decision_fallback();
            let _ = fs::remove_dir_all(&root);
            return;
        }
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        let escape_str = escape_link.to_str().unwrap();

        assert_outside(
            allowed.ensure_no_follow_final(&escape_link).map(|_| ()),
            "ensure_no_follow_final",
        );
        assert_outside(
            resolve_document_entry(&allowed, escape_str),
            "read/write resolve",
        );
        assert_outside(
            rename_entry(
                &mut allowed,
                escape_str,
                vault.join("renamed.md").to_str().unwrap(),
            ),
            "rename",
        );
        assert_outside(
            move_entry_core(&mut allowed, escape_str, sub.to_str().unwrap()),
            "move",
        );
        assert_outside(trash_entry_core(&allowed, escape_str), "trash");

        assert_eq!(fs::read_to_string(&secret).unwrap(), "secret");
        assert!(fs::symlink_metadata(&escape_link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert!(fs::symlink_metadata(vault.join("renamed.md")).is_err());
        assert!(fs::symlink_metadata(sub.join("escape.md")).is_err());

        remove_link_entry(&escape_link).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn asset_link_path_maps_relative_assets_to_the_link_not_its_target() {
        let root = temp_dir();
        let canon_root = fs::canonicalize(&root).unwrap();
        let target_dir = root.join("target");
        fs::create_dir_all(&target_dir).unwrap();
        fs::write(target_dir.join("real.png"), b"x").unwrap();
        let link_dir = root.join("assets");
        fs::create_dir_all(&link_dir).unwrap();
        let link = link_dir.join("linked.png");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &link,
            &target_dir
        ));
        let resolved = fs::canonicalize(&link).unwrap();
        let mapped = asset_link_path(&canon_root, "assets/linked.png", &resolved);
        assert_eq!(mapped, canon_root.join("assets").join("linked.png"));

        let normal = link_dir.join("normal.png");
        fs::write(&normal, b"x").unwrap();
        let normal_resolved = fs::canonicalize(&normal).unwrap();
        assert_eq!(
            asset_link_path(&canon_root, "assets/normal.png", &normal_resolved),
            normal_resolved
        );
        // Relative traversal never turns a plain target into a link mapping.
        assert_eq!(
            asset_link_path(&canon_root, "../normal.png", &normal_resolved),
            normal_resolved
        );

        remove_link_entry(&link).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copied_image_payload_serializes_camel_case_fields() {
        let payload = CopiedImagePayload {
            width: 4,
            height: 3,
            byte_length: 120,
            mime: "image/png".to_string(),
            clipboard_seq: Some(42),
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(value["width"], 4);
        assert_eq!(value["height"], 3);
        assert_eq!(value["byteLength"], 120);
        assert_eq!(value["mime"], "image/png");
        assert_eq!(value["clipboardSeq"], 42);

        let without_seq = CopiedImagePayload {
            clipboard_seq: None,
            ..payload
        };
        let value = serde_json::to_value(&without_seq).unwrap();
        assert!(value["clipboardSeq"].is_null());
    }

    #[test]
    fn html_source_reads_normalizes_bom_and_newlines() {
        let dir = temp_dir();
        let file = dir.join("卡片.HTML");
        fs::write(&file, "\u{feff}<!doctype html>\r\n<html><body>\rhi</body></html>").unwrap();
        assert_eq!(
            read_html_source_file(&file).unwrap(),
            "<!doctype html>\n<html><body>\nhi</body></html>"
        );
        assert!(is_html_name(Path::new("a/b.htm")));
        assert!(is_html_name(Path::new("a/b.HtM")));
        assert!(!is_html_name(Path::new("a/b.md")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn html_source_rejects_wrong_extension_and_invalid_utf8() {
        let dir = temp_dir();
        let text = dir.join("notes.txt");
        fs::write(&text, "<div>hi</div>").unwrap();
        assert!(matches!(
            read_html_source_file(&text),
            Err(AppError::InvalidPath(_))
        ));
        let binary = dir.join("bad.html");
        fs::write(&binary, [0xff, 0xfe, 0x00]).unwrap();
        assert!(matches!(
            read_html_source_file(&binary),
            Err(AppError::InvalidPath(_))
        ));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn html_source_enforces_the_size_cap() {
        let dir = temp_dir();
        let exact = dir.join("exact.html");
        fs::write(&exact, vec![b'a'; HTML_SOURCE_BYTE_CAP]).unwrap();
        assert_eq!(read_html_source_file(&exact).unwrap().len(), HTML_SOURCE_BYTE_CAP);
        let over = dir.join("over.html");
        fs::write(&over, vec![b'a'; HTML_SOURCE_BYTE_CAP + 1]).unwrap();
        assert!(matches!(
            read_html_source_file(&over),
            Err(AppError::HtmlSourceTooLarge(_))
        ));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn html_source_requires_allow_list_authorization() {
        let root = temp_dir();
        let granted = root.join("granted");
        let outside = root.join("outside");
        std::fs::create_dir_all(&granted).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let allowed_file = granted.join("page.html");
        fs::write(&allowed_file, "<div>ok</div>").unwrap();
        let hidden = outside.join("secret.html");
        fs::write(&hidden, "<div>secret</div>").unwrap();
        let note = granted.join("note.md");
        fs::write(&note, "# note").unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&granted).unwrap();
        assert_eq!(
            authorized_html_source(&allowed, &allowed_file).unwrap(),
            "<div>ok</div>"
        );
        assert!(matches!(
            authorized_html_source(&allowed, &hidden),
            Err(AppError::PathOutsideWorkspace(_))
        ));
        assert!(matches!(
            authorized_html_source(&allowed, &note),
            Err(AppError::InvalidPath(_))
        ));

        // A single-file grant must not authorize a sibling HTML file.
        let sibling = granted.join("sibling.html");
        fs::write(&sibling, "<div>sibling</div>").unwrap();
        let mut single = AllowedPaths::default();
        single.grant(&allowed_file).unwrap();
        assert!(authorized_html_source(&single, &allowed_file).is_ok());
        assert!(matches!(
            authorized_html_source(&single, &sibling),
            Err(AppError::PathOutsideWorkspace(_))
        ));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn sort_folder_authorization_is_bounded_and_path_hooks_migrate_sort_state() {
        let root = temp_dir();
        let vault = root.join("Notes");
        let docs = vault.join("docs");
        let child = docs.join("child");
        let guides = vault.join("Guides");
        let other = vault.join("other");
        fs::create_dir_all(&child).unwrap();
        fs::create_dir_all(guides.join("child")).unwrap();
        fs::create_dir_all(&other).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        // Commands authorize the granted root folder and its children without
        // admitting anything outside the grant.
        let outside = root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        assert!(authorize_sort_folder_path(&allowed, vault.to_str().unwrap()).is_ok());
        assert!(authorize_sort_folder_path(&allowed, docs.to_str().unwrap()).is_ok());
        assert!(authorize_sort_folder_path(&allowed, other.to_str().unwrap()).is_ok());
        assert!(matches!(
            authorize_sort_folder_path(&allowed, outside.to_str().unwrap()),
            Err(AppError::PathOutsideWorkspace(_))
        ));

        let canon = |path: &Path| fs::canonicalize(path).unwrap();
        let disp_key = |path: &Path| {
            display_root_path(path)
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_lowercase()
        };
        let db = temp_db(&root);
        let names = |values: &[&str]| values.iter().map(|v| v.to_string()).collect::<Vec<_>>();
        db.set_sidebar_sort_mode("manual").unwrap();
        db.set_manual_sort_order(&display_root_path(&canon(&vault)), &names(&["docs", "a.md"]))
            .unwrap();
        db.set_manual_sort_order(&display_root_path(&canon(&docs)), &names(&["z.md", "x.md"]))
            .unwrap();
        db.set_manual_sort_order(
            &display_root_path(&canon(&child)),
            &names(&["inner.md"]),
        )
        .unwrap();
        db.set_manual_sort_order(&display_root_path(&canon(&other)), &names(&["o.md"]))
            .unwrap();
        db.set_folder_sort_override(&display_root_path(&canon(&docs)), Some("modified"))
            .unwrap();
        db.set_folder_sort_override(&display_root_path(&canon(&child)), Some("name"))
            .unwrap();

        // Renaming/moving a folder (and its descendants) migrates keys and lists.
        migrate_document_path(&db, &canon(&docs), &canon(&guides));
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(
            prefs.manual_orders.get(&disp_key(&canon(&vault))),
            Some(&names(&["Guides", "a.md"]))
        );
        assert_eq!(
            prefs.manual_orders.get(&disp_key(&canon(&guides))),
            Some(&names(&["z.md", "x.md"]))
        );
        assert_eq!(
            prefs
                .manual_orders
                .get(&disp_key(&canon(&guides.join("child")))),
            Some(&names(&["inner.md"]))
        );
        assert_eq!(
            prefs.folder_overrides.get(&disp_key(&canon(&guides))),
            Some(&"modified".to_string())
        );
        assert_eq!(
            prefs
                .folder_overrides
                .get(&disp_key(&canon(&guides.join("child")))),
            Some(&"name".to_string())
        );

        // Removing a folder drops its keys/override and the parent list entry.
        remove_document_records(&db, &canon(&guides));
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(
            prefs.manual_orders.get(&disp_key(&canon(&vault))),
            Some(&names(&["a.md"]))
        );
        assert!(!prefs
            .manual_orders
            .keys()
            .any(|key| key.ends_with("/guides") || key.ends_with("/guides/child")));
        assert!(!prefs
            .folder_overrides
            .keys()
            .any(|key| key.ends_with("/guides") || key.ends_with("/guides/child")));
        drop(db);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn document_created_time_follows_migrate_and_remove_hooks() {
        let root = temp_dir();
        let db = temp_db(&root);
        let old = root.join("old.md");
        let moved = root.join("moved").join("old.md");
        let old_display = display_root_path(&old);
        let moved_display = display_root_path(&moved);

        assert_eq!(
            db.record_document_created(&old_display, 1_700_000_000_000)
                .unwrap(),
            1_700_000_000_000
        );
        migrate_document_path(&db, &old, &moved);
        assert_eq!(
            db.record_document_created(&moved_display, 42).unwrap(),
            1_700_000_000_000
        );
        // Old key is gone, so a fresh file at the old path records its own time.
        assert_eq!(
            db.record_document_created(&old_display, 42).unwrap(),
            42
        );
        remove_document_records(&db, &moved);
        assert_eq!(
            db.record_document_created(&moved_display, 99).unwrap(),
            99
        );
        drop(db);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn comments_follow_migrate_and_remove_hooks() {
        let root = temp_dir();
        let db = temp_db(&root);
        let docs = root.join("docs");
        let guides = root.join("guides");
        let nested = docs.join("sub").join("note.md");
        let sibling = root.join("docs2").join("note.md");
        let anchor = crate::storage::db::default_comment_anchor();
        let created = db
            .create_comment(
                &display_root_path(&nested),
                "document",
                &anchor,
                "nested comment",
                None,
            )
            .unwrap();
        db.create_comment(
            &display_root_path(&sibling),
            "document",
            &anchor,
            "sibling comment",
            None,
        )
        .unwrap();

        // Renaming the folder moves nested comments with it, including replies.
        db.create_comment(
            &display_root_path(&docs.join("sub").join("note.md")),
            "document",
            &crate::storage::db::default_comment_anchor(),
            "reply",
            Some(&created.id),
        )
        .unwrap();
        migrate_document_path(&db, &docs, &guides);
        let moved = db
            .list_comments(&display_root_path(&guides.join("sub").join("note.md")))
            .unwrap();
        assert_eq!(moved.len(), 2);
        assert!(db
            .list_comments(&display_root_path(&nested))
            .unwrap()
            .is_empty());
        // Sibling prefix keeps its comments.
        assert_eq!(
            db.list_comments(&display_root_path(&sibling))
                .unwrap()
                .len(),
            1
        );

        // Removing the renamed folder deletes its comments only.
        remove_document_records(&db, &guides);
        assert!(db
            .list_comments(&display_root_path(&guides.join("sub").join("note.md")))
            .unwrap()
            .is_empty());
        assert_eq!(
            db.list_comments(&display_root_path(&sibling))
                .unwrap()
                .len(),
            1
        );
        drop(db);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trashed_unused_asset_clears_document_created_time() {
        let root = temp_dir();
        let db = temp_db(&root);
        let unused = root.join("assets").join("unused.png");
        let kept = root.join("assets").join("kept.png");
        let unused_display = display_root_path(&unused);
        let kept_display = display_root_path(&kept);

        assert_eq!(
            db.record_document_created(&unused_display, 1_700_000_000_123)
                .unwrap(),
            1_700_000_000_123
        );
        db.record_document_created(&kept_display, 1_700_000_000_456)
            .unwrap();

        let displays = vec![
            ("assets/unused.png".to_string(), unused_display.clone()),
            ("assets/kept.png".to_string(), kept_display.clone()),
        ];
        let trashed = vec!["assets/unused.png".to_string()];
        cleanup_trashed_asset_records(&db, &displays, &trashed);

        // The trashed asset's key is gone, so a fresh file records its own time.
        assert_eq!(db.record_document_created(&unused_display, 42).unwrap(), 42);
        // An asset that was not trashed keeps its original creation time.
        assert_eq!(
            db.record_document_created(&kept_display, 42).unwrap(),
            1_700_000_000_456
        );
        drop(db);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn revoke_folder_root_core_revokes_root_and_keeps_other_roots() {
        let base = temp_dir();
        let a = base.join("a");
        let b = base.join("b");
        fs::create_dir_all(a.join("sub")).unwrap();
        fs::create_dir_all(b.join("sub")).unwrap();
        let a_file = a.join("sub").join("one.md");
        let b_file = b.join("sub").join("two.md");
        fs::write(&a_file, "a").unwrap();
        fs::write(&b_file, "b").unwrap();

        let mut allowed = AllowedPaths::default();
        let a_canon = allowed.grant(&a).unwrap();
        let b_canon = allowed.grant(&b).unwrap();
        assert!(allowed.is_allowed(&a_file));
        assert!(allowed.is_allowed(&b_file));

        let a_s = a.to_string_lossy().into_owned();
        let b_s = b.to_string_lossy().into_owned();
        revoke_folder_root_core(&mut allowed, &a_s, &[b_s]);

        assert!(!allowed.is_allowed(&a));
        assert!(!allowed.is_allowed(&a_file));
        assert!(allowed.is_allowed(&b));
        assert!(allowed.is_allowed(&b_file));
        let roots = allowed.folder_roots();
        assert_eq!(roots.len(), 1);
        assert!(roots.contains(&b_canon));
        assert!(!roots.contains(&a_canon));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn revoke_folder_root_core_regrants_nested_kept_root() {
        let base = temp_dir();
        let a = base.join("a");
        let sub = a.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let other = a.join("other.md");
        let sub_file = sub.join("x.md");
        fs::write(&other, "o").unwrap();
        fs::write(&sub_file, "x").unwrap();
        let a_s = a.to_string_lossy().into_owned();
        let sub_s = sub.to_string_lossy().into_owned();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&a).unwrap();
        let sub_canon = allowed.grant(&sub).unwrap();
        assert!(allowed.is_allowed(&other));
        assert!(allowed.is_allowed(&sub_file));

        revoke_folder_root_core(&mut allowed, &a_s, std::slice::from_ref(&sub_s));

        assert!(!allowed.is_allowed(&a));
        assert!(!allowed.is_allowed(&other));
        assert!(allowed.is_allowed(&sub));
        assert!(allowed.is_allowed(&sub_file));
        let roots = allowed.folder_roots();
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0], sub_canon);

        // Reverse direction: removing the inner root leaves the outer grant covering it.
        let mut allowed = AllowedPaths::default();
        let a_canon = allowed.grant(&a).unwrap();
        allowed.grant(&sub).unwrap();
        revoke_folder_root_core(&mut allowed, &sub_s, &[a_s]);

        // The outer root still covers the inner one; only its own grant is gone.
        assert!(allowed.is_allowed(&sub));
        assert!(allowed.is_allowed(&sub_file));
        assert_eq!(allowed.folder_roots(), vec![a_canon]);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn revoke_folder_root_core_never_grants_unauthorized_keep() {
        let base = temp_dir();
        let a = base.join("a");
        let b = base.join("b");
        let c = base.join("c");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        fs::create_dir_all(&c).unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&a).unwrap();
        let b_canon = allowed.grant(&b).unwrap();
        assert!(!allowed.is_allowed(&c));

        let a_s = a.to_string_lossy().into_owned();
        let b_s = b.to_string_lossy().into_owned();
        let c_s = c.to_string_lossy().into_owned();
        revoke_folder_root_core(&mut allowed, &a_s, &[c_s, b_s]);

        assert!(!allowed.is_allowed(&a));
        assert!(!allowed.is_allowed(&c));
        assert!(allowed.is_allowed(&b));
        let roots = allowed.folder_roots();
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0], b_canon);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn revoke_folder_root_core_revokes_single_file_grants_under_root() {
        let base = temp_dir();
        let a = base.join("a");
        let b = base.join("b");
        let loose = a.join("loose.md");
        let outside = base.join("outside.md");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        fs::write(&loose, "loose").unwrap();
        fs::write(&outside, "out").unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&a).unwrap();
        allowed.grant(&b).unwrap();
        allowed.grant(&loose).unwrap();
        allowed.grant(&outside).unwrap();
        assert!(allowed.is_allowed(&loose));
        assert!(allowed.is_allowed(&outside));

        let a_s = a.to_string_lossy().into_owned();
        let b_s = b.to_string_lossy().into_owned();
        revoke_folder_root_core(&mut allowed, &a_s, &[b_s]);

        assert!(!allowed.is_allowed(&a));
        assert!(!allowed.is_allowed(&loose));
        assert!(allowed.is_allowed(&b));
        assert!(allowed.is_allowed(&outside));
        assert_eq!(
            allowed.granted_files(),
            vec![fs::canonicalize(&outside).unwrap()]
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn revoke_folder_root_core_empty_path_is_noop() {
        let base = temp_dir();
        let a = base.join("a");
        let b = base.join("b");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&a).unwrap();
        allowed.grant(&b).unwrap();
        let b_s = b.to_string_lossy().into_owned();

        revoke_folder_root_core(&mut allowed, "  ", &[b_s]);

        assert!(allowed.is_allowed(&a));
        assert!(allowed.is_allowed(&b));
        assert_eq!(allowed.folder_roots().len(), 2);
        let _ = fs::remove_dir_all(&base);
    }
}
