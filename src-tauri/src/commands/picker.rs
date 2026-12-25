use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::allowed::{same_path, AllowedPaths};
use crate::error::AppError;
use crate::fs::export_md::{list_asset_names, EXPORT_ASSETS_DIR};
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
async fn run_dialog<T, F>(work: F) -> Result<Option<T>, AppError>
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
fn grant_chosen_with(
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
    };
    use crate::allowed::AllowedPaths;
    use crate::error::AppError;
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
}
