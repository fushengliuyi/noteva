//! Tauri command shells for the migration import wizard.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::allowed::AllowedPaths;
use crate::commands::run_blocking;
use crate::error::AppError;
use crate::fs::atomic::publish_new_file_link;
#[cfg(test)]
use crate::fs::atomic::{CreateOutcome, LinkError};
use crate::fs::import::{
    analyze_import_scan, execute_import_scan, ImportAnalysis, ImportExecuteRequest, ImportLimits,
    ImportProgress, ImportSummary,
};
use crate::AppState;

pub const EVENT_IMPORT_PROGRESS: &str = "app:import-progress";

pub(crate) struct ResolvedAnalyze {
    pub source: PathBuf,
    pub target: Option<PathBuf>,
}

pub(crate) struct ResolvedExecute {
    pub source: PathBuf,
    pub target: PathBuf,
}

pub(crate) fn resolve_import_paths(
    allowed: &AllowedPaths,
    source_dir: &str,
    target_dir: Option<&str>,
) -> Result<ResolvedAnalyze, AppError> {
    let source = allowed.ensure(Path::new(source_dir))?;
    let target = match target_dir {
        Some(target) if !target.trim().is_empty() => Some(allowed.ensure(Path::new(target))?),
        _ => None,
    };
    Ok(ResolvedAnalyze { source, target })
}

pub(crate) fn resolve_execute_paths(
    allowed: &AllowedPaths,
    request: &ImportExecuteRequest,
) -> Result<ResolvedExecute, AppError> {
    let source = allowed.ensure(Path::new(&request.source_dir))?;
    let target = allowed.ensure(Path::new(&request.target_dir))?;
    Ok(ResolvedExecute { source, target })
}

#[cfg(test)]
pub(crate) fn analyze_import_core(
    allowed: &AllowedPaths,
    source_dir: &str,
    target_dir: Option<&str>,
) -> Result<ImportAnalysis, AppError> {
    analyze_import_core_with_limits(
        allowed,
        source_dir,
        target_dir,
        &ImportLimits::analysis(),
    )
}

#[cfg(test)]
pub(crate) fn analyze_import_core_with_limits(
    allowed: &AllowedPaths,
    source_dir: &str,
    target_dir: Option<&str>,
    limits: &ImportLimits,
) -> Result<ImportAnalysis, AppError> {
    let resolved = resolve_import_paths(allowed, source_dir, target_dir)?;
    analyze_import_scan(&resolved.source, resolved.target.as_deref(), limits)
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_import_core(
    allowed: &AllowedPaths,
    request: &ImportExecuteRequest,
    limits: &ImportLimits,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(ImportProgress),
    link: &dyn Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
) -> Result<ImportSummary, AppError> {
    let resolved = resolve_execute_paths(allowed, request)?;
    execute_import_scan(
        &resolved.source,
        &resolved.target,
        &request.job_id,
        request.skip_existing,
        limits,
        cancel,
        progress,
        link,
    )
}

#[tauri::command]
pub async fn analyze_import_source(
    app: AppHandle,
    source_dir: String,
    target_dir: Option<String>,
) -> Result<ImportAnalysis, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let resolved = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            resolve_import_paths(&allowed, &source_dir, target_dir.as_deref())?
        };
        analyze_import_scan(
            &resolved.source,
            resolved.target.as_deref(),
            &ImportLimits::analysis(),
        )
    })
    .await
}

#[tauri::command]
pub async fn execute_import(
    app: AppHandle,
    request: ImportExecuteRequest,
) -> Result<ImportSummary, AppError> {
    let job_id = request.job_id.clone();
    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let state = app.state::<AppState>();
        let mut jobs = state
            .import_jobs
            .lock()
            .map_err(|_| AppError::LockPoisoned)?;
        jobs.insert(job_id.clone(), Arc::clone(&cancel_flag));
    }

    let app_for_work = app.clone();
    let result = run_blocking(move || {
        let state = app_for_work.state::<AppState>();
        let resolved = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            resolve_execute_paths(&allowed, &request)?
        };
        let mut progress = |payload: ImportProgress| {
            let _ = app_for_work.emit(EVENT_IMPORT_PROGRESS, payload);
        };
        execute_import_scan(
            &resolved.source,
            &resolved.target,
            &request.job_id,
            request.skip_existing,
            &ImportLimits::production(),
            &cancel_flag,
            &mut progress,
            &publish_new_file_link,
        )
    })
    .await;

    let state = app.state::<AppState>();
    if let Ok(mut jobs) = state.import_jobs.lock() {
        jobs.remove(&job_id);
    }
    result
}

#[tauri::command]
pub fn cancel_import(state: State<'_, AppState>, job_id: String) -> Result<bool, AppError> {
    cancel_import_job(&state.import_jobs, &job_id)
}

pub(crate) fn cancel_import_job(
    jobs: &std::sync::Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>,
    job_id: &str,
) -> Result<bool, AppError> {
    let guard = jobs.lock().map_err(|_| AppError::LockPoisoned)?;
    match guard.get(job_id) {
        Some(flag) => {
            flag.store(true, Ordering::SeqCst);
            Ok(true)
        }
        None => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::fs;
    use std::panic::AssertUnwindSafe;
    use std::sync::Mutex;

    use serde_json::json;
    use uuid::Uuid;

    use crate::fs::atomic::publish_new_file_link;
    use crate::fs::import::{
        precheck_target_writable, target_precheck_error, ImportKind, ImportLimits,
        ImportProgressPhase, IMPORT_ERR_SAME_DIR, IMPORT_ERR_SOURCE_INSIDE_TARGET,
        IMPORT_ERR_TARGET_INSIDE_SOURCE, MAX_ANALYSIS_ITEMS,
    };

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("noteva-import-cmd-test-{}", Uuid::new_v4()));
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

    fn link_default() -> impl Fn(&Path, &Path) -> Result<CreateOutcome, LinkError> {
        |temp: &Path, target: &Path| publish_new_file_link(temp, target)
    }

    fn request(job_id: &str, source: &Path, target: &Path, skip_existing: bool) -> ImportExecuteRequest {
        ImportExecuteRequest {
            job_id: job_id.to_string(),
            source_dir: source.to_string_lossy().into_owned(),
            target_dir: target.to_string_lossy().into_owned(),
            skip_existing,
        }
    }

    fn import_err_message(err: AppError) -> String {
        match err {
            AppError::Import(message) => message,
            other => panic!("expected Import error, got {other:?}"),
        }
    }

    #[test]
    fn analyze_and_execute_core_contracts_and_serde() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src = TestDir { path: source.clone() };
        src.mkdir(".obsidian/plugins");
        src.write(".obsidian/workspace.json", b"{}");
        src.write("notes/a.md", b"# A\n");
        src.write("img/p.png", &[1, 2, 3, 4]);
        src.write(".secret.md", b"secret");
        fs::create_dir_all(&target).unwrap();

        let allowed = allowed_for(&[&source, &target]);
        let source_str = source.to_string_lossy().into_owned();
        let target_str = target.to_string_lossy().into_owned();
        let analysis = analyze_import_core(&allowed, &source_str, Some(&target_str)).unwrap();
        assert_eq!(analysis.kind, ImportKind::Obsidian);
        assert_eq!(analysis.markers, vec![".obsidian/"]);
        assert_eq!(analysis.markdown_count, 1);
        assert_eq!(analysis.markdown_bytes, 4);
        assert_eq!(analysis.image_count, 1);
        assert_eq!(analysis.attachment_count, 1);
        assert_eq!(analysis.attachment_bytes, 4);
        assert_eq!(analysis.total_bytes, 8);
        assert_eq!(analysis.dir_count, 2);
        assert!(analysis.has_importable);
        assert_eq!(analysis.skipped_total, 2);
        assert_eq!(analysis.scan_limit, MAX_ANALYSIS_ITEMS);
        let conflict = analysis.conflict.clone().unwrap();
        assert_eq!(conflict.existing_file_conflicts, 0);
        assert_eq!(conflict.existing_dir_merges, 0);
        assert_eq!(conflict.target_unsafe_count, 0);
        assert_eq!(conflict.too_long_path_count, 0);

        let analysis_json = serde_json::to_value(&analysis).unwrap();
        assert_eq!(analysis_json["kind"], "obsidian");
        assert_eq!(analysis_json["markers"][0], ".obsidian/");
        assert_eq!(analysis_json["markdownCount"], 1);
        assert_eq!(analysis_json["markdownBytes"], 4);
        assert_eq!(analysis_json["imageCount"], 1);
        assert_eq!(analysis_json["attachmentCount"], 1);
        assert_eq!(analysis_json["attachmentBytes"], 4);
        assert_eq!(analysis_json["totalBytes"], 8);
        assert_eq!(analysis_json["dirCount"], 2);
        assert_eq!(analysis_json["hasImportable"], true);
        assert_eq!(analysis_json["skippedTotal"], 2);
        assert_eq!(analysis_json["skippedTruncated"], false);
        assert_eq!(analysis_json["scanTruncated"], false);
        assert_eq!(analysis_json["scanLimit"], MAX_ANALYSIS_ITEMS);
        assert_eq!(analysis_json["sourceDir"], analysis.source_dir);
        assert_eq!(analysis_json["skipped"][0]["reason"], "app-config");
        assert_eq!(analysis_json["skipped"][0]["isDir"], true);
        assert_eq!(analysis_json["skipped"][1]["reason"], "hidden");
        assert_eq!(analysis_json["skipped"][1]["isDir"], false);
        assert_eq!(analysis_json["conflict"]["existingFileConflicts"], 0);

        let parsed: ImportExecuteRequest = serde_json::from_value(json!({
            "jobId": "job-1",
            "sourceDir": source_str,
            "targetDir": target_str,
            "skipExisting": false,
        }))
        .unwrap();
        assert_eq!(parsed.job_id, "job-1");
        assert!(!parsed.skip_existing);
        assert!(!parsed.source_dir.is_empty());

        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| events.push(payload);
            let link = link_default();
            execute_import_core(
                &allowed,
                &parsed,
                &ImportLimits::production(),
                &cancel,
                &mut progress,
                &link,
            )
            .unwrap()
        };
        assert_eq!(summary.job_id, "job-1");
        assert_eq!(summary.kind, ImportKind::Obsidian);
        assert!(!summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.imported_count, 2);
        assert_eq!(summary.renamed_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(summary.bytes_copied, 8);
        assert_eq!(fs::read(target.join("notes/a.md")).unwrap(), b"# A\n");
        assert_eq!(fs::read(target.join("img/p.png")).unwrap(), [1, 2, 3, 4]);
        assert!(!target.join(".obsidian").exists());
        assert!(!target.join(".secret.md").exists());

        let summary_json = serde_json::to_value(&summary).unwrap();
        assert_eq!(summary_json["jobId"], "job-1");
        assert_eq!(summary_json["sourceDir"], summary.source_dir);
        assert_eq!(summary_json["targetDir"], summary.target_dir);
        assert_eq!(summary_json["kind"], "obsidian");
        assert_eq!(summary_json["cancelled"], false);
        assert!(summary_json["abortedReason"].is_null());
        assert_eq!(summary_json["importedCount"], 2);
        assert_eq!(summary_json["renamedCount"], 0);
        assert_eq!(summary_json["renamedDirCount"], 0);
        assert_eq!(summary_json["createdDirCount"], 2);
        assert_eq!(summary_json["mergedDirCount"], 0);
        assert_eq!(summary_json["skippedExistingCount"], 0);
        assert_eq!(summary_json["skippedCount"], 2);
        assert_eq!(summary_json["failedCount"], 0);
        assert_eq!(summary_json["failedTruncated"], false);
        assert_eq!(summary_json["bytesCopied"], 8);
        assert_eq!(summary_json["notProcessedCount"], 0);
        assert!(summary_json["failed"].is_array());
        assert_eq!(summary_json["skippedTruncated"], false);
        assert!(events.iter().any(|event| event.phase == ImportProgressPhase::Scanning));
        assert!(events.iter().any(|event| event.phase == ImportProgressPhase::Copying));
        assert_eq!(events.last().unwrap().job_id, "job-1");

        let repeat = execute_import_core(
            &allowed,
            &request("job-2", &source, &target, true),
            &ImportLimits::production(),
            &cancel,
            &mut |_| {},
            &link_default(),
        )
        .unwrap();
        assert_eq!(repeat.imported_count, 0);
        assert_eq!(repeat.skipped_existing_count, 2);
        assert_eq!(repeat.failed_count, 0);
        assert_eq!(repeat.not_processed_count, 0);

        let _ = cancel.load(Ordering::SeqCst);
    }

    #[test]
    fn unauthorized_source_and_target_return_path_outside_workspace() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src = TestDir { path: source.clone() };
        src.write("a.md", b"a");
        fs::create_dir_all(&target).unwrap();
        let source_str = source.to_string_lossy().into_owned();
        let target_str = target.to_string_lossy().into_owned();

        let target_only = allowed_for(&[&target]);
        let err = analyze_import_core(&target_only, &source_str, None).unwrap_err();
        assert_eq!(serde_json::to_value(&err).unwrap()["code"], "PATH_OUTSIDE_WORKSPACE");

        let source_only = allowed_for(&[&source]);
        let err = analyze_import_core(&source_only, &source_str, Some(&target_str)).unwrap_err();
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["code"], "PATH_OUTSIDE_WORKSPACE");

        let cancel = AtomicBool::new(false);
        let err = execute_import_core(
            &source_only,
            &request("job-unauth", &source, &target, false),
            &ImportLimits::production(),
            &cancel,
            &mut |_| {},
            &link_default(),
        )
        .unwrap_err();
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["code"], "PATH_OUTSIDE_WORKSPACE");
        assert!(fs::read_dir(&target).unwrap().next().is_none());
    }

    #[test]
    fn analyze_and_execute_reject_same_and_nested_relations() {
        let dir = TestDir::new();
        let root = dir.join("root");
        let inner = root.join("inner");
        fs::create_dir_all(inner.join("deep")).unwrap();
        fs::write(inner.join("a.md"), b"a").unwrap();
        let root_str = root.to_string_lossy().into_owned();
        let inner_str = inner.to_string_lossy().into_owned();
        let deeper_str = inner.join("deep").to_string_lossy().into_owned();
        let dotdot_str = inner.join("..").to_string_lossy().into_owned();
        let allowed = allowed_for(&[&root, &inner]);
        let cancel = AtomicBool::new(false);

        let cases = [
            (&root_str, &root_str, IMPORT_ERR_SAME_DIR),
            (&root_str, &dotdot_str, IMPORT_ERR_SAME_DIR),
            (&root_str, &inner_str, IMPORT_ERR_TARGET_INSIDE_SOURCE),
            (&deeper_str, &root_str, IMPORT_ERR_SOURCE_INSIDE_TARGET),
        ];
        for (source_dir, target_dir, expected) in cases {
            let message = import_err_message(analyze_import_core(&allowed, source_dir, Some(target_dir)).unwrap_err());
            assert_eq!(message, expected);
            let req = ImportExecuteRequest {
                job_id: "job-rel".into(),
                source_dir: source_dir.to_string(),
                target_dir: target_dir.to_string(),
                skip_existing: false,
            };
            let message = import_err_message(
                execute_import_core(
                    &allowed,
                    &req,
                    &ImportLimits::production(),
                    &cancel,
                    &mut |_| {},
                    &link_default(),
                )
                .unwrap_err(),
            );
            assert_eq!(message, expected);
        }
        assert!(fs::read_dir(&inner).unwrap().all(|entry| {
            let name = entry.unwrap().file_name();
            name == "a.md" || name == "deep"
        }));
        let err = analyze_import_core(&allowed, &root_str, Some(&inner_str)).unwrap_err();
        assert_eq!(serde_json::to_value(&err).unwrap()["code"], "IMPORT_ERROR");
    }

    #[test]
    fn missing_source_or_target_returns_import_error() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("a.md"), b"a").unwrap();
        fs::create_dir_all(&target).unwrap();
        let allowed = allowed_for(&[&source, &target]);
        let source_str = source.to_string_lossy().into_owned();
        let target_str = target.to_string_lossy().into_owned();

        let non_nested = dir.join("target2");
        fs::create_dir_all(&non_nested).unwrap();
        let allowed_all = allowed_for(&[&source, &non_nested]);
        let non_nested_str = non_nested.to_string_lossy().into_owned();
        fs::remove_dir_all(&non_nested).unwrap();
        let message = import_err_message(
            analyze_import_core(&allowed_all, &source_str, Some(&non_nested_str)).unwrap_err(),
        );
        assert!(message.contains("目标文件夹不存在或不是文件夹"), "got {message}");

        let source_removed = dir.join("source_removed");
        fs::create_dir_all(&source_removed).unwrap();
        fs::write(source_removed.join("a.md"), b"a").unwrap();
        let allowed_src = allowed_for(&[&source_removed, &target]);
        let source_removed_str = source_removed.to_string_lossy().into_owned();
        fs::remove_dir_all(&source_removed).unwrap();
        let message = import_err_message(
            analyze_import_core(&allowed_src, &source_removed_str, None).unwrap_err(),
        );
        assert!(message.contains("来源文件夹不存在或已被移除"), "got {message}");
        let cancel = AtomicBool::new(false);
        let err = execute_import_core(
            &allowed_src,
            &request("job-missing", &source_removed, &target, false),
            &ImportLimits::production(),
            &cancel,
            &mut |_| {},
            &link_default(),
        )
        .unwrap_err();
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["code"], "IMPORT_ERROR");
        assert!(json["message"].as_str().unwrap().contains("来源文件夹不存在或已被移除"));
        assert!(fs::read_dir(&target).unwrap().next().is_none());
        let _ = (allowed, source_str, target_str, source, target);
    }

    #[test]
    fn cancel_import_job_sets_flag_and_execute_core_honors_cancel() {
        let jobs: Mutex<HashMap<String, Arc<AtomicBool>>> = Mutex::new(HashMap::new());
        let flag = Arc::new(AtomicBool::new(false));
        jobs.lock().unwrap().insert("job-a".to_string(), Arc::clone(&flag));
        assert!(cancel_import_job(&jobs, "job-a").unwrap());
        assert!(flag.load(Ordering::SeqCst));
        assert!(!cancel_import_job(&jobs, "missing").unwrap());
        jobs.lock().unwrap().remove("job-a");
        assert!(!cancel_import_job(&jobs, "job-a").unwrap());

        let poisoned: Mutex<HashMap<String, Arc<AtomicBool>>> = Mutex::new(HashMap::new());
        let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
            let _guard = poisoned.lock().unwrap();
            panic!("poison jobs");
        }));
        match cancel_import_job(&poisoned, "job-a").unwrap_err() {
            AppError::LockPoisoned => {}
            other => panic!("expected LockPoisoned, got {other:?}"),
        }

        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src = TestDir { path: source.clone() };
        src.write("a.md", b"a");
        fs::create_dir_all(&target).unwrap();
        let allowed = allowed_for(&[&source, &target]);
        let cancel = AtomicBool::new(false);
        let summary = execute_import_core(
            &allowed,
            &request("job-cancel", &source, &target, false),
            &ImportLimits::production(),
            &cancel,
            &mut |_| {},
            &link_default(),
        )
        .unwrap();
        assert!(!summary.cancelled);
        assert_eq!(summary.imported_count, 1);

        let source2 = dir.join("source2");
        let target2 = dir.join("target2");
        let src2 = TestDir { path: source2.clone() };
        src2.write("a.md", b"a");
        fs::create_dir_all(&target2).unwrap();
        let allowed2 = allowed_for(&[&source2, &target2]);
        let cancel_map: Mutex<HashMap<String, Arc<AtomicBool>>> = Mutex::new(HashMap::new());
        let flag2 = Arc::new(AtomicBool::new(false));
        cancel_map.lock().unwrap().insert("job-b".to_string(), flag2.clone());
        assert!(cancel_import_job(&cancel_map, "job-b").unwrap());
        let summary = execute_import_core(
            &allowed2,
            &request("job-b", &source2, &target2, false),
            &ImportLimits::production(),
            flag2.as_ref(),
            &mut |_| {},
            &link_default(),
        )
        .unwrap();
        assert!(summary.cancelled);
        assert_eq!(summary.imported_count, 0);
        assert!(fs::read_dir(&target2).unwrap().next().is_none());
        cancel_map.lock().unwrap().remove("job-b");
    }

    #[test]
    fn precheck_target_writable_reports_permission_and_disk_full_errors() {
        let dir = TestDir::new();
        assert!(precheck_target_writable(dir.path()).is_ok());
        let permission = target_precheck_error(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        let message = import_err_message(permission);
        assert!(message.contains("目标文件夹不可写或无权限"), "got {message}");
        let disk_full_raw = if cfg!(windows) { 112 } else { 28 };
        let disk_full = target_precheck_error(std::io::Error::from_raw_os_error(disk_full_raw));
        let message = import_err_message(disk_full);
        assert!(message.contains("目标磁盘空间不足"), "got {message}");
        let serialized = serde_json::to_value(target_precheck_error(
            std::io::Error::from_raw_os_error(disk_full_raw),
        ))
        .unwrap();
        assert_eq!(serialized["code"], "IMPORT_ERROR");
        let missing = dir.join("missing");
        assert!(precheck_target_writable(&missing).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn execute_precheck_fails_on_readonly_target_before_scanning() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src = TestDir { path: source.clone() };
        src.write("a.md", b"a");
        fs::create_dir_all(&target).unwrap();
        let mut perms = fs::metadata(&target).unwrap().permissions();
        perms.set_mode(0o555);
        fs::set_permissions(&target, perms).unwrap();
        let allowed = allowed_for(&[&source, &target]);
        let cancel = AtomicBool::new(false);
        let err = execute_import_core(
            &allowed,
            &request("job-ro", &source, &target, false),
            &ImportLimits::production(),
            &cancel,
            &mut |_| {},
            &link_default(),
        )
        .unwrap_err();
        let message = import_err_message(err);
        assert!(message.contains("不可写") || message.contains("无权限"), "got {message}");
        let mut perms = fs::metadata(&target).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&target, perms).unwrap();
    }
}
