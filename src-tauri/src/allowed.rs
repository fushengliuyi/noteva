use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::error::AppError;

/// Session-scoped allow-list of paths the user has explicitly opened
/// (via the OS dialog, a recent entry, or a folder tree).
///
/// Noteva no longer requires a "workspace": the trust boundary is whatever the
/// user actually picked, exactly like an editor such as Sublime Text.
#[derive(Default)]
pub struct AllowedPaths {
    folders: HashSet<PathBuf>,
    files: HashSet<PathBuf>,
}

/// Case- and separator-insensitive key for path comparison.
///
/// Windows `canonicalize` returns verbatim paths (`\\?\F:\...`) while the paths
/// coming from dialogs and the UI do not carry that prefix. Normalizing both
/// forms here keeps grants and checks consistent; the same key also collapses
/// `/` and `\` separators.
fn path_key(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let trimmed = raw.strip_prefix("//?/").unwrap_or(&raw);
    let trimmed = trimmed.trim_end_matches('/');
    let trimmed = if trimmed.is_empty() { "/" } else { trimmed };
    trimmed.to_lowercase()
}

fn is_same_or_under(path: &Path, base: &Path) -> bool {
    let key = path_key(path);
    let base_key = path_key(base);
    key == base_key || key.starts_with(&format!("{base_key}/"))
}

impl AllowedPaths {
    pub fn grant(&mut self, path: &Path) -> Result<PathBuf, AppError> {
        if !path.exists() {
            // Save-as target that does not exist yet: trust the folder the user picked in
            // the OS save dialog, and allow exactly this new file inside it.
            let parent = path
                .parent()
                .ok_or_else(|| AppError::InvalidPath(path.display().to_string()))?;
            let canon_parent = std::fs::canonicalize(parent)?;
            let file_name = path
                .file_name()
                .ok_or_else(|| AppError::InvalidPath(path.display().to_string()))?;
            self.folders.insert(canon_parent.clone());
            let new_file = canon_parent.join(file_name);
            self.files.insert(new_file.clone());
            return Ok(new_file);
        }
        let canon = std::fs::canonicalize(path)?;
        if canon.is_dir() {
            self.folders.insert(canon.clone());
        } else if canon.is_file() {
            self.files.insert(canon.clone());
        } else {
            return Err(AppError::InvalidPath(format!(
                "Not a file or folder: {}",
                path.display()
            )));
        }
        Ok(canon)
    }

    /// Drop grants at `path` and (when it is a folder) everything beneath it.
    /// Used after a rename so the old location stops being trusted.
    pub fn revoke(&mut self, path: &Path) {
        self.folders.retain(|folder| !is_same_or_under(folder, path));
        self.files.retain(|file| !is_same_or_under(file, path));
    }

    fn file_allowed(&self, path: &Path) -> bool {
        let key = path_key(path);
        self.files.iter().any(|file| path_key(file) == key)
    }

    fn folder_allows(&self, path: &Path) -> bool {
        self.folders
            .iter()
            .any(|folder| is_same_or_under(path, folder))
    }

    pub fn is_allowed(&self, path: &Path) -> bool {
        if self.file_allowed(path) {
            return true;
        }
        if let Some(parent) = path.parent() {
            if self.folder_allows(parent) {
                return true;
            }
        }
        if let Ok(canon) = std::fs::canonicalize(path) {
            if self.file_allowed(&canon) {
                return true;
            }
            return self.folder_allows(&canon);
        }
        false
    }

    /// Ensure `path` may be read/written, returning its canonical path.
    pub fn ensure(&self, path: &Path) -> Result<PathBuf, AppError> {
        if !self.is_allowed(path) {
            return Err(AppError::PathOutsideWorkspace(path.display().to_string()));
        }
        Ok(std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
    }

    pub fn has_folder(&self, path: &Path) -> bool {
        let key = path_key(path);
        self.folders.iter().any(|folder| path_key(folder) == key)
    }
}