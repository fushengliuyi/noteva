//! Copy a Markdown export target and the local attachments it references.
//!
//! The save dialog authorizes exactly the chosen target file and its sibling
//! `assets/` folder. Authorization/resolution runs while the app's allow-list
//! lock is held (`prepare_export_markdown_copy`); all file I/O (streaming
//! attachment copies, atomic publication and the Markdown write) runs after
//! the lock has been released.
//!
//! Exporting is a copy operation, never an overwrite of the active document:
//! Rust compares the target and source by canonical identity and refuses a
//! same-file export. Attachments are published with an atomic no-replace hard
//! link, and any destination-name conflict aborts the export *before* the
//! Markdown file is written, so the copy can never point at an old attachment
//! that this export did not produce.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::allowed::{same_path, AllowedPaths};
use crate::error::AppError;
use crate::fs::atomic::{write_binary_atomic, TempFileGuard};
use crate::security::display_root_path;

/// Sibling folder receiving the exported copy's referenced attachments.
pub const EXPORT_ASSETS_DIR: &str = "assets";

/// Per-attachment and per-export limits for streamed copies. Oversized files
/// are counted as missing instead of being read into memory (or partially
/// written): 100 MiB per attachment, 512 MiB across one export.
const MAX_ATTACHMENT_BYTES: u64 = 100 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES: u64 = 512 * 1024 * 1024;

const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportMarkdownAttachment {
    /// Normalized relative path decoded from the Markdown reference.
    pub source_ref: String,
    /// Destination name inside the exported `assets/` folder. The frontend
    /// planner chooses suffixes from the dialog's snapshot; if that name
    /// appears before publication, the whole export aborts before `.md` is
    /// written instead of pointing at someone else's file.
    pub file_name: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportMarkdownPayload {
    pub target_path: String,
    pub copied: usize,
    pub missing: usize,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ExportLimits {
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
}

impl Default for ExportLimits {
    fn default() -> Self {
        Self {
            max_file_bytes: MAX_ATTACHMENT_BYTES,
            max_total_bytes: MAX_TOTAL_ATTACHMENT_BYTES,
        }
    }
}

/// Everything resolved while the allow-list lock was held. Execution only
/// touches these already-authorized paths after the lock is released.
pub(crate) struct PreparedMarkdownExport {
    target: PathBuf,
    target_display: String,
    /// Authorized sibling `assets/` folder, or `None` when it cannot be used
    /// (not granted, or a symlink/file sits at that location).
    assets_dir: Option<PathBuf>,
    /// Canonical source attachment per request entry, resolved under the lock.
    sources: Vec<Option<PathBuf>>,
}

/// Names already present in a real `assets/` directory, used by the frontend
/// planner to choose ` (2)`-style suffixes before the export starts.
pub fn list_asset_names(dir: &Path) -> Vec<String> {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return Vec::new();
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    names.sort();
    names
}

fn is_safe_asset_name(name: &str) -> bool {
    if name.is_empty() || name.chars().count() > 200 || name.trim() != name {
        return false;
    }
    if name == "." || name == ".." || name.ends_with('.') || name.ends_with(' ') {
        return false;
    }
    if name.chars().any(|ch| {
        ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or("");
    !RESERVED_WINDOWS_NAMES.contains(&stem.to_ascii_uppercase().as_str())
}

/// Resolve a referenced attachment relative to the source document's folder.
/// Only canonical regular files inside the document's own folder or another
/// already-authorized location qualify; missing files, directories, and
/// symlinks that escape the allow-list are skipped.
fn resolve_attachment_source(
    allowed: &AllowedPaths,
    doc_parent: &Path,
    source_ref: &str,
) -> Option<PathBuf> {
    let raw = source_ref.trim();
    if raw.is_empty() || raw.chars().any(char::is_control) {
        return None;
    }
    let normalized = raw.replace('\\', "/");
    if normalized.starts_with('/') {
        return None;
    }
    let mut target = doc_parent.to_path_buf();
    let mut saw_segment = false;
    for part in normalized.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                saw_segment = true;
                if !target.pop() {
                    return None;
                }
            }
            name => {
                if name.contains(':')
                    || name.contains('\\')
                    || name.chars().any(char::is_control)
                {
                    return None;
                }
                saw_segment = true;
                target.push(name);
            }
        }
    }
    if !saw_segment || target == doc_parent {
        return None;
    }
    // `canonicalize` follows symbolic links, so a link pointing outside the
    // document folder/allow-list is rejected by the scope check below.
    let canonical = fs::canonicalize(&target).ok()?;
    let meta = fs::metadata(&canonical).ok()?;
    if !meta.is_file() {
        return None;
    }
    if !canonical.starts_with(doc_parent) && !allowed.is_allowed(&canonical) {
        return None;
    }
    Some(canonical)
}

fn is_regular_dir(dir: &Path) -> bool {
    fs::symlink_metadata(dir)
        .map(|meta| meta.is_dir() && !meta.file_type().is_symlink())
        .unwrap_or(false)
}

/// Validate the sibling `assets/` path and return its authorized location.
/// The folder may be absent (created lazily on the first successful copy), but
/// an existing file or symbolic link there is refused instead of followed.
fn authorize_assets_dir(allowed: &AllowedPaths, target: &Path) -> Option<PathBuf> {
    let parent = target.parent()?;
    let desired = parent.join(EXPORT_ASSETS_DIR);
    let ensured = allowed.ensure(&desired).ok()?;
    match fs::symlink_metadata(&desired) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return None;
            }
            Some(ensured)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Some(ensured),
        Err(_) => None,
    }
}

/// Resolve and authorize the target/source scope. Must be called while the
/// caller holds the `allowed` lock; no bulk file I/O happens here.
pub(crate) fn prepare_export_markdown_copy(
    allowed: &AllowedPaths,
    target_path: &str,
    source_doc_path: Option<&str>,
    attachments: &[ExportMarkdownAttachment],
) -> Result<PreparedMarkdownExport, AppError> {
    let target_input = Path::new(target_path);
    // Same-file rejection must happen by canonical identity (so symlink
    // aliases of the source cannot slip through) and *before* authorization
    // rejects the symlink target itself, so the user gets the Save As hint.
    if let Some(source) = source_doc_path {
        if same_path(target_input, Path::new(source)) {
            return Err(AppError::ExportSameFile(target_path.to_string()));
        }
    }
    // Never follow a final symbolic link for the export target: writing
    // through a link alias could overwrite another file unexpectedly.
    let checked = allowed.ensure_no_follow_final(target_input)?;
    if checked.is_symlink || checked.is_broken || checked.target_is_dir {
        return Err(AppError::InvalidPath(format!(
            "Export target must be a regular file path: {}",
            target_path
        )));
    }
    let target = checked.canonical_target.unwrap_or(checked.link_path);
    if let Some(parent) = target.parent() {
        if !parent.is_dir() {
            return Err(AppError::InvalidPath(format!(
                "Folder does not exist: {}",
                parent.display()
            )));
        }
    }
    let display = display_root_path(&target);

    let assets_dir = authorize_assets_dir(allowed, &target);
    let source_parent = source_doc_path.and_then(|doc_path| {
        let ensured = allowed.ensure(Path::new(doc_path)).ok()?;
        if !ensured.is_file() {
            return None;
        }
        ensured.parent().map(Path::to_path_buf)
    });
    let sources = attachments
        .iter()
        .map(|attachment| {
            if !is_safe_asset_name(&attachment.file_name) {
                return None;
            }
            let doc_parent = source_parent.as_deref()?;
            resolve_attachment_source(allowed, doc_parent, &attachment.source_ref)
        })
        .collect();

    Ok(PreparedMarkdownExport {
        target,
        target_display: display,
        assets_dir,
        sources,
    })
}

fn remove_created_assets(created: &[PathBuf], assets_dir: &Path, assets_dir_created: bool) {
    for path in created.iter().rev() {
        let _ = fs::remove_file(path);
    }
    if assets_dir_created {
        let _ = fs::remove_dir(assets_dir);
    }
}

/// Publish one streamed attachment into `assets/` with an atomic no-replace
/// hard link. Returns `Ok(Some(bytes))` when copied, `Ok(None)` for a
/// per-item missing failure, and `Err(ExportConflict)` when the destination
/// already exists (including a late concurrent creation).
fn copy_attachment_no_replace(
    source: &Path,
    assets_dir: &Path,
    dest_name: &str,
    total_used: u64,
    limits: ExportLimits,
) -> Result<Option<u64>, AppError> {
    let mut source_file = match File::open(source) {
        Ok(file) => file,
        Err(_) => return Ok(None),
    };
    let metadata = match source_file.metadata() {
        Ok(meta) => meta,
        Err(_) => return Ok(None),
    };
    let max_this = limits
        .max_file_bytes
        .min(limits.max_total_bytes.saturating_sub(total_used));
    if metadata.len() > max_this {
        return Ok(None);
    }
    if !is_regular_dir(assets_dir) {
        return Ok(None);
    }

    let temp_path = assets_dir.join(format!(".noteva-tmp-{}", Uuid::new_v4()));
    let mut temp_file = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
    {
        Ok(file) => file,
        Err(_) => return Ok(None),
    };
    let guard = TempFileGuard::new(temp_path);

    // Stream with a bounded take so a file that grows after metadata() still
    // cannot exceed the limit or be fully buffered in memory.
    let copy_result = {
        let mut limited = (&mut source_file).take(max_this.saturating_add(1));
        io::copy(&mut limited, &mut temp_file)
    };
    let written = match copy_result {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    if written > max_this {
        return Ok(None);
    }
    if temp_file.sync_all().is_err() {
        return Ok(None);
    }
    drop(temp_file);

    if !is_regular_dir(assets_dir) {
        return Ok(None);
    }
    let dest = assets_dir.join(dest_name);
    match fs::hard_link(guard.path(), &dest) {
        Ok(()) => {
            // The hard link is the atomic publication; removing the temp name
            // afterwards leaves exactly the new destination behind.
            drop(guard);
            Ok(Some(written))
        }
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            Err(AppError::ExportConflict(display_root_path(&dest)))
        }
        Err(_) => Ok(None),
    }
}

/// Execute a prepared export. The caller must NOT hold the allow-list lock.
pub(crate) fn execute_markdown_export(
    prepared: PreparedMarkdownExport,
    content: &str,
    attachments: &[ExportMarkdownAttachment],
) -> Result<ExportMarkdownPayload, AppError> {
    execute_markdown_export_with_limits(prepared, content, attachments, ExportLimits::default())
}

fn execute_markdown_export_with_limits(
    prepared: PreparedMarkdownExport,
    content: &str,
    attachments: &[ExportMarkdownAttachment],
    limits: ExportLimits,
) -> Result<ExportMarkdownPayload, AppError> {
    let Some(assets_dir) = prepared.assets_dir.as_deref() else {
        write_binary_atomic(&prepared.target, content.as_bytes())?;
        return Ok(ExportMarkdownPayload {
            target_path: prepared.target_display,
            copied: 0,
            missing: attachments.len(),
        });
    };

    // Any planned destination that already exists (including one created
    // after the dialog's snapshot was taken) must abort *before* `.md` is
    // written: the copy's precomputed links would otherwise point at someone
    // else's attachment. This also covers missing sources.
    if is_regular_dir(assets_dir) {
        let mut planned = HashSet::new();
        for attachment in attachments {
            if !is_safe_asset_name(&attachment.file_name) {
                continue;
            }
            let dest = assets_dir.join(&attachment.file_name);
            if !planned.insert(attachment.file_name.to_lowercase()) {
                return Err(AppError::ExportConflict(display_root_path(&dest)));
            }
            match fs::symlink_metadata(&dest) {
                Ok(_) => return Err(AppError::ExportConflict(display_root_path(&dest))),
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => return Err(AppError::Io(err)),
            }
        }
    }

    let mut created: Vec<PathBuf> = Vec::new();
    let mut copied = 0usize;
    let mut missing = 0usize;
    let mut total_bytes = 0u64;
    let mut assets_ready = is_regular_dir(assets_dir);
    let mut assets_dir_created = false;
    let mut assets_unavailable = false;

    for (index, attachment) in attachments.iter().enumerate() {
        let Some(source) = prepared.sources.get(index).and_then(|s| s.as_deref()) else {
            missing += 1;
            continue;
        };
        if assets_unavailable {
            missing += 1;
            continue;
        }
        if !assets_ready {
            match fs::symlink_metadata(assets_dir) {
                Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {
                    assets_ready = true;
                }
                Ok(_) => assets_unavailable = true,
                Err(err) if err.kind() == io::ErrorKind::NotFound => match fs::create_dir(assets_dir) {
                    Ok(()) => {
                        assets_ready = true;
                        assets_dir_created = true;
                    }
                    Err(create_err) if create_err.kind() == io::ErrorKind::AlreadyExists => {
                        assets_ready = is_regular_dir(assets_dir);
                        if !assets_ready {
                            assets_unavailable = true;
                        }
                    }
                    Err(_) => assets_unavailable = true,
                },
                Err(_) => assets_unavailable = true,
            }
            if !assets_ready {
                missing += 1;
                continue;
            }
        }

        match copy_attachment_no_replace(
            source,
            assets_dir,
            &attachment.file_name,
            total_bytes,
            limits,
        ) {
            Ok(Some(bytes)) => {
                created.push(assets_dir.join(&attachment.file_name));
                copied += 1;
                total_bytes = total_bytes.saturating_add(bytes);
            }
            Ok(None) => missing += 1,
            Err(err) => {
                remove_created_assets(&created, assets_dir, assets_dir_created);
                return Err(err);
            }
        }
    }

    if assets_dir_created && copied == 0 {
        let _ = fs::remove_dir(assets_dir);
    }

    if let Err(err) = write_binary_atomic(&prepared.target, content.as_bytes()) {
        remove_created_assets(&created, assets_dir, assets_dir_created);
        return Err(err);
    }

    Ok(ExportMarkdownPayload {
        target_path: prepared.target_display,
        copied,
        missing,
    })
}

#[cfg(test)]
fn export_markdown_copy_core(
    allowed: &AllowedPaths,
    target_path: &str,
    content: &str,
    source_doc_path: Option<&str>,
    attachments: &[ExportMarkdownAttachment],
) -> Result<ExportMarkdownPayload, AppError> {
    let prepared =
        prepare_export_markdown_copy(allowed, target_path, source_doc_path, attachments)?;
    execute_markdown_export_with_limits(prepared, content, attachments, ExportLimits::default())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Barrier};

    use super::{
        execute_markdown_export_with_limits, export_markdown_copy_core, list_asset_names,
        prepare_export_markdown_copy, ExportLimits, ExportMarkdownAttachment, EXPORT_ASSETS_DIR,
    };
    use crate::allowed::AllowedPaths;
    use crate::error::AppError;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-export-md-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn attachment(source_ref: &str, file_name: &str) -> ExportMarkdownAttachment {
        ExportMarkdownAttachment {
            source_ref: source_ref.to_string(),
            file_name: file_name.to_string(),
        }
    }

    #[test]
    fn text_only_export_writes_markdown_without_creating_assets() {
        let root = temp_dir();
        let dest = root.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let source_doc = root.join("doc.md");
        fs::write(&source_doc, "# source").unwrap();
        let target = dest.join("copy.md");

        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();
        allowed.grant_export_target(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();

        let payload = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "# 副本\n",
            Some(source_doc.to_str().unwrap()),
            &[],
        )
        .unwrap();
        assert_eq!(payload.copied, 0);
        assert_eq!(payload.missing, 0);
        assert_eq!(fs::read_to_string(&target).unwrap(), "# 副本\n");
        assert!(!dest.join(EXPORT_ASSETS_DIR).exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copies_only_listed_attachments_and_counts_missing_ones() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let dest = root.join("dest");
        fs::create_dir_all(source_dir.join("assets")).unwrap();
        fs::create_dir_all(source_dir.join("sub")).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(source_dir.join("assets").join("a.png"), b"alpha").unwrap();
        fs::write(source_dir.join("sub").join("b.png"), b"beta").unwrap();
        fs::write(source_dir.join("unused.png"), b"unused").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");

        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();

        let attachments = vec![
            attachment("assets/a.png", "a.png"),
            attachment("sub/b.png", "b.png"),
            attachment("missing.png", "missing.png"),
        ];
        let payload = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "![a](assets/a.png)\n",
            Some(source_doc.to_str().unwrap()),
            &attachments,
        )
        .unwrap();
        assert_eq!(payload.copied, 2);
        assert_eq!(payload.missing, 1);
        let assets = dest.join(EXPORT_ASSETS_DIR);
        assert_eq!(fs::read(assets.join("a.png")).unwrap(), b"alpha");
        assert_eq!(fs::read(assets.join("b.png")).unwrap(), b"beta");
        assert!(!assets.join("missing.png").exists());
        assert!(!assets.join("unused.png").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn conflicting_attachment_aborts_before_markdown_and_keeps_existing_files() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(dest.join(EXPORT_ASSETS_DIR)).unwrap();
        fs::write(source_dir.join("a.png"), b"new-a").unwrap();
        fs::write(source_dir.join("b.png"), b"new-b").unwrap();
        fs::write(dest.join(EXPORT_ASSETS_DIR).join("b.png"), b"keep-b").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");
        fs::write(&target, b"old copy").unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();

        let err = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "![a](assets/a.png)\n![b](assets/b.png)\n",
            Some(source_doc.to_str().unwrap()),
            &[attachment("a.png", "a.png"), attachment("b.png", "b.png")],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::ExportConflict(_)), "{err:?}");
        // The old Markdown target is untouched and no partial attachment copy
        // from this run exists.
        assert_eq!(fs::read(&target).unwrap(), b"old copy");
        assert_eq!(
            fs::read(dest.join(EXPORT_ASSETS_DIR).join("b.png")).unwrap(),
            b"keep-b"
        );
        assert!(!dest.join(EXPORT_ASSETS_DIR).join("a.png").exists());
        let leftovers: Vec<_> = fs::read_dir(dest.join(EXPORT_ASSETS_DIR))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".noteva-tmp-"))
            .collect();
        assert!(leftovers.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn same_file_and_symlink_alias_exports_are_rejected_without_touching_source() {
        let root = temp_dir();
        let source_doc = root.join("doc.md");
        let original = b"# original\r\ncontent";
        fs::write(&source_doc, original).unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();

        // Exact same path: rejected by canonical identity, source bytes kept.
        let err = export_markdown_copy_core(
            &allowed,
            source_doc.to_str().unwrap(),
            "# replacement",
            Some(source_doc.to_str().unwrap()),
            &[],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::ExportSameFile(_)), "{err:?}");
        assert_eq!(fs::read(&source_doc).unwrap(), original);

        // Target alias (symlink) to the source, and source alias with a real
        // target path: both must be recognized as the same file.
        let alias = root.join("alias.md");
        if crate::allowed::test_support::try_create_file_symlink(&alias, &source_doc) {
            let err = export_markdown_copy_core(
                &allowed,
                alias.to_str().unwrap(),
                "# replacement",
                Some(source_doc.to_str().unwrap()),
                &[],
            )
            .unwrap_err();
            assert!(matches!(err, AppError::ExportSameFile(_)), "{err:?}");
            assert_eq!(fs::read(&source_doc).unwrap(), original);

            let err = export_markdown_copy_core(
                &allowed,
                source_doc.to_str().unwrap(),
                "# replacement",
                Some(alias.to_str().unwrap()),
                &[],
            )
            .unwrap_err();
            assert!(matches!(err, AppError::ExportSameFile(_)), "{err:?}");
            assert_eq!(fs::read(&source_doc).unwrap(), original);
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_missing_traversal_and_out_of_scope_sources() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let outside = root.join("outside");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(outside.join("secret.png"), b"secret").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");

        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();

        let attachments = vec![
            attachment("../outside/secret.png", "secret.png"),
            attachment("/abs/secret.png", "abs.png"),
            attachment("C:/secret.png", "drive.png"),
            attachment("sub/../../outside/secret.png", "trav.png"),
            attachment("a:b.png", "colon.png"),
        ];
        let payload = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "text",
            Some(source_doc.to_str().unwrap()),
            &attachments,
        )
        .unwrap();
        assert_eq!(payload.copied, 0);
        assert_eq!(payload.missing, attachments.len());
        assert!(!dest.join(EXPORT_ASSETS_DIR).exists());

        // No source document path means relative attachments cannot be resolved.
        fs::write(source_dir.join("ok.png"), b"ok").unwrap();
        let payload = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "text",
            None,
            &[attachment("ok.png", "ok.png")],
        )
        .unwrap();
        assert_eq!(payload.copied, 0);
        assert_eq!(payload.missing, 1);
        assert!(!dest.join(EXPORT_ASSETS_DIR).exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn skips_symlink_escape_and_refuses_symlinked_assets_dir() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let outside = root.join("outside");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(outside.join("secret.png"), b"secret").unwrap();
        let link = source_dir.join("escape.png");
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");

        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();

        if crate::allowed::test_support::try_create_file_symlink(
            &link,
            &outside.join("secret.png"),
        ) {
            let payload = export_markdown_copy_core(
                &allowed,
                target.to_str().unwrap(),
                "text",
                Some(source_doc.to_str().unwrap()),
                &[attachment("escape.png", "escape.png")],
            )
            .unwrap();
            assert_eq!(payload.copied, 0);
            assert_eq!(payload.missing, 1);
            assert!(!dest.join(EXPORT_ASSETS_DIR).join("escape.png").exists());
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        // A symlink at assets/ is never followed or written through.
        let outside_assets = root.join("outside-assets");
        fs::create_dir_all(&outside_assets).unwrap();
        fs::write(source_dir.join("ok.png"), b"ok").unwrap();
        if crate::allowed::test_support::try_create_dir_link(
            &dest.join(EXPORT_ASSETS_DIR),
            &outside_assets,
        ) {
            let payload = export_markdown_copy_core(
                &allowed,
                target.to_str().unwrap(),
                "text",
                Some(source_doc.to_str().unwrap()),
                &[attachment("ok.png", "ok.png")],
            )
            .unwrap();
            assert_eq!(payload.copied, 0);
            assert_eq!(payload.missing, 1);
            assert!(!outside_assets.join("ok.png").exists());
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn markdown_write_failures_leave_no_partial_target_or_temp_files() {
        let root = temp_dir();
        let dest = root.join("dest");
        fs::create_dir_all(&dest).unwrap();

        // Target outside the allow-list is refused before touching disk.
        let ungranted = AllowedPaths::default();
        let outside_target = root.join("other").join("copy.md");
        assert!(matches!(
            export_markdown_copy_core(
                &ungranted,
                outside_target.to_str().unwrap(),
                "text",
                None,
                &[],
            ),
            Err(AppError::PathOutsideWorkspace(_))
        ));
        assert!(!outside_target.exists());

        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();

        // A folder at the target path is refused without replacing it.
        let dir_target = dest.join("folder.md");
        fs::create_dir_all(&dir_target).unwrap();
        assert!(matches!(
            export_markdown_copy_core(
                &allowed,
                dir_target.to_str().unwrap(),
                "text",
                None,
                &[],
            ),
            Err(AppError::InvalidPath(_))
        ));
        assert!(dir_target.is_dir());

        // Missing parent folder is refused and leaves nothing behind.
        let missing_parent = root.join("missing-parent").join("copy.md");
        assert!(matches!(
            export_markdown_copy_core(
                &allowed,
                missing_parent.to_str().unwrap(),
                "text",
                None,
                &[],
            ),
            Err(AppError::InvalidPath(_))
        ));
        assert!(!missing_parent.exists());
        assert!(!root.join("missing-parent").exists());

        // A final symlink at the target is refused without following it.
        let real_target = root.join("real.md");
        fs::write(&real_target, b"real").unwrap();
        let link_target = dest.join("link.md");
        if crate::allowed::test_support::try_create_file_symlink(&link_target, &real_target) {
            assert!(matches!(
                export_markdown_copy_core(
                    &allowed,
                    link_target.to_str().unwrap(),
                    "text",
                    None,
                    &[],
                ),
                Err(AppError::InvalidPath(_))
            ));
            assert_eq!(fs::read(&real_target).unwrap(), b"real");
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        // No temp files remain in the destination after success.
        let ok_target = dest.join("ok.md");
        export_markdown_copy_core(
            &allowed,
            ok_target.to_str().unwrap(),
            "ok",
            None,
            &[],
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&ok_target).unwrap(), "ok");
        let leftovers: Vec<_> = fs::read_dir(&dest)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".noteva-tmp-"))
            .collect();
        assert!(leftovers.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn lists_existing_asset_names_and_rejects_invalid_destination_names() {
        let root = temp_dir();
        let assets = root.join("assets");
        fs::create_dir_all(&assets).unwrap();
        fs::write(assets.join("b.png"), b"b").unwrap();
        fs::write(assets.join("a.png"), b"a").unwrap();
        assert_eq!(list_asset_names(&assets), vec!["a.png", "b.png"]);
        assert!(list_asset_names(&root.join("missing")).is_empty());

        let source_dir = root.join("notes");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(source_dir.join("a.png"), b"a").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");
        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();

        let bad_names = [
            "",
            ".",
            "..",
            "../a.png",
            "a/b.png",
            "a\\b.png",
            "CON",
            "nul.txt",
            "trailing.",
            "a:b.png",
            "a*.png",
        ];
        let attachments: Vec<_> = bad_names
            .iter()
            .map(|name| attachment("a.png", name))
            .collect();
        let payload = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "text",
            Some(source_doc.to_str().unwrap()),
            &attachments,
        )
        .unwrap();
        assert_eq!(payload.copied, 0);
        assert_eq!(payload.missing, bad_names.len());
        assert!(!dest.join(EXPORT_ASSETS_DIR).exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_existing_file_or_link_at_assets_dir() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(source_dir.join("a.png"), b"a").unwrap();
        fs::write(dest.join(EXPORT_ASSETS_DIR), b"not a folder").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");
        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();
        // Even if a planned grant was not established, the copy must fail
        // safely rather than following a non-directory entry.
        let payload = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "text",
            Some(source_doc.to_str().unwrap()),
            &[attachment("a.png", "a.png")],
        )
        .unwrap();
        assert_eq!(payload.copied, 0);
        assert_eq!(payload.missing, 1);
        assert_eq!(fs::read(dest.join(EXPORT_ASSETS_DIR)).unwrap(), b"not a folder");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_untracked_assets_directory() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(source_dir.join("a.png"), b"a").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");
        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();

        // The target is authorized but its sibling assets/ folder was never
        // granted, so nothing can be written there.
        let payload = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "text",
            Some(source_doc.to_str().unwrap()),
            &[attachment("a.png", "a.png")],
        )
        .unwrap();
        assert_eq!(payload.copied, 0);
        assert_eq!(payload.missing, 1);
        assert!(!dest.join(EXPORT_ASSETS_DIR).exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn oversized_attachments_are_counted_missing_without_partial_files() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(source_dir.join("big.png"), b"0123456789").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");
        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();

        let prepared = prepare_export_markdown_copy(
            &allowed,
            target.to_str().unwrap(),
            Some(source_doc.to_str().unwrap()),
            &[attachment("big.png", "big.png")],
        )
        .unwrap();
        let payload = execute_markdown_export_with_limits(
            prepared,
            "text",
            &[attachment("big.png", "big.png")],
            ExportLimits {
                max_file_bytes: 4,
                max_total_bytes: 100,
            },
        )
        .unwrap();
        assert_eq!(payload.copied, 0);
        assert_eq!(payload.missing, 1);
        assert!(!dest.join(EXPORT_ASSETS_DIR).exists());
        assert!(target.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn total_size_limit_stops_further_attachments() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(source_dir.join("a.png"), b"aaaa").unwrap();
        fs::write(source_dir.join("b.png"), b"bbbb").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");
        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant_export_target(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();
        let attachments = [attachment("a.png", "a.png"), attachment("b.png", "b.png")];
        let prepared = prepare_export_markdown_copy(
            &allowed,
            target.to_str().unwrap(),
            Some(source_doc.to_str().unwrap()),
            &attachments,
        )
        .unwrap();
        let payload = execute_markdown_export_with_limits(
            prepared,
            "text",
            &attachments,
            ExportLimits {
                max_file_bytes: 10,
                max_total_bytes: 5,
            },
        )
        .unwrap();
        assert_eq!(payload.copied, 1);
        assert_eq!(payload.missing, 1);
        let assets = dest.join(EXPORT_ASSETS_DIR);
        assert_eq!(fs::read(assets.join("a.png")).unwrap(), b"aaaa");
        assert!(!assets.join("b.png").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn concurrent_same_name_exports_never_overwrite_and_abort_the_loser() {
        let root = temp_dir();
        let dest = root.join("dest");
        let source_a = root.join("a");
        let source_b = root.join("b");
        for (dir, bytes) in [(&source_a, b"from-a".as_slice()), (&source_b, b"from-b".as_slice())] {
            fs::create_dir_all(dir.join("assets")).unwrap();
            fs::write(dir.join("assets").join("same.png"), bytes).unwrap();
            fs::write(dir.join("doc.md"), "# doc").unwrap();
        }
        fs::create_dir_all(&dest).unwrap();
        let target_a = dest.join("a.md");
        let target_b = dest.join("b.md");

        let allowed_a = {
            let mut allowed = AllowedPaths::default();
            allowed.grant(&source_a).unwrap();
            allowed.grant_export_target(&target_a).unwrap();
            allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();
            allowed
        };
        let allowed_b = {
            let mut allowed = AllowedPaths::default();
            allowed.grant(&source_b).unwrap();
            allowed.grant_export_target(&target_b).unwrap();
            allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();
            allowed
        };

        let barrier = Arc::new(Barrier::new(2));
        let target_a_run = target_a.clone();
        let target_b_run = target_b.clone();
        let (result_a, result_b) = std::thread::scope(|scope| {
            let barrier_a = Arc::clone(&barrier);
            let barrier_b = Arc::clone(&barrier);
            let doc_a = source_a.join("doc.md");
            let doc_b = source_b.join("doc.md");
            let handle_a = scope.spawn(move || {
                barrier_a.wait();
                export_markdown_copy_core(
                    &allowed_a,
                    target_a_run.to_str().unwrap(),
                    "![a](assets/same.png)\n",
                    Some(doc_a.to_str().unwrap()),
                    &[attachment("assets/same.png", "same.png")],
                )
            });
            let handle_b = scope.spawn(move || {
                barrier_b.wait();
                export_markdown_copy_core(
                    &allowed_b,
                    target_b_run.to_str().unwrap(),
                    "![b](assets/same.png)\n",
                    Some(doc_b.to_str().unwrap()),
                    &[attachment("assets/same.png", "same.png")],
                )
            });
            (handle_a.join().unwrap(), handle_b.join().unwrap())
        });

        let a_ok = result_a.is_ok();
        let b_ok = result_b.is_ok();
        assert!(a_ok ^ b_ok, "exactly one concurrent export must win: a={result_a:?} b={result_b:?}");
        let loser = if a_ok { &result_b } else { &result_a };
        assert!(matches!(loser, Err(AppError::ExportConflict(_))), "{loser:?}");
        let expected = if a_ok { b"from-a".as_slice() } else { b"from-b".as_slice() };
        assert_eq!(
            fs::read(dest.join(EXPORT_ASSETS_DIR).join("same.png")).unwrap(),
            expected
        );
        assert_eq!(target_a.exists(), a_ok);
        assert_eq!(target_b.exists(), b_ok);
        let leftovers: Vec<_> = fs::read_dir(dest.join(EXPORT_ASSETS_DIR))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".noteva-tmp-"))
            .collect();
        assert!(leftovers.is_empty());

        let _ = fs::remove_dir_all(&root);
    }
}
