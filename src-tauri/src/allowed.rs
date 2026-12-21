use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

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
    let components: Vec<Component<'_>> = path.components().collect();
    for end in (1..=components.len()).rev() {
        let mut prefix = PathBuf::new();
        for component in &components[..end] {
            prefix.push(component.as_os_str());
        }
        if let Ok(canon_prefix) = std::fs::canonicalize(&prefix) {
            let mut out = canon_prefix;
            for component in &components[end..] {
                match component {
                    Component::CurDir => {}
                    Component::ParentDir => {
                        out.pop();
                    }
                    Component::Normal(name) => out.push(name),
                    Component::Prefix(prefix) => out.push(prefix.as_os_str()),
                    Component::RootDir => out.push(component.as_os_str()),
                }
            }
            return out;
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImageReferenceKind {
    Relative,
    Absolute,
    Unc,
}

/// Parse an image reference into a normalized path and its kind. Returns None
/// for URLs/data URIs, empty paths, control characters, malformed `file://`
/// references and colon-bearing relative components. `?query` / `#fragment`
/// are dropped.
///
/// Percent-decoding happens before separator normalization so an encoded
/// backslash (`%5C%5Cnas%5Cshare`) cannot reappear after the path has already
/// been classified as relative.
fn normalize_image_reference(src: &str) -> Option<(String, ImageReferenceKind)> {
    let mut raw = src.trim();
    if raw.is_empty() {
        return None;
    }

    let mut from_file_uri = false;
    if raw
        .get(..7)
        .map(|prefix| prefix.eq_ignore_ascii_case("file://"))
        .unwrap_or(false)
    {
        raw = &raw[7..];
        from_file_uri = true;
        if raw
            .get(..9)
            .map(|prefix| prefix.eq_ignore_ascii_case("localhost"))
            .unwrap_or(false)
            && raw.as_bytes().get(9) == Some(&b'/')
        {
            raw = &raw[9..];
        }
    }

    let without_suffix = raw.split(['?', '#']).next().unwrap_or("");
    if without_suffix.is_empty() {
        return None;
    }
    let decoded = percent_decode(without_suffix);
    if decoded.is_empty() || decoded.chars().any(char::is_control) {
        return None;
    }
    let normalized = decoded.replace('\\', "/");

    // `file:///C:/...` leaves a leading slash after stripping `file://`.
    let normalized = if normalized.starts_with('/')
        && normalized
            .as_bytes()
            .get(1)
            .map(|b| b.is_ascii_alphabetic())
            .unwrap_or(false)
        && normalized.as_bytes().get(2) == Some(&b':')
        && normalized.as_bytes().get(3) == Some(&b'/')
    {
        normalized[1..].to_string()
    } else {
        normalized
    };

    // Protocol-relative and UNC paths (`//host/share`, `\\host\share`, and
    // `file:////host/share`) must never reach `canonicalize` unless the user
    // explicitly authorized a matching UNC folder root.
    if normalized.starts_with("//") {
        return Some((normalized, ImageReferenceKind::Unc));
    }

    let is_drive = normalized.len() >= 3
        && normalized.as_bytes()[0].is_ascii_alphabetic()
        && normalized.as_bytes()[1] == b':'
        && normalized.as_bytes()[2] == b'/';
    if normalized.starts_with('/') || is_drive {
        if from_file_uri && normalized.len() <= 1 {
            return None;
        }
        return Some((normalized, ImageReferenceKind::Absolute));
    }

    if from_file_uri {
        return None;
    }
    // Reject URL schemes (`https:`), drive-relative paths (`C:foo`) and
    // colon-bearing components. On Windows `PathBuf::push` treats a component
    // with a drive prefix as a replacement, which would discard the document
    // folder we resolved against.
    if normalized.contains(':') {
        return None;
    }

    Some((normalized, ImageReferenceKind::Relative))
}

/// Lowercase, `/`-separated key for a UNC path. Windows canonicalizes UNC
/// roots to `\\?\UNC\server\share`, so fold that verbatim prefix back into
/// `//server/share` and normalize `.`/`..` lexically without touching disk.
/// Returns None for non-UNC paths or paths that climb above the share root.
fn unc_path_key(path: &Path) -> Option<String> {
    let raw = path.to_string_lossy().replace('\\', "/");
    let trimmed = raw.trim_end_matches('/');
    let rest = if trimmed
        .get(..8)
        .map(|prefix| prefix.eq_ignore_ascii_case("//?/UNC/"))
        .unwrap_or(false)
    {
        &trimmed[8..]
    } else {
        trimmed.strip_prefix("//")?
    };

    let mut parts: Vec<String> = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                if parts.len() <= 2 {
                    return None;
                }
                parts.pop();
            }
            name => {
                if name.contains(':') {
                    return None;
                }
                parts.push(name.to_lowercase());
            }
        }
    }
    if parts.len() < 2 {
        return None;
    }
    Some(format!("//{}", parts.join("/")))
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

    /// Folders the user explicitly opened, used to extend the asset protocol
    /// scope to the same trust boundary as file reads.
    pub fn folder_roots(&self) -> Vec<PathBuf> {
        self.folders.iter().cloned().collect()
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
        // Grants are canonical paths, so the request must be canonicalized
        // first: a Junction/symlink under a granted folder may resolve
        // outside it and must not ride on the raw parent's prefix. Missing
        // targets resolve through their nearest existing ancestor, so a
        // deleted or not-yet-created file inside the grant still passes.
        let canon = canonicalize_lenient(path);
        self.file_allowed(&canon) || self.folder_allows(&canon)
    }

    /// Ensure `path` may be read/written, returning its canonical path.
    pub fn ensure(&self, path: &Path) -> Result<PathBuf, AppError> {
        let canon = canonicalize_lenient(path);
        if !(self.file_allowed(&canon) || self.folder_allows(&canon)) {
            return Err(AppError::PathOutsideWorkspace(path.display().to_string()));
        }
        Ok(std::fs::canonicalize(&canon).unwrap_or(canon))
    }

    /// Whether a UNC reference falls under a folder the user already granted
    /// as UNC. Pure string comparison: never canonicalizes or touches the
    /// network while deciding.
    fn unc_root_allows(&self, candidate: &str) -> bool {
        let Some(candidate_key) = unc_path_key(Path::new(candidate)) else {
            return false;
        };
        self.folders.iter().any(|folder| {
            let Some(folder_key) = unc_path_key(folder) else {
                return false;
            };
            candidate_key == folder_key
                || candidate_key
                    .strip_prefix(&folder_key)
                    .map(|rest| rest.starts_with('/'))
                    .unwrap_or(false)
        })
    }

    /// Resolve an image reference used by `doc_path`. Relative paths resolve
    /// against the document's folder and may use `..` only while the result
    /// stays inside that folder or an allowed folder. Legacy absolute paths and
    /// `file:///` URIs are accepted only when they land inside the document's
    /// folder or an allowed path and actually exist as a file.
    ///
    /// UNC / protocol-relative references are rejected before any filesystem
    /// call unless they fall under a folder the user already granted as UNC,
    /// so document content can never trigger network filesystem access.
    pub fn resolve_image_for_document(
        &self,
        doc_path: &Path,
        src: &str,
    ) -> Result<Option<PathBuf>, AppError> {
        let doc = self.ensure(doc_path)?;
        let Some(parent) = doc.parent() else {
            return Ok(None);
        };
        let parent_canon = std::fs::canonicalize(parent).unwrap_or_else(|_| canonicalize_lenient(parent));
        let Some((reference, kind)) = normalize_image_reference(src) else {
            return Ok(None);
        };

        let candidate = match kind {
            ImageReferenceKind::Relative => {
                let mut target = parent_canon.clone();
                for part in reference.split('/') {
                    match part {
                        "" | "." => continue,
                        ".." => {
                            if !target.pop() {
                                return Ok(None);
                            }
                        }
                        name => {
                            if name.contains(':') || name.contains('\\') {
                                return Ok(None);
                            }
                            target.push(name);
                        }
                    }
                }
                target
            }
            ImageReferenceKind::Absolute => PathBuf::from(&reference),
            ImageReferenceKind::Unc => {
                if !self.unc_root_allows(&reference) {
                    return Ok(None);
                }
                PathBuf::from(&reference)
            }
        };

        let Ok(canonical) = std::fs::canonicalize(&candidate) else {
            return Ok(None);
        };
        if !canonical.is_file() {
            return Ok(None);
        }
        if !canonical.starts_with(&parent_canon) && !self.is_allowed(&canonical) {
            return Ok(None);
        }
        Ok(Some(canonical))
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

    #[test]
    fn resolve_image_for_document_handles_relative_and_legacy_paths() {
        let root = temp_dir();
        let vault = root.join("vault");
        let doc = vault.join("sub").join("doc.md");
        let image = vault.join("assets").join("pic.png");
        let outside = root.join("outside").join("secret.png");
        write_file(&doc);
        write_file(&image);
        write_file(&outside);

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        let expected = std::fs::canonicalize(&image).unwrap();

        for reference in [
            "../assets/pic.png",
            "..\\assets\\pic.png",
            "..%5Cassets%5Cpic.png",
            "%2e%2e/assets/pic.png",
            "../assets/pic.png?lastModify=1712#frag",
        ] {
            assert_eq!(
                allowed.resolve_image_for_document(&doc, reference).unwrap(),
                Some(expected.clone()),
                "relative reference {reference}"
            );
        }

        let absolute = crate::security::display_root_path(&expected).replace('\\', "/");
        assert_eq!(
            allowed.resolve_image_for_document(&doc, &absolute).unwrap(),
            Some(expected.clone()),
            "absolute path inside the allowed folder"
        );
        let uri = if cfg!(windows) {
            format!("file:///{absolute}")
        } else {
            format!("file://{absolute}")
        };
        assert_eq!(
            allowed.resolve_image_for_document(&doc, &uri).unwrap(),
            Some(expected.clone()),
            "file URI inside the allowed folder"
        );

        // Paths outside the granted folder are never resolved, even when they exist.
        let outside_abs = crate::security::display_root_path(&outside).replace('\\', "/");
        let outside_uri = if cfg!(windows) {
            format!("file:///{outside_abs}")
        } else {
            format!("file://{outside_abs}")
        };
        for reference in [
            "../../outside/secret.png",
            outside_abs.as_str(),
            outside_uri.as_str(),
            "https://example.com/pic.png",
            "data:image/png;base64,AAAA",
            "../assets/missing.png",
        ] {
            assert_eq!(
                allowed.resolve_image_for_document(&doc, reference).unwrap(),
                None,
                "must not resolve {reference}"
            );
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn resolve_image_for_document_keeps_single_file_scope() {
        let root = temp_dir();
        let doc = root.join("sub").join("doc.md");
        let sibling = root.join("sub").join("sibling.png");
        let parent_image = root.join("assets").join("pic.png");
        write_file(&doc);
        write_file(&sibling);
        write_file(&parent_image);

        let mut allowed = AllowedPaths::default();
        allowed.grant(&doc).unwrap();

        assert_eq!(
            allowed.resolve_image_for_document(&doc, "sibling.png").unwrap(),
            Some(std::fs::canonicalize(&sibling).unwrap())
        );
        assert_eq!(
            allowed
                .resolve_image_for_document(&doc, "../assets/pic.png")
                .unwrap(),
            None
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn unc_path_keys_fold_verbatim_prefix_and_reject_escapes() {
        assert_eq!(
            unc_path_key(Path::new(r"\\server\share\notes")),
            Some("//server/share/notes".to_string())
        );
        assert_eq!(
            unc_path_key(Path::new(r"\\?\UNC\Server\Share\Notes")),
            Some("//server/share/notes".to_string())
        );
        assert_eq!(
            unc_path_key(Path::new("//server/share/notes/")),
            Some("//server/share/notes".to_string())
        );
        assert_eq!(
            unc_path_key(Path::new("//server/share/notes/sub/../a.png")),
            Some("//server/share/notes/a.png".to_string())
        );
        assert_eq!(unc_path_key(Path::new(r"F:\notes")), None);
        assert_eq!(unc_path_key(Path::new("//server")), None);
        assert_eq!(unc_path_key(Path::new("//server/share/../../escape")), None);
        assert_eq!(unc_path_key(Path::new("//server/share/a:b.png")), None);
    }

    #[test]
    fn unc_root_allows_only_granted_unc_folders() {
        let mut allowed = AllowedPaths::default();
        allowed
            .folders
            .insert(PathBuf::from(r"\\?\UNC\noteva-test-host-xyz\share\notes"));

        assert!(allowed.unc_root_allows("//noteva-test-host-xyz/share/notes/a.png"));
        assert!(allowed.unc_root_allows("//NOTEVA-TEST-HOST-XYZ/SHARE/Notes/a.png"));
        assert!(allowed.unc_root_allows("//noteva-test-host-xyz/share/notes/sub/../a.png"));
        assert!(!allowed.unc_root_allows("//noteva-test-host-xyz/share/other/a.png"));
        assert!(!allowed.unc_root_allows("//noteva-test-host-xyz/share/notes2/a.png"));
        assert!(!allowed.unc_root_allows("//other-host/share/notes/a.png"));
        assert!(!allowed.unc_root_allows("//noteva-test-host-xyz/share/notes/../../other/a.png"));

        // A local folder grant never authorizes a UNC path.
        let mut local = AllowedPaths::default();
        local.folders.insert(PathBuf::from(r"F:\notes"));
        assert!(!local.unc_root_allows("//server/share/a.png"));
    }

    #[test]
    fn resolve_image_for_document_rejects_unc_before_canonicalize() {
        let root = temp_dir();
        let doc = root.join("doc.md");
        write_file(&doc);
        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();

        for reference in [
            "//noteva-test-host-xyz.invalid/share/a.png",
            r"\\noteva-test-host-xyz.invalid\share\a.png",
            "%5C%5Cnoteva-test-host-xyz.invalid%5Cshare%5Ca.png",
            "%2F%2Fnoteva-test-host-xyz.invalid%2Fshare%2Fa.png",
            "file:////noteva-test-host-xyz.invalid/share/a.png",
            r"file:///\\noteva-test-host-xyz.invalid\share\a.png",
            "//noteva-test-host-xyz.invalid/share/notes/../../other/a.png",
            "//noteva-test-host-xyz.invalid/share/a%3Ab.png",
        ] {
            assert_eq!(
                allowed.resolve_image_for_document(&doc, reference).unwrap(),
                None,
                "UNC reference must be rejected before canonicalize: {reference}"
            );
        }

        // Encoded colons in relative components cannot replace the document
        // folder via `PathBuf::push` on Windows.
        for reference in ["assets/c%3Afoo.png", "assets/a%3Ab.png"] {
            assert_eq!(
                allowed.resolve_image_for_document(&doc, reference).unwrap(),
                None,
                "colon-bearing reference must be rejected: {reference}"
            );
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    fn create_dir_link(link: &Path, target: &Path) -> bool {
        #[cfg(windows)]
        {
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .status()
                .map(|status| status.success())
                .unwrap_or(false)
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
    }

    fn assert_outside(result: Result<PathBuf, AppError>, label: &str) {
        assert!(
            matches!(result, Err(AppError::PathOutsideWorkspace(_))),
            "{label} should be rejected as outside the workspace, got {result:?}"
        );
    }

    #[test]
    fn directory_links_cannot_bypass_folder_grant() {
        let root = temp_dir();
        let granted = root.join("granted");
        let outside = root.join("outside");
        std::fs::create_dir_all(&granted).unwrap();
        std::fs::create_dir_all(outside.join("nested")).unwrap();
        write_file(&outside.join("secret.txt"));
        write_file(&granted.join("normal.md"));

        let link = granted.join("link");
        if !create_dir_link(&link, &outside) {
            eprintln!(
                "skipping directory link escape test: could not create link at {}",
                link.display()
            );
            let _ = std::fs::remove_dir_all(&root);
            return;
        }

        let mut allowed = AllowedPaths::default();
        allowed.grant(&granted).unwrap();

        assert!(!allowed.is_allowed(&link.join("secret.txt")));
        // Existing file read/write, pending creation, and directories.
        assert_outside(
            allowed.ensure(&link.join("secret.txt")),
            "existing file through link",
        );
        assert_outside(
            allowed.ensure(&link.join("pending.md")),
            "not-yet-created file through link",
        );
        assert_outside(allowed.ensure(&link), "linked directory itself");
        assert_outside(
            allowed.ensure(&link.join("nested")),
            "directory inside linked target",
        );
        // Rename source/destination and trash target checks share the same
        // allow-list gate before their filesystem operations run.
        assert_outside(
            allowed.ensure(&link.join("secret.txt")),
            "rename source through link",
        );
        assert_outside(
            allowed.ensure(&link.join("renamed.txt")),
            "rename destination through link",
        );
        assert_outside(
            allowed.ensure(&link.join("secret.txt")),
            "trash target through link",
        );
        assert_eq!(
            std::fs::read_to_string(outside.join("secret.txt")).unwrap(),
            "test"
        );

        // Legitimate files and folders inside the grant keep working.
        assert!(allowed.ensure(&granted.join("normal.md")).is_ok());
        assert!(allowed.ensure(&granted.join("new.md")).is_ok());
        assert!(allowed.ensure(&granted).is_ok());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn file_symlinks_cannot_bypass_file_or_folder_grants() {
        let root = temp_dir();
        let granted = root.join("granted");
        let outside = root.join("outside");
        std::fs::create_dir_all(&granted).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        write_file(&secret);
        let link = granted.join("secret-link.txt");
        std::os::unix::fs::symlink(&secret, &link).unwrap();

        let mut folder_allowed = AllowedPaths::default();
        folder_allowed.grant(&granted).unwrap();
        assert!(!folder_allowed.is_allowed(&link));
        assert_outside(folder_allowed.ensure(&link), "symlink under folder grant");
        assert!(folder_allowed
            .ensure(&granted.join("pending-link.txt"))
            .is_ok());

        let mut file_allowed = AllowedPaths::default();
        let granted_target = file_allowed.grant(&link).unwrap();
        // Granting a symlink stores its canonical target, and checks compare
        // against that canonical path.
        assert!(same_path(&granted_target, &secret));
        assert!(file_allowed.ensure(&link).is_ok());
        assert_outside(
            file_allowed.ensure(&granted.join("other.txt")),
            "file grant stays exact",
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
