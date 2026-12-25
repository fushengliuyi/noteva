//! Import analysis and copy engine for the migration wizard.
//!
//! Pure filesystem logic (no Tauri dependency) shared by the command layer.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::allowed::path_key;
use crate::error::AppError;
use crate::fs::atomic::{CreateOutcome, LinkError, TempFileGuard};
use crate::fs::ignore::IgnoreStack;
use crate::fs::trash::metadata_is_link;
use crate::security::display_root_path;

pub const MAX_IMPORT_FILE_BYTES: u64 = 1024 * 1024 * 1024;
pub const MAX_IMPORT_DEPTH: usize = 16;
pub const MAX_ANALYSIS_ITEMS: usize = 50_000;
pub const MAX_FAILED_LIST: usize = 200;
pub const MAX_CONFLICT_INDEX: u32 = 9_999;
pub const COPY_CHUNK_BYTES: usize = 64 * 1024;
pub const PROGRESS_THROTTLE_MS: u64 = 100;

pub const IMPORT_ERR_SAME_DIR: &str = "来源文件夹与目标文件夹不能相同";
pub const IMPORT_ERR_TARGET_INSIDE_SOURCE: &str = "目标文件夹不能位于来源文件夹之内";
pub const IMPORT_ERR_SOURCE_INSIDE_TARGET: &str = "来源文件夹不能位于目标文件夹之内";

/// Relationship errors for the side-bar drag-drop import entry.
pub const DROP_IMPORT_ERR_SELF_DIR: &str = "不能把文件夹导入到它自己里面";
pub const DROP_IMPORT_ERR_TARGET_INSIDE_SOURCE: &str = "目标文件夹不能位于被拖入的文件夹之内";
pub const DROP_IMPORT_ERR_NO_SOURCES: &str = "没有可导入的项目";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportKind {
    Obsidian,
    Logseq,
    Markdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ImportSkipReason {
    AppConfig,
    Hidden,
    Ignored,
    Symlink,
    TooLarge,
    TooDeep,
    Unreadable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSkippedEntry {
    pub rel_path: String,
    pub reason: ImportSkipReason,
    pub is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportConflictPreview {
    pub existing_file_conflicts: usize,
    pub existing_dir_merges: usize,
    pub target_unsafe_count: usize,
    pub too_long_path_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAnalysis {
    pub source_dir: String,
    pub kind: ImportKind,
    pub markers: Vec<String>,
    pub warnings: Vec<String>,
    pub markdown_count: usize,
    pub markdown_bytes: u64,
    pub image_count: usize,
    pub attachment_count: usize,
    pub attachment_bytes: u64,
    pub total_bytes: u64,
    pub dir_count: usize,
    pub has_importable: bool,
    pub skipped: Vec<ImportSkippedEntry>,
    pub skipped_total: usize,
    pub skipped_truncated: bool,
    pub scan_truncated: bool,
    pub scan_limit: usize,
    pub conflict: Option<ImportConflictPreview>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportExecuteRequest {
    pub job_id: String,
    pub source_dir: String,
    pub target_dir: String,
    pub skip_existing: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ImportFailureCode {
    IoError,
    NameConflict,
    SourceChanged,
    TargetUnsafe,
    PathTooLong,
    InvalidName,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFailure {
    pub rel_path: String,
    pub code: ImportFailureCode,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ImportAbortReason {
    DiskFull,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub job_id: String,
    pub source_dir: String,
    pub target_dir: String,
    pub kind: ImportKind,
    pub cancelled: bool,
    pub aborted_reason: Option<ImportAbortReason>,
    pub imported_count: usize,
    pub renamed_count: usize,
    pub renamed_dir_count: usize,
    pub created_dir_count: usize,
    pub merged_dir_count: usize,
    pub skipped_existing_count: usize,
    pub skipped_count: usize,
    pub skipped: Vec<ImportSkippedEntry>,
    pub skipped_truncated: bool,
    pub failed: Vec<ImportFailure>,
    pub failed_count: usize,
    pub failed_truncated: bool,
    pub bytes_copied: u64,
    pub not_processed_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FolderImportRenameKind {
    File,
    Dir,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderImportRename {
    pub rel_path: String,
    pub original_name: String,
    pub final_name: String,
    pub kind: FolderImportRenameKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderImportSummary {
    pub job_id: String,
    pub target_dir: String,
    pub entries_total: usize,
    pub imported_count: usize,
    pub renamed_count: usize,
    pub renamed_dir_count: usize,
    pub created_dir_count: usize,
    pub merged_dir_count: usize,
    pub skipped_count: usize,
    pub skipped: Vec<ImportSkippedEntry>,
    pub skipped_truncated: bool,
    pub failed: Vec<ImportFailure>,
    pub failed_count: usize,
    pub failed_truncated: bool,
    pub renamed: Vec<FolderImportRename>,
    pub renamed_truncated: bool,
    pub bytes_copied: u64,
    pub cancelled: bool,
    pub aborted_reason: Option<ImportAbortReason>,
    pub not_processed_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportProgressPhase {
    Scanning,
    Copying,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub job_id: String,
    pub phase: ImportProgressPhase,
    pub processed: usize,
    pub total: usize,
    pub current_rel_path: Option<String>,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub renamed_count: usize,
    pub failed_count: usize,
}

#[derive(Debug, Clone)]
pub struct ImportLimits {
    pub max_file_bytes: u64,
    pub max_depth: usize,
    pub max_scan_items: Option<usize>,
    pub max_list_entries: usize,
    pub max_conflict_index: u32,
    pub progress_interval: Duration,
}

impl ImportLimits {
    pub fn production() -> Self {
        Self {
            max_file_bytes: MAX_IMPORT_FILE_BYTES,
            max_depth: MAX_IMPORT_DEPTH,
            max_scan_items: None,
            max_list_entries: MAX_FAILED_LIST,
            max_conflict_index: MAX_CONFLICT_INDEX,
            progress_interval: Duration::from_millis(PROGRESS_THROTTLE_MS),
        }
    }

    pub fn analysis() -> Self {
        Self {
            max_scan_items: Some(MAX_ANALYSIS_ITEMS),
            ..Self::production()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanDir {
    pub rel_path: String,
    pub depth: usize,
    pub safe: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanFile {
    pub rel_path: String,
    pub size: u64,
    pub safe: bool,
}

#[derive(Debug, Clone)]
pub struct ImportPlan {
    pub kind: ImportKind,
    pub dirs: Vec<PlanDir>,
    pub files: Vec<PlanFile>,
    pub skipped: Vec<ImportSkippedEntry>,
    pub skipped_total: usize,
    pub skipped_truncated: bool,
    pub scan_truncated: bool,
    pub cancelled: bool,
    pub items_visited: usize,
}

const RESERVED_WINDOWS_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn is_reserved_windows_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name);
    let upper = stem.to_ascii_uppercase();
    RESERVED_WINDOWS_NAMES.iter().any(|reserved| *reserved == upper)
}

fn segment_has_illegal_char(segment: &str) -> bool {
    segment.chars().any(|ch| {
        (ch as u32) < 0x20
            || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    })
}

/// Validate a relative source path for use as a Windows/POSIX target name.
///
/// The path is judged only; it is never silently rewritten.
pub fn validate_rel_segments(rel_path: &str) -> bool {
    if rel_path.is_empty() {
        return false;
    }
    if rel_path.starts_with('/') || rel_path.starts_with('\\') {
        return false;
    }
    // Any backslash is an illegal path character (also rejects UNC / drive forms).
    if rel_path.contains('\\') {
        return false;
    }
    if rel_path.ends_with('/') {
        return false;
    }
    for segment in rel_path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return false;
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return false;
        }
        if segment_has_illegal_char(segment) {
            return false;
        }
        if is_reserved_windows_name(segment) {
            return false;
        }
    }
    true
}

pub fn is_disk_full_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::StorageFull {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_DISK_FULL only; 28 (ENOSPC) and 122 (EDQUOT) belong to POSIX.
        matches!(err.raw_os_error(), Some(112))
    }
    #[cfg(not(windows))]
    {
        // ENOSPC and EDQUOT only; 112 is ERROR_DISK_FULL on Windows.
        matches!(err.raw_os_error(), Some(28) | Some(122))
    }
}

pub fn classify_io_error(err: &io::Error) -> ImportFailureCode {
    match err.raw_os_error() {
        Some(123) => ImportFailureCode::InvalidName,
        Some(206) => ImportFailureCode::PathTooLong,
        _ => ImportFailureCode::IoError,
    }
}

pub fn classify_write_error(err: &io::Error, file_name: &str) -> ImportFailureCode {
    if is_reserved_windows_name(file_name) {
        return ImportFailureCode::InvalidName;
    }
    classify_io_error(err)
}

pub fn failure_message(code: ImportFailureCode, detail: Option<&str>) -> String {
    match code {
        ImportFailureCode::IoError => match detail {
            Some(detail) if !detail.is_empty() => format!("读写失败：{detail}"),
            _ => "读写失败".to_string(),
        },
        ImportFailureCode::NameConflict => "目标位置同名项目过多，无法自动重命名".to_string(),
        ImportFailureCode::SourceChanged => "来源文件已变化或不存在".to_string(),
        ImportFailureCode::TargetUnsafe => "目标目录不安全或不可创建".to_string(),
        ImportFailureCode::PathTooLong => "目标路径过长".to_string(),
        ImportFailureCode::InvalidName => "文件名不合法".to_string(),
    }
}

/// Windows final target path length (UTF-16 code units of the display path) > 259.
pub fn path_too_long(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let display = display_root_path(path);
        let len = std::ffi::OsStr::new(&display)
            .encode_wide()
            .count();
        len > 259
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

pub fn split_file_name(name: &str) -> (&str, Option<&str>) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, Some(ext)),
        _ => (name, None),
    }
}

pub fn candidate_name(display_name: &str, kind: &str, index: u32) -> String {
    let (stem, ext) = if kind == "file" {
        split_file_name(display_name)
    } else {
        (display_name, None)
    };
    match ext {
        Some(ext) => format!("{stem} ({index}).{ext}"),
        None => format!("{stem} ({index})"),
    }
}

pub fn next_free_name(
    existing_lower: &HashSet<String>,
    display_name: &str,
    kind: &str,
    max_index: u32,
) -> Result<String, AppError> {
    if !existing_lower.contains(&display_name.to_lowercase()) {
        return Ok(display_name.to_string());
    }
    for index in 2..=max_index {
        let candidate = candidate_name(display_name, kind, index);
        if !existing_lower.contains(&candidate.to_lowercase()) {
            return Ok(candidate);
        }
    }
    Err(AppError::NameConflict)
}

fn is_key_under(key: &str, base_key: &str) -> bool {
    if key == base_key {
        return true;
    }
    if base_key.ends_with('/') {
        key.starts_with(base_key)
    } else {
        key.starts_with(&format!("{base_key}/"))
    }
}

pub fn relation_error(source: &Path, target: &Path) -> Option<&'static str> {
    let source_key = path_key(source);
    let target_key = path_key(target);
    if source_key == target_key {
        Some(IMPORT_ERR_SAME_DIR)
    } else if is_key_under(&target_key, &source_key) {
        Some(IMPORT_ERR_TARGET_INSIDE_SOURCE)
    } else if is_key_under(&source_key, &target_key) {
        Some(IMPORT_ERR_SOURCE_INSIDE_TARGET)
    } else {
        None
    }
}

pub(crate) fn link_metadata_is_directory(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        meta.file_type().is_symlink_dir()
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}

/// Detect the source library kind from direct children of the root only.
pub fn detect_kind(root: &Path) -> (ImportKind, Vec<String>, Vec<String>) {
    let mut has_obsidian = false;
    let mut has_logseq_dir = false;
    let mut has_pages = false;
    let mut has_journals = false;
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let name_lower = name.to_ascii_lowercase();
            let is_marker_name = name_lower == ".obsidian"
                || name_lower == "logseq"
                || name_lower == "pages"
                || name_lower == "journals";
            if !is_marker_name {
                continue;
            }
            let is_dir = fs::metadata(entry.path())
                .map(|meta| meta.is_dir())
                .unwrap_or(false);
            if !is_dir {
                continue;
            }
            if name_lower == ".obsidian" {
                has_obsidian = true;
            } else if name_lower == "logseq" {
                has_logseq_dir = true;
            } else if name_lower == "pages" {
                has_pages = true;
            } else if name_lower == "journals" {
                has_journals = true;
            }
        }
    }

    if has_obsidian {
        let mut warnings = Vec::new();
        if has_logseq_dir || (has_pages && has_journals) {
            warnings.push(
                "同时检测到 .obsidian/ 与 Logseq 标记，按 Obsidian 库处理；Logseq 目录将作为普通文件夹导入"
                    .to_string(),
            );
        }
        return (ImportKind::Obsidian, vec![".obsidian/".to_string()], warnings);
    }

    let has_logseq_markers = has_logseq_dir || (has_pages && has_journals);
    if has_logseq_markers {
        let mut warnings = Vec::new();
        let markers = if has_logseq_dir {
            if has_pages && has_journals {
                warnings.push(
                    "同时检测到 logseq/ 与 pages/、journals/ 标记；按 Logseq 图谱处理，pages/、journals/ 作为普通文件夹导入"
                        .to_string(),
                );
            }
            vec!["logseq/".to_string()]
        } else {
            vec!["pages/".to_string(), "journals/".to_string()]
        };
        return (ImportKind::Logseq, markers, warnings);
    }

    (ImportKind::Markdown, Vec::new(), Vec::new())
}

pub fn validate_source_target(
    source: &Path,
    target: Option<&Path>,
) -> Result<(PathBuf, Option<PathBuf>), AppError> {
    let source_meta = fs::metadata(source).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            AppError::Import(format!(
                "来源文件夹不存在或已被移除：{}",
                display_root_path(source)
            ))
        } else {
            AppError::Import(format!("无法读取来源文件夹：{err}"))
        }
    })?;
    if !source_meta.is_dir() {
        return Err(AppError::Import(format!(
            "来源路径不是文件夹：{}",
            display_root_path(source)
        )));
    }
    let source_canon =
        fs::canonicalize(source).map_err(|err| AppError::Import(format!("无法读取来源文件夹：{err}")))?;
    fs::read_dir(&source_canon)
        .map_err(|err| AppError::Import(format!("无法读取来源文件夹：{err}")))?;

    let target_canon = match target {
        Some(target) => {
            let target_meta = fs::metadata(target).map_err(|err| {
                if err.kind() == io::ErrorKind::NotFound {
                    AppError::Import(format!(
                        "目标文件夹不存在或不是文件夹：{}",
                        display_root_path(target)
                    ))
                } else {
                    AppError::Import(format!("无法读取目标文件夹：{err}"))
                }
            })?;
            if !target_meta.is_dir() {
                return Err(AppError::Import(format!(
                    "目标文件夹不存在或不是文件夹：{}",
                    display_root_path(target)
                )));
            }
            let canon = fs::canonicalize(target).map_err(|err| {
                AppError::Import(format!("无法读取目标文件夹：{err}"))
            })?;
            if let Some(message) = relation_error(&source_canon, &canon) {
                return Err(AppError::Import(message.to_string()));
            }
            Some(canon)
        }
        None => None,
    };

    Ok((source_canon, target_canon))
}

#[derive(Debug, Clone)]
struct BoundedSortedSkipped {
    entries: Vec<ImportSkippedEntry>,
    total: usize,
    limit: usize,
}

impl BoundedSortedSkipped {
    fn new(limit: usize) -> Self {
        Self {
            entries: Vec::new(),
            total: 0,
            limit,
        }
    }

    fn push(&mut self, rel_path: String, reason: ImportSkipReason, is_dir: bool) {
        self.total += 1;
        if self.limit == 0 {
            return;
        }
        let entry = ImportSkippedEntry {
            rel_path,
            reason,
            is_dir,
        };
        let position = self
            .entries
            .partition_point(|existing| existing.rel_path <= entry.rel_path);
        self.entries.insert(position, entry);
        if self.entries.len() > self.limit {
            self.entries.pop();
        }
    }

    fn truncated(&self) -> bool {
        self.total > self.entries.len()
    }
}

struct ScanState<'a> {
    kind: ImportKind,
    limits: &'a ImportLimits,
    cancel: Option<&'a dyn Fn() -> bool>,
    on_visit: &'a mut dyn FnMut(usize, Option<&str>),
    dirs: Vec<PlanDir>,
    files: Vec<PlanFile>,
    skipped: BoundedSortedSkipped,
    visited: usize,
    scan_truncated: bool,
    cancelled: bool,
    /// Dropped-folder mode only: source binding per planned file (aligned with `files`).
    file_bindings: Option<Vec<SourceBinding>>,
    /// Dropped-folder mode only: source root key for files discovered by the active `scan_dir`.
    dropped_root_key: Option<String>,
}

fn is_cancelled(state: &mut ScanState<'_>) -> bool {
    if state.cancelled {
        return true;
    }
    if let Some(cancel) = state.cancel {
        if cancel() {
            state.cancelled = true;
            return true;
        }
    }
    false
}

fn join_rel(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

fn parent_rel_of(rel_path: &str) -> &str {
    match rel_path.rsplit_once('/') {
        Some((parent, _)) => parent,
        None => "",
    }
}

fn scan_dir(
    state: &mut ScanState<'_>,
    stack: &IgnoreStack,
    dir_rel: &str,
    dir_depth: usize,
    entries: fs::ReadDir,
) -> Result<(), AppError> {
    let mut items: Vec<fs::DirEntry> = Vec::new();
    for item in entries {
        if is_cancelled(state) {
            return Ok(());
        }
        match item {
            Ok(entry) => items.push(entry),
            Err(_) => {
                state.skipped.push(
                    join_rel(dir_rel, "<unreadable-entry>"),
                    ImportSkipReason::Unreadable,
                    false,
                );
            }
        }
    }
    items.sort_by(|left, right| {
        let left_is_dir = left.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
        let right_is_dir = right.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
        right_is_dir
            .cmp(&left_is_dir)
            .then_with(|| {
                left.file_name()
                    .as_encoded_bytes()
                    .cmp(right.file_name().as_encoded_bytes())
            })
    });

    for entry in items {
        if state.scan_truncated || is_cancelled(state) {
            break;
        }
        let raw_name = entry.file_name();
        let lossy_name = raw_name.to_string_lossy().into_owned();
        let lossy_rel_path = join_rel(dir_rel, &lossy_name);
        state.visited += 1;
        let visited = state.visited;
        (state.on_visit)(visited, Some(&lossy_rel_path));
        if let Some(limit) = state.limits.max_scan_items {
            if visited >= limit {
                state.scan_truncated = true;
            }
        }
        let Some(name) = raw_name.to_str().map(str::to_owned) else {
            state.skipped.push(
                lossy_rel_path,
                ImportSkipReason::Unreadable,
                false,
            );
            continue;
        };
        let rel_path = join_rel(dir_rel, &name);

        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(_) => {
                if name.starts_with('.') {
                    state.skipped.push(rel_path, ImportSkipReason::Hidden, false);
                } else {
                    state.skipped
                        .push(rel_path, ImportSkipReason::Unreadable, false);
                }
                continue;
            }
        };
        let is_link = metadata_is_link(&meta);
        let is_real_dir = meta.file_type().is_dir() && !is_link;
        let link_is_dir = is_link && (meta.file_type().is_dir() || link_metadata_is_directory(&meta));

        // 1. app-config
        if is_real_dir {
            let app_config = match state.kind {
                ImportKind::Obsidian => {
                    name.eq_ignore_ascii_case(".obsidian")
                        || (dir_depth == 0 && name.eq_ignore_ascii_case(".trash"))
                }
                ImportKind::Logseq => {
                    dir_depth == 0
                        && (name.eq_ignore_ascii_case("logseq")
                            || name.eq_ignore_ascii_case("mirror"))
                }
                ImportKind::Markdown => false,
            };
            if app_config {
                state
                    .skipped
                    .push(rel_path, ImportSkipReason::AppConfig, true);
                continue;
            }
        }

        // 2. hidden
        if name.starts_with('.') {
            state
                .skipped
                .push(rel_path, ImportSkipReason::Hidden, is_real_dir);
            continue;
        }

        // 3. symlink
        if is_link {
            state
                .skipped
                .push(rel_path, ImportSkipReason::Symlink, link_is_dir);
            continue;
        }

        // 4. ignored
        if is_real_dir {
            if stack.should_skip_dir(&path, &name) {
                state
                    .skipped
                    .push(rel_path, ImportSkipReason::Ignored, true);
                continue;
            }
        } else if stack.should_skip_file(&path, &name) {
            state
                .skipped
                .push(rel_path, ImportSkipReason::Ignored, false);
            continue;
        }

        if is_real_dir {
            // 5. too-deep
            let entry_depth = dir_depth + 1;
            if entry_depth > state.limits.max_depth {
                state
                    .skipped
                    .push(rel_path, ImportSkipReason::TooDeep, true);
                continue;
            }
            let child_entries = match fs::read_dir(&path) {
                Ok(entries) => entries,
                Err(_) => {
                    state
                        .skipped
                        .push(rel_path, ImportSkipReason::Unreadable, true);
                    continue;
                }
            };
            let safe = validate_rel_segments(&rel_path);
            state.dirs.push(PlanDir {
                rel_path: rel_path.clone(),
                depth: entry_depth,
                safe,
            });
            if state.scan_truncated || state.cancelled {
                continue;
            }
            let child_stack = stack.enter_dir(&path);
            scan_dir(state, &child_stack, &rel_path, entry_depth, child_entries)?;
        } else {
            if !meta.file_type().is_file() {
                state
                    .skipped
                    .push(rel_path, ImportSkipReason::Unreadable, false);
                continue;
            }
            // 6. too-large
            let size = meta.len();
            if size > state.limits.max_file_bytes {
                state
                    .skipped
                    .push(rel_path, ImportSkipReason::TooLarge, false);
                continue;
            }
            let safe = validate_rel_segments(&rel_path);
            let binding = match (&state.file_bindings, &state.dropped_root_key) {
                (Some(_), Some(root_key)) => Some(SourceBinding {
                    source_path: path.clone(),
                    root_key: root_key.clone(),
                }),
                _ => None,
            };
            state.files.push(PlanFile {
                rel_path,
                size,
                safe,
            });
            if let (Some(bindings), Some(binding)) = (state.file_bindings.as_mut(), binding) {
                bindings.push(binding);
            }
        }
    }
    Ok(())
}

pub fn scan_import_plan(
    root: &Path,
    kind: ImportKind,
    limits: &ImportLimits,
    cancel: Option<&dyn Fn() -> bool>,
    on_visit: &mut dyn FnMut(usize, Option<&str>),
) -> Result<ImportPlan, AppError> {
    let root_canon =
        fs::canonicalize(root).map_err(|err| AppError::Import(format!("无法读取来源文件夹：{err}")))?;
    let entries = fs::read_dir(&root_canon)
        .map_err(|err| AppError::Import(format!("无法读取来源文件夹：{err}")))?;
    let mut state = ScanState {
        kind,
        limits,
        cancel,
        on_visit,
        dirs: Vec::new(),
        files: Vec::new(),
        skipped: BoundedSortedSkipped::new(limits.max_list_entries),
        visited: 0,
        scan_truncated: false,
        cancelled: false,
        file_bindings: None,
        dropped_root_key: None,
    };
    let stack = IgnoreStack::for_root(&root_canon);
    scan_dir(&mut state, &stack, "", 0, entries)?;
    let skipped_truncated = state.skipped.truncated();
    Ok(ImportPlan {
        kind,
        dirs: state.dirs,
        files: state.files,
        skipped_total: state.skipped.total,
        skipped: state.skipped.entries,
        skipped_truncated,
        scan_truncated: state.scan_truncated,
        cancelled: state.cancelled,
        items_visited: state.visited,
    })
}

#[derive(Debug, Clone)]
struct SourceRoot {
    source_path: PathBuf,
    root_key: String,
}

#[derive(Debug, Clone)]
struct SourceBinding {
    source_path: PathBuf,
    root_key: String,
}

/// Planned state for importing one or more explicitly dropped top-level paths.
#[derive(Debug, Clone)]
pub struct DroppedPlan {
    pub kind: ImportKind,
    pub dirs: Vec<PlanDir>,
    pub files: Vec<PlanFile>,
    pub skipped: Vec<ImportSkippedEntry>,
    pub skipped_total: usize,
    pub skipped_truncated: bool,
    pub cancelled: bool,
    pub items_visited: usize,
    pub entries_total: usize,
    initial_failures: Vec<ImportFailure>,
    source_roots: HashMap<String, SourceRoot>,
    file_bindings: Vec<SourceBinding>,
    planned_top_dir_renames: HashMap<String, String>,
    scan_truncated: bool,
}

#[derive(Debug, Clone)]
struct ExistingTopEntry {
    actual_name: String,
    path: PathBuf,
    is_real_dir: bool,
}

fn read_existing_top(dest: &Path) -> HashMap<String, ExistingTopEntry> {
    let mut map = HashMap::new();
    if let Ok(entries) = fs::read_dir(dest) {
        for entry in entries.flatten() {
            let actual_name = entry.file_name().to_string_lossy().into_owned();
            let lower = actual_name.to_lowercase();
            let path = entry.path();
            let is_real_dir = fs::symlink_metadata(&path)
                .map(|meta| meta.file_type().is_dir() && !metadata_is_link(&meta))
                .unwrap_or(false);
            map.entry(lower).or_insert(ExistingTopEntry {
                actual_name,
                path,
                is_real_dir,
            });
        }
    }
    map
}

fn canonical_path_key(path: &Path) -> String {
    let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    path_key(&canon)
}

fn dropped_source_dedupe_key(source: &Path) -> String {
    match fs::symlink_metadata(source) {
        Ok(meta) if metadata_is_link(&meta) => path_key(source),
        _ => canonical_path_key(source),
    }
}

/// Scan dropped top-level sources and build a plan for `import_dropped_paths`.
///
/// Top-level explicit entries are not filtered by hidden/ignored rules; their nested
/// contents use the same Markdown rules as `scan_import_plan` (via `scan_dir`).
pub fn scan_dropped_entries(
    dest: &Path,
    sources: &[PathBuf],
    limits: &ImportLimits,
    cancel: &AtomicBool,
    on_visit: &mut dyn FnMut(usize, Option<&str>),
) -> DroppedPlan {
    scan_dropped_entries_internal(dest, sources, Vec::new(), limits, cancel, on_visit)
}

fn scan_dropped_entries_internal(
    dest: &Path,
    sources: &[PathBuf],
    pre_skipped: Vec<ImportSkippedEntry>,
    limits: &ImportLimits,
    cancel: &AtomicBool,
    on_visit: &mut dyn FnMut(usize, Option<&str>),
) -> DroppedPlan {
    let mut unique_sources: Vec<&PathBuf> = Vec::new();
    let mut seen_sources: HashSet<String> = HashSet::new();
    for source in sources {
        let key = dropped_source_dedupe_key(source);
        if seen_sources.insert(key) {
            unique_sources.push(source);
        }
    }
    let entries_total = unique_sources.len() + pre_skipped.len();

    let cancel_fn = || cancel.load(Ordering::SeqCst);
    let mut scanner = ScanState {
        kind: ImportKind::Markdown,
        limits,
        cancel: Some(&cancel_fn),
        on_visit,
        dirs: Vec::new(),
        files: Vec::new(),
        skipped: BoundedSortedSkipped::new(limits.max_list_entries),
        visited: 0,
        scan_truncated: false,
        cancelled: false,
        file_bindings: Some(Vec::new()),
        dropped_root_key: None,
    };
    for entry in pre_skipped {
        scanner
            .skipped
            .push(entry.rel_path, entry.reason, entry.is_dir);
    }
    // Honor a cancellation requested before scanning even when there are only
    // pre_skipped entries and the source loop never runs.
    let _ = is_cancelled(&mut scanner);

    let existing_top = read_existing_top(dest);
    let mut top_namer = ImportNamer::new(limits.max_conflict_index);
    let _ = top_namer.ensure_loaded(dest);
    let mut batch_claimed: HashSet<String> = HashSet::new();
    let mut source_roots: HashMap<String, SourceRoot> = HashMap::new();
    let mut planned_top_dir_renames: HashMap<String, String> = HashMap::new();
    let mut initial_failures: Vec<ImportFailure> = Vec::new();

    for source in unique_sources {
        if is_cancelled(&mut scanner) {
            break;
        }
        if scanner.scan_truncated {
            break;
        }
        let raw_name = source
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| display_root_path(source));
        scanner.visited += 1;
        let visited = scanner.visited;
        (scanner.on_visit)(visited, Some(&raw_name));
        if let Some(limit) = scanner.limits.max_scan_items {
            if visited >= limit {
                scanner.scan_truncated = true;
            }
        }

        let meta = match fs::symlink_metadata(source) {
            Ok(meta) => meta,
            Err(_) => {
                scanner
                    .skipped
                    .push(raw_name, ImportSkipReason::Unreadable, false);
                continue;
            }
        };
        if metadata_is_link(&meta) {
            let is_dir = meta.file_type().is_dir() || link_metadata_is_directory(&meta);
            scanner
                .skipped
                .push(raw_name, ImportSkipReason::Symlink, is_dir);
            continue;
        }
        let scan_root = fs::canonicalize(source).unwrap_or_else(|_| source.to_path_buf());

        if meta.file_type().is_dir() {
            let entries = match fs::read_dir(&scan_root) {
                Ok(entries) => entries,
                Err(_) => {
                    scanner
                        .skipped
                        .push(raw_name, ImportSkipReason::Unreadable, true);
                    continue;
                }
            };
            let lower_name = raw_name.to_lowercase();
            let mut chosen = raw_name.clone();
            let mut renamed = false;
            let mut naming_failed = false;
            if batch_claimed.contains(&lower_name) {
                match top_namer.next_name(dest, &raw_name, "dir") {
                    Ok(name) => {
                        chosen = name;
                        renamed = true;
                    }
                    Err(_) => naming_failed = true,
                }
            } else if let Some(existing) = existing_top.get(&lower_name) {
                let self_target = existing.is_real_dir
                    && canonical_path_key(&existing.path) == canonical_path_key(&scan_root);
                if existing.is_real_dir && !self_target {
                    chosen = existing.actual_name.clone();
                } else {
                    match top_namer.next_name(dest, &raw_name, "dir") {
                        Ok(name) => {
                            chosen = name;
                            renamed = true;
                        }
                        Err(_) => naming_failed = true,
                    }
                }
            }
            if naming_failed {
                initial_failures.push(ImportFailure {
                    rel_path: raw_name,
                    code: ImportFailureCode::NameConflict,
                    message: failure_message(ImportFailureCode::NameConflict, None),
                });
                continue;
            }
            top_namer.insert_known(dest, &chosen);
            batch_claimed.insert(lower_name);
            batch_claimed.insert(chosen.to_lowercase());
            if renamed {
                planned_top_dir_renames.insert(chosen.clone(), raw_name.clone());
            }
            let root_key = path_key(&scan_root);
            source_roots.insert(
                chosen.clone(),
                SourceRoot {
                    source_path: scan_root.clone(),
                    root_key: root_key.clone(),
                },
            );
            let safe = validate_rel_segments(&chosen);
            scanner.dirs.push(PlanDir {
                rel_path: chosen.clone(),
                depth: 0,
                safe,
            });
            if !scanner.scan_truncated && !scanner.cancelled {
                let stack = IgnoreStack::for_root(&scan_root);
                scanner.dropped_root_key = Some(root_key);
                let _ = scan_dir(&mut scanner, &stack, &chosen, 0, entries);
                scanner.dropped_root_key = None;
            }
            continue;
        }

        if !meta.file_type().is_file() {
            scanner
                .skipped
                .push(raw_name, ImportSkipReason::Unreadable, false);
            continue;
        }
        let size = meta.len();
        if size > limits.max_file_bytes {
            scanner
                .skipped
                .push(raw_name, ImportSkipReason::TooLarge, false);
            continue;
        }
        let safe = validate_rel_segments(&raw_name);
        let parent = scan_root
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| scan_root.clone());
        let root_key = canonical_path_key(&parent);
        scanner.files.push(PlanFile {
            rel_path: raw_name,
            size,
            safe,
        });
        scanner
            .file_bindings
            .as_mut()
            .expect("dropped scan always records file bindings")
            .push(SourceBinding {
                source_path: scan_root,
                root_key,
            });
    }

    let skipped_truncated = scanner.skipped.truncated();
    DroppedPlan {
        kind: scanner.kind,
        dirs: scanner.dirs,
        files: scanner.files,
        skipped_total: scanner.skipped.total,
        skipped: scanner.skipped.entries,
        skipped_truncated,
        cancelled: scanner.cancelled,
        items_visited: scanner.visited,
        entries_total,
        initial_failures,
        source_roots,
        file_bindings: scanner.file_bindings.unwrap_or_default(),
        planned_top_dir_renames,
        scan_truncated: scanner.scan_truncated,
    }
}

fn file_extension_lower(rel_path: &str) -> Option<String> {
    let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    let (_, ext) = split_file_name(name);
    ext.map(str::to_ascii_lowercase)
}

fn is_markdown_extension(ext: &str) -> bool {
    matches!(ext, "md" | "markdown")
}

fn is_image_extension(ext: &str) -> bool {
    matches!(
        ext,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "avif" | "ico" | "tif"
            | "tiff" | "heic" | "heif"
    )
}

pub fn compute_conflict_preview(plan: &ImportPlan, target: &Path) -> ImportConflictPreview {
    let mut preview = ImportConflictPreview {
        existing_file_conflicts: 0,
        existing_dir_merges: 0,
        target_unsafe_count: 0,
        too_long_path_count: 0,
    };

    for file in &plan.files {
        if !file.safe {
            continue;
        }
        let target_path = target.join(&file.rel_path);
        if fs::symlink_metadata(&target_path).is_ok() {
            preview.existing_file_conflicts += 1;
        }
        if path_too_long(&target_path) {
            preview.too_long_path_count += 1;
        }
    }

    for dir in &plan.dirs {
        if !dir.safe {
            continue;
        }
        let segments: Vec<&str> = dir.rel_path.split('/').collect();
        let mut current = target.to_path_buf();
        let mut merge = false;
        let mut unsafe_found = false;
        for (index, segment) in segments.iter().enumerate() {
            current.push(segment);
            let is_last = index + 1 == segments.len();
            match fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if meta.file_type().is_dir() && !metadata_is_link(&meta) {
                        if is_last {
                            merge = true;
                        }
                    } else {
                        unsafe_found = true;
                        break;
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => break,
                Err(_) => {
                    unsafe_found = true;
                    break;
                }
            }
        }
        if merge {
            preview.existing_dir_merges += 1;
        } else if unsafe_found {
            preview.target_unsafe_count += 1;
        }
    }
    preview
}

/// Analyze a source folder (read-only). `target` is optional.
pub fn analyze_import_scan(
    source: &Path,
    target: Option<&Path>,
    limits: &ImportLimits,
) -> Result<ImportAnalysis, AppError> {
    let (source_canon, target_canon) = validate_source_target(source, target)?;
    let mut effective_limits = limits.clone();
    if effective_limits.max_scan_items.is_none() {
        effective_limits.max_scan_items = Some(MAX_ANALYSIS_ITEMS);
    }
    let (kind, markers, warnings) = detect_kind(&source_canon);
    let mut on_visit = |_: usize, _: Option<&str>| {};
    let plan = scan_import_plan(
        &source_canon,
        kind,
        &effective_limits,
        None,
        &mut on_visit,
    )?;

    let mut markdown_count = 0usize;
    let mut markdown_bytes = 0u64;
    let mut image_count = 0usize;
    let mut attachment_count = 0usize;
    let mut attachment_bytes = 0u64;
    let mut total_bytes = 0u64;
    for file in &plan.files {
        total_bytes = total_bytes.saturating_add(file.size);
        match file_extension_lower(&file.rel_path) {
            Some(ext) if is_markdown_extension(&ext) => {
                markdown_count += 1;
                markdown_bytes = markdown_bytes.saturating_add(file.size);
            }
            Some(ext) if is_image_extension(&ext) => {
                image_count += 1;
                attachment_count += 1;
                attachment_bytes = attachment_bytes.saturating_add(file.size);
            }
            _ => {
                attachment_count += 1;
                attachment_bytes = attachment_bytes.saturating_add(file.size);
            }
        }
    }
    let has_importable = markdown_count + attachment_count > 0;
    let conflict = target_canon
        .as_ref()
        .map(|target| compute_conflict_preview(&plan, target));
    let scan_limit = effective_limits
        .max_scan_items
        .unwrap_or(MAX_ANALYSIS_ITEMS);

    Ok(ImportAnalysis {
        source_dir: display_root_path(&source_canon),
        kind,
        markers,
        warnings,
        markdown_count,
        markdown_bytes,
        image_count,
        attachment_count,
        attachment_bytes,
        total_bytes,
        dir_count: plan.dirs.len(),
        has_importable,
        skipped: plan.skipped,
        skipped_total: plan.skipped_total,
        skipped_truncated: plan.skipped_truncated,
        scan_truncated: plan.scan_truncated,
        scan_limit,
        conflict,
    })
}

/// Per-target-directory lowercase-name cache for conflict-free naming.
pub struct ImportNamer {
    dirs: HashMap<PathBuf, HashSet<String>>,
    max_index: u32,
    read_dir_calls: usize,
}

impl ImportNamer {
    pub fn new(max_index: u32) -> Self {
        Self {
            dirs: HashMap::new(),
            max_index,
            read_dir_calls: 0,
        }
    }

    fn ensure_loaded(&mut self, parent: &Path) -> io::Result<()> {
        if self.dirs.contains_key(parent) {
            return Ok(());
        }
        let mut names = HashSet::new();
        for entry in fs::read_dir(parent)? {
            let entry = entry?;
            names.insert(entry.file_name().to_string_lossy().to_lowercase());
        }
        self.read_dir_calls += 1;
        self.dirs.insert(parent.to_path_buf(), names);
        Ok(())
    }

    pub fn insert_known(&mut self, parent: &Path, name: &str) {
        self.dirs
            .entry(parent.to_path_buf())
            .or_default()
            .insert(name.to_lowercase());
    }

    pub fn next_name(&mut self, parent: &Path, display_name: &str, kind: &str) -> Result<String, AppError> {
        self.ensure_loaded(parent).map_err(AppError::Io)?;
        let names = self
            .dirs
            .get(parent)
            .expect("ensure_loaded inserts the parent name set");
        next_free_name(names, display_name, kind, self.max_index)
    }

    #[cfg(test)]
    pub fn read_dir_calls(&self) -> usize {
        self.read_dir_calls
    }
}

pub fn target_precheck_error(err: io::Error) -> AppError {
    if is_disk_full_error(&err) {
        return AppError::Import(format!("目标磁盘空间不足：{err}"));
    }
    if err.kind() == io::ErrorKind::PermissionDenied {
        return AppError::Import(format!("目标文件夹不可写或无权限：{err}"));
    }
    AppError::Import(format!("目标文件夹不可写：{err}"))
}

/// Verify the target folder is writable before scanning/copying (AC-26).
pub fn precheck_target_writable(target: &Path) -> Result<(), AppError> {
    loop {
        let probe = target.join(format!(".noteva-tmp-{}", Uuid::new_v4()));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
        {
            Ok(file) => {
                drop(file);
                let _ = fs::remove_file(&probe);
                return Ok(());
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(target_precheck_error(err)),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProgressThrottle {
    interval: Duration,
    last_emit: Option<Instant>,
}

impl ProgressThrottle {
    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            last_emit: None,
        }
    }

    pub fn reset(&mut self) {
        self.last_emit = None;
    }

    pub fn force(&mut self, now: Instant) {
        self.last_emit = Some(now);
    }

    pub fn should_emit(&mut self, now: Instant) -> bool {
        let due = match self.last_emit {
            None => true,
            Some(last) => now.saturating_duration_since(last) >= self.interval,
        };
        if due {
            self.last_emit = Some(now);
        }
        due
    }
}

struct ProgressTracker<'a> {
    job_id: String,
    throttle: ProgressThrottle,
    phase: ImportProgressPhase,
    total: usize,
    bytes_total: u64,
    callback: &'a mut dyn FnMut(ImportProgress),
}

impl<'a> ProgressTracker<'a> {
    fn new(job_id: &str, interval: Duration, callback: &'a mut dyn FnMut(ImportProgress)) -> Self {
        Self {
            job_id: job_id.to_string(),
            throttle: ProgressThrottle::new(interval),
            phase: ImportProgressPhase::Scanning,
            total: 0,
            bytes_total: 0,
            callback,
        }
    }

    fn start_phase(
        &mut self,
        phase: ImportProgressPhase,
        total: usize,
        bytes_total: u64,
        processed: usize,
        renamed_count: usize,
        failed_count: usize,
    ) {
        self.phase = phase;
        self.total = total;
        self.bytes_total = bytes_total;
        self.throttle.reset();
        self.emit(
            Instant::now(),
            true,
            None,
            0,
            processed,
            renamed_count,
            failed_count,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn emit(
        &mut self,
        now: Instant,
        force: bool,
        current_rel_path: Option<&str>,
        bytes_done: u64,
        processed: usize,
        renamed_count: usize,
        failed_count: usize,
    ) {
        if force {
            self.throttle.force(now);
        } else if !self.throttle.should_emit(now) {
            return;
        }
        let payload = ImportProgress {
            job_id: self.job_id.clone(),
            phase: self.phase,
            processed,
            total: self.total,
            current_rel_path: current_rel_path.map(str::to_string),
            bytes_done,
            bytes_total: self.bytes_total,
            renamed_count,
            failed_count,
        };
        (self.callback)(payload);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopyPhase {
    Temp,
    Fallback,
}

pub(crate) trait ImportOps {
    fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError>;

    fn write_chunk(&self, file: &mut File, chunk: &[u8], _phase: CopyPhase) -> io::Result<()> {
        file.write_all(chunk)
    }

    fn sync_all(&self, file: &mut File, _phase: CopyPhase) -> io::Result<()> {
        file.sync_all()
    }

    /// Test seam for source file open failures.
    fn open_source(&self, path: &Path) -> io::Result<File> {
        File::open(path)
    }

    /// Test seam invoked after target parent resolution and before safety checks.
    fn before_file(&self, _rel: &str, _source: &Path, _target_parent: &Path) {}

    /// Test seam invoked before each attempt to create a renamed directory.
    fn before_renamed_dir(&self, _rel: &str, _target_parent: &Path) {}
}

struct LinkOps<'a> {
    link: &'a dyn Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
}

impl ImportOps for LinkOps<'_> {
    fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
        (self.link)(temp, target)
    }
}

struct FailureCollector {
    entries: Vec<ImportFailure>,
    count: usize,
    limit: usize,
}

impl FailureCollector {
    fn new(limit: usize) -> Self {
        Self {
            entries: Vec::new(),
            count: 0,
            limit,
        }
    }

    fn push(&mut self, rel_path: String, code: ImportFailureCode, message: String) {
        self.count += 1;
        if self.entries.len() < self.limit {
            self.entries.push(ImportFailure {
                rel_path,
                code,
                message,
            });
        }
    }

    fn truncated(&self) -> bool {
        self.count > self.entries.len()
    }
}

struct FallbackOutcome {
    chosen: String,
    bytes: u64,
}

enum FallbackResult {
    Success(FallbackOutcome),
    Failed { code: ImportFailureCode, detail: Option<String> },
    Cancelled,
    DiskFull,
}

enum SourceResolver<'a> {
    Single {
        source: &'a Path,
        source_key: String,
    },
    Dropped {
        roots: HashMap<String, SourceRoot>,
        file_bindings: Vec<SourceBinding>,
    },
}

impl SourceResolver<'_> {
    fn resolve(&self, file_index: usize, rel: &str) -> Option<(PathBuf, String)> {
        match self {
            SourceResolver::Single { source, source_key } => {
                Some((source.join(rel), source_key.clone()))
            }
            SourceResolver::Dropped {
                roots,
                file_bindings,
            } => {
                if let Some((top, rest)) = rel.split_once('/') {
                    let root = roots.get(top)?;
                    Some((root.source_path.join(rest), root.root_key.clone()))
                } else {
                    let binding = file_bindings.get(file_index)?;
                    Some((binding.source_path.clone(), binding.root_key.clone()))
                }
            }
        }
    }

    fn single_source(&self) -> Option<&Path> {
        match self {
            SourceResolver::Single { source, .. } => Some(source),
            SourceResolver::Dropped { .. } => None,
        }
    }
}

struct ExecCtx<'a> {
    plan: ImportPlan,
    resolver: SourceResolver<'a>,
    target: &'a Path,
    target_key: String,
    job_id: &'a str,
    skip_existing: bool,
    cancel: &'a AtomicBool,
    ops: &'a dyn ImportOps,
    tracker: ProgressTracker<'a>,
    namer: ImportNamer,
    dir_targets: HashMap<String, PathBuf>,
    prefailed: HashSet<String>,
    failed: FailureCollector,
    /// PM ruling for #48: directory-level failures are recorded in dropped
    /// (multi-source) mode only; #58 single-source imports stay byte-identical.
    record_dir_failures: bool,
    processed: usize,
    imported: usize,
    renamed: usize,
    renamed_dir: usize,
    created_dir: usize,
    merged_dir: usize,
    skipped_existing: usize,
    bytes_copied: u64,
    cancelled: bool,
    aborted_reason: Option<ImportAbortReason>,
    stop: bool,
    buffer: Vec<u8>,
    entries_total: usize,
    planned_top_dir_renames: HashMap<String, String>,
    rename_entries: Vec<FolderImportRename>,
    rename_limit: usize,
}

impl<'a> ExecCtx<'a> {
    fn halted(&self) -> bool {
        self.cancelled || self.aborted_reason.is_some() || self.stop
    }

    fn request_cancel(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn parent_within_root(&self, parent: &Path, root_key: &str) -> bool {
        match fs::canonicalize(parent) {
            Ok(canon) => is_key_under(&path_key(&canon), root_key),
            Err(_) => false,
        }
    }

    fn emit_maybe(&mut self, current_rel: Option<&str>) {
        let processed = self.processed;
        let renamed = self.renamed;
        let failed = self.failed.count;
        let bytes = self.bytes_copied;
        self.tracker.emit(
            Instant::now(),
            false,
            current_rel,
            bytes,
            processed,
            renamed,
            failed,
        );
    }

    fn emit_chunk(&mut self, rel: &str, in_progress_bytes: u64) {
        let processed = self.processed;
        let renamed = self.renamed;
        let failed = self.failed.count;
        let bytes_done = self.bytes_copied.saturating_add(in_progress_bytes);
        self.tracker.emit(
            Instant::now(),
            false,
            Some(rel),
            bytes_done,
            processed,
            renamed,
            failed,
        );
    }

    fn record_failure(&mut self, rel: &str, code: ImportFailureCode, message: String) {
        self.failed.push(rel.to_string(), code, message);
    }

    fn finish_file(&mut self, rel: &str) {
        self.processed += 1;
        self.emit_maybe(Some(rel));
    }

    fn target_rel_path(&self, path: &Path) -> String {
        let rel = path.strip_prefix(self.target).unwrap_or(path);
        let parts: Vec<String> = rel
            .components()
            .filter_map(|component| match component {
                std::path::Component::Normal(part) => {
                    Some(part.to_string_lossy().into_owned())
                }
                _ => None,
            })
            .collect();
        parts.join("/")
    }

    fn note_rename(
        &mut self,
        kind: FolderImportRenameKind,
        rel_path: String,
        original_name: &str,
        final_name: &str,
    ) {
        if self.rename_entries.len() < self.rename_limit {
            self.rename_entries.push(FolderImportRename {
                rel_path,
                original_name: original_name.to_string(),
                final_name: final_name.to_string(),
                kind,
            });
        }
    }

    fn record_success(
        &mut self,
        rel: &str,
        actual_parent: &Path,
        original_name: &str,
        chosen: &str,
        bytes: u64,
    ) {
        self.imported += 1;
        if chosen != original_name {
            self.renamed += 1;
            let parent_rel = self.target_rel_path(actual_parent);
            let final_rel = join_rel(&parent_rel, chosen);
            self.note_rename(
                FolderImportRenameKind::File,
                final_rel,
                original_name,
                chosen,
            );
        }
        self.bytes_copied = self.bytes_copied.saturating_add(bytes);
        self.finish_file(rel);
    }

    fn prefail_subtree(
        &mut self,
        dir_rel: &str,
        code: ImportFailureCode,
        detail: Option<&str>,
        current_rel: &str,
    ) {
        let prefix = format!("{dir_rel}/");
        let to_fail: Vec<String> = self
            .plan
            .files
            .iter()
            .filter(|file| {
                file.rel_path.starts_with(&prefix) && !self.prefailed.contains(&file.rel_path)
            })
            .map(|file| file.rel_path.clone())
            .collect();
        let message = failure_message(code, detail);
        for rel in to_fail {
            self.prefailed.insert(rel.clone());
            self.failed.push(rel, code, message.clone());
            self.processed += 1;
        }
        self.emit_maybe(Some(current_rel));
    }

    /// Dropped-folder imports record a failed directory itself in addition to its
    /// pre-failed file subtree. Single-source legacy imports keep their original
    /// file-only failure semantics.
    fn record_dir_failure(
        &mut self,
        dir_rel: &str,
        code: ImportFailureCode,
        detail: Option<&str>,
    ) {
        if !self.record_dir_failures {
            return;
        }
        let message = failure_message(code, detail);
        self.failed.push(dir_rel.to_string(), code, message);
    }

    fn prefail_dir_failure(
        &mut self,
        dir_rel: &str,
        code: ImportFailureCode,
        detail: Option<&str>,
        current_rel: &str,
    ) {
        self.record_dir_failure(dir_rel, code, detail);
        self.prefail_subtree(dir_rel, code, detail, current_rel);
    }

    fn process_dirs(&mut self) {
        for index in 0..self.plan.dirs.len() {
            if self.halted() {
                break;
            }
            if self.request_cancel() {
                self.cancelled = true;
                break;
            }
            let dir = self.plan.dirs[index].clone();
            let parent_rel = parent_rel_of(&dir.rel_path).to_string();
            if !dir.safe {
                // Only record the unsafe directory itself when its parent target exists:
                // descendants of an already-failed ancestor are skipped without duplicate
                // directory-level failures. Subtree files keep the existing file-level path.
                if self.dir_targets.contains_key(&parent_rel) {
                    self.record_dir_failure(&dir.rel_path, ImportFailureCode::InvalidName, None);
                }
                continue;
            }
            let Some(actual_parent) = self.dir_targets.get(&parent_rel).cloned() else {
                continue;
            };
            if !self.parent_within_root(&actual_parent, &self.target_key) {
                self.prefail_dir_failure(
                    &dir.rel_path,
                    ImportFailureCode::TargetUnsafe,
                    None,
                    &dir.rel_path,
                );
                continue;
            }
            if self.namer.ensure_loaded(&actual_parent).is_err() {
                self.prefail_dir_failure(
                    &dir.rel_path,
                    ImportFailureCode::IoError,
                    Some("无法读取目标文件夹"),
                    &dir.rel_path,
                );
                continue;
            }
            let dir_name = dir
                .rel_path
                .rsplit('/')
                .next()
                .unwrap_or(dir.rel_path.as_str())
                .to_string();
            let target_path = actual_parent.join(&dir_name);
            if path_too_long(&target_path) {
                self.prefail_dir_failure(
                    &dir.rel_path,
                    ImportFailureCode::PathTooLong,
                    None,
                    &dir.rel_path,
                );
                continue;
            }
            match fs::create_dir(&target_path) {
                Ok(()) => {
                    self.created_dir += 1;
                    if let Some(original_name) =
                        self.planned_top_dir_renames.remove(&dir.rel_path)
                    {
                        self.renamed_dir += 1;
                        let final_rel = self.target_rel_path(&target_path);
                        self.note_rename(
                            FolderImportRenameKind::Dir,
                            final_rel,
                            &original_name,
                            &dir_name,
                        );
                    }
                    self.namer.insert_known(&actual_parent, &dir_name);
                    self.dir_targets
                        .insert(dir.rel_path.clone(), target_path);
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                    let existing_is_real_dir = fs::symlink_metadata(&target_path)
                        .map(|meta| meta.file_type().is_dir() && !metadata_is_link(&meta))
                        .unwrap_or(false);
                    if existing_is_real_dir {
                        self.merged_dir += 1;
                        if let Some(original_name) =
                            self.planned_top_dir_renames.remove(&dir.rel_path)
                        {
                            self.renamed_dir += 1;
                            let final_rel = self.target_rel_path(&target_path);
                            self.note_rename(
                                FolderImportRenameKind::Dir,
                                final_rel,
                                &original_name,
                                &dir_name,
                            );
                        }
                        self.dir_targets
                            .insert(dir.rel_path.clone(), target_path);
                        continue;
                    }
                    self.namer.insert_known(&actual_parent, &dir_name);
                    let mut chosen = match self.namer.next_name(&actual_parent, &dir_name, "dir") {
                        Ok(name) => name,
                        Err(_) => {
                            self.prefail_dir_failure(
                                &dir.rel_path,
                                ImportFailureCode::NameConflict,
                                None,
                                &dir.rel_path,
                            );
                            continue;
                        }
                    };
                    loop {
                        self.ops.before_renamed_dir(&dir.rel_path, &actual_parent);
                        if !self.parent_within_root(&actual_parent, &self.target_key) {
                            self.prefail_dir_failure(
                                &dir.rel_path,
                                ImportFailureCode::TargetUnsafe,
                                None,
                                &dir.rel_path,
                            );
                            break;
                        }
                        let candidate_path = actual_parent.join(&chosen);
                        if path_too_long(&candidate_path) {
                            self.prefail_dir_failure(
                                &dir.rel_path,
                                ImportFailureCode::PathTooLong,
                                None,
                                &dir.rel_path,
                            );
                            break;
                        }
                        match fs::create_dir(&candidate_path) {
                            Ok(()) => {
                                self.created_dir += 1;
                                self.renamed_dir += 1;
                                let planned_original =
                                    self.planned_top_dir_renames.remove(&dir.rel_path);
                                let original_name = planned_original.unwrap_or_else(|| dir_name.clone());
                                let final_rel = self.target_rel_path(&candidate_path);
                                self.note_rename(
                                    FolderImportRenameKind::Dir,
                                    final_rel,
                                    &original_name,
                                    &chosen,
                                );
                                self.namer.insert_known(&actual_parent, &chosen);
                                self.dir_targets
                                    .insert(dir.rel_path.clone(), candidate_path);
                                break;
                            }
                            Err(rename_err) if rename_err.kind() == io::ErrorKind::AlreadyExists => {
                                self.namer.insert_known(&actual_parent, &chosen);
                                match self.namer.next_name(&actual_parent, &dir_name, "dir") {
                                    Ok(next) => chosen = next,
                                    Err(_) => {
                                        self.prefail_dir_failure(
                                            &dir.rel_path,
                                            ImportFailureCode::NameConflict,
                                            None,
                                            &dir.rel_path,
                                        );
                                        break;
                                    }
                                }
                            }
                            Err(rename_err) if is_disk_full_error(&rename_err) => {
                                self.aborted_reason = Some(ImportAbortReason::DiskFull);
                                self.stop = true;
                                break;
                            }
                            Err(rename_err) => {
                                let code = classify_write_error(&rename_err, &chosen);
                                self.prefail_dir_failure(
                                    &dir.rel_path,
                                    code,
                                    Some(&rename_err.to_string()),
                                    &dir.rel_path,
                                );
                                break;
                            }
                        }
                    }
                }
                Err(err) if is_disk_full_error(&err) => {
                    self.aborted_reason = Some(ImportAbortReason::DiskFull);
                    self.stop = true;
                    break;
                }
                Err(err) => {
                    let code = classify_write_error(&err, &dir_name);
                    self.prefail_dir_failure(
                        &dir.rel_path,
                        code,
                        Some(&err.to_string()),
                        &dir.rel_path,
                    );
                }
            }
        }
    }

    fn process_files(&mut self) {
        for index in 0..self.plan.files.len() {
            if self.halted() {
                break;
            }
            let file = self.plan.files[index].clone();
            if self.prefailed.contains(&file.rel_path) {
                continue;
            }
            self.process_file(index, &file);
        }
    }

    fn process_file(&mut self, file_index: usize, file: &PlanFile) {
        if self.halted() {
            return;
        }
        if self.request_cancel() {
            self.cancelled = true;
            self.stop = true;
            return;
        }
        let rel = file.rel_path.clone();
        if !file.safe {
            self.record_failure(
                &rel,
                ImportFailureCode::InvalidName,
                failure_message(ImportFailureCode::InvalidName, None),
            );
            self.finish_file(&rel);
            return;
        }
        let original_name = rel.rsplit('/').next().unwrap_or(rel.as_str()).to_string();
        let parent_rel = parent_rel_of(&rel).to_string();
        let Some(actual_parent) = self.dir_targets.get(&parent_rel).cloned() else {
            self.record_failure(
                &rel,
                ImportFailureCode::TargetUnsafe,
                failure_message(ImportFailureCode::TargetUnsafe, None),
            );
            self.finish_file(&rel);
            return;
        };
        let Some((source_path, source_key)) = self.resolver.resolve(file_index, &rel) else {
            self.record_failure(
                &rel,
                ImportFailureCode::SourceChanged,
                failure_message(ImportFailureCode::SourceChanged, None),
            );
            self.finish_file(&rel);
            return;
        };
        self.ops.before_file(&rel, &source_path, &actual_parent);
        if !self.parent_within_root(&actual_parent, &self.target_key) {
            self.record_failure(
                &rel,
                ImportFailureCode::TargetUnsafe,
                failure_message(ImportFailureCode::TargetUnsafe, None),
            );
            self.finish_file(&rel);
            return;
        }
        if self.namer.ensure_loaded(&actual_parent).is_err() {
            self.record_failure(
                &rel,
                ImportFailureCode::IoError,
                failure_message(ImportFailureCode::IoError, Some("无法读取目标文件夹")),
            );
            self.finish_file(&rel);
            return;
        }

        // Step 1: source validation (regular non-link file, parent still inside source).
        let source_meta = match fs::symlink_metadata(&source_path) {
            Ok(meta) => meta,
            Err(_) => {
                self.record_failure(
                    &rel,
                    ImportFailureCode::SourceChanged,
                    failure_message(ImportFailureCode::SourceChanged, None),
                );
                self.finish_file(&rel);
                return;
            }
        };
        if metadata_is_link(&source_meta) || !source_meta.file_type().is_file() {
            self.record_failure(
                &rel,
                ImportFailureCode::SourceChanged,
                failure_message(ImportFailureCode::SourceChanged, None),
            );
            self.finish_file(&rel);
            return;
        }
        let source_parent = source_path.parent().unwrap_or(&source_path);
        let source_parent_ok = fs::canonicalize(source_parent)
            .map(|canon| self.parent_within_root(&canon, &source_key))
            .unwrap_or(false);
        if !source_parent_ok {
            self.record_failure(
                &rel,
                ImportFailureCode::SourceChanged,
                failure_message(ImportFailureCode::SourceChanged, None),
            );
            self.finish_file(&rel);
            return;
        }

        let original_target = actual_parent.join(&original_name);
        // Step 2: skipExisting pre-check.
        if self.skip_existing && fs::symlink_metadata(&original_target).is_ok() {
            self.skipped_existing += 1;
            self.finish_file(&rel);
            return;
        }
        if path_too_long(&original_target) {
            self.record_failure(
                &rel,
                ImportFailureCode::PathTooLong,
                failure_message(ImportFailureCode::PathTooLong, None),
            );
            self.finish_file(&rel);
            return;
        }

        // Step 3: open source.
        let mut source_file = match self.ops.open_source(&source_path) {
            Ok(file) => file,
            Err(err) => {
                // Source-open failures are always read-side errors; classify_io_error is
                // reserved for target/publish write errors.
                let code = ImportFailureCode::IoError;
                self.record_failure(&rel, code, failure_message(code, Some(&err.to_string())));
                self.finish_file(&rel);
                return;
            }
        };

        // Step 4: create temp file in target parent.
        let (temp_path, mut temp_file, mut temp_guard) = loop {
            let candidate = actual_parent.join(format!(".noteva-tmp-{}", Uuid::new_v4()));
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(file) => {
                    let guard = TempFileGuard::new(candidate.clone());
                    break (candidate, file, guard);
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    if is_disk_full_error(&err) {
                        self.aborted_reason = Some(ImportAbortReason::DiskFull);
                        self.stop = true;
                        return;
                    }
                    let code = classify_write_error(&err, &original_name);
                    self.record_failure(&rel, code, failure_message(code, Some(&err.to_string())));
                    self.finish_file(&rel);
                    return;
                }
            }
        };

        // Step 5: stream in 64 KiB chunks.
        let mut written: u64 = 0;
        let mut failed_code: Option<(ImportFailureCode, String)> = None;
        let mut disk_full = false;
        let mut cancelled = false;
        loop {
            if self.request_cancel() {
                cancelled = true;
                break;
            }
            match source_file.read(&mut self.buffer) {
                Ok(0) => break,
                Ok(n) => {
                    let chunk = &self.buffer[..n];
                    match self.ops.write_chunk(&mut temp_file, chunk, CopyPhase::Temp) {
                        Ok(()) => {
                            written = written.saturating_add(n as u64);
                            self.emit_chunk(&rel, written);
                        }
                        Err(err) => {
                            if is_disk_full_error(&err) {
                                disk_full = true;
                            } else {
                                let code = classify_write_error(&err, &original_name);
                                failed_code = Some((code, err.to_string()));
                            }
                            break;
                        }
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => {
                    failed_code = Some((ImportFailureCode::IoError, err.to_string()));
                    break;
                }
            }
        }
        drop(source_file);
        if cancelled {
            drop(temp_file);
            drop(temp_guard);
            self.cancelled = true;
            self.stop = true;
            return;
        }
        if disk_full {
            drop(temp_file);
            drop(temp_guard);
            self.aborted_reason = Some(ImportAbortReason::DiskFull);
            self.stop = true;
            return;
        }
        if let Some((code, detail)) = failed_code {
            drop(temp_file);
            drop(temp_guard);
            self.record_failure(&rel, code, failure_message(code, Some(&detail)));
            self.finish_file(&rel);
            return;
        }

        // Step 6: sync and close.
        let sync_result = self.ops.sync_all(&mut temp_file, CopyPhase::Temp);
        drop(temp_file);
        if let Err(err) = sync_result {
            drop(temp_guard);
            if is_disk_full_error(&err) {
                self.aborted_reason = Some(ImportAbortReason::DiskFull);
                self.stop = true;
                return;
            }
            let code = classify_write_error(&err, &original_name);
            self.record_failure(&rel, code, failure_message(code, Some(&err.to_string())));
            self.finish_file(&rel);
            return;
        }

        // Step 7+: publish without ever overwriting.
        let mut chosen = match self.namer.next_name(&actual_parent, &original_name, "file") {
            Ok(name) => name,
            Err(_) => {
                drop(temp_guard);
                self.record_failure(
                    &rel,
                    ImportFailureCode::NameConflict,
                    failure_message(ImportFailureCode::NameConflict, None),
                );
                self.finish_file(&rel);
                return;
            }
        };
        let start_candidate = loop {
            if !self.parent_within_root(&actual_parent, &self.target_key) {
                drop(temp_guard);
                self.record_failure(
                    &rel,
                    ImportFailureCode::TargetUnsafe,
                    failure_message(ImportFailureCode::TargetUnsafe, None),
                );
                self.finish_file(&rel);
                return;
            }
            let candidate_path = actual_parent.join(&chosen);
            if path_too_long(&candidate_path) {
                drop(temp_guard);
                self.record_failure(
                    &rel,
                    ImportFailureCode::PathTooLong,
                    failure_message(ImportFailureCode::PathTooLong, None),
                );
                self.finish_file(&rel);
                return;
            }
            match self.ops.link(&temp_path, &candidate_path) {
                Ok(CreateOutcome::Created) => {
                    if fs::remove_file(&temp_path).is_ok() {
                        temp_guard.disarm();
                    }
                    self.namer.insert_known(&actual_parent, &chosen);
                    self.record_success(
                        &rel,
                        &actual_parent,
                        &original_name,
                        &chosen,
                        written,
                    );
                    return;
                }
                Ok(CreateOutcome::AlreadyExists) => {
                    self.namer.insert_known(&actual_parent, &chosen);
                    if self.skip_existing {
                        drop(temp_guard);
                        self.skipped_existing += 1;
                        self.finish_file(&rel);
                        return;
                    }
                    match self.namer.next_name(&actual_parent, &original_name, "file") {
                        Ok(next) => chosen = next,
                        Err(_) => {
                            drop(temp_guard);
                            self.record_failure(
                                &rel,
                                ImportFailureCode::NameConflict,
                                failure_message(ImportFailureCode::NameConflict, None),
                            );
                            self.finish_file(&rel);
                            return;
                        }
                    }
                }
                Err(LinkError::Unsupported) => {
                    drop(temp_guard);
                    break chosen.clone();
                }
            }
        };

        // Fallback streams the source a second time with create_new.
        self.fallback_publish(
            &rel,
            &source_path,
            &actual_parent,
            &original_name,
            &start_candidate,
            written,
        );
    }

    fn fallback_publish(
        &mut self,
        rel: &str,
        source_path: &Path,
        actual_parent: &Path,
        original_name: &str,
        start_candidate: &str,
        temp_peak: u64,
    ) {
        let mut candidate = start_candidate.to_string();
        let result = loop {
            if self.request_cancel() {
                break FallbackResult::Cancelled;
            }
            if !self.parent_within_root(actual_parent, &self.target_key) {
                break FallbackResult::Failed {
                    code: ImportFailureCode::TargetUnsafe,
                    detail: None,
                };
            }
            if is_reserved_windows_name(&candidate) {
                break FallbackResult::Failed {
                    code: ImportFailureCode::InvalidName,
                    detail: None,
                };
            }
            let candidate_path = actual_parent.join(&candidate);
            if path_too_long(&candidate_path) {
                break FallbackResult::Failed {
                    code: ImportFailureCode::PathTooLong,
                    detail: None,
                };
            }
            let mut target_file = match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate_path)
            {
                Ok(file) => file,
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                    self.namer.insert_known(actual_parent, &candidate);
                    match self.namer.next_name(actual_parent, original_name, "file") {
                        Ok(next) => {
                            candidate = next;
                            continue;
                        }
                        Err(_) => {
                            break FallbackResult::Failed {
                                code: ImportFailureCode::NameConflict,
                                detail: None,
                            };
                        }
                    }
                }
                Err(err) if is_disk_full_error(&err) => break FallbackResult::DiskFull,
                Err(err) => {
                    let code = classify_write_error(&err, &candidate);
                    break FallbackResult::Failed {
                        code,
                        detail: Some(err.to_string()),
                    };
                }
            };
            let mut target_guard = CreatedTargetGuard::new(candidate_path.clone());
            let mut src = match self.ops.open_source(source_path) {
                Ok(file) => file,
                Err(err) => {
                    drop(target_file);
                    drop(target_guard);
                    break FallbackResult::Failed {
                        code: ImportFailureCode::IoError,
                        detail: Some(err.to_string()),
                    };
                }
            };
            let mut bytes: u64 = 0;
            let mut failed: Option<(ImportFailureCode, String)> = None;
            let mut cancelled = false;
            let mut disk_full = false;
            loop {
                if self.request_cancel() {
                    cancelled = true;
                    break;
                }
                match src.read(&mut self.buffer) {
                    Ok(0) => break,
                    Ok(n) => {
                        let chunk = &self.buffer[..n];
                        match self
                            .ops
                            .write_chunk(&mut target_file, chunk, CopyPhase::Fallback)
                        {
                            Ok(()) => {
                                bytes = bytes.saturating_add(n as u64);
                                // Replaying the source must not move bytesDone backward
                                // relative to the temp-phase peak already reported.
                                self.emit_chunk(rel, bytes.max(temp_peak));
                            }
                            Err(err) => {
                                if is_disk_full_error(&err) {
                                    disk_full = true;
                                } else {
                                    let code = classify_write_error(&err, &candidate);
                                    failed = Some((code, err.to_string()));
                                }
                                break;
                            }
                        }
                    }
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    Err(err) => {
                        failed = Some((ImportFailureCode::IoError, err.to_string()));
                        break;
                    }
                }
            }
            drop(src);
            if cancelled {
                drop(target_file);
                drop(target_guard);
                break FallbackResult::Cancelled;
            }
            if disk_full {
                drop(target_file);
                drop(target_guard);
                break FallbackResult::DiskFull;
            }
            if let Some((code, detail)) = failed {
                drop(target_file);
                drop(target_guard);
                break FallbackResult::Failed {
                    code,
                    detail: Some(detail),
                };
            }
            let sync_result = self
                .ops
                .sync_all(&mut target_file, CopyPhase::Fallback);
            drop(target_file);
            if let Err(err) = sync_result {
                drop(target_guard);
                if is_disk_full_error(&err) {
                    break FallbackResult::DiskFull;
                }
                let code = classify_write_error(&err, &candidate);
                break FallbackResult::Failed {
                    code,
                    detail: Some(err.to_string()),
                };
            }
            target_guard.disarm();
            self.namer.insert_known(actual_parent, &candidate);
            break FallbackResult::Success(FallbackOutcome {
                chosen: candidate,
                bytes,
            });
        };

        match result {
            FallbackResult::Success(outcome) => {
                self.record_success(
                    rel,
                    actual_parent,
                    original_name,
                    &outcome.chosen,
                    outcome.bytes,
                );
            }
            FallbackResult::Failed { code, detail } => {
                self.record_failure(rel, code, failure_message(code, detail.as_deref()));
                self.finish_file(rel);
            }
            FallbackResult::Cancelled => {
                self.cancelled = true;
                self.stop = true;
            }
            FallbackResult::DiskFull => {
                self.aborted_reason = Some(ImportAbortReason::DiskFull);
                self.stop = true;
            }
        }
    }
}

struct CreatedTargetGuard {
    path: PathBuf,
    armed: bool,
}

impl CreatedTargetGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for CreatedTargetGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

impl<'a> ExecCtx<'a> {
    fn into_summary(mut self) -> ImportSummary {
        self.tracker.emit(
            Instant::now(),
            true,
            None,
            self.bytes_copied,
            self.processed,
            self.renamed,
            self.failed.count,
        );
        let total_files = self.plan.files.len();
        let not_processed = total_files.saturating_sub(self.processed);
        let failed_truncated = self.failed.truncated();
        let source_dir = self
            .resolver
            .single_source()
            .map(display_root_path)
            .unwrap_or_default();
        let ImportPlan {
            kind,
            dirs: _,
            files: _,
            skipped,
            skipped_total,
            skipped_truncated,
            scan_truncated: _,
            cancelled: _,
            items_visited: _,
        } = self.plan;
        ImportSummary {
            job_id: self.job_id.to_string(),
            source_dir,
            target_dir: display_root_path(self.target),
            kind,
            cancelled: self.cancelled,
            aborted_reason: self.aborted_reason,
            imported_count: self.imported,
            renamed_count: self.renamed,
            renamed_dir_count: self.renamed_dir,
            created_dir_count: self.created_dir,
            merged_dir_count: self.merged_dir,
            skipped_existing_count: self.skipped_existing,
            skipped_count: skipped_total,
            skipped,
            skipped_truncated,
            failed: self.failed.entries,
            failed_count: self.failed.count,
            failed_truncated,
            bytes_copied: self.bytes_copied,
            not_processed_count: not_processed,
        }
    }

    fn into_folder_summary(mut self) -> FolderImportSummary {
        self.tracker.emit(
            Instant::now(),
            true,
            None,
            self.bytes_copied,
            self.processed,
            self.renamed,
            self.failed.count,
        );
        let total_files = self.plan.files.len();
        let not_processed = total_files.saturating_sub(self.processed);
        let failed_truncated = self.failed.truncated();
        let renamed_truncated = self
            .renamed
            .saturating_add(self.renamed_dir)
            > self.rename_entries.len();
        let ImportPlan {
            kind: _,
            dirs: _,
            files: _,
            skipped,
            skipped_total,
            skipped_truncated,
            scan_truncated: _,
            cancelled: _,
            items_visited: _,
        } = self.plan;
        FolderImportSummary {
            job_id: self.job_id.to_string(),
            target_dir: display_root_path(self.target),
            entries_total: self.entries_total,
            imported_count: self.imported,
            renamed_count: self.renamed,
            renamed_dir_count: self.renamed_dir,
            created_dir_count: self.created_dir,
            merged_dir_count: self.merged_dir,
            skipped_count: skipped_total,
            skipped,
            skipped_truncated,
            failed: self.failed.entries,
            failed_count: self.failed.count,
            failed_truncated,
            renamed: self.rename_entries,
            renamed_truncated,
            bytes_copied: self.bytes_copied,
            cancelled: self.cancelled,
            aborted_reason: self.aborted_reason,
            not_processed_count: not_processed,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn execute_prepared_with_ops<'a>(
    source: &'a Path,
    target: &'a Path,
    job_id: &'a str,
    skip_existing: bool,
    limits: &'a ImportLimits,
    cancel: &'a AtomicBool,
    progress: &'a mut dyn FnMut(ImportProgress),
    ops: &'a dyn ImportOps,
) -> Result<ImportSummary, AppError> {
    let (kind, _markers, _warnings) = detect_kind(source);
    let mut tracker = ProgressTracker::new(job_id, limits.progress_interval, progress);
    tracker.start_phase(ImportProgressPhase::Scanning, 0, 0, 0, 0, 0);
    let plan = {
        let cancel_fn = || cancel.load(Ordering::SeqCst);
        let mut on_visit = |visited: usize, rel: Option<&str>| {
            tracker.emit(Instant::now(), false, rel, 0, visited, 0, 0);
        };
        scan_import_plan(source, kind, limits, Some(&cancel_fn), &mut on_visit)
    }?;
    tracker.emit(
        Instant::now(),
        true,
        None,
        0,
        plan.items_visited,
        0,
        0,
    );
    if plan.cancelled {
        let not_processed = plan.files.len();
        return Ok(ImportSummary {
            job_id: job_id.to_string(),
            source_dir: display_root_path(source),
            target_dir: display_root_path(target),
            kind: plan.kind,
            cancelled: true,
            aborted_reason: None,
            imported_count: 0,
            renamed_count: 0,
            renamed_dir_count: 0,
            created_dir_count: 0,
            merged_dir_count: 0,
            skipped_existing_count: 0,
            skipped_count: plan.skipped_total,
            skipped: plan.skipped,
            skipped_truncated: plan.skipped_truncated,
            failed: Vec::new(),
            failed_count: 0,
            failed_truncated: false,
            bytes_copied: 0,
            not_processed_count: not_processed,
        });
    }

    let total_files = plan.files.len();
    let bytes_total = plan
        .files
        .iter()
        .fold(0u64, |acc, file| acc.saturating_add(file.size));
    tracker.start_phase(
        ImportProgressPhase::Copying,
        total_files,
        bytes_total,
        0,
        0,
        0,
    );

    let source_key = path_key(source);
    let target_key = path_key(target);
    let mut dir_targets = HashMap::new();
    dir_targets.insert(String::new(), target.to_path_buf());
    let ctx = ExecCtx {
        plan,
        resolver: SourceResolver::Single {
            source,
            source_key,
        },
        target,
        target_key,
        job_id,
        skip_existing,
        cancel,
        ops,
        tracker,
        namer: ImportNamer::new(limits.max_conflict_index),
        dir_targets,
        prefailed: HashSet::new(),
        failed: FailureCollector::new(limits.max_list_entries),
        record_dir_failures: false,
        processed: 0,
        imported: 0,
        renamed: 0,
        renamed_dir: 0,
        created_dir: 0,
        merged_dir: 0,
        skipped_existing: 0,
        bytes_copied: 0,
        cancelled: false,
        aborted_reason: None,
        stop: false,
        buffer: vec![0u8; COPY_CHUNK_BYTES],
        entries_total: 0,
        planned_top_dir_renames: HashMap::new(),
        rename_entries: Vec::new(),
        rename_limit: limits.max_list_entries,
    };
    let mut ctx = ctx;
    ctx.process_dirs();
    if !ctx.halted() {
        ctx.process_files();
    }
    Ok(ctx.into_summary())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_import_with_ops(
    source: &Path,
    target: &Path,
    job_id: &str,
    skip_existing: bool,
    limits: &ImportLimits,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(ImportProgress),
    ops: &dyn ImportOps,
) -> Result<ImportSummary, AppError> {
    let (source_canon, target_canon) = validate_source_target(source, Some(target))?;
    let target_canon = target_canon.expect("target path was supplied");
    precheck_target_writable(&target_canon)?;
    execute_prepared_with_ops(
        &source_canon,
        &target_canon,
        job_id,
        skip_existing,
        limits,
        cancel,
        progress,
        ops,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn execute_import_scan(
    source: &Path,
    target: &Path,
    job_id: &str,
    skip_existing: bool,
    limits: &ImportLimits,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(ImportProgress),
    link: &dyn Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
) -> Result<ImportSummary, AppError> {
    let ops = LinkOps { link };
    execute_import_with_ops(
        source,
        target,
        job_id,
        skip_existing,
        limits,
        cancel,
        progress,
        &ops,
    )
}

fn source_display_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| display_root_path(path))
}

fn missing_drop_source_error(path: &Path) -> AppError {
    AppError::Import(format!("来源不存在或已被移动：{}", source_display_name(path)))
}

fn drop_target_not_dir_error(path: &Path) -> AppError {
    AppError::Import(format!(
        "目标文件夹不存在或不是文件夹：{}",
        display_root_path(path)
    ))
}

#[allow(clippy::too_many_arguments)]
fn import_dropped_paths_impl(
    dest: &Path,
    sources: &[PathBuf],
    pre_skipped: Vec<ImportSkippedEntry>,
    job_id: &str,
    limits: &ImportLimits,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(ImportProgress),
    ops: &dyn ImportOps,
) -> Result<FolderImportSummary, AppError> {
    if sources.is_empty() && pre_skipped.is_empty() {
        return Err(AppError::Import(DROP_IMPORT_ERR_NO_SOURCES.to_string()));
    }
    let dest_canon = fs::canonicalize(dest).map_err(|_| drop_target_not_dir_error(dest))?;
    let dest_meta = fs::metadata(&dest_canon).map_err(|_| drop_target_not_dir_error(dest))?;
    if !dest_meta.is_dir() {
        return Err(drop_target_not_dir_error(dest));
    }

    let mut canonical_sources: Vec<(PathBuf, bool)> = Vec::new();
    let mut seen_sources: HashSet<String> = HashSet::new();
    for source in sources {
        let canon = fs::canonicalize(source).map_err(|_| missing_drop_source_error(source))?;
        let meta = fs::metadata(&canon).map_err(|_| missing_drop_source_error(source))?;
        let key = path_key(&canon);
        if seen_sources.insert(key) {
            canonical_sources.push((canon, meta.is_dir()));
        }
    }

    let dest_key = path_key(&dest_canon);
    for (source, is_dir) in &canonical_sources {
        if !*is_dir {
            continue;
        }
        let source_key = path_key(source);
        if source_key == dest_key {
            return Err(AppError::Import(DROP_IMPORT_ERR_SELF_DIR.to_string()));
        }
        if is_key_under(&dest_key, &source_key) {
            return Err(AppError::Import(
                DROP_IMPORT_ERR_TARGET_INSIDE_SOURCE.to_string(),
            ));
        }
    }

    precheck_target_writable(&dest_canon)?;

    let source_paths: Vec<PathBuf> = canonical_sources
        .into_iter()
        .map(|(path, _)| path)
        .collect();
    let mut tracker = ProgressTracker::new(job_id, limits.progress_interval, progress);
    tracker.start_phase(ImportProgressPhase::Scanning, 0, 0, 0, 0, 0);
    let plan = {
        let mut on_visit = |visited: usize, rel: Option<&str>| {
            tracker.emit(Instant::now(), false, rel, 0, visited, 0, 0);
        };
        if pre_skipped.is_empty() {
            scan_dropped_entries(
                &dest_canon,
                &source_paths,
                limits,
                cancel,
                &mut on_visit,
            )
        } else {
            scan_dropped_entries_internal(
                &dest_canon,
                &source_paths,
                pre_skipped,
                limits,
                cancel,
                &mut on_visit,
            )
        }
    };
    tracker.emit(
        Instant::now(),
        true,
        None,
        0,
        plan.items_visited,
        0,
        0,
    );
    if plan.cancelled {
        let not_processed = plan.files.len();
        let mut failed = FailureCollector::new(limits.max_list_entries);
        for failure in &plan.initial_failures {
            failed.push(failure.rel_path.clone(), failure.code, failure.message.clone());
        }
        let failed_count = failed.count;
        let failed_truncated = failed.truncated();
        return Ok(FolderImportSummary {
            job_id: job_id.to_string(),
            target_dir: display_root_path(&dest_canon),
            entries_total: plan.entries_total,
            imported_count: 0,
            renamed_count: 0,
            renamed_dir_count: 0,
            created_dir_count: 0,
            merged_dir_count: 0,
            skipped_count: plan.skipped_total,
            skipped: plan.skipped,
            skipped_truncated: plan.skipped_truncated,
            failed: failed.entries,
            failed_count,
            failed_truncated,
            renamed: Vec::new(),
            renamed_truncated: false,
            bytes_copied: 0,
            cancelled: true,
            aborted_reason: None,
            not_processed_count: not_processed,
        });
    }

    let total_files = plan.files.len();
    let bytes_total = plan
        .files
        .iter()
        .fold(0u64, |acc, file| acc.saturating_add(file.size));
    tracker.start_phase(
        ImportProgressPhase::Copying,
        total_files,
        bytes_total,
        0,
        0,
        0,
    );

    let DroppedPlan {
        kind,
        dirs,
        files,
        skipped,
        skipped_total,
        skipped_truncated,
        cancelled: _,
        items_visited: _,
        entries_total,
        initial_failures,
        source_roots,
        file_bindings,
        planned_top_dir_renames,
        scan_truncated,
    } = plan;
    let plan_for_ctx = ImportPlan {
        kind,
        dirs,
        files,
        skipped,
        skipped_total,
        skipped_truncated,
        scan_truncated,
        cancelled: false,
        items_visited: 0,
    };
    let mut failed = FailureCollector::new(limits.max_list_entries);
    for failure in initial_failures {
        failed.push(failure.rel_path, failure.code, failure.message);
    }
    let target_key = path_key(&dest_canon);
    let mut dir_targets = HashMap::new();
    dir_targets.insert(String::new(), dest_canon.clone());
    let ctx = ExecCtx {
        plan: plan_for_ctx,
        resolver: SourceResolver::Dropped {
            roots: source_roots,
            file_bindings,
        },
        target: &dest_canon,
        target_key,
        job_id,
        skip_existing: false,
        cancel,
        ops,
        tracker,
        namer: ImportNamer::new(limits.max_conflict_index),
        dir_targets,
        prefailed: HashSet::new(),
        failed,
        record_dir_failures: true,
        processed: 0,
        imported: 0,
        renamed: 0,
        renamed_dir: 0,
        created_dir: 0,
        merged_dir: 0,
        skipped_existing: 0,
        bytes_copied: 0,
        cancelled: false,
        aborted_reason: None,
        stop: false,
        buffer: vec![0u8; COPY_CHUNK_BYTES],
        entries_total,
        planned_top_dir_renames,
        rename_entries: Vec::new(),
        rename_limit: limits.max_list_entries,
    };
    let mut ctx = ctx;
    ctx.process_dirs();
    if !ctx.halted() {
        ctx.process_files();
    }
    Ok(ctx.into_folder_summary())
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn import_dropped_paths_with_ops(
    dest: &Path,
    sources: &[PathBuf],
    pre_skipped: Vec<ImportSkippedEntry>,
    job_id: &str,
    limits: &ImportLimits,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(ImportProgress),
    ops: &dyn ImportOps,
) -> Result<FolderImportSummary, AppError> {
    import_dropped_paths_impl(
        dest,
        sources,
        pre_skipped,
        job_id,
        limits,
        cancel,
        progress,
        ops,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn import_dropped_paths(
    dest: &Path,
    sources: &[PathBuf],
    pre_skipped: Vec<ImportSkippedEntry>,
    job_id: &str,
    limits: &ImportLimits,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(ImportProgress),
    link: &dyn Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
) -> Result<FolderImportSummary, AppError> {
    let ops = LinkOps { link };
    import_dropped_paths_impl(
        dest,
        sources,
        pre_skipped,
        job_id,
        limits,
        cancel,
        progress,
        &ops,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::allowed::test_support::{try_create_dir_link, try_create_file_symlink};
    use crate::fs::atomic::{modified_ms, publish_new_file_link};
    use crate::fs::trash::unique_conflict_name;

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("noteva-import-test-{}", Uuid::new_v4()));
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

    /// Native disk-full raw error code for the current platform.
    fn disk_full_raw_os_error() -> i32 {
        if cfg!(windows) {
            112
        } else {
            28
        }
    }

    fn limits() -> ImportLimits {
        ImportLimits {
            max_file_bytes: MAX_IMPORT_FILE_BYTES,
            max_depth: MAX_IMPORT_DEPTH,
            max_scan_items: None,
            max_list_entries: MAX_FAILED_LIST,
            max_conflict_index: 20,
            progress_interval: Duration::ZERO,
        }
    }

    fn run_import(
        source: &Path,
        target: &Path,
        skip_existing: bool,
        limits: &ImportLimits,
        cancel: &AtomicBool,
    ) -> (ImportSummary, Vec<ImportProgress>) {
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| events.push(payload);
            let link = |temp: &Path, target: &Path| publish_new_file_link(temp, target);
            execute_import_scan(
                source,
                target,
                "job-test",
                skip_existing,
                limits,
                cancel,
                &mut progress,
                &link,
            )
            .unwrap()
        };
        (summary, events)
    }

    fn leftover_temps(root: &Path) -> Vec<PathBuf> {
        let mut found = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with(".noteva-tmp-") {
                    found.push(path);
                } else if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    stack.push(path);
                }
            }
        }
        found
    }

    #[test]
    fn validate_rel_segments_accepts_and_rejects() {
        for good in [
            "note.md",
            "folder/note.md",
            "中文 笔记/第 1 章.md",
            "archive.tar.gz",
            "a (2).md",
            "README",
            "v1.2",
            "a.b.c",
            "COM0",
            "LPT10",
            "del\u{007f}.md",
            "c1\u{0085}.md",
        ] {
            assert!(validate_rel_segments(good), "expected valid: {good}");
        }
        for bad in [
            "",
            "/abs.md",
            "\\abs.md",
            "C:/abs.md",
            "C:\\abs.md",
            "//server/share/x.md",
            "a\\b.md",
            "a/../b.md",
            "a/./b.md",
            "a//b.md",
            "a/",
            "CON",
            "con.md",
            "PRN.txt",
            "AUX",
            "NUL.md",
            "COM1",
            "LPT9.md",
            "trailingdot./x.md",
            "trailingspace /x.md",
            "bad:name.md",
            "bad*name.md",
            "bad?name.md",
            "bad\"name.md",
            "bad<name.md",
            "bad>name.md",
            "bad|name.md",
            "ctrl\u{0007}.md",
            "ctrl\u{001f}.md",
            "folder/..",
            "folder/.",
        ] {
            assert!(!validate_rel_segments(bad), "expected invalid: {bad:?}");
        }
    }

    #[test]
    fn io_error_classification_and_messages() {
        assert!(is_disk_full_error(&io::Error::new(
            io::ErrorKind::StorageFull,
            "disk full"
        )));
        #[cfg(windows)]
        {
            assert!(is_disk_full_error(&io::Error::from_raw_os_error(112)));
            assert!(!is_disk_full_error(&io::Error::from_raw_os_error(28)));
            assert!(!is_disk_full_error(&io::Error::from_raw_os_error(122)));
        }
        #[cfg(not(windows))]
        {
            assert!(!is_disk_full_error(&io::Error::from_raw_os_error(112)));
            assert!(is_disk_full_error(&io::Error::from_raw_os_error(28)));
            assert!(is_disk_full_error(&io::Error::from_raw_os_error(122)));
        }
        assert!(!is_disk_full_error(&io::Error::from_raw_os_error(5)));
        assert_eq!(
            classify_io_error(&io::Error::from_raw_os_error(123)),
            ImportFailureCode::InvalidName
        );
        assert_eq!(
            classify_io_error(&io::Error::from_raw_os_error(206)),
            ImportFailureCode::PathTooLong
        );
        assert_eq!(
            classify_io_error(&io::Error::from_raw_os_error(5)),
            ImportFailureCode::IoError
        );
        assert_eq!(
            classify_write_error(&io::Error::from_raw_os_error(5), "CON.md"),
            ImportFailureCode::InvalidName
        );
        assert_eq!(failure_message(ImportFailureCode::NameConflict, None), "目标位置同名项目过多，无法自动重命名");
        assert_eq!(failure_message(ImportFailureCode::SourceChanged, None), "来源文件已变化或不存在");
        assert_eq!(failure_message(ImportFailureCode::TargetUnsafe, None), "目标目录不安全或不可创建");
        assert_eq!(failure_message(ImportFailureCode::PathTooLong, None), "目标路径过长");
        assert_eq!(failure_message(ImportFailureCode::InvalidName, None), "文件名不合法");
        assert_eq!(failure_message(ImportFailureCode::IoError, None), "读写失败");
        assert!(failure_message(ImportFailureCode::IoError, Some("boom")).contains("boom"));
    }

    #[test]
    fn path_too_long_threshold_is_windows_display_utf16_length() {
        #[cfg(windows)]
        {
            assert!(!path_too_long(Path::new(r"C:\notes\a.md")));
            let exact = PathBuf::from(format!(r"C:\{}", "a".repeat(256)));
            assert_eq!(exact.to_string_lossy().encode_utf16().count(), 259);
            assert!(!path_too_long(&exact));
            let too_long = PathBuf::from(format!(r"C:\{}", "a".repeat(257)));
            assert_eq!(too_long.to_string_lossy().encode_utf16().count(), 260);
            assert!(path_too_long(&too_long));
        }
        #[cfg(not(windows))]
        {
            let long = PathBuf::from(format!("/{}", "a".repeat(300)));
            assert!(!path_too_long(&long));
        }
    }

    #[test]
    fn detect_kind_priority_markers_and_warnings() {
        let dir = TestDir::new();
        let root = dir.join("obsidian");
        fs::create_dir_all(root.join(".Obsidian")).unwrap();
        fs::create_dir_all(root.join("logseq")).unwrap();
        let (kind, markers, warnings) = detect_kind(&root);
        assert_eq!(kind, ImportKind::Obsidian);
        assert_eq!(markers, vec![".obsidian/"]);
        assert!(!warnings.is_empty());

        let logseq = dir.join("logseq_only");
        fs::create_dir_all(logseq.join("LOGSEQ")).unwrap();
        let (kind, markers, warnings) = detect_kind(&logseq);
        assert_eq!(kind, ImportKind::Logseq);
        assert_eq!(markers, vec!["logseq/"]);
        assert!(warnings.is_empty());

        let pages = dir.join("pages_only");
        fs::create_dir_all(pages.join("Pages")).unwrap();
        fs::create_dir_all(pages.join("journals")).unwrap();
        let (kind, markers, _) = detect_kind(&pages);
        assert_eq!(kind, ImportKind::Logseq);
        assert_eq!(markers, vec!["pages/", "journals/"]);

        let markdown = dir.join("plain");
        fs::create_dir_all(markdown.join("logseq")).ok();
        fs::write(markdown.join(".obsidian"), b"not a dir").unwrap();
        fs::remove_dir_all(markdown.join("logseq")).unwrap();
        fs::create_dir_all(markdown.join("sub/pages")).unwrap();
        fs::create_dir_all(markdown.join("sub/journals")).unwrap();
        let (kind, markers, warnings) = detect_kind(&markdown);
        assert_eq!(kind, ImportKind::Markdown);
        assert!(markers.is_empty());
        assert!(warnings.is_empty());
    }

    #[test]
    fn test_support_file_link_detection() {
        let dir = TestDir::new();
        dir.write("real.md", b"real");
        let link = dir.join("link.md");
        if try_create_file_symlink(&link, &dir.join("real.md")) {
            let meta = fs::symlink_metadata(&link).unwrap();
            assert!(metadata_is_link(&meta));
        }
    }

    #[test]
    fn scan_skip_rules_ordering_and_stats() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let source_dir = TestDir { path: source.clone() };
        source_dir.mkdir(".obsidian/plugins");
        source_dir.write(".obsidian/workspace.json", b"{}");
        source_dir.write(".trash/old.md", b"old");
        source_dir.mkdir(".git");
        source_dir.write(".git/HEAD", b"ref");
        source_dir.mkdir("node_modules/pkg");
        source_dir.write("node_modules/pkg/index.js", b"js");
        source_dir.mkdir("dist");
        source_dir.write("dist/bundle.js", b"bundle");
        source_dir.mkdir("cache");
        source_dir.write(
            "cache/CACHEDIR.TAG",
            b"Signature: 8a477f597d28d172789f06886806bc55",
        );
        source_dir.write("cache/data.bin", b"data");
        source_dir.mkdir("archive");
        source_dir.write(".gitignore", b"ignored.md\nignored_dir/\n");
        source_dir.write("archive/.gitignore", b"ignored.txt\n");
        source_dir.write("ignored.md", b"ignored");
        source_dir.write("ignored_dir/x.md", b"ignored");
        source_dir.write("archive/ignored.txt", b"ignored");
        source_dir.write("archive/kept.md", b"kept");
        source_dir.write(".secret.md", b"secret");
        source_dir.write(".hidden/inside.md", b"inside");
        source_dir.write("notes/hello.md", b"hello");
        source_dir.write("notes/pic.PNG", b"png");
        source_dir.write("notes/data.json", b"{}");
        source_dir.write("notes/noext", b"raw");
        source_dir.mkdir("empty");
        source_dir.write("large.bin", b"12345678901");
        source_dir.write("notes/edge.md", b"1234567890");

        let mut limits = limits();
        limits.max_file_bytes = 10;
        let mut visited = 0usize;
        let plan = scan_import_plan(
            &source,
            ImportKind::Obsidian,
            &limits,
            None,
            &mut |count, _| visited = count,
        )
        .unwrap();
        assert_eq!(plan.kind, ImportKind::Obsidian);
        assert!(!plan.scan_truncated);
        assert!(!plan.cancelled);
        assert_eq!(plan.items_visited, visited);

        let file_paths: Vec<&str> = plan.files.iter().map(|f| f.rel_path.as_str()).collect();
        assert_eq!(
            file_paths,
            vec![
                "archive/kept.md",
                "notes/data.json",
                "notes/edge.md",
                "notes/hello.md",
                "notes/noext",
                "notes/pic.PNG",
            ]
        );
        let dir_paths: Vec<&str> = plan.dirs.iter().map(|d| d.rel_path.as_str()).collect();
        assert_eq!(dir_paths, vec!["archive", "empty", "notes"]);
        let skipped: Vec<(String, ImportSkipReason, bool)> = plan
            .skipped
            .iter()
            .map(|entry| (entry.rel_path.clone(), entry.reason, entry.is_dir))
            .collect();
        assert!(skipped.contains(&("large.bin".to_string(), ImportSkipReason::TooLarge, false)));
        assert!(skipped.contains(&("cache".to_string(), ImportSkipReason::Ignored, true)));
        assert!(skipped.contains(&("node_modules".to_string(), ImportSkipReason::Ignored, true)));
        assert!(skipped.contains(&("dist".to_string(), ImportSkipReason::Ignored, true)));
        assert!(skipped.contains(&("ignored.md".to_string(), ImportSkipReason::Ignored, false)));
        assert!(skipped.contains(&("ignored_dir".to_string(), ImportSkipReason::Ignored, true)));
        assert!(skipped.contains(&("archive/ignored.txt".to_string(), ImportSkipReason::Ignored, false)));
        assert!(skipped.contains(&(".secret.md".to_string(), ImportSkipReason::Hidden, false)));
        assert!(skipped.contains(&(".hidden".to_string(), ImportSkipReason::Hidden, true)));
        assert!(skipped.contains(&(".obsidian".to_string(), ImportSkipReason::AppConfig, true)));
        assert!(skipped.contains(&(".trash".to_string(), ImportSkipReason::AppConfig, true)));
        let mut sorted = skipped.clone();
        sorted.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(skipped, sorted);

        let analysis = analyze_import_scan(&source, None, &limits).unwrap();
        assert_eq!(analysis.kind, ImportKind::Obsidian);
        assert_eq!(analysis.markdown_count, 3);
        assert_eq!(analysis.markdown_bytes, 4 + 10 + 5);
        assert_eq!(analysis.image_count, 1);
        assert_eq!(analysis.attachment_count, 3);
        assert_eq!(analysis.attachment_bytes, 2 + 3 + 3);
        assert_eq!(analysis.total_bytes, 4 + 10 + 5 + 2 + 3 + 3);
        assert_eq!(analysis.dir_count, 3);
        assert!(analysis.has_importable);
        assert!(analysis.conflict.is_none());
        assert_eq!(analysis.scan_limit, MAX_ANALYSIS_ITEMS);
        assert!(!analysis.scan_truncated);
        assert_eq!(analysis.skipped_total, plan.skipped_total);
        assert_eq!(analysis.skipped, plan.skipped);
    }

    #[test]
    fn scan_depth_limit_and_empty_has_importable_false() {
        let dir = TestDir::new();
        let mut path = String::new();
        for index in 1..=17 {
            let segment = format!("d{index:02}");
            path = if path.is_empty() {
                segment
            } else {
                format!("{path}/{segment}")
            };
            dir.mkdir(&path);
        }
        dir.write(&format!("{path}/deep.md"), b"deep");
        let d16 = {
            let mut p = String::new();
            for index in 1..=16 {
                let segment = format!("d{index:02}");
                p = if p.is_empty() { segment } else { format!("{p}/{segment}") };
            }
            p
        };
        dir.write(&format!("{d16}/ok.md"), b"ok");

        let plan = scan_import_plan(dir.path(), ImportKind::Markdown, &limits(), None, &mut |_, _| {}).unwrap();
        assert_eq!(plan.dirs.len(), 16);
        assert_eq!(plan.files.len(), 1);
        assert_eq!(plan.files[0].rel_path, format!("{d16}/ok.md"));
        assert!(plan
            .skipped
            .iter()
            .any(|s| s.rel_path.ends_with("d17") && s.reason == ImportSkipReason::TooDeep && s.is_dir));

        let empty_dir = TestDir::new();
        let analysis = analyze_import_scan(empty_dir.path(), None, &ImportLimits::analysis()).unwrap();
        assert!(!analysis.has_importable);
        assert_eq!(analysis.markdown_count, 0);
        assert_eq!(analysis.attachment_count, 0);
        assert_eq!(analysis.dir_count, 0);
    }

    #[test]
    fn scan_analysis_limit_and_list_truncation() {
        let dir = TestDir::new();
        for index in 1..=10 {
            dir.write(&format!(".hidden{index:02}"), b"x");
        }
        dir.write("visible.md", b"visible");
        let mut limits = ImportLimits::analysis();
        limits.max_scan_items = Some(5);
        limits.max_list_entries = 2;
        let analysis = analyze_import_scan(dir.path(), None, &limits).unwrap();
        assert!(analysis.scan_truncated);
        assert_eq!(analysis.scan_limit, 5);
        assert_eq!(analysis.skipped_total, 5);
        assert_eq!(analysis.skipped.len(), 2);
        assert!(analysis.skipped_truncated);
        assert_eq!(
            analysis.skipped.iter().map(|s| s.rel_path.clone()).collect::<Vec<_>>(),
            vec![".hidden01".to_string(), ".hidden02".to_string()]
        );
        assert_eq!(analysis.markdown_count, 0);
    }

    #[cfg(windows)]
    fn non_utf8_entry_name() -> std::ffi::OsString {
        use std::os::windows::ffi::OsStringExt;
        // Leading '0' sorts before "z.md"; the lone surrogate makes to_str() fail.
        std::ffi::OsString::from_wide(&[0x0030, 0xD800, 0x002E, 0x006D, 0x0064])
    }

    #[cfg(unix)]
    fn non_utf8_entry_name() -> std::ffi::OsString {
        use std::os::unix::ffi::OsStringExt;
        std::ffi::OsString::from_vec(vec![b'0', 0xFF, b'.', b'm', b'd'])
    }

    #[test]
    fn scan_visits_non_utf8_entries_before_skipping_unreadable() {
        let dir = TestDir::new();
        let source = dir.join("source");
        fs::create_dir_all(&source).unwrap();
        let raw_name = non_utf8_entry_name();
        if let Err(err) = fs::write(source.join(&raw_name), b"x") {
            eprintln!(
                "skipping non-UTF-8 entry assertions: filesystem rejected the name: {err}"
            );
            return;
        }
        fs::write(source.join("z.md"), b"z").unwrap();
        let mut limits = limits();
        limits.max_scan_items = Some(1);
        let mut visits: Vec<(usize, Option<String>)> = Vec::new();
        let mut on_visit = |visited: usize, rel: Option<&str>| {
            visits.push((visited, rel.map(str::to_owned)));
        };
        let plan =
            scan_import_plan(&source, ImportKind::Markdown, &limits, None, &mut on_visit).unwrap();
        assert_eq!(plan.items_visited, 1);
        assert!(plan.scan_truncated);
        assert!(plan.files.is_empty());
        assert_eq!(plan.skipped_total, 1);
        assert_eq!(plan.skipped.len(), 1);
        assert_eq!(plan.skipped[0].reason, ImportSkipReason::Unreadable);
        assert_eq!(
            plan.skipped[0].rel_path,
            raw_name.to_string_lossy().into_owned()
        );
        assert_eq!(visits.len(), 1);
        assert_eq!(visits[0].0, 1);
        assert_eq!(
            visits[0].1.as_deref(),
            Some(plan.skipped[0].rel_path.as_str())
        );
    }

    #[test]
    fn logseq_mirror_skip_and_no_flattening() {
        let dir = TestDir::new();
        let source = dir.join("vault");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("pages/a.md", b"page");
        src_dir.write("journals/2024.md", b"journal");
        src_dir.write("assets/x.png", b"img");
        src_dir.write("logseq/config.edn", b"cfg");
        src_dir.write("logseq/bak/x.md", b"bak");
        src_dir.write("logseq/db.sqlite", b"db");
        src_dir.write("mirror/root.md", b"mirror");
        src_dir.write("email/mirror/nested.md", b"nested");
        src_dir.write("other.md", b"other");
        src_dir.write("whiteboards/x.md", b"wb");
        fs::create_dir_all(&target).unwrap();

        let analysis = analyze_import_scan(&source, Some(&target), &limits()).unwrap();
        assert_eq!(analysis.kind, ImportKind::Logseq);
        assert_eq!(analysis.markers, vec!["logseq/"]);
        assert_eq!(
            analysis
                .skipped
                .iter()
                .filter(|s| s.reason == ImportSkipReason::AppConfig)
                .map(|s| s.rel_path.as_str())
                .collect::<Vec<_>>(),
            vec!["logseq", "mirror"]
        );

        let upper_source = dir.join("upper_source");
        let upper_dir = TestDir { path: upper_source.clone() };
        upper_dir.write("logseq/config.edn", b"cfg");
        upper_dir.write("Mirror/upper.md", b"upper");
        let upper_analysis = analyze_import_scan(&upper_source, None, &limits()).unwrap();
        assert_eq!(upper_analysis.kind, ImportKind::Logseq);
        assert!(upper_analysis
            .skipped
            .iter()
            .any(|s| s.rel_path == "Mirror" && s.reason == ImportSkipReason::AppConfig));

        let cancel = AtomicBool::new(false);
        let (summary, _) = run_import(&source, &target, false, &limits(), &cancel);
        assert_eq!(summary.kind, ImportKind::Logseq);
        assert_eq!(summary.imported_count, 6);
        assert_eq!(summary.failed_count, 0);
        assert!(target.join("assets/x.png").is_file());
        assert!(target.join("journals/2024.md").is_file());
        assert!(target.join("pages/a.md").is_file());
        assert!(target.join("email/mirror/nested.md").is_file());
        assert!(target.join("whiteboards/x.md").is_file());
        assert_eq!(fs::read(target.join("other.md")).unwrap(), b"other");
        assert!(!target.join("logseq").exists());
        assert!(!target.join("mirror").exists());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn naming_candidates_equivalence_cache_and_exhaustion() {
        assert_eq!(candidate_name("读书笔记.md", "file", 2), "读书笔记 (2).md");
        assert_eq!(candidate_name("archive.tar.gz", "file", 2), "archive.tar (2).gz");
        assert_eq!(candidate_name("README", "file", 2), "README (2)");
        assert_eq!(candidate_name("v1.2", "file", 2), "v1 (2).2");
        assert_eq!(candidate_name("my.dir", "dir", 2), "my.dir (2)");

        let dir = TestDir::new();
        let cases: [(&str, &str, &[&str]); 6] = [
            ("读书笔记.md", "file", &["读书笔记.md"]),
            ("archive.tar.gz", "file", &["archive.tar.gz"]),
            ("README", "file", &["README"]),
            ("v1.2", "file", &["v1.2"]),
            ("Note.md", "file", &["note.md"]),
            ("a.md", "file", &["a.md", "a (2).md"]),
        ];
        for (index, (display, kind, occupied)) in cases.iter().enumerate() {
            let parent = dir.join(&format!("case{index}"));
            fs::create_dir_all(&parent).unwrap();
            for name in *occupied {
                fs::write(parent.join(name), b"occupied").unwrap();
            }
            let expected = unique_conflict_name(&parent, display, kind).unwrap();
            let mut namer = ImportNamer::new(20);
            let actual = namer.next_name(&parent, display, kind).unwrap();
            assert_eq!(actual, expected, "case {display} kind {kind}");
            assert_eq!(namer.read_dir_calls(), 1);
        }

        let dir_parent = dir.join("dir_case");
        fs::create_dir_all(&dir_parent).unwrap();
        fs::create_dir_all(dir_parent.join("日记")).unwrap();
        fs::create_dir_all(dir_parent.join("日记 (2)")).unwrap();
        let expected = unique_conflict_name(&dir_parent, "日记", "dir").unwrap();
        let mut namer = ImportNamer::new(20);
        assert_eq!(namer.next_name(&dir_parent, "日记", "dir").unwrap(), expected);
        assert_eq!(expected, "日记 (3)");

        let exhaust_parent = dir.join("exhaust");
        fs::create_dir_all(&exhaust_parent).unwrap();
        fs::write(exhaust_parent.join("a.md"), b"a").unwrap();
        fs::write(exhaust_parent.join("a (2).md"), b"a2").unwrap();
        let mut namer = ImportNamer::new(2);
        assert_eq!(
            namer.next_name(&exhaust_parent, "a.md", "file").unwrap_err().to_string(),
            "目标位置同名项目过多，无法自动重命名"
        );
        assert!(matches!(
            namer.next_name(&exhaust_parent, "a.md", "file"),
            Err(AppError::NameConflict)
        ));

        let cache_parent = dir.join("cache");
        fs::create_dir_all(&cache_parent).unwrap();
        for index in 0..50 {
            fs::write(cache_parent.join(format!("f{index}.md")), b"x").unwrap();
        }
        let mut namer = ImportNamer::new(20);
        for index in 0..10 {
            let _ = namer.next_name(&cache_parent, &format!("new{index}.md"), "file").unwrap();
        }
        assert_eq!(namer.read_dir_calls(), 1);
        let second_parent = dir.join("cache2");
        fs::create_dir_all(&second_parent).unwrap();
        namer.next_name(&second_parent, "z.md", "file").unwrap();
        assert_eq!(namer.read_dir_calls(), 2);
    }

    #[test]
    #[allow(clippy::permissions_set_readonly_false)]
    fn execute_fidelity_empty_dirs_hidden_and_readonly_source() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("crlf.md", b"line1\r\nline2\r\n");
        src_dir.write("bom.md", b"\xEF\xBB\xBFhello");
        src_dir.write("gbk.txt", &[0xB0, 0xA1, 0xCE, 0xC4]);
        src_dir.write("bin.dat", &[0, 1, 2, 255, 254]);
        src_dir.write("img/pic.png", &[0x89, 0x50, 0x4E, 0x47]);
        src_dir.write("notes/inner.md", b"inner");
        src_dir.write("readonly.md", b"ro");
        src_dir.write(".secret.md", b"secret");
        src_dir.write(".hidden/x.md", b"hidden");
        src_dir.mkdir("empty1/nested-empty");
        fs::create_dir_all(&target).unwrap();
        let readonly_path = source.join("readonly.md");
        let mut readonly_permissions = fs::metadata(&readonly_path).unwrap().permissions();
        readonly_permissions.set_readonly(true);
        fs::set_permissions(&readonly_path, readonly_permissions).unwrap();

        let cancel = AtomicBool::new(false);
        let (summary, events) = run_import(&source, &target, false, &limits(), &cancel);
        let mut cleanup_permissions = fs::metadata(&readonly_path).unwrap().permissions();
        cleanup_permissions.set_readonly(false);
        fs::set_permissions(&readonly_path, cleanup_permissions).unwrap();

        assert_eq!(summary.kind, ImportKind::Markdown);
        assert!(!summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.imported_count, 7);
        assert_eq!(summary.renamed_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.skipped_existing_count, 0);
        assert_eq!(summary.skipped_count, 2);
        assert_eq!(summary.created_dir_count, 4);
        assert_eq!(summary.merged_dir_count, 0);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(summary.bytes_copied, 14 + 8 + 4 + 5 + 4 + 5 + 2);
        for rel in ["crlf.md", "bom.md", "gbk.txt", "bin.dat", "img/pic.png", "notes/inner.md", "readonly.md"] {
            assert_eq!(
                fs::read(target.join(rel)).unwrap(),
                fs::read(source.join(rel)).unwrap(),
                "byte mismatch for {rel}"
            );
        }
        assert!(target.join("empty1").is_dir());
        assert!(target.join("empty1/nested-empty").is_dir());
        assert!(!target.join(".secret.md").exists());
        assert!(!target.join(".hidden").exists());
        assert!(leftover_temps(&target).is_empty());
        assert!(source.join("notes/inner.md").is_file());

        let phases: Vec<ImportProgressPhase> = events.iter().map(|event| event.phase).collect();
        assert!(phases.first() == Some(&ImportProgressPhase::Scanning));
        assert!(phases.last() == Some(&ImportProgressPhase::Copying));
        let first_copying = events
            .iter()
            .find(|event| event.phase == ImportProgressPhase::Copying)
            .unwrap();
        assert_eq!(first_copying.processed, 0);
        assert_eq!(first_copying.total, 7);
        let last_event = events.last().unwrap();
        assert_eq!(last_event.processed, 7);
        assert_eq!(last_event.total, 7);
        assert_eq!(last_event.bytes_done, summary.bytes_copied);
        assert_eq!(last_event.bytes_total, summary.bytes_copied);
        assert_eq!(last_event.failed_count, 0);
    }

    #[test]
    fn execute_rename_determinism_and_never_overwrite() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("读书笔记.md", b"B");
        src_dir.write("a (2).md", b"a2src");
        src_dir.write("a.md", b"asrc");
        src_dir.write("archive.tar.gz", b"archsrc");
        src_dir.write("README", b"readmesrc");
        src_dir.write("v1.2", b"v12src");
        src_dir.write("Note.md", b"notesrc");
        src_dir.write("b.md", b"bsrc");

        fs::create_dir_all(&target).unwrap();
        for (name, content) in [
            ("读书笔记.md", &b"A"[..]),
            ("a.md", &b"existing-a"[..]),
            ("archive.tar.gz", &b"existing-archive"[..]),
            ("README", &b"existing-readme"[..]),
            ("v1.2", &b"existing-v12"[..]),
            ("note.md", &b"existing-note"[..]),
        ] {
            fs::write(target.join(name), content).unwrap();
        }
        let before: Vec<(String, Vec<u8>, u64)> = ["读书笔记.md", "a.md", "archive.tar.gz", "README", "v1.2", "note.md"]
            .iter()
            .map(|name| {
                let path = target.join(name);
                (name.to_string(), fs::read(&path).unwrap(), modified_ms(&fs::metadata(&path).unwrap()))
            })
            .collect();

        let cancel = AtomicBool::new(false);
        let (summary, _) = run_import(&source, &target, false, &limits(), &cancel);
        assert_eq!(summary.imported_count, 8);
        assert_eq!(summary.renamed_count, 6);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.not_processed_count, 0);

        let expectations: [(&str, &[u8]); 8] = [
            ("读书笔记 (2).md", b"B"),
            ("a (2).md", b"a2src"),
            ("a (3).md", b"asrc"),
            ("archive.tar (2).gz", b"archsrc"),
            ("README (2)", b"readmesrc"),
            ("v1 (2).2", b"v12src"),
            ("Note (2).md", b"notesrc"),
            ("b.md", b"bsrc"),
        ];
        for (name, content) in expectations {
            assert_eq!(fs::read(target.join(name)).unwrap(), content, "missing {name}");
        }
        assert_eq!(fs::read(target.join("a (2).md")).unwrap(), b"a2src");
        for (name, bytes, mtime) in &before {
            let path = target.join(name);
            assert_eq!(fs::read(&path).unwrap(), *bytes, "existing file changed: {name}");
            assert_eq!(modified_ms(&fs::metadata(&path).unwrap()), *mtime, "existing mtime changed: {name}");
        }
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn execute_skip_existing_dir_conflicts_and_conflict_preview() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("merge/new.md", b"new");
        src_dir.write("merge/existing.md", b"source-existing");
        src_dir.write("冲突/x.md", b"x");
        src_dir.write("日记/new.md", b"diary-new");
        src_dir.write("日记/existing.md", b"diary-source-existing");
        src_dir.write("same.md", b"source-same");

        fs::create_dir_all(target.join("merge")).unwrap();
        fs::create_dir_all(target.join("日记")).unwrap();
        fs::write(target.join("merge/old.md"), b"old").unwrap();
        fs::write(target.join("merge/existing.md"), b"target-existing").unwrap();
        fs::write(target.join("冲突"), b"target-file").unwrap();
        fs::write(target.join("日记/old.md"), b"diary-old").unwrap();
        fs::write(target.join("日记/existing.md"), b"diary-existing").unwrap();
        fs::write(target.join("same.md"), b"target-same").unwrap();

        let preview = analyze_import_scan(&source, Some(&target), &limits())
            .unwrap()
            .conflict
            .unwrap();
        assert_eq!(preview.existing_file_conflicts, 3);
        assert_eq!(preview.existing_dir_merges, 2);
        assert_eq!(preview.target_unsafe_count, 1);
        assert_eq!(preview.too_long_path_count, 0);

        let cancel = AtomicBool::new(false);
        let (summary, _) = run_import(&source, &target, true, &limits(), &cancel);
        assert_eq!(summary.imported_count, 3);
        assert_eq!(summary.renamed_count, 0);
        assert_eq!(summary.renamed_dir_count, 1);
        assert_eq!(summary.created_dir_count, 1);
        assert_eq!(summary.merged_dir_count, 2);
        assert_eq!(summary.skipped_existing_count, 3);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.not_processed_count, 0);
        assert!(target.join("merge/new.md").is_file());
        assert_eq!(fs::read(target.join("merge/old.md")).unwrap(), b"old");
        assert_eq!(fs::read(target.join("merge/existing.md")).unwrap(), b"target-existing");
        assert_eq!(fs::read(target.join("冲突")).unwrap(), b"target-file");
        assert_eq!(fs::read(target.join("冲突 (2)/x.md")).unwrap(), b"x");
        assert!(target.join("日记/new.md").is_file());
        assert_eq!(fs::read(target.join("日记/old.md")).unwrap(), b"diary-old");
        assert_eq!(fs::read(target.join("日记/existing.md")).unwrap(), b"diary-existing");
        assert_eq!(fs::read(target.join("same.md")).unwrap(), b"target-same");
        assert!(leftover_temps(&target).is_empty());

        // Junction at a directory name: rename the directory, never write through the link.
        let link_source = dir.join("link_source");
        let link_target = dir.join("link_target");
        let outside = dir.join("outside");
        let link_src_dir = TestDir { path: link_source.clone() };
        link_src_dir.write("联接/x.md", b"linked-source");
        fs::create_dir_all(&link_target).unwrap();
        fs::create_dir_all(&outside).unwrap();
        if try_create_dir_link(&link_target.join("联接"), &outside) {
            let link_preview = analyze_import_scan(&link_source, Some(&link_target), &limits())
                .unwrap()
                .conflict
                .unwrap();
            assert_eq!(link_preview.target_unsafe_count, 1);
            let (link_summary, _) = run_import(&link_source, &link_target, false, &limits(), &cancel);
            assert_eq!(link_summary.renamed_dir_count, 1);
            assert_eq!(link_summary.created_dir_count, 1);
            assert_eq!(link_summary.imported_count, 1);
            assert_eq!(fs::read(link_target.join("联接 (2)/x.md")).unwrap(), b"linked-source");
            assert!(!outside.join("x.md").exists());
            assert!(fs::symlink_metadata(link_target.join("联接")).is_ok());
        }
    }

    #[test]
    fn execute_name_conflict_exhaustion_continues_batch() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("a.md", b"a");
        src_dir.write("b.md", b"b");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("a.md"), b"existing").unwrap();
        let mut limits = limits();
        limits.max_conflict_index = 1;
        let cancel = AtomicBool::new(false);
        let (summary, _) = run_import(&source, &target, false, &limits, &cancel);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(summary.failed[0].rel_path, "a.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::NameConflict);
        assert_eq!(summary.failed[0].message, "目标位置同名项目过多，无法自动重命名");
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(target.join("b.md")).unwrap(), b"b");
        assert_eq!(fs::read(target.join("a.md")).unwrap(), b"existing");
        assert!(leftover_temps(&target).is_empty());
    }

    struct UnsupportedOps;

    impl ImportOps for UnsupportedOps {
        fn link(&self, _temp: &Path, _target: &Path) -> Result<CreateOutcome, LinkError> {
            Err(LinkError::Unsupported)
        }
    }

    struct RaceUnsupportedOps {
        raced: std::cell::Cell<bool>,
    }

    impl ImportOps for RaceUnsupportedOps {
        fn link(&self, _temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            if !self.raced.get() {
                self.raced.set(true);
                fs::write(target, b"racer").unwrap();
            }
            Err(LinkError::Unsupported)
        }
    }

    struct FallbackErrorOps {
        raw: i32,
    }

    impl ImportOps for FallbackErrorOps {
        fn link(&self, _temp: &Path, _target: &Path) -> Result<CreateOutcome, LinkError> {
            Err(LinkError::Unsupported)
        }

        fn write_chunk(&self, file: &mut File, chunk: &[u8], phase: CopyPhase) -> io::Result<()> {
            if phase == CopyPhase::Fallback {
                Err(io::Error::from_raw_os_error(self.raw))
            } else {
                file.write_all(chunk)
            }
        }
    }

    struct AlreadyExistsRaceOps {
        raced: std::cell::Cell<bool>,
    }

    impl ImportOps for AlreadyExistsRaceOps {
        fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            if !self.raced.get() {
                self.raced.set(true);
                fs::write(target, b"racer").unwrap();
                return Ok(CreateOutcome::AlreadyExists);
            }
            publish_new_file_link(temp, target)
        }
    }

    struct DeleteOtherOps {
        other: PathBuf,
        done: std::cell::Cell<bool>,
    }

    impl ImportOps for DeleteOtherOps {
        fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            if !self.done.get() {
                self.done.set(true);
                let _ = fs::remove_file(&self.other);
            }
            publish_new_file_link(temp, target)
        }
    }

    struct DiskFullSecondWriteOps {
        writes: std::cell::Cell<usize>,
    }

    impl ImportOps for DiskFullSecondWriteOps {
        fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            publish_new_file_link(temp, target)
        }

        fn write_chunk(&self, file: &mut File, chunk: &[u8], _phase: CopyPhase) -> io::Result<()> {
            let count = self.writes.get();
            self.writes.set(count + 1);
            if count >= 1 {
                return Err(io::Error::from_raw_os_error(disk_full_raw_os_error()));
            }
            file.write_all(chunk)
        }
    }

    struct ReplaceParentOps {
        outside: PathBuf,
        linked: std::cell::Cell<bool>,
    }

    impl ImportOps for ReplaceParentOps {
        fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            publish_new_file_link(temp, target)
        }

        fn before_file(&self, rel: &str, _source: &Path, target_parent: &Path) {
            if rel == "sub/x.md" && !self.linked.get() {
                let _ = fs::remove_dir_all(target_parent);
                if try_create_dir_link(target_parent, &self.outside) {
                    self.linked.set(true);
                }
            }
        }
    }

    struct ReplaceParentOnLinkOps {
        outside: PathBuf,
        linked: std::cell::Cell<bool>,
    }

    impl ImportOps for ReplaceParentOnLinkOps {
        fn link(&self, _temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            if !self.linked.get() {
                if let Some(parent) = target.parent() {
                    let _ = fs::remove_dir_all(parent);
                    if try_create_dir_link(parent, &self.outside) {
                        self.linked.set(true);
                    }
                }
            }
            Err(LinkError::Unsupported)
        }
    }

    struct ReplaceParentBeforeRenamedDirOps {
        outside: PathBuf,
        linked: std::cell::Cell<bool>,
    }

    impl ImportOps for ReplaceParentBeforeRenamedDirOps {
        fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            publish_new_file_link(temp, target)
        }

        fn before_renamed_dir(&self, rel: &str, target_parent: &Path) {
            if rel == "parent/sub" && !self.linked.get() {
                let _ = fs::remove_dir_all(target_parent);
                if try_create_dir_link(target_parent, &self.outside) {
                    self.linked.set(true);
                }
            }
        }
    }

    struct SourceOpenErrorOps {
        raw: i32,
    }

    impl ImportOps for SourceOpenErrorOps {
        fn link(&self, _temp: &Path, _target: &Path) -> Result<CreateOutcome, LinkError> {
            Err(LinkError::Unsupported)
        }

        fn open_source(&self, _path: &Path) -> io::Result<File> {
            Err(io::Error::from_raw_os_error(self.raw))
        }
    }

    fn run_with_ops(
        source: &Path,
        target: &Path,
        skip_existing: bool,
        limits: &ImportLimits,
        cancel: &AtomicBool,
        ops: &dyn ImportOps,
    ) -> ImportSummary {
        let mut progress = |_payload: ImportProgress| {};
        execute_import_with_ops(
            source,
            target,
            "job-ops",
            skip_existing,
            limits,
            cancel,
            &mut progress,
            ops,
        )
        .unwrap()
    }

    #[test]
    fn fallback_success_race_and_failure_cleanup_classification() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("a.md", b"fallback-content");
        fs::create_dir_all(&target).unwrap();
        let cancel = AtomicBool::new(false);

        let summary = run_with_ops(&source, &target, false, &limits(), &cancel, &UnsupportedOps);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.renamed_count, 0);
        assert_eq!(fs::read(target.join("a.md")).unwrap(), b"fallback-content");
        assert!(leftover_temps(&target).is_empty());

        let target_race = dir.join("target_race");
        fs::create_dir_all(&target_race).unwrap();
        let ops = RaceUnsupportedOps {
            raced: std::cell::Cell::new(false),
        };
        let summary = run_with_ops(&source, &target_race, false, &limits(), &cancel, &ops);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.renamed_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(fs::read(target_race.join("a.md")).unwrap(), b"racer");
        assert_eq!(fs::read(target_race.join("a (2).md")).unwrap(), b"fallback-content");
        assert!(leftover_temps(&target_race).is_empty());

        for (index, (raw, expected_code)) in
            [(206, ImportFailureCode::PathTooLong), (123, ImportFailureCode::InvalidName), (5, ImportFailureCode::IoError)]
                .iter()
                .enumerate()
        {
            let target_fail = dir.path().join(format!("target_fail{index}"));
            fs::create_dir_all(&target_fail).unwrap();
            let ops = FallbackErrorOps { raw: *raw };
            let summary = run_with_ops(&source, &target_fail, false, &limits(), &cancel, &ops);
            assert_eq!(summary.imported_count, 0);
            assert_eq!(summary.failed_count, 1);
            assert_eq!(summary.failed[0].rel_path, "a.md");
            assert_eq!(summary.failed[0].code, *expected_code);
            assert_eq!(summary.not_processed_count, 0);
            assert!(!target_fail.join("a.md").exists());
            assert!(!target_fail.join("a (2).md").exists());
            assert!(leftover_temps(&target_fail).is_empty());
        }
    }

    #[test]
    fn fallback_disk_full_aborts_batch_and_removes_partial_target() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("a.md", b"fallback-disk-full");
        fs::create_dir_all(&target).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = FallbackErrorOps {
            raw: disk_full_raw_os_error(),
        };
        let summary = run_with_ops(&source, &target, false, &limits(), &cancel, &ops);
        assert!(!summary.cancelled);
        assert_eq!(summary.aborted_reason, Some(ImportAbortReason::DiskFull));
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 0);
        assert_eq!(summary.not_processed_count, 1);
        assert!(!target.join("a.md").exists());
        assert!(!target.join("a (2).md").exists());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn publish_race_already_exists_with_and_without_skip_existing() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("a.md", b"source");
        let cancel = AtomicBool::new(false);

        let target_skip = dir.join("target_skip");
        fs::create_dir_all(&target_skip).unwrap();
        let ops = AlreadyExistsRaceOps {
            raced: std::cell::Cell::new(false),
        };
        let summary = run_with_ops(&source, &target_skip, true, &limits(), &cancel, &ops);
        assert_eq!(summary.skipped_existing_count, 1);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(fs::read(target_skip.join("a.md")).unwrap(), b"racer");
        assert!(!target_skip.join("a (2).md").exists());
        assert!(leftover_temps(&target_skip).is_empty());

        let target_copy = dir.join("target_copy");
        fs::create_dir_all(&target_copy).unwrap();
        let ops = AlreadyExistsRaceOps {
            raced: std::cell::Cell::new(false),
        };
        let summary = run_with_ops(&source, &target_copy, false, &limits(), &cancel, &ops);
        assert_eq!(summary.skipped_existing_count, 0);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.renamed_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(fs::read(target_copy.join("a.md")).unwrap(), b"racer");
        assert_eq!(fs::read(target_copy.join("a (2).md")).unwrap(), b"source");
        assert!(leftover_temps(&target_copy).is_empty());
    }

    #[test]
    fn source_changed_mid_run_fails_single_file() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("a.md", b"a");
        src_dir.write("b.md", b"b");
        fs::create_dir_all(&target).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = DeleteOtherOps {
            other: source.join("b.md"),
            done: std::cell::Cell::new(false),
        };
        let summary = run_with_ops(&source, &target, false, &limits(), &cancel, &ops);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(summary.failed[0].rel_path, "b.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::SourceChanged);
        assert_eq!(summary.not_processed_count, 0);
        assert!(target.join("a.md").is_file());
        assert!(!target.join("b.md").exists());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn cancel_mid_copy_cleans_temp_and_preserves_completed() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("a_small.md", b"small");
        src_dir.write("b_large.bin", &vec![7u8; 200 * 1024]);
        fs::create_dir_all(&target).unwrap();
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| {
                if payload.phase == ImportProgressPhase::Copying
                    && payload.current_rel_path.as_deref() == Some("b_large.bin")
                    && payload.bytes_done > 0
                {
                    cancel.store(true, Ordering::SeqCst);
                }
                events.push(payload);
            };
            let link = |temp: &Path, target: &Path| publish_new_file_link(temp, target);
            execute_import_scan(
                &source,
                &target,
                "job-cancel",
                false,
                &limits(),
                &cancel,
                &mut progress,
                &link,
            )
            .unwrap()
        };
        assert!(summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 5);
        assert_eq!(summary.not_processed_count, 1);
        assert_eq!(fs::read(target.join("a_small.md")).unwrap(), b"small");
        assert!(!target.join("b_large.bin").exists());
        assert!(leftover_temps(&target).is_empty());
        let last = events.last().unwrap();
        assert_eq!(last.phase, ImportProgressPhase::Copying);
        assert_eq!(last.processed, 1);
        assert_eq!(last.total, 2);
        assert!(last.current_rel_path.is_none());
    }

    #[test]
    fn cancel_during_scan_returns_partial_summary_without_copying() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("a.md", b"a");
        src_dir.write("b.md", b"b");
        fs::create_dir_all(&target).unwrap();
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| {
                if payload.phase == ImportProgressPhase::Scanning
                    && payload.current_rel_path.as_deref() == Some("a.md")
                {
                    cancel.store(true, Ordering::SeqCst);
                }
                events.push(payload);
            };
            let link = |temp: &Path, target: &Path| publish_new_file_link(temp, target);
            execute_import_scan(
                &source,
                &target,
                "job-scan-cancel",
                false,
                &limits(),
                &cancel,
                &mut progress,
                &link,
            )
            .unwrap()
        };
        assert!(summary.cancelled);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.not_processed_count, 1);
        assert!(fs::read_dir(&target).unwrap().next().is_none());
        assert!(events.iter().all(|event| event.phase == ImportProgressPhase::Scanning));
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn disk_full_mid_copy_aborts_whole_batch() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("a.md", b"aaaa");
        src_dir.write("b.md", b"bbbb");
        fs::create_dir_all(&target).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = DiskFullSecondWriteOps {
            writes: std::cell::Cell::new(0),
        };
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| events.push(payload);
            execute_import_with_ops(
                &source,
                &target,
                "job-disk-full",
                false,
                &limits(),
                &cancel,
                &mut progress,
                &ops,
            )
            .unwrap()
        };
        assert!(!summary.cancelled);
        assert_eq!(summary.aborted_reason, Some(ImportAbortReason::DiskFull));
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 4);
        assert_eq!(summary.not_processed_count, 1);
        assert_eq!(fs::read(target.join("a.md")).unwrap(), b"aaaa");
        assert!(!target.join("b.md").exists());
        assert!(leftover_temps(&target).is_empty());
        let last = events.last().unwrap();
        assert_eq!(last.processed, 1);
        assert_eq!(last.total, 2);
    }

    #[test]
    fn target_parent_replaced_by_link_reports_target_unsafe() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let outside = dir.join("outside");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("sub/x.md", b"x");
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = ReplaceParentOps {
            outside: outside.clone(),
            linked: std::cell::Cell::new(false),
        };
        let summary = run_with_ops(&source, &target, false, &limits(), &cancel, &ops);
        if !ops.linked.get() {
            return;
        }
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed[0].rel_path, "sub/x.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::TargetUnsafe);
        assert_eq!(summary.not_processed_count, 0);
        assert!(!outside.join("x.md").exists());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn fallback_rechecks_parent_before_create_when_parent_replaced_by_link() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let outside = dir.join("outside");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("sub/x.md", b"x");
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = ReplaceParentOnLinkOps {
            outside: outside.clone(),
            linked: std::cell::Cell::new(false),
        };
        let summary = run_with_ops(&source, &target, false, &limits(), &cancel, &ops);
        if !ops.linked.get() {
            eprintln!(
                "skipping fallback parent replacement assertions: directory link unavailable"
            );
            return;
        }
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed[0].rel_path, "sub/x.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::TargetUnsafe);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        assert!(!outside.join("x.md").exists());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn process_dirs_rechecks_parent_before_renamed_dir_create() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let outside = dir.join("outside");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("parent/sub/x.md", b"x");
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(target.join("parent")).unwrap();
        fs::write(target.join("parent/sub"), b"occupies the dir name").unwrap();
        fs::create_dir_all(&outside).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = ReplaceParentBeforeRenamedDirOps {
            outside: outside.clone(),
            linked: std::cell::Cell::new(false),
        };
        let summary = run_with_ops(&source, &target, false, &limits(), &cancel, &ops);
        if !ops.linked.get() {
            eprintln!(
                "skipping renamed-dir parent replacement assertions: directory link unavailable"
            );
            return;
        }
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed[0].rel_path, "parent/sub/x.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::TargetUnsafe);
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.renamed_dir_count, 0);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn fallback_progress_bytes_done_does_not_move_backward() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src_dir = TestDir { path: source.clone() };
        let payload = vec![9u8; COPY_CHUNK_BYTES * 3 + 17];
        src_dir.write("big.bin", &payload);
        fs::create_dir_all(&target).unwrap();
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let summary = {
            let mut progress = |event: ImportProgress| events.push(event);
            execute_import_with_ops(
                &source,
                &target,
                "job-fallback-progress",
                false,
                &limits(),
                &cancel,
                &mut progress,
                &UnsupportedOps,
            )
            .unwrap()
        };
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, payload.len() as u64);
        assert_eq!(fs::read(target.join("big.bin")).unwrap().len(), payload.len());
        let done: Vec<u64> = events
            .iter()
            .filter(|event| {
                event.phase == ImportProgressPhase::Copying
                    && event.current_rel_path.as_deref() == Some("big.bin")
            })
            .map(|event| event.bytes_done)
            .collect();
        assert!(!done.is_empty());
        assert!(
            done.windows(2).all(|pair| pair[0] <= pair[1]),
            "bytes_done regressed: {done:?}"
        );
        assert_eq!(*done.last().unwrap(), payload.len() as u64);
    }

    #[test]
    fn source_open_failure_always_reports_io_error() {
        for raw in [123, 206] {
            let dir = TestDir::new();
            let source = dir.join("source");
            let target = dir.join("target");
            let src_dir = TestDir { path: source.clone() };
            src_dir.write("a.md", b"a");
            fs::create_dir_all(&target).unwrap();
            let cancel = AtomicBool::new(false);
            let ops = SourceOpenErrorOps { raw };
            let summary = run_with_ops(&source, &target, false, &limits(), &cancel, &ops);
            assert_eq!(summary.imported_count, 0, "raw {raw}");
            assert_eq!(summary.failed_count, 1, "raw {raw}");
            assert_eq!(summary.failed[0].rel_path, "a.md");
            assert_eq!(
                summary.failed[0].code,
                ImportFailureCode::IoError,
                "raw {raw}"
            );
            assert_eq!(summary.not_processed_count, 0, "raw {raw}");
            assert!(fs::read_dir(&target).unwrap().next().is_none(), "raw {raw}");
            assert!(leftover_temps(&target).is_empty(), "raw {raw}");
        }
    }

    #[test]
    fn progress_throttle_emits_first_and_interval_boundaries() {
        let base = Instant::now();
        let mut throttle = ProgressThrottle::new(Duration::from_millis(100));
        assert!(throttle.should_emit(base));
        assert!(!throttle.should_emit(base + Duration::from_millis(50)));
        assert!(throttle.should_emit(base + Duration::from_millis(100)));
        assert!(!throttle.should_emit(base + Duration::from_millis(150)));
        assert!(throttle.should_emit(base + Duration::from_millis(200)));
        throttle.reset();
        assert!(throttle.should_emit(base + Duration::from_millis(201)));
        throttle.force(base + Duration::from_millis(300));
        assert!(!throttle.should_emit(base + Duration::from_millis(350)));
        assert!(throttle.should_emit(base + Duration::from_millis(400)));
        let mut zero = ProgressThrottle::new(Duration::ZERO);
        assert!(zero.should_emit(base));
        assert!(zero.should_emit(base));
    }

    #[test]
    fn relations_and_invalid_directories_are_rejected() {
        let dir = TestDir::new();
        let root = dir.join("root");
        fs::create_dir_all(root.join("inner/deeper")).unwrap();
        let inner_path = root.join("inner");
        let deeper = root.join("inner/deeper");

        let err = validate_source_target(&root, Some(&inner_path)).unwrap_err();
        match err {
            AppError::Import(message) => assert_eq!(message, IMPORT_ERR_TARGET_INSIDE_SOURCE),
            other => panic!("unexpected error: {other:?}"),
        }
        let err = validate_source_target(&deeper, Some(&root)).unwrap_err();
        match err {
            AppError::Import(message) => assert_eq!(message, IMPORT_ERR_SOURCE_INSIDE_TARGET),
            other => panic!("unexpected error: {other:?}"),
        }
        let err = validate_source_target(&root.join("inner/.."), Some(&root)).unwrap_err();
        match err {
            AppError::Import(message) => assert_eq!(message, IMPORT_ERR_SAME_DIR),
            other => panic!("unexpected error: {other:?}"),
        }
        let missing_source = dir.join("missing-source");
        match validate_source_target(&missing_source, None).unwrap_err() {
            AppError::Import(message) => assert!(message.contains("来源文件夹不存在")),
            other => panic!("unexpected error: {other:?}"),
        }
        let missing_target = dir.join("missing-target");
        match validate_source_target(&root, Some(&missing_target)).unwrap_err() {
            AppError::Import(message) => assert!(message.contains("目标文件夹不存在")),
            other => panic!("unexpected error: {other:?}"),
        }
        let file_path = dir.join("not-a-dir.txt");
        fs::write(&file_path, b"x").unwrap();
        match validate_source_target(&file_path, None).unwrap_err() {
            AppError::Import(message) => assert!(message.contains("不是文件夹")),
            other => panic!("unexpected error: {other:?}"),
        }
        match validate_source_target(&root, Some(&file_path)).unwrap_err() {
            AppError::Import(message) => assert!(message.contains("目标文件夹不存在或不是文件夹")),
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn symlink_and_junction_sources_are_skipped() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let outside = dir.join("outside");
        let src_dir = TestDir { path: source.clone() };
        src_dir.write("normal.md", b"normal");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.md"), b"secret").unwrap();
        let file_link_made = try_create_file_symlink(&source.join("linked.md"), &outside.join("secret.md"));
        let dir_link_made = try_create_dir_link(&source.join("linkdir"), &outside);
        if !file_link_made && !dir_link_made {
            return;
        }
        fs::create_dir_all(&target).unwrap();
        let cancel = AtomicBool::new(false);
        let (summary, _) = run_import(&source, &target, false, &limits(), &cancel);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 0);
        let symlink_skips = summary
            .skipped
            .iter()
            .filter(|entry| entry.reason == ImportSkipReason::Symlink)
            .count();
        assert_eq!(symlink_skips, usize::from(file_link_made) + usize::from(dir_link_made));
        assert_eq!(fs::read(target.join("normal.md")).unwrap(), b"normal");
        assert!(!target.join("linked.md").exists());
        assert!(!target.join("linkdir").exists());
        assert_eq!(fs::read(outside.join("secret.md")).unwrap(), b"secret");
        assert!(leftover_temps(&target).is_empty());
    }

    fn run_plan_with_ctx(
        source: &Path,
        target: &Path,
        plan: ImportPlan,
        max_failed: usize,
        cancel: &AtomicBool,
        link: &dyn Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
    ) -> ImportSummary {
        let source_canon = fs::canonicalize(source).unwrap();
        let target_canon = fs::canonicalize(target).unwrap();
        let mut progress = |_: ImportProgress| {};
        let ops = LinkOps { link };
        let tracker = ProgressTracker::new("job-plan", Duration::ZERO, &mut progress);
        let mut dir_targets = HashMap::new();
        dir_targets.insert(String::new(), target_canon.clone());
        let mut ctx = ExecCtx {
            plan,
            resolver: SourceResolver::Single {
                source: &source_canon,
                source_key: path_key(&source_canon),
            },
            target: &target_canon,
            target_key: path_key(&target_canon),
            job_id: "job-plan",
            skip_existing: false,
            cancel,
            ops: &ops,
            tracker,
            namer: ImportNamer::new(20),
            dir_targets,
            prefailed: HashSet::new(),
            failed: FailureCollector::new(max_failed),
            record_dir_failures: false,
            processed: 0,
            imported: 0,
            renamed: 0,
            renamed_dir: 0,
            created_dir: 0,
            merged_dir: 0,
            skipped_existing: 0,
            bytes_copied: 0,
            cancelled: false,
            aborted_reason: None,
            stop: false,
            buffer: vec![0u8; COPY_CHUNK_BYTES],
            entries_total: 0,
            planned_top_dir_renames: HashMap::new(),
            rename_entries: Vec::new(),
            rename_limit: max_failed,
        };
        ctx.process_dirs();
        ctx.process_files();
        ctx.into_summary()
    }

    #[test]
    fn unsafe_plan_names_fail_invalid_name_without_blocking_others() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        let src = TestDir { path: source.clone() };
        src.write("good.md", b"good");
        fs::create_dir_all(&target).unwrap();
        let plan = ImportPlan {
            kind: ImportKind::Markdown,
            dirs: Vec::new(),
            files: vec![
                PlanFile {
                    rel_path: "bad:name.md".into(),
                    size: 1,
                    safe: false,
                },
                PlanFile {
                    rel_path: "good.md".into(),
                    size: 4,
                    safe: true,
                },
                PlanFile {
                    rel_path: "CON".into(),
                    size: 0,
                    safe: false,
                },
            ],
            skipped: Vec::new(),
            skipped_total: 0,
            skipped_truncated: false,
            scan_truncated: false,
            cancelled: false,
            items_visited: 3,
        };
        let cancel = AtomicBool::new(false);
        let link = |temp: &Path, target: &Path| publish_new_file_link(temp, target);
        let summary = run_plan_with_ctx(&source, &target, plan, MAX_FAILED_LIST, &cancel, &link);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 2);
        assert_eq!(summary.failed.len(), 2);
        assert_eq!(summary.failed[0].rel_path, "bad:name.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::InvalidName);
        assert_eq!(summary.failed[0].message, "文件名不合法");
        assert_eq!(summary.failed[1].rel_path, "CON");
        assert_eq!(summary.failed[1].code, ImportFailureCode::InvalidName);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(target.join("good.md")).unwrap(), b"good");
        assert!(!target.join("CON").exists());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn failed_list_is_capped_and_flagged_truncated() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&target).unwrap();
        let plan = ImportPlan {
            kind: ImportKind::Markdown,
            dirs: Vec::new(),
            files: vec![
                PlanFile {
                    rel_path: "bad:1.md".into(),
                    size: 0,
                    safe: false,
                },
                PlanFile {
                    rel_path: "bad:2.md".into(),
                    size: 0,
                    safe: false,
                },
                PlanFile {
                    rel_path: "bad:3.md".into(),
                    size: 0,
                    safe: false,
                },
            ],
            skipped: Vec::new(),
            skipped_total: 0,
            skipped_truncated: false,
            scan_truncated: false,
            cancelled: false,
            items_visited: 3,
        };
        let cancel = AtomicBool::new(false);
        let link = |temp: &Path, target: &Path| publish_new_file_link(temp, target);
        let summary = run_plan_with_ctx(&source, &target, plan, 2, &cancel, &link);
        assert_eq!(summary.failed_count, 3);
        assert_eq!(summary.failed.len(), 2);
        assert!(summary.failed_truncated);
        assert_eq!(summary.failed[0].rel_path, "bad:1.md");
        assert_eq!(summary.failed[1].rel_path, "bad:2.md");
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(summary.imported_count, 0);
    }

    #[cfg(windows)]
    #[test]
    fn process_dirs_prechecks_long_path_before_first_create() {
        let dir = TestDir::new();
        let source = dir.join("source");
        let target = dir.join("target");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&target).unwrap();
        let long_dir = "d".repeat(200);
        let long_file = format!("{long_dir}/note.md");
        let plan = ImportPlan {
            kind: ImportKind::Markdown,
            dirs: vec![PlanDir {
                rel_path: long_dir.clone(),
                depth: 1,
                safe: true,
            }],
            files: vec![PlanFile {
                rel_path: long_file.clone(),
                size: 1,
                safe: true,
            }],
            skipped: Vec::new(),
            skipped_total: 0,
            skipped_truncated: false,
            scan_truncated: false,
            cancelled: false,
            items_visited: 2,
        };
        let cancel = AtomicBool::new(false);
        let link = |temp: &Path, target: &Path| publish_new_file_link(temp, target);
        let summary = run_plan_with_ctx(&source, &target, plan, MAX_FAILED_LIST, &cancel, &link);
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed[0].rel_path, long_file);
        assert_eq!(summary.failed[0].code, ImportFailureCode::PathTooLong);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
        assert!(leftover_temps(&target).is_empty());
    }

    struct LinkPublishOps;

    impl ImportOps for LinkPublishOps {
        fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            publish_new_file_link(temp, target)
        }
    }

    struct FailOpenPrefixOps {
        prefix: String,
    }

    impl ImportOps for FailOpenPrefixOps {
        fn link(&self, temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
            publish_new_file_link(temp, target)
        }

        fn open_source(&self, path: &Path) -> io::Result<File> {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("");
            if name.starts_with(&self.prefix) {
                Err(io::Error::other("simulated open failure"))
            } else {
                File::open(path)
            }
        }
    }

    fn run_dropped_with_ops(
        dest: &Path,
        sources: &[PathBuf],
        pre_skipped: Vec<ImportSkippedEntry>,
        job_id: &str,
        limits: &ImportLimits,
        cancel: &AtomicBool,
        ops: &dyn ImportOps,
    ) -> (FolderImportSummary, Vec<ImportProgress>) {
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| events.push(payload);
            import_dropped_paths_with_ops(
                dest,
                sources,
                pre_skipped,
                job_id,
                limits,
                cancel,
                &mut progress,
                ops,
            )
            .unwrap()
        };
        (summary, events)
    }

    fn run_dropped(
        dest: &Path,
        sources: &[PathBuf],
        pre_skipped: Vec<ImportSkippedEntry>,
        limits: &ImportLimits,
        cancel: &AtomicBool,
    ) -> (FolderImportSummary, Vec<ImportProgress>) {
        run_dropped_with_ops(
            dest,
            sources,
            pre_skipped,
            "job-drop",
            limits,
            cancel,
            &LinkPublishOps,
        )
    }

    fn run_dropped_plan_with_ops(
        target: &Path,
        plan: ImportPlan,
        max_failed: usize,
        ops: &dyn ImportOps,
    ) -> FolderImportSummary {
        let target_canon = fs::canonicalize(target).unwrap();
        let cancel = AtomicBool::new(false);
        let mut progress = |_: ImportProgress| {};
        let tracker = ProgressTracker::new("job-dropped-plan", Duration::ZERO, &mut progress);
        let mut dir_targets = HashMap::new();
        dir_targets.insert(String::new(), target_canon.clone());
        let mut ctx = ExecCtx {
            plan,
            resolver: SourceResolver::Dropped {
                roots: HashMap::new(),
                file_bindings: Vec::new(),
            },
            target: &target_canon,
            target_key: path_key(&target_canon),
            job_id: "job-dropped-plan",
            skip_existing: false,
            cancel: &cancel,
            ops,
            tracker,
            namer: ImportNamer::new(20),
            dir_targets,
            prefailed: HashSet::new(),
            failed: FailureCollector::new(max_failed),
            record_dir_failures: true,
            processed: 0,
            imported: 0,
            renamed: 0,
            renamed_dir: 0,
            created_dir: 0,
            merged_dir: 0,
            skipped_existing: 0,
            bytes_copied: 0,
            cancelled: false,
            aborted_reason: None,
            stop: false,
            buffer: vec![0u8; COPY_CHUNK_BYTES],
            entries_total: 1,
            planned_top_dir_renames: HashMap::new(),
            rename_entries: Vec::new(),
            rename_limit: max_failed,
        };
        ctx.process_dirs();
        if !ctx.halted() {
            ctx.process_files();
        }
        ctx.into_folder_summary()
    }

    fn exec_plan(dirs: Vec<PlanDir>, files: Vec<PlanFile>) -> ImportPlan {
        ImportPlan {
            kind: ImportKind::Markdown,
            dirs,
            files,
            skipped: Vec::new(),
            skipped_total: 0,
            skipped_truncated: false,
            scan_truncated: false,
            cancelled: false,
            items_visited: 0,
        }
    }

    fn drop_import_err(result: Result<FolderImportSummary, AppError>) -> String {
        match result.unwrap_err() {
            AppError::Import(message) => message,
            other => panic!("expected Import error, got {other:?}"),
        }
    }

    fn skipped_tuples(summary: &FolderImportSummary) -> Vec<(String, ImportSkipReason, bool)> {
        summary
            .skipped
            .iter()
            .map(|entry| (entry.rel_path.clone(), entry.reason, entry.is_dir))
            .collect()
    }

    #[test]
    fn folder_import_summary_serde_contract() {
        let summary = FolderImportSummary {
            job_id: "job-serde".to_string(),
            target_dir: "C:/Notes".to_string(),
            entries_total: 3,
            imported_count: 2,
            renamed_count: 1,
            renamed_dir_count: 1,
            created_dir_count: 1,
            merged_dir_count: 1,
            skipped_count: 1,
            skipped: vec![ImportSkippedEntry {
                rel_path: ".hidden".to_string(),
                reason: ImportSkipReason::Hidden,
                is_dir: true,
            }],
            skipped_truncated: true,
            failed: vec![ImportFailure {
                rel_path: "bad.md".to_string(),
                code: ImportFailureCode::IoError,
                message: "读写失败".to_string(),
            }],
            failed_count: 1,
            failed_truncated: true,
            renamed: vec![
                FolderImportRename {
                    rel_path: "notes/a (2).md".to_string(),
                    original_name: "a.md".to_string(),
                    final_name: "a (2).md".to_string(),
                    kind: FolderImportRenameKind::File,
                },
                FolderImportRename {
                    rel_path: "notes (2)".to_string(),
                    original_name: "notes".to_string(),
                    final_name: "notes (2)".to_string(),
                    kind: FolderImportRenameKind::Dir,
                },
            ],
            renamed_truncated: true,
            bytes_copied: 42,
            cancelled: false,
            aborted_reason: Some(ImportAbortReason::DiskFull),
            not_processed_count: 1,
        };
        let json = serde_json::to_value(&summary).unwrap();
        assert_eq!(json["jobId"], "job-serde");
        assert_eq!(json["targetDir"], "C:/Notes");
        assert_eq!(json["entriesTotal"], 3);
        assert_eq!(json["importedCount"], 2);
        assert_eq!(json["renamedCount"], 1);
        assert_eq!(json["renamedDirCount"], 1);
        assert_eq!(json["createdDirCount"], 1);
        assert_eq!(json["mergedDirCount"], 1);
        assert_eq!(json["skippedCount"], 1);
        assert_eq!(json["skipped"][0]["relPath"], ".hidden");
        assert_eq!(json["skipped"][0]["reason"], "hidden");
        assert_eq!(json["skipped"][0]["isDir"], true);
        assert_eq!(json["skippedTruncated"], true);
        assert_eq!(json["failed"][0]["relPath"], "bad.md");
        assert_eq!(json["failed"][0]["code"], "IO_ERROR");
        assert_eq!(json["failedCount"], 1);
        assert_eq!(json["failedTruncated"], true);
        assert_eq!(json["renamed"][0]["relPath"], "notes/a (2).md");
        assert_eq!(json["renamed"][0]["originalName"], "a.md");
        assert_eq!(json["renamed"][0]["finalName"], "a (2).md");
        assert_eq!(json["renamed"][0]["kind"], "file");
        assert_eq!(json["renamed"][1]["kind"], "dir");
        assert_eq!(json["renamedTruncated"], true);
        assert_eq!(json["bytesCopied"], 42);
        assert_eq!(json["cancelled"], false);
        assert_eq!(json["abortedReason"], "DISK_FULL");
        assert_eq!(json["notProcessedCount"], 1);
    }

    #[test]
    fn dropped_multi_source_copy_and_duplicate_source_dedupe() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("sources"),
        };
        src.write("alpha/note.md", b"note");
        src.write("alpha/sub/pic.png", &[1, 2, 3]);
        src.mkdir("alpha/empty");
        src.write("beta.md", b"beta");
        src.write("bundle/nested/doc.md", b"doc");
        src.mkdir("bundle/top-empty");
        let alpha = src.join("alpha");
        let beta = src.join("beta.md");
        let bundle = src.join("bundle");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let sources = vec![alpha.clone(), beta.clone(), bundle.clone(), alpha.clone()];
        let (summary, events) =
            run_dropped_with_ops(&dest, &sources, vec![], "job-multi", &limits(), &cancel, &LinkPublishOps);

        assert_eq!(summary.job_id, "job-multi");
        assert!(summary.target_dir.ends_with("dest"));
        assert_eq!(summary.entries_total, 3);
        assert_eq!(summary.imported_count, 4);
        assert_eq!(summary.renamed_count, 0);
        assert_eq!(summary.renamed_dir_count, 0);
        assert_eq!(summary.created_dir_count, 6);
        assert_eq!(summary.merged_dir_count, 0);
        assert_eq!(summary.skipped_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 14);
        assert!(!summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.not_processed_count, 0);
        assert!(summary.renamed.is_empty());
        assert!(!summary.renamed_truncated);

        assert_eq!(fs::read(dest.join("alpha/note.md")).unwrap(), b"note");
        assert_eq!(fs::read(dest.join("alpha/sub/pic.png")).unwrap(), [1, 2, 3]);
        assert!(dest.join("alpha/empty").is_dir());
        assert_eq!(fs::read(dest.join("beta.md")).unwrap(), b"beta");
        assert_eq!(fs::read(dest.join("bundle/nested/doc.md")).unwrap(), b"doc");
        assert!(dest.join("bundle/top-empty").is_dir());
        assert!(leftover_temps(&dest).is_empty());

        assert_eq!(events.first().unwrap().phase, ImportProgressPhase::Scanning);
        assert!(events.iter().all(|event| event.job_id == "job-multi"));
        let last = events.last().unwrap();
        assert_eq!(last.phase, ImportProgressPhase::Copying);
        assert_eq!(last.processed, 4);
        assert_eq!(last.total, 4);
        assert_eq!(last.bytes_done, 14);
        assert!(last.current_rel_path.is_none());
    }

    #[test]
    fn dropped_top_files_name_duplicates_with_correct_source_binding() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("p1/same.md", b"one");
        src.write("p2/same.md", b"two");
        let p1 = src.join("p1/same.md");
        let p2 = src.join("p2/same.md");
        let cancel = AtomicBool::new(false);

        let dest_empty = dir.join("dest_empty");
        fs::create_dir_all(&dest_empty).unwrap();
        let (summary, _) = run_dropped(
            &dest_empty,
            &[p1.clone(), p2.clone()],
            vec![],
            &limits(),
            &cancel,
        );
        assert_eq!(summary.entries_total, 2);
        assert_eq!(summary.imported_count, 2);
        assert_eq!(summary.renamed_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(fs::read(dest_empty.join("same.md")).unwrap(), b"one");
        assert_eq!(fs::read(dest_empty.join("same (2).md")).unwrap(), b"two");
        assert_eq!(
            summary.renamed,
            vec![FolderImportRename {
                rel_path: "same (2).md".to_string(),
                original_name: "same.md".to_string(),
                final_name: "same (2).md".to_string(),
                kind: FolderImportRenameKind::File,
            }]
        );
        assert!(!summary.renamed_truncated);

        let dest_existing = dir.join("dest_existing");
        fs::create_dir_all(&dest_existing).unwrap();
        fs::write(dest_existing.join("same.md"), b"existing").unwrap();
        let (summary, _) = run_dropped(
            &dest_existing,
            &[p1.clone(), p2.clone()],
            vec![],
            &limits(),
            &cancel,
        );
        assert_eq!(summary.imported_count, 2);
        assert_eq!(summary.renamed_count, 2);
        assert_eq!(fs::read(dest_existing.join("same.md")).unwrap(), b"existing");
        assert_eq!(fs::read(dest_existing.join("same (2).md")).unwrap(), b"one");
        assert_eq!(fs::read(dest_existing.join("same (3).md")).unwrap(), b"two");
        let renamed: Vec<(&str, &str, &str, FolderImportRenameKind)> = summary
            .renamed
            .iter()
            .map(|entry| {
                (
                    entry.rel_path.as_str(),
                    entry.original_name.as_str(),
                    entry.final_name.as_str(),
                    entry.kind,
                )
            })
            .collect();
        assert_eq!(
            renamed,
            vec![
                ("same (2).md", "same.md", "same (2).md", FolderImportRenameKind::File),
                ("same (3).md", "same.md", "same (3).md", FolderImportRenameKind::File),
            ]
        );
        assert!(leftover_temps(&dest_existing).is_empty());
    }

    #[test]
    fn dropped_top_dir_merges_case_and_renames_file_or_self_conflicts() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("notes/new.md", b"new");
        src.write("docs/x.md", b"x");
        let cancel = AtomicBool::new(false);

        let dest_merge = dir.join("dest_merge");
        fs::create_dir_all(dest_merge.join("NOTES")).unwrap();
        fs::write(dest_merge.join("NOTES/old.md"), b"old").unwrap();
        let (summary, _) = run_dropped(
            &dest_merge,
            &[src.join("notes")],
            vec![],
            &limits(),
            &cancel,
        );
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.merged_dir_count, 1);
        assert_eq!(summary.renamed_dir_count, 0);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.entries_total, 1);
        assert_eq!(fs::read(dest_merge.join("NOTES/new.md")).unwrap(), b"new");
        assert_eq!(fs::read(dest_merge.join("NOTES/old.md")).unwrap(), b"old");
        assert!(summary.renamed.is_empty());

        let dest_file_conflict = dir.join("dest_file_conflict");
        fs::create_dir_all(&dest_file_conflict).unwrap();
        fs::write(dest_file_conflict.join("docs"), b"occupied").unwrap();
        let (summary, _) = run_dropped(
            &dest_file_conflict,
            &[src.join("docs")],
            vec![],
            &limits(),
            &cancel,
        );
        assert_eq!(summary.created_dir_count, 1);
        assert_eq!(summary.merged_dir_count, 0);
        assert_eq!(summary.renamed_dir_count, 1);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(
            fs::read(dest_file_conflict.join("docs")).unwrap(),
            b"occupied"
        );
        assert_eq!(
            fs::read(dest_file_conflict.join("docs (2)/x.md")).unwrap(),
            b"x"
        );
        assert_eq!(
            summary.renamed,
            vec![FolderImportRename {
                rel_path: "docs (2)".to_string(),
                original_name: "docs".to_string(),
                final_name: "docs (2)".to_string(),
                kind: FolderImportRenameKind::Dir,
            }]
        );

        let dest_self = dir.join("dest_self");
        fs::create_dir_all(dest_self.join("proj")).unwrap();
        fs::write(dest_self.join("proj/existing.md"), b"existing").unwrap();
        let (summary, _) = run_dropped(
            &dest_self,
            &[dest_self.join("proj")],
            vec![],
            &limits(),
            &cancel,
        );
        assert_eq!(summary.created_dir_count, 1);
        assert_eq!(summary.merged_dir_count, 0);
        assert_eq!(summary.renamed_dir_count, 1);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.entries_total, 1);
        assert_eq!(
            fs::read(dest_self.join("proj/existing.md")).unwrap(),
            b"existing"
        );
        assert_eq!(
            fs::read(dest_self.join("proj (2)/existing.md")).unwrap(),
            b"existing"
        );
        assert_eq!(
            summary.renamed,
            vec![FolderImportRename {
                rel_path: "proj (2)".to_string(),
                original_name: "proj".to_string(),
                final_name: "proj (2)".to_string(),
                kind: FolderImportRenameKind::Dir,
            }]
        );
        assert!(leftover_temps(&dest_self).is_empty());
    }

    #[test]
    fn dropped_duplicate_top_dirs_are_batched_and_never_merged_together() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("d1/dup/a.md", b"A");
        src.write("d2/dup/b.md", b"B");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let (summary, _) = run_dropped(
            &dest,
            &[src.join("d1/dup"), src.join("d2/dup")],
            vec![],
            &limits(),
            &cancel,
        );
        assert_eq!(summary.entries_total, 2);
        assert_eq!(summary.created_dir_count, 2);
        assert_eq!(summary.merged_dir_count, 0);
        assert_eq!(summary.renamed_dir_count, 1);
        assert_eq!(summary.imported_count, 2);
        assert_eq!(summary.renamed_count, 0);
        assert_eq!(fs::read(dest.join("dup/a.md")).unwrap(), b"A");
        assert_eq!(fs::read(dest.join("dup (2)/b.md")).unwrap(), b"B");
        assert_eq!(
            summary.renamed,
            vec![FolderImportRename {
                rel_path: "dup (2)".to_string(),
                original_name: "dup".to_string(),
                final_name: "dup (2)".to_string(),
                kind: FolderImportRenameKind::Dir,
            }]
        );
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_top_dir_wins_over_same_name_top_file_source() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("d1/shared/d.md", b"dir");
        src.write("files/shared", b"file");
        let shared_dir = src.join("d1/shared");
        let shared_file = src.join("files/shared");
        let cancel = AtomicBool::new(false);

        for (name, order) in [
            ("dir_first", vec![shared_dir.clone(), shared_file.clone()]),
            ("file_first", vec![shared_file.clone(), shared_dir.clone()]),
        ] {
            let dest = dir.join(name);
            fs::create_dir_all(&dest).unwrap();
            let (summary, _) = run_dropped(&dest, &order, vec![], &limits(), &cancel);
            assert_eq!(summary.created_dir_count, 1, "{name}");
            assert_eq!(summary.imported_count, 2, "{name}");
            assert_eq!(summary.renamed_count, 1, "{name}");
            assert_eq!(summary.renamed_dir_count, 0, "{name}");
            assert_eq!(summary.failed_count, 0, "{name}");
            assert_eq!(fs::read(dest.join("shared/d.md")).unwrap(), b"dir");
            assert_eq!(fs::read(dest.join("shared (2)")).unwrap(), b"file");
            assert_eq!(
                summary.renamed,
                vec![FolderImportRename {
                    rel_path: "shared (2)".to_string(),
                    original_name: "shared".to_string(),
                    final_name: "shared (2)".to_string(),
                    kind: FolderImportRenameKind::File,
                }],
                "{name}"
            );
            assert!(leftover_temps(&dest).is_empty(), "{name}");
        }
    }

    #[test]
    fn dropped_top_naming_exhaustion_records_failure_and_continues() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("dup/x.md", b"x");
        src.write("ok/y.md", b"y");
        src.write("p/a.md", b"new");
        let cancel = AtomicBool::new(false);
        let mut small = limits();
        small.max_conflict_index = 1;

        let dest_dir_fail = dir.join("dest_dir_fail");
        fs::create_dir_all(&dest_dir_fail).unwrap();
        fs::write(dest_dir_fail.join("dup"), b"occupied").unwrap();
        let (summary, _) = run_dropped(
            &dest_dir_fail,
            &[src.join("dup"), src.join("ok")],
            vec![],
            &small,
            &cancel,
        );
        assert_eq!(summary.entries_total, 2);
        assert_eq!(summary.created_dir_count, 1);
        assert_eq!(summary.renamed_dir_count, 0);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(summary.failed[0].rel_path, "dup");
        assert_eq!(summary.failed[0].code, ImportFailureCode::NameConflict);
        assert_eq!(summary.failed[0].message, "目标位置同名项目过多，无法自动重命名");
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(dest_dir_fail.join("dup")).unwrap(), b"occupied");
        assert_eq!(fs::read(dest_dir_fail.join("ok/y.md")).unwrap(), b"y");
        assert!(!dest_dir_fail.join("dup (2)").exists());

        let dest_file_fail = dir.join("dest_file_fail");
        fs::create_dir_all(&dest_file_fail).unwrap();
        fs::write(dest_file_fail.join("a.md"), b"old").unwrap();
        let (summary, _) = run_dropped(
            &dest_file_fail,
            &[src.join("p/a.md")],
            vec![],
            &small,
            &cancel,
        );
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed[0].rel_path, "a.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::NameConflict);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(dest_file_fail.join("a.md")).unwrap(), b"old");
        assert!(!dest_file_fail.join("a (2).md").exists());
        assert!(leftover_temps(&dest_file_fail).is_empty());
    }

    #[test]
    fn dropped_top_explicit_hidden_and_ignored_entries_are_imported() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("explicit/keep.md", b"keep");
        src.write("explicit/.secret.md", b"secret");
        src.write("explicit/.hidden/inner.md", b"inner");
        src.write("explicit/.gitignore", b"ignored.md\nignored_dir/\n");
        src.write("explicit/ignored.md", b"ignored");
        src.write("explicit/ignored_dir/x.md", b"ignored");
        src.write("explicit/node_modules/pkg/index.js", b"js");
        src.write("explicit/dist/bundle.js", b"bundle");
        src.write("explicit/large.bin", b"12345678901");
        src.mkdir("explicit/empty");
        src.write(".obsidian/workspace.json", b"{}");
        src.write(".dot.md", b"dot");
        src.write("node_modules/pkg/index.js", b"topjs");
        src.write("top_large.bin", b"12345678901");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let mut bounded = limits();
        bounded.max_file_bytes = 10;
        let sources = vec![
            src.join("explicit"),
            src.join(".obsidian"),
            src.join(".dot.md"),
            src.join("node_modules"),
            src.join("top_large.bin"),
        ];
        let (summary, _) = run_dropped(&dest, &sources, vec![], &bounded, &cancel);

        assert_eq!(summary.entries_total, 5);
        assert_eq!(summary.imported_count, 4);
        assert_eq!(summary.created_dir_count, 5);
        assert_eq!(summary.merged_dir_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.skipped_count, 9);
        assert_eq!(summary.bytes_copied, 14);
        assert_eq!(summary.not_processed_count, 0);

        assert_eq!(fs::read(dest.join("explicit/keep.md")).unwrap(), b"keep");
        assert!(dest.join("explicit/empty").is_dir());
        assert_eq!(fs::read(dest.join(".obsidian/workspace.json")).unwrap(), b"{}");
        assert_eq!(fs::read(dest.join(".dot.md")).unwrap(), b"dot");
        assert_eq!(
            fs::read(dest.join("node_modules/pkg/index.js")).unwrap(),
            b"topjs"
        );
        assert!(!dest.join("explicit/.secret.md").exists());
        assert!(!dest.join("explicit/.hidden").exists());
        assert!(!dest.join("explicit/ignored.md").exists());
        assert!(!dest.join("explicit/node_modules").exists());
        assert!(!dest.join("explicit/dist").exists());
        assert!(!dest.join("top_large.bin").exists());

        let skipped = skipped_tuples(&summary);
        for expected in [
            ("explicit/.gitignore".to_string(), ImportSkipReason::Hidden, false),
            ("explicit/.secret.md".to_string(), ImportSkipReason::Hidden, false),
            ("explicit/.hidden".to_string(), ImportSkipReason::Hidden, true),
            ("explicit/ignored.md".to_string(), ImportSkipReason::Ignored, false),
            ("explicit/ignored_dir".to_string(), ImportSkipReason::Ignored, true),
            ("explicit/node_modules".to_string(), ImportSkipReason::Ignored, true),
            ("explicit/dist".to_string(), ImportSkipReason::Ignored, true),
            ("explicit/large.bin".to_string(), ImportSkipReason::TooLarge, false),
            ("top_large.bin".to_string(), ImportSkipReason::TooLarge, false),
        ] {
            assert!(skipped.contains(&expected), "missing {expected:?} in {skipped:?}");
        }
        assert!(!summary.skipped_truncated);
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_nested_symlink_too_deep_and_unreadable_are_skipped() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("root/real.md", b"real");
        src.write("root/deep1/deep2/deep3/note.md", b"deep");
        let real = src.join("root/real.md");
        let link = src.join("root/link.md");
        let has_link = try_create_file_symlink(&link, &real);
        let non_utf8 = non_utf8_entry_name();
        let has_non_utf8 = if fs::write(src.join("root").join(&non_utf8), b"x").is_ok() {
            true
        } else {
            eprintln!("skipping non-UTF-8 dropped entry assertion: filesystem rejected the name");
            false
        };
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let mut bounded = limits();
        bounded.max_depth = 2;
        let (summary, _) = run_dropped(
            &dest,
            &[src.join("root")],
            vec![],
            &bounded,
            &cancel,
        );

        assert_eq!(summary.entries_total, 1);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.created_dir_count, 3);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(dest.join("root/real.md")).unwrap(), b"real");
        assert!(dest.join("root/deep1/deep2").is_dir());
        assert!(!dest.join("root/link.md").exists());
        assert!(!dest.join("root/deep1/deep2/deep3").exists());
        let skipped = skipped_tuples(&summary);
        assert!(skipped.contains(&(
            "root/deep1/deep2/deep3".to_string(),
            ImportSkipReason::TooDeep,
            true
        )));
        if has_link {
            assert!(skipped.contains(&(
                "root/link.md".to_string(),
                ImportSkipReason::Symlink,
                false
            )));
        }
        if has_non_utf8 {
            assert!(
                summary
                    .skipped
                    .iter()
                    .any(|entry| entry.reason == ImportSkipReason::Unreadable && !entry.is_dir),
                "expected an unreadable entry in {:?}",
                summary.skipped
            );
        }
        assert_eq!(summary.skipped_count, summary.skipped.len());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_pre_skipped_entries_are_reported_without_sources() {
        let dir = TestDir::new();
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let pre_skipped = vec![ImportSkippedEntry {
            rel_path: "link.md".to_string(),
            reason: ImportSkipReason::Symlink,
            is_dir: false,
        }];
        let (summary, _) = run_dropped(
            &dest,
            &[],
            pre_skipped.clone(),
            &limits(),
            &cancel,
        );
        assert_eq!(summary.entries_total, 1);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.skipped_count, 1);
        assert_eq!(summary.skipped, pre_skipped);
        assert_eq!(summary.skipped[0].reason, ImportSkipReason::Symlink);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.not_processed_count, 0);
        assert!(fs::read_dir(&dest).unwrap().next().is_none());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_pre_skipped_only_honors_preset_cancel() {
        let dir = TestDir::new();
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(true);
        let pre_skipped = vec![ImportSkippedEntry {
            rel_path: "link.md".to_string(),
            reason: ImportSkipReason::Symlink,
            is_dir: false,
        }];
        let (summary, _) = run_dropped(
            &dest,
            &[],
            pre_skipped.clone(),
            &limits(),
            &cancel,
        );
        assert!(summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.entries_total, 1);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.skipped_count, 1);
        assert_eq!(summary.skipped, pre_skipped);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.not_processed_count, 0);
        assert!(fs::read_dir(&dest).unwrap().next().is_none());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_summary_lists_are_capped_and_flag_truncated() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("s/keep.md", b"keep");
        src.write("s/.h1", b"1");
        src.write("s/.h2", b"2");
        src.write("s/.h3", b"3");
        src.write("p1/same.md", b"one");
        src.write("p2/same.md", b"two");
        src.write("p3/same.md", b"three");
        src.write("p4/same.md", b"four");
        src.write("bad1.md", b"bad1");
        src.write("bad2.md", b"bad2");
        src.write("bad3.md", b"bad3");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let mut bounded = limits();
        bounded.max_list_entries = 2;
        let sources = vec![
            src.join("s"),
            src.join("p1/same.md"),
            src.join("p2/same.md"),
            src.join("p3/same.md"),
            src.join("p4/same.md"),
            src.join("bad1.md"),
            src.join("bad2.md"),
            src.join("bad3.md"),
        ];
        let ops = FailOpenPrefixOps {
            prefix: "bad".to_string(),
        };
        let (summary, _) = run_dropped_with_ops(
            &dest,
            &sources,
            vec![],
            "job-cap",
            &bounded,
            &cancel,
            &ops,
        );

        assert_eq!(summary.entries_total, 8);
        assert_eq!(summary.imported_count, 5);
        assert_eq!(summary.created_dir_count, 1);
        assert_eq!(summary.bytes_copied, 19);
        assert_eq!(summary.not_processed_count, 0);

        assert_eq!(summary.skipped_count, 3);
        assert_eq!(summary.skipped.len(), 2);
        assert!(summary.skipped_truncated);
        assert_eq!(
            summary
                .skipped
                .iter()
                .map(|entry| entry.rel_path.as_str())
                .collect::<Vec<_>>(),
            vec!["s/.h1", "s/.h2"]
        );

        assert_eq!(summary.failed_count, 3);
        assert_eq!(summary.failed.len(), 2);
        assert!(summary.failed_truncated);
        assert_eq!(summary.failed[0].rel_path, "bad1.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::IoError);
        assert_eq!(summary.failed[1].rel_path, "bad2.md");

        assert_eq!(summary.renamed_count, 3);
        assert_eq!(summary.renamed.len(), 2);
        assert!(summary.renamed_truncated);
        assert_eq!(summary.renamed[0].final_name, "same (2).md");
        assert_eq!(summary.renamed[0].rel_path, "same (2).md");
        assert_eq!(summary.renamed[0].original_name, "same.md");
        assert_eq!(summary.renamed[0].kind, FolderImportRenameKind::File);
        assert_eq!(summary.renamed[1].final_name, "same (3).md");
        assert_eq!(summary.renamed[1].rel_path, "same (3).md");

        assert_eq!(fs::read(dest.join("s/keep.md")).unwrap(), b"keep");
        assert_eq!(fs::read(dest.join("same.md")).unwrap(), b"one");
        assert_eq!(fs::read(dest.join("same (2).md")).unwrap(), b"two");
        assert_eq!(fs::read(dest.join("same (3).md")).unwrap(), b"three");
        assert_eq!(fs::read(dest.join("same (4).md")).unwrap(), b"four");
        assert!(!dest.join("bad1.md").exists());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_nested_file_and_dir_rename_entries_use_final_rel_path() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("merge/note.md", b"new");
        src.write("merge/sub/inner.md", b"inner");
        let dest = dir.join("dest");
        fs::create_dir_all(dest.join("merge")).unwrap();
        fs::write(dest.join("merge/note.md"), b"old").unwrap();
        fs::write(dest.join("merge/sub"), b"file occupies dir name").unwrap();
        let cancel = AtomicBool::new(false);
        let (summary, _) = run_dropped(
            &dest,
            &[src.join("merge")],
            vec![],
            &limits(),
            &cancel,
        );
        assert_eq!(summary.entries_total, 1);
        assert_eq!(summary.created_dir_count, 1);
        assert_eq!(summary.merged_dir_count, 1);
        assert_eq!(summary.renamed_dir_count, 1);
        assert_eq!(summary.imported_count, 2);
        assert_eq!(summary.renamed_count, 1);
        assert_eq!(summary.bytes_copied, 8);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(
            summary.renamed,
            vec![
                FolderImportRename {
                    rel_path: "merge/sub (2)".to_string(),
                    original_name: "sub".to_string(),
                    final_name: "sub (2)".to_string(),
                    kind: FolderImportRenameKind::Dir,
                },
                FolderImportRename {
                    rel_path: "merge/note (2).md".to_string(),
                    original_name: "note.md".to_string(),
                    final_name: "note (2).md".to_string(),
                    kind: FolderImportRenameKind::File,
                },
            ]
        );
        assert_eq!(fs::read(dest.join("merge/note.md")).unwrap(), b"old");
        assert_eq!(fs::read(dest.join("merge/note (2).md")).unwrap(), b"new");
        assert_eq!(fs::read(dest.join("merge/sub")).unwrap(), b"file occupies dir name");
        assert_eq!(
            fs::read(dest.join("merge/sub (2)/inner.md")).unwrap(),
            b"inner"
        );
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_relation_empty_missing_and_target_validation() {
        let dir = TestDir::new();
        let root = dir.join("root");
        fs::create_dir_all(root.join("inner")).unwrap();
        fs::write(root.join("a.md"), b"a").unwrap();
        let good = dir.join("good");
        fs::create_dir_all(&good).unwrap();
        fs::write(good.join("g.md"), b"g").unwrap();
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let dest_file = dir.join("target_file.txt");
        fs::write(&dest_file, b"not a dir").unwrap();
        let cancel = AtomicBool::new(false);
        let ops = LinkPublishOps;

        let message = drop_import_err(import_dropped_paths_with_ops(
            &dest,
            &[],
            vec![],
            "job-empty",
            &limits(),
            &cancel,
            &mut |_| {},
            &ops,
        ));
        assert_eq!(message, DROP_IMPORT_ERR_NO_SOURCES);
        assert!(fs::read_dir(&dest).unwrap().next().is_none());

        let missing_dest = dir.join("missing_dest");
        let message = drop_import_err(import_dropped_paths_with_ops(
            &missing_dest,
            std::slice::from_ref(&good),
            vec![],
            "job-missing-dest",
            &limits(),
            &cancel,
            &mut |_| {},
            &ops,
        ));
        assert!(
            message.starts_with("目标文件夹不存在或不是文件夹："),
            "got {message}"
        );

        let message = drop_import_err(import_dropped_paths_with_ops(
            &dest_file,
            std::slice::from_ref(&good),
            vec![],
            "job-file-dest",
            &limits(),
            &cancel,
            &mut |_| {},
            &ops,
        ));
        assert!(
            message.starts_with("目标文件夹不存在或不是文件夹："),
            "got {message}"
        );
        assert_eq!(fs::read(&dest_file).unwrap(), b"not a dir");

        let missing_source = dir.join("missing_source");
        let message = drop_import_err(import_dropped_paths_with_ops(
            &dest,
            &[missing_source],
            vec![],
            "job-missing-source",
            &limits(),
            &cancel,
            &mut |_| {},
            &ops,
        ));
        assert_eq!(message, "来源不存在或已被移动：missing_source");
        assert!(fs::read_dir(&dest).unwrap().next().is_none());

        let message = drop_import_err(import_dropped_paths_with_ops(
            &root,
            std::slice::from_ref(&root),
            vec![],
            "job-self",
            &limits(),
            &cancel,
            &mut |_| {},
            &ops,
        ));
        assert_eq!(message, DROP_IMPORT_ERR_SELF_DIR);

        let message = drop_import_err(import_dropped_paths_with_ops(
            &root.join("inner"),
            std::slice::from_ref(&root),
            vec![],
            "job-inside",
            &limits(),
            &cancel,
            &mut |_| {},
            &ops,
        ));
        assert_eq!(message, DROP_IMPORT_ERR_TARGET_INSIDE_SOURCE);
        assert!(fs::read_dir(root.join("inner")).unwrap().next().is_none());

        let message = drop_import_err(import_dropped_paths_with_ops(
            &root.join("inner"),
            &[good.clone(), root.clone()],
            vec![],
            "job-mixed",
            &limits(),
            &cancel,
            &mut |_| {},
            &ops,
        ));
        assert_eq!(message, DROP_IMPORT_ERR_TARGET_INSIDE_SOURCE);
        assert!(fs::read_dir(root.join("inner")).unwrap().next().is_none());
        assert!(!root.join("inner/good").exists());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_cancel_during_scan_returns_partial_summary_without_copying() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("a.md", b"a");
        src.write("b.md", b"b");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| {
                if payload.phase == ImportProgressPhase::Scanning
                    && payload.current_rel_path.as_deref() == Some("a.md")
                {
                    cancel.store(true, Ordering::SeqCst);
                }
                events.push(payload);
            };
            import_dropped_paths_with_ops(
                &dest,
                &[src.join("a.md"), src.join("b.md")],
                vec![],
                "job-drop-scan-cancel",
                &limits(),
                &cancel,
                &mut progress,
                &LinkPublishOps,
            )
            .unwrap()
        };
        assert!(summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.entries_total, 2);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.not_processed_count, 1);
        assert!(fs::read_dir(&dest).unwrap().next().is_none());
        assert!(events.iter().all(|event| event.phase == ImportProgressPhase::Scanning));
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_cancel_before_copying_halts_directory_loop() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("dir/sub/inner.md", b"inner");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| {
                if payload.phase == ImportProgressPhase::Copying
                    && payload.processed == 0
                    && payload.current_rel_path.is_none()
                {
                    cancel.store(true, Ordering::SeqCst);
                }
                events.push(payload);
            };
            import_dropped_paths_with_ops(
                &dest,
                &[src.join("dir")],
                vec![],
                "job-drop-dir-cancel",
                &limits(),
                &cancel,
                &mut progress,
                &LinkPublishOps,
            )
            .unwrap()
        };
        assert!(summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.entries_total, 1);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.not_processed_count, 1);
        assert!(events
            .iter()
            .any(|event| event.phase == ImportProgressPhase::Copying));
        assert!(fs::read_dir(&dest).unwrap().next().is_none());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_cancel_mid_copy_cleans_temp_and_preserves_completed() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("a_small.md", b"small");
        src.write("b_large.bin", &vec![7u8; 200 * 1024]);
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| {
                if payload.phase == ImportProgressPhase::Copying
                    && payload.current_rel_path.as_deref() == Some("b_large.bin")
                    && payload.bytes_done > 0
                {
                    cancel.store(true, Ordering::SeqCst);
                }
                events.push(payload);
            };
            import_dropped_paths_with_ops(
                &dest,
                &[src.join("a_small.md"), src.join("b_large.bin")],
                vec![],
                "job-drop-copy-cancel",
                &limits(),
                &cancel,
                &mut progress,
                &LinkPublishOps,
            )
            .unwrap()
        };
        assert!(summary.cancelled);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 5);
        assert_eq!(summary.not_processed_count, 1);
        assert_eq!(fs::read(dest.join("a_small.md")).unwrap(), b"small");
        assert!(!dest.join("b_large.bin").exists());
        assert!(leftover_temps(&dest).is_empty());
        let last = events.last().unwrap();
        assert_eq!(last.phase, ImportProgressPhase::Copying);
        assert_eq!(last.processed, 1);
        assert_eq!(last.total, 2);
        assert!(last.current_rel_path.is_none());
    }

    #[test]
    fn dropped_disk_full_aborts_batch_in_link_and_fallback() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("a.md", b"aaaa");
        src.write("b.md", b"bbbb");
        src.write("single.md", b"single");
        let cancel = AtomicBool::new(false);

        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let ops = DiskFullSecondWriteOps {
            writes: std::cell::Cell::new(0),
        };
        let (summary, _) = run_dropped_with_ops(
            &dest,
            &[src.join("a.md"), src.join("b.md")],
            vec![],
            "job-drop-disk-full",
            &limits(),
            &cancel,
            &ops,
        );
        assert!(!summary.cancelled);
        assert_eq!(summary.aborted_reason, Some(ImportAbortReason::DiskFull));
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 4);
        assert_eq!(summary.not_processed_count, 1);
        assert_eq!(fs::read(dest.join("a.md")).unwrap(), b"aaaa");
        assert!(!dest.join("b.md").exists());
        assert!(leftover_temps(&dest).is_empty());

        let dest_fallback = dir.join("dest_fallback");
        fs::create_dir_all(&dest_fallback).unwrap();
        let fallback_ops = FallbackErrorOps {
            raw: disk_full_raw_os_error(),
        };
        let (summary, _) = run_dropped_with_ops(
            &dest_fallback,
            &[src.join("single.md")],
            vec![],
            "job-drop-fallback-disk-full",
            &limits(),
            &cancel,
            &fallback_ops,
        );
        assert!(!summary.cancelled);
        assert_eq!(summary.aborted_reason, Some(ImportAbortReason::DiskFull));
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 0);
        assert_eq!(summary.not_processed_count, 1);
        assert!(fs::read_dir(&dest_fallback).unwrap().next().is_none());
        assert!(leftover_temps(&dest_fallback).is_empty());
    }

    #[test]
    fn dropped_fallback_publish_never_overwrites_and_records_rename() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("a.md", b"new");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("a.md"), b"existing").unwrap();
        let cancel = AtomicBool::new(false);
        let (summary, _) = run_dropped_with_ops(
            &dest,
            &[src.join("a.md")],
            vec![],
            "job-drop-fallback",
            &limits(),
            &cancel,
            &UnsupportedOps,
        );
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.renamed_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 3);
        assert_eq!(fs::read(dest.join("a.md")).unwrap(), b"existing");
        assert_eq!(fs::read(dest.join("a (2).md")).unwrap(), b"new");
        assert_eq!(
            summary.renamed,
            vec![FolderImportRename {
                rel_path: "a (2).md".to_string(),
                original_name: "a.md".to_string(),
                final_name: "a (2).md".to_string(),
                kind: FolderImportRenameKind::File,
            }]
        );
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_publish_race_retries_without_overwriting() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("a.md", b"source");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = AlreadyExistsRaceOps {
            raced: std::cell::Cell::new(false),
        };
        let (summary, _) = run_dropped_with_ops(
            &dest,
            &[src.join("a.md")],
            vec![],
            "job-drop-race",
            &limits(),
            &cancel,
            &ops,
        );
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.renamed_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(fs::read(dest.join("a.md")).unwrap(), b"racer");
        assert_eq!(fs::read(dest.join("a (2).md")).unwrap(), b"source");
        assert_eq!(summary.renamed.len(), 1);
        assert_eq!(summary.renamed[0].rel_path, "a (2).md");
        assert_eq!(summary.renamed[0].final_name, "a (2).md");
        assert_eq!(summary.renamed[0].kind, FolderImportRenameKind::File);
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_source_deleted_mid_run_fails_single_file() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("a.md", b"a");
        src.write("b.md", b"b");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = DeleteOtherOps {
            other: src.join("b.md"),
            done: std::cell::Cell::new(false),
        };
        let (summary, _) = run_dropped_with_ops(
            &dest,
            &[src.join("a.md"), src.join("b.md")],
            vec![],
            "job-drop-source-changed",
            &limits(),
            &cancel,
            &ops,
        );
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(summary.failed[0].rel_path, "b.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::SourceChanged);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(dest.join("a.md")).unwrap(), b"a");
        assert!(!dest.join("b.md").exists());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_parent_replaced_by_link_is_rejected_without_writing_outside() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("drop/sub/x.md", b"x");
        let dest = dir.join("dest");
        let outside = dir.join("outside");
        fs::create_dir_all(&dest).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = ReplaceParentOnLinkOps {
            outside: outside.clone(),
            linked: std::cell::Cell::new(false),
        };
        let (summary, _) = run_dropped_with_ops(
            &dest,
            &[src.join("drop")],
            vec![],
            "job-drop-parent-swap",
            &limits(),
            &cancel,
            &ops,
        );
        if !ops.linked.get() {
            eprintln!("skipping dropped parent replacement assertions: directory link unavailable");
            return;
        }
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed[0].rel_path, "drop/sub/x.md");
        assert_eq!(summary.failed[0].code, ImportFailureCode::TargetUnsafe);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        assert!(!outside.join("x.md").exists());
    }

    #[test]
    fn scan_dropped_entries_public_on_visit_missing_and_symlink_top() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("a/note.md", b"n");
        src.write("a/.hidden.md", b"h");
        src.write("b.md", b"b");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let link = src.join("top-link.md");
        let has_link = try_create_file_symlink(&link, &src.join("b.md"));
        let mut sources = vec![
            src.join("a"),
            src.join("b.md"),
            src.join("missing.md"),
            src.join("a"),
        ];
        if has_link {
            sources.push(link);
        }
        let cancel = AtomicBool::new(false);
        let mut visits: Vec<(usize, Option<String>)> = Vec::new();
        let mut on_visit = |visited: usize, rel: Option<&str>| {
            visits.push((visited, rel.map(str::to_owned)));
        };
        let plan = scan_dropped_entries(&dest, &sources, &limits(), &cancel, &mut on_visit);

        assert_eq!(plan.kind, ImportKind::Markdown);
        assert!(!plan.cancelled);
        assert!(!plan.skipped_truncated);
        assert_eq!(plan.entries_total, if has_link { 4 } else { 3 });
        assert_eq!(plan.items_visited, visits.len());
        assert_eq!(plan.items_visited, visits.last().unwrap().0);
        assert_eq!(plan.items_visited, if has_link { 6 } else { 5 });
        assert_eq!(visits[0], (1, Some("a".to_string())));
        assert_eq!(visits[1], (2, Some("a/.hidden.md".to_string())));
        assert_eq!(visits[2], (3, Some("a/note.md".to_string())));
        assert_eq!(visits[3], (4, Some("b.md".to_string())));
        assert_eq!(visits[4], (5, Some("missing.md".to_string())));
        if has_link {
            assert_eq!(visits[5], (6, Some("top-link.md".to_string())));
        }
        let dir_paths: Vec<&str> = plan.dirs.iter().map(|d| d.rel_path.as_str()).collect();
        assert_eq!(dir_paths, vec!["a"]);
        let file_paths: Vec<&str> = plan.files.iter().map(|f| f.rel_path.as_str()).collect();
        assert_eq!(file_paths, vec!["a/note.md", "b.md"]);
        let skipped: Vec<(String, ImportSkipReason, bool)> = plan
            .skipped
            .iter()
            .map(|entry| (entry.rel_path.clone(), entry.reason, entry.is_dir))
            .collect();
        assert!(skipped.contains(&(
            "missing.md".to_string(),
            ImportSkipReason::Unreadable,
            false
        )));
        assert!(skipped.contains(&(
            "a/.hidden.md".to_string(),
            ImportSkipReason::Hidden,
            false
        )));
        if has_link {
            assert!(skipped.contains(&(
                "top-link.md".to_string(),
                ImportSkipReason::Symlink,
                false
            )));
        }
        assert_eq!(
            plan.skipped_total,
            if has_link { 3 } else { 2 },
            "skipped: {skipped:?}"
        );
    }

    #[test]
    fn dropped_empty_dir_invalid_name_records_single_directory_failure() {
        let dir = TestDir::new();
        let target = dir.join("target");
        fs::create_dir_all(&target).unwrap();
        let plan = exec_plan(
            vec![
                PlanDir {
                    rel_path: "bad:name".into(),
                    depth: 0,
                    safe: false,
                },
                PlanDir {
                    rel_path: "bad:name/inner".into(),
                    depth: 1,
                    safe: false,
                },
            ],
            Vec::new(),
        );
        let summary =
            run_dropped_plan_with_ops(&target, plan, MAX_FAILED_LIST, &LinkPublishOps);

        assert_eq!(summary.entries_total, 1);
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(summary.failed[0].rel_path, "bad:name");
        assert_eq!(summary.failed[0].code, ImportFailureCode::InvalidName);
        assert_eq!(summary.failed[0].message, "文件名不合法");
        assert!(!summary.failed_truncated);
        assert_eq!(summary.not_processed_count, 0);
        assert!(fs::read_dir(&target).unwrap().next().is_none());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn dropped_invalid_name_dir_keeps_existing_file_invalid_name_path() {
        let dir = TestDir::new();
        let target = dir.join("target");
        fs::create_dir_all(&target).unwrap();
        let plan = exec_plan(
            vec![PlanDir {
                rel_path: "bad:name".into(),
                depth: 0,
                safe: false,
            }],
            vec![PlanFile {
                rel_path: "bad:name/note.md".into(),
                size: 4,
                safe: false,
            }],
        );
        let summary =
            run_dropped_plan_with_ops(&target, plan, MAX_FAILED_LIST, &LinkPublishOps);

        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 2);
        assert_eq!(summary.failed.len(), 2);
        assert_eq!(summary.failed[0].rel_path, "bad:name");
        assert_eq!(summary.failed[0].code, ImportFailureCode::InvalidName);
        assert_eq!(summary.failed[1].rel_path, "bad:name/note.md");
        assert_eq!(summary.failed[1].code, ImportFailureCode::InvalidName);
        assert_eq!(summary.failed[1].message, "文件名不合法");
        assert_eq!(summary.not_processed_count, 0);
        assert!(fs::read_dir(&target).unwrap().next().is_none());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn dropped_empty_dir_failures_respect_failed_list_cap() {
        let dir = TestDir::new();
        let target = dir.join("target");
        fs::create_dir_all(&target).unwrap();
        let plan = exec_plan(
            vec![
                PlanDir {
                    rel_path: "bad:1".into(),
                    depth: 0,
                    safe: false,
                },
                PlanDir {
                    rel_path: "bad:2".into(),
                    depth: 0,
                    safe: false,
                },
                PlanDir {
                    rel_path: "bad:3".into(),
                    depth: 0,
                    safe: false,
                },
            ],
            Vec::new(),
        );
        let summary = run_dropped_plan_with_ops(&target, plan, 2, &LinkPublishOps);

        assert_eq!(summary.failed_count, 3);
        assert_eq!(summary.failed.len(), 2);
        assert!(summary.failed_truncated);
        assert_eq!(summary.failed[0].rel_path, "bad:1");
        assert_eq!(summary.failed[1].rel_path, "bad:2");
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.not_processed_count, 0);
        assert!(fs::read_dir(&target).unwrap().next().is_none());
    }

    #[cfg(windows)]
    #[test]
    fn dropped_empty_dir_path_too_long_records_directory_failure() {
        let dir = TestDir::new();
        let target = dir.join("target");
        fs::create_dir_all(&target).unwrap();
        let long_dir = "d".repeat(200);
        let plan = exec_plan(
            vec![PlanDir {
                rel_path: long_dir.clone(),
                depth: 1,
                safe: true,
            }],
            Vec::new(),
        );
        let summary =
            run_dropped_plan_with_ops(&target, plan, MAX_FAILED_LIST, &LinkPublishOps);

        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(summary.failed[0].rel_path, long_dir);
        assert_eq!(summary.failed[0].code, ImportFailureCode::PathTooLong);
        assert_eq!(summary.failed[0].message, "目标路径过长");
        assert!(!summary.failed_truncated);
        assert_eq!(summary.not_processed_count, 0);
        assert!(fs::read_dir(&target).unwrap().next().is_none());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn dropped_empty_dir_rename_exhaustion_records_directory_failure() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.mkdir("merge/emptybad/deeper");
        src.write("merge/keep.md", b"keep");
        let dest = dir.join("dest");
        fs::create_dir_all(dest.join("merge")).unwrap();
        fs::write(dest.join("merge/emptybad"), b"occupied").unwrap();
        let cancel = AtomicBool::new(false);
        let mut small = limits();
        small.max_conflict_index = 1;

        let (summary, _) = run_dropped(
            &dest,
            &[src.join("merge")],
            vec![],
            &small,
            &cancel,
        );

        assert_eq!(summary.entries_total, 1);
        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.merged_dir_count, 1);
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 1);
        assert_eq!(summary.failed.len(), 1);
        assert_eq!(summary.failed[0].rel_path, "merge/emptybad");
        assert_eq!(summary.failed[0].code, ImportFailureCode::NameConflict);
        assert_eq!(
            summary.failed[0].message,
            "目标位置同名项目过多，无法自动重命名"
        );
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(dest.join("merge/emptybad")).unwrap(), b"occupied");
        assert!(!dest.join("merge/emptybad (2)").exists());
        assert!(!dest.join("merge/emptybad/deeper").exists());
        assert_eq!(fs::read(dest.join("merge/keep.md")).unwrap(), b"keep");
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_nested_dir_failure_records_directory_and_subtree_files() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("merge/fullbad/note.md", b"note");
        let dest = dir.join("dest");
        fs::create_dir_all(dest.join("merge")).unwrap();
        fs::write(dest.join("merge/fullbad"), b"occupied").unwrap();
        let cancel = AtomicBool::new(false);
        let mut small = limits();
        small.max_conflict_index = 1;

        let (summary, _) = run_dropped(
            &dest,
            &[src.join("merge")],
            vec![],
            &small,
            &cancel,
        );

        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.merged_dir_count, 1);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 2);
        assert_eq!(summary.failed.len(), 2);
        assert_eq!(summary.failed[0].rel_path, "merge/fullbad");
        assert_eq!(summary.failed[0].code, ImportFailureCode::NameConflict);
        assert_eq!(summary.failed[1].rel_path, "merge/fullbad/note.md");
        assert_eq!(summary.failed[1].code, ImportFailureCode::NameConflict);
        assert_eq!(
            summary.failed[1].message,
            "目标位置同名项目过多，无法自动重命名"
        );
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(dest.join("merge/fullbad")).unwrap(), b"occupied");
        assert!(!dest.join("merge/fullbad/note.md").exists());
        assert!(!dest.join("merge/fullbad (2)").exists());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn dropped_renamed_dir_parent_unsafe_records_directory_failure() {
        let dir = TestDir::new();
        let target = dir.join("target");
        let outside = dir.join("outside");
        fs::create_dir_all(target.join("parent")).unwrap();
        fs::write(target.join("parent/sub"), b"occupies").unwrap();
        fs::create_dir_all(&outside).unwrap();
        let ops = ReplaceParentBeforeRenamedDirOps {
            outside: outside.clone(),
            linked: std::cell::Cell::new(false),
        };
        let plan = exec_plan(
            vec![
                PlanDir {
                    rel_path: "parent".into(),
                    depth: 0,
                    safe: true,
                },
                PlanDir {
                    rel_path: "parent/sub".into(),
                    depth: 1,
                    safe: true,
                },
                PlanDir {
                    rel_path: "parent/sub/deeper".into(),
                    depth: 2,
                    safe: true,
                },
            ],
            vec![PlanFile {
                rel_path: "parent/sub/x.md".into(),
                size: 1,
                safe: true,
            }],
        );
        let summary = run_dropped_plan_with_ops(&target, plan, MAX_FAILED_LIST, &ops);
        if !ops.linked.get() {
            eprintln!(
                "skipping dropped renamed-dir parent replacement assertions: directory link unavailable"
            );
            return;
        }

        assert_eq!(summary.created_dir_count, 0);
        assert_eq!(summary.merged_dir_count, 1);
        assert_eq!(summary.imported_count, 0);
        assert_eq!(summary.failed_count, 2);
        assert_eq!(summary.failed.len(), 2);
        assert_eq!(summary.failed[0].rel_path, "parent/sub");
        assert_eq!(summary.failed[0].code, ImportFailureCode::TargetUnsafe);
        assert_eq!(summary.failed[1].rel_path, "parent/sub/x.md");
        assert_eq!(summary.failed[1].code, ImportFailureCode::TargetUnsafe);
        assert_eq!(summary.not_processed_count, 0);
        assert!(fs::read_dir(&outside).unwrap().next().is_none());
        assert!(leftover_temps(&target).is_empty());
    }

    #[test]
    fn dropped_single_source_matches_legacy_import_for_nested_tree() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("source"),
        };
        src.write("note.md", b"note");
        src.write("sub/doc.md", b"doc");
        src.mkdir("empty");
        src.write(".secret.md", b"secret");
        src.write("node_modules/pkg/index.js", b"js");
        src.write("conflict/note.md", b"new");
        src.write(".gitignore", b"ignored.md\n");
        src.write("ignored.md", b"ignored");

        let legacy_target = dir.join("legacy");
        fs::create_dir_all(legacy_target.join("conflict")).unwrap();
        fs::write(legacy_target.join("conflict/note.md"), b"old").unwrap();
        let drop_dest = dir.join("drop");
        fs::create_dir_all(drop_dest.join("source/conflict")).unwrap();
        fs::write(drop_dest.join("source/conflict/note.md"), b"old").unwrap();
        let cancel = AtomicBool::new(false);

        let (legacy, _) = run_import(&src.path, &legacy_target, false, &limits(), &cancel);
        let (drop, _) = run_dropped(
            &drop_dest,
            std::slice::from_ref(&src.path),
            vec![],
            &limits(),
            &cancel,
        );

        assert_eq!(legacy.kind, ImportKind::Markdown);
        assert_eq!(drop.imported_count, legacy.imported_count);
        assert_eq!(drop.renamed_count, legacy.renamed_count);
        assert_eq!(drop.renamed_dir_count, legacy.renamed_dir_count);
        assert_eq!(drop.created_dir_count, legacy.created_dir_count);
        assert_eq!(drop.merged_dir_count, legacy.merged_dir_count + 1);
        assert_eq!(drop.skipped_count, legacy.skipped_count);
        assert_eq!(drop.failed_count, legacy.failed_count);
        assert_eq!(drop.bytes_copied, legacy.bytes_copied);
        assert_eq!(drop.not_processed_count, legacy.not_processed_count);
        assert_eq!(drop.imported_count, 3);
        assert_eq!(drop.renamed_count, 1);
        assert_eq!(drop.bytes_copied, 10);

        let legacy_skipped: Vec<(String, ImportSkipReason, bool)> = legacy
            .skipped
            .iter()
            .map(|entry| (entry.rel_path.clone(), entry.reason, entry.is_dir))
            .collect();
        let drop_skipped: Vec<(String, ImportSkipReason, bool)> = drop
            .skipped
            .iter()
            .map(|entry| {
                (
                    entry
                        .rel_path
                        .strip_prefix("source/")
                        .unwrap_or(&entry.rel_path)
                        .to_string(),
                    entry.reason,
                    entry.is_dir,
                )
            })
            .collect();
        assert_eq!(drop_skipped, legacy_skipped);

        let drop_root = drop_dest.join("source");
        for rel in ["note.md", "sub/doc.md", "conflict/note.md"] {
            assert_eq!(
                fs::read(legacy_target.join(rel)).unwrap(),
                fs::read(drop_root.join(rel)).unwrap(),
                "{rel}"
            );
        }
        assert_eq!(
            fs::read(legacy_target.join("conflict/note (2).md")).unwrap(),
            fs::read(drop_root.join("conflict/note (2).md")).unwrap()
        );
        assert!(legacy_target.join("empty").is_dir());
        assert!(drop_root.join("empty").is_dir());
        assert!(!drop_root.join(".secret.md").exists());
        assert!(!drop_root.join("ignored.md").exists());
        assert!(!drop_root.join("node_modules").exists());
        assert_eq!(drop.renamed.len(), 1);
        assert_eq!(drop.renamed[0].rel_path, "source/conflict/note (2).md");
        assert_eq!(drop.renamed[0].original_name, "note.md");
        assert_eq!(drop.renamed[0].final_name, "note (2).md");
        assert_eq!(drop.renamed[0].kind, FolderImportRenameKind::File);
        assert!(leftover_temps(&drop_dest).is_empty());
    }

    #[test]
    fn dropped_single_source_matches_legacy_import_for_file_failure() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("source"),
        };
        src.write("good.md", b"good");
        src.write("sub/bad.md", b"bad");
        let legacy_target = dir.join("legacy");
        fs::create_dir_all(&legacy_target).unwrap();
        let drop_dest = dir.join("drop");
        fs::create_dir_all(&drop_dest).unwrap();
        let cancel = AtomicBool::new(false);
        let ops = FailOpenPrefixOps {
            prefix: "bad".to_string(),
        };

        let legacy = {
            let mut progress = |_: ImportProgress| {};
            execute_import_with_ops(
                &src.path,
                &legacy_target,
                "job-legacy-failure",
                false,
                &limits(),
                &cancel,
                &mut progress,
                &ops,
            )
            .unwrap()
        };
        let (drop, _) = run_dropped_with_ops(
            &drop_dest,
            std::slice::from_ref(&src.path),
            vec![],
            "job-drop-failure",
            &limits(),
            &cancel,
            &ops,
        );

        assert_eq!(legacy.failed_count, 1);
        assert_eq!(drop.failed_count, legacy.failed_count);
        assert_eq!(drop.imported_count, legacy.imported_count);
        assert_eq!(drop.renamed_count, legacy.renamed_count);
        assert_eq!(drop.renamed_dir_count, legacy.renamed_dir_count);
        assert_eq!(drop.created_dir_count, legacy.created_dir_count + 1);
        assert_eq!(drop.merged_dir_count, legacy.merged_dir_count);
        assert_eq!(drop.skipped_count, legacy.skipped_count);
        assert_eq!(drop.bytes_copied, legacy.bytes_copied);
        assert_eq!(drop.not_processed_count, legacy.not_processed_count);
        assert_eq!(drop.cancelled, legacy.cancelled);
        assert_eq!(drop.aborted_reason, legacy.aborted_reason);
        assert_eq!(legacy.imported_count, 1);
        assert_eq!(legacy.bytes_copied, 4);
        assert_eq!(legacy.failed[0].rel_path, "sub/bad.md");
        assert_eq!(legacy.failed[0].code, ImportFailureCode::IoError);
        assert_eq!(
            drop.failed[0]
                .rel_path
                .strip_prefix("source/")
                .unwrap_or(&drop.failed[0].rel_path),
            legacy.failed[0].rel_path
        );
        assert_eq!(drop.failed[0].code, legacy.failed[0].code);
        assert_eq!(drop.failed[0].message, legacy.failed[0].message);
        assert_eq!(fs::read(legacy_target.join("good.md")).unwrap(), b"good");
        assert_eq!(
            fs::read(drop_dest.join("source/good.md")).unwrap(),
            b"good"
        );
        assert!(!legacy_target.join("sub/bad.md").exists());
        assert!(!drop_dest.join("source/sub/bad.md").exists());
        assert!(leftover_temps(&legacy_target).is_empty());
        assert!(leftover_temps(&drop_dest).is_empty());
    }

    #[test]
    fn dropped_single_source_matches_legacy_import_for_mid_copy_cancel() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("source"),
        };
        src.write("a.md", b"a");
        src.write("b.md", b"b");
        let legacy_target = dir.join("legacy");
        fs::create_dir_all(&legacy_target).unwrap();
        let drop_dest = dir.join("drop");
        fs::create_dir_all(&drop_dest).unwrap();

        let legacy_cancel = AtomicBool::new(false);
        let legacy = {
            let mut progress = |payload: ImportProgress| {
                if payload.phase == ImportProgressPhase::Copying
                    && payload.processed == 1
                    && payload
                        .current_rel_path
                        .as_deref()
                        .map(|rel| rel.ends_with("a.md"))
                        .unwrap_or(false)
                {
                    legacy_cancel.store(true, Ordering::SeqCst);
                }
            };
            execute_import_with_ops(
                &src.path,
                &legacy_target,
                "job-legacy-cancel",
                false,
                &limits(),
                &legacy_cancel,
                &mut progress,
                &LinkPublishOps,
            )
            .unwrap()
        };
        let drop_cancel = AtomicBool::new(false);
        let drop = {
            let mut progress = |payload: ImportProgress| {
                if payload.phase == ImportProgressPhase::Copying
                    && payload.processed == 1
                    && payload
                        .current_rel_path
                        .as_deref()
                        .map(|rel| rel.ends_with("a.md"))
                        .unwrap_or(false)
                {
                    drop_cancel.store(true, Ordering::SeqCst);
                }
            };
            import_dropped_paths_with_ops(
                &drop_dest,
                std::slice::from_ref(&src.path),
                vec![],
                "job-drop-cancel",
                &limits(),
                &drop_cancel,
                &mut progress,
                &LinkPublishOps,
            )
            .unwrap()
        };

        assert!(legacy.cancelled);
        assert!(drop.cancelled);
        assert_eq!(drop.cancelled, legacy.cancelled);
        assert_eq!(drop.aborted_reason, legacy.aborted_reason);
        assert_eq!(drop.imported_count, legacy.imported_count);
        assert_eq!(drop.renamed_count, legacy.renamed_count);
        assert_eq!(drop.renamed_dir_count, legacy.renamed_dir_count);
        assert_eq!(drop.created_dir_count, legacy.created_dir_count + 1);
        assert_eq!(drop.merged_dir_count, legacy.merged_dir_count);
        assert_eq!(drop.skipped_count, legacy.skipped_count);
        assert_eq!(drop.failed_count, legacy.failed_count);
        assert_eq!(drop.bytes_copied, legacy.bytes_copied);
        assert_eq!(drop.not_processed_count, legacy.not_processed_count);
        assert_eq!(legacy.imported_count, 1);
        assert_eq!(legacy.bytes_copied, 1);
        assert_eq!(legacy.not_processed_count, 1);
        assert!(drop.failed.is_empty());
        assert_eq!(fs::read(legacy_target.join("a.md")).unwrap(), b"a");
        assert!(!legacy_target.join("b.md").exists());
        assert_eq!(fs::read(drop_dest.join("source/a.md")).unwrap(), b"a");
        assert!(!drop_dest.join("source/b.md").exists());
        assert!(leftover_temps(&legacy_target).is_empty());
        assert!(leftover_temps(&drop_dest).is_empty());
    }

    #[test]
    fn dropped_single_source_matches_legacy_import_for_disk_full_abort() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("source"),
        };
        src.write("a.md", b"aaaa");
        src.write("b.md", b"bbbb");
        let legacy_target = dir.join("legacy");
        fs::create_dir_all(&legacy_target).unwrap();
        let drop_dest = dir.join("drop");
        fs::create_dir_all(&drop_dest).unwrap();
        let cancel = AtomicBool::new(false);
        let legacy_ops = DiskFullSecondWriteOps {
            writes: std::cell::Cell::new(0),
        };
        let legacy = run_with_ops(
            &src.path,
            &legacy_target,
            false,
            &limits(),
            &cancel,
            &legacy_ops,
        );
        let drop_ops = DiskFullSecondWriteOps {
            writes: std::cell::Cell::new(0),
        };
        let (drop, _) = run_dropped_with_ops(
            &drop_dest,
            std::slice::from_ref(&src.path),
            vec![],
            "job-drop-disk-full-compare",
            &limits(),
            &cancel,
            &drop_ops,
        );

        assert_eq!(legacy.aborted_reason, Some(ImportAbortReason::DiskFull));
        assert_eq!(drop.aborted_reason, legacy.aborted_reason);
        assert_eq!(drop.cancelled, legacy.cancelled);
        assert_eq!(drop.imported_count, legacy.imported_count);
        assert_eq!(drop.renamed_count, legacy.renamed_count);
        assert_eq!(drop.renamed_dir_count, legacy.renamed_dir_count);
        assert_eq!(drop.created_dir_count, legacy.created_dir_count + 1);
        assert_eq!(drop.merged_dir_count, legacy.merged_dir_count);
        assert_eq!(drop.skipped_count, legacy.skipped_count);
        assert_eq!(drop.failed_count, legacy.failed_count);
        assert_eq!(drop.bytes_copied, legacy.bytes_copied);
        assert_eq!(drop.not_processed_count, legacy.not_processed_count);
        assert_eq!(legacy.imported_count, 1);
        assert_eq!(legacy.bytes_copied, 4);
        assert_eq!(legacy.not_processed_count, 1);
        assert_eq!(fs::read(legacy_target.join("a.md")).unwrap(), b"aaaa");
        assert!(!legacy_target.join("b.md").exists());
        assert_eq!(
            fs::read(drop_dest.join("source/a.md")).unwrap(),
            b"aaaa"
        );
        assert!(!drop_dest.join("source/b.md").exists());
        assert!(leftover_temps(&legacy_target).is_empty());
        assert!(leftover_temps(&drop_dest).is_empty());
    }

    #[test]
    fn dropped_cancel_between_files_stops_before_next_file() {
        let dir = TestDir::new();
        let src = TestDir {
            path: dir.join("src"),
        };
        src.write("a.md", b"a");
        src.write("b.md", b"b");
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let summary = {
            let mut progress = |payload: ImportProgress| {
                if payload.phase == ImportProgressPhase::Copying
                    && payload.processed == 1
                    && payload.current_rel_path.as_deref() == Some("a.md")
                {
                    cancel.store(true, Ordering::SeqCst);
                }
                events.push(payload);
            };
            import_dropped_paths_with_ops(
                &dest,
                &[src.join("a.md"), src.join("b.md")],
                vec![],
                "job-drop-between-files",
                &limits(),
                &cancel,
                &mut progress,
                &LinkPublishOps,
            )
            .unwrap()
        };
        assert!(summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.imported_count, 1);
        assert_eq!(summary.failed_count, 0);
        assert_eq!(summary.bytes_copied, 1);
        assert_eq!(summary.not_processed_count, 1);
        assert_eq!(fs::read(dest.join("a.md")).unwrap(), b"a");
        assert!(!dest.join("b.md").exists());
        assert!(!events.is_empty());
        assert!(leftover_temps(&dest).is_empty());
    }

    #[test]
    fn source_resolver_modes_resolve_paths_and_root_keys() {
        let dir = TestDir::new();
        let source = dir.join("src_root");
        fs::create_dir_all(source.join("sub")).unwrap();
        let source_key = path_key(&source);
        let single = SourceResolver::Single {
            source: &source,
            source_key: source_key.clone(),
        };
        for (index, rel) in ["note.md", "sub/a.md", "中文 笔记/x.md"].iter().enumerate() {
            let (path, key) = single.resolve(index, rel).unwrap();
            let expected = source.join(rel);
            assert_eq!(
                path.as_os_str().as_encoded_bytes(),
                expected.as_os_str().as_encoded_bytes(),
                "rel={rel}"
            );
            assert_eq!(key, source_key);
        }
        assert_eq!(single.single_source(), Some(source.as_path()));

        let dir_a = dir.join("a_src");
        let dir_b = dir.join("b_src");
        fs::create_dir_all(dir_a.join("sub")).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        let key_a = path_key(&dir_a);
        let key_b = path_key(&dir_b);
        let mut roots = HashMap::new();
        roots.insert(
            "a".to_string(),
            SourceRoot {
                source_path: dir_a.clone(),
                root_key: key_a.clone(),
            },
        );
        let bindings = vec![
            SourceBinding {
                source_path: dir_b.join("first.md"),
                root_key: key_b.clone(),
            },
            SourceBinding {
                source_path: dir_b.join("second.md"),
                root_key: key_b.clone(),
            },
        ];
        let dropped = SourceResolver::Dropped {
            roots,
            file_bindings: bindings,
        };
        assert_eq!(dropped.single_source(), None);
        let (path, key) = dropped.resolve(99, "a/sub/x.md").unwrap();
        assert_eq!(
            path.as_os_str().as_encoded_bytes(),
            dir_a.join("sub/x.md").as_os_str().as_encoded_bytes()
        );
        assert_eq!(path, dir_a.join("sub").join("x.md"));
        assert_eq!(key, key_a);
        let (path, key) = dropped.resolve(0, "first.md").unwrap();
        assert_eq!(
            path.as_os_str().as_encoded_bytes(),
            dir_b.join("first.md").as_os_str().as_encoded_bytes()
        );
        assert_eq!(key, key_b);
        let (path, key) = dropped.resolve(1, "second.md").unwrap();
        assert_eq!(
            path.as_os_str().as_encoded_bytes(),
            dir_b.join("second.md").as_os_str().as_encoded_bytes()
        );
        assert_eq!(key, key_b);
        assert!(dropped.resolve(2, "first.md").is_none());
        assert!(dropped.resolve(0, "unknown/x.md").is_none());
    }
}
