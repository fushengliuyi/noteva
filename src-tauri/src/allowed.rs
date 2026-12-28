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

/// Result of authorizing a path without dereferencing its final symbolic link.
///
/// `link_path` keeps the final component exactly as the user opened it (only
/// the parent directory is canonicalized), so path-management operations
/// (rename/move/trash) act on the link itself. Content-level operations act
/// on `canonical_target`, which is only populated when the link resolves and
/// stays inside the session allow-list.
#[derive(Debug, Clone)]
pub struct LinkCheckedPath {
    /// Canonical parent + original final component (never dereferences final symlink).
    pub link_path: PathBuf,
    /// Canonical target when it exists and is inside the allow-list; `None` for broken symlinks.
    pub canonical_target: Option<PathBuf>,
    pub is_symlink: bool,
    pub is_broken: bool,
    pub target_is_dir: bool,
}

/// Pure allow-list decision for a resolved symlink target. The target must
/// always be inside the allow-list; additionally the link must live in a
/// granted folder, be explicitly granted itself, or point at an explicitly
/// granted file. Exposed to tests as the fallback check when the platform
/// refuses to create a symbolic link (Windows error 1314).
fn symlink_target_is_allowed(
    parent_granted: bool,
    link_granted: bool,
    target_allowed: bool,
    target_explicitly_granted: bool,
) -> bool {
    target_allowed && (parent_granted || link_granted || target_explicitly_granted)
}

/// Case- and separator-insensitive key for path comparison.
///
/// Windows `canonicalize` returns verbatim paths (`\\?\F:\...`) while the paths
/// coming from dialogs and the UI do not carry that prefix. Normalizing both
/// forms here keeps grants and checks consistent; the same key also collapses
/// `/` and `\` separators.
pub(crate) fn path_key(path: &Path) -> String {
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

    /// Authorize an export target file chosen in the save dialog without
    /// following a final symbolic link. A symlink at the target path is
    /// refused instead of resolving to its destination; only the exact target
    /// file is trusted (never its parent folder).
    pub fn grant_export_target(&mut self, path: &Path) -> Result<PathBuf, AppError> {
        let invalid = || AppError::InvalidPath(path.display().to_string());
        let parent = path.parent().ok_or_else(invalid)?;
        let file_name = path.file_name().ok_or_else(invalid)?;
        if file_name.is_empty() || file_name.to_str().map(|v| v == "." || v == "..").unwrap_or(false) {
            return Err(invalid());
        }
        let parent_canon = std::fs::canonicalize(parent)?;
        if !parent_canon.is_dir() {
            return Err(AppError::InvalidPath(format!(
                "Folder does not exist: {}",
                parent.display()
            )));
        }
        let target = parent_canon.join(file_name);
        match std::fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(AppError::InvalidPath(format!(
                        "Export target cannot be a symbolic link: {}",
                        target.display()
                    )));
                }
                if meta.is_dir() {
                    return Err(AppError::InvalidPath(format!(
                        "Target is a folder: {}",
                        target.display()
                    )));
                }
                if !meta.is_file() {
                    return Err(AppError::InvalidPath(format!(
                        "Not a regular file: {}",
                        target.display()
                    )));
                }
                self.files.insert(target.clone());
                Ok(target)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                self.files.insert(target.clone());
                Ok(target)
            }
            Err(err) => Err(AppError::Io(err)),
        }
    }

    /// Authorize a folder the user implicitly chose by selecting an export
    /// target (the sibling `assets/` directory of the exported Markdown).
    ///
    /// The folder may not exist yet, but its parent must. Only this exact
    /// directory and its descendants become trusted — the parent folder is
    /// deliberately NOT granted. An existing symbolic link or non-directory
    /// at the planned location is refused so copying can never follow it out
    /// of the export scope.
    pub fn grant_planned_folder(&mut self, path: &Path) -> Result<PathBuf, AppError> {
        let invalid = || AppError::InvalidPath(path.display().to_string());
        let parent = path.parent().ok_or_else(invalid)?;
        let name = path.file_name().ok_or_else(invalid)?;
        if name.is_empty() || name.to_str().map(|value| value == "." || value == "..").unwrap_or(false) {
            return Err(invalid());
        }
        let parent_canon = std::fs::canonicalize(parent)?;
        if !parent_canon.is_dir() {
            return Err(AppError::InvalidPath(format!(
                "Not a folder: {}",
                parent.display()
            )));
        }
        let planned = parent_canon.join(name);
        match std::fs::symlink_metadata(&planned) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(AppError::InvalidPath(format!(
                        "Not a regular folder: {}",
                        planned.display()
                    )));
                }
                let canon = std::fs::canonicalize(&planned)?;
                let direct_child = canon
                    .parent()
                    .map(|canon_parent| same_path(canon_parent, &parent_canon))
                    .unwrap_or(false);
                if !direct_child {
                    return Err(AppError::PathOutsideWorkspace(
                        planned.display().to_string(),
                    ));
                }
                self.folders.insert(canon.clone());
                Ok(canon)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                self.folders.insert(planned.clone());
                Ok(planned)
            }
            Err(err) => Err(AppError::Io(err)),
        }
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

    /// Individually granted files (e.g. a document opened on its own outside
    /// any opened folder), so markdown link relocation can cover them too.
    pub fn granted_files(&self) -> Vec<PathBuf> {
        self.files.iter().cloned().collect()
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

    /// Authorize `path` while keeping the final symbolic link itself distinct
    /// from its target. The parent directory is canonicalized and checked
    /// against the allow-list, then:
    ///
    /// - non-symlink: resolved leniently and required to be in the allow-list;
    /// - symlink: resolved with `canonicalize`; a target outside the allow-list
    ///   is always `PathOutsideWorkspace`, a missing target is reported as
    ///   broken (`canonical_target = None`), and a directory target sets
    ///   `target_is_dir`. Broken links only pass when their own location is
    ///   authorized, since there is no target to read.
    ///
    /// The returned `link_path` is canonical parent + original file name, so
    /// path-management commands operate on the link itself.
    pub fn ensure_no_follow_final(&self, path: &Path) -> Result<LinkCheckedPath, AppError> {
        let deny = || AppError::PathOutsideWorkspace(path.display().to_string());
        let parent = path.parent().ok_or_else(deny)?;
        let file_name = path.file_name().ok_or_else(deny)?;
        let canon_parent =
            std::fs::canonicalize(parent).unwrap_or_else(|_| canonicalize_lenient(parent));
        let link_path = canon_parent.join(file_name);

        let link_meta = std::fs::symlink_metadata(&link_path).ok();
        let is_symlink = link_meta
            .as_ref()
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false);

        let parent_granted = self.folder_allows(&canon_parent);
        let link_granted = self.file_allowed(&link_path);

        if is_symlink {
            return match std::fs::canonicalize(&link_path) {
                Ok(target) => {
                    let target_allowed =
                        self.file_allowed(&target) || self.folder_allows(&target);
                    if !symlink_target_is_allowed(
                        parent_granted,
                        link_granted,
                        target_allowed,
                        self.file_allowed(&target),
                    ) {
                        return Err(deny());
                    }
                    let target_is_dir = target.is_dir();
                    Ok(LinkCheckedPath {
                        link_path,
                        canonical_target: Some(target),
                        is_symlink: true,
                        is_broken: false,
                        target_is_dir,
                    })
                }
                Err(err) => {
                    if !(parent_granted || link_granted) {
                        return Err(deny());
                    }
                    if err.kind() == std::io::ErrorKind::NotFound {
                        Ok(LinkCheckedPath {
                            link_path,
                            canonical_target: None,
                            is_symlink: true,
                            is_broken: true,
                            target_is_dir: false,
                        })
                    } else {
                        Err(AppError::InvalidPath(format!(
                            "Cannot resolve symlink: {}",
                            path.display()
                        )))
                    }
                }
            };
        }

        let canonical = canonicalize_lenient(&link_path);
        let canonical_allowed = self.file_allowed(&canonical) || self.folder_allows(&canonical);
        let canonical_explicit = self.file_allowed(&canonical);
        if !(canonical_allowed
            && (parent_granted || link_granted || canonical_explicit))
        {
            return Err(deny());
        }
        let target_is_dir = link_meta.map(|meta| meta.is_dir()).unwrap_or(false);
        Ok(LinkCheckedPath {
            link_path,
            canonical_target: Some(canonical),
            is_symlink: false,
            is_broken: false,
            target_is_dir,
        })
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
pub(crate) mod test_support {
    use std::path::Path;

    /// Create a directory link: a Windows Junction (no privileges needed) or a
    /// Unix directory symlink.
    pub(crate) fn try_create_dir_link(link: &Path, target: &Path) -> bool {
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

    /// Create a file symbolic link. On Windows this needs Developer Mode or
    /// SeCreateSymbolicLinkPrivilege; when the OS returns
    /// ERROR_PRIVILEGE_NOT_HELD (os error 1314) the helper prints an explicit
    /// skip note and returns `false` so tests can fall back to pure-logic checks.
    pub(crate) fn try_create_file_symlink(link: &Path, target: &Path) -> bool {
        #[cfg(windows)]
        {
            match std::os::windows::fs::symlink_file(target, link) {
                Ok(()) => true,
                Err(err) if err.raw_os_error() == Some(1314) => {
                    eprintln!(
                        "skipping file symlink assertions: symlink privilege not held (os error 1314) at {}",
                        link.display()
                    );
                    false
                }
                Err(err) => panic!("symlink_file failed: {err}"),
            }
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
    }

    /// Pure decision-table assertions mirroring the iron rule in
    /// `ensure_no_follow_final`: a symlink target outside the allow-list is
    /// always rejected, and a valid target additionally needs the link's own
    /// location (or exact target) to be authorized.
    pub(crate) fn assert_symlink_decision_fallback() {
        assert!(super::symlink_target_is_allowed(true, false, true, false));
        assert!(super::symlink_target_is_allowed(false, false, true, true));
        assert!(super::symlink_target_is_allowed(false, true, true, false));
        assert!(!super::symlink_target_is_allowed(true, false, false, false));
        assert!(!super::symlink_target_is_allowed(true, true, false, false));
        assert!(!super::symlink_target_is_allowed(false, false, true, false));
        assert!(!super::symlink_target_is_allowed(false, true, false, true));
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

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

    fn assert_outside<T: std::fmt::Debug>(result: Result<T, AppError>, label: &str) {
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

    #[test]
    fn ensure_no_follow_final_classifies_regular_files_and_directories() {
        let root = temp_dir();
        let vault = root.join("vault");
        fs::create_dir_all(vault.join("sub")).unwrap();
        write_file(&vault.join("normal.md"));
        write_file(&vault.join("other.md"));
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        let normal = allowed
            .ensure_no_follow_final(&vault.join("normal.md"))
            .unwrap();
        assert!(!normal.is_symlink);
        assert!(!normal.is_broken);
        assert!(!normal.target_is_dir);
        assert_eq!(
            normal.canonical_target,
            Some(fs::canonicalize(vault.join("normal.md")).unwrap())
        );

        // A not-yet-created file inside the grant is authorized as a new file.
        let pending = allowed.ensure_no_follow_final(&vault.join("new.md")).unwrap();
        assert!(!pending.is_symlink);
        assert!(!pending.is_broken);
        assert!(!pending.target_is_dir);
        assert_eq!(
            pending.canonical_target,
            Some(fs::canonicalize(&vault).unwrap().join("new.md"))
        );

        // Real directories are classified with their directory metadata.
        let dir = allowed.ensure_no_follow_final(&vault.join("sub")).unwrap();
        assert!(dir.target_is_dir);
        assert!(!dir.is_symlink);

        // Outside paths and traversal escapes are rejected.
        let outside = root.join("outside.md");
        write_file(&outside);
        assert_outside(
            allowed.ensure_no_follow_final(&outside),
            "outside regular file",
        );
        assert_outside(
            allowed.ensure_no_follow_final(&vault.join("..").join("outside.md")),
            "traversal escape",
        );

        // A single-file grant works for that exact file only.
        let mut single = AllowedPaths::default();
        single.grant(&vault.join("normal.md")).unwrap();
        assert!(single
            .ensure_no_follow_final(&vault.join("normal.md"))
            .is_ok());
        assert_outside(
            single.ensure_no_follow_final(&vault.join("other.md")),
            "single file grant stays exact",
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_no_follow_final_classifies_junction_targets() {
        let root = temp_dir();
        let vault = root.join("vault");
        let inner = vault.join("inner");
        let outside = root.join("outside");
        fs::create_dir_all(&inner).unwrap();
        fs::create_dir_all(outside.join("nested")).unwrap();
        write_file(&outside.join("nested").join("secret.md"));
        write_file(&vault.join("normal.md"));

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        // Directory link inside the grant pointing inside the grant.
        let inner_link = vault.join("inner-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &inner_link, &inner
        ));
        let checked = allowed.ensure_no_follow_final(&inner_link).unwrap();
        assert!(checked.is_symlink);
        assert!(!checked.is_broken);
        assert!(checked.target_is_dir);
        assert_eq!(checked.link_path, fs::canonicalize(&vault).unwrap().join("inner-link"));
        assert_eq!(checked.canonical_target, Some(fs::canonicalize(&inner).unwrap()));

        // A link inside the grant pointing outside the allow-list is always denied.
        let escape_link = vault.join("escape-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &escape_link,
            &outside
        ));
        assert_outside(
            allowed.ensure_no_follow_final(&escape_link),
            "escaping directory link",
        );
        assert_outside(
            allowed.ensure_no_follow_final(&escape_link.join("secret.md")),
            "file reached through escaping link",
        );

        // A dangling link inside the grant is classified as broken, never an escape.
        let dangling_target = root.join("dangling-target");
        fs::create_dir_all(&dangling_target).unwrap();
        let dangling = vault.join("dangling");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &dangling,
            &dangling_target
        ));
        fs::remove_dir(&dangling_target).unwrap();
        let broken = allowed.ensure_no_follow_final(&dangling).unwrap();
        assert!(broken.is_symlink);
        assert!(broken.is_broken);
        assert!(!broken.target_is_dir);
        assert_eq!(broken.canonical_target, None);

        // A broken link outside any grant stays rejected.
        let ungranted = root.join("ungranted");
        let ungranted_target = root.join("ungranted-target");
        fs::create_dir_all(&ungranted).unwrap();
        fs::create_dir_all(&ungranted_target).unwrap();
        let ungranted_link = ungranted.join("dead");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &ungranted_link,
            &ungranted_target
        ));
        fs::remove_dir(&ungranted_target).unwrap();
        assert_outside(
            allowed.ensure_no_follow_final(&ungranted_link),
            "broken link outside grants",
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_no_follow_final_handles_file_symlinks_or_falls_back() {
        let root = temp_dir();
        let vault = root.join("vault");
        let outside = root.join("outside");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let real = vault.join("real.md");
        let link = vault.join("link.md");
        write_file(&real);
        write_file(&outside.join("secret.md"));

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        if !crate::allowed::test_support::try_create_file_symlink(&link, &real) {
            crate::allowed::test_support::assert_symlink_decision_fallback();
            let _ = fs::remove_dir_all(&root);
            return;
        }

        let checked = allowed.ensure_no_follow_final(&link).unwrap();
        assert!(checked.is_symlink);
        assert!(!checked.is_broken);
        assert!(!checked.target_is_dir);
        assert_eq!(checked.link_path, fs::canonicalize(&vault).unwrap().join("link.md"));
        assert_eq!(checked.canonical_target, Some(fs::canonicalize(&real).unwrap()));
        assert_ne!(checked.link_path, checked.canonical_target.clone().unwrap());

        // A file symlink inside the grant pointing outside is denied by target.
        let escape_link = vault.join("escape.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &escape_link,
            &outside.join("secret.md")
        ));
        assert_outside(
            allowed.ensure_no_follow_final(&escape_link),
            "escaping file symlink",
        );

        // A dangling file symlink inside the grant is broken, not an escape.
        let dead = vault.join("dead.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &dead,
            &vault.join("missing.md")
        ));
        let broken = allowed.ensure_no_follow_final(&dead).unwrap();
        assert!(broken.is_symlink);
        assert!(broken.is_broken);
        assert_eq!(broken.canonical_target, None);

        // Granting the symlink itself stores its canonical target; the link
        // stays authorized even though its parent folder was never granted.
        let single_dir = root.join("single");
        fs::create_dir_all(&single_dir).unwrap();
        let single_real = single_dir.join("real.md");
        let single_link = single_dir.join("link.md");
        write_file(&single_real);
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &single_link,
            &single_real
        ));
        let mut single = AllowedPaths::default();
        let granted = single.grant(&single_link).unwrap();
        assert!(same_path(&granted, &single_real));
        let checked = single.ensure_no_follow_final(&single_link).unwrap();
        assert!(checked.is_symlink);
        assert_eq!(checked.canonical_target, Some(fs::canonicalize(&single_real).unwrap()));
        write_file(&single_dir.join("other.md"));
        assert_outside(
            single.ensure_no_follow_final(&single_dir.join("other.md")),
            "single file grant stays exact",
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn grant_planned_folder_trusts_only_the_planned_directory() {
        let root = temp_dir();
        let dest = root.join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        let mut allowed = AllowedPaths::default();
        let assets = dest.join("assets");
        let granted = allowed.grant_planned_folder(&assets).unwrap();
        assert!(same_path(&granted, &assets));

        // The planned folder itself (still missing) and files beneath it pass.
        allowed.ensure(&assets).unwrap();
        allowed.ensure(&assets.join("image.png")).unwrap();
        // The parent folder and siblings were never granted.
        assert_outside(
            allowed.ensure(&dest.join("other.md")),
            "sibling of planned folder",
        );
        assert_outside(
            allowed.ensure(&dest.join("sub").join("assets").join("a.png")),
            "nested elsewhere",
        );

        std::fs::create_dir_all(&assets).unwrap();
        allowed.ensure(&assets.join("image.png")).unwrap();

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn grant_planned_folder_rejects_symlinks_and_files() {
        let root = temp_dir();
        let dest = root.join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        let outside = root.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let mut allowed = AllowedPaths::default();

        // Existing regular folder is accepted.
        let real = dest.join("assets");
        std::fs::create_dir_all(&real).unwrap();
        allowed.grant_planned_folder(&real).unwrap();

        // Existing file at the planned path is rejected.
        let as_file = dest.join("file-assets");
        write_file(&as_file);
        assert!(matches!(
            allowed.grant_planned_folder(&as_file),
            Err(AppError::InvalidPath(_))
        ));

        // Directory junction/symlink is rejected instead of following it.
        let link = dest.join("linked-assets");
        if crate::allowed::test_support::try_create_dir_link(&link, &outside) {
            assert!(matches!(
                allowed.grant_planned_folder(&link),
                Err(AppError::InvalidPath(_))
            ));
            assert_outside(
                allowed.ensure(&link.join("secret.png")),
                "linked planned folder stays untrusted",
            );
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn grant_export_target_rejects_final_symlinks_and_folders() {
        let root = temp_dir();
        let dest = root.join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        let mut allowed = AllowedPaths::default();

        let new_target = dest.join("copy.md");
        let granted = allowed.grant_export_target(&new_target).unwrap();
        assert!(same_path(&granted, &new_target));
        allowed.ensure(&new_target).unwrap();
        assert_outside(
            allowed.ensure(&dest.join("sibling.md")),
            "export grant is exact to the target file",
        );

        let existing = dest.join("existing.md");
        write_file(&existing);
        let granted = allowed.grant_export_target(&existing).unwrap();
        assert!(same_path(&granted, &existing));

        let as_dir = dest.join("folder.md");
        std::fs::create_dir_all(&as_dir).unwrap();
        assert!(matches!(
            allowed.grant_export_target(&as_dir),
            Err(AppError::InvalidPath(_))
        ));

        let link = dest.join("alias.md");
        let real = root.join("real.md");
        write_file(&real);
        if crate::allowed::test_support::try_create_file_symlink(&link, &real) {
            assert!(matches!(
                allowed.grant_export_target(&link),
                Err(AppError::InvalidPath(_))
            ));
            assert_outside(
                allowed.ensure(&real),
                "symlink alias target must not be granted through the link",
            );
        } else {
            crate::allowed::test_support::assert_symlink_decision_fallback();
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn revoke_parent_drops_nested_folder_and_file_grants() {
        let root = temp_dir();
        let a = root.join("a");
        let sub = a.join("sub");
        let file = a.join("file.md");
        write_file(&sub.join("x.md"));
        write_file(&file);
        let mut allowed = AllowedPaths::default();
        allowed.grant(&a).unwrap();
        allowed.grant(&sub).unwrap();
        allowed.grant(&file).unwrap();
        assert!(allowed.is_allowed(&sub.join("x.md")));
        assert!(allowed.is_allowed(&file));

        allowed.revoke(&a);

        assert!(!allowed.is_allowed(&a));
        assert!(!allowed.is_allowed(&sub));
        assert!(!allowed.is_allowed(&sub.join("x.md")));
        assert!(!allowed.is_allowed(&file));
        assert!(allowed.folder_roots().is_empty());
        assert!(allowed.granted_files().is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn regrant_after_revoke_restores_only_that_subtree() {
        let root = temp_dir();
        let a = root.join("a");
        let sub = a.join("sub");
        let other = a.join("other.md");
        write_file(&sub.join("x.md"));
        write_file(&other);
        let mut allowed = AllowedPaths::default();
        allowed.grant(&a).unwrap();
        allowed.grant(&sub).unwrap();
        allowed.revoke(&a);
        assert!(!allowed.is_allowed(&sub.join("x.md")));

        let canon_sub = fs::canonicalize(&sub).unwrap();
        let granted = allowed.grant(&canon_sub).unwrap();
        assert_eq!(granted, canon_sub);
        assert!(allowed.is_allowed(&sub.join("x.md")));
        assert!(!allowed.is_allowed(&other));
        assert!(!allowed.is_allowed(&a));
        let roots = allowed.folder_roots();
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0], canon_sub);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
