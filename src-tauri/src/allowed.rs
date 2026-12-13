use std::collections::HashSet;
use std::ffi::OsString;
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

/// Canonicalize a path even when it does not exist yet: resolve 8.3 short
/// names (e.g. `RUNNER~1`) and symlinks by canonicalizing the nearest
/// existing ancestor and re-appending the remaining components.
fn canonicalize_lenient(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }
    let mut parts: Vec<OsString> = Vec::new();
    let mut current = path.to_path_buf();
    while let Some(name) = current.file_name().map(|n| n.to_os_string()) {
        parts.push(name);
        match current.parent().map(|p| p.to_path_buf()) {
            Some(parent) if !parent.as_os_str().is_empty() => {
                if let Ok(canon_parent) = std::fs::canonicalize(&parent) {
                    let mut out = canon_parent;
                    for part in parts.iter().rev() {
                        out.push(part);
                    }
                    return out;
                }
                current = parent;
            }
            _ => break,
        }
    }
    path.to_path_buf()
}

/// Compare two paths the same way grants do (case/separator insensitive),
/// expanding 8.3 short names when the plain keys differ.
pub(crate) fn same_path(left: &Path, right: &Path) -> bool {
    path_key(left) == path_key(right)
        || path_key(&canonicalize_lenient(left)) == path_key(&canonicalize_lenient(right))
}

fn is_same_or_under(path: &Path, base: &Path) -> bool {
    let key = path_key(path);
    let base_key = path_key(base);
    key == base_key || key.starts_with(&format!("{base_key}/"))
}

/// Percent-decode an href the way browsers treat paths (`%20` -> space).
/// Malformed escapes stay literal; invalid UTF-8 becomes U+FFFD, and the
/// lookup then simply fails instead of naming some other file.
fn percent_decode(input: &str) -> String {
    fn hex(byte: u8) -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            _ => None,
        }
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Resolve a Markdown image reference against the folder that contains the
/// document. The reference is percent-decoded, any `?query`/`#fragment` is
/// dropped, and absolute paths, drive letters, UNC roots and control
/// characters are refused. `.`/`..` are normalized without ever climbing above
/// the folder, and the canonical result must still sit inside it — so a
/// symlink that points elsewhere is rejected too.
pub(crate) fn resolve_existing_within(root: &Path, rel_path: &str) -> Result<PathBuf, AppError> {
    let deny = || AppError::PathOutsideWorkspace(rel_path.to_string());
    let raw = rel_path.trim();
    let raw = raw.split(['#', '?']).next().unwrap_or("");
    if raw.is_empty() {
        return Err(AppError::InvalidPath("Empty relative path".into()));
    }
    let decoded = percent_decode(raw);
    if decoded.chars().any(char::is_control) {
        return Err(AppError::InvalidPath(format!(
            "Unsupported control characters in path: {rel_path}"
        )));
    }
    let normalized = decoded.replace('\\', "/");
    // Absolute (`/x`), drive-letter (`C:x`, `C:/x`) and UNC (`//server`) roots.
    if normalized.starts_with('/') || matches!(normalized.as_bytes().get(1), Some(b':')) {
        return Err(deny());
    }

    let mut parts: Vec<&str> = Vec::new();
    for part in normalized.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                if parts.pop().is_none() {
                    return Err(deny());
                }
            }
            name => parts.push(name),
        }
    }
    if parts.is_empty() {
        return Err(deny());
    }

    let canon_root = canonicalize_lenient(root);
    let mut target = canon_root.clone();
    for part in &parts {
        target.push(part);
    }
    let target = canonicalize_lenient(&target);
    if !target.starts_with(&canon_root) {
        return Err(deny());
    }
    Ok(target)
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
        let canon = canonicalize_lenient(path);
        self.folders.retain(|folder| !is_same_or_under(folder, &canon));
        self.files.retain(|file| !is_same_or_under(file, &canon));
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
        // The request may arrive in 8.3 short form while grants store the
        // canonical long form (and a folder-scoped request names the folder
        // itself, not one of its children). Expand the path and compare it —
        // and its parent — against the grants. A missing path resolves
        // against its nearest existing ancestor, so deleted files inside a
        // granted folder still pass.
        let canon = canonicalize_lenient(path);
        self.file_allowed(&canon) || self.folder_allows(&canon)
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
    fn folder_grant_covers_the_folder_itself() {
        let dir = temp_dir();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let mut allowed = AllowedPaths::default();
        let canon = allowed.grant(&dir).unwrap();

        // Folder-tree scans and re-authorization name the folder itself.
        assert!(allowed.is_allowed(&dir));
        assert!(allowed.is_allowed(&canon));
        assert!(allowed.is_allowed(&dir.join("sub")));
        // ...but the grant does not leak to the parent.
        if let Some(parent) = dir.parent() {
            assert!(!allowed.is_allowed(parent));
        }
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
    fn comparisons_expand_noncanonical_parent_segments() {
        let dir = temp_dir();
        let file = dir.join("a.md");
        write_file(&file);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&dir).unwrap();

        // A detour through a sibling folder still lands inside the grant.
        let detour = dir.join("sub").join("..").join("new.md");
        assert!(allowed.is_allowed(&detour));
        assert!(same_path(&dir.join("sub").join("..").join("a.md"), &file));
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

    #[test]
    fn resolve_existing_within_accepts_relative_images() {
        let dir = temp_dir();
        write_file(&dir.join("assets").join("a.png"));
        let resolved = resolve_existing_within(&dir, "./assets/a.png").unwrap();
        assert!(resolved.ends_with(Path::new("assets").join("a.png")));
        assert!(resolved.starts_with(std::fs::canonicalize(&dir).unwrap()));
        // A detour through a sibling that stays inside the folder is fine.
        assert!(resolve_existing_within(&dir, "assets/../assets/a.png").is_ok());
        // Query strings and fragments are not part of the file name.
        assert!(resolve_existing_within(&dir, "assets/a.png?raw=1#top").is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn resolve_existing_within_rejects_escapes() {
        let dir = temp_dir();
        write_file(&dir.join("assets").join("a.png"));
        let absolute = dir.join("assets").join("a.png").to_string_lossy().into_owned();
        let outside = dir
            .parent()
            .unwrap()
            .join("noteva-escape-secret.png")
            .to_string_lossy()
            .into_owned();
        for rel in [
            "../secret.png",
            "..\\secret.png",
            "%2e%2e%2fsecret.png",
            "%2E%2E%5Csecret.png",
            "a/../../secret.png",
            "/etc/passwd",
            "C:\\Windows\\win.ini",
            "//server/share/x.png",
            "assets/a%00.png",
            "",
        ] {
            assert!(
                resolve_existing_within(&dir, rel).is_err(),
                "should reject {rel}"
            );
        }
        // Absolute forms of paths that really exist are refused as well.
        assert!(resolve_existing_within(&dir, &absolute).is_err());
        assert!(resolve_existing_within(&dir, &outside).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
