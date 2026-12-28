//! Folder overview: one batch IPC that lists a directory's subfolders and
//! overview-eligible text files, with a capped Markdown prefix per file so the
//! editor's overview view can render summaries and word samples without a
//! round-trip per file. Also stores the small folder-overview preference blob
//! (`viewMode` + per-directory sort) in `app_settings`.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::allowed::AllowedPaths;
use crate::error::AppError;
use crate::fs::atomic::modified_ms;
use crate::fs::ignore::IgnoreStack;
use crate::security::display_root_path;
use crate::AppState;

use super::paths::{
    is_markdown_name, read_note_prefix_capped, summarize_note_prefix, NOTE_SUMMARY_BYTE_CAP,
};
use super::run_blocking;

/// Prefix byte cap for Markdown summaries and word samples. Reuses the note
/// summary cap so both commands agree on how much of a note is ever previewed.
pub(crate) const OVERVIEW_PREFIX_BYTE_CAP: usize = NOTE_SUMMARY_BYTE_CAP;
/// Hard cap on listed files for a single non-recursive directory.
pub(crate) const OVERVIEW_MAX_FILES: usize = 2000;
/// Hard cap on listed files for a recursive (flat) walk.
pub(crate) const OVERVIEW_RECURSIVE_MAX_FILES: usize = 500;
/// Visited-entry cap for the recursive note count shown on folder cards.
pub(crate) const OVERVIEW_FOLDER_COUNT_CAP: usize = 10_000;
/// Maximum directory depth below `rel_dir` for recursive walks and counts.
pub(crate) const OVERVIEW_MAX_DEPTH: usize = 16;
/// Maximum number of in-memory cached Markdown prefixes.
pub(crate) const OVERVIEW_CACHE_MAX_ENTRIES: usize = 2000;
/// Approximate total byte budget for cached `word_sample` strings.
pub(crate) const OVERVIEW_CACHE_MAX_WORD_BYTES: usize = 16 * 1024 * 1024;
/// Maximum stored per-directory sort preferences.
const OVERVIEW_MAX_FOLDER_SORTS: usize = 200;
/// Maximum accepted key length for a stored per-directory sort preference.
const OVERVIEW_MAX_SORT_KEY_LEN: usize = 4096;

/// Extensions listed as `text` in the folder overview. Mirrors `CODE_EXTS` in
/// `src/core/fileKind.ts` (46 entries) plus `txt`, `text`, `log`, `csv`, and
/// `tsv` (51 total). Markdown (`md`/`markdown`) is classified separately.
/// `svg` stays a text/code file; `dockerfile`/`makefile` are matched by
/// extension-less file name instead of extension.
pub(crate) const OVERVIEW_TEXT_EXTS: &[&str] = &[
    "sql", "py", "pyw", "js", "mjs", "cjs", "jsx", "ts", "tsx", "json", "jsonc", "html", "htm",
    "xml", "svg", "css", "scss", "less", "yaml", "yml", "toml", "ini", "conf", "sh", "bash",
    "zsh", "bat", "ps1", "java", "kt", "go", "rs", "c", "h", "cpp", "hpp", "cs", "php", "rb",
    "swift", "lua", "r", "vue", "svelte", "dockerfile", "makefile", "txt", "text", "log", "csv",
    "tsv",
];

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OverviewSort {
    pub key: String,
    pub dir: String,
}

impl Default for OverviewSort {
    fn default() -> Self {
        Self {
            key: "name".to_string(),
            dir: "asc".to_string(),
        }
    }
}

const OVERVIEW_SORT_KEYS: &[&str] = &["name", "modified", "size", "words"];
const OVERVIEW_SORT_DIRS: &[&str] = &["asc", "desc"];

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FolderOverviewPrefs {
    pub version: u32,
    pub view_mode: String,
    pub folder_sorts: BTreeMap<String, OverviewSort>,
}

impl Default for FolderOverviewPrefs {
    fn default() -> Self {
        Self {
            version: 1,
            view_mode: "card".to_string(),
            folder_sorts: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FolderOverviewOptions {
    pub include_summaries: bool,
    pub recursive: bool,
    pub max_entries: Option<usize>,
}

impl Default for FolderOverviewOptions {
    fn default() -> Self {
        Self {
            include_summaries: true,
            recursive: false,
            max_entries: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderOverviewFolder {
    pub name: String,
    /// Relative to the overview root, "/" separated.
    pub rel_dir: String,
    /// Directory's own mtime (Unix ms), matching the sidebar tree scan.
    pub modified_ms: u64,
    /// Recursive `.md`/`.markdown` count below this folder.
    pub note_count: u32,
    pub note_count_truncated: bool,
    /// Present only when the folder itself could not be listed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unreadable: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderOverviewFile {
    pub name: String,
    /// Relative to the overview root, "/" separated.
    pub rel_path: String,
    /// Lowercase extension without the dot; "" when the name has none.
    pub file_type: String,
    /// `"markdown"` or `"text"`.
    pub kind: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
    pub summary: Option<String>,
    /// `sizeBytes > OVERVIEW_PREFIX_BYTE_CAP`.
    pub summary_truncated: bool,
    /// Capped UTF-8 prefix (BOM stripped, newlines normalized); Markdown only.
    pub word_sample: Option<String>,
    /// `sizeBytes > OVERVIEW_PREFIX_BYTE_CAP`.
    pub word_count_truncated: bool,
    pub readable: bool,
    pub is_symlink: bool,
    pub link_broken: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderOverviewPayload {
    /// Authorized canonical root path, display form (no `\\?\` prefix).
    pub root_path: String,
    /// Normalized directory relative to the root ("" = root).
    pub rel_dir: String,
    pub recursive: bool,
    pub generated_at: u64,
    pub folders: Vec<FolderOverviewFolder>,
    pub files: Vec<FolderOverviewFile>,
    pub total_folders: usize,
    pub total_files: usize,
    pub skipped_files: usize,
    pub truncated: bool,
}

#[tauri::command]
pub async fn read_folder_overview(
    app: AppHandle,
    root_path: String,
    rel_dir: String,
    options: Option<FolderOverviewOptions>,
) -> Result<FolderOverviewPayload, AppError> {
    let options = options.unwrap_or_default();
    run_blocking(move || {
        let state = app.state::<AppState>();
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        build_folder_overview(&allowed, &root_path, &rel_dir, options)
    })
    .await
}

#[tauri::command]
pub async fn get_folder_overview_prefs(app: AppHandle) -> Result<FolderOverviewPrefs, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let raw = {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.get_folder_overview_prefs_json()?
        };
        Ok(parse_folder_overview_prefs(raw.as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn set_folder_overview_prefs(
    app: AppHandle,
    prefs: FolderOverviewPrefs,
) -> Result<(), AppError> {
    let normalized = normalize_folder_overview_prefs(prefs);
    let json = serde_json::to_string(&normalized)
        .map_err(|err| AppError::InvalidPath(format!("Serialize overview prefs: {err}")))?;
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_folder_overview_prefs_json(&json)
    })
    .await
}

fn parse_folder_overview_prefs(raw: Option<&str>) -> FolderOverviewPrefs {
    let Some(raw) = raw else {
        return FolderOverviewPrefs::default();
    };
    match serde_json::from_str::<FolderOverviewPrefs>(raw) {
        Ok(prefs) => normalize_folder_overview_prefs(prefs),
        Err(_) => FolderOverviewPrefs::default(),
    }
}

fn normalize_folder_overview_prefs(prefs: FolderOverviewPrefs) -> FolderOverviewPrefs {
    let view_mode = if prefs.view_mode == "list" {
        "list".to_string()
    } else {
        "card".to_string()
    };
    let mut folder_sorts = BTreeMap::new();
    for (key, sort) in prefs.folder_sorts {
        if key.trim().is_empty()
            || key.len() > OVERVIEW_MAX_SORT_KEY_LEN
            || key.contains('\0')
        {
            continue;
        }
        if !OVERVIEW_SORT_KEYS.contains(&sort.key.as_str())
            || !OVERVIEW_SORT_DIRS.contains(&sort.dir.as_str())
        {
            continue;
        }
        folder_sorts.insert(key, sort);
        if folder_sorts.len() >= OVERVIEW_MAX_FOLDER_SORTS {
            // BTreeMap iterates in sorted order, so the cap keeps the same
            // deterministic first 200 keys on every run.
            break;
        }
    }
    FolderOverviewPrefs {
        version: 1,
        view_mode,
        folder_sorts,
    }
}

/// Normalize a client-supplied relative directory: `\` becomes `/`, empty and
/// `.` segments collapse, and anything that could escape the root (NUL,
/// leading `/`, drive prefix, `..`, or `:` segments) is rejected.
fn normalize_rel_dir(rel_dir: &str) -> Result<String, AppError> {
    if rel_dir.contains('\0') {
        return Err(AppError::InvalidPath(
            "relDir must not contain NUL bytes".to_string(),
        ));
    }
    let unified = rel_dir.replace('\\', "/");
    if unified.starts_with('/') {
        return Err(AppError::InvalidPath(format!(
            "relDir must be relative: {rel_dir}"
        )));
    }
    let bytes = unified.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(AppError::InvalidPath(format!(
            "relDir must not carry a drive prefix: {rel_dir}"
        )));
    }
    let mut segments: Vec<&str> = Vec::new();
    for segment in unified.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(AppError::InvalidPath(format!(
                "relDir must not contain '..': {rel_dir}"
            )));
        }
        if segment.contains(':') {
            return Err(AppError::InvalidPath(format!(
                "relDir segment must not contain ':': {rel_dir}"
            )));
        }
        segments.push(segment);
    }
    Ok(segments.join("/"))
}

fn join_rel_dir(root: &Path, rel_dir: &str) -> PathBuf {
    let mut target = root.to_path_buf();
    for segment in rel_dir.split('/').filter(|segment| !segment.is_empty()) {
        target.push(segment);
    }
    target
}

/// True when the link's own non-following metadata identifies it as a
/// directory symlink or NTFS Junction (same check as the sidebar tree scan).
#[cfg(windows)]
fn link_metadata_is_directory(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::FileTypeExt;
    meta.file_type().is_symlink_dir()
}

#[cfg(not(windows))]
fn link_metadata_is_directory(_meta: &fs::Metadata) -> bool {
    false
}

fn extension_of_name(name: &str) -> String {
    match name.rfind('.') {
        Some(idx) if idx > 0 && idx + 1 < name.len() => name[idx + 1..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    Markdown,
    Text,
    Other,
}

fn classify_name(name: &str) -> (EntryKind, String) {
    let file_type = extension_of_name(name);
    if is_markdown_name(Path::new(name)) {
        return (EntryKind::Markdown, file_type);
    }
    if OVERVIEW_TEXT_EXTS.contains(&file_type.as_str()) {
        return (EntryKind::Text, file_type);
    }
    if file_type.is_empty() {
        let lowered = name.to_ascii_lowercase();
        if lowered == "dockerfile" || lowered == "makefile" {
            return (EntryKind::Text, file_type);
        }
    }
    (EntryKind::Other, file_type)
}

fn normalize_abs_key(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/").to_lowercase()
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn child_rel_path(rel_prefix: &str, name: &str) -> String {
    if rel_prefix.is_empty() {
        name.to_string()
    } else {
        format!("{rel_prefix}/{name}")
    }
}

/// UTF-8-safe prefix decoding: a multi-byte character cut by the byte cap is
/// dropped, while genuinely invalid UTF-8 yields `None` (unreadable file).
/// BOM stripping and newline normalization match `read_note_preview_file`.
fn decode_prefix_text(bytes: &[u8]) -> Option<String> {
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) if err.error_len().is_none() => {
            std::str::from_utf8(&bytes[..err.valid_up_to()]).ok()?
        }
        Err(_) => return None,
    };
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    Some(text.replace("\r\n", "\n").replace('\r', "\n"))
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct PrefixData {
    summary: Option<String>,
    word_sample: Option<String>,
    readable: bool,
}

#[derive(Debug, Clone)]
struct CachedPrefix {
    modified_ms: u64,
    size_bytes: u64,
    data: PrefixData,
}

#[derive(Debug, Default)]
struct PrefixCache {
    entries: HashMap<String, CachedPrefix>,
    /// Approximate LRU order: oldest key first, most recently used last.
    order: VecDeque<String>,
    total_word_bytes: usize,
}

impl PrefixCache {
    fn get(&mut self, key: &str, modified_ms: u64, size_bytes: u64) -> Option<PrefixData> {
        let entry = self.entries.get(key)?;
        if entry.modified_ms != modified_ms || entry.size_bytes != size_bytes {
            return None;
        }
        let data = entry.data.clone();
        if let Some(pos) = self.order.iter().position(|existing| existing == key) {
            self.order.remove(pos);
            self.order.push_back(key.to_string());
        }
        Some(data)
    }

    fn insert(&mut self, key: String, modified_ms: u64, size_bytes: u64, data: PrefixData) {
        if let Some(previous) = self.entries.remove(&key) {
            self.total_word_bytes = self
                .total_word_bytes
                .saturating_sub(word_sample_bytes(&previous.data));
            if let Some(pos) = self.order.iter().position(|existing| existing == &key) {
                self.order.remove(pos);
            }
        }
        self.total_word_bytes = self
            .total_word_bytes
            .saturating_add(word_sample_bytes(&data));
        self.entries.insert(
            key.clone(),
            CachedPrefix {
                modified_ms,
                size_bytes,
                data,
            },
        );
        self.order.push_back(key);
        while self.entries.len() > OVERVIEW_CACHE_MAX_ENTRIES
            || self.total_word_bytes > OVERVIEW_CACHE_MAX_WORD_BYTES
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.total_word_bytes = self
                    .total_word_bytes
                    .saturating_sub(word_sample_bytes(&removed.data));
            }
        }
    }
}

fn word_sample_bytes(data: &PrefixData) -> usize {
    data.word_sample.as_deref().map(str::len).unwrap_or(0)
}

fn prefix_cache() -> &'static Mutex<PrefixCache> {
    static PREFIX_CACHE: OnceLock<Mutex<PrefixCache>> = OnceLock::new();
    PREFIX_CACHE.get_or_init(|| Mutex::new(PrefixCache::default()))
}

/// Test-only observation hook: counts prefix reads per normalized key so tests
/// can assert cache hits (no re-read) and invalidation (re-read) without
/// clearing the shared process cache.
#[cfg(test)]
static TEST_PREFIX_READS: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn note_prefix_read(key: &str) {
    #[cfg(test)]
    {
        if let Ok(mut log) = TEST_PREFIX_READS.lock() {
            log.push(key.to_string());
        }
    }
    #[cfg(not(test))]
    let _ = key;
}

#[cfg(test)]
fn prefix_read_count(key: &str) -> usize {
    TEST_PREFIX_READS
        .lock()
        .map(|log| log.iter().filter(|entry| entry.as_str() == key).count())
        .unwrap_or(0)
}

fn load_markdown_prefix(
    allowed: &AllowedPaths,
    child: &Path,
    modified_ms: u64,
    size_bytes: u64,
    cacheable: bool,
) -> PrefixData {
    let Ok(target) = allowed.ensure(child) else {
        return PrefixData {
            summary: None,
            word_sample: None,
            readable: false,
        };
    };
    let key = normalize_abs_key(child);
    if cacheable {
        if let Ok(mut cache) = prefix_cache().lock() {
            if let Some(data) = cache.get(&key, modified_ms, size_bytes) {
                return data;
            }
        }
    }
    note_prefix_read(&key);
    let Some((bytes, _truncated)) = read_note_prefix_capped(&target, OVERVIEW_PREFIX_BYTE_CAP)
    else {
        return PrefixData {
            summary: None,
            word_sample: None,
            readable: false,
        };
    };
    let data = match decode_prefix_text(&bytes) {
        Some(text) => PrefixData {
            summary: summarize_note_prefix(&bytes),
            word_sample: Some(text),
            readable: true,
        },
        None => PrefixData {
            summary: None,
            word_sample: None,
            readable: false,
        },
    };
    if cacheable {
        if let Ok(mut cache) = prefix_cache().lock() {
            cache.insert(key, modified_ms, size_bytes, data.clone());
        }
    }
    data
}

struct ListedEntry {
    path: PathBuf,
    name: String,
    rel_path: String,
    kind: EntryKind,
    file_type: String,
    size_bytes: u64,
    modified_ms: u64,
    is_symlink: bool,
    link_broken: bool,
}

fn build_listed_file(
    allowed: &AllowedPaths,
    include_summaries: bool,
    entry: ListedEntry,
) -> FolderOverviewFile {
    let truncated_flag = entry.size_bytes > OVERVIEW_PREFIX_BYTE_CAP as u64;
    let kind = match entry.kind {
        EntryKind::Markdown => "markdown",
        _ => "text",
    };
    let mut file = FolderOverviewFile {
        name: entry.name,
        rel_path: entry.rel_path,
        file_type: entry.file_type,
        kind: kind.to_string(),
        size_bytes: entry.size_bytes,
        modified_ms: entry.modified_ms,
        summary: None,
        summary_truncated: false,
        word_sample: None,
        word_count_truncated: false,
        readable: true,
        is_symlink: entry.is_symlink,
        link_broken: entry.link_broken,
    };
    match entry.kind {
        EntryKind::Markdown => {
            file.summary_truncated = truncated_flag;
            file.word_count_truncated = truncated_flag;
            if include_summaries {
                if entry.is_symlink && entry.link_broken {
                    file.readable = false;
                } else {
                    let data = load_markdown_prefix(
                        allowed,
                        &entry.path,
                        entry.modified_ms,
                        entry.size_bytes,
                        !entry.is_symlink,
                    );
                    file.summary = data.summary;
                    file.word_sample = data.word_sample;
                    file.readable = data.readable;
                }
            } else if entry.is_symlink {
                file.readable = if entry.link_broken {
                    false
                } else {
                    allowed.ensure(&entry.path).is_ok()
                };
            }
        }
        EntryKind::Text | EntryKind::Other => {
            if entry.is_symlink {
                file.readable = if entry.link_broken {
                    false
                } else {
                    allowed.ensure(&entry.path).is_ok()
                };
            }
        }
    }
    file
}

enum EntryAction {
    Ignored,
    Folder {
        path: PathBuf,
        rel_dir: String,
        modified_ms: u64,
    },
    ListedFile {
        kind: EntryKind,
        file_type: String,
        size_bytes: u64,
        modified_ms: u64,
        is_symlink: bool,
        link_broken: bool,
    },
}

fn classify_entry(
    name: &str,
    path: &Path,
    meta: &fs::Metadata,
    rel_child: String,
    stack: &IgnoreStack,
) -> EntryAction {
    if stack.should_skip_file(path, name) {
        return EntryAction::Ignored;
    }
    if meta.file_type().is_symlink() {
        if link_metadata_is_directory(meta) {
            return EntryAction::Ignored;
        }
        let follow = fs::metadata(path);
        if let Ok(target) = &follow {
            if target.is_dir() {
                return EntryAction::Ignored;
            }
        }
        let (kind, file_type) = classify_name(name);
        if kind == EntryKind::Other {
            return EntryAction::Ignored;
        }
        let (size_bytes, file_modified_ms) = match &follow {
            Ok(target) => (target.len(), modified_ms(target)),
            Err(_) => (meta.len(), modified_ms(meta)),
        };
        return EntryAction::ListedFile {
            kind,
            file_type,
            size_bytes,
            modified_ms: file_modified_ms,
            is_symlink: true,
            link_broken: follow.is_err(),
        };
    }
    if meta.is_dir() {
        if stack.should_skip_dir(path, name) {
            return EntryAction::Ignored;
        }
        return EntryAction::Folder {
            path: path.to_path_buf(),
            rel_dir: rel_child,
            modified_ms: modified_ms(meta),
        };
    }
    if meta.is_file() {
        let (kind, file_type) = classify_name(name);
        if kind == EntryKind::Other {
            return EntryAction::Ignored;
        }
        return EntryAction::ListedFile {
            kind,
            file_type,
            size_bytes: meta.len(),
            modified_ms: modified_ms(meta),
            is_symlink: false,
            link_broken: false,
        };
    }
    EntryAction::Ignored
}

struct ScanState<'a> {
    allowed: &'a AllowedPaths,
    include_summaries: bool,
    limit: usize,
    files: Vec<FolderOverviewFile>,
    truncated: bool,
    skipped: usize,
}

#[derive(Debug, Default)]
struct NoteCount {
    count: u32,
    visited: usize,
    truncated: bool,
}

/// Recursively count `.md`/`.markdown` entries below `dir` (whose own stack is
/// `stack`, already entered). Returns `false` when `dir` itself cannot be read
/// or exceeds the depth limit; nested failures are ignored. `cap` bounds the
/// number of visited filesystem entries; hitting it sets `truncated`.
fn count_notes_in_subtree(
    dir: &Path,
    stack: &IgnoreStack,
    depth: usize,
    cap: usize,
    acc: &mut NoteCount,
) -> bool {
    if depth > OVERVIEW_MAX_DEPTH {
        return true;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return false,
    };
    for entry_res in entries {
        if acc.visited >= cap {
            acc.truncated = true;
            break;
        }
        let Ok(entry) = entry_res else {
            continue;
        };
        acc.visited += 1;
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if stack.should_skip_file(&path, &file_name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.file_type().is_symlink() {
            if link_metadata_is_directory(&meta) {
                continue;
            }
            if let Ok(target) = fs::metadata(&path) {
                if target.is_dir() {
                    continue;
                }
            }
            if is_markdown_name(&path) {
                acc.count = acc.count.saturating_add(1);
            }
            continue;
        }
        if meta.is_dir() {
            if stack.should_skip_dir(&path, &file_name) {
                continue;
            }
            let child_stack = stack.enter_dir(&path);
            let _ = count_notes_in_subtree(&path, &child_stack, depth + 1, cap, acc);
            continue;
        }
        if meta.is_file() && is_markdown_name(&path) {
            acc.count = acc.count.saturating_add(1);
        }
    }
    true
}

/// Non-recursive scan: list the canonical directory's immediate children.
fn scan_flat(
    ctx: &mut ScanState<'_>,
    canon_dir: &Path,
    rel_prefix: &str,
    stack: &IgnoreStack,
) -> Result<Vec<FolderOverviewFolder>, AppError> {
    let entries = fs::read_dir(canon_dir)?;
    let mut folders = Vec::new();
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            ctx.skipped += 1;
            continue;
        };
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            ctx.skipped += 1;
            continue;
        };
        let rel = child_rel_path(rel_prefix, &file_name);
        match classify_entry(&file_name, &path, &meta, rel.clone(), stack) {
            EntryAction::Ignored => ctx.skipped += 1,
            EntryAction::Folder {
                path: dir_path,
                rel_dir,
                modified_ms: dir_modified_ms,
            } => {
                let mut acc = NoteCount::default();
                let child_stack = stack.enter_dir(&dir_path);
                let readable = count_notes_in_subtree(
                    &dir_path,
                    &child_stack,
                    0,
                    OVERVIEW_FOLDER_COUNT_CAP,
                    &mut acc,
                );
                folders.push(FolderOverviewFolder {
                    name: file_name,
                    rel_dir,
                    modified_ms: dir_modified_ms,
                    note_count: if readable { acc.count } else { 0 },
                    note_count_truncated: readable && acc.truncated,
                    unreadable: if readable { None } else { Some(true) },
                });
            }
            EntryAction::ListedFile {
                kind,
                file_type,
                size_bytes,
                modified_ms: file_modified_ms,
                is_symlink,
                link_broken,
            } => {
                if ctx.files.len() >= ctx.limit {
                    ctx.truncated = true;
                    continue;
                }
                let file = build_listed_file(
                    ctx.allowed,
                    ctx.include_summaries,
                    ListedEntry {
                        path,
                        name: file_name,
                        rel_path: rel,
                        kind,
                        file_type,
                        size_bytes,
                        modified_ms: file_modified_ms,
                        is_symlink,
                        link_broken,
                    },
                );
                ctx.files.push(file);
            }
        }
    }
    Ok(folders)
}

/// Depth-first recursive walk. Returns `true` when the file limit was hit and
/// traversal should stop. `depth` is the directory depth of `entries` below
/// `rel_dir` (0 for the listed directory itself).
fn walk_recursive_entries(
    ctx: &mut ScanState<'_>,
    entries: fs::ReadDir,
    rel_prefix: &str,
    stack: &IgnoreStack,
    depth: usize,
) -> bool {
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            ctx.skipped += 1;
            continue;
        };
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            ctx.skipped += 1;
            continue;
        };
        let rel = child_rel_path(rel_prefix, &file_name);
        match classify_entry(&file_name, &path, &meta, rel.clone(), stack) {
            EntryAction::Ignored => ctx.skipped += 1,
            EntryAction::Folder { path: dir_path, .. } => {
                if depth >= OVERVIEW_MAX_DEPTH {
                    continue;
                }
                if let Ok(child_entries) = fs::read_dir(&dir_path) {
                    let child_stack = stack.enter_dir(&dir_path);
                    if walk_recursive_entries(ctx, child_entries, &rel, &child_stack, depth + 1) {
                        return true;
                    }
                }
            }
            EntryAction::ListedFile {
                kind,
                file_type,
                size_bytes,
                modified_ms: file_modified_ms,
                is_symlink,
                link_broken,
            } => {
                if ctx.files.len() >= ctx.limit {
                    ctx.truncated = true;
                    return true;
                }
                let file = build_listed_file(
                    ctx.allowed,
                    ctx.include_summaries,
                    ListedEntry {
                        path,
                        name: file_name,
                        rel_path: rel,
                        kind,
                        file_type,
                        size_bytes,
                        modified_ms: file_modified_ms,
                        is_symlink,
                        link_broken,
                    },
                );
                ctx.files.push(file);
            }
        }
    }
    false
}

fn build_folder_overview(
    allowed: &AllowedPaths,
    root_path: &str,
    rel_dir: &str,
    options: FolderOverviewOptions,
) -> Result<FolderOverviewPayload, AppError> {
    let normalized_rel_dir = normalize_rel_dir(rel_dir)?;
    let root = allowed.ensure(Path::new(root_path))?;
    let target = join_rel_dir(&root, &normalized_rel_dir);
    let canon_dir = fs::canonicalize(&target)?;
    if !canon_dir.starts_with(&root) {
        return Err(AppError::PathOutsideWorkspace(
            display_root_path(&target),
        ));
    }
    if !canon_dir.is_dir() {
        return Err(AppError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("Not a directory: {}", display_root_path(&target)),
        )));
    }

    // Rules for entries inside `canon_dir`: start at the root and enter every
    // directory component between the root and the target directory.
    let mut stack = IgnoreStack::for_root(&root);
    if let Ok(relative) = canon_dir.strip_prefix(&root) {
        let mut cursor = root.clone();
        for component in relative.components() {
            cursor.push(component.as_os_str());
            stack = stack.enter_dir(&cursor);
        }
    }

    let hard_limit = if options.recursive {
        OVERVIEW_RECURSIVE_MAX_FILES
    } else {
        OVERVIEW_MAX_FILES
    };
    let limit = options
        .max_entries
        .map(|requested| requested.min(hard_limit))
        .unwrap_or(hard_limit);
    let mut ctx = ScanState {
        allowed,
        include_summaries: options.include_summaries,
        limit,
        files: Vec::new(),
        truncated: false,
        skipped: 0,
    };

    let mut folders = if options.recursive {
        let entries = fs::read_dir(&canon_dir)?;
        walk_recursive_entries(&mut ctx, entries, &normalized_rel_dir, &stack, 0);
        Vec::new()
    } else {
        scan_flat(&mut ctx, &canon_dir, &normalized_rel_dir, &stack)?
    };

    folders.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.rel_dir.cmp(&b.rel_dir))
    });
    ctx.files.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });

    Ok(FolderOverviewPayload {
        root_path: display_root_path(&root),
        rel_dir: normalized_rel_dir,
        recursive: options.recursive,
        generated_at: now_unix_ms(),
        total_folders: folders.len(),
        total_files: ctx.files.len(),
        skipped_files: ctx.skipped,
        truncated: ctx.truncated,
        folders,
        files: ctx.files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::paths::{
        read_note_prefix_capped, summarize_note_prefix, NOTE_SUMMARY_BYTE_CAP,
    };
    use std::time::Duration;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-overview-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn allowed_for(root: &Path) -> AllowedPaths {
        let mut allowed = AllowedPaths::default();
        allowed.grant(root).unwrap();
        allowed
    }

    fn run_overview(
        root: &Path,
        allowed: &AllowedPaths,
        rel_dir: &str,
        options: FolderOverviewOptions,
    ) -> Result<FolderOverviewPayload, AppError> {
        build_folder_overview(allowed, &root.to_string_lossy(), rel_dir, options)
    }

    fn options() -> FolderOverviewOptions {
        FolderOverviewOptions::default()
    }

    fn file_named<'a>(payload: &'a FolderOverviewPayload, name: &str) -> &'a FolderOverviewFile {
        payload
            .files
            .iter()
            .find(|file| file.name == name)
            .unwrap_or_else(|| panic!("missing file entry {name}"))
    }

    #[test]
    fn overview_lists_markdown_and_text_and_skips_images_binaries_and_ignored_items() {
        let root = temp_dir();
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::create_dir_all(root.join("empty")).unwrap();
        fs::write(root.join("b.md"), "# B\n\nbody\n").unwrap();
        fs::write(root.join("a.MARKDOWN"), "alpha\r\nbeta\r\n").unwrap();
        fs::write(root.join("notes.txt"), "plain text").unwrap();
        fs::write(root.join("query.sql"), "select 1;").unwrap();
        fs::write(root.join("icon.svg"), "<svg/>").unwrap();
        fs::write(root.join("Makefile"), "all:").unwrap();
        fs::write(root.join("Dockerfile"), "FROM scratch").unwrap();
        fs::write(root.join("photo.PNG"), b"png bytes").unwrap();
        fs::write(root.join("archive.zip"), b"PK").unwrap();
        fs::write(root.join("blob.bin"), [0u8, 1]).unwrap();
        fs::write(root.join("mystery.xyz"), b"?!").unwrap();
        fs::write(root.join(".DS_Store"), b"x").unwrap();
        fs::write(root.join(".noteva-tmp-123"), b"x").unwrap();
        fs::write(root.join("node_modules").join("ignored.md"), "x").unwrap();
        fs::write(root.join(".git").join("ignored.md"), "x").unwrap();
        fs::write(sub.join("inner.md"), "inner").unwrap();

        let allowed = allowed_for(&root);
        let payload = run_overview(&root, &allowed, "", options()).unwrap();

        let root_canon = fs::canonicalize(&root).unwrap();
        assert_eq!(payload.root_path, display_root_path(&root_canon));
        assert_eq!(payload.rel_dir, "");
        assert!(!payload.recursive);
        assert!(!payload.truncated);
        assert!(payload.generated_at > 0);
        assert_eq!(payload.total_files, 7);
        assert_eq!(payload.total_folders, 2);
        assert_eq!(payload.skipped_files, 8);
        assert_eq!(payload.folders.len(), 2);
        assert_eq!(payload.folders[0].name, "empty");
        assert_eq!(payload.folders[0].rel_dir, "empty");
        assert_eq!(payload.folders[0].note_count, 0);
        assert_eq!(payload.folders[1].name, "sub");
        assert_eq!(payload.folders[1].rel_dir, "sub");
        assert_eq!(payload.folders[1].note_count, 1);
        assert!(!payload.folders[1].note_count_truncated);
        assert!(payload.folders[0].unreadable.is_none());

        let names: Vec<&str> = payload.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "a.MARKDOWN",
                "b.md",
                "Dockerfile",
                "icon.svg",
                "Makefile",
                "notes.txt",
                "query.sql"
            ]
        );

        let markdown = file_named(&payload, "a.MARKDOWN");
        assert_eq!(markdown.kind, "markdown");
        assert_eq!(markdown.file_type, "markdown");
        assert_eq!(markdown.rel_path, "a.MARKDOWN");
        assert_eq!(markdown.summary.as_deref(), Some("alpha\nbeta"));
        assert_eq!(markdown.word_sample.as_deref(), Some("alpha\nbeta\n"));
        assert!(markdown.readable);
        assert!(!markdown.summary_truncated);
        assert!(!markdown.word_count_truncated);

        let doc = file_named(&payload, "b.md");
        assert_eq!(doc.summary.as_deref(), Some("# B\n\nbody"));
        assert_eq!(doc.word_sample.as_deref(), Some("# B\n\nbody\n"));

        let txt = file_named(&payload, "notes.txt");
        assert_eq!(txt.kind, "text");
        assert_eq!(txt.file_type, "txt");
        assert_eq!(txt.summary, None);
        assert_eq!(txt.word_sample, None);
        assert!(txt.readable);
        assert!(!txt.summary_truncated);
        assert!(!txt.word_count_truncated);
        assert_eq!(txt.size_bytes, "plain text".len() as u64);

        let sql = file_named(&payload, "query.sql");
        assert_eq!((sql.kind.as_str(), sql.file_type.as_str()), ("text", "sql"));
        let svg = file_named(&payload, "icon.svg");
        assert_eq!((svg.kind.as_str(), svg.file_type.as_str()), ("text", "svg"));
        let makefile = file_named(&payload, "Makefile");
        assert_eq!(
            (makefile.kind.as_str(), makefile.file_type.as_str()),
            ("text", "")
        );
        let dockerfile = file_named(&payload, "Dockerfile");
        assert_eq!(
            (dockerfile.kind.as_str(), dockerfile.file_type.as_str()),
            ("text", "")
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_summary_matches_note_summary_prefix_rules() {
        let root = temp_dir();
        let file = root.join("same.md");
        let body = "\u{feff}\r\n\r\n# 周报\r\n进展\r\n\r\n\r\nmore\r\n";
        fs::write(&file, body).unwrap();

        let allowed = allowed_for(&root);
        let payload = run_overview(&root, &allowed, "", options()).unwrap();
        let entry = file_named(&payload, "same.md");

        let canon_file = fs::canonicalize(&file).unwrap();
        let (prefix_bytes, truncated) = read_note_prefix_capped(&canon_file, NOTE_SUMMARY_BYTE_CAP)
            .unwrap();
        assert!(!truncated);
        let expected_summary = summarize_note_prefix(&prefix_bytes);
        assert_eq!(entry.summary, expected_summary);
        assert_eq!(entry.summary.as_deref(), Some("# 周报\n进展\n\n\nmore"));
        assert_eq!(
            entry.word_sample.as_deref(),
            Some("\n\n# 周报\n进展\n\n\nmore\n")
        );
        assert!(entry.readable);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_caps_markdown_prefix_and_flags_large_files() {
        let root = temp_dir();
        let file = root.join("big.md");
        let body = format!("head line\n{}\nTAIL_MARKER\n", "y".repeat(20 * 1024));
        fs::write(&file, &body).unwrap();

        let allowed = allowed_for(&root);
        let payload = run_overview(&root, &allowed, "", options()).unwrap();
        let entry = file_named(&payload, "big.md");
        assert!(entry.readable);
        assert_eq!(entry.size_bytes, body.len() as u64);
        assert!(entry.summary_truncated);
        assert!(entry.word_count_truncated);
        let summary = entry.summary.as_deref().unwrap();
        assert!(summary.starts_with("head line\n"));
        assert!(summary.chars().count() <= 400);
        assert!(!summary.contains("TAIL_MARKER"));
        let sample = entry.word_sample.as_deref().unwrap();
        assert_eq!(sample.len(), OVERVIEW_PREFIX_BYTE_CAP);
        assert!(sample.starts_with("head line\n"));
        assert!(!sample.contains("TAIL_MARKER"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_truncates_word_sample_on_multibyte_boundary() {
        let root = temp_dir();
        let file = root.join("cjk.md");
        let body = "中".repeat(6000);
        fs::write(&file, &body).unwrap();
        assert_eq!(body.len(), 18_000);

        let allowed = allowed_for(&root);
        let payload = run_overview(&root, &allowed, "", options()).unwrap();
        let entry = file_named(&payload, "cjk.md");
        assert!(entry.readable);
        assert!(entry.summary_truncated);
        assert!(entry.word_count_truncated);
        let sample = entry.word_sample.as_deref().unwrap();
        // 16384 = 3 * 5461 + 1, so the trailing partial character is dropped.
        assert_eq!(sample.len(), 5461 * 3);
        assert_eq!(sample.chars().count(), 5461);
        assert!(sample.chars().all(|ch| ch == '中'));
        let summary = entry.summary.as_deref().unwrap();
        assert_eq!(summary.chars().count(), 400);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_handles_empty_and_non_utf8_markdown() {
        let root = temp_dir();
        fs::write(root.join("empty.md"), b"").unwrap();
        fs::write(root.join("invalid.md"), [0xC3, 0x28, 0x41]).unwrap();

        let allowed = allowed_for(&root);
        let payload = run_overview(&root, &allowed, "", options()).unwrap();

        let empty = file_named(&payload, "empty.md");
        assert_eq!(empty.size_bytes, 0);
        assert!(empty.readable);
        assert_eq!(empty.summary, None);
        assert_eq!(empty.word_sample.as_deref(), Some(""));
        assert!(!empty.summary_truncated);
        assert!(!empty.word_count_truncated);

        let invalid = file_named(&payload, "invalid.md");
        assert_eq!(invalid.kind, "markdown");
        assert!(!invalid.readable);
        assert_eq!(invalid.summary, None);
        assert_eq!(invalid.word_sample, None);
        assert!(!invalid.summary_truncated);
        assert!(!invalid.word_count_truncated);
        assert_eq!(invalid.size_bytes, 3);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_include_summaries_false_skips_content_reads() {
        let root = temp_dir();
        fs::write(root.join("note.md"), "hello world").unwrap();
        fs::write(root.join("script.ts"), "const x = 1;").unwrap();

        let allowed = allowed_for(&root);
        let canon_root = fs::canonicalize(&root).unwrap();
        let key = normalize_abs_key(&canon_root.join("note.md"));
        let before = prefix_read_count(&key);

        let payload = run_overview(
            &root,
            &allowed,
            "",
            FolderOverviewOptions {
                include_summaries: false,
                recursive: false,
                max_entries: None,
            },
        )
        .unwrap();
        assert_eq!(prefix_read_count(&key), before);

        let md = file_named(&payload, "note.md");
        assert_eq!(md.kind, "markdown");
        assert_eq!(md.summary, None);
        assert_eq!(md.word_sample, None);
        assert!(md.readable);
        assert!(!md.summary_truncated);
        assert!(!md.word_count_truncated);

        let ts = file_named(&payload, "script.ts");
        assert_eq!(ts.kind, "text");
        assert_eq!(ts.file_type, "ts");
        assert_eq!(ts.summary, None);
        assert_eq!(ts.word_sample, None);
        assert!(ts.readable);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_serializes_camel_case_payload_fields() {
        let root = temp_dir();
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("a.md"), "hello").unwrap();
        fs::write(root.join("sub").join("b.md"), "world").unwrap();

        let allowed = allowed_for(&root);
        let payload = run_overview(&root, &allowed, "", options()).unwrap();
        let value = serde_json::to_value(&payload).unwrap();
        let object = value.as_object().unwrap();
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "files",
                "folders",
                "generatedAt",
                "recursive",
                "relDir",
                "rootPath",
                "skippedFiles",
                "totalFiles",
                "totalFolders",
                "truncated"
            ]
        );

        let file_obj = object["files"][0].as_object().unwrap();
        let mut file_keys: Vec<&str> = file_obj.keys().map(String::as_str).collect();
        file_keys.sort_unstable();
        assert_eq!(
            file_keys,
            vec![
                "fileType",
                "isSymlink",
                "kind",
                "linkBroken",
                "modifiedMs",
                "name",
                "readable",
                "relPath",
                "sizeBytes",
                "summary",
                "summaryTruncated",
                "wordCountTruncated",
                "wordSample"
            ]
        );
        assert_eq!(file_obj["name"], "a.md");

        let folder_obj = object["folders"][0].as_object().unwrap();
        let mut folder_keys: Vec<&str> = folder_obj.keys().map(String::as_str).collect();
        folder_keys.sort_unstable();
        assert_eq!(
            folder_keys,
            vec!["modifiedMs", "name", "noteCount", "noteCountTruncated", "relDir"]
        );
        assert!(!folder_obj.contains_key("unreadable"));

        let unreadable = FolderOverviewFolder {
            name: "locked".into(),
            rel_dir: "locked".into(),
            modified_ms: 0,
            note_count: 0,
            note_count_truncated: false,
            unreadable: Some(true),
        };
        let raw = serde_json::to_string(&unreadable).unwrap();
        assert!(raw.contains("\"unreadable\":true"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_folders_report_directory_mtime_recursive_note_counts_and_ignored_dirs() {
        let root = temp_dir();
        let sub = root.join("sub");
        let nested = sub.join("nested");
        let deep = nested.join("deep");
        fs::create_dir_all(&deep).unwrap();
        fs::create_dir_all(sub.join("node_modules")).unwrap();
        fs::create_dir_all(sub.join(".git")).unwrap();
        fs::create_dir_all(root.join("zero")).unwrap();
        fs::write(sub.join("a.md"), "a").unwrap();
        fs::write(sub.join("b.MARKDOWN"), "b").unwrap();
        fs::write(sub.join("notes.txt"), "not a note").unwrap();
        fs::write(sub.join("pic.png"), b"png").unwrap();
        fs::write(sub.join(".hidden.md"), "hidden notes still count").unwrap();
        fs::write(nested.join("e.md"), "e").unwrap();
        fs::write(deep.join("d.md"), "d").unwrap();
        fs::write(sub.join("node_modules").join("skip.md"), "skip").unwrap();
        fs::write(sub.join(".git").join("skip.md"), "skip").unwrap();

        let allowed = allowed_for(&root);
        let payload = run_overview(&root, &allowed, "", options()).unwrap();
        let folder_names: Vec<&str> = payload.folders.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(folder_names, vec!["sub", "zero"]);
        assert_eq!(payload.skipped_files, 0);
        assert_eq!(payload.total_folders, 2);

        let sub_folder = &payload.folders[0];
        // a.md, b.MARKDOWN, .hidden.md, nested/e.md, nested/deep/d.md
        assert_eq!(sub_folder.note_count, 5);
        assert!(!sub_folder.note_count_truncated);
        assert!(sub_folder.unreadable.is_none());
        assert_eq!(sub_folder.rel_dir, "sub");
        let expected_mtime = modified_ms(&fs::metadata(&sub).unwrap());
        // Directory mtimes come from the directory's own metadata (matching
        // the sidebar scan); Windows may lazily commit a directory timestamp a
        // millisecond after its children are written, so allow a tiny slack.
        assert!(
            sub_folder.modified_ms.abs_diff(expected_mtime) <= 50,
            "folder mtime {} should track directory mtime {}",
            sub_folder.modified_ms,
            expected_mtime
        );
        assert_eq!(payload.folders[1].note_count, 0);

        // Drilling into a subdirectory: relDir is prefixed with the requested
        // relative directory, and nested folders carry their full relative path.
        let drilled = run_overview(&root, &allowed, "sub", options()).unwrap();
        assert_eq!(drilled.rel_dir, "sub");
        assert_eq!(drilled.total_folders, 1);
        assert_eq!(drilled.folders[0].name, "nested");
        assert_eq!(drilled.folders[0].rel_dir, "sub/nested");
        assert_eq!(drilled.folders[0].note_count, 2);
        let drilled_names: Vec<&str> = drilled.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(
            drilled_names,
            vec![".hidden.md", "a.md", "b.MARKDOWN", "notes.txt"]
        );
        for file in &drilled.files {
            assert!(file.rel_path.starts_with("sub/"));
        }
        let drilled_note = file_named(&drilled, ".hidden.md");
        assert_eq!(drilled_note.rel_path, "sub/.hidden.md");
        assert_eq!(drilled_note.summary.as_deref(), Some("hidden notes still count"));
        // pic.png, node_modules, .git are skipped.
        assert_eq!(drilled.skipped_files, 3);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_count_notes_respects_cap_ignores_rules_and_skips_subtrees() {
        let root = temp_dir();
        let dir = root.join("d");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(".gitignore"), "ignored.md\ndrafts/\n").unwrap();
        fs::write(dir.join("a.md"), "a").unwrap();
        fs::write(dir.join("b.md"), "b").unwrap();
        fs::write(dir.join("c.md"), "c").unwrap();
        fs::write(dir.join("ignored.md"), "ignored").unwrap();
        fs::write(dir.join("notes.txt"), "txt").unwrap();
        fs::create_dir_all(dir.join("drafts")).unwrap();
        fs::write(dir.join("drafts").join("x.md"), "x").unwrap();
        fs::create_dir_all(dir.join("node_modules")).unwrap();
        fs::write(dir.join("node_modules").join("y.md"), "y").unwrap();

        let root_stack = IgnoreStack::for_root(&root);
        let inside = root_stack.enter_dir(&dir);

        let mut full = NoteCount::default();
        assert!(count_notes_in_subtree(
            &dir,
            &inside,
            0,
            OVERVIEW_FOLDER_COUNT_CAP,
            &mut full
        ));
        assert_eq!(full.count, 3);
        assert!(!full.truncated);

        // Cap of 2 entries: the third entry triggers truncation.
        let mut capped = NoteCount::default();
        assert!(count_notes_in_subtree(&dir, &inside, 0, 2, &mut capped));
        assert!(capped.truncated);
        assert!(capped.visited <= 2);
        assert!(capped.count <= 2);

        // An exactly-full cap with only that many entries does not truncate.
        let exact = root.join("exact");
        fs::create_dir_all(&exact).unwrap();
        fs::write(exact.join("one.md"), "1").unwrap();
        fs::write(exact.join("two.md"), "2").unwrap();
        let exact_inside = IgnoreStack::for_root(&root).enter_dir(&exact);
        let mut exact_acc = NoteCount::default();
        assert!(count_notes_in_subtree(&exact, &exact_inside, 0, 2, &mut exact_acc));
        assert_eq!(exact_acc.count, 2);
        assert!(!exact_acc.truncated);

        // A depth cutoff returns without reading deeper directories.
        let shallow_stack = root_stack.clone();
        let mut depth_acc = NoteCount::default();
        assert!(count_notes_in_subtree(
            &dir,
            &shallow_stack,
            OVERVIEW_MAX_DEPTH + 1,
            OVERVIEW_FOLDER_COUNT_CAP,
            &mut depth_acc
        ));
        assert_eq!(depth_acc.count, 0);
        assert!(!depth_acc.truncated);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_normalizes_rel_dir_and_rejects_unsafe_values() {
        assert_eq!(normalize_rel_dir("").unwrap(), "");
        assert_eq!(normalize_rel_dir(".").unwrap(), "");
        assert_eq!(normalize_rel_dir("./sub//x/").unwrap(), "sub/x");
        assert_eq!(normalize_rel_dir("sub\\nested\\").unwrap(), "sub/nested");
        assert_eq!(normalize_rel_dir("a/./b").unwrap(), "a/b");
        for bad in [
            "..",
            "a/../b",
            "a/..",
            "/abs",
            "\\abs",
            "C:",
            "C:/x",
            "c:relative",
            "sub/C:/x",
            "bad\0segment",
        ] {
            assert!(
                matches!(normalize_rel_dir(bad), Err(AppError::InvalidPath(_))),
                "expected InvalidPath for {bad:?}"
            );
        }

        let root = temp_dir();
        let sub = root.join("sub");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("x.md"), "x").unwrap();
        fs::write(root.join("file.md"), "file").unwrap();
        let allowed = allowed_for(&root);

        let payload = run_overview(&root, &allowed, ".\\sub//", options()).unwrap();
        assert_eq!(payload.rel_dir, "sub");
        assert_eq!(payload.files.len(), 1);
        assert_eq!(payload.files[0].name, "x.md");
        assert_eq!(payload.files[0].rel_path, "sub/x.md");

        assert!(matches!(
            run_overview(&root, &allowed, "../escape", options()),
            Err(AppError::InvalidPath(_))
        ));
        assert!(matches!(
            run_overview(&root, &allowed, "missing", options()),
            Err(AppError::Io(_))
        ));
        assert!(matches!(
            run_overview(&root, &allowed, "file.md", options()),
            Err(AppError::Io(_))
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_rejects_unauthorized_root_and_escaping_directory_link() {
        let base = temp_dir();
        let root = base.join("root");
        let outside = base.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("ok.md"), "ok").unwrap();
        fs::write(outside.join("secret.md"), "secret").unwrap();

        let allowed = allowed_for(&root);
        assert!(matches!(
            build_folder_overview(
                &allowed,
                &outside.to_string_lossy(),
                "",
                options()
            ),
            Err(AppError::PathOutsideWorkspace(_))
        ));
        assert!(matches!(
            build_folder_overview(
                &allowed,
                &base.join("not-granted").to_string_lossy(),
                "",
                options()
            ),
            Err(AppError::PathOutsideWorkspace(_))
        ));

        // A directory link escaping the root must be rejected as a target...
        let link = root.join("escape");
        let created = crate::allowed::test_support::try_create_dir_link(&link, &outside);
        assert!(created, "failed to create directory link at {}", link.display());
        assert!(matches!(
            run_overview(&root, &allowed, "escape", options()),
            Err(AppError::PathOutsideWorkspace(_))
        ));

        // ...and skipped (counted in skippedFiles) when listing the root.
        let payload = run_overview(&root, &allowed, "", options()).unwrap();
        let names: Vec<&str> = payload.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["ok.md"]);
        assert!(payload.folders.is_empty());
        assert_eq!(payload.skipped_files, 1);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn overview_symlink_files_report_inside_outside_and_broken() {
        let base = temp_dir();
        let root = base.join("root");
        let outside = base.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("target.md"), "# target").unwrap();
        fs::write(outside.join("secret.md"), "secret").unwrap();
        let allowed = allowed_for(&root);

        let inside = root.join("link-inside.md");
        if !crate::allowed::test_support::try_create_file_symlink(&inside, &root.join("target.md"))
        {
            // Windows without Developer Mode: fall back to the pure decision
            // table the symlink resolver uses (see allowed.rs test_support),
            // and still exercise the symlink entry classification directly.
            crate::allowed::test_support::assert_symlink_decision_fallback();

            let target_path = root.join("target.md");
            let target_meta = fs::metadata(&target_path).unwrap();
            let inside_entry = build_listed_file(
                &allowed,
                true,
                ListedEntry {
                    path: target_path,
                    name: "link-inside.md".into(),
                    rel_path: "link-inside.md".into(),
                    kind: EntryKind::Markdown,
                    file_type: "md".into(),
                    size_bytes: target_meta.len(),
                    modified_ms: modified_ms(&target_meta),
                    is_symlink: true,
                    link_broken: false,
                },
            );
            assert!(inside_entry.is_symlink);
            assert!(inside_entry.readable);
            assert_eq!(inside_entry.summary.as_deref(), Some("# target"));

            let outside_entry = build_listed_file(
                &allowed,
                true,
                ListedEntry {
                    path: outside.join("secret.md"),
                    name: "link-outside.md".into(),
                    rel_path: "link-outside.md".into(),
                    kind: EntryKind::Markdown,
                    file_type: "md".into(),
                    size_bytes: "secret".len() as u64,
                    modified_ms: 0,
                    is_symlink: true,
                    link_broken: false,
                },
            );
            assert!(!outside_entry.readable);
            assert_eq!(outside_entry.summary, None);
            assert_eq!(outside_entry.word_sample, None);

            let broken_entry = build_listed_file(
                &allowed,
                true,
                ListedEntry {
                    path: root.join("missing.md"),
                    name: "link-broken.md".into(),
                    rel_path: "link-broken.md".into(),
                    kind: EntryKind::Markdown,
                    file_type: "md".into(),
                    size_bytes: 0,
                    modified_ms: 0,
                    is_symlink: true,
                    link_broken: true,
                },
            );
            assert!(broken_entry.link_broken);
            assert!(!broken_entry.readable);
            assert_eq!(broken_entry.summary, None);

            let _ = fs::remove_dir_all(&base);
            return;
        }
        let outside_link = root.join("link-outside.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &outside_link,
            &outside.join("secret.md")
        ));
        let broken = root.join("link-broken.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &broken,
            &root.join("missing.md")
        ));
        let broken_len = fs::symlink_metadata(&broken).unwrap().len();

        let payload = run_overview(&root, &allowed, "", options()).unwrap();
        assert_eq!(payload.skipped_files, 0);
        let names: Vec<&str> = payload.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "link-broken.md",
                "link-inside.md",
                "link-outside.md",
                "target.md"
            ]
        );

        let target = file_named(&payload, "target.md");
        assert!(!target.is_symlink);
        assert!(!target.link_broken);
        assert!(target.readable);

        let inside_entry = file_named(&payload, "link-inside.md");
        assert!(inside_entry.is_symlink);
        assert!(!inside_entry.link_broken);
        assert!(inside_entry.readable);
        assert_eq!(inside_entry.summary.as_deref(), Some("# target"));
        assert_eq!(inside_entry.word_sample.as_deref(), Some("# target"));
        assert_eq!(inside_entry.size_bytes, "# target".len() as u64);

        let outside_entry = file_named(&payload, "link-outside.md");
        assert!(outside_entry.is_symlink);
        assert!(!outside_entry.link_broken);
        assert!(!outside_entry.readable);
        assert_eq!(outside_entry.summary, None);
        assert_eq!(outside_entry.word_sample, None);
        // Size follows the target when it resolves.
        assert_eq!(outside_entry.size_bytes, "secret".len() as u64);

        let broken_entry = file_named(&payload, "link-broken.md");
        assert!(broken_entry.is_symlink);
        assert!(broken_entry.link_broken);
        assert!(!broken_entry.readable);
        assert_eq!(broken_entry.summary, None);
        assert_eq!(broken_entry.word_sample, None);
        assert_eq!(broken_entry.size_bytes, broken_len);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn overview_recursive_walks_tree_and_marks_rel_paths_relative_to_root() {
        let root = temp_dir();
        fs::create_dir_all(root.join("sub").join("deep")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("top.md"), "top").unwrap();
        fs::write(root.join("sub").join("inside.md"), "inside").unwrap();
        fs::write(root.join("sub").join("note.MARKDOWN"), "note").unwrap();
        fs::write(root.join("sub").join("deep").join("leaf.txt"), "leaf").unwrap();
        fs::write(root.join("node_modules").join("skip.md"), "skip").unwrap();
        fs::write(root.join(".git").join("skip.md"), "skip").unwrap();
        fs::write(root.join("img.png"), b"png").unwrap();

        let allowed = allowed_for(&root);
        let recursive = FolderOverviewOptions {
            include_summaries: true,
            recursive: true,
            max_entries: None,
        };
        let payload = run_overview(&root, &allowed, "", recursive.clone()).unwrap();
        assert!(payload.recursive);
        assert!(payload.folders.is_empty());
        assert_eq!(payload.total_folders, 0);
        assert_eq!(payload.total_files, 4);
        assert_eq!(payload.skipped_files, 3);
        assert!(!payload.truncated);
        let rel_paths: Vec<&str> = payload.files.iter().map(|f| f.rel_path.as_str()).collect();
        assert_eq!(
            rel_paths,
            vec![
                "sub/inside.md",
                "sub/deep/leaf.txt",
                "sub/note.MARKDOWN",
                "top.md"
            ]
        );
        let leaf = file_named(&payload, "leaf.txt");
        assert_eq!((leaf.kind.as_str(), leaf.file_type.as_str()), ("text", "txt"));
        assert_eq!(leaf.summary, None);

        // Starting from a subdirectory keeps relPath relative to the root.
        let drilled = run_overview(&root, &allowed, "sub", recursive).unwrap();
        let rel_paths: Vec<&str> = drilled.files.iter().map(|f| f.rel_path.as_str()).collect();
        assert_eq!(
            rel_paths,
            vec!["sub/inside.md", "sub/deep/leaf.txt", "sub/note.MARKDOWN"]
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_recursive_limits_stop_traversal_and_set_truncated() {
        let root = temp_dir();
        fs::create_dir_all(root.join("a")).unwrap();
        fs::write(root.join("a").join("one.md"), "1").unwrap();
        fs::write(root.join("a").join("two.md"), "2").unwrap();
        fs::write(root.join("three.txt"), "3").unwrap();

        let allowed = allowed_for(&root);
        let limited = run_overview(
            &root,
            &allowed,
            "",
            FolderOverviewOptions {
                include_summaries: true,
                recursive: true,
                max_entries: Some(2),
            },
        )
        .unwrap();
        assert_eq!(limited.files.len(), 2);
        assert_eq!(limited.total_files, 2);
        assert!(limited.truncated);
        assert!(limited.folders.is_empty());

        let full = run_overview(
            &root,
            &allowed,
            "",
            FolderOverviewOptions {
                include_summaries: true,
                recursive: true,
                max_entries: Some(3),
            },
        )
        .unwrap();
        assert_eq!(full.files.len(), 3);
        assert_eq!(full.total_files, 3);
        assert!(!full.truncated);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_recursive_hard_cap_is_500() {
        assert_eq!(OVERVIEW_RECURSIVE_MAX_FILES, 500);
        let root = temp_dir();
        for index in 0..=OVERVIEW_RECURSIVE_MAX_FILES {
            fs::write(root.join(format!("n{index:04}.md")), "x").unwrap();
        }
        let allowed = allowed_for(&root);
        let recursive = FolderOverviewOptions {
            include_summaries: false,
            recursive: true,
            max_entries: None,
        };
        let payload = run_overview(&root, &allowed, "", recursive).unwrap();
        assert_eq!(payload.files.len(), OVERVIEW_RECURSIVE_MAX_FILES);
        assert_eq!(payload.total_files, OVERVIEW_RECURSIVE_MAX_FILES);
        assert!(payload.truncated);
        assert!(payload.folders.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_recursive_respects_depth_limit() {
        assert_eq!(OVERVIEW_MAX_DEPTH, 16);
        let root = temp_dir();
        fs::write(root.join("root.md"), "root").unwrap();
        let mut dir = root.clone();
        for level in 1..=OVERVIEW_MAX_DEPTH + 1 {
            dir = dir.join(format!("d{level}"));
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("level.md"), format!("level {level}")).unwrap();
        }

        let allowed = allowed_for(&root);
        let recursive = FolderOverviewOptions {
            include_summaries: false,
            recursive: true,
            max_entries: None,
        };
        let payload = run_overview(&root, &allowed, "", recursive).unwrap();
        // root.md plus one note in each of the 16 allowed directory levels;
        // the 17th level is outside the depth limit.
        assert_eq!(payload.files.len(), 1 + OVERVIEW_MAX_DEPTH);
        assert!(!payload.truncated);
        assert!(payload.files.iter().all(|f| !f.rel_path.contains("d17")));
        assert!(payload
            .files
            .iter()
            .any(|f| f.rel_path.ends_with("d16/level.md")));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_single_directory_limit_caps_files_but_keeps_folders() {
        assert_eq!(OVERVIEW_MAX_FILES, 2000);
        let root = temp_dir();
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("a.md"), "a").unwrap();
        fs::write(root.join("b.md"), "b").unwrap();
        fs::write(root.join("c.txt"), "c").unwrap();

        let allowed = allowed_for(&root);
        let capped = run_overview(
            &root,
            &allowed,
            "",
            FolderOverviewOptions {
                include_summaries: true,
                recursive: false,
                max_entries: Some(2),
            },
        )
        .unwrap();
        assert_eq!(capped.files.len(), 2);
        assert_eq!(capped.total_files, 2);
        assert!(capped.truncated);
        // Folder cards are still enumerated even when the file list is capped.
        assert_eq!(capped.total_folders, 1);
        assert_eq!(capped.folders[0].name, "sub");

        let root2 = temp_dir();
        fs::write(root2.join("a.md"), "a").unwrap();
        fs::write(root2.join("b.txt"), "b").unwrap();
        let allowed2 = allowed_for(&root2);
        let exact = run_overview(
            &root2,
            &allowed2,
            "",
            FolderOverviewOptions {
                include_summaries: true,
                recursive: false,
                max_entries: Some(2),
            },
        )
        .unwrap();
        assert_eq!(exact.files.len(), 2);
        assert!(!exact.truncated);

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&root2);
    }

    #[test]
    fn overview_cache_hits_unchanged_files_and_invalidates_on_mtime_or_size_change() {
        let root = temp_dir();
        let file = root.join("cache.md");
        fs::write(&file, "hello").unwrap();
        let allowed = allowed_for(&root);
        let canon_root = fs::canonicalize(&root).unwrap();
        let key = normalize_abs_key(&canon_root.join("cache.md"));

        let first = run_overview(&root, &allowed, "", options()).unwrap();
        assert_eq!(first.files[0].summary.as_deref(), Some("hello"));
        assert_eq!(first.files[0].size_bytes, 5);
        let after_first = prefix_read_count(&key);

        // Second call with unchanged mtime/size is served from the cache.
        let second = run_overview(&root, &allowed, "", options()).unwrap();
        assert_eq!(second.files[0].summary.as_deref(), Some("hello"));
        assert_eq!(second.files[0].word_sample.as_deref(), Some("hello"));
        assert_eq!(prefix_read_count(&key), after_first);

        // Same size, different mtime: the cache entry is invalidated.
        let original_mtime = fs::metadata(&file).unwrap().modified().unwrap();
        let shifted = if original_mtime > SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000) {
            original_mtime - Duration::from_secs(60)
        } else {
            original_mtime + Duration::from_secs(60)
        };
        let handle = fs::File::options().write(true).open(&file).unwrap();
        handle.set_modified(shifted).unwrap();
        drop(handle);
        let third = run_overview(&root, &allowed, "", options()).unwrap();
        assert_eq!(third.files[0].summary.as_deref(), Some("hello"));
        assert_eq!(prefix_read_count(&key), after_first + 1);

        // Different size (and content): re-read and expose the new prefix.
        fs::write(&file, "hello world").unwrap();
        let fourth = run_overview(&root, &allowed, "", options()).unwrap();
        assert_eq!(fourth.files[0].size_bytes, 11);
        assert_eq!(fourth.files[0].summary.as_deref(), Some("hello world"));
        assert_eq!(fourth.files[0].word_sample.as_deref(), Some("hello world"));
        assert_eq!(prefix_read_count(&key), after_first + 2);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overview_prefs_defaults_parse_and_normalization() {
        assert_eq!(
            FolderOverviewPrefs::default(),
            FolderOverviewPrefs {
                version: 1,
                view_mode: "card".into(),
                folder_sorts: BTreeMap::new(),
            }
        );
        assert_eq!(parse_folder_overview_prefs(None), FolderOverviewPrefs::default());
        assert_eq!(
            parse_folder_overview_prefs(Some("not json")),
            FolderOverviewPrefs::default()
        );
        assert_eq!(
            parse_folder_overview_prefs(Some("{")),
            FolderOverviewPrefs::default()
        );
        assert_eq!(
            parse_folder_overview_prefs(Some(r#"{"folderSorts":[]}"#)),
            FolderOverviewPrefs::default()
        );

        let parsed = parse_folder_overview_prefs(Some(
            r#"{"version":7,"viewMode":"list","futureField":true,"folderSorts":{"c:/notes":{"key":"size","dir":"desc"}}}"#,
        ));
        assert_eq!(parsed.version, 1);
        assert_eq!(parsed.view_mode, "list");
        assert_eq!(
            parsed.folder_sorts.get("c:/notes"),
            Some(&OverviewSort {
                key: "size".into(),
                dir: "desc".into(),
            })
        );

        assert_eq!(
            parse_folder_overview_prefs(Some(r#"{"viewMode":"grid"}"#)).view_mode,
            "card"
        );

        // A partial sort object gets the safe defaults for missing fields.
        let parsed = parse_folder_overview_prefs(Some(r#"{"folderSorts":{"c:/a":{}}}"#));
        assert_eq!(
            parsed.folder_sorts.get("c:/a"),
            Some(&OverviewSort::default())
        );

        // Invalid sort values and unsafe keys are dropped; valid ones survive.
        let parsed = parse_folder_overview_prefs(Some(
            r#"{"folderSorts":{
                "c:/ok":{"key":"words","dir":"asc"},
                "c:/badkey":{"key":"bogus","dir":"asc"},
                "c:/baddir":{"key":"name","dir":"up"},
                "":{"key":"name","dir":"asc"},
                "   ":{"key":"name","dir":"asc"},
                "c:/a\u0000b":{"key":"name","dir":"asc"}
            }}"#,
        ));
        assert_eq!(parsed.folder_sorts.len(), 1);
        assert_eq!(
            parsed.folder_sorts.get("c:/ok"),
            Some(&OverviewSort {
                key: "words".into(),
                dir: "asc".into(),
            })
        );

        let long_key = "k".repeat(OVERVIEW_MAX_SORT_KEY_LEN + 1);
        let normalized = normalize_folder_overview_prefs(FolderOverviewPrefs {
            version: 0,
            view_mode: "list".into(),
            folder_sorts: BTreeMap::from([(long_key, OverviewSort::default())]),
        });
        assert_eq!(normalized.version, 1);
        assert_eq!(normalized.view_mode, "list");
        assert!(normalized.folder_sorts.is_empty());
    }

    #[test]
    fn overview_prefs_cap_folder_sorts_and_serialize_camel_case() {
        assert_eq!(OVERVIEW_MAX_FOLDER_SORTS, 200);
        let mut sorts = BTreeMap::new();
        for index in 0..250 {
            sorts.insert(
                format!("c:/dir/{index:03}"),
                OverviewSort {
                    key: "name".into(),
                    dir: "asc".into(),
                },
            );
        }
        let normalized = normalize_folder_overview_prefs(FolderOverviewPrefs {
            version: 1,
            view_mode: "list".into(),
            folder_sorts: sorts,
        });
        assert_eq!(normalized.folder_sorts.len(), OVERVIEW_MAX_FOLDER_SORTS);
        assert!(normalized.folder_sorts.contains_key("c:/dir/000"));
        assert!(normalized.folder_sorts.contains_key("c:/dir/199"));
        assert!(!normalized.folder_sorts.contains_key("c:/dir/200"));

        let default_json = serde_json::to_string(&FolderOverviewPrefs::default()).unwrap();
        assert_eq!(
            default_json,
            r#"{"version":1,"viewMode":"card","folderSorts":{}}"#
        );
        let normalized_json = serde_json::to_string(&normalized).unwrap();
        assert!(normalized_json.contains("\"viewMode\":\"list\""));
        assert!(normalized_json.contains(
            "\"folderSorts\":{\"c:/dir/000\":{\"key\":\"name\",\"dir\":\"asc\"}"
        ));

        // Round-trip: the serialized shape parses back to the same value.
        let back: FolderOverviewPrefs = serde_json::from_str(&normalized_json).unwrap();
        assert_eq!(back, normalized);
    }

    #[test]
    fn overview_text_ext_table_matches_frontend_code_exts() {
        assert_eq!(OVERVIEW_PREFIX_BYTE_CAP, NOTE_SUMMARY_BYTE_CAP);
        assert_eq!(NOTE_SUMMARY_BYTE_CAP, 16 * 1024);
        assert_eq!(OVERVIEW_MAX_FILES, 2000);
        assert_eq!(OVERVIEW_RECURSIVE_MAX_FILES, 500);
        assert_eq!(OVERVIEW_FOLDER_COUNT_CAP, 10_000);
        assert_eq!(OVERVIEW_MAX_DEPTH, 16);
        assert_eq!(OVERVIEW_CACHE_MAX_ENTRIES, 2000);
        assert_eq!(OVERVIEW_CACHE_MAX_WORD_BYTES, 16 * 1024 * 1024);

        // 46 CODE_EXTS from src/core/fileKind.ts + txt/text/log/csv/tsv.
        assert_eq!(OVERVIEW_TEXT_EXTS.len(), 51);
        for ext in [
            "sql", "py", "pyw", "js", "mjs", "cjs", "jsx", "ts", "tsx", "json", "jsonc", "html",
            "htm", "xml", "svg", "css", "scss", "less", "yaml", "yml", "toml", "ini", "conf",
            "sh", "bash", "zsh", "bat", "ps1", "java", "kt", "go", "rs", "c", "h", "cpp", "hpp",
            "cs", "php", "rb", "swift", "lua", "r", "vue", "svelte", "dockerfile", "makefile",
            "txt", "text", "log", "csv", "tsv",
        ] {
            assert!(OVERVIEW_TEXT_EXTS.contains(&ext), "missing ext {ext}");
        }
        for ext in [
            "md", "markdown", "png", "jpg", "jpeg", "webp", "gif", "zip", "exe", "pdf", "docx",
            "xlsx", "mp4",
        ] {
            assert!(!OVERVIEW_TEXT_EXTS.contains(&ext), "unexpected ext {ext}");
        }
        let mut unique = OVERVIEW_TEXT_EXTS.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), OVERVIEW_TEXT_EXTS.len());
    }
}
