use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::allowed::{same_path, AllowedPaths};
use crate::commands::export_zip::{
    canonical_zip_target_candidate, validate_existing_zip_target_candidate,
};
use crate::error::AppError;
use crate::fs::export_md::{list_asset_names, EXPORT_ASSETS_DIR};
use crate::fs::folder_zip::{path_is_same_or_inside, FOLDER_ZIP_INSIDE_SOURCE_MESSAGE};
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownExportLocation {
    pub path: String,
    pub name: String,
    /// Names already inside the target's sibling `assets/` folder so the
    /// frontend planner can pick collision-free suffixes.
    pub existing_assets: Vec<String>,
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

/// Whether the final path component is a symbolic link (including Windows
/// Junctions, classified via non-following metadata). Missing paths return
/// `false` and keep the existing save/recent flow.
fn final_is_symlink(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}

/// Authorized result for a symbolic link that stays on the link path itself so
/// the frontend tab, recent list and crash-draft keys all use `link.md`.
fn authorized_from_link(link_path: &Path) -> AuthorizedPath {
    AuthorizedPath {
        path: display_root_path(link_path),
        is_dir: false,
        name: link_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string(),
    }
}

/// Authorize an existing final symbolic link without dereferencing it into the
/// returned document key. The allow-list still validates the resolved target:
/// escaping links stay `PATH_OUTSIDE_WORKSPACE`, broken links report
/// `BROKEN_SYMLINK`, and directory links/Junctions are refused as non-files.
fn authorize_symlink_request(
    allowed: &AllowedPaths,
    requested: &Path,
) -> Result<AuthorizedPath, AppError> {
    let checked = allowed.ensure_no_follow_final(requested)?;
    if checked.is_broken || checked.canonical_target.is_none() {
        return Err(AppError::BrokenSymlink(display_root_path(
            &checked.link_path,
        )));
    }
    if checked.target_is_dir {
        return Err(AppError::InvalidPath(format!(
            "Not a file: {}",
            requested.display()
        )));
    }
    Ok(authorized_from_link(&checked.link_path))
}

/// Shared decision for non-symlink requests: use the existing allow-list or
/// re-grant a path from the trusted recent-files table. Returns the result plus
/// whether it should be recorded as recently opened.
fn authorize_regular_request(
    allowed: &mut AllowedPaths,
    requested: &Path,
    path_label: &str,
    already_allowed: bool,
    trusted_recent: bool,
) -> Result<(AuthorizedPath, bool), AppError> {
    let canon = if already_allowed {
        allowed.ensure(requested)?
    } else {
        if !trusted_recent {
            return Err(AppError::PathOutsideWorkspace(path_label.to_string()));
        }
        allowed.grant(requested)?
    };
    let result = authorized_from(&canon);
    let should_record = !result.is_dir && canon.exists();
    Ok((result, should_record))
}

/// Run a blocking native dialog on a blocking-pool thread. Called directly
/// inside an async command, the dialog would park one of Tauri's Tokio worker
/// threads for as long as the user keeps the window open.
pub(crate) async fn run_dialog<T, F>(work: F) -> Result<Option<T>, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Option<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| AppError::Io(std::io::Error::other(err.to_string())))
}

/// Grant the dialog's OS-verified choice and optionally record it as recently
/// opened. HTML block source picking reads a file without opening a tab, so it
/// does not pollute the recent-files list.
pub(crate) fn grant_chosen_with(
    state: &State<'_, AppState>,
    chosen: Option<PathBuf>,
    record_recent: bool,
) -> Result<Option<AuthorizedPath>, AppError> {
    let Some(path) = chosen else { return Ok(None) };
    let canon = {
        let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.grant(&path)?
    };
    let result = authorized_from(&canon);

    // Only remember files that actually exist. A save-dialog target that has not
    // been written yet becomes a recent entry when the writer records it.
    if record_recent && !result.is_dir && canon.exists() {
        if let Ok(db) = state.db.lock() {
            let _ = db.record_recent_file(&result.path, &result.name);
        }
    }
    Ok(Some(result))
}

/// Grant the dialog's OS-verified choice and record it as recently opened.
fn grant_chosen(state: &State<'_, AppState>, chosen: Option<PathBuf>) -> Result<Option<AuthorizedPath>, AppError> {
    grant_chosen_with(state, chosen, true)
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

/// Choose a local `.html` / `.htm` file as the source of an HTML block. The
/// dialog grant is the only path authority; the file is read through
/// `read_html_source`, never opened as an editor tab.
#[tauri::command]
pub async fn pick_html_file(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("选择 HTML 文件")
            .add_filter("HTML", &["html", "htm"])
            .add_filter("所有文件", &["*"])
            .blocking_pick_file()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;
    if let Some(path) = chosen.as_ref() {
        let is_html = path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "html" | "htm"))
            .unwrap_or(false);
        if !is_html {
            return Err(AppError::InvalidPath(format!(
                "Not an HTML file: {}",
                path.display()
            )));
        }
    }
    grant_chosen_with(&state, chosen, false)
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

/// Directory picker used when restoring a trash entry outside its original
/// location. Grants exactly the chosen folder without loading it into the
/// sidebar; returns `None` when the user cancels.
#[tauri::command]
pub async fn pick_restore_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, AppError> {
    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("选择还原位置")
            .blocking_pick_folder()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;
    Ok(grant_chosen_with(&state, chosen, false)?.map(|result| result.path))
}

#[tauri::command]
pub async fn pick_import_source_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("选择要导入的文件夹")
            .blocking_pick_folder()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;
    grant_chosen_with(&state, chosen, false)
}

#[tauri::command]
pub async fn pick_import_target_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("选择导入目标文件夹")
            .blocking_pick_folder()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;
    grant_chosen_with(&state, chosen, false)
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

/// Save dialog for Markdown copy export. Grants exactly the chosen target and
/// (when attachments are included) its sibling `assets/` folder — never the
/// parent directory. Existing asset names are returned for conflict suffixes.
/// Picking the current document (or a symlink alias of it) is rejected with a
/// Save As hint, compared by canonical identity in Rust.
#[tauri::command]
pub async fn pick_export_markdown_location(
    app: AppHandle,
    default_name: String,
    include_assets: bool,
    source_doc_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<MarkdownExportLocation>, AppError> {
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
            .set_title("导出 Markdown")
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

    let Some(mut path) = chosen else { return Ok(None) };
    if path.extension().is_none() {
        path.set_extension("md");
    }
    if path.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "Target is a folder: {}",
            path.display()
        )));
    }
    if let Some(source) = source_doc_path.as_deref() {
        if same_path(&path, Path::new(source)) {
            return Err(AppError::ExportSameFile(path.display().to_string()));
        }
    }
    let (canon, existing_assets) = {
        let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        let canon = allowed.grant_export_target(&path)?;
        let mut existing_assets = Vec::new();
        if include_assets {
            if let Some(parent) = canon.parent() {
                let assets_dir = parent.join(EXPORT_ASSETS_DIR);
                if let Ok(granted) = allowed.grant_planned_folder(&assets_dir) {
                    existing_assets = list_asset_names(&granted);
                }
            }
        }
        (canon, existing_assets)
    };
    Ok(Some(MarkdownExportLocation {
        path: display_root_path(&canon),
        name: canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string(),
        existing_assets,
    }))
}

/// Suggested starting directory for the folder-ZIP save dialog: the source
/// folder's parent (e.g. `D:\Notes\日志` → `D:\Notes`). Drive roots and UNC
/// roots return `None` so the dialog keeps its last-used directory instead of
/// suggesting the source itself.
pub(crate) fn suggested_export_directory(source_dir: &Path) -> Option<PathBuf> {
    let cleaned = display_root_path(source_dir);
    let parent = Path::new(&cleaned).parent()?;
    if parent.as_os_str().is_empty() {
        return None;
    }
    Some(parent.to_path_buf())
}

/// Split the suggested folder-ZIP file name for the save dialog. A name
/// without any extension gets `.zip` appended; a full path keeps its parent
/// as the dialog's starting directory, otherwise the source folder's parent
/// is suggested (drive root / UNC root: no `set_directory`).
pub(crate) fn folder_zip_dialog_suggestion(
    default_name: &str,
    source_dir: &Path,
) -> (String, Option<PathBuf>) {
    let suggested = if Path::new(default_name).extension().is_some() {
        default_name.to_string()
    } else {
        format!("{default_name}.zip")
    };
    let suggested_path = Path::new(&suggested);
    let file_name = suggested_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| suggested.clone());
    let directory = suggested_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.to_path_buf())
        .or_else(|| suggested_export_directory(source_dir));
    (file_name, directory)
}

/// Reject targets that are the source folder itself or live inside it (the
/// picker's allow-list must never receive such a path). Shared by the dialog
/// command and its unit tests. Caller still needs `grant_export_target`.
pub(crate) fn reject_folder_zip_inside_source(
    candidate: &Path,
    source_canon: &Path,
) -> Result<(), AppError> {
    if path_is_same_or_inside(candidate, source_canon) {
        return Err(AppError::Export(
            FOLDER_ZIP_INSIDE_SOURCE_MESSAGE.to_string(),
        ));
    }
    Ok(())
}

/// Validate and authorize the save-dialog result for the folder ZIP export:
/// missing extension becomes `.zip`, parent must exist, the final path must
/// not be a directory/symlink, the relation check runs BEFORE
/// `grant_export_target`, and only the exact target file is granted.
pub(crate) fn finalize_folder_zip_choice(
    allowed: &mut AllowedPaths,
    source_canon: &Path,
    chosen: Option<PathBuf>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let Some(mut path) = chosen else {
        return Ok(None);
    };
    if path.extension().is_none() {
        path.set_extension("zip");
    }
    let candidate = canonical_zip_target_candidate(&path)?;
    reject_folder_zip_inside_source(&candidate, source_canon)?;
    validate_existing_zip_target_candidate(&candidate)?;
    let canon = allowed.grant_export_target(&candidate)?;
    Ok(Some(authorized_from(&canon)))
}

/// Save dialog for folder → ZIP export. The source folder must already be
/// authorized and be a directory; the selected target extension defaults to
/// `.zip`, targets inside the source folder are rejected before granting, and
/// only the exact target file is granted (never its parent folder).
#[tauri::command]
pub async fn pick_folder_zip_location(
    app: AppHandle,
    default_name: String,
    source_dir: String,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let source_canon = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        let source = allowed.ensure(Path::new(&source_dir))?;
        if !source.is_dir() {
            return Err(AppError::Export("文件夹不存在或不是目录".to_string()));
        }
        source
    };

    let (file_name, directory) = folder_zip_dialog_suggestion(&default_name, &source_canon);
    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        let mut dialog = dialog_app
            .dialog()
            .file()
            .set_title("导出文件夹为 ZIP")
            .add_filter("ZIP 压缩包", &["zip"])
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

    let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
    finalize_folder_zip_choice(&mut allowed, &source_canon, chosen)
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

        // Keep final symbolic links on their own link path so tab paths,
        // recent entries and crash-draft keys all stay `link.md`. The target
        // is still validated against the session allow-list.
        if final_is_symlink(&requested) {
            let result = {
                let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
                authorize_symlink_request(&allowed, &requested)?
            };
            if let Ok(db) = state.db.lock() {
                let _ = db.record_recent_file(&result.path, &result.name);
            }
            return Ok(result);
        }

        let already_allowed = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.is_allowed(&requested)
        };
        let trusted_recent = if already_allowed {
            false
        } else {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.list_recent_files()?
                .iter()
                .any(|r| crate::allowed::same_path(Path::new(&r.path), &requested))
        };

        let (result, should_record) = {
            let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            authorize_regular_request(
                &mut allowed,
                &requested,
                &path,
                already_allowed,
                trusted_recent,
            )?
        };

        if should_record {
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

#[cfg(test)]
mod tests {
    use super::{
        authorize_regular_request, authorize_symlink_request, final_is_symlink,
        finalize_folder_zip_choice, folder_zip_dialog_suggestion, suggested_export_directory,
    };
    use crate::allowed::AllowedPaths;
    use crate::error::AppError;
    use crate::fs::folder_zip::FOLDER_ZIP_INSIDE_SOURCE_MESSAGE;
    use crate::security::display_root_path;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-picker-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn remove_link(path: &Path) {
        let _ = fs::remove_file(path).or_else(|_| fs::remove_dir(path));
    }

    #[test]
    fn authorize_regular_file_uses_allow_list_or_trusted_recent_only() {
        let root = temp_dir();
        let vault = root.join("vault");
        fs::create_dir_all(&vault).unwrap();
        let note = vault.join("note.md");
        fs::write(&note, "hello").unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        assert!(!final_is_symlink(&note));
        let already_allowed = allowed.is_allowed(&note);
        assert!(already_allowed);
        let (result, should_record) = authorize_regular_request(
            &mut allowed,
            &note,
            note.to_str().unwrap(),
            already_allowed,
            false,
        )
        .unwrap();
        let canon = fs::canonicalize(&note).unwrap();
        assert_eq!(result.path, display_root_path(&canon));
        assert_eq!(result.name, "note.md");
        assert!(!result.is_dir);
        assert!(should_record);

        // A regular file outside every grant is refused without trusted recent.
        let outside = root.join("outside.md");
        fs::write(&outside, "secret").unwrap();
        let err = authorize_regular_request(
            &mut allowed,
            &outside,
            outside.to_str().unwrap(),
            false,
            false,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)), "{err:?}");

        // A missing save target can still be granted from the trusted recent table.
        let future = vault.join("future.md");
        let (future_result, should_record_future) = authorize_regular_request(
            &mut allowed,
            &future,
            future.to_str().unwrap(),
            false,
            true,
        )
        .unwrap();
        assert_eq!(future_result.name, "future.md");
        assert!(!future_result.is_dir);
        assert!(!should_record_future);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn authorize_symlink_preserves_link_path_and_single_file_grants() {
        let root = temp_dir();
        let vault = root.join("vault");
        fs::create_dir_all(&vault).unwrap();
        let real = vault.join("real.md");
        fs::write(&real, "original").unwrap();
        let link = vault.join("link.md");
        if !crate::allowed::test_support::try_create_file_symlink(&link, &real) {
            crate::allowed::test_support::assert_symlink_decision_fallback();
            let _ = fs::remove_dir_all(&root);
            return;
        }

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        assert!(final_is_symlink(&link));

        let result = authorize_symlink_request(&allowed, &link).unwrap();
        let canon_vault = fs::canonicalize(&vault).unwrap();
        let canon_real = fs::canonicalize(&real).unwrap();
        let expected_link = display_root_path(&canon_vault.join("link.md"));
        assert_eq!(result.path, expected_link);
        assert_ne!(result.path, display_root_path(&canon_real));
        assert_eq!(result.name, "link.md");
        assert!(!result.is_dir);

        // The resolved target stays authorized for content read/write while the
        // returned document key remains the link path.
        let checked = allowed
            .ensure_no_follow_final(Path::new(&result.path))
            .unwrap();
        assert_eq!(checked.link_path, canon_vault.join("link.md"));
        assert_eq!(checked.canonical_target.as_deref(), Some(canon_real.as_path()));

        // Explicit single-file authorization (the target was granted by path)
        // also authorizes the link without replacing its link path.
        let mut single_file = AllowedPaths::default();
        single_file.grant(&real).unwrap();
        let single_result = authorize_symlink_request(&single_file, &link).unwrap();
        assert_eq!(single_result.path, expected_link);
        assert_eq!(single_result.name, "link.md");

        remove_link(&link);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn authorize_symlink_rejects_escaping_links() {
        let root = temp_dir();
        let vault = root.join("vault");
        let outside = root.join("outside");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.md"), "secret").unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        // Escaping directory link/Junction: target outside the allow-list.
        let escape_dir_link = vault.join("escape-dir");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &escape_dir_link,
            &outside
        ));
        assert!(final_is_symlink(&escape_dir_link));
        let err = authorize_symlink_request(&allowed, &escape_dir_link).unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)), "{err:?}");
        remove_link(&escape_dir_link);

        // Escaping file symlink when the platform allows creating one.
        let escape_file_link = vault.join("escape.md");
        if crate::allowed::test_support::try_create_file_symlink(
            &escape_file_link,
            &outside.join("secret.md"),
        ) {
            let err = authorize_symlink_request(&allowed, &escape_file_link).unwrap_err();
            assert!(matches!(err, AppError::PathOutsideWorkspace(_)), "{err:?}");
            remove_link(&escape_file_link);
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn authorize_symlink_reports_broken_links() {
        let root = temp_dir();
        let vault = root.join("vault");
        fs::create_dir_all(&vault).unwrap();
        let gone = vault.join("gone-dir");
        fs::create_dir_all(&gone).unwrap();
        let dead_dir_link = vault.join("dead-dir-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &dead_dir_link,
            &gone
        ));
        fs::remove_dir(&gone).unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        assert!(final_is_symlink(&dead_dir_link));
        let err = authorize_symlink_request(&allowed, &dead_dir_link).unwrap_err();
        match err {
            AppError::BrokenSymlink(message) => {
                assert!(message.contains("dead-dir-link"), "{message}");
            }
            other => panic!("expected BrokenSymlink, got {other:?}"),
        }
        remove_link(&dead_dir_link);

        let dead_file_link = vault.join("dead.md");
        if crate::allowed::test_support::try_create_file_symlink(
            &dead_file_link,
            &vault.join("missing.md"),
        ) {
            let err = authorize_symlink_request(&allowed, &dead_file_link).unwrap_err();
            assert!(matches!(err, AppError::BrokenSymlink(_)), "{err:?}");
            remove_link(&dead_file_link);
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn authorize_symlink_rejects_directory_links_inside_grants() {
        let root = temp_dir();
        let vault = root.join("vault");
        let sub = vault.join("sub");
        fs::create_dir_all(&sub).unwrap();
        let dir_link = vault.join("dir-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &dir_link,
            &sub
        ));

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        assert!(final_is_symlink(&dir_link));
        let err = authorize_symlink_request(&allowed, &dir_link).unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");

        remove_link(&dir_link);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folder_zip_dialog_suggestion_appends_zip_only_when_no_extension() {
        let root = temp_dir();
        let notes = root.join("Notes");
        let source = notes.join("日志");
        fs::create_dir_all(&source).unwrap();
        let source_canon = fs::canonicalize(&source).unwrap();
        let expected_parent = Some(PathBuf::from(display_root_path(
            &fs::canonicalize(&notes).unwrap(),
        )));

        assert_eq!(
            folder_zip_dialog_suggestion("notes", &source_canon),
            ("notes.zip".into(), expected_parent.clone())
        );
        assert_eq!(
            folder_zip_dialog_suggestion("notes.zip", &source_canon),
            ("notes.zip".into(), expected_parent.clone())
        );
        assert_eq!(
            folder_zip_dialog_suggestion("notes.bak", &source_canon),
            ("notes.bak".into(), expected_parent.clone())
        );
        // A default name carrying its own parent keeps that parent.
        let (name, dir) = folder_zip_dialog_suggestion("sub/notes", &source_canon);
        assert_eq!(name, "notes.zip");
        assert_eq!(dir, Some(PathBuf::from("sub")));

        // Drive root / filesystem root / UNC root suggest nothing.
        assert_eq!(suggested_export_directory(Path::new("/")), None);
        #[cfg(windows)]
        {
            assert_eq!(suggested_export_directory(Path::new("D:\\")), None);
            assert_eq!(suggested_export_directory(Path::new("D:/")), None);
            assert_eq!(suggested_export_directory(Path::new("\\\\srv\\share")), None);
            assert_eq!(
                suggested_export_directory(Path::new("D:\\Notes")),
                Some(PathBuf::from("D:\\"))
            );
            assert_eq!(
                suggested_export_directory(Path::new("\\\\srv\\share\\logs")),
                Some(PathBuf::from("\\\\srv\\share"))
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folder_zip_finalize_cancel_returns_none_without_grants() {
        let root = temp_dir();
        let source = root.join("source");
        fs::create_dir_all(&source).unwrap();
        let source_canon = fs::canonicalize(&source).unwrap();
        let mut allowed = AllowedPaths::default();

        let result = finalize_folder_zip_choice(&mut allowed, &source_canon, None).unwrap();
        assert!(result.is_none());
        assert!(!allowed.is_allowed(&root.join("anything.zip")));
        assert!(allowed.folder_roots().is_empty());
        assert!(allowed.granted_files().is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folder_zip_finalize_appends_zip_and_grants_exact_target_only() {
        let root = temp_dir();
        let source = root.join("source");
        fs::create_dir_all(&source).unwrap();
        let source_canon = fs::canonicalize(&source).unwrap();
        let mut allowed = AllowedPaths::default();

        let chosen = root.join("export");
        let authorized = finalize_folder_zip_choice(&mut allowed, &source_canon, Some(chosen))
            .unwrap()
            .unwrap();
        let expected = root.join("export.zip");
        let expected_canon = fs::canonicalize(&root).unwrap().join("export.zip");
        assert_eq!(authorized.path, display_root_path(&expected_canon));
        assert_eq!(authorized.name, "export.zip");
        assert!(!authorized.is_dir);
        assert!(allowed.is_allowed(&expected));
        assert!(allowed.ensure(&expected).is_ok());
        // The parent directory and the extension-less spelling are not granted.
        assert!(!allowed.is_allowed(&root.join("export")));
        assert!(!allowed.is_allowed(&root.join("other.zip")));
        assert!(!allowed.is_allowed(&root));
        assert!(allowed.folder_roots().is_empty());
        assert!(allowed.ensure(&root.join("other.zip")).is_err());

        // An explicit extension is kept as-is.
        let explicit = root.join("export.bak");
        let authorized = finalize_folder_zip_choice(&mut allowed, &source_canon, Some(explicit.clone()))
            .unwrap()
            .unwrap();
        assert_eq!(authorized.name, "export.bak");
        assert!(allowed.is_allowed(&explicit));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folder_zip_finalize_allows_sibling_of_source_folder() {
        let root = temp_dir();
        let source = root.join("source");
        fs::create_dir_all(&source).unwrap();
        let source_canon = fs::canonicalize(&source).unwrap();
        let mut allowed = AllowedPaths::default();

        let sibling = root.join("source.zip");
        let authorized = finalize_folder_zip_choice(&mut allowed, &source_canon, Some(sibling.clone()))
            .unwrap()
            .unwrap();
        assert_eq!(authorized.name, "source.zip");
        assert!(allowed.is_allowed(&sibling));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folder_zip_finalize_rejects_inside_or_equal_source_before_granting() {
        let root = temp_dir();
        let source = root.join("source");
        let nested = source.join("nested");
        fs::create_dir_all(&nested).unwrap();
        let source_canon = fs::canonicalize(&source).unwrap();
        let mut allowed = AllowedPaths::default();

        for chosen in [source.join("out.zip"), nested.join("out.zip")] {
            let err = finalize_folder_zip_choice(&mut allowed, &source_canon, Some(chosen.clone()))
                .unwrap_err();
            match err {
                AppError::Export(message) => {
                    assert_eq!(message, FOLDER_ZIP_INSIDE_SOURCE_MESSAGE);
                }
                other => panic!("expected Export, got {other:?}"),
            }
            assert!(!allowed.is_allowed(&chosen));
        }
        assert!(allowed.granted_files().is_empty());
        assert!(allowed.folder_roots().is_empty());

        // A source folder whose own name ends in `.zip` is still rejected when
        // picked as the target (relation check runs before metadata validation).
        let zip_named_source = root.join("pack.zip");
        fs::create_dir_all(&zip_named_source).unwrap();
        let zip_source_canon = fs::canonicalize(&zip_named_source).unwrap();
        let err = finalize_folder_zip_choice(
            &mut allowed,
            &zip_source_canon,
            Some(zip_named_source.clone()),
        )
        .unwrap_err();
        match err {
            AppError::Export(message) => {
                assert_eq!(message, FOLDER_ZIP_INSIDE_SOURCE_MESSAGE);
            }
            other => panic!("expected Export, got {other:?}"),
        }
        assert!(allowed.granted_files().is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folder_zip_finalize_rejects_missing_parent_and_non_file_targets() {
        let root = temp_dir();
        let source = root.join("source");
        fs::create_dir_all(&source).unwrap();
        let source_canon = fs::canonicalize(&source).unwrap();
        let mut allowed = AllowedPaths::default();

        let missing_parent = root.join("missing").join("out.zip");
        let err = finalize_folder_zip_choice(&mut allowed, &source_canon, Some(missing_parent.clone()))
            .unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");
        assert!(!allowed.is_allowed(&missing_parent));

        let existing_dir = root.join("folder.zip");
        fs::create_dir_all(&existing_dir).unwrap();
        let err = finalize_folder_zip_choice(&mut allowed, &source_canon, Some(existing_dir.clone()))
            .unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");
        assert!(!allowed.is_allowed(&existing_dir));

        let real_target = root.join("real-target.bin");
        fs::write(&real_target, "keep").unwrap();
        let link = root.join("link.zip");
        if crate::allowed::test_support::try_create_file_symlink(&link, &real_target) {
            let err = finalize_folder_zip_choice(&mut allowed, &source_canon, Some(link.clone()))
                .unwrap_err();
            assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");
            assert!(!allowed.is_allowed(&link));
            assert!(!allowed.is_allowed(&real_target));
            remove_link(&link);
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        // A Junction directory at the target is refused too.
        let outside_dir = root.join("outside-dir");
        fs::create_dir_all(&outside_dir).unwrap();
        let junction = root.join("junction.zip");
        if crate::allowed::test_support::try_create_dir_link(&junction, &outside_dir) {
            let err = finalize_folder_zip_choice(&mut allowed, &source_canon, Some(junction.clone()))
                .unwrap_err();
            assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");
            assert!(!allowed.is_allowed(&junction));
            remove_link(&junction);
        }

        assert!(allowed.granted_files().is_empty());
        assert!(allowed.folder_roots().is_empty());

        let _ = fs::remove_dir_all(&root);
    }
}
