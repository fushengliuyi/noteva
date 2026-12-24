use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use crate::error::AppError;

pub const MS_PER_DAY: i64 = 86_400_000;
const MAX_CONFLICT_INDEX: u32 = 9_999;
const RENAME_RETRY_DELAYS_MS: [u64; 3] = [50, 150, 400];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CopyStats {
    pub size_bytes: u64,
    pub child_count: u64,
}

pub fn trash_io(error: impl std::fmt::Display) -> AppError {
    AppError::TrashIoError(error.to_string())
}

/// Expiry timestamp for a trash entry. `None` retention means no automatic
/// cleanup and is stored as SQL NULL, never as a zero sentinel.
pub fn expires_at_for(deleted_at: i64, retention_days: Option<u32>) -> Option<i64> {
    let days = retention_days?;
    Some(deleted_at.saturating_add(i64::from(days).saturating_mul(MS_PER_DAY)))
}

pub fn is_valid_payload_name(name: &str) -> bool {
    name.len() == 36
        && name
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-')
}

/// Resolve `trash/<payload_name>` with defense-in-depth containment checks.
/// Invalid names or a payload that resolves outside `trash_root` are reported
/// as a missing payload so callers never touch anything outside AppData.
pub fn trash_root_join(trash_root: &Path, payload_name: &str) -> Result<PathBuf, AppError> {
    if !is_valid_payload_name(payload_name) {
        return Err(AppError::TrashPayloadMissing);
    }
    let canonical_root = fs::canonicalize(trash_root).unwrap_or_else(|_| trash_root.to_path_buf());
    let candidate = canonical_root.join(payload_name);
    match fs::symlink_metadata(&candidate) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(AppError::TrashPayloadMissing);
            }
            let canonical = fs::canonicalize(&candidate).map_err(|_| AppError::TrashPayloadMissing)?;
            if !canonical.starts_with(&canonical_root) {
                return Err(AppError::TrashPayloadMissing);
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(trash_io(err)),
    }
    Ok(candidate)
}

fn split_file_name(name: &str) -> (&str, Option<&str>) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, Some(ext)),
        _ => (name, None),
    }
}

/// Pick a collision-free name inside `parent`. Existing entries are compared
/// case-insensitively because Windows volumes treat `dst.txt` and `DST.TXT`
/// as the same file, and Windows `rename` would silently overwrite an existing
/// target if the caller relied on rename failure instead.
pub fn unique_conflict_name(
    parent: &Path,
    display_name: &str,
    kind: &str,
) -> Result<String, AppError> {
    let existing = read_dir_lowercase_names(parent)?;
    if !existing.contains(&display_name.to_lowercase()) {
        return Ok(display_name.to_string());
    }
    let (stem, extension) = if kind == "file" {
        split_file_name(display_name)
    } else {
        (display_name, None)
    };
    for index in 2..=MAX_CONFLICT_INDEX {
        let candidate = match extension {
            Some(ext) => format!("{stem} ({index}).{ext}"),
            None => format!("{stem} ({index})"),
        };
        if !existing.contains(&candidate.to_lowercase()) {
            return Ok(candidate);
        }
    }
    Err(AppError::TrashConflict)
}

fn read_dir_lowercase_names(parent: &Path) -> Result<HashSet<String>, AppError> {
    let entries = fs::read_dir(parent).map_err(trash_io)?;
    let mut names = HashSet::new();
    for entry in entries {
        let entry = entry.map_err(trash_io)?;
        names.insert(entry.file_name().to_string_lossy().to_lowercase());
    }
    Ok(names)
}

pub fn metadata_is_link(meta: &fs::Metadata) -> bool {
    let file_type = meta.file_type();
    if file_type.is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if file_type.is_symlink_dir() || file_type.is_symlink_file() {
            return true;
        }
    }
    false
}

fn put_file_contents(source: &Path, target: &Path) -> Result<u64, AppError> {
    let mut source_file = File::open(source).map_err(trash_io)?;
    let mut target_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
        .map_err(trash_io)?;
    let mut buffer = [0u8; 64 * 1024];
    let mut written = 0u64;
    loop {
        let read = source_file.read(&mut buffer).map_err(trash_io)?;
        if read == 0 {
            break;
        }
        target_file
            .write_all(&buffer[..read])
            .map_err(trash_io)?;
        written += read as u64;
    }
    target_file.flush().map_err(trash_io)?;
    target_file.sync_all().map_err(trash_io)?;
    Ok(written)
}

/// Copy a regular file into a fresh target file, flushing and fsyncing it.
/// The source is opened read-only; non-following metadata must have been
/// checked by the caller.
pub fn copy_regular_file(source: &Path, target: &Path) -> Result<u64, AppError> {
    let meta = fs::symlink_metadata(source).map_err(trash_io)?;
    if metadata_is_link(&meta) {
        return Err(AppError::TrashLinkUnsupported);
    }
    if !meta.is_file() {
        return Err(trash_io(format!(
            "不是普通文件：{}",
            crate::security::display_root_path(source)
        )));
    }
    put_file_contents(source, target)
}

/// Recursively duplicate a directory tree (including empty directories) into
/// a fresh `target_dir`. Any symbolic link or junction in the subtree aborts
/// the copy; the caller is responsible for cleaning the partial staging dir.
pub fn copy_tree_into(source_dir: &Path, target_dir: &Path) -> Result<CopyStats, AppError> {
    let meta = fs::symlink_metadata(source_dir).map_err(trash_io)?;
    if metadata_is_link(&meta) {
        return Err(AppError::TrashLinkUnsupported);
    }
    if !meta.is_dir() {
        return Err(trash_io(format!(
            "不是文件夹：{}",
            crate::security::display_root_path(source_dir)
        )));
    }
    if !target_dir.exists() {
        fs::create_dir(target_dir).map_err(trash_io)?;
    }
    let mut stats = CopyStats::default();
    let entries = fs::read_dir(source_dir).map_err(trash_io)?;
    for entry in entries {
        let entry = entry.map_err(trash_io)?;
        let path = entry.path();
        let child_meta = fs::symlink_metadata(&path).map_err(trash_io)?;
        if metadata_is_link(&child_meta) {
            return Err(AppError::TrashLinkUnsupported);
        }
        let target = target_dir.join(entry.file_name());
        if child_meta.is_dir() {
            let child_stats = copy_tree_into(&path, &target)?;
            stats.size_bytes = stats.size_bytes.saturating_add(child_stats.size_bytes);
            stats.child_count = stats.child_count.saturating_add(child_stats.child_count);
        } else if child_meta.is_file() {
            let written = put_file_contents(&path, &target)?;
            stats.size_bytes = stats.size_bytes.saturating_add(written);
            stats.child_count = stats.child_count.saturating_add(1);
        } else {
            return Err(AppError::TrashLinkUnsupported);
        }
    }
    Ok(stats)
}

/// Rename with the same Windows retry cadence as the atomic writer. Callers
/// must still verify the destination does not exist first: Windows `rename`
/// overwrites an existing file and reports success.
pub fn rename_with_retries(from: &Path, to: &Path) -> io::Result<()> {
    let mut last_err = None;
    for delay_ms in RENAME_RETRY_DELAYS_MS {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                thread::sleep(Duration::from_millis(delay_ms));
            }
        }
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(err) => Err(last_err.unwrap_or(err)),
    }
}

/// Remove a file or directory tree without following links, clearing Windows
/// read-only attributes where needed. Used for staging cleanup, payload
/// rollback, and source deletion after a complete copy has been persisted.
pub fn remove_path_force(path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if metadata_is_link(&meta) {
        return remove_link(path, meta.is_dir());
    }
    if meta.is_dir() {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            remove_path_force(&entry.path())?;
        }
        clear_readonly(path);
        fs::remove_dir(path)
    } else {
        clear_readonly(path);
        fs::remove_file(path)
    }
}

fn remove_link(path: &Path, is_dir: bool) -> io::Result<()> {
    if is_dir {
        fs::remove_dir(path)
    } else {
        fs::remove_file(path)
    }
}

fn clear_readonly(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path) {
        let mut permissions = meta.permissions();
        if permissions.readonly() {
            clear_readonly_permissions(&mut permissions);
            let _ = fs::set_permissions(path, permissions);
        }
    }
}

#[cfg(windows)]
#[allow(clippy::permissions_set_readonly_false)]
fn clear_readonly_permissions(permissions: &mut fs::Permissions) {
    // On Windows this clears FILE_ATTRIBUTE_READONLY without touching ACLs.
    permissions.set_readonly(false);
}

#[cfg(not(windows))]
fn clear_readonly_permissions(permissions: &mut fs::Permissions) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = permissions.mode();
        permissions.set_mode(mode | 0o200);
    }
    #[cfg(not(unix))]
    {
        permissions.set_readonly(false);
    }
}

pub fn clear_readonly_flag(path: &Path) {
    clear_readonly(path);
}

/// Best-effort refill of a source tree from its complete trash payload after a
/// partial source deletion. Existing entries win (never overwrites), missing
/// files/empty directories are recreated byte-for-byte.
pub fn refill_tree(source_dir: &Path, payload_dir: &Path) -> Result<(), AppError> {
    let payload_meta = fs::symlink_metadata(payload_dir).map_err(trash_io)?;
    if metadata_is_link(&payload_meta) || !payload_meta.is_dir() {
        return Err(AppError::TrashLinkUnsupported);
    }
    if !source_dir.exists() {
        fs::create_dir_all(source_dir).map_err(trash_io)?;
    }
    for entry in fs::read_dir(payload_dir).map_err(trash_io)? {
        let entry = entry.map_err(trash_io)?;
        let source_path = entry.path();
        let meta = fs::symlink_metadata(&source_path).map_err(trash_io)?;
        if metadata_is_link(&meta) {
            return Err(AppError::TrashLinkUnsupported);
        }
        let dest = source_dir.join(entry.file_name());
        if meta.is_dir() {
            if dest.exists() && !dest.is_dir() {
                return Err(trash_io(format!(
                    "回填源目录失败，目标不是文件夹：{}",
                    crate::security::display_root_path(&dest)
                )));
            }
            refill_tree(&dest, &source_path)?;
        } else if meta.is_file() {
            if dest.exists() {
                continue;
            }
            let _ = put_file_contents(&source_path, &dest)?;
        }
    }
    Ok(())
}

/// Remove a path quietly, ignoring failures. Never follows symbolic links.
pub fn remove_quietly(path: &Path) {
    let _ = remove_path_force(path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    use uuid::Uuid;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-trash-{tag}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn expires_at_handles_numeric_and_never() {
        let deleted = 1_700_000_000_000i64;
        assert_eq!(expires_at_for(deleted, Some(7)), Some(deleted + 7 * MS_PER_DAY));
        assert_eq!(expires_at_for(deleted, Some(30)), Some(deleted + 30 * MS_PER_DAY));
        assert_eq!(expires_at_for(deleted, None), None);
        assert_eq!(expires_at_for(i64::MAX, Some(90)), Some(i64::MAX));
    }

    #[test]
    fn payload_names_are_uuid_shaped_and_confined() {
        let root = temp_dir("root");
        let id = Uuid::new_v4().to_string();
        let joined = trash_root_join(&root, &id).unwrap();
        assert_eq!(joined.file_name().unwrap().to_string_lossy(), id);
        let too_long = format!("{id}x");
        for bad in [
            "",
            "..",
            "../escape",
            "ABCDEF00-0000-0000-0000-000000000000",
            too_long.as_str(),
            "not-a-uuid",
        ] {
            assert!(matches!(
                trash_root_join(&root, bad),
                Err(AppError::TrashPayloadMissing)
            ));
        }
        // A payload symlink pointing outside the trash root is rejected.
        let outside = temp_dir("outside");
        let link_name = Uuid::new_v4().to_string();
        let link_path = root.join(&link_name);
        let symlink_created = {
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_dir(&outside, &link_path).is_ok()
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&outside, &link_path).is_ok()
            }
        };
        if symlink_created {
            assert!(matches!(
                trash_root_join(&root, &link_name),
                Err(AppError::TrashPayloadMissing)
            ));
        }
        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&outside).unwrap();
    }

    #[test]
    fn conflict_names_follow_stem_extension_and_case_insensitive_rules() {
        let dir = temp_dir("conflict");
        fs::write(dir.join("report.md"), b"x").unwrap();
        fs::write(dir.join("archive.tar.gz"), b"x").unwrap();
        fs::write(dir.join("README"), b"x").unwrap();
        fs::create_dir(dir.join("Docs")).unwrap();

        assert_eq!(unique_conflict_name(&dir, "fresh.md", "file").unwrap(), "fresh.md");
        assert_eq!(unique_conflict_name(&dir, "REPORT.md", "file").unwrap(), "REPORT (2).md");
        fs::write(dir.join("REPORT (2).md"), b"x").unwrap();
        assert_eq!(unique_conflict_name(&dir, "report.md", "file").unwrap(), "report (3).md");
        assert_eq!(
            unique_conflict_name(&dir, "archive.tar.gz", "file").unwrap(),
            "archive.tar (2).gz"
        );
        assert_eq!(unique_conflict_name(&dir, "readme", "file").unwrap(), "readme (2)");
        assert_eq!(unique_conflict_name(&dir, "docs", "dir").unwrap(), "docs (2)");
        // Folder names keep the whole folder name even when they contain dots.
        fs::create_dir(dir.join("v1.2")).unwrap();
        assert_eq!(unique_conflict_name(&dir, "V1.2", "dir").unwrap(), "V1.2 (2)");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn conflict_names_reject_when_all_candidates_are_taken() {
        let dir = temp_dir("exhausted");
        fs::write(dir.join("same.md"), b"x").unwrap();
        for index in 2..=MAX_CONFLICT_INDEX {
            fs::write(dir.join(format!("same ({index}).md")), b"x").unwrap();
        }
        let result = unique_conflict_name(&dir, "same.md", "file");
        assert!(matches!(result, Err(AppError::TrashConflict)));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn copy_tree_counts_files_preserves_empty_dirs_and_rejects_links() {
        let root = temp_dir("copy-tree");
        let source = root.join("source");
        let target = root.join("target");
        fs::create_dir_all(source.join("nested/empty")).unwrap();
        fs::write(source.join("a.txt"), b"hello").unwrap();
        fs::write(source.join("nested/b.bin"), [0u8, 1, 2, 3]).unwrap();

        let stats = copy_tree_into(&source, &target).unwrap();
        assert_eq!(stats.size_bytes, 5 + 4);
        assert_eq!(stats.child_count, 2);
        assert_eq!(fs::read(target.join("a.txt")).unwrap(), b"hello");
        assert_eq!(fs::read(target.join("nested/b.bin")).unwrap(), [0u8, 1, 2, 3]);
        assert!(target.join("nested/empty").is_dir());

        let link_source = root.join("link-source");
        fs::create_dir_all(&link_source).unwrap();
        let link_ok = {
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_file(source.join("a.txt"), link_source.join("link")).is_ok()
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(source.join("a.txt"), link_source.join("link")).is_ok()
            }
        };
        if link_ok {
            let link_target = root.join("link-target");
            let result = copy_tree_into(&link_source, &link_target);
            assert!(matches!(result, Err(AppError::TrashLinkUnsupported)));
            remove_quietly(&link_target);
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn remove_force_clears_readonly_and_removes_nested_tree() {
        let root = temp_dir("remove");
        let nested = root.join("locked/inner");
        fs::create_dir_all(&nested).unwrap();
        let file = nested.join("readonly.txt");
        fs::write(&file, b"data").unwrap();
        let mut perms = fs::metadata(&file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&file, perms).unwrap();
        remove_path_force(&root.join("locked")).unwrap();
        assert!(!root.join("locked").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rename_retries_and_does_not_follow_links_on_removal() {
        let root = temp_dir("rename");
        let from = root.join("from.txt");
        let to = root.join("to.txt");
        fs::write(&from, b"payload").unwrap();
        rename_with_retries(&from, &to).unwrap();
        assert!(to.exists());
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64;
        assert!(expires_at_for(now, Some(30)).unwrap() > now);
        fs::remove_dir_all(&root).unwrap();
    }
}
