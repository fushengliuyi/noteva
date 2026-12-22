//! Copy a Markdown export target and the local attachments it references.
//!
//! The frontend has already decided which references are local, assigned
//! collision-free file names for `assets/`, and rewritten the exported copy's
//! links. Rust owns the filesystem side: it authorizes the target and the
//! sibling `assets/` folder, resolves each source attachment inside the
//! already-authorized document scope, writes every file atomically, and never
//! overwrites an existing attachment.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::allowed::AllowedPaths;
use crate::error::AppError;
use crate::fs::atomic::write_binary_atomic;
use crate::security::display_root_path;

/// Sibling folder receiving the exported copy's referenced attachments.
pub const EXPORT_ASSETS_DIR: &str = "assets";

const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportMarkdownAttachment {
    /// Normalized relative path decoded from the Markdown reference.
    pub source_ref: String,
    /// Collision-free destination name inside the exported `assets/` folder.
    pub file_name: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportMarkdownPayload {
    pub target_path: String,
    pub copied: usize,
    pub missing: usize,
}

/// Names already present in a real `assets/` directory, used by the frontend
/// planner to choose ` (2)`-style suffixes before the export starts.
pub fn list_asset_names(dir: &Path) -> Vec<String> {
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return Vec::new();
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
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
    let canonical = std::fs::canonicalize(&target).ok()?;
    let meta = std::fs::metadata(&canonical).ok()?;
    if !meta.is_file() {
        return None;
    }
    if !canonical.starts_with(doc_parent) && !allowed.is_allowed(&canonical) {
        return None;
    }
    Some(canonical)
}

/// Validate the sibling `assets/` path and return its authorized canonical
/// location. The folder may be absent (it is created lazily on the first
/// successful attachment copy), but an existing file or symbolic link there is
/// refused instead of followed.
fn authorize_assets_dir(allowed: &AllowedPaths, target: &Path) -> Option<PathBuf> {
    let parent = target.parent()?;
    let desired = parent.join(EXPORT_ASSETS_DIR);
    let ensured = allowed.ensure(&desired).ok()?;
    match std::fs::symlink_metadata(&desired) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return None;
            }
            Some(ensured)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(ensured),
        Err(_) => None,
    }
}

fn ensure_assets_dir_created(assets_dir: &Path) -> bool {
    match std::fs::symlink_metadata(assets_dir) {
        Ok(meta) => meta.is_dir() && !meta.file_type().is_symlink(),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            match std::fs::create_dir(assets_dir) {
                Ok(()) => true,
                Err(create_err) if create_err.kind() == std::io::ErrorKind::AlreadyExists => {
                    std::fs::symlink_metadata(assets_dir)
                        .map(|meta| meta.is_dir() && !meta.file_type().is_symlink())
                        .unwrap_or(false)
                }
                Err(_) => false,
            }
        }
        Err(_) => false,
    }
}

/// Write the exported Markdown copy first, then copy referenced attachments
/// into the target's sibling `assets/` folder. The Markdown content has
/// already been rewritten by the frontend planner; this function never
/// modifies it. Attachment failures only increment `missing` and never abort
/// the remaining copies.
pub fn export_markdown_copy_core(
    allowed: &AllowedPaths,
    target_path: &str,
    content: &str,
    source_doc_path: Option<&str>,
    attachments: &[ExportMarkdownAttachment],
) -> Result<ExportMarkdownPayload, AppError> {
    let target = allowed.ensure(Path::new(target_path))?;
    if let Some(parent) = target.parent() {
        if !parent.is_dir() {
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

    // Atomic Markdown write happens before any attachment work. If it fails,
    // no assets directory is created and no half-written file remains.
    write_binary_atomic(&target, content.as_bytes())?;

    if attachments.is_empty() {
        return Ok(ExportMarkdownPayload {
            target_path: display,
            copied: 0,
            missing: 0,
        });
    }

    let Some(assets_dir) = authorize_assets_dir(allowed, &target) else {
        return Ok(ExportMarkdownPayload {
            target_path: display,
            copied: 0,
            missing: attachments.len(),
        });
    };
    let source_parent = source_doc_path.and_then(|doc_path| {
        let ensured = allowed.ensure(Path::new(doc_path)).ok()?;
        if !ensured.is_file() {
            return None;
        }
        ensured.parent().map(Path::to_path_buf)
    });

    let mut copied = 0usize;
    let mut missing = 0usize;
    let mut assets_ready = false;
    for attachment in attachments {
        if !is_safe_asset_name(&attachment.file_name) {
            missing += 1;
            continue;
        }
        let Some(doc_parent) = source_parent.as_deref() else {
            missing += 1;
            continue;
        };
        let Some(source) =
            resolve_attachment_source(allowed, doc_parent, &attachment.source_ref)
        else {
            missing += 1;
            continue;
        };
        let bytes = match std::fs::read(&source) {
            Ok(bytes) => bytes,
            Err(_) => {
                missing += 1;
                continue;
            }
        };
        let planned_dest = assets_dir.join(&attachment.file_name);
        // Never overwrite an existing attachment (including a dangling link).
        // The planner already suffixed names present when the dialog closed;
        // a late collision is a failed copy, not a clobbered file.
        if std::fs::symlink_metadata(&planned_dest).is_ok() {
            missing += 1;
            continue;
        }
        if !assets_ready {
            if !ensure_assets_dir_created(&assets_dir) {
                missing += 1;
                continue;
            }
            assets_ready = true;
        }
        // Re-check through the allow-list right before writing so a link
        // swapped into `assets/` after creation cannot redirect the copy.
        let Ok(dest) = allowed.ensure(&planned_dest) else {
            missing += 1;
            continue;
        };
        if std::fs::symlink_metadata(&dest).is_ok() {
            missing += 1;
            continue;
        }
        match write_binary_atomic(&dest, &bytes) {
            Ok(()) => copied += 1,
            Err(_) => missing += 1,
        }
    }

    Ok(ExportMarkdownPayload {
        target_path: display,
        copied,
        missing,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use super::{
        export_markdown_copy_core, list_asset_names, ExportMarkdownAttachment, EXPORT_ASSETS_DIR,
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
        allowed.grant(&target).unwrap();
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
        allowed.grant(&target).unwrap();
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
    fn existing_asset_is_never_overwritten_and_is_counted_missing() {
        let root = temp_dir();
        let source_dir = root.join("notes");
        let dest = root.join("dest");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(dest.join(EXPORT_ASSETS_DIR)).unwrap();
        fs::write(source_dir.join("a.png"), b"new-bytes").unwrap();
        fs::write(dest.join(EXPORT_ASSETS_DIR).join("a.png"), b"keep-me").unwrap();
        let source_doc = source_dir.join("doc.md");
        fs::write(&source_doc, "# doc").unwrap();
        let target = dest.join("copy.md");

        let mut allowed = AllowedPaths::default();
        allowed.grant(&source_dir).unwrap();
        allowed.grant(&target).unwrap();
        allowed.grant_planned_folder(&dest.join(EXPORT_ASSETS_DIR)).unwrap();

        let payload = export_markdown_copy_core(
            &allowed,
            target.to_str().unwrap(),
            "![a](assets/a.png)\n",
            Some(source_doc.to_str().unwrap()),
            &[attachment("a.png", "a.png")],
        )
        .unwrap();
        assert_eq!(payload.copied, 0);
        assert_eq!(payload.missing, 1);
        assert_eq!(
            fs::read(dest.join(EXPORT_ASSETS_DIR).join("a.png")).unwrap(),
            b"keep-me"
        );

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
        allowed.grant(&target).unwrap();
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
        allowed.grant(&target).unwrap();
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
    fn markdown_write_failures_leave_no_partial_target() {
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
        allowed.grant(&target).unwrap();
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
        allowed.grant(&target).unwrap();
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
        allowed.grant(&target).unwrap();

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
}
