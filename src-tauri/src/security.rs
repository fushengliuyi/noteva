use std::path::{Component, Path, PathBuf};

use crate::error::AppError;

/// Normalize and verify a root directory exists.
fn canonicalize_root(path: &Path) -> Result<PathBuf, AppError> {
    if !path.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "Not a directory: {}",
            path.display()
        )));
    }
    Ok(std::fs::canonicalize(path)?)
}

/// Convert a canonical path into a user-facing string without Windows' verbatim (`\\?\`) prefix.
/// Filesystem operations keep using the canonical `PathBuf`; only stored/displayed text is cleaned.
pub fn display_root_path(path: &Path) -> String {
    let raw = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            if stripped.len() > 2 && stripped.as_bytes()[1] == b':' {
                return stripped.to_string();
            }
        }
        if let Some(stripped) = raw.strip_prefix(r"\??\") {
            return stripped.to_string();
        }
    }
    raw
}

/// Validate a relative path string has no absolute prefix or parent traversal (`..`).
fn validate_rel_path(rel_path: &str) -> Result<PathBuf, AppError> {
    if rel_path.trim().is_empty() {
        return Err(AppError::InvalidPath("Empty relative path".into()));
    }
    let normalized = rel_path.replace('\\', "/");
    let candidate = PathBuf::from(&normalized);
    if candidate.is_absolute() {
        return Err(AppError::PathOutsideWorkspace(rel_path.to_string()));
    }
    for comp in candidate.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(AppError::PathOutsideWorkspace(rel_path.to_string()));
            }
        }
    }
    Ok(candidate)
}

/// Resolve a new (not-yet-existing) path by validating its nearest existing ancestor inside `root`.
pub fn resolve_new_within(root: &Path, rel_path: &str) -> Result<PathBuf, AppError> {
    let canon_root = canonicalize_root(root)?;
    let rel = validate_rel_path(rel_path)?;
    let joined = canon_root.join(&rel);

    let mut ancestor = joined.as_path();
    while !ancestor.exists() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| AppError::PathOutsideWorkspace(rel_path.to_string()))?;
    }
    let canon_ancestor = std::fs::canonicalize(ancestor)?;
    if !canon_ancestor.starts_with(&canon_root) {
        return Err(AppError::PathOutsideWorkspace(rel_path.to_string()));
    }
    Ok(joined)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-security-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn display_root_path_strips_windows_verbatim_prefix() {
        #[cfg(windows)]
        assert_eq!(
            display_root_path(Path::new(r"\\?\C:\Notes\a.md")),
            r"C:\Notes\a.md"
        );
        // Non-verbatim paths are passed through untouched.
        assert_eq!(display_root_path(Path::new("relative/notes")), "relative/notes");
    }

    #[test]
    fn rejects_absolute_and_parent_traversal_rel_paths() {
        assert!(validate_rel_path("../outside.md").is_err());
        assert!(validate_rel_path("sub/../../outside.md").is_err());
        assert!(matches!(
            validate_rel_path(&std::env::temp_dir().to_string_lossy()),
            Err(AppError::PathOutsideWorkspace(_))
        ));
        assert!(validate_rel_path("").is_err());
    }

    #[test]
    fn accepts_plain_relative_segments() {
        assert!(validate_rel_path("notes/daily.md").is_ok());
        assert!(validate_rel_path("./notes/a.md").is_ok());
        assert!(validate_rel_path(r"notes\win\a.md").is_ok());
    }

    #[test]
    fn resolve_new_within_allows_missing_directories_inside_root() {
        let root = temp_dir();
        let resolved = resolve_new_within(&root, "not-yet/created/a.md").unwrap();
        assert!(resolved.ends_with(Path::new("not-yet/created/a.md")));
        assert!(resolved.starts_with(std::fs::canonicalize(&root).unwrap()));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resolve_new_within_refuses_to_escape_the_root() {
        let root = temp_dir();
        assert!(resolve_new_within(&root, "../escape.md").is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
