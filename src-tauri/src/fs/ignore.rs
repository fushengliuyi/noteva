//! Unified directory/file ignore rules shared by the folder tree, workspace
//! search and unused-asset scan. Built-in heavy folders and the `CACHEDIR.TAG`
//! cache-directory marker live here so every walker agrees on what to skip.
//! Layered rule files (`.gitignore` / `.git/info/exclude`) extend the same
//! `IgnoreStack` interface.

use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

/// Well-known heavy folders that are always skipped during scans.
pub(crate) const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "target",
    ".idea",
    ".vscode",
];

/// OS thumbnail files that are always skipped during scans.
pub(crate) const IGNORED_FILES: &[&str] = &[".DS_Store", "Thumbs.db"];

const TEMP_FILE_PREFIX: &str = ".noteva-tmp-";
const CACHEDIR_TAG_NAME: &str = "CACHEDIR.TAG";
/// The 43-byte header defined by the CACHEDIR.TAG specification.
const CACHEDIR_SIGNATURE: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";

pub(crate) fn is_temp_file_name(name: &str) -> bool {
    name.starts_with(TEMP_FILE_PREFIX)
}

pub(crate) fn is_ignored_file_name(name: &str) -> bool {
    is_temp_file_name(name) || IGNORED_FILES.contains(&name)
}

/// Whether `dir` is marked as a cache directory by a valid `CACHEDIR.TAG`:
/// a regular, non-symlink file whose first 43 bytes exactly match the spec
/// signature. Missing, truncated, unreadable, non-file or mismatched markers
/// all return `false`.
pub(crate) fn is_cache_dir(dir: &Path) -> bool {
    let tag_path = dir.join(CACHEDIR_TAG_NAME);
    let Ok(meta) = fs::symlink_metadata(&tag_path) else {
        return false;
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return false;
    }
    let Ok(file) = File::open(&tag_path) else {
        return false;
    };
    let mut header = [0u8; 43];
    if file
        .take(43)
        .read_exact(&mut header)
        .is_err()
    {
        return false;
    }
    header.as_slice() == CACHEDIR_SIGNATURE
}

/// Layered ignore evaluator shared by `tree`, `search` and `assets`.
///
/// A stack is created once for the scan root and extended via `enter_dir`
/// before descending into a child directory. The root itself is never passed
/// to `should_skip_*`, so an explicitly opened folder is always shown in full
/// even when it carries a `CACHEDIR.TAG` or matches a rule.
#[derive(Debug, Clone, Default)]
pub(crate) struct IgnoreStack {
    _private: (),
}

impl IgnoreStack {
    /// Root-level stack; only used to evaluate child entries.
    pub(crate) fn for_root(_canon_root: &Path) -> Self {
        Self::default()
    }

    /// Stack to use while walking entries inside `dir`.
    pub(crate) fn enter_dir(&self, _dir: &Path) -> Self {
        self.clone()
    }

    /// Whether the child directory `dir` (entry name `name`) and its whole
    /// subtree should be skipped.
    pub(crate) fn should_skip_dir(&self, dir: &Path, name: &str) -> bool {
        IGNORED_DIRS.contains(&name) || is_cache_dir(dir)
    }

    /// Whether the child file `path` (entry name `name`) should be skipped.
    pub(crate) fn should_skip_file(&self, _path: &Path, name: &str) -> bool {
        is_ignored_file_name(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-ignore-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_tag(dir: &Path, bytes: &[u8]) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(CACHEDIR_TAG_NAME), bytes).unwrap();
    }

    #[test]
    fn signature_is_exactly_43_bytes() {
        assert_eq!(CACHEDIR_SIGNATURE.len(), 43);
    }

    #[test]
    fn detects_valid_cachedir_tag() {
        let root = temp_dir();
        let exact = root.join("exact");
        write_tag(&exact, CACHEDIR_SIGNATURE);
        assert!(is_cache_dir(&exact));

        // The spec only fixes the first 43 bytes; trailing metadata is allowed.
        let extended = root.join("extended");
        let mut bytes = CACHEDIR_SIGNATURE.to_vec();
        bytes.extend_from_slice(b"\n# trailing text\n");
        write_tag(&extended, &bytes);
        assert!(is_cache_dir(&extended));

        assert!(!is_cache_dir(&root.join("missing")));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_invalid_or_non_file_cachedir_tags() {
        let root = temp_dir();

        let short = root.join("short");
        write_tag(&short, &CACHEDIR_SIGNATURE[..42]);
        assert!(!is_cache_dir(&short));

        let wrong = root.join("wrong");
        write_tag(&wrong, b"Signature: 00000000000000000000000000000000");
        assert!(!is_cache_dir(&wrong));

        let dir_tag = root.join("dir-tag");
        fs::create_dir_all(dir_tag.join(CACHEDIR_TAG_NAME)).unwrap();
        assert!(!is_cache_dir(&dir_tag));

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn builtin_names_are_skipped_by_the_stack() {
        let root = Path::new("/unused");
        let stack = IgnoreStack::for_root(root);
        let child = stack.enter_dir(root);
        for name in IGNORED_DIRS {
            let candidate = root.join(name);
            assert!(child.should_skip_dir(&candidate, name));
        }
        assert!(!child.should_skip_dir(&root.join("notes"), "notes"));
        let candidate = root.join("candidate");
        assert!(child.should_skip_file(&candidate, ".DS_Store"));
        assert!(child.should_skip_file(&candidate, "Thumbs.db"));
        assert!(child.should_skip_file(&candidate, ".noteva-tmp-abc"));
        assert!(!child.should_skip_file(&root.join("note.md"), "note.md"));
    }
}
