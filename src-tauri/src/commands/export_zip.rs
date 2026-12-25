//! Tauri command shells for folder → ZIP export.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Manager, State};

use crate::allowed::AllowedPaths;
use crate::commands::run_blocking;
use crate::error::AppError;
use crate::fs::folder_zip::{
    export_folder_zip_core, path_is_same_or_inside, sanitize_root_name, DirectZipWriterFactory,
    FolderZipCoreInput, FolderZipExportRequest, FolderZipLimits, FolderZipProgress,
    FolderZipSummary, TempPublisher, ZipTempPublisher, FOLDER_ZIP_INSIDE_SOURCE_MESSAGE,
};
use crate::fs::trash::metadata_is_link;
use crate::security::display_root_path;
use crate::AppState;

pub const EVENT_EXPORT_PROGRESS: &str = "app:export-progress";

#[derive(Debug, Clone)]
pub(crate) struct ResolvedFolderZip {
    pub source: PathBuf,
    pub target: PathBuf,
    pub root_name: String,
}

/// Build the canonical candidate path `parent_canonical.join(file_name)` for
/// a selected target without looking at the final component itself. The
/// parent must exist and be a directory; the file name must be present.
pub(crate) fn canonical_zip_target_candidate(raw: &Path) -> Result<PathBuf, AppError> {
    let file_name = raw
        .file_name()
        .filter(|name| !name.is_empty())
        .ok_or_else(|| AppError::InvalidPath(format!("Target has no file name: {}", raw.display())))?;
    let parent = raw
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| AppError::InvalidPath(format!("Target has no parent directory: {}", raw.display())))?;
    let parent_canon = fs::canonicalize(parent).map_err(|_| {
        AppError::InvalidPath(format!(
            "Target parent directory does not exist: {}",
            parent.display()
        ))
    })?;
    if !parent_canon.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "Target parent is not a folder: {}",
            parent_canon.display()
        )));
    }
    Ok(parent_canon.join(file_name))
}

/// Reject an existing final component that is a directory, symbolic link/
/// junction, or special file. Missing targets are allowed (they will be
/// created by the atomic publication); any other metadata failure is reported
/// as an export error instead of being mistaken for a missing target.
pub(crate) fn validate_zip_target_metadata(
    candidate: &Path,
    metadata: std::io::Result<fs::Metadata>,
) -> Result<(), AppError> {
    match metadata {
        Ok(meta) if metadata_is_link(&meta) || meta.file_type().is_symlink() => Err(
            AppError::InvalidPath(format!("Target is a symbolic link: {}", candidate.display())),
        ),
        Ok(meta) if meta.file_type().is_dir() => Err(AppError::InvalidPath(format!(
            "Target is a folder: {}",
            candidate.display()
        ))),
        Ok(meta) if !meta.file_type().is_file() => Err(AppError::InvalidPath(format!(
            "Target is not a regular file: {}",
            candidate.display()
        ))),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(AppError::Export(format!(
            "无法检查目标位置：{}（{err}）",
            candidate.display()
        ))),
    }
}

/// Reject an existing final component that is a directory, symbolic link/
/// junction, or special file. Missing targets are allowed (they will be
/// created by the atomic publication).
pub(crate) fn validate_existing_zip_target_candidate(candidate: &Path) -> Result<(), AppError> {
    validate_zip_target_metadata(candidate, fs::symlink_metadata(candidate))
}

/// Resolve and validate the source and target paths for an export request.
/// Source authorization runs first; target authorization is enforced by
/// `allowed.ensure`; the relation check happens on the canonical candidate
/// path before final-component validation so target == source or any path
/// inside the source folder reports the dedicated user-facing message even
/// when the picker's earlier guard was bypassed.
pub(crate) fn resolve_folder_zip_paths(
    allowed: &AllowedPaths,
    source_dir: &str,
    target_path: &str,
) -> Result<ResolvedFolderZip, AppError> {
    let source = allowed.ensure(Path::new(source_dir))?;
    if !source.is_dir() {
        return Err(AppError::Export("文件夹不存在或不是目录".to_string()));
    }
    let requested_target = Path::new(target_path);
    // Authorization gate first so an unauthorized target keeps
    // PATH_OUTSIDE_WORKSPACE semantics.
    let _ = allowed.ensure(requested_target)?;
    let target = canonical_zip_target_candidate(requested_target)?;
    if path_is_same_or_inside(&target, &source) {
        return Err(AppError::Export(
            FOLDER_ZIP_INSIDE_SOURCE_MESSAGE.to_string(),
        ));
    }
    validate_existing_zip_target_candidate(&target)?;
    let root_name = sanitize_root_name(&source);
    Ok(ResolvedFolderZip {
        source,
        target,
        root_name,
    })
}

fn register_export_job(
    jobs: &Mutex<HashMap<String, Arc<AtomicBool>>>,
    job_id: &str,
    cancel_flag: Arc<AtomicBool>,
) -> Result<(), AppError> {
    let mut guard = jobs.lock().map_err(|_| AppError::LockPoisoned)?;
    guard.insert(job_id.to_string(), cancel_flag);
    Ok(())
}

fn remove_export_job(jobs: &Mutex<HashMap<String, Arc<AtomicBool>>>, job_id: &str) {
    if let Ok(mut guard) = jobs.lock() {
        guard.remove(job_id);
    }
}

/// First cancellation of an active job returns `true`; repeating it while the
/// job is still winding down returns `false`; unknown or already-finished jobs
/// return `false`.
pub(crate) fn cancel_export_job(
    jobs: &Mutex<HashMap<String, Arc<AtomicBool>>>,
    job_id: &str,
) -> Result<bool, AppError> {
    let guard = jobs.lock().map_err(|_| AppError::LockPoisoned)?;
    match guard.get(job_id) {
        Some(flag) => Ok(!flag.swap(true, Ordering::SeqCst)),
        None => Ok(false),
    }
}

#[tauri::command]
pub async fn export_folder_zip(
    app: AppHandle,
    request: FolderZipExportRequest,
) -> Result<FolderZipSummary, AppError> {
    let job_id = request.job_id.clone();
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let state = app.state::<AppState>();
        register_export_job(&state.export_jobs, &job_id, Arc::clone(&cancel_flag))?;
    }

    let app_for_work = app.clone();
    let result = run_blocking(move || {
        let state = app_for_work.state::<AppState>();
        let resolved = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            resolve_folder_zip_paths(&allowed, &request.source_dir, &request.target_path)?
        };
        let source_display = display_root_path(&resolved.source);
        let target_display = display_root_path(&resolved.target);
        let input = FolderZipCoreInput {
            job_id: &request.job_id,
            source: &resolved.source,
            target: &resolved.target,
            root_name: &resolved.root_name,
            source_display: &source_display,
            target_display: &target_display,
        };
        let mut progress = |payload: FolderZipProgress| {
            let _ = app_for_work.emit(EVENT_EXPORT_PROGRESS, payload);
        };
        let mut factory = DirectZipWriterFactory;
        let mut publisher = ZipTempPublisher;
        export_folder_zip_core(
            &input,
            &cancel_flag,
            &FolderZipLimits::production(),
            &mut progress,
            &mut factory,
            &mut publisher,
        )
    })
    .await;

    let state = app.state::<AppState>();
    remove_export_job(&state.export_jobs, &job_id);
    result
}

#[tauri::command]
pub fn cancel_export_zip(state: State<'_, AppState>, job_id: String) -> Result<bool, AppError> {
    cancel_export_job(&state.export_jobs, &job_id)
}

// Keep the trait imported in non-test builds for callers constructing
// publishers; production uses ZipTempPublisher above.
#[allow(dead_code)]
fn _publisher_trait_is_object_safe(publisher: &mut dyn TempPublisher) {
    let _ = publisher;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::panic::AssertUnwindSafe;

    use uuid::Uuid;

    use crate::allowed::test_support::{assert_symlink_decision_fallback, try_create_file_symlink, try_create_dir_link};

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("noteva-export-zip-cmd-{}", Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }

        fn join(&self, rel: &str) -> PathBuf {
            self.path.join(rel)
        }

        fn mkdir(&self, rel: &str) {
            fs::create_dir_all(self.join(rel)).unwrap();
        }

        fn write(&self, rel: &str, bytes: &[u8]) {
            let path = self.join(rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(path, bytes).unwrap();
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn allowed_for(folders: &[&Path]) -> AllowedPaths {
        let mut allowed = AllowedPaths::default();
        for folder in folders {
            allowed.grant(folder).unwrap();
        }
        allowed
    }

    fn export_err_message(err: AppError) -> String {
        match err {
            AppError::Export(message) => message,
            other => panic!("expected Export error, got {other:?}"),
        }
    }

    #[test]
    fn request_deserializes_from_camel_case() {
        let parsed: FolderZipExportRequest = serde_json::from_value(serde_json::json!({
            "jobId": "zip-1",
            "sourceDir": "/src",
            "targetPath": "/out/a.zip",
        }))
        .unwrap();
        assert_eq!(parsed.job_id, "zip-1");
        assert_eq!(parsed.source_dir, "/src");
        assert_eq!(parsed.target_path, "/out/a.zip");
    }

    #[test]
    fn resolve_requires_authorized_source_and_target() {
        let dir = TestDir::new();
        dir.mkdir("source");
        dir.write("source/a.md", b"a");
        dir.mkdir("target");
        let source = dir.join("source");
        let target = dir.join("target/out.zip");
        let source_str = source.to_string_lossy().into_owned();
        let target_str = target.to_string_lossy().into_owned();

        let empty = AllowedPaths::default();
        let err = resolve_folder_zip_paths(&empty, &source_str, &target_str).unwrap_err();
        assert_eq!(
            serde_json::to_value(&err).unwrap()["code"],
            "PATH_OUTSIDE_WORKSPACE"
        );

        let source_only = allowed_for(&[&source]);
        let err = resolve_folder_zip_paths(&source_only, &source_str, &target_str).unwrap_err();
        assert_eq!(
            serde_json::to_value(&err).unwrap()["code"],
            "PATH_OUTSIDE_WORKSPACE"
        );

        let target_only = allowed_for(&[&dir.join("target")]);
        let err = resolve_folder_zip_paths(&target_only, &source_str, &target_str).unwrap_err();
        assert_eq!(
            serde_json::to_value(&err).unwrap()["code"],
            "PATH_OUTSIDE_WORKSPACE"
        );
    }

    #[test]
    fn resolve_rejects_non_directory_source() {
        let dir = TestDir::new();
        dir.mkdir("source");
        dir.write("source/a.md", b"a");
        dir.write("file.txt", b"not a dir");
        dir.mkdir("target");
        let allowed = allowed_for(&[&dir.join("source"), &dir.join("target"), &dir.join("file.txt")]);
        let err = resolve_folder_zip_paths(
            &allowed,
            &dir.join("file.txt").to_string_lossy(),
            &dir.join("target/out.zip").to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(export_err_message(err), "文件夹不存在或不是目录");

        let missing = dir.join("gone");
        let err = resolve_folder_zip_paths(
            &allowed,
            &missing.to_string_lossy(),
            &dir.join("target/out.zip").to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(
            serde_json::to_value(&err).unwrap()["code"],
            "PATH_OUTSIDE_WORKSPACE"
        );
    }

    #[test]
    fn resolve_rejects_target_inside_or_equal_to_source_before_accepting() {
        let dir = TestDir::new();
        dir.mkdir("source/sub");
        dir.mkdir("target");
        dir.write("source/a.md", b"a");
        let source = dir.join("source");
        let allowed = allowed_for(&[&source, &dir.join("target")]);

        // Existing target inside the source folder: the exact user-facing message.
        let inside = source.join("sub/out.zip");
        let err = resolve_folder_zip_paths(
            &allowed,
            &source.to_string_lossy(),
            &inside.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(export_err_message(err), FOLDER_ZIP_INSIDE_SOURCE_MESSAGE);

        // A non-existing target path inside the source folder whose parent is
        // granted is also rejected.
        let inside_missing = source.join("sub/missing.zip");
        let allowed_parent = allowed_for(&[&source, &source.join("sub")]);
        let err = resolve_folder_zip_paths(
            &allowed_parent,
            &source.to_string_lossy(),
            &inside_missing.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(export_err_message(err), FOLDER_ZIP_INSIDE_SOURCE_MESSAGE);
        assert!(!inside_missing.exists());

        // Target equal to the source folder itself is rejected.
        let err = resolve_folder_zip_paths(
            &allowed_parent,
            &source.to_string_lossy(),
            &source.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(export_err_message(err), FOLDER_ZIP_INSIDE_SOURCE_MESSAGE);

        // Sibling target `日志.zip` next to source `日志` is allowed.
        dir.mkdir("日志");
        dir.write("日志/a.md", b"a");
        let mut allowed_log = AllowedPaths::default();
        allowed_log.grant(&dir.join("日志")).unwrap();
        let sibling = dir.join("日志.zip");
        allowed_log.grant_export_target(&sibling).unwrap();
        let resolved = resolve_folder_zip_paths(
            &allowed_log,
            &dir.join("日志").to_string_lossy(),
            &sibling.to_string_lossy(),
        )
        .unwrap();
        assert_eq!(resolved.root_name, "日志");
        assert_eq!(resolved.target, fs::canonicalize(dir.path()).unwrap().join("日志.zip"));
        let _ = allowed_parent;
    }

    #[test]
    fn resolve_accepts_granted_target_and_rejects_invalid_targets() {
        let dir = TestDir::new();
        dir.mkdir("source");
        dir.write("source/a.md", b"a");
        dir.mkdir("target");
        dir.mkdir("target/existing_dir.zip");
        let source = dir.join("source");
        let allowed = allowed_for(&[&source, &dir.join("target")]);
        let source_str = source.to_string_lossy().into_owned();

        // Existing directory target.
        let target_dir = dir.join("target/existing_dir.zip");
        let err = resolve_folder_zip_paths(
            &allowed,
            &source_str,
            &target_dir.to_string_lossy(),
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");

        // Parent missing.
        let missing_parent = dir.join("missing/out.zip");
        let mut allowed_missing = allowed_for(&[&source]);
        let _ = allowed_missing.grant_export_target(&missing_parent);
        // Even if wishfully granted, missing parent fails validation; authorization
        // wins first when the path was never granted.
        let err = resolve_folder_zip_paths(
            &allowed,
            &source_str,
            &missing_parent.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(
            serde_json::to_value(&err).unwrap()["code"],
            "PATH_OUTSIDE_WORKSPACE"
        );

        // Symlink final target is refused when authorized.
        let real = dir.join("target/real.zip");
        fs::write(&real, b"old").unwrap();
        let link = dir.join("target/link.zip");
        if try_create_file_symlink(&link, &real) {
            let mut allowed_link = allowed_for(&[&source, &dir.join("target")]);
            allowed_link.grant(&link).unwrap();
            let err = resolve_folder_zip_paths(
                &allowed_link,
                &source_str,
                &link.to_string_lossy(),
            )
            .unwrap_err();
            assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");
        } else {
            assert_symlink_decision_fallback();
        }

        // Valid regular-file replacement target.
        let target = dir.join("target/out.zip");
        fs::write(&target, b"old zip").unwrap();
        let mut allowed_ok = allowed_for(&[&source, &dir.join("target")]);
        allowed_ok.grant_export_target(&target).unwrap();
        let resolved = resolve_folder_zip_paths(
            &allowed_ok,
            &source_str,
            &target.to_string_lossy(),
        )
        .unwrap();
        assert_eq!(resolved.source, fs::canonicalize(&source).unwrap());
        assert_eq!(resolved.target, fs::canonicalize(&target).unwrap());
        assert_eq!(resolved.root_name, "source");
    }

    #[test]
    fn target_parent_junction_into_source_is_rejected() {
        let dir = TestDir::new();
        dir.mkdir("source");
        dir.write("source/a.md", b"a");
        let source = dir.join("source");
        let link_parent = dir.join("alias");
        if try_create_dir_link(&link_parent, &source) {
            let target = link_parent.join("out.zip");
            let mut allowed = allowed_for(&[&source]);
            let granted = allowed.grant_export_target(&target).is_ok();
            let err = resolve_folder_zip_paths(
                &allowed,
                &source.to_string_lossy(),
                &target.to_string_lossy(),
            );
            let err = match err {
                Ok(resolved) => panic!(
                    "junction parent into source must be rejected, resolved to {}",
                    resolved.target.display()
                ),
                Err(err) => err,
            };
            if granted {
                match &err {
                    AppError::Export(message) => {
                        assert_eq!(message, FOLDER_ZIP_INSIDE_SOURCE_MESSAGE, "{err:?}");
                    }
                    other => panic!(
                        "expected inside-source Export error, got {other:?}"
                    ),
                }
                let code = serde_json::to_value(&err).unwrap()["code"].clone();
                assert_eq!(code, "EXPORT_ERROR", "unexpected code {code:?} ({err:?})");
            } else {
                // grant_export_target could not authorize the target, so the
                // authorization gate rejects it before the relation check.
                let code = serde_json::to_value(&err).unwrap()["code"].clone();
                assert_eq!(
                    code, "PATH_OUTSIDE_WORKSPACE",
                    "unexpected code {code:?} ({err:?})"
                );
            }
        } else {
            assert_symlink_decision_fallback();
        }
    }

    #[test]
    fn validate_zip_target_metadata_distinguishes_not_found_from_other_errors() {
        let candidate = PathBuf::from("somewhere").join("out.zip");
        let candidate_display = candidate.display().to_string();

        validate_zip_target_metadata(
            &candidate,
            Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "missing target",
            )),
        )
        .unwrap();

        for kind in [
            std::io::ErrorKind::PermissionDenied,
            std::io::ErrorKind::Other,
        ] {
            let err = validate_zip_target_metadata(
                &candidate,
                Err(std::io::Error::new(kind, "sharing violation")),
            )
            .unwrap_err();
            let code = serde_json::to_value(&err).unwrap()["code"].clone();
            assert_eq!(code, "EXPORT_ERROR", "unexpected code {code:?} ({err:?})");
            let message = export_err_message(err);
            assert!(
                message.starts_with("无法检查目标位置："),
                "unexpected message {message}"
            );
            assert!(
                message.contains(&candidate_display),
                "message must include the target path: {message}"
            );
            assert!(
                message.contains("sharing violation"),
                "message must include the underlying error: {message}"
            );
        }
    }

    #[test]
    fn cancel_export_job_semantics_and_poisoning() {
        let jobs: Mutex<HashMap<String, Arc<AtomicBool>>> = Mutex::new(HashMap::new());
        let flag = Arc::new(AtomicBool::new(false));
        register_export_job(&jobs, "job-a", Arc::clone(&flag)).unwrap();
        assert!(cancel_export_job(&jobs, "job-a").unwrap());
        assert!(flag.load(Ordering::SeqCst));
        // Repeat while still active returns false.
        assert!(!cancel_export_job(&jobs, "job-a").unwrap());
        assert!(!cancel_export_job(&jobs, "missing").unwrap());
        remove_export_job(&jobs, "job-a");
        assert!(!cancel_export_job(&jobs, "job-a").unwrap());
        assert!(jobs.lock().unwrap().is_empty());

        // Two concurrent jobs keep independent flags.
        let first = Arc::new(AtomicBool::new(false));
        let second = Arc::new(AtomicBool::new(false));
        register_export_job(&jobs, "job-1", Arc::clone(&first)).unwrap();
        register_export_job(&jobs, "job-2", Arc::clone(&second)).unwrap();
        assert!(cancel_export_job(&jobs, "job-1").unwrap());
        assert!(first.load(Ordering::SeqCst));
        assert!(!second.load(Ordering::SeqCst));
        assert!(cancel_export_job(&jobs, "job-2").unwrap());
        assert!(second.load(Ordering::SeqCst));

        let poisoned: Mutex<HashMap<String, Arc<AtomicBool>>> = Mutex::new(HashMap::new());
        let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
            let _guard = poisoned.lock().unwrap();
            panic!("poison export jobs");
        }));
        match cancel_export_job(&poisoned, "job-a").unwrap_err() {
            AppError::LockPoisoned => {}
            other => panic!("expected LockPoisoned, got {other:?}"),
        }
        match register_export_job(&poisoned, "job-a", Arc::new(AtomicBool::new(false))).unwrap_err() {
            AppError::LockPoisoned => {}
            other => panic!("expected LockPoisoned, got {other:?}"),
        }
    }
}
