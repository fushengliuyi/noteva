use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::error::AppError;

/// Session-scoped allow-list of paths the user has explicitly opened
/// (via the OS dialog, a recent entry, a drop, or a folder tree).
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

/// Compare two paths the same way grants do (case/separator insensitive).
pub(crate) fn same_path(left: &Path, right: &Path) -> bool {
    path_key(left) == path_key(right)
}

fn is_same_or_under(path: &Path, base: &Path) -> bool {
    let key = path_key(path);
    let base_key = path_key(base);
    key == base_key || key.starts_with(&format!("{base_key}/"))
}

impl AllowedPaths {
    pub fn grant(&mut self, path: &Path) -> Result<PathBuf, AppError> {
        if !path.exists() {
            // Save-as target that does not exist yet: trust exactly this new
            // file. The parent folder is deliberately NOT granted — the user
            // may have picked the Desktop or the drive root in the save dialog.
            let parent = path
                .parent()
                .ok_or_else(|| AppError::InvalidPath(path.display().to_string()))?;
            let canon_parent = std::fs::canonicalize(parent)?;
            let file_name = path
                .file_name()
                .ok_or_else(|| AppError::InvalidPath(path.display().to_string()))?;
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
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-allowed-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_file(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, "test").unwrap();
    }

    #[test]
    fn folder_grant_covers_nested_and_new_files() {
        let dir = temp_dir();
        let nested = dir.join("sub").join("file.md");
        write_file(&nested);
        let mut allowed = AllowedPaths::default();
        allowed.grant(&dir).unwrap();

        assert!(allowed.is_allowed(&nested));
        // A not-yet-created file inside the granted folder is writable.
        assert!(allowed.is_allowed(&dir.join("new.md")));
        // Outside the folder stays denied.
        let outside = dir.with_extension("outside");
        assert!(!allowed.is_allowed(&outside));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn file_grant_is_exact() {
        let dir = temp_dir();
        let first = dir.join("a.md");
        let second = dir.join("b.md");
        write_file(&first);
        write_file(&second);
        let mut allowed = AllowedPaths::default();
        allowed.grant(&first).unwrap();

        assert!(allowed.is_allowed(&first));
        assert!(!allowed.is_allowed(&second));
        assert!(!allowed.is_allowed(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn save_as_target_grants_only_the_new_file() {
        let dir = temp_dir();
        let target = dir.join("brand-new.md");
        let mut allowed = AllowedPaths::default();
        let granted = allowed.grant(&target).unwrap();
        assert!(same_path(&granted, &target));

        assert!(allowed.is_allowed(&target));
        // The sibling and the parent folder must NOT become trusted.
        assert!(!allowed.is_allowed(&dir.join("sibling.txt")));
        assert!(!allowed.is_allowed(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn revoke_drops_grants_at_and_below_the_path() {
        let dir = temp_dir();
        let doc = dir.join("doc.md");
        write_file(&doc);
        let sub = dir.join("sub");
        let inner = sub.join("inner.md");
        write_file(&inner);
        let mut allowed = AllowedPaths::default();
        allowed.grant(&doc).unwrap();
        allowed.grant(&sub).unwrap();
        assert!(allowed.is_allowed(&inner));

        allowed.revoke(&sub);
        // The sub-folder grant (and everything it covered) is gone...
        assert!(!allowed.is_allowed(&inner));
        // ...but grants elsewhere are untouched.
        assert!(allowed.is_allowed(&doc));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn path_keys_ignore_case_separators_and_verbatim_prefix() {
        assert_eq!(
            path_key(Path::new(r"\\?\C:\Notes\Sub\A.md")),
            path_key(Path::new("c:/notes/sub/a.md"))
        );
        assert_eq!(path_key(Path::new(r"F:\Notes")), path_key(Path::new("f:/notes/")));
    }
}
