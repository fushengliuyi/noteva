//! Folder → ZIP export engine: deterministic planning, streaming ZIP writing,
//! cancellation, disk-full accounting and atomic publication.
//!
//! The engine never follows links and never writes anything inside the source
//! folder: entries come from read-only `read_dir` / `symlink_metadata` walks
//! and the archive is streamed into a guarded `.noteva-tmp-<uuid>` next to the
//! user-selected target before the final retrying rename.

use std::cell::{Cell, RefCell};
use std::fs::{self, File};
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipWriter};

use crate::error::AppError;
use crate::fs::atomic::write_zip_temp_publish;
use crate::fs::ignore::IgnoreStack;
use crate::fs::import::{
    is_disk_full_error, link_metadata_is_directory, validate_rel_segments, ProgressThrottle,
    MAX_FAILED_LIST, MAX_IMPORT_DEPTH, MAX_IMPORT_FILE_BYTES, PROGRESS_THROTTLE_MS as
    IMPORT_PROGRESS_THROTTLE_MS,
};
use crate::fs::trash::metadata_is_link;
use crate::security::display_root_path;

pub const MAX_ZIP_FILE_BYTES: u64 = MAX_IMPORT_FILE_BYTES;
pub const MAX_ZIP_DEPTH: usize = MAX_IMPORT_DEPTH;
pub const MAX_ZIP_SKIP_LIST: usize = MAX_FAILED_LIST;
pub const PROGRESS_THROTTLE_MS: u64 = IMPORT_PROGRESS_THROTTLE_MS;
pub const ROOT_NAME_FALLBACK: &str = "exported-folder";
/// Exact user-facing message when the selected target is the source folder or
/// lies inside it (PRD §6.4/§8.3).
pub const FOLDER_ZIP_INSIDE_SOURCE_MESSAGE: &str =
    "不能把 ZIP 保存到正在导出的文件夹内部，请选择其他位置";

/// Already-compressed formats stored without deflating (case-insensitive).
pub const STORED_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "avif", "heic", "bmp", "mp4", "mov", "mkv", "avi",
    "webm", "mp3", "m4a", "flac", "ogg", "opus", "zip", "gz", "7z", "rar", "xz", "bz2", "pdf",
    "docx", "xlsx", "pptx", "epub",
];

/// How many directory items pass between forced scanning progress events.
const SCAN_PROGRESS_ITEM_INTERVAL: usize = 100;
/// Source bytes read between cancellation checks and throttled progress ticks.
const READ_CHECK_INTERVAL_BYTES: u64 = 256 * 1024;
const READ_CHUNK_BYTES: usize = 64 * 1024;
const CANCEL_SENTINEL: &str = "\u{1f}noteva-folder-zip-cancel\u{1f}";
const DISK_FULL_SENTINEL: &str = "\u{1f}noteva-folder-zip-disk-full\u{1f}";

const DOS_MIN_UNIX_SECS: i64 = 315_532_800; // 1980-01-01 00:00:00 UTC
const DOS_MAX_UNIX_SECS: i64 = days_from_civil(2107, 12, 31) * 86_400 + 23 * 3600 + 59 * 60 + 58;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderZipExportRequest {
    pub job_id: String,
    pub source_dir: String,
    pub target_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FolderZipProgressPhase {
    Scanning,
    Writing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderZipProgress {
    pub job_id: String,
    pub phase: FolderZipProgressPhase,
    /// Scanning: visited entries (total unknown, 0). Writing: processed entries / planned total.
    pub processed: usize,
    pub total: usize,
    pub current_rel_path: Option<String>,
    pub bytes_done: u64,
    pub bytes_total: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FolderZipSkipReason {
    Symlink,
    TooLarge,
    TooDeep,
    Unreadable,
    InvalidName,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderZipSkippedEntry {
    pub rel_path: String,
    pub reason: FolderZipSkipReason,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FolderZipAbortReason {
    DiskFull,
    /// Reserved for the scheme B fallback; scheme A lets `zip` handle ZIP64
    /// automatically and never emits this value.
    #[allow(dead_code)]
    ZipTooLarge,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderZipSummary {
    pub job_id: String,
    pub source_dir: String,
    pub target_path: String,
    pub root_name: String,
    pub files_count: usize,
    pub dirs_count: usize,
    pub bytes_total: u64,
    pub zip_bytes: u64,
    pub ignored_count: usize,
    pub skipped_count: usize,
    pub skipped: Vec<FolderZipSkippedEntry>,
    pub skipped_truncated: bool,
    pub cancelled: bool,
    pub aborted_reason: Option<FolderZipAbortReason>,
    pub not_processed_count: usize,
}

/// Injectables for tests. Production always uses [`FolderZipLimits::production`].
#[derive(Debug, Clone, Copy)]
pub struct FolderZipLimits {
    pub max_file_bytes: u64,
    pub max_depth: usize,
    /// Test hook for AC-23: request ZIP64 metadata on every file entry so the
    /// archive exercises the ZIP64 extra field and EOCD64 structures without
    /// writing 4 GiB of data.
    pub force_zip64: bool,
}

impl FolderZipLimits {
    pub fn production() -> Self {
        Self {
            max_file_bytes: MAX_ZIP_FILE_BYTES,
            max_depth: MAX_ZIP_DEPTH,
            force_zip64: false,
        }
    }
}

impl Default for FolderZipLimits {
    fn default() -> Self {
        Self::production()
    }
}

/// Context passed to [`export_folder_zip_core`].
#[derive(Debug, Clone, Copy)]
pub struct FolderZipCoreInput<'a> {
    pub job_id: &'a str,
    pub source: &'a Path,
    pub target: &'a Path,
    pub root_name: &'a str,
    pub source_display: &'a str,
    pub target_display: &'a str,
}

/// Wrapper factory around the real temporary [`File`]. Production hands back
/// the file itself; tests wrap it in a writer that injects disk-full errors.
pub trait TempZipWriterFactory {
    type Writer<'a>: Write + Seek
    where
        Self: 'a;

    fn wrap<'a>(&'a mut self, file: &'a mut File) -> Self::Writer<'a>;
}

/// Production factory: the ZIP writer streams directly into the temporary file.
pub struct DirectZipWriterFactory;

impl TempZipWriterFactory for DirectZipWriterFactory {
    type Writer<'a> = &'a mut File;

    fn wrap<'a>(&'a mut self, file: &'a mut File) -> Self::Writer<'a> {
        file
    }
}

/// Publication hook. Production delegates to [`write_zip_temp_publish`]; tests
/// may override it to observe or fail publication without touching the disk.
pub trait TempPublisher {
    fn publish(
        &mut self,
        target: &Path,
        write_temp: &mut dyn FnMut(&mut File) -> Result<(), AppError>,
    ) -> Result<(), AppError>;
}

/// Production publisher: stream to a guarded `.noteva-tmp-<uuid>`, fsync, then
/// rename onto the target with the shared retry schedule.
pub struct ZipTempPublisher;

impl TempPublisher for ZipTempPublisher {
    fn publish(
        &mut self,
        target: &Path,
        write_temp: &mut dyn FnMut(&mut File) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        write_zip_temp_publish(target, |file| write_temp(file))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlannedEntryKind {
    Dir,
    File,
}

#[derive(Debug, Clone)]
pub struct PlannedEntry {
    pub rel_path: String,
    pub source_path: PathBuf,
    pub kind: PlannedEntryKind,
    pub size: u64,
    pub modified: Option<SystemTime>,
    /// Source read-only attribute; read-only files carry no writable Unix
    /// permission bits in the archive entry.
    pub readonly: bool,
}

#[derive(Debug, Clone)]
pub struct FolderZipPlan {
    pub root_name: String,
    pub root_modified: Option<SystemTime>,
    pub entries: Vec<PlannedEntry>,
    pub total_bytes: u64,
    pub ignored_count: usize,
    pub skipped: Vec<FolderZipSkippedEntry>,
    pub skipped_count: usize,
    pub skipped_truncated: bool,
    pub cancelled: bool,
}

impl FolderZipPlan {
    pub fn total_entries(&self) -> usize {
        self.entries.len()
    }
}

#[derive(Debug, Clone, Default)]
struct SkipCollector {
    entries: Vec<FolderZipSkippedEntry>,
    total: usize,
    truncated: bool,
}

impl SkipCollector {
    fn from_plan(plan: &FolderZipPlan) -> Self {
        Self {
            entries: plan.skipped.clone(),
            total: plan.skipped_count,
            truncated: plan.skipped_truncated,
        }
    }

    fn push(&mut self, rel_path: String, reason: FolderZipSkipReason, is_dir: bool) {
        self.total += 1;
        if self.entries.len() < MAX_ZIP_SKIP_LIST {
            self.entries.push(FolderZipSkippedEntry {
                rel_path,
                reason,
                is_dir,
            });
        } else {
            self.truncated = true;
        }
    }
}

#[derive(Debug)]
enum WriteStop {
    Cancelled,
    DiskFull,
    Fatal(AppError),
}

#[derive(Debug)]
pub struct WriteOutcome {
    files_count: usize,
    dirs_count: usize,
    bytes_total: u64,
    processed: usize,
    skipped: SkipCollector,
    stop: Option<WriteStop>,
}

/// Whether a path lives inside `source` or equals it, comparing canonical
/// path keys (case/separator-insensitive, verbatim prefix stripped).
pub(crate) fn path_is_same_or_inside(target: &Path, source: &Path) -> bool {
    let target_key = crate::allowed::path_key(target);
    let source_key = crate::allowed::path_key(source);
    if target_key == source_key {
        return true;
    }
    if source_key.ends_with('/') {
        target_key.starts_with(&source_key)
    } else {
        target_key.starts_with(&format!("{source_key}/"))
    }
}

/// Build the ZIP root directory name from the canonical source path.
///
/// Drive roots become `D盘` (`C盘`), UNC roots use their last non-empty
/// component, and anything empty or carrying a separator/colon/control
/// character (or `.`/`..`) falls back to `exported-folder`.
pub fn sanitize_root_name(source: &Path) -> String {
    sanitize_root_name_from_str(&source.to_string_lossy())
}

fn sanitize_root_name_from_str(raw: &str) -> String {
    let mut cleaned = raw;
    if let Some(stripped) = cleaned.strip_prefix(r"\\?\") {
        cleaned = stripped;
    }
    if let Some(stripped) = cleaned.strip_prefix(r"\??\") {
        cleaned = stripped;
    }
    let trimmed_for_drive = cleaned.trim_end_matches(['/', '\\']);
    let bytes = trimmed_for_drive.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let letter = (bytes[0] as char).to_ascii_uppercase();
        return format!("{letter}盘");
    }
    let candidate = cleaned
        .split(['/', '\\'])
        .rfind(|segment| !segment.is_empty())
        .unwrap_or("");
    if is_valid_root_name(candidate) {
        candidate.to_string()
    } else {
        ROOT_NAME_FALLBACK.to_string()
    }
}

fn is_valid_root_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name
            .chars()
            .any(|ch| matches!(ch, '/' | '\\' | ':') || ch.is_control())
}

/// Defensive validator applied to every generated ZIP entry name before it is
/// written. `name` must be exactly `{root_name}/` (the root directory entry)
/// or `{root_name}/{relative}[/]`, where the relative part passes
/// [`validate_rel_segments`] (rejects empty/`.`/`..` segments, drives,
/// backslashes, NUL/control and illegal Windows characters).
pub fn validate_zip_entry_name(name: &str, root_name: &str) -> Result<(), &'static str> {
    if !is_valid_root_name(root_name) {
        return Err("invalid root name");
    }
    let prefix = format!("{root_name}/");
    let rest = name
        .strip_prefix(&prefix)
        .ok_or("entry is outside the ZIP root")?;
    if rest.is_empty() {
        // Exactly the root directory entry `{root_name}/`.
        return Ok(());
    }
    let body = rest.strip_suffix('/').unwrap_or(rest);
    if body.is_empty() || !validate_rel_segments(body) {
        return Err("invalid entry name");
    }
    Ok(())
}

fn is_stored_extension(rel_path: &str) -> bool {
    let extension = Path::new(rel_path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase());
    extension
        .map(|ext| STORED_EXTENSIONS.contains(&ext.as_str()))
        .unwrap_or(false)
}

fn join_rel(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

const fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = year - if month <= 2 { 1 } else { 0 };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let adjusted_month = if month > 2 { month - 3 } else { month + 9 } as i64;
    let doy = (153 * adjusted_month + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (
        if month <= 2 { year + 1 } else { year },
        month as u32,
        day as u32,
    )
}

fn system_time_to_unix_secs(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs().min(i64::MAX as u64) as i64,
        Err(err) => -(err.duration().as_secs().min(i64::MAX as u64) as i64),
    }
}

/// Convert a source mtime into a DOS timestamp clamped to
/// `[1980-01-01 00:00:00, 2107-12-31 23:59:58]`. The civil fields are derived
/// from UTC (ZIP has no timezone; no `time`/`chrono` dependency is enabled).
fn dos_datetime(time: Option<SystemTime>) -> DateTime {
    let Some(time) = time else {
        return DateTime::default();
    };
    let raw = system_time_to_unix_secs(time);
    let secs = raw.clamp(DOS_MIN_UNIX_SECS, DOS_MAX_UNIX_SECS);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    DateTime::from_date_and_time(
        year as u16,
        month as u8,
        day as u8,
        (rem / 3600) as u8,
        ((rem % 3600) / 60) as u8,
        (rem % 60) as u8,
    )
    .unwrap_or_default()
}

struct ScanState<'a> {
    job_id: &'a str,
    cancel: &'a AtomicBool,
    limits: &'a FolderZipLimits,
    progress: &'a mut dyn FnMut(FolderZipProgress),
    throttle: ProgressThrottle,
    entries: Vec<PlannedEntry>,
    total_bytes: u64,
    ignored_count: usize,
    skipped: SkipCollector,
    visited: usize,
    cancelled: bool,
}

impl ScanState<'_> {
    fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn emit_scanning(&mut self, processed: usize, total: usize, current: Option<String>) {
        let payload = FolderZipProgress {
            job_id: self.job_id.to_string(),
            phase: FolderZipProgressPhase::Scanning,
            processed,
            total,
            current_rel_path: current,
            bytes_done: 0,
            bytes_total: self.total_bytes,
        };
        (self.progress)(payload);
    }

    fn record_visit(&mut self, lossy_rel: &str) {
        self.visited += 1;
        let now = Instant::now();
        let due_by_time = self.throttle.should_emit(now);
        let due_by_items = self.visited.is_multiple_of(SCAN_PROGRESS_ITEM_INTERVAL);
        if due_by_time || due_by_items {
            if !due_by_time {
                self.throttle.force(now);
            }
            let visited = self.visited;
            self.emit_scanning(visited, 0, Some(lossy_rel.to_string()));
        }
    }
}

struct ScannedItem {
    legacy_dir_hint: bool,
    lower_name: String,
    raw_name: std::ffi::OsString,
    entry: fs::DirEntry,
}

fn scan_directory(
    state: &mut ScanState<'_>,
    stack: &IgnoreStack,
    dir_rel: &str,
    dir_depth: usize,
    entries: fs::ReadDir,
) -> Result<(), AppError> {
    let mut items: Vec<ScannedItem> = Vec::new();
    for item in entries {
        if state.is_cancelled() {
            state.cancelled = true;
            return Ok(());
        }
        match item {
            Ok(entry) => {
                let raw_name = entry.file_name();
                let legacy_dir_hint = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
                let lower_name = raw_name.to_string_lossy().to_ascii_lowercase();
                items.push(ScannedItem {
                    legacy_dir_hint,
                    lower_name,
                    raw_name,
                    entry,
                });
            }
            Err(_) => state.skipped.push(
                join_rel(dir_rel, "<unreadable-entry>"),
                FolderZipSkipReason::Unreadable,
                false,
            ),
        }
    }
    items.sort_by(|left, right| {
        // Subdirectories first, then files; case-insensitive name order with
        // the original name as deterministic tie-breaker.
        (!left.legacy_dir_hint)
            .cmp(&!right.legacy_dir_hint)
            .then_with(|| left.lower_name.cmp(&right.lower_name))
            .then_with(|| {
                left.raw_name
                    .as_encoded_bytes()
                    .cmp(right.raw_name.as_encoded_bytes())
            })
    });

    for item in items {
        if state.is_cancelled() {
            state.cancelled = true;
            return Ok(());
        }
        let lossy_name = item.raw_name.to_string_lossy().into_owned();
        let lossy_rel = join_rel(dir_rel, &lossy_name);
        state.record_visit(&lossy_rel);
        if state.is_cancelled() {
            state.cancelled = true;
            return Ok(());
        }

        let Some(name) = item.raw_name.to_str().map(str::to_owned) else {
            state.skipped.push(
                lossy_rel,
                FolderZipSkipReason::InvalidName,
                item.legacy_dir_hint,
            );
            continue;
        };
        let rel_path = join_rel(dir_rel, &name);
        let path = item.entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(_) => {
                state.skipped.push(
                    rel_path,
                    FolderZipSkipReason::Unreadable,
                    item.legacy_dir_hint,
                );
                continue;
            }
        };
        let is_link = metadata_is_link(&meta);
        let is_real_dir = meta.file_type().is_dir() && !is_link;
        let link_is_dir = is_link && (meta.file_type().is_dir() || link_metadata_is_directory(&meta));
        if is_link {
            state
                .skipped
                .push(rel_path, FolderZipSkipReason::Symlink, link_is_dir);
            continue;
        }
        if is_real_dir {
            if stack.should_skip_dir(&path, &name) {
                state.ignored_count += 1;
                continue;
            }
        } else if !meta.file_type().is_file() {
            state
                .skipped
                .push(rel_path, FolderZipSkipReason::Unreadable, false);
            continue;
        } else if stack.should_skip_file(&path, &name) {
            state.ignored_count += 1;
            continue;
        }

        if !validate_rel_segments(&rel_path) {
            state
                .skipped
                .push(rel_path, FolderZipSkipReason::InvalidName, is_real_dir);
            continue;
        }

        if is_real_dir {
            let entry_depth = dir_depth + 1;
            if entry_depth > state.limits.max_depth {
                state
                    .skipped
                    .push(rel_path, FolderZipSkipReason::TooDeep, true);
                continue;
            }
            let child_entries = match fs::read_dir(&path) {
                Ok(entries) => entries,
                Err(_) => {
                    state
                        .skipped
                        .push(rel_path, FolderZipSkipReason::Unreadable, true);
                    continue;
                }
            };
            let modified = meta.modified().ok();
            state.entries.push(PlannedEntry {
                rel_path: rel_path.clone(),
                source_path: path.clone(),
                kind: PlannedEntryKind::Dir,
                size: 0,
                modified,
                readonly: false,
            });
            if state.is_cancelled() {
                state.cancelled = true;
                return Ok(());
            }
            let child_stack = stack.enter_dir(&path);
            scan_directory(state, &child_stack, &rel_path, entry_depth, child_entries)?;
            if state.cancelled {
                return Ok(());
            }
        } else {
            let size = meta.len();
            if size > state.limits.max_file_bytes {
                state
                    .skipped
                    .push(rel_path, FolderZipSkipReason::TooLarge, false);
                continue;
            }
            state.total_bytes = state.total_bytes.saturating_add(size);
            let modified = meta.modified().ok();
            state.entries.push(PlannedEntry {
                rel_path,
                source_path: path,
                kind: PlannedEntryKind::File,
                size,
                modified,
                readonly: meta.permissions().readonly(),
            });
        }
    }
    Ok(())
}

/// Walk the source folder (read-only) into a deterministic ordered plan.
/// Ignored entries count toward `ignored_count` and are never expanded;
/// symlinks/junctions, unreadable entries, invalid names, too-deep directories
/// and oversized files are recorded in the capped `skipped` list.
pub fn plan_folder_zip(
    source: &Path,
    root_name: &str,
    job_id: &str,
    cancel: &AtomicBool,
    limits: &FolderZipLimits,
    progress: &mut dyn FnMut(FolderZipProgress),
) -> Result<FolderZipPlan, AppError> {
    let root_entries = fs::read_dir(source).map_err(|err| {
        AppError::Export(format!(
            "无法读取文件夹：{}（{err}）",
            display_root_path(source)
        ))
    })?;
    let root_modified = fs::symlink_metadata(source)
        .ok()
        .and_then(|meta| meta.modified().ok());

    let mut state = ScanState {
        job_id,
        cancel,
        limits,
        progress,
        throttle: ProgressThrottle::new(Duration::from_millis(PROGRESS_THROTTLE_MS)),
        entries: Vec::new(),
        total_bytes: 0,
        ignored_count: 0,
        skipped: SkipCollector::default(),
        visited: 0,
        cancelled: cancel.load(Ordering::SeqCst),
    };

    if !state.cancelled {
        let stack = IgnoreStack::for_root(source);
        scan_directory(&mut state, &stack, "", 0, root_entries)?;
    }

    if state.cancelled {
        let visited = state.visited;
        let bytes_total = state.total_bytes;
        let payload = FolderZipProgress {
            job_id: job_id.to_string(),
            phase: FolderZipProgressPhase::Scanning,
            processed: visited,
            total: 0,
            current_rel_path: None,
            bytes_done: 0,
            bytes_total,
        };
        (state.progress)(payload);
    } else {
        let total = state.entries.len();
        let bytes_total = state.total_bytes;
        let payload = FolderZipProgress {
            job_id: job_id.to_string(),
            phase: FolderZipProgressPhase::Scanning,
            processed: total,
            total,
            current_rel_path: None,
            bytes_done: 0,
            bytes_total,
        };
        (state.progress)(payload);
    }

    Ok(FolderZipPlan {
        root_name: root_name.to_string(),
        root_modified,
        entries: state.entries,
        total_bytes: state.total_bytes,
        ignored_count: state.ignored_count,
        skipped: state.skipped.entries,
        skipped_count: state.skipped.total,
        skipped_truncated: state.skipped.truncated,
        cancelled: state.cancelled,
    })
}

struct WriteProgress<'a> {
    job_id: &'a str,
    total_entries: usize,
    total_bytes: u64,
    throttle: ProgressThrottle,
    progress: &'a mut dyn FnMut(FolderZipProgress),
    processed: usize,
    bytes_done: u64,
    current_rel: Option<String>,
}

impl WriteProgress<'_> {
    fn emit(&mut self, force: bool) {
        let now = Instant::now();
        let due = if force {
            self.throttle.force(now);
            true
        } else {
            self.throttle.should_emit(now)
        };
        if !due {
            return;
        }
        let payload = FolderZipProgress {
            job_id: self.job_id.to_string(),
            phase: FolderZipProgressPhase::Writing,
            processed: self.processed,
            total: self.total_entries,
            current_rel_path: self.current_rel.clone(),
            bytes_done: self.bytes_done,
            bytes_total: self.total_bytes,
        };
        (self.progress)(payload);
    }
}

fn file_options(entry: &PlannedEntry, limits: &FolderZipLimits) -> SimpleFileOptions {
    let method = if is_stored_extension(&entry.rel_path) {
        CompressionMethod::Stored
    } else {
        CompressionMethod::Deflated
    };
    let options = SimpleFileOptions::default()
        .compression_method(method)
        .last_modified_time(dos_datetime(entry.modified))
        .large_file(limits.force_zip64 || entry.size >= u64::from(u32::MAX));
    if entry.readonly {
        // Read-only source files carry no writable permission bits in either
        // the Unix high word or the DOS low attribute byte (AC-13).
        let dos_readonly = if cfg!(windows) { 0x01u32 } else { 0 };
        options.external_attributes((0o100444u32 << 16) | dos_readonly)
    } else {
        options.unix_permissions(0o644)
    }
}

fn dir_options(modified: Option<SystemTime>) -> SimpleFileOptions {
    SimpleFileOptions::default()
        .last_modified_time(dos_datetime(modified))
        .unix_permissions(0o755)
}

fn zip_error_to_export(err: zip::result::ZipError) -> AppError {
    match err {
        zip::result::ZipError::Io(io_err) if is_disk_full_error(&io_err) => {
            stop_sentinel(DISK_FULL_SENTINEL)
        }
        zip::result::ZipError::Io(io_err) => AppError::Export(format!("写入 ZIP 文件失败：{io_err}")),
        other => AppError::Export(format!("写入 ZIP 文件失败：{other}")),
    }
}

fn stop_sentinel(marker: &str) -> AppError {
    AppError::Export(marker.to_string())
}

fn app_error_is_disk_full(err: &AppError) -> bool {
    matches!(err, AppError::Export(message) if message.as_str() == DISK_FULL_SENTINEL)
}

fn stop_from_zip_error(err: zip::result::ZipError) -> WriteStop {
    let mapped = zip_error_to_export(err);
    if app_error_is_disk_full(&mapped) {
        WriteStop::DiskFull
    } else {
        WriteStop::Fatal(mapped)
    }
}

enum CopyOutcome {
    Complete,
    Cancelled,
    SourceReadFailed,
}

fn copy_entry_data<W: Write>(
    writer: &mut W,
    file: &mut File,
    progress: &mut WriteProgress<'_>,
    cancel: &AtomicBool,
) -> Result<CopyOutcome, io::Error> {
    let mut buf = [0u8; READ_CHUNK_BYTES];
    let mut since_check: u64 = 0;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Ok(CopyOutcome::Cancelled);
        }
        let read = match file.read(&mut buf) {
            Ok(n) => n,
            Err(_) => return Ok(CopyOutcome::SourceReadFailed),
        };
        if read == 0 {
            return Ok(CopyOutcome::Complete);
        }
        writer.write_all(&buf[..read])?;
        progress.bytes_done = progress.bytes_done.saturating_add(read as u64);
        since_check = since_check.saturating_add(read as u64);
        if since_check >= READ_CHECK_INTERVAL_BYTES {
            since_check = 0;
            if cancel.load(Ordering::SeqCst) {
                return Ok(CopyOutcome::Cancelled);
            }
            progress.emit(false);
        }
    }
}

/// Stream the planned entries into a `ZipWriter` backed by `writer`.
///
/// Returns the truthful counters gathered so far together with the stop
/// reason, if any. On cancellation, disk-full or a fatal error this function
/// skips `ZipWriter::finish` and drops the writer; the guarded temp file is
/// deleted and never published. `ZipWriter`'s `Drop` may still attempt a
/// finalize pass, but it only ever writes into that doomed temp file.
pub fn write_folder_zip<W: Write + Seek>(
    writer: W,
    plan: &FolderZipPlan,
    job_id: &str,
    cancel: &AtomicBool,
    limits: &FolderZipLimits,
    progress: &mut dyn FnMut(FolderZipProgress),
) -> WriteOutcome {
    let total_entries = plan.total_entries();
    let mut state = WriteProgress {
        job_id,
        total_entries,
        total_bytes: plan.total_bytes,
        throttle: ProgressThrottle::new(Duration::from_millis(PROGRESS_THROTTLE_MS)),
        progress,
        processed: 0,
        bytes_done: 0,
        current_rel: None,
    };

    let mut skipped = SkipCollector::from_plan(plan);
    let mut files_count = 0usize;
    let mut dirs_count = 0usize;
    let mut bytes_total = 0u64;
    let mut processed = 0usize;
    let mut stop: Option<WriteStop> = None;

    let mut zip = ZipWriter::new(writer);
    if limits.force_zip64 {
        // Test hook (AC-23): an empty ZIP64 extensible data sector forces the
        // archive footer to carry the ZIP64 EOCD record and locator even when
        // the small fixture is below the automatic 4 GiB / 65535-entry
        // thresholds.
        zip.set_raw_zip64_extensible_data_sector(Box::new([]));
    }

    // Root entry `{rootName}/` is always written first and is not counted in
    // `dirs_count`.
    if cancel.load(Ordering::SeqCst) {
        stop = Some(WriteStop::Cancelled);
    } else {
        let root_entry = format!("{}/", plan.root_name);
        if let Err(err) = validate_zip_entry_name(&root_entry, &plan.root_name) {
            stop = Some(WriteStop::Fatal(AppError::Export(format!(
                "ZIP 根目录名无效：{err}"
            ))));
        } else if let Err(err) = zip.add_directory(&root_entry, dir_options(plan.root_modified)) {
            stop = Some(stop_from_zip_error(err));
        }
    }

    if stop.is_none() {
        for entry in &plan.entries {
            if cancel.load(Ordering::SeqCst) {
                stop = Some(WriteStop::Cancelled);
                break;
            }
            let is_dir = entry.kind == PlannedEntryKind::Dir;
            let entry_name = if is_dir {
                format!("{}/{}/", plan.root_name, entry.rel_path)
            } else {
                format!("{}/{}", plan.root_name, entry.rel_path)
            };
            if validate_zip_entry_name(&entry_name, &plan.root_name).is_err() {
                skipped.push(
                    entry.rel_path.clone(),
                    FolderZipSkipReason::InvalidName,
                    is_dir,
                );
                processed += 1;
                state.processed = processed;
                state.current_rel = None;
                state.emit(false);
                continue;
            }

            if is_dir {
                match zip.add_directory(&entry_name, dir_options(entry.modified)) {
                    Ok(()) => {
                        dirs_count += 1;
                        processed += 1;
                        state.processed = processed;
                        state.current_rel = None;
                        state.emit(false);
                    }
                    Err(err) => {
                        stop = Some(stop_from_zip_error(err));
                        break;
                    }
                }
                continue;
            }

            state.current_rel = Some(entry.rel_path.clone());

            // Re-check the source right before opening so a file swapped to a
            // symlink after planning is never followed.
            match fs::symlink_metadata(&entry.source_path) {
                Ok(meta) if metadata_is_link(&meta) => {
                    let link_is_dir = meta.file_type().is_dir() || link_metadata_is_directory(&meta);
                    skipped.push(entry.rel_path.clone(), FolderZipSkipReason::Symlink, link_is_dir);
                    processed += 1;
                    state.processed = processed;
                    state.emit(false);
                    continue;
                }
                Ok(meta) if !meta.file_type().is_file() => {
                    skipped.push(entry.rel_path.clone(), FolderZipSkipReason::Unreadable, false);
                    processed += 1;
                    state.processed = processed;
                    state.emit(false);
                    continue;
                }
                Err(_) => {
                    skipped.push(entry.rel_path.clone(), FolderZipSkipReason::Unreadable, false);
                    processed += 1;
                    state.processed = processed;
                    state.emit(false);
                    continue;
                }
                Ok(_) => {}
            }

            let mut file = match File::open(&entry.source_path) {
                Ok(file) => file,
                Err(_) => {
                    skipped.push(entry.rel_path.clone(), FolderZipSkipReason::Unreadable, false);
                    processed += 1;
                    state.processed = processed;
                    state.emit(false);
                    continue;
                }
            };

            if let Err(err) = zip.start_file(&entry_name, file_options(entry, limits)) {
                stop = Some(stop_from_zip_error(err));
                break;
            }

            let entry_start_bytes = state.bytes_done;
            match copy_entry_data(&mut zip, &mut file, &mut state, cancel) {
                Ok(CopyOutcome::Complete) => {
                    if cancel.load(Ordering::SeqCst) {
                        state.bytes_done = entry_start_bytes;
                        stop = Some(WriteStop::Cancelled);
                        break;
                    }
                    // Flush the entry's compressed bytes out to the temp file
                    // before counting it as written, so a disk-full error that
                    // only surfaces when the compressor drains is attributed to
                    // this entry and the truthful counters stay accurate.
                    if let Err(io_err) = zip.flush() {
                        state.bytes_done = entry_start_bytes;
                        if is_disk_full_error(&io_err) {
                            stop = Some(WriteStop::DiskFull);
                        } else if cancel.load(Ordering::SeqCst) {
                            stop = Some(WriteStop::Cancelled);
                        } else {
                            stop = Some(WriteStop::Fatal(AppError::Export(format!(
                                "写入 ZIP 文件失败：{io_err}"
                            ))));
                        }
                        break;
                    }
                    let written = state.bytes_done.saturating_sub(entry_start_bytes);
                    files_count += 1;
                    bytes_total = bytes_total.saturating_add(written);
                    processed += 1;
                    state.processed = processed;
                    state.emit(false);
                }
                Ok(CopyOutcome::Cancelled) => {
                    state.bytes_done = entry_start_bytes;
                    stop = Some(WriteStop::Cancelled);
                    break;
                }
                Ok(CopyOutcome::SourceReadFailed) => {
                    state.bytes_done = entry_start_bytes;
                    if let Err(err) = zip.abort_file() {
                        stop = Some(stop_from_zip_error(err));
                        break;
                    }
                    skipped.push(entry.rel_path.clone(), FolderZipSkipReason::Unreadable, false);
                    processed += 1;
                    state.processed = processed;
                    state.emit(false);
                }
                Err(io_err) => {
                    state.bytes_done = entry_start_bytes;
                    if is_disk_full_error(&io_err) {
                        stop = Some(WriteStop::DiskFull);
                    } else if cancel.load(Ordering::SeqCst) {
                        stop = Some(WriteStop::Cancelled);
                    } else {
                        stop = Some(WriteStop::Fatal(AppError::Export(format!(
                            "写入 ZIP 文件失败：{io_err}"
                        ))));
                    }
                    break;
                }
            }
        }
    }

    let mut progress = state;
    if stop.is_none() {
        match zip.finish() {
            Ok(finished_writer) => {
                drop(finished_writer);
            }
            Err(err) => {
                stop = Some(stop_from_zip_error(err));
            }
        }
    } else {
        // Cancellation / disk-full / fatal: do not call finish() here. The
        // temporary file is owned by TempFileGuard and is deleted without
        // being published. Note that zip 9.9.0's ZipWriter::drop may still
        // attempt finalize() when the writer was never finished: any central
        // directory/EOCD it writes only lands in that soon-deleted temporary
        // file, and on disk-full the crate may log to stderr
        // (`ZipWriter::drop: failed to finalize archive: …`). Never rely on
        // Drop to publish any content.
        drop(zip);
    }
    progress.current_rel = None;
    progress.emit(true);

    WriteOutcome {
        files_count,
        dirs_count,
        bytes_total,
        processed,
        skipped,
        stop,
    }
}

fn summary_from_outcome(
    input: &FolderZipCoreInput<'_>,
    outcome: &WriteOutcome,
    cancelled: bool,
    aborted_reason: Option<FolderZipAbortReason>,
    zip_bytes: u64,
    total_entries: usize,
) -> FolderZipSummary {
    FolderZipSummary {
        job_id: input.job_id.to_string(),
        source_dir: input.source_display.to_string(),
        target_path: input.target_display.to_string(),
        root_name: input.root_name.to_string(),
        files_count: outcome.files_count,
        dirs_count: outcome.dirs_count,
        bytes_total: outcome.bytes_total,
        zip_bytes,
        ignored_count: 0,
        skipped_count: outcome.skipped.total,
        skipped: outcome.skipped.entries.clone(),
        skipped_truncated: outcome.skipped.truncated,
        cancelled,
        aborted_reason,
        not_processed_count: total_entries.saturating_sub(outcome.processed),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CoreStop {
    Cancelled,
    DiskFull,
}

/// Testable end-to-end engine: scan → write into the injected writer → sync →
/// cancel re-check → publish through the injected publisher.
pub fn export_folder_zip_core<F, P>(
    input: &FolderZipCoreInput<'_>,
    cancel: &AtomicBool,
    limits: &FolderZipLimits,
    progress: &mut dyn FnMut(FolderZipProgress),
    factory: &mut F,
    publisher: &mut P,
) -> Result<FolderZipSummary, AppError>
where
    F: TempZipWriterFactory,
    P: TempPublisher,
{
    let plan = plan_folder_zip(
        input.source,
        input.root_name,
        input.job_id,
        cancel,
        limits,
        progress,
    )?;

    let planned_entries = plan.total_entries();
    if plan.cancelled {
        return Ok(FolderZipSummary {
            job_id: input.job_id.to_string(),
            source_dir: input.source_display.to_string(),
            target_path: input.target_display.to_string(),
            root_name: input.root_name.to_string(),
            files_count: 0,
            dirs_count: 0,
            bytes_total: 0,
            zip_bytes: 0,
            ignored_count: plan.ignored_count,
            skipped_count: plan.skipped_count,
            skipped: plan.skipped,
            skipped_truncated: plan.skipped_truncated,
            cancelled: true,
            aborted_reason: None,
            not_processed_count: planned_entries,
        });
    }

    let total_entries = planned_entries;
    if cancel.load(Ordering::SeqCst) {
        // Cancelled between planning and writing: nothing was written, and the
        // planned items are all still unprocessed.
        return Ok(FolderZipSummary {
            job_id: input.job_id.to_string(),
            source_dir: input.source_display.to_string(),
            target_path: input.target_display.to_string(),
            root_name: plan.root_name.clone(),
            files_count: 0,
            dirs_count: 0,
            bytes_total: 0,
            zip_bytes: 0,
            ignored_count: plan.ignored_count,
            skipped_count: plan.skipped_count,
            skipped: plan.skipped.clone(),
            skipped_truncated: plan.skipped_truncated,
            cancelled: true,
            aborted_reason: None,
            not_processed_count: total_entries,
        });
    }

    // Writing phase start is emitted unconditionally (stage transition is
    // never throttled).
    (progress)(FolderZipProgress {
        job_id: input.job_id.to_string(),
        phase: FolderZipProgressPhase::Writing,
        processed: 0,
        total: total_entries,
        current_rel_path: None,
        bytes_done: 0,
        bytes_total: plan.total_bytes,
    });

    let outcome_slot: RefCell<Option<WriteOutcome>> = RefCell::new(None);
    let stop_slot: Cell<Option<CoreStop>> = Cell::new(None);

    let publish_result = {
        let plan_ref = &plan;
        let mut write_temp = |file: &mut File| -> Result<(), AppError> {
            let writer = factory.wrap(file);
            let mut outcome = write_folder_zip(writer, plan_ref, input.job_id, cancel, limits, progress);
            match outcome.stop.take() {
                Some(WriteStop::Fatal(err)) => {
                    outcome_slot.replace(Some(outcome));
                    return Err(err);
                }
                Some(WriteStop::Cancelled) => {
                    outcome_slot.replace(Some(outcome));
                    stop_slot.set(Some(CoreStop::Cancelled));
                    return Err(stop_sentinel(CANCEL_SENTINEL));
                }
                Some(WriteStop::DiskFull) => {
                    outcome_slot.replace(Some(outcome));
                    stop_slot.set(Some(CoreStop::DiskFull));
                    return Err(stop_sentinel(DISK_FULL_SENTINEL));
                }
                None => {}
            }

            if let Err(sync_err) = file.sync_all() {
                if is_disk_full_error(&sync_err) {
                    outcome.stop = Some(WriteStop::DiskFull);
                    outcome_slot.replace(Some(outcome));
                    stop_slot.set(Some(CoreStop::DiskFull));
                    return Err(stop_sentinel(DISK_FULL_SENTINEL));
                }
                outcome_slot.replace(Some(outcome));
                return Err(AppError::Export(format!("写入 ZIP 文件失败：{sync_err}")));
            }

            // Final cancellation check: after fsync, before the rename publish.
            if cancel.load(Ordering::SeqCst) {
                outcome_slot.replace(Some(outcome));
                stop_slot.set(Some(CoreStop::Cancelled));
                return Err(stop_sentinel(CANCEL_SENTINEL));
            }
            outcome_slot.replace(Some(outcome));
            Ok(())
        };
        publisher.publish(input.target, &mut write_temp)
    };

    if let Some(stop) = stop_slot.get() {
        let outcome = outcome_slot
            .borrow_mut()
            .take()
            .unwrap_or_else(empty_outcome);
        return Ok(match stop {
            CoreStop::Cancelled => {
                let mut summary = summary_from_outcome(
                    input,
                    &outcome,
                    true,
                    None,
                    0,
                    total_entries,
                );
                summary.ignored_count = plan.ignored_count;
                summary
            }
            CoreStop::DiskFull => {
                let mut summary = summary_from_outcome(
                    input,
                    &outcome,
                    false,
                    Some(FolderZipAbortReason::DiskFull),
                    0,
                    total_entries,
                );
                summary.ignored_count = plan.ignored_count;
                summary
            }
        });
    }

    match publish_result {
        Ok(()) => {
            let outcome = outcome_slot.borrow_mut().take().unwrap_or_else(empty_outcome);
            let zip_bytes = fs::metadata(input.target)
                .map_err(|err| AppError::Export(format!("无法读取已导出的 ZIP 文件信息：{err}")))?
                .len();
            let mut summary = summary_from_outcome(
                input,
                &outcome,
                false,
                None,
                zip_bytes,
                total_entries,
            );
            summary.ignored_count = plan.ignored_count;
            Ok(summary)
        }
        Err(err) => {
            // A fatal write error still stored a partial outcome; publication
            // errors (temp create/rename) do not. Either way the guarded temp
            // file is already removed by write_zip_temp_publish.
            let _ = outcome_slot.borrow_mut().take();
            Err(err)
        }
    }
}

fn empty_outcome() -> WriteOutcome {
    WriteOutcome {
        files_count: 0,
        dirs_count: 0,
        bytes_total: 0,
        processed: 0,
        skipped: SkipCollector::default(),
        stop: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};
    use std::fs::FileTimes;

    use zip::ZipArchive;

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!("noteva-folder-zip-{label}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn join(&self, rel: &str) -> PathBuf {
            self.path.join(rel)
        }

        fn mkdir(&self, rel: &str) -> PathBuf {
            let path = self.join(rel);
            fs::create_dir_all(&path).unwrap();
            path
        }

        fn write(&self, rel: &str, bytes: &[u8]) -> PathBuf {
            let path = self.join(rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&path, bytes).unwrap();
            path
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
            // Read-only files in fixtures would block Windows deletion.
            if self.path.exists() {
                fn make_writable_recursive(path: &Path) {
                    if let Ok(entries) = fs::read_dir(path) {
                        for entry in entries.flatten() {
                            let child = entry.path();
                            if let Ok(meta) = fs::symlink_metadata(&child) {
                                if meta.is_dir() && !meta.file_type().is_symlink() {
                                    make_writable_recursive(&child);
                                } else if meta.is_file() {
                                    let mut perms = meta.permissions();
                                    #[allow(clippy::permissions_set_readonly_false)]
                                    perms.set_readonly(false);
                                    let _ = fs::set_permissions(&child, perms);
                                }
                            }
                        }
                    }
                }
                make_writable_recursive(&self.path);
                let _ = fs::remove_dir_all(&self.path);
            }
        }
    }

    #[derive(Debug)]
    struct ReadEntry {
        name: String,
        raw_name: Vec<u8>,
        is_dir: bool,
        method: CompressionMethod,
        flags: u16,
        crc32: u32,
        compressed_size: u64,
        size: u64,
        data: Vec<u8>,
        external_attrs: u32,
        unix_mode: Option<u32>,
        is_read_only: bool,
        mtime: Option<DateTime>,
        header_start: u64,
        central_start: u64,
        version_needed: u16,
        version_made_by: (u8, u8),
    }

    fn read_entries(path: &Path) -> Vec<ReadEntry> {
        let file = File::open(path).unwrap();
        let mut archive = ZipArchive::new(file).unwrap();
        let mut out = Vec::new();
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).unwrap();
            let mut data = Vec::new();
            if !entry.is_dir() {
                entry.read_to_end(&mut data).unwrap();
            }
            out.push(ReadEntry {
                name: entry.name().unwrap().into_owned(),
                raw_name: entry.name_raw().to_vec(),
                is_dir: entry.is_dir(),
                method: entry.compression(),
                flags: entry.flags().as_u16(),
                crc32: entry.crc32(),
                compressed_size: entry.compressed_size(),
                size: entry.size(),
                data,
                external_attrs: entry.external_attributes(),
                unix_mode: entry.unix_mode(),
                is_read_only: entry.is_read_only(),
                mtime: entry.last_modified(),
                header_start: entry.header_start(),
                central_start: entry.central_header_start(),
                version_needed: entry.version_needed(),
                version_made_by: entry.version_made_by(),
            });
        }
        out
    }

    fn crc32_ieee(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xEDB8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    fn le_u16(bytes: &[u8], offset: usize) -> u16 {
        u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
    }

    fn extra_field_ids(bytes: &[u8], start: usize, len: usize) -> Vec<u16> {
        let mut ids = Vec::new();
        let mut pos = start;
        let end = start + len;
        while pos + 4 <= end && pos + 4 <= bytes.len() {
            let id = le_u16(bytes, pos);
            let size = usize::from(le_u16(bytes, pos + 2));
            ids.push(id);
            pos += 4 + size;
        }
        ids
    }

    fn local_extra_ids(bytes: &[u8], header_start: usize) -> Vec<u16> {
        let name_len = usize::from(le_u16(bytes, header_start + 26));
        let extra_len = usize::from(le_u16(bytes, header_start + 28));
        extra_field_ids(bytes, header_start + 30 + name_len, extra_len)
    }

    fn central_extra_ids(bytes: &[u8], central_start: usize) -> Vec<u16> {
        let name_len = usize::from(le_u16(bytes, central_start + 28));
        let extra_len = usize::from(le_u16(bytes, central_start + 30));
        extra_field_ids(bytes, central_start + 46 + name_len, extra_len)
    }

    fn contains_signature(bytes: &[u8], signature: &[u8; 4]) -> bool {
        bytes.windows(4).any(|window| window == signature)
    }

    fn temp_leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .filter(|name| name.starts_with(".noteva-tmp-"))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Deterministic high-entropy bytes so deflate cannot collapse the fixture
    /// below the injected byte thresholds.
    fn incompressible_bytes(len: usize) -> Vec<u8> {
        let mut state = 0x9E37_79B9_7F4A_7C15u64;
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            out.push((state & 0xFF) as u8);
        }
        out
    }

    /// Test factory that flips `cancel` once the wrapped writer has accepted
    /// `after` bytes. Used to trigger deterministic mid-write cancellation.
    struct ThresholdCancelFactory<'a> {
        cancel: &'a AtomicBool,
        after: u64,
    }

    struct ThresholdCancelWriter<'a> {
        file: &'a mut File,
        cancel: &'a AtomicBool,
        after: u64,
        written: u64,
    }

    impl Write for ThresholdCancelWriter<'_> {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let written = self.file.write(buf)?;
            self.written = self.written.saturating_add(written as u64);
            if self.written >= self.after {
                self.cancel.store(true, Ordering::SeqCst);
            }
            Ok(written)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.file.flush()
        }
    }

    impl Seek for ThresholdCancelWriter<'_> {
        fn seek(&mut self, pos: io::SeekFrom) -> io::Result<u64> {
            self.file.seek(pos)
        }
    }

    impl<'f> TempZipWriterFactory for ThresholdCancelFactory<'f> {
        type Writer<'a> = ThresholdCancelWriter<'a>
        where
            Self: 'a;

        fn wrap<'a>(&'a mut self, file: &'a mut File) -> Self::Writer<'a> {
            ThresholdCancelWriter {
                file,
                cancel: self.cancel,
                after: self.after,
                written: 0,
            }
        }
    }

    fn run_real(
        source: &Path,
        target: &Path,
        root_name: &str,
        job_id: &str,
        limits: FolderZipLimits,
    ) -> (FolderZipSummary, Vec<FolderZipProgress>) {
        let cancel = AtomicBool::new(false);
        let input = FolderZipCoreInput {
            job_id,
            source,
            target,
            root_name,
            source_display: "source-display",
            target_display: "target-display",
        };
        let mut events = Vec::new();
        let mut progress = |payload: FolderZipProgress| events.push(payload);
        let mut factory = DirectZipWriterFactory;
        let mut publisher = ZipTempPublisher;
        let summary = export_folder_zip_core(
            &input,
            &cancel,
            &limits,
            &mut progress,
            &mut factory,
            &mut publisher,
        )
        .unwrap();
        (summary, events)
    }

    fn snapshot_tree(root: &Path) -> BTreeMap<String, (bool, Vec<u8>, Option<SystemTime>)> {
        fn walk(
            root: &Path,
            dir: &Path,
            out: &mut BTreeMap<String, (bool, Vec<u8>, Option<SystemTime>)>,
        ) {
            for entry in fs::read_dir(dir).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                let meta = fs::symlink_metadata(&path).unwrap();
                let modified = meta.modified().ok();
                if meta.is_dir() {
                    out.insert(rel, (true, Vec::new(), modified));
                    walk(root, &path, out);
                } else {
                    out.insert(rel, (false, fs::read(&path).unwrap(), modified));
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(root, root, &mut out);
        out
    }

    fn extract_entries(entries: &[ReadEntry], root_name: &str, target: &Path) {
        let prefix = format!("{root_name}/");
        for entry in entries {
            if entry.name == prefix {
                continue;
            }
            let rel = entry.name.strip_prefix(&prefix).unwrap();
            let destination = target.join(rel.trim_end_matches('/'));
            if entry.is_dir {
                fs::create_dir_all(&destination).unwrap();
            } else {
                if let Some(parent) = destination.parent() {
                    fs::create_dir_all(parent).unwrap();
                }
                fs::write(&destination, &entry.data).unwrap();
            }
        }
    }

    fn assert_entry_names(entries: &[ReadEntry], root_name: &str) {
        assert_eq!(entries[0].name, format!("{root_name}/"));
        for entry in entries {
            validate_zip_entry_name(&entry.name, root_name).unwrap();
            assert!(!entry.name.contains('\\'), "backslash in {}", entry.name);
            assert!(!entry.name.contains(':'), "colon in {}", entry.name);
            assert!(!entry.name.starts_with('/'), "absolute {}", entry.name);
            for segment in entry.name.trim_end_matches('/').split('/') {
                assert!(!segment.is_empty(), "empty segment in {}", entry.name);
                assert_ne!(segment, ".", "dot segment in {}", entry.name);
                assert_ne!(segment, "..", "dotdot segment in {}", entry.name);
            }
            if entry.is_dir {
                assert!(entry.name.ends_with('/'), "dir without slash: {}", entry.name);
            } else {
                assert!(!entry.name.ends_with('/'), "file with slash: {}", entry.name);
            }
        }
    }

    #[test]
    fn sanitize_root_name_cases() {
        assert_eq!(sanitize_root_name_from_str(r"D:\"), "D盘");
        assert_eq!(sanitize_root_name_from_str("c:/"), "C盘");
        assert_eq!(sanitize_root_name_from_str("C:"), "C盘");
        assert_eq!(sanitize_root_name_from_str(r"\\?\D:\"), "D盘");
        assert_eq!(sanitize_root_name_from_str(r"\??\E:\"), "E盘");
        assert_eq!(sanitize_root_name_from_str(r"\\server\share"), "share");
        assert_eq!(sanitize_root_name_from_str(r"\\server\share\"), "share");
        assert_eq!(sanitize_root_name_from_str("/home/user/笔记"), "笔记");
        assert_eq!(sanitize_root_name_from_str("/"), ROOT_NAME_FALLBACK);
        assert_eq!(sanitize_root_name_from_str(""), ROOT_NAME_FALLBACK);
        assert_eq!(sanitize_root_name_from_str(".."), ROOT_NAME_FALLBACK);
        assert_eq!(sanitize_root_name_from_str("."), ROOT_NAME_FALLBACK);
        assert_eq!(sanitize_root_name_from_str("a:b"), ROOT_NAME_FALLBACK);
        assert_eq!(sanitize_root_name_from_str("bad\u{1}name"), ROOT_NAME_FALLBACK);

        let dir = TestDir::new("sanitize");
        let notes = dir.mkdir("My Notes");
        assert_eq!(sanitize_root_name(&notes), "My Notes");
        let canon = fs::canonicalize(&notes).unwrap();
        assert_eq!(sanitize_root_name(&canon), "My Notes");
    }

    #[test]
    fn validate_zip_entry_name_rejects_bad_names_and_accepts_good_ones() {
        for good in [
            "root/",
            "root/a.md",
            "root/a/b.txt",
            "root/sub/",
            "root/中文 空格 😀.md",
            "D盘/",
            "D盘/a.txt",
        ] {
            assert!(validate_zip_entry_name(good, if good.starts_with("D盘") { "D盘" } else { "root" }).is_ok(), "{good}");
        }
        let bad = [
            "",
            "root",
            "other/a",
            "root//a",
            "root/.",
            "root/..",
            "root/../x",
            "root/./x",
            "/root/a",
            "root/a\\b",
            "root/C:/a",
            "root/a\0b",
            "root/a\u{1}b",
            "root/a?b",
            "root/a*b",
            "root/a<b",
            "root/a\"b",
            "root/a|b",
            "root//",
        ];
        for name in bad {
            assert!(validate_zip_entry_name(name, "root").is_err(), "{name}");
        }
        assert!(validate_zip_entry_name("root/a", "").is_err());
        assert!(validate_zip_entry_name("root/a", "..").is_err());
        assert!(validate_zip_entry_name("a:b/a", "a:b").is_err());
    }

    #[test]
    fn serde_contract_shapes_for_progress_skip_and_summary() {
        let progress = FolderZipProgress {
            job_id: "job-1".into(),
            phase: FolderZipProgressPhase::Writing,
            processed: 3,
            total: 5,
            current_rel_path: Some("a/b.md".into()),
            bytes_done: 10,
            bytes_total: 20,
        };
        let json = serde_json::to_value(&progress).unwrap();
        assert_eq!(json["jobId"], "job-1");
        assert_eq!(json["phase"], "writing");
        assert_eq!(json["currentRelPath"], "a/b.md");
        assert_eq!(json["bytesDone"], 10);
        assert_eq!(json["bytesTotal"], 20);
        assert_eq!(
            serde_json::to_value(FolderZipProgress {
                phase: FolderZipProgressPhase::Scanning,
                ..progress.clone()
            })
            .unwrap()["phase"],
            "scanning"
        );
        let reasons = [
            (FolderZipSkipReason::Symlink, "symlink"),
            (FolderZipSkipReason::TooLarge, "tooLarge"),
            (FolderZipSkipReason::TooDeep, "tooDeep"),
            (FolderZipSkipReason::Unreadable, "unreadable"),
            (FolderZipSkipReason::InvalidName, "invalidName"),
        ];
        for (reason, text) in reasons {
            assert_eq!(serde_json::to_value(reason).unwrap(), text);
        }
        assert_eq!(
            serde_json::to_value(FolderZipAbortReason::DiskFull).unwrap(),
            "diskFull"
        );
        assert_eq!(
            serde_json::to_value(FolderZipAbortReason::ZipTooLarge).unwrap(),
            "zipTooLarge"
        );
        let skipped = FolderZipSkippedEntry {
            rel_path: "link".into(),
            reason: FolderZipSkipReason::Symlink,
            is_dir: true,
        };
        assert_eq!(serde_json::to_value(&skipped).unwrap()["relPath"], "link");
        assert_eq!(serde_json::to_value(&skipped).unwrap()["isDir"], true);

        let summary = FolderZipSummary {
            job_id: "job-1".into(),
            source_dir: "S".into(),
            target_path: "T".into(),
            root_name: "R".into(),
            files_count: 1,
            dirs_count: 2,
            bytes_total: 3,
            zip_bytes: 4,
            ignored_count: 5,
            skipped_count: 6,
            skipped: vec![skipped],
            skipped_truncated: true,
            cancelled: false,
            aborted_reason: Some(FolderZipAbortReason::DiskFull),
            not_processed_count: 7,
        };
        let json = serde_json::to_value(&summary).unwrap();
        for key in [
            "jobId",
            "sourceDir",
            "targetPath",
            "rootName",
            "filesCount",
            "dirsCount",
            "bytesTotal",
            "zipBytes",
            "ignoredCount",
            "skippedCount",
            "skipped",
            "skippedTruncated",
            "cancelled",
            "abortedReason",
            "notProcessedCount",
        ] {
            assert!(json.get(key).is_some(), "missing {key}");
        }
        assert_eq!(json["abortedReason"], "diskFull");
    }

    #[test]
    fn scan_order_ignores_dot_rules_and_roundtrip_extraction() {
        let dir = TestDir::new("scan");
        let source = dir.mkdir("Vault");
        let work = TestDir { path: source.clone() };
        work.write(".obsidian/x.md", b"obs");
        work.write("Adir/a.txt", b"adir");
        work.write("zdir/c.md", b"zdir");
        work.write(".gitignore", b"ignored.md\nignored_dir/\n");
        work.write("ignored.md", b"ignored");
        work.write("ignored_dir/secret.md", b"secret");
        work.write(".git/HEAD", b"git");
        work.write("node_modules/a.js", b"nm");
        work.write("dist/x", b"dist");
        work.write("build/x", b"build");
        work.write("target/x", b"target");
        work.write(".DS_Store", b"ds");
        work.write("Thumbs.db", b"thumbs");
        work.write(".noteva-tmp-abc", b"tmp");
        work.write("cached/CACHEDIR.TAG", b"Signature: 8a477f597d28d172789f06886806bc55");
        work.write("cached/data.bin", b"cached");
        work.write(".env", b"dotfile");
        work.write(".hidden", b"hidden");
        work.write("A.md", b"a");
        work.write("b.txt", b"b");

        let before = snapshot_tree(&source);
        let source_canon = fs::canonicalize(&source).unwrap();
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("Vault.zip");
        let (summary, events) = run_real(
            &source_canon,
            &target,
            "Vault",
            "job-scan",
            FolderZipLimits::production(),
        );
        let after = snapshot_tree(&source);

        assert_eq!(before, after, "source tree must be untouched");

        assert_eq!(summary.job_id, "job-scan");
        assert_eq!(summary.root_name, "Vault");
        assert_eq!(summary.files_count, 8);
        assert_eq!(summary.dirs_count, 3);
        assert_eq!(summary.bytes_total, 50);
        assert_eq!(summary.ignored_count, 11);
        assert_eq!(summary.skipped_count, 0);
        assert!(summary.skipped.is_empty());
        assert!(!summary.skipped_truncated);
        assert!(!summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(summary.zip_bytes, fs::metadata(&target).unwrap().len());
        assert!(temp_leftovers(&target_parent).is_empty());

        let entries = read_entries(&target);
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "Vault/",
                "Vault/.obsidian/",
                "Vault/.obsidian/x.md",
                "Vault/Adir/",
                "Vault/Adir/a.txt",
                "Vault/zdir/",
                "Vault/zdir/c.md",
                "Vault/.env",
                "Vault/.gitignore",
                "Vault/.hidden",
                "Vault/A.md",
                "Vault/b.txt",
            ]
        );
        assert_entry_names(&entries, "Vault");
        // A second export of the same unchanged fixture produces the same order.
        let target_again = target_parent.join("Vault-again.zip");
        let (summary_again, _) = run_real(
            &source_canon,
            &target_again,
            "Vault",
            "job-scan-again",
            FolderZipLimits::production(),
        );
        let names_again: Vec<String> = read_entries(&target_again)
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert_eq!(
            names_again,
            entries.iter().map(|entry| entry.name.clone()).collect::<Vec<_>>()
        );
        assert_eq!(summary_again.files_count, summary.files_count);
        for entry in &entries {
            if entry.is_dir {
                assert_eq!(entry.size, 0);
                assert_eq!(entry.compressed_size, 0);
                assert_eq!(entry.crc32, 0);
                assert!(entry.name.ends_with('/'));
                assert!(
                    entry.external_attrs & 0x10 != 0
                        || entry
                            .unix_mode
                            .map(|mode| mode & 0o170000 == 0o040000)
                            .unwrap_or(false),
                    "directory attrs missing for {}: {:#x} {:?}",
                    entry.name,
                    entry.external_attrs,
                    entry.unix_mode
                );
                assert!(entry.version_made_by.0 > 0);
            } else {
                assert_eq!(entry.crc32, crc32_ieee(&entry.data), "{}", entry.name);
            }
        }

        // Extract and verify exact tree equality.
        let extracted = dir.mkdir("extracted");
        extract_entries(&entries, "Vault", &extracted);
        let original = snapshot_tree(&source);
        let rebuilt = snapshot_tree(&extracted);
        // Expected source subset = fixture minus ignored items.
        let ignored_prefixes = [
            ".git", "node_modules", "dist", "build", "target", "ignored_dir", "cached",
        ];
        let ignored_files = [".DS_Store", "Thumbs.db", ".noteva-tmp-abc", "ignored.md"];
        let expected: BTreeMap<String, (bool, Vec<u8>, Option<SystemTime>)> = original
            .into_iter()
            .filter(|(rel, _)| {
                let first = rel.split('/').next().unwrap_or("");
                !ignored_prefixes.contains(&first) && !ignored_files.contains(&rel.as_str())
            })
            .map(|(rel, (is_dir, data, _))| (rel, (is_dir, data, None)))
            .collect();
        let rebuilt_no_time: BTreeMap<String, (bool, Vec<u8>, Option<SystemTime>)> = rebuilt
            .into_iter()
            .map(|(rel, (is_dir, data, _))| (rel, (is_dir, data, None)))
            .collect();
        assert_eq!(rebuilt_no_time, expected);

        // Progress: scanning then writing, same job id, writing counts bounded.
        assert!(!events.is_empty());
        assert!(events.iter().all(|event| event.job_id == "job-scan"));
        assert_eq!(events.first().unwrap().phase, FolderZipProgressPhase::Scanning);
        let scanning_last = events
            .iter()
            .rev()
            .find(|event| event.phase == FolderZipProgressPhase::Scanning)
            .unwrap();
        assert_eq!(scanning_last.processed, 11);
        assert_eq!(scanning_last.total, 11);
        assert!(scanning_last.current_rel_path.is_none());
        let writing_start = events
            .iter()
            .find(|event| event.phase == FolderZipProgressPhase::Writing)
            .unwrap();
        assert_eq!(writing_start.processed, 0);
        assert_eq!(writing_start.total, 11);
        for event in &events {
            if event.phase == FolderZipProgressPhase::Writing {
                assert!(event.processed <= event.total);
                assert!(event.bytes_done <= event.bytes_total);
            }
        }
        let last = events.last().unwrap();
        assert_eq!(last.phase, FolderZipProgressPhase::Writing);
        assert_eq!(last.processed, 11);
        assert_eq!(last.bytes_done, summary.bytes_total);
        // Wait: bytes_done counts streamed file bytes, which equals bytes_total.
        assert_eq!(last.total, 11);
    }

    #[test]
    fn empty_folder_only_root_entry_and_unicode_flags() {
        let dir = TestDir::new("empty");
        let source = dir.mkdir("空 文件夹 😀");
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("empty.zip");
        let source_canon = fs::canonicalize(&source).unwrap();
        let (summary, events) = run_real(
            &source_canon,
            &target,
            "空 文件夹 😀",
            "job-empty",
            FolderZipLimits::production(),
        );
        assert_eq!(summary.files_count, 0);
        assert_eq!(summary.dirs_count, 0);
        assert_eq!(summary.bytes_total, 0);
        assert!(summary.zip_bytes > 0);
        assert!(!summary.cancelled);
        assert_eq!(summary.not_processed_count, 0);
        let entries = read_entries(&target);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "空 文件夹 😀/");
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].flags & 0x0800, 0x0800);
        assert!(events
            .iter()
            .any(|event| event.phase == FolderZipProgressPhase::Writing && event.total == 0));
    }

    #[test]
    fn stored_extensions_deflate_fallback_and_utf8_flag() {
        let dir = TestDir::new("methods");
        let source = dir.mkdir("Methods");
        let work = TestDir { path: source.clone() };
        for ext in STORED_EXTENSIONS {
            work.write(
                &format!("media_{ext}.{ext}"),
                format!("payload-{ext}-{}", "x".repeat(16)).as_bytes(),
            );
        }
        work.write("UPPER.PNG", b"png-upper");
        work.write("note.md", &vec![b'a'; 4096]);
        work.write("plain.txt", &vec![b'b'; 4096]);
        work.write("中文 空格 😀.md", b"unicode-content");
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("methods.zip");
        let source_canon = fs::canonicalize(&source).unwrap();
        let (summary, _) = run_real(
            &source_canon,
            &target,
            "Methods",
            "job-methods",
            FolderZipLimits::production(),
        );
        assert_eq!(summary.files_count, STORED_EXTENSIONS.len() + 4);
        assert_eq!(summary.skipped_count, 0);
        let entries = read_entries(&target);
        let by_name: BTreeMap<&str, &ReadEntry> =
            entries.iter().map(|entry| (entry.name.as_str(), entry)).collect();
        let raw = fs::read(&target).unwrap();
        for ext in STORED_EXTENSIONS {
            let name = format!("Methods/media_{ext}.{ext}");
            let entry = by_name.get(name.as_str()).expect(&name);
            assert_eq!(entry.method, CompressionMethod::Stored, "{name}");
            assert_eq!(entry.flags & 0x0008, 0, "stored bit 3 {name}");
            let local_flags = le_u16(&raw, entry.header_start as usize + 6);
            assert_eq!(local_flags & 0x0008, 0, "stored local bit 3 {name}");
            assert_eq!(entry.data, format!("payload-{ext}-{}", "x".repeat(16)).as_bytes());
            assert!(!entry.is_dir);
            assert_eq!(entry.unix_mode.map(|mode| mode & 0o200 != 0), Some(true));
        }
        let upper = by_name.get("Methods/UPPER.PNG").unwrap();
        assert_eq!(upper.method, CompressionMethod::Stored);
        assert_eq!(upper.data, b"png-upper");

        for (name, byte) in [("Methods/note.md", b'a'), ("Methods/plain.txt", b'b')] {
            let entry = by_name.get(name).unwrap();
            assert_eq!(entry.method, CompressionMethod::Deflated, "{name}");
            assert_eq!(entry.size, 4096);
            assert!(entry.compressed_size < entry.size);
            assert_eq!(entry.data, vec![byte; 4096]);
            assert_eq!(entry.crc32, crc32_ieee(&entry.data));
            let local_flags = le_u16(&raw, entry.header_start as usize + 6);
            assert_eq!(local_flags & 0x0008, 0, "local bit 3 {name}");
            assert_eq!(entry.flags & 0x0008, 0, "central bit 3 {name}");
        }

        let unicode = by_name.get("Methods/中文 空格 😀.md").unwrap();
        assert_eq!(unicode.raw_name, "Methods/中文 空格 😀.md".as_bytes());
        assert_eq!(unicode.flags & 0x0800, 0x0800);
        let local_flags = le_u16(&raw, unicode.header_start as usize + 6);
        assert_eq!(local_flags & 0x0800, 0x0800);
        assert_eq!(unicode.data, b"unicode-content");
        // ASCII names let the crate decide bit 11 (unset); AC-13 accepts this.
        let ascii = by_name.get("Methods/UPPER.PNG").unwrap();
        assert_eq!(ascii.flags & 0x0800, 0);
        // No hidden metadata entries.
        for entry in &entries {
            let lower = entry.name.to_ascii_lowercase();
            assert!(!lower.contains(".noteva-"), "{}", entry.name);
            assert!(!lower.contains("__macosx"), "{}", entry.name);
            assert!(!lower.ends_with(".ds_store"), "{}", entry.name);
        }
        let _ = (STORED_EXTENSIONS, is_stored_extension("A.PNG"));
    }

    #[test]
    fn timestamps_clamp_and_readonly_has_no_write_bits() {
        // Direct conversion checks.
        assert_eq!(dos_datetime(None).datepart(), DateTime::from_date_and_time(1980, 1, 1, 0, 0, 0).unwrap().datepart());
        let before_epoch = UNIX_EPOCH - Duration::from_secs(3600);
        assert_eq!(
            dos_datetime(Some(before_epoch)),
            DateTime::from_date_and_time(1980, 1, 1, 0, 0, 0).unwrap()
        );
        let far_future = UNIX_EPOCH + Duration::from_secs(5_000_000_000);
        assert_eq!(
            dos_datetime(Some(far_future)),
            DateTime::from_date_and_time(2107, 12, 31, 23, 59, 58).unwrap()
        );
        let dated_secs = (days_from_civil(2024, 5, 6) * 86_400 + 7 * 3600 + 8 * 60 + 10) as u64;
        let dated_time = UNIX_EPOCH + Duration::from_secs(dated_secs);
        assert_eq!(
            dos_datetime(Some(dated_time)),
            DateTime::from_date_and_time(2024, 5, 6, 7, 8, 10).unwrap()
        );

        let dir = TestDir::new("times");
        let source = dir.mkdir("Times");
        let old = dir.write("Times/old.txt", b"old");
        let dated = dir.write("Times/dated.txt", b"dated");
        let readonly_file = dir.write("Times/readonly.txt", b"readonly");
        let set_modified = |path: &Path, time: SystemTime| {
            let file = fs::OpenOptions::new().write(true).open(path).unwrap();
            file.set_times(FileTimes::new().set_modified(time)).unwrap();
            file.sync_all().unwrap();
        };
        set_modified(&old, UNIX_EPOCH);
        set_modified(&dated, dated_time);
        let mut perms = fs::metadata(&readonly_file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&readonly_file, perms).unwrap();

        let target_parent = dir.mkdir("out");
        let target = target_parent.join("times.zip");
        let source_canon = fs::canonicalize(&source).unwrap();
        let (summary, _) = run_real(
            &source_canon,
            &target,
            "Times",
            "job-times",
            FolderZipLimits::production(),
        );
        assert_eq!(summary.files_count, 3);
        let entries = read_entries(&target);
        let by_name: BTreeMap<&str, &ReadEntry> =
            entries.iter().map(|entry| (entry.name.as_str(), entry)).collect();
        assert_eq!(
            by_name["Times/old.txt"].mtime,
            Some(DateTime::from_date_and_time(1980, 1, 1, 0, 0, 0).unwrap())
        );
        assert_eq!(
            by_name["Times/dated.txt"].mtime,
            Some(DateTime::from_date_and_time(2024, 5, 6, 7, 8, 10).unwrap())
        );
        // FAT/DOS timestamps have 2-second precision; odd seconds are floored.
        let ro = by_name["Times/readonly.txt"];
        assert!(ro.is_read_only, "read-only file reported writable");
        assert_eq!(ro.unix_mode.map(|mode| mode & 0o222), Some(0));
        assert_eq!(ro.external_attrs >> 16 & 0o222, 0);
        if cfg!(windows) {
            assert_ne!(ro.external_attrs & 0x01, 0, "DOS read-only bit missing");
        }
        let normal = by_name["Times/old.txt"];
        assert!(!normal.is_read_only);
        assert_ne!(normal.external_attrs >> 16 & 0o200, 0);
    }

    #[test]
    fn zip64_forced_structure_and_readback() {
        let dir = TestDir::new("zip64");
        let source = dir.mkdir("Vault");
        let work = TestDir { path: source.clone() };
        work.write("a.txt", b"hello zip64");
        work.write("sub/b.md", b"nested");
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("zip64.zip");
        let source_canon = fs::canonicalize(&source).unwrap();
        let limits = FolderZipLimits {
            max_file_bytes: MAX_ZIP_FILE_BYTES,
            max_depth: MAX_ZIP_DEPTH,
            force_zip64: true,
        };
        let (summary, _) = run_real(&source_canon, &target, "Vault", "job-zip64", limits);
        assert!(!summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.files_count, 2);
        assert_eq!(summary.dirs_count, 1);
        assert_eq!(summary.zip_bytes, fs::metadata(&target).unwrap().len());

        let entries = read_entries(&target);
        let by_name: BTreeMap<&str, &ReadEntry> =
            entries.iter().map(|entry| (entry.name.as_str(), entry)).collect();
        assert_eq!(by_name["Vault/a.txt"].data, b"hello zip64");
        assert_eq!(by_name["Vault/sub/b.md"].data, b"nested");
        let raw = fs::read(&target).unwrap();
        let file_entry = by_name["Vault/a.txt"];
        assert!(
            local_extra_ids(&raw, file_entry.header_start as usize).contains(&0x0001),
            "local ZIP64 extra missing"
        );
        assert!(
            central_extra_ids(&raw, file_entry.central_start as usize).contains(&0x0001),
            "central ZIP64 extra missing"
        );
        assert!(
            file_entry.version_needed >= 45,
            "version needed {}",
            file_entry.version_needed
        );
        assert!(contains_signature(&raw, b"PK\x06\x06"), "EOCD64 record missing");
        assert!(contains_signature(&raw, b"PK\x06\x07"), "ZIP64 locator missing");
        assert!(contains_signature(&raw, b"PK\x05\x06"), "classic EOCD missing");
    }

    #[test]
    fn symlinks_and_junctions_are_skipped_not_followed() {
        use crate::allowed::test_support::{
            assert_symlink_decision_fallback, try_create_dir_link, try_create_file_symlink,
        };

        let dir = TestDir::new("links");
        let source = dir.mkdir("Vault");
        let work = TestDir { path: source.clone() };
        work.write("real/a.txt", b"real-file");
        work.write("sub/b.md", b"sub-file");
        let file_link = source.join("link.txt");
        let file_link_ok = try_create_file_symlink(&file_link, &source.join("real/a.txt"));
        let dir_link = source.join("linkdir");
        let dir_link_ok = try_create_dir_link(&dir_link, &source.join("sub"));

        let target_parent = dir.mkdir("out");
        let target = target_parent.join("links.zip");
        let source_canon = fs::canonicalize(&source).unwrap();
        let (summary, _) = run_real(
            &source_canon,
            &target,
            "Vault",
            "job-links",
            FolderZipLimits::production(),
        );
        let entries = read_entries(&target);
        let names: BTreeSet<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        let expected_files = 2usize;
        let expected_dirs = 2usize;
        let mut expected_skipped = 0usize;
        if file_link_ok {
            expected_skipped += 1;
            assert!(summary.skipped.iter().any(|skip| {
                skip.rel_path == "link.txt"
                    && skip.reason == FolderZipSkipReason::Symlink
                    && !skip.is_dir
            }));
            assert!(!names.contains("Vault/link.txt"));
        } else {
            assert_symlink_decision_fallback();
        }
        if dir_link_ok {
            expected_skipped += 1;
            assert!(summary.skipped.iter().any(|skip| {
                skip.rel_path == "linkdir"
                    && skip.reason == FolderZipSkipReason::Symlink
                    && skip.is_dir
            }));
            assert!(!names.iter().any(|name| name.starts_with("Vault/linkdir")));
        } else {
            assert_symlink_decision_fallback();
        }
        assert_eq!(summary.files_count, expected_files);
        assert_eq!(summary.dirs_count, expected_dirs);
        assert_eq!(summary.skipped_count, expected_skipped);
        assert_eq!(by_name_data(&entries, "Vault/real/a.txt"), b"real-file");
        assert_eq!(by_name_data(&entries, "Vault/sub/b.md"), b"sub-file");
        assert_eq!(summary.not_processed_count, 0);
    }

    fn by_name_data<'a>(entries: &'a [ReadEntry], name: &str) -> &'a [u8] {
        entries
            .iter()
            .find(|entry| entry.name == name)
            .map(|entry| entry.data.as_slice())
            .unwrap_or_else(|| panic!("missing entry {name}"))
    }

    #[test]
    fn limits_skip_too_large_and_too_deep_without_expanding_subtree() {
        let dir = TestDir::new("limits");
        let source = dir.mkdir("Vault");
        let work = TestDir { path: source.clone() };
        work.write("big.bin", &[0u8; 32]);
        work.write("small.txt", b"tiny");
        work.write("sub/ok.txt", b"ok");
        work.write("sub/deeper/deep.txt", b"deep");
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("limits.zip");
        let source_canon = fs::canonicalize(&source).unwrap();
        let limits = FolderZipLimits {
            max_file_bytes: 16,
            max_depth: 1,
            force_zip64: false,
        };
        let (summary, _) = run_real(&source_canon, &target, "Vault", "job-limits", limits);
        assert_eq!(summary.files_count, 2);
        assert_eq!(summary.dirs_count, 1);
        assert_eq!(summary.bytes_total, (b"tiny".len() + b"ok".len()) as u64);
        assert_eq!(summary.skipped_count, 2);
        assert!(summary.skipped.iter().any(|skip| {
            skip.rel_path == "big.bin"
                && skip.reason == FolderZipSkipReason::TooLarge
                && !skip.is_dir
        }));
        assert!(summary.skipped.iter().any(|skip| {
            skip.rel_path == "sub/deeper"
                && skip.reason == FolderZipSkipReason::TooDeep
                && skip.is_dir
        }));
        let entries = read_entries(&target);
        let names: BTreeSet<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert!(names.contains("Vault/small.txt"));
        assert!(names.contains("Vault/sub/ok.txt"));
        assert!(!names.contains("Vault/big.bin"));
        assert!(!names.iter().any(|name| name.contains("deeper") || name.contains("deep.txt")));
        assert_eq!(summary.not_processed_count, 0);
    }

    #[test]
    fn skipped_list_caps_at_200_but_count_is_accurate() {
        let mut collector = SkipCollector::default();
        for index in 0..MAX_ZIP_SKIP_LIST {
            collector.push(format!("f{index}"), FolderZipSkipReason::TooLarge, false);
        }
        assert_eq!(collector.total, 200);
        assert_eq!(collector.entries.len(), 200);
        assert!(!collector.truncated);
        collector.push("overflow".into(), FolderZipSkipReason::TooLarge, false);
        collector.push("overflow2".into(), FolderZipSkipReason::TooLarge, false);
        assert_eq!(collector.total, 202);
        assert_eq!(collector.entries.len(), 200);
        assert!(collector.truncated);
        assert!(!collector.entries.iter().any(|entry| entry.rel_path == "overflow"));

        let dir = TestDir::new("cap");
        let source = dir.mkdir("Vault");
        let work = TestDir { path: source.clone() };
        for index in 0..205 {
            work.write(&format!("file_{index:03}.txt"), b"nonempty");
        }
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("cap.zip");
        let source_canon = fs::canonicalize(&source).unwrap();
        let limits = FolderZipLimits {
            max_file_bytes: 0,
            max_depth: MAX_ZIP_DEPTH,
            force_zip64: false,
        };
        let (summary, _) = run_real(&source_canon, &target, "Vault", "job-cap", limits);
        assert_eq!(summary.files_count, 0);
        assert_eq!(summary.dirs_count, 0);
        assert_eq!(summary.skipped.len(), MAX_ZIP_SKIP_LIST);
        assert_eq!(summary.skipped_count, 205);
        assert!(summary.skipped_truncated);
        assert!(summary.skipped.iter().all(|skip| skip.reason == FolderZipSkipReason::TooLarge));
        let entries = read_entries(&target);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "Vault/");
    }

    #[test]
    fn runtime_missing_file_after_plan_is_skipped_and_continues() {
        let dir = TestDir::new("runtime");
        let source = dir.join("Vault");
        let work = TestDir { path: source.clone() };
        work.write("a_keep.txt", b"keep");
        work.write("b_gone.txt", b"gone");
        work.write("c_keep.md", b"more");
        let source_canon = fs::canonicalize(&source).unwrap();
        let cancel = AtomicBool::new(false);
        let mut events = Vec::new();
        let mut progress = |payload: FolderZipProgress| events.push(payload);
        let plan = plan_folder_zip(
            &source_canon,
            "Vault",
            "job-runtime",
            &cancel,
            &FolderZipLimits::production(),
            &mut progress,
        )
        .unwrap();
        fs::remove_file(source_canon.join("b_gone.txt")).unwrap();
        let target = dir.join("runtime.zip");
        let mut file = File::create(&target).unwrap();
        let outcome = write_folder_zip(
            &mut file,
            &plan,
            "job-runtime",
            &cancel,
            &FolderZipLimits::production(),
            &mut progress,
        );
        drop(file);
        assert!(outcome.stop.is_none(), "unexpected stop {:?}", outcome.stop);
        assert_eq!(outcome.files_count, 2);
        assert_eq!(outcome.dirs_count, 0);
        assert_eq!(outcome.processed, 3);
        assert_eq!(outcome.skipped.total, 1);
        assert_eq!(outcome.skipped.entries[0].rel_path, "b_gone.txt");
        assert_eq!(outcome.skipped.entries[0].reason, FolderZipSkipReason::Unreadable);
        let entries = read_entries(&target);
        let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, vec!["Vault/", "Vault/a_keep.txt", "Vault/c_keep.md"]);
        assert_eq!(by_name_data(&entries, "Vault/a_keep.txt"), b"keep");
        assert_eq!(by_name_data(&entries, "Vault/c_keep.md"), b"more");
    }

    #[test]
    fn existing_target_replaced_atomically_and_source_untouched() {
        let dir = TestDir::new("atomic");
        let source = dir.mkdir("Vault");
        let work = TestDir { path: source.clone() };
        work.write("a.md", b"content");
        work.write("sub/b.txt", b"more");
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("out.zip");
        fs::write(&target, b"OLD-ZIP-CONTENT").unwrap();
        let before = snapshot_tree(&source);
        let source_canon = fs::canonicalize(&source).unwrap();
        let (summary, _) = run_real(
            &source_canon,
            &target,
            "Vault",
            "job-atomic",
            FolderZipLimits::production(),
        );
        assert!(!summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        let data = fs::read(&target).unwrap();
        assert_ne!(data, b"OLD-ZIP-CONTENT");
        assert!(data.starts_with(b"PK\x03\x04"));
        assert!(temp_leftovers(&target_parent).is_empty());
        assert_eq!(before, snapshot_tree(&source));
        let entries = read_entries(&target);
        assert_eq!(by_name_data(&entries, "Vault/a.md"), b"content");
        assert_eq!(by_name_data(&entries, "Vault/sub/b.txt"), b"more");
    }

    #[test]
    fn cancel_during_write_returns_summary_and_cleans_temp() {
        let dir = TestDir::new("cancel-write");
        let source = dir.mkdir("Vault");
        let work = TestDir { path: source.clone() };
        work.write("a_big.bin", &incompressible_bytes(700 * 1024));
        work.write("b.txt", b"b");
        work.write("c.txt", b"c");
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("cancel.zip");
        let source_canon = fs::canonicalize(&source).unwrap();
        let cancel = AtomicBool::new(false);
        let input = FolderZipCoreInput {
            job_id: "job-cancel-write",
            source: &source_canon,
            target: &target,
            root_name: "Vault",
            source_display: "S",
            target_display: "T",
        };
        let mut events = Vec::new();
        let mut progress = |payload: FolderZipProgress| events.push(payload);
        let mut factory = ThresholdCancelFactory {
            cancel: &cancel,
            after: 128 * 1024,
        };
        let mut publisher = ZipTempPublisher;
        let summary = export_folder_zip_core(
            &input,
            &cancel,
            &FolderZipLimits::production(),
            &mut progress,
            &mut factory,
            &mut publisher,
        )
        .unwrap();
        assert!(summary.cancelled);
        assert!(summary.aborted_reason.is_none());
        assert_eq!(summary.zip_bytes, 0);
        assert_eq!(summary.files_count, 0);
        assert_eq!(summary.dirs_count, 0);
        assert_eq!(summary.not_processed_count, 3);
        assert!(!target.exists());
        assert!(temp_leftovers(&target_parent).is_empty());
        assert!(events
            .iter()
            .any(|event| event.phase == FolderZipProgressPhase::Writing && event.processed == 0));
    }

    #[test]
    fn cancel_before_publish_after_sync_blocks_rename() {
        struct CancelAfterWriteFactory<'a> {
            cancel: &'a AtomicBool,
        }
        struct CancelAfterWriteWriter<'a> {
            file: &'a mut File,
            cancel: &'a AtomicBool,
        }
        impl Write for CancelAfterWriteWriter<'_> {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.file.write(buf)
            }
            fn flush(&mut self) -> io::Result<()> {
                self.file.flush()
            }
        }
        impl Seek for CancelAfterWriteWriter<'_> {
            fn seek(&mut self, pos: io::SeekFrom) -> io::Result<u64> {
                self.file.seek(pos)
            }
        }
        impl Drop for CancelAfterWriteWriter<'_> {
            fn drop(&mut self) {
                self.cancel.store(true, Ordering::SeqCst);
            }
        }
        impl<'f> TempZipWriterFactory for CancelAfterWriteFactory<'f> {
            type Writer<'a> = CancelAfterWriteWriter<'a>
            where
                Self: 'a;

            fn wrap<'a>(&'a mut self, file: &'a mut File) -> Self::Writer<'a> {
                CancelAfterWriteWriter {
                    file,
                    cancel: self.cancel,
                }
            }
        }

        let dir = TestDir::new("cancel-publish");
        let source = dir.mkdir("Vault");
        dir.write("Vault/a.txt", b"a");
        dir.write("Vault/b.txt", b"b");
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("cancel.zip");
        fs::write(&target, b"OLD").unwrap();
        let source_canon = fs::canonicalize(&source).unwrap();
        let cancel = AtomicBool::new(false);
        let input = FolderZipCoreInput {
            job_id: "job-cancel-publish",
            source: &source_canon,
            target: &target,
            root_name: "Vault",
            source_display: "S",
            target_display: "T",
        };
        let mut factory = CancelAfterWriteFactory { cancel: &cancel };
        let mut publisher = ZipTempPublisher;
        let summary = export_folder_zip_core(
            &input,
            &cancel,
            &FolderZipLimits::production(),
            &mut |_| {},
            &mut factory,
            &mut publisher,
        )
        .unwrap();
        assert!(summary.cancelled, "cancel after fsync must block publish");
        assert_eq!(summary.zip_bytes, 0);
        assert_eq!(summary.files_count, 2);
        assert_eq!(summary.not_processed_count, 0);
        assert_eq!(fs::read(&target).unwrap(), b"OLD", "target must stay untouched");
        assert!(temp_leftovers(&target_parent).is_empty());
    }

    #[test]
    fn disk_full_maps_to_summary_and_preserves_old_target() {
        struct FaultyFactory {
            fail_after: u64,
        }
        struct FaultyWriter<'a> {
            file: &'a mut File,
            written: u64,
            fail_after: u64,
        }
        fn disk_full_error() -> io::Error {
            io::Error::new(io::ErrorKind::StorageFull, "injected disk full")
        }
        impl Write for FaultyWriter<'_> {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                if self.written >= self.fail_after {
                    return Err(disk_full_error());
                }
                let limit = usize::try_from(self.fail_after - self.written).unwrap_or(buf.len());
                let slice = &buf[..buf.len().min(limit)];
                let written = self.file.write(slice)?;
                self.written += written as u64;
                Ok(written)
            }
            fn flush(&mut self) -> io::Result<()> {
                self.file.flush()
            }
        }
        impl Seek for FaultyWriter<'_> {
            fn seek(&mut self, pos: io::SeekFrom) -> io::Result<u64> {
                self.file.seek(pos)
            }
        }
        impl TempZipWriterFactory for FaultyFactory {
            type Writer<'a> = FaultyWriter<'a>;

            fn wrap<'a>(&'a mut self, file: &'a mut File) -> Self::Writer<'a> {
                FaultyWriter {
                    file,
                    written: 0,
                    fail_after: self.fail_after,
                }
            }
        }

        let dir = TestDir::new("disk-full");
        let source = dir.mkdir("Vault");
        dir.write("Vault/a.txt", &incompressible_bytes(64 * 1024));
        dir.write("Vault/b.txt", b"second");
        let target_parent = dir.mkdir("out");
        let target = target_parent.join("full.zip");
        fs::write(&target, b"OLD-ZIP").unwrap();
        let source_canon = fs::canonicalize(&source).unwrap();
        let cancel = AtomicBool::new(false);
        let input = FolderZipCoreInput {
            job_id: "job-disk-full",
            source: &source_canon,
            target: &target,
            root_name: "Vault",
            source_display: "S",
            target_display: "T",
        };
        let mut events = Vec::new();
        let mut progress = |payload: FolderZipProgress| events.push(payload);
        let mut factory = FaultyFactory { fail_after: 120 };
        let mut publisher = ZipTempPublisher;
        let summary = export_folder_zip_core(
            &input,
            &cancel,
            &FolderZipLimits::production(),
            &mut progress,
            &mut factory,
            &mut publisher,
        )
        .unwrap();
        assert!(!summary.cancelled);
        assert_eq!(summary.aborted_reason, Some(FolderZipAbortReason::DiskFull));
        assert_eq!(summary.zip_bytes, 0);
        assert_eq!(summary.files_count, 0, "{summary:?}");
        assert_eq!(summary.dirs_count, 0, "{summary:?}");
        assert_eq!(summary.not_processed_count, 2);
        assert_eq!(fs::read(&target).unwrap(), b"OLD-ZIP");
        assert!(temp_leftovers(&target_parent).is_empty());
        assert!(events
            .iter()
            .any(|event| event.phase == FolderZipProgressPhase::Writing && event.processed == 0));
    }

    #[test]
    fn two_concurrent_jobs_are_isolated_and_cancel_is_independent() {
        let dir = TestDir::new("concurrent");
        let source_a = dir.mkdir("SourceA");
        let source_b = dir.mkdir("SourceB");
        let work_a = TestDir { path: source_a.clone() };
        let work_b = TestDir { path: source_b.clone() };
        work_a.write("a0_big.bin", &incompressible_bytes(800 * 1024));
        work_a.write("a2.txt", b"a2");
        work_b.write("b.txt", b"bee");
        work_b.write("b2.md", b"bee2");
        let out = dir.mkdir("out");
        let target_a = out.join("a.zip");
        let target_b = out.join("b.zip");
        let source_a_canon = fs::canonicalize(&source_a).unwrap();
        let source_b_canon = fs::canonicalize(&source_b).unwrap();

        let result = std::thread::scope(|scope| {
            let handle_a = scope.spawn(|| {
                let cancel = AtomicBool::new(false);
                let input = FolderZipCoreInput {
                    job_id: "job-a",
                    source: &source_a_canon,
                    target: &target_a,
                    root_name: "SourceA",
                    source_display: "SA",
                    target_display: "TA",
                };
                let mut events = Vec::new();
                let mut progress = |payload: FolderZipProgress| events.push(payload);
                let mut factory = ThresholdCancelFactory {
                    cancel: &cancel,
                    after: 128 * 1024,
                };
                let mut publisher = ZipTempPublisher;
                let summary = export_folder_zip_core(
                    &input,
                    &cancel,
                    &FolderZipLimits::production(),
                    &mut progress,
                    &mut factory,
                    &mut publisher,
                )
                .unwrap();
                (summary, events)
            });
            let handle_b = scope.spawn(|| {
                let cancel = AtomicBool::new(false);
                let input = FolderZipCoreInput {
                    job_id: "job-b",
                    source: &source_b_canon,
                    target: &target_b,
                    root_name: "SourceB",
                    source_display: "SB",
                    target_display: "TB",
                };
                let mut events = Vec::new();
                let mut progress = |payload: FolderZipProgress| events.push(payload);
                let mut factory = DirectZipWriterFactory;
                let mut publisher = ZipTempPublisher;
                let summary = export_folder_zip_core(
                    &input,
                    &cancel,
                    &FolderZipLimits::production(),
                    &mut progress,
                    &mut factory,
                    &mut publisher,
                )
                .unwrap();
                (summary, events)
            });
            (handle_a.join().unwrap(), handle_b.join().unwrap())
        });
        let ((summary_a, events_a), (summary_b, events_b)) = result;
        assert!(summary_a.cancelled);
        assert_eq!(summary_a.job_id, "job-a");
        assert_eq!(summary_a.zip_bytes, 0);
        assert!(!target_a.exists());
        assert_eq!(summary_a.not_processed_count, 2);
        assert_eq!(summary_a.files_count, 0);
        assert!(!summary_b.cancelled);
        assert_eq!(summary_b.job_id, "job-b");
        assert!(summary_b.aborted_reason.is_none());
        assert_eq!(summary_b.files_count, 2);
        assert!(target_b.exists());
        assert!(events_a.iter().all(|event| event.job_id == "job-a"));
        assert!(events_b.iter().all(|event| event.job_id == "job-b"));
        let entries_b = read_entries(&target_b);
        assert_eq!(by_name_data(&entries_b, "SourceB/b.txt"), b"bee");
        assert_eq!(by_name_data(&entries_b, "SourceB/b2.md"), b"bee2");
        assert!(temp_leftovers(&out).is_empty());
    }
}
