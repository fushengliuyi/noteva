use std::path::{Component, Path, PathBuf};

use crate::error::AppError;

/// Normalize and verify a workspace root directory exists.
pub fn canonicalize_workspace_root(path: &Path) -> Result<PathBuf, AppError> {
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

/// Resolve an existing file or directory and guarantee its canonical path stays inside `root`.
pub fn resolve_existing_within(root: &Path, rel_path: &str) -> Result<PathBuf, AppError> {
    let canon_root = canonicalize_workspace_root(root)?;
    let rel = validate_rel_path(rel_path)?;
    let joined = canon_root.join(rel);
    let canon_target = std::fs::canonicalize(&joined)?;
    if !canon_target.starts_with(&canon_root) {
        return Err(AppError::PathOutsideWorkspace(rel_path.to_string()));
    }
    Ok(canon_target)
}

/// Resolve a new (not-yet-existing) path by validating its nearest existing ancestor inside `root`.
pub fn resolve_new_within(root: &Path, rel_path: &str) -> Result<PathBuf, AppError> {
    let canon_root = canonicalize_workspace_root(root)?;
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
