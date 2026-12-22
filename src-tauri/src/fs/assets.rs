use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::Serialize;

use crate::allowed::AllowedPaths;
use crate::error::AppError;
use crate::fs::atomic::write_binary_atomic;
use crate::fs::ignore::IgnoreStack;
use crate::fs::obsidian::{
    parse_attachment_folder_path, resolve_attachment_dir, AttachmentFolderSetting,
    DEFAULT_ATTACHMENT_DIR,
};
use crate::security::resolve_new_within;

const ALLOWED_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "svg"];
/// Pasted images are bounded so a stray multi-hundred-MB paste cannot fill the disk.
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// Native clipboard copy reads and decodes raster images in Rust, so it allows
/// a larger source than the paste/drag write cap while still bounding memory.
pub const MAX_CLIPBOARD_IMAGE_BYTES: usize = 64 * 1024 * 1024;
/// Strict decoded-pixel ceiling for clipboard images: a tiny file declaring a
/// huge canvas is rejected before any pixel buffer is allocated.
const MAX_CLIPBOARD_IMAGE_DIMENSION: u32 = 16384;
/// Non-strict ceiling on decoder allocations (including the output buffer);
/// together with the dimension cap this stops decompression bombs.
const MAX_CLIPBOARD_DECODE_ALLOC: u64 = 256 * 1024 * 1024;

/// Raster image decoded to RGBA8, ready to hand to the OS clipboard as a
/// native bitmap (`tauri::image::Image::new_owned`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub byte_length: u64,
    pub mime: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedImageAsset {
    pub rel_path: String,
    pub markdown_path: String,
    pub absolute_path: String,
}

/// Where new images land when no Obsidian vault config overrides it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImagePlacement {
    /// `<doc dir>/<doc stem>.assets/` beside the document (default).
    BesideDocument,
    /// `<doc dir>/assets/` shared by every document in the folder (legacy).
    SharedAssets,
}

impl ImagePlacement {
    /// Parse the frontend preference; unknown or missing values fall back to
    /// the beside-document default.
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some(value)
                if value.eq_ignore_ascii_case("assets") || value.eq_ignore_ascii_case("shared") =>
            {
                Self::SharedAssets
            }
            _ => Self::BesideDocument,
        }
    }
}

/// Name of the document-scoped asset folder for `doc_path`: `<stem>.assets`,
/// or `<full file name>.assets` when a sibling file in the same folder shares
/// the stem with a different extension (e.g. `周报.txt` next to `周报.md`).
fn beside_document_asset_dir(doc_path: &Path, doc_dir: &Path) -> Option<String> {
    let file_name = doc_path.file_name()?.to_str()?;
    let stem = doc_path.file_stem()?.to_str()?;
    if stem.is_empty() {
        return None;
    }
    let mut stem_conflict = false;
    if let Ok(entries) = fs::read_dir(doc_dir) {
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let sibling = entry.file_name();
            let sibling = sibling.to_string_lossy();
            if sibling.eq_ignore_ascii_case(file_name) {
                continue;
            }
            let Some(sibling_stem) = Path::new(sibling.as_ref())
                .file_stem()
                .and_then(|s| s.to_str())
            else {
                continue;
            };
            if sibling_stem.eq_ignore_ascii_case(stem) {
                stem_conflict = true;
                break;
            }
        }
    }
    let base = if stem_conflict { file_name } else { stem };
    Some(format!("{base}.assets"))
}

/// The document-scoped `<name>.assets` directory for `doc_path`, beside it.
/// Public within the crate so relocation can move the folder along when the
/// document is renamed or moved.
pub(crate) fn doc_scoped_asset_dir_path(doc_path: &Path) -> Option<PathBuf> {
    let doc_dir = doc_path.parent()?;
    let dir_name = beside_document_asset_dir(doc_path, doc_dir)?;
    Some(doc_dir.join(dir_name))
}

fn fallback_attachment_target(
    doc_path: &Path,
    doc_dir: &Path,
    placement: ImagePlacement,
) -> AttachmentTarget {
    if placement == ImagePlacement::BesideDocument {
        if let Some(dir_name) = beside_document_asset_dir(doc_path, doc_dir) {
            return AttachmentTarget {
                root: doc_dir.to_path_buf(),
                rel_dir: dir_name.clone(),
                markdown_prefix: dir_name,
            };
        }
    }
    AttachmentTarget {
        root: doc_dir.to_path_buf(),
        rel_dir: DEFAULT_ATTACHMENT_DIR.to_string(),
        markdown_prefix: DEFAULT_ATTACHMENT_DIR.to_string(),
    }
}

/// Where a new image asset should be written, resolved from the document's
/// vault configuration when one exists and falling back to `<doc dir>/assets/`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentTarget {
    /// Base directory for `resolve_new_within` (vault root, or the document's
    /// own folder for default and doc-relative attachment locations).
    pub root: PathBuf,
    /// Attachment directory relative to `root`, `/`-joined; empty means `root`.
    pub rel_dir: String,
    /// Directory of the attachment folder relative to the document's folder:
    /// `assets`, `attachments`, `../attachments`, or `.` for the same folder.
    pub markdown_prefix: String,
}

impl AttachmentTarget {
    fn relative_path(&self, file_name: &str) -> String {
        if self.rel_dir.is_empty() {
            file_name.to_string()
        } else {
            format!("{}/{file_name}", self.rel_dir)
        }
    }

    fn markdown_path(&self, file_name: &str) -> String {
        if self.markdown_prefix == "." {
            format!("./{file_name}")
        } else {
            format!("{}/{file_name}", self.markdown_prefix)
        }
    }
}

fn rel_path_to_path(rel_dir: &str) -> PathBuf {
    let mut path = PathBuf::new();
    for part in rel_dir.split('/') {
        if !part.is_empty() {
            path.push(part);
        }
    }
    path
}

fn path_segments(path: &Path) -> Vec<String> {
    let raw = path.to_string_lossy().replace('\\', "/");
    let raw = raw.strip_prefix("//?/").unwrap_or(&raw).to_string();
    raw.split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .map(|part| part.to_string())
        .collect()
}

fn segments_equal(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

/// Relative `/`-joined directory path from `from` to `to`, `.` when equal.
/// Both paths must share the same root (vault root or document folder).
fn relative_dir(from: &Path, to: &Path) -> Option<String> {
    let from_parts = path_segments(from);
    let to_parts = path_segments(to);
    let mut common = 0;
    while common < from_parts.len()
        && common < to_parts.len()
        && segments_equal(&from_parts[common], &to_parts[common])
    {
        common += 1;
    }
    if common == 0 {
        return None;
    }
    let mut out: Vec<String> = Vec::new();
    for _ in common..from_parts.len() {
        out.push("..".to_string());
    }
    for part in &to_parts[common..] {
        out.push(part.clone());
    }
    if out.is_empty() {
        Some(".".to_string())
    } else {
        Some(out.join("/"))
    }
}

/// Find the nearest `.obsidian/app.json` at or above `doc_dir`, walking up
/// only while the directory stays inside the session allow-list. The config
/// is read-only and must itself be authorized; anything missing, malformed or
/// outside the allow-list returns `None` so callers fall back to `assets/`.
fn find_authorized_vault_config(
    doc_dir: &Path,
    allowed: &AllowedPaths,
) -> Option<(PathBuf, AttachmentFolderSetting)> {
    let mut dir = doc_dir.to_path_buf();
    loop {
        if !allowed.is_allowed(&dir) {
            return None;
        }
        let obsidian_dir = dir.join(".obsidian");
        match fs::symlink_metadata(&obsidian_dir) {
            Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {
                let app_json = obsidian_dir.join("app.json");
                if !app_json.is_file() {
                    return None;
                }
                allowed.ensure(&app_json).ok()?;
                let text = fs::read_to_string(&app_json).ok()?;
                let setting = parse_attachment_folder_path(&text)?;
                return Some((dir, setting));
            }
            // A linked `.obsidian` is never followed or bypassed to an outer vault.
            Ok(_) => return None,
            Err(_) => {}
        }
        let parent = dir.parent()?;
        if parent == dir {
            return None;
        }
        dir = parent.to_path_buf();
    }
}

/// Resolve the attachment directory for `doc_path`. An authorized Obsidian
/// vault config keeps priority; otherwise `placement` decides between the
/// document-scoped `<doc stem>.assets/` folder (default) and the shared
/// `<doc dir>/assets/` folder. Out-of-bounds or `.obsidian` targets fall back
/// silently.
pub fn resolve_attachment_target(
    doc_path: &Path,
    allowed: &AllowedPaths,
    placement: ImagePlacement,
) -> Result<AttachmentTarget, AppError> {
    let doc = allowed.ensure(doc_path)?;
    let doc_dir = doc
        .parent()
        .ok_or_else(|| AppError::InvalidPath(doc_path.display().to_string()))?
        .to_path_buf();
    let fallback = fallback_attachment_target(&doc, &doc_dir, placement);

    let Some((vault_root, setting)) = find_authorized_vault_config(&doc_dir, allowed) else {
        return Ok(fallback);
    };

    let doc_dir_from_vault = relative_dir(&vault_root, &doc_dir).unwrap_or_else(|| ".".to_string());
    let resolved_dir = resolve_attachment_dir(&doc_dir_from_vault, &setting);
    let rel_dir = if resolved_dir == "." {
        String::new()
    } else {
        resolved_dir
    };
    let target_dir = if rel_dir.is_empty() {
        vault_root.clone()
    } else {
        vault_root.join(rel_path_to_path(&rel_dir))
    };

    // Junctions/symlinks inside an otherwise allowed folder must not point the
    // attachment write outside the authorized tree.
    if !allowed.is_allowed(&target_dir) {
        return Ok(fallback);
    }
    let Some(markdown_prefix) = relative_dir(&doc_dir, &target_dir) else {
        return Ok(fallback);
    };
    Ok(AttachmentTarget {
        root: vault_root,
        rel_dir,
        markdown_prefix,
    })
}

/// Lowercased extension when it names a supported image type.
pub(crate) fn image_ext(original_name: &str) -> Option<String> {
    Path::new(original_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| ALLOWED_IMAGE_EXTS.contains(&s.as_str()))
}

/// Write image bytes into the resolved attachment directory under a unique
/// name and return the document-relative path used in Markdown.
fn write_asset_bytes(
    target: &AttachmentTarget,
    ext: &str,
    bytes: &[u8],
) -> Result<SavedImageAsset, AppError> {
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(AppError::AssetTooLarge(format!(
            "image is {} bytes (limit {} bytes)",
            bytes.len(),
            MAX_IMAGE_BYTES
        )));
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let short_id = &uuid::Uuid::new_v4().to_string()[..6];
    let generated_name = format!("img-{ts}-{short_id}.{ext}");

    let rel_inside_root = target.relative_path(&generated_name);
    let path = resolve_new_within(&target.root, &rel_inside_root)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    write_binary_atomic(&path, bytes)?;

    let markdown_path = target.markdown_path(&generated_name);
    Ok(SavedImageAsset {
        rel_path: markdown_path.clone(),
        markdown_path,
        absolute_path: path.to_string_lossy().into_owned(),
    })
}

/// Write a pasted image into the resolved attachment directory atomically.
pub fn save_image_asset_to_folder(
    target: &AttachmentTarget,
    original_name: &str,
    base64_data: &str,
) -> Result<SavedImageAsset, AppError> {
    let ext = image_ext(original_name).unwrap_or_else(|| "png".to_string());
    let bytes = BASE64
        .decode(base64_data.trim())
        .map_err(|e| AppError::InvalidPath(format!("Invalid base64 image: {e}")))?;
    write_asset_bytes(target, &ext, &bytes)
}

/// Copy a dragged local image into the resolved attachment directory atomically.
/// Both paths are validated by the caller against the session allow-list; this
/// helper only checks the source really is a supported image within the size cap.
pub fn archive_image_asset_from_path(
    source: &Path,
    target: &AttachmentTarget,
) -> Result<SavedImageAsset, AppError> {
    let original_name = source
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let ext = image_ext(original_name).ok_or_else(|| {
        AppError::InvalidPath(format!("Not a supported image type: {}", source.display()))
    })?;
    let metadata = fs::metadata(source)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidPath(format!(
            "Not a file: {}",
            source.display()
        )));
    }
    if metadata.len() > MAX_IMAGE_BYTES as u64 {
        return Err(AppError::AssetTooLarge(format!(
            "image is {} bytes (limit {} bytes)",
            metadata.len(),
            MAX_IMAGE_BYTES
        )));
    }
    // Re-check after reading: the file may have grown between stat and read.
    let bytes = fs::read(source)?;
    write_asset_bytes(target, &ext, &bytes)
}

fn image_mime(ext: &str) -> &'static str {
    match ext {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        _ => "image/png",
    }
}

/// Resolve a document image reference for native clipboard copy under the
/// session allow-list. Mirrors the editor's image authorization rules; any
/// unresolved reference (escape, unauthorized absolute/UNC path, missing file)
/// is reported as `PathOutsideWorkspace`.
pub fn resolve_clipboard_image(
    allowed: &AllowedPaths,
    doc_path: &Path,
    rel_path: &str,
) -> Result<PathBuf, AppError> {
    allowed
        .resolve_image_for_document(doc_path, rel_path)?
        .ok_or_else(|| AppError::PathOutsideWorkspace(rel_path.to_string()))
}

/// Read and decode a local image for native clipboard copy. Unlike the
/// paste/drag write path (`MAX_IMAGE_BYTES`), the source may be up to
/// `MAX_CLIPBOARD_IMAGE_BYTES`; SVG is not rasterized here (the frontend uses
/// its own copy path) and every decode failure is surfaced as an `AppError`
/// without panicking.
pub fn read_image_for_clipboard(source: &Path) -> Result<ClipboardImage, AppError> {
    let original_name = source.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let ext = image_ext(original_name).ok_or_else(|| {
        AppError::InvalidPath(format!("Not a supported image type: {}", source.display()))
    })?;
    if ext == "svg" {
        return Err(AppError::InvalidPath(
            "SVG must use frontend copy path".to_string(),
        ));
    }
    let metadata = fs::metadata(source)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidPath(format!(
            "Not a file: {}",
            source.display()
        )));
    }
    if metadata.len() > MAX_CLIPBOARD_IMAGE_BYTES as u64 {
        return Err(AppError::AssetTooLarge(format!(
            "image is {} bytes (limit {} bytes)",
            metadata.len(),
            MAX_CLIPBOARD_IMAGE_BYTES
        )));
    }
    let bytes = fs::read(source)?;
    // Re-check after reading: the file may have grown between stat and read.
    if bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err(AppError::AssetTooLarge(format!(
            "image is {} bytes (limit {} bytes)",
            bytes.len(),
            MAX_CLIPBOARD_IMAGE_BYTES
        )));
    }
    let byte_length = bytes.len() as u64;
    decode_clipboard_image(&bytes, &ext, byte_length)
}

/// Decode raster bytes under decompression-bomb limits (dimension + total
/// allocation) and return RGBA8 pixels. Animated GIF/WebP decode to their
/// first frame. Kept separate from file IO so unit tests can exercise the
/// limit checks with crafted payloads.
pub(crate) fn decode_clipboard_image(
    bytes: &[u8],
    ext: &str,
    byte_length: u64,
) -> Result<ClipboardImage, AppError> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|err| AppError::InvalidPath(format!("Unreadable image: {err}")))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_CLIPBOARD_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_CLIPBOARD_IMAGE_DIMENSION);
    limits.max_alloc = Some(MAX_CLIPBOARD_DECODE_ALLOC);
    reader.limits(limits);
    let decoded = reader.decode().map_err(|err| match err {
        image::ImageError::Limits(limit) => {
            AppError::AssetTooLarge(format!("image exceeds decode limits: {limit}"))
        }
        other => AppError::InvalidPath(format!("Could not decode image: {other}")),
    })?;
    let rgba = decoded.to_rgba8();
    let (width, height) = rgba.dimensions();
    Ok(ClipboardImage {
        width,
        height,
        rgba: rgba.into_raw(),
        byte_length,
        mime: image_mime(ext),
    })
}

/// Read an image as a `data:` URI so the standalone HTML export can embed it
/// and the file keeps working away from its `assets/` folder. Callers validate
/// the path against the session allow-list first; this helper only enforces
/// the image allow-list and the same size cap as pasted images.
pub fn image_data_url_from_path(source: &Path) -> Result<String, AppError> {
    let original_name = source
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let ext = image_ext(original_name).ok_or_else(|| {
        AppError::InvalidPath(format!("Not a supported image type: {}", source.display()))
    })?;
    let metadata = fs::metadata(source)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidPath(format!(
            "Not a file: {}",
            source.display()
        )));
    }
    if metadata.len() > MAX_IMAGE_BYTES as u64 {
        return Err(AppError::AssetTooLarge(format!(
            "image is {} bytes (limit {} bytes)",
            metadata.len(),
            MAX_IMAGE_BYTES
        )));
    }
    let bytes = fs::read(source)?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(AppError::AssetTooLarge(format!(
            "image is {} bytes (limit {} bytes)",
            bytes.len(),
            MAX_IMAGE_BYTES
        )));
    }
    Ok(format!(
        "data:{};base64,{}",
        image_mime(&ext),
        BASE64.encode(bytes)
    ))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnusedAsset {
    pub name: String,
    pub rel_path: String,
    pub size_bytes: u64,
}

struct AssetEntry {
    name: String,
    rel_path: String,
    size_bytes: u64,
    used: bool,
}

struct VaultMarker {
    /// Vault root relative to the scan root, `/`-joined; empty for the root itself.
    rel_dir: String,
    /// None when `.obsidian` exists but the config is missing/malformed/unsafe,
    /// which blocks any outer vault config from applying to documents inside it.
    setting: Option<AttachmentFolderSetting>,
}

fn is_markdown_name(name: &str) -> bool {
    matches!(
        Path::new(name).extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()).as_deref(),
        Some("md") | Some("markdown")
    )
}

fn read_vault_marker(dir: &Path, canon_root: &Path) -> Option<Option<AttachmentFolderSetting>> {
    let obsidian_dir = dir.join(".obsidian");
    // A `.obsidian` symlink/Junction is never followed; only a real directory
    // inside the scanned root may contribute a vault marker. A linked
    // `.obsidian` still blocks outer vault configs from leaking into it.
    let obsidian_meta = fs::symlink_metadata(&obsidian_dir).ok()?;
    if !obsidian_meta.is_dir() || obsidian_meta.file_type().is_symlink() {
        return Some(None);
    }
    let setting = (|| {
        let canon_obsidian = fs::canonicalize(&obsidian_dir).ok()?;
        if !canon_obsidian.starts_with(canon_root) {
            return None;
        }
        let canon_app = fs::canonicalize(canon_obsidian.join("app.json")).ok()?;
        if !canon_app.starts_with(canon_root) {
            return None;
        }
        let text = fs::read_to_string(&canon_app).ok()?;
        parse_attachment_folder_path(&text)
    })();
    Some(setting)
}

struct AssetWalk {
    visited: HashSet<PathBuf>,
    images: Vec<AssetEntry>,
    markdowns: Vec<(String, PathBuf)>,
    vaults: Vec<VaultMarker>,
}

impl AssetWalk {
    fn new(canon_root: &Path) -> Self {
        let mut visited = HashSet::new();
        visited.insert(canon_root.to_path_buf());
        Self {
            visited,
            images: Vec::new(),
            markdowns: Vec::new(),
            vaults: Vec::new(),
        }
    }
}

fn walk_for_assets(
    root: &Path,
    dir: &Path,
    stack: &IgnoreStack,
    walk: &mut AssetWalk,
    depth: usize,
) -> Result<(), AppError> {
    if depth > 24 {
        return Ok(());
    }
    if let Some(setting) = read_vault_marker(dir, root) {
        let rel_dir = dir
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        walk.vaults.push(VaultMarker { rel_dir, setting });
    }
    for entry_res in fs::read_dir(dir)? {
        let Ok(entry) = entry_res else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if stack.should_skip_file(&path, &name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.file_type().is_symlink() {
            // Skip broken links and links escaping the root without reading
            // their target. Valid file links inside the root are handled
            // below; directory links/Junctions are never followed or recursed.
            let Ok(canon_target) = fs::canonicalize(&path) else {
                continue;
            };
            if !canon_target.starts_with(root) {
                continue;
            }
            let Ok(target_meta) = fs::metadata(&canon_target) else {
                continue;
            };
            if !target_meta.is_file() {
                continue;
            }
            let rel_path = path
                .strip_prefix(root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| name.clone());
            if is_markdown_name(&name) {
                walk.markdowns.push((rel_path, canon_target));
            } else if image_ext(&name).is_some() {
                walk.images.push(AssetEntry {
                    name: name.clone(),
                    rel_path,
                    size_bytes: target_meta.len(),
                    used: false,
                });
            }
            continue;
        }
        if meta.is_dir() {
            if stack.should_skip_dir(&path, &name) || name == ".obsidian" {
                continue;
            }
            if let Ok(canon) = fs::canonicalize(&path) {
                if !walk.visited.insert(canon) {
                    continue;
                }
            }
            let child_stack = stack.enter_dir(&path);
            walk_for_assets(root, &path, &child_stack, walk, depth + 1)?;
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let rel_path = path
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| name.clone());
        if is_markdown_name(&name) {
            walk.markdowns.push((rel_path, path));
        } else if image_ext(&name).is_some() {
            walk.images.push(AssetEntry {
                name: name.clone(),
                rel_path,
                size_bytes: meta.len(),
                used: false,
            });
        }
    }
    Ok(())
}

fn join_rel_lower(base: &str, sub: &str) -> String {
    let base = base.trim_matches('/');
    let sub = sub.trim_matches('/');
    let joined = match (base.is_empty(), sub.is_empty()) {
        (true, true) => String::new(),
        (true, false) => sub.to_string(),
        (false, true) => base.to_string(),
        (false, false) => format!("{base}/{sub}"),
    };
    joined.to_lowercase()
}

fn is_dir_under(dir_lower: &str, base_lower: &str) -> bool {
    base_lower.is_empty()
        || dir_lower == base_lower
        || dir_lower.starts_with(&format!("{base_lower}/"))
}

fn nearest_vault<'a>(md_dir: &str, vaults: &'a [VaultMarker]) -> Option<&'a VaultMarker> {
    let md_dir_lower = md_dir.trim_matches('/').to_lowercase();
    vaults
        .iter()
        .filter(|vault| is_dir_under(&md_dir_lower, &vault.rel_dir.to_lowercase()))
        .max_by_key(|vault| vault.rel_dir.len())
}

fn configured_attachment_dirs_from(
    markdowns: &[(String, PathBuf)],
    vaults: &[VaultMarker],
) -> HashSet<String> {
    let mut dirs: HashSet<String> = HashSet::new();
    for vault in vaults {
        if let Some(AttachmentFolderSetting::VaultRelative(sub)) = &vault.setting {
            dirs.insert(join_rel_lower(&vault.rel_dir, sub));
        }
    }
    for (md_rel, _) in markdowns {
        let md_dir = md_rel.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
        let Some(vault) = nearest_vault(md_dir, vaults) else {
            continue;
        };
        match &vault.setting {
            Some(AttachmentFolderSetting::SameFolder) => {
                dirs.insert(md_dir.to_lowercase());
            }
            Some(AttachmentFolderSetting::DocRelative(sub)) => {
                dirs.insert(join_rel_lower(md_dir, sub));
            }
            _ => {}
        }
    }
    dirs
}

/// Directory paths (relative to `root`, lowercased, `/`-joined) that Obsidian
/// vault configs under `root` treat as attachment folders. An empty string
/// means the scan root itself.
pub fn configured_attachment_dirs(root: &Path) -> Result<HashSet<String>, AppError> {
    let canon = fs::canonicalize(root)?;
    let stack = IgnoreStack::for_root(&canon);
    let mut walk = AssetWalk::new(&canon);
    walk_for_assets(&canon, &canon, &stack, &mut walk, 0)?;
    Ok(configured_attachment_dirs_from(&walk.markdowns, &walk.vaults))
}

/// Whether a directory name is a document-scoped asset folder (`<name>.assets`).
fn is_doc_scoped_asset_dir(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower.ends_with(".assets") && lower.len() > ".assets".len()
}

/// Whether an image at `rel_path` lives in a cleanup-eligible asset location:
/// a folder named `assets`, a document-scoped `<name>.assets` folder, or a
/// directory configured by an Obsidian vault.
pub fn is_asset_rel_path(rel_path: &str, configured_dirs: &HashSet<String>) -> bool {
    let normalized = rel_path.replace('\\', "/");
    let trimmed = normalized.trim_matches('/');
    if trimmed.is_empty() {
        return false;
    }
    let parent = trimmed.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
    if configured_dirs.contains(&parent.to_lowercase()) {
        return true;
    }
    parent
        .split('/')
        .any(|part| part.eq_ignore_ascii_case("assets") || is_doc_scoped_asset_dir(part))
}

fn percent_decode_ref(input: &str) -> String {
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

/// Clean one raw reference target; returns the path plus whether it was
/// root-relative (leading `/`). URLs, data URIs and absolute drive paths are
/// not local asset references and return None.
fn clean_asset_ref(raw: &str) -> Option<(String, bool)> {
    let mut target = raw.trim();
    if target.starts_with('<') && target.ends_with('>') && target.len() >= 2 {
        target = &target[1..target.len() - 1];
    }
    let target = target
        .split(['#', '?'])
        .next()
        .unwrap_or("")
        .trim();
    if target.is_empty() {
        return None;
    }
    let decoded = percent_decode_ref(target).replace('\\', "/");
    if decoded.starts_with("//") {
        return None;
    }
    let first_segment = decoded.split('/').next().unwrap_or("");
    if first_segment.contains(':') || first_segment.contains('@') {
        return None;
    }
    if let Some(stripped) = decoded.strip_prefix('/') {
        if stripped.is_empty() {
            return None;
        }
        return Some((stripped.to_string(), true));
    }
    Some((decoded, false))
}

fn normalize_joined(base_parts: &[&str], reference: &str) -> Option<String> {
    let mut parts: Vec<&str> = base_parts.to_vec();
    for part in reference.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn mark_used(
    md_rel: &str,
    raw: &str,
    wiki: bool,
    asset_by_path: &HashMap<String, Vec<usize>>,
    asset_by_name: &HashMap<String, Vec<usize>>,
    assets: &mut [AssetEntry],
) {
    let Some((cleaned, root_relative)) = clean_asset_ref(raw) else {
        return;
    };
    let md_parts: Vec<&str> = md_rel.split('/').collect();
    let base_dir: Vec<&str> = if md_parts.is_empty() {
        Vec::new()
    } else {
        md_parts[..md_parts.len() - 1].to_vec()
    };
    let mut candidates: Vec<String> = Vec::new();
    if root_relative {
        if let Some(rel) = normalize_joined(&[], &cleaned) {
            candidates.push(rel);
        }
    } else {
        if let Some(rel) = normalize_joined(&base_dir, &cleaned) {
            candidates.push(rel);
        }
        if let Some(rel) = normalize_joined(&[], &cleaned) {
            if !candidates.contains(&rel) {
                candidates.push(rel);
            }
        }
    }
    let mut matched = false;
    for candidate in &candidates {
        if let Some(indices) = asset_by_path.get(&candidate.to_lowercase()) {
            for &idx in indices {
                assets[idx].used = true;
            }
            matched = true;
        }
    }
    if matched {
        return;
    }
    // Obsidian embeds (`![[img.png]]`) and bare file-name references can name
    // an asset without a folder path; resolve by basename so a referenced
    // image is never mistaken for an orphan. Conservative when ambiguous.
    if wiki || !cleaned.contains('/') {
        let base = cleaned.rsplit('/').next().unwrap_or("").to_lowercase();
        if let Some(indices) = asset_by_name.get(&base) {
            for &idx in indices {
                assets[idx].used = true;
            }
        }
    }
}

fn extract_references(text: &str) -> Vec<(String, bool)> {
    let mut refs = Vec::new();
    let bytes = text.as_bytes();
    let len = bytes.len();

    // Inline Markdown images/links: `![alt](target)` / `[text](target)`.
    let mut cursor = 0;
    while cursor + 1 < len {
        match text[cursor..].find("](") {
            Some(found) => {
                let start = cursor + found + 2;
                let mut p = start;
                while p < len && (bytes[p] == b' ' || bytes[p] == b'\t') {
                    p += 1;
                }
                if p < len && bytes[p] == b'<' {
                    p += 1;
                    let s = p;
                    while p < len && bytes[p] != b'>' && bytes[p] != b'\n' {
                        p += 1;
                    }
                    if p > s {
                        refs.push((text[s..p].to_string(), false));
                    }
                } else {
                    let s = p;
                    while p < len
                        && !matches!(bytes[p], b')' | b' ' | b'\t' | b'\n' | b'\r')
                    {
                        p += 1;
                    }
                    if p > s {
                        refs.push((text[s..p].to_string(), false));
                    }
                }
                cursor = (p.max(start)).max(cursor + found + 1);
            }
            None => break,
        }
    }

    // Reference-style definitions: `[id]: assets/pic.png "title"`.
    for line in text.lines() {
        let trimmed = line.trim_start();
        if let Some(close) = trimmed.find("]:") {
            if trimmed.starts_with('[') {
                let rest = trimmed[close + 2..].trim();
                let target = if let Some(stripped) = rest.strip_prefix('<') {
                    stripped.split('>').next().unwrap_or("")
                } else {
                    rest.split_whitespace().next().unwrap_or("")
                };
                if !target.is_empty() {
                    refs.push((target.to_string(), false));
                }
            }
        }
    }

    // HTML `<img ... src="...">`.
    let lower = text.to_ascii_lowercase();
    let mut search = 0;
    while let Some(found) = lower[search..].find("<img") {
        let tag_start = search + found;
        let tag_end = lower[tag_start..]
            .find('>')
            .map(|offset| tag_start + offset)
            .unwrap_or(len);
        let tag = &text[tag_start..tag_end];
        let tag_lower = &lower[tag_start..tag_end];
        let mut attr = 0;
        while let Some(found_src) = tag_lower[attr..].find("src") {
            let s = attr + found_src;
            let prev_ok = s == 0
                || tag_lower.as_bytes()[s - 1].is_ascii_whitespace()
                || tag_lower.as_bytes()[s - 1] == b'<';
            let mut q = s + 3;
            let b = tag.as_bytes();
            while q < b.len() && (b[q] == b' ' || b[q] == b'\t') {
                q += 1;
            }
            if prev_ok && q < b.len() && b[q] == b'=' {
                q += 1;
                while q < b.len() && (b[q] == b' ' || b[q] == b'\t') {
                    q += 1;
                }
                if q < b.len() && (b[q] == b'"' || b[q] == b'\'') {
                    let quote = b[q];
                    q += 1;
                    let start_value = q;
                    while q < b.len() && b[q] != quote {
                        q += 1;
                    }
                    if q > start_value {
                        refs.push((tag[start_value..q].to_string(), false));
                    }
                } else {
                    let start_value = q;
                    while q < b.len() && !b[q].is_ascii_whitespace() && b[q] != b'>' {
                        q += 1;
                    }
                    if q > start_value {
                        refs.push((tag[start_value..q].to_string(), false));
                    }
                }
                attr = q;
            } else {
                attr = s + 3;
            }
        }
        search = tag_end.max(tag_start + 4);
        if search >= len {
            break;
        }
    }

    // Obsidian embeds: `![[image.png|300]]`.
    let mut wiki_search = 0;
    while let Some(found) = text[wiki_search..].find("![[") {
        let start = wiki_search + found + 3;
        if let Some(close) = text[start..].find("]]") {
            let inner = &text[start..start + close];
            let target = inner.split('|').next().unwrap_or("").trim();
            if !target.is_empty() {
                refs.push((target.to_string(), true));
            }
            wiki_search = start + close + 2;
        } else {
            break;
        }
    }

    refs
}

/// Find supported image files under any `assets/` folder or Obsidian-configured
/// attachment folder in the opened folder that no Markdown document references.
/// Only files — the command validates every returned relative path again
/// before moving it to the system trash.
pub fn find_unused_assets(root: &Path) -> Result<Vec<UnusedAsset>, AppError> {
    let canon = fs::canonicalize(root)?;
    let stack = IgnoreStack::for_root(&canon);
    let mut walk = AssetWalk::new(&canon);
    walk_for_assets(&canon, &canon, &stack, &mut walk, 0)?;

    let configured = configured_attachment_dirs_from(&walk.markdowns, &walk.vaults);
    let mut assets: Vec<AssetEntry> = walk
        .images
        .into_iter()
        .filter(|image| is_asset_rel_path(&image.rel_path, &configured))
        .collect();

    let mut asset_by_path: HashMap<String, Vec<usize>> = HashMap::new();
    let mut asset_by_name: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, asset) in assets.iter().enumerate() {
        asset_by_path
            .entry(asset.rel_path.to_lowercase())
            .or_default()
            .push(idx);
        asset_by_name
            .entry(asset.name.to_lowercase())
            .or_default()
            .push(idx);
    }

    if !assets.is_empty() {
        for (md_rel, md_path) in &walk.markdowns {
            let Ok(raw_bytes) = fs::read(md_path) else { continue };
            let text = String::from_utf8_lossy(&raw_bytes);
            for (target, wiki) in extract_references(&text) {
                mark_used(
                    md_rel,
                    &target,
                    wiki,
                    &asset_by_path,
                    &asset_by_name,
                    &mut assets,
                );
            }
        }
    }

    let mut unused: Vec<UnusedAsset> = assets
        .into_iter()
        .filter(|asset| !asset.used)
        .map(|asset| UnusedAsset {
            name: asset.name,
            rel_path: asset.rel_path,
            size_bytes: asset.size_bytes,
        })
        .collect();
    unused.sort_by(|a, b| {
        a.rel_path
            .to_lowercase()
            .cmp(&b.rel_path.to_lowercase())
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    Ok(unused)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-assets-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn image_data_url_encodes_supported_images() {
        let dir = temp_dir();
        let png = dir.join("pic.png");
        fs::write(&png, [0x89, b'P', b'N', b'G']).unwrap();
        let url = image_data_url_from_path(&png).unwrap();
        assert!(url.starts_with("data:image/png;base64,"), "{url}");
        assert_eq!(url, "data:image/png;base64,iVBORw==");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn image_data_url_rejects_non_images_and_folders() {
        let dir = temp_dir();
        let txt = dir.join("note.txt");
        fs::write(&txt, "hello").unwrap();
        assert!(image_data_url_from_path(&txt).is_err());
        assert!(image_data_url_from_path(&dir).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    fn unused_assets_scan_respects_all_markdown_reference_forms() {
        let dir = temp_dir();
        let notes = dir.join("notes");
        let docs = dir.join("docs");
        let nested_assets = docs.join("assets");
        let assets = dir.join("assets");
        fs::create_dir_all(&assets).unwrap();
        fs::create_dir_all(&nested_assets).unwrap();
        fs::create_dir_all(&notes).unwrap();
        for name in [
            "used-inline.png",
            "used-parent.png",
            "used-ref.png",
            "used-html.png",
            "used-wiki.png",
            "used-query.png",
            "used space.png",
            "unused.png",
            "unused-two.jpg",
        ] {
            fs::write(assets.join(name), b"x").unwrap();
        }
        fs::write(nested_assets.join("nested-used.png"), b"x").unwrap();
        fs::write(nested_assets.join("nested-unused.png"), b"x").unwrap();
        // An ignored folder's documents must not count as references.
        fs::create_dir_all(dir.join(".git")).unwrap();
        fs::write(dir.join(".git").join("ignored.md"), "![](../assets/unused-two.jpg)").unwrap();

        fs::write(
            dir.join("index.md"),
            [
                "# Notes",
                "![inline](assets/used-inline.png)",
                "",
                "[ref]: assets/used-ref.png \"title\"",
                "",
                "<img alt=\"x\" src=\"assets/used-html.png\" />",
                "",
                "![[used-wiki.png|300]]",
                "",
                "![query](assets/used-query.png?raw=1)",
                "",
                "![space](assets/used%20space.png)",
            ]
            .join("\n"),
        )
        .unwrap();
        fs::write(
            docs.join("sub.md"),
            "![parent](../assets/used-parent.png)\n![nested](assets/nested-used.png)\n",
        )
        .unwrap();
        fs::write(notes.join("lonely.md"), "no images here").unwrap();

        let unused = find_unused_assets(&dir).unwrap();
        let mut rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(
            rels,
            vec![
                "assets/unused-two.jpg",
                "assets/unused.png",
                "docs/assets/nested-unused.png",
            ]
        );
        let png = unused.iter().find(|a| a.rel_path == "assets/unused.png").unwrap();
        assert_eq!(png.name, "unused.png");
        assert_eq!(png.size_bytes, 1);

        // Delete an unused asset; the scan must reflect it on the next call.
        fs::remove_file(assets.join("unused.png")).unwrap();
        let again = find_unused_assets(&dir).unwrap();
        assert_eq!(again.len(), 2);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn references_reject_urls_and_absolute_paths() {
        assert!(clean_asset_ref("https://example.com/a.png").is_none());
        assert!(clean_asset_ref("data:image/png;base64,AAAA").is_none());
        assert!(clean_asset_ref("C:/Notes/a.png").is_none());
        assert!(clean_asset_ref("//server/share/a.png").is_none());
        assert_eq!(
            clean_asset_ref("/assets/a.png"),
            Some(("assets/a.png".to_string(), true))
        );
        assert_eq!(
            clean_asset_ref("assets/used%20space.png?x=1#frag"),
            Some(("assets/used space.png".to_string(), false))
        );
    }

    fn write_vault_config(vault: &Path, contents: &str) {
        let dir = vault.join(".obsidian");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("app.json"), contents).unwrap();
    }

    fn png_base64() -> String {
        BASE64.encode([0x89, b'P', b'N', b'G'])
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

    #[test]
    fn attachment_target_follows_obsidian_vault_config() {
        let root = temp_dir();
        let vault = root.join("vault");
        let doc_dir = vault.join("sub");
        let doc = doc_dir.join("doc.md");
        fs::create_dir_all(&doc_dir).unwrap();
        fs::write(&doc, "# note\n").unwrap();
        let canon_vault = fs::canonicalize(&vault).unwrap();
        let canon_doc_dir = fs::canonicalize(&doc_dir).unwrap();

        let cases: [(&str, &Path, &str, &str, &Path, &str); 5] = [
            (
                r#"{"attachmentFolderPath":"attachments"}"#,
                &canon_vault,
                "attachments",
                "../attachments",
                &canon_vault.join("attachments"),
                "../attachments/img-",
            ),
            (
                r#"{"attachmentFolderPath":"./"}"#,
                &canon_vault,
                "sub",
                ".",
                &canon_doc_dir,
                "./img-",
            ),
            (
                r#"{"attachmentFolderPath":"./pics"}"#,
                &canon_vault,
                "sub/pics",
                "pics",
                &canon_doc_dir.join("pics"),
                "pics/img-",
            ),
            (
                r#"{"attachmentFolderPath":"/"}"#,
                &canon_vault,
                "",
                "..",
                &canon_vault,
                "../img-",
            ),
            (
                r#"{"attachmentFolderPath":"/files/images"}"#,
                &canon_vault,
                "files/images",
                "../files/images",
                &canon_vault.join("files").join("images"),
                "../files/images/img-",
            ),
        ];

        for (config, expected_root, rel_dir, markdown_prefix, expected_dir, md_prefix) in cases {
            write_vault_config(&vault, config);
            let mut allowed = AllowedPaths::default();
            allowed.grant(&vault).unwrap();
            let target =
                resolve_attachment_target(&doc, &allowed, ImagePlacement::BesideDocument).unwrap();
            assert_eq!(target.root, expected_root, "root for {config}");
            assert_eq!(target.rel_dir, rel_dir, "rel_dir for {config}");
            assert_eq!(
                target.markdown_prefix, markdown_prefix,
                "markdown prefix for {config}"
            );

            let saved = save_image_asset_to_folder(&target, "shot.png", &png_base64()).unwrap();
            assert!(
                saved.markdown_path.starts_with(md_prefix),
                "markdown path {} for {config}",
                saved.markdown_path
            );
            assert!(saved.markdown_path.ends_with(".png"));
            assert_eq!(saved.rel_path, saved.markdown_path);
            let expected_abs = expected_dir.join(saved.markdown_path.rsplit('/').next().unwrap());
            assert_eq!(PathBuf::from(&saved.absolute_path), expected_abs);
            assert_eq!(fs::read(&expected_abs).unwrap(), [0x89, b'P', b'N', b'G']);

            // #47's resolver must be able to read/export the image back.
            assert_eq!(
                allowed
                    .resolve_image_for_document(&doc, &saved.markdown_path)
                    .unwrap(),
                Some(expected_abs)
            );
            // Atomic writes leave no temp files behind and never touch `.obsidian`.
            assert!(!fs::read_dir(expected_dir).unwrap().any(|entry| {
                entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".noteva-tmp-")
            }));
            assert_eq!(
                fs::read_to_string(vault.join(".obsidian").join("app.json")).unwrap(),
                config
            );
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn attachment_target_falls_back_without_authorized_valid_config() {
        let root = temp_dir();
        let vault = root.join("vault");
        let doc_dir = vault.join("sub");
        let doc = doc_dir.join("doc.md");
        fs::create_dir_all(&doc_dir).unwrap();
        fs::write(&doc, "note").unwrap();
        let canon_doc_dir = fs::canonicalize(&doc_dir).unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        // No `.obsidian` at all: shared placement keeps `<doc dir>/assets/`.
        let target =
            resolve_attachment_target(&doc, &allowed, ImagePlacement::SharedAssets).unwrap();
        assert_eq!(target.root, canon_doc_dir);
        assert_eq!(target.rel_dir, "assets");
        assert_eq!(target.markdown_prefix, "assets");
        let saved = save_image_asset_to_folder(&target, "shot.png", &png_base64()).unwrap();
        assert!(saved.markdown_path.starts_with("assets/img-"));
        assert_eq!(
            PathBuf::from(&saved.absolute_path).parent().unwrap(),
            canon_doc_dir.join("assets")
        );

        for config in [
            "not json",
            "{}",
            r#"{"attachmentFolderPath":""}"#,
            r#"{"attachmentFolderPath":"../escape"}"#,
            r#"{"attachmentFolderPath":".obsidian"}"#,
            r#"{"attachmentFolderPath":"C:/Windows"}"#,
        ] {
            write_vault_config(&vault, config);
            let target =
                resolve_attachment_target(&doc, &allowed, ImagePlacement::SharedAssets).unwrap();
            assert_eq!(target.root, canon_doc_dir, "root for {config}");
            assert_eq!(target.rel_dir, "assets", "rel_dir for {config}");
            assert_eq!(target.markdown_prefix, "assets", "prefix for {config}");
        }

        // A valid vault config above the document must not be read when only
        // the document file (not its folder) was granted.
        write_vault_config(&vault, r#"{"attachmentFolderPath":"attachments"}"#);
        let mut single_file = AllowedPaths::default();
        single_file.grant(&doc).unwrap();
        let target =
            resolve_attachment_target(&doc, &single_file, ImagePlacement::SharedAssets).unwrap();
        assert_eq!(target.rel_dir, "assets");
        assert_eq!(target.markdown_prefix, "assets");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn beside_document_placement_writes_doc_scoped_assets_folder() {
        let root = temp_dir();
        let dir = root.join("docs");
        fs::create_dir_all(&dir).unwrap();
        let doc = dir.join("周报.md");
        fs::write(&doc, "# 周报").unwrap();
        let canon_dir = fs::canonicalize(&dir).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&dir).unwrap();

        // Default: `<stem>.assets/` beside the document; no shared `assets/`.
        let target =
            resolve_attachment_target(&doc, &allowed, ImagePlacement::BesideDocument).unwrap();
        assert_eq!(target.rel_dir, "周报.assets");
        assert_eq!(target.markdown_prefix, "周报.assets");
        let saved = save_image_asset_to_folder(&target, "shot.png", &png_base64()).unwrap();
        assert!(
            saved.markdown_path.starts_with("周报.assets/img-"),
            "{}",
            saved.markdown_path
        );
        let file_name = saved.markdown_path.rsplit('/').next().unwrap();
        let expected_abs = canon_dir.join("周报.assets").join(file_name);
        assert_eq!(PathBuf::from(&saved.absolute_path), expected_abs);
        assert_eq!(fs::read(&expected_abs).unwrap(), [0x89, b'P', b'N', b'G']);
        assert!(!dir.join("assets").exists());
        // The newly created `周报.assets` directory must not count as a
        // same-stem sibling and flip later writes to the full-name variant.
        let again =
            resolve_attachment_target(&doc, &allowed, ImagePlacement::BesideDocument).unwrap();
        assert_eq!(again.rel_dir, "周报.assets");

        // A sibling file sharing the stem with another extension switches to
        // the full document name; old short-name references still resolve.
        fs::write(dir.join("周报.txt"), "plain").unwrap();
        let target =
            resolve_attachment_target(&doc, &allowed, ImagePlacement::BesideDocument).unwrap();
        assert_eq!(target.rel_dir, "周报.md.assets");
        assert_eq!(target.markdown_prefix, "周报.md.assets");
        let saved_full = save_image_asset_to_folder(&target, "shot.png", &png_base64()).unwrap();
        assert!(saved_full.markdown_path.starts_with("周报.md.assets/img-"));
        assert_eq!(
            allowed
                .resolve_image_for_document(&doc, &saved.markdown_path)
                .unwrap(),
            Some(expected_abs)
        );

        // Shared placement keeps the legacy `assets/` behavior.
        let shared =
            resolve_attachment_target(&doc, &allowed, ImagePlacement::SharedAssets).unwrap();
        assert_eq!(shared.rel_dir, "assets");
        let legacy = save_image_asset_to_folder(&shared, "shot.png", &png_base64()).unwrap();
        assert!(legacy.markdown_path.starts_with("assets/img-"));

        // An authorized Obsidian vault config still wins over the preference.
        write_vault_config(&dir, r#"{"attachmentFolderPath":"attachments"}"#);
        let configured =
            resolve_attachment_target(&doc, &allowed, ImagePlacement::BesideDocument).unwrap();
        assert_eq!(configured.rel_dir, "attachments");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn placement_parse_defaults_to_beside_document() {
        assert_eq!(ImagePlacement::parse(None), ImagePlacement::BesideDocument);
        assert_eq!(ImagePlacement::parse(Some("beside")), ImagePlacement::BesideDocument);
        assert_eq!(ImagePlacement::parse(Some("")), ImagePlacement::BesideDocument);
        assert_eq!(ImagePlacement::parse(Some("assets")), ImagePlacement::SharedAssets);
        assert_eq!(ImagePlacement::parse(Some(" Shared ")), ImagePlacement::SharedAssets);
    }

    #[test]
    fn unused_assets_scan_covers_doc_scoped_assets_dirs() {
        let root = temp_dir();
        let docs = root.join("docs");
        let doc_assets = docs.join("周报.assets");
        fs::create_dir_all(&doc_assets).unwrap();
        fs::write(docs.join("周报.md"), "![x](周报.assets/used.png)").unwrap();
        fs::write(doc_assets.join("used.png"), b"x").unwrap();
        fs::write(doc_assets.join("orphan.png"), b"x").unwrap();
        fs::write(docs.join("partner.assets.png"), b"x").unwrap();

        let unused = find_unused_assets(&root).unwrap();
        let rel_paths: Vec<String> = unused.iter().map(|asset| asset.rel_path.clone()).collect();
        assert_eq!(rel_paths, vec!["docs/周报.assets/orphan.png".to_string()]);

        let none: HashSet<String> = HashSet::new();
        assert!(is_asset_rel_path("docs/周报.assets/orphan.png", &none));
        assert!(is_asset_rel_path("assets/orphan.png", &none));
        assert!(!is_asset_rel_path("docs/.assets/orphan.png", &none));
        assert!(!is_asset_rel_path("docs/周报.assets.png", &none));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn asset_writer_enforces_size_cap_and_archives_dragged_images() {
        let root = temp_dir();
        let vault = root.join("vault");
        let doc = vault.join("doc.md");
        fs::create_dir_all(&vault).unwrap();
        fs::write(&doc, "note").unwrap();
        write_vault_config(&vault, r#"{"attachmentFolderPath":"attachments"}"#);
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        let target = resolve_attachment_target(&doc, &allowed, ImagePlacement::BesideDocument).unwrap();

        let oversized = vec![0u8; MAX_IMAGE_BYTES + 1];
        let err = write_asset_bytes(&target, "png", &oversized).unwrap_err();
        assert!(matches!(err, AppError::AssetTooLarge(_)));
        assert!(!vault.join("attachments").exists());

        let source = root.join("drop.jpg");
        fs::write(&source, [0xff, 0xd8, 0xff]).unwrap();
        let saved = archive_image_asset_from_path(&source, &target).unwrap();
        assert!(saved.markdown_path.starts_with("attachments/img-"));
        assert!(saved.markdown_path.ends_with(".jpg"));
        assert_eq!(saved.rel_path, saved.markdown_path);
        assert_eq!(fs::read(&saved.absolute_path).unwrap(), [0xff, 0xd8, 0xff]);
        // Archiving copies the image; the dropped original stays untouched.
        assert!(source.exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn attachment_target_falls_back_when_configured_dir_escapes_through_link() {
        let root = temp_dir();
        let vault = root.join("vault");
        let outside = root.join("outside");
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let doc = vault.join("doc.md");
        fs::write(&doc, "note").unwrap();
        write_vault_config(&vault, r#"{"attachmentFolderPath":"attachments"}"#);
        let link = vault.join("attachments");
        if !create_dir_link(&link, &outside) {
            eprintln!(
                "skipping attachment link escape test: could not create link at {}",
                link.display()
            );
            let _ = fs::remove_dir_all(&root);
            return;
        }
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        let target =
            resolve_attachment_target(&doc, &allowed, ImagePlacement::SharedAssets).unwrap();
        assert_eq!(target.rel_dir, "assets");
        assert_eq!(target.markdown_prefix, "assets");
        assert_eq!(target.root, fs::canonicalize(&vault).unwrap());
        let saved = save_image_asset_to_folder(&target, "shot.png", &png_base64()).unwrap();
        let file_name = saved.markdown_path.rsplit('/').next().unwrap();
        assert!(!outside.join(file_name).exists());
        assert!(fs::canonicalize(saved.absolute_path).unwrap().starts_with(fs::canonicalize(&vault).unwrap()));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unused_assets_scan_includes_configured_attachment_dirs() {
        let root = temp_dir();
        let vault = root.join("vault");
        let sub = vault.join("sub");
        let attachments = vault.join("attachments");
        let ordinary = vault.join("blog").join("attachments");
        let legacy_assets = vault.join("assets");
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&attachments).unwrap();
        fs::create_dir_all(&ordinary).unwrap();
        fs::create_dir_all(&legacy_assets).unwrap();
        write_vault_config(&vault, r#"{"attachmentFolderPath":"attachments"}"#);
        for (dir, name) in [
            (&attachments, "used.png"),
            (&attachments, "unused.png"),
            (&ordinary, "ordinary-unused.png"),
            (&legacy_assets, "legacy-unused.png"),
        ] {
            fs::write(dir.join(name), b"x").unwrap();
        }
        fs::write(sub.join("doc.md"), "![x](../attachments/used.png)\n").unwrap();
        fs::write(vault.join("blog").join("note.md"), "no images\n").unwrap();

        let configured = configured_attachment_dirs(&vault).unwrap();
        assert!(configured.contains("attachments"));
        assert!(!configured.contains("blog/attachments"));
        assert!(is_asset_rel_path("attachments/unused.png", &configured));
        assert!(!is_asset_rel_path("blog/attachments/ordinary-unused.png", &configured));

        let unused = find_unused_assets(&vault).unwrap();
        let mut rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(
            rels,
            vec!["assets/legacy-unused.png", "attachments/unused.png"]
        );

        // The same authorization rules keep `../attachments` readable/exportable.
        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();
        assert_eq!(
            allowed
                .resolve_image_for_document(&sub.join("doc.md"), "../attachments/used.png")
                .unwrap(),
            Some(fs::canonicalize(attachments.join("used.png")).unwrap())
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn unused_assets_scan_supports_doc_relative_attachment_dirs() {
        let root = temp_dir();
        let vault = root.join("vault");
        write_vault_config(&vault, r#"{"attachmentFolderPath":"./pics"}"#);
        let sub = vault.join("sub");
        fs::create_dir_all(vault.join("pics")).unwrap();
        fs::create_dir_all(sub.join("pics")).unwrap();
        fs::create_dir_all(vault.join("other").join("pics")).unwrap();
        fs::write(vault.join("pics").join("used.png"), b"x").unwrap();
        fs::write(vault.join("pics").join("unused.png"), b"x").unwrap();
        fs::write(sub.join("pics").join("unused-sub.png"), b"x").unwrap();
        fs::write(
            vault.join("other").join("pics").join("ordinary.png"),
            b"x",
        )
        .unwrap();
        fs::write(vault.join("a.md"), "![x](pics/used.png)\n").unwrap();
        fs::write(sub.join("b.md"), "no images\n").unwrap();

        let unused = find_unused_assets(&vault).unwrap();
        let mut rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(rels, vec!["pics/unused.png", "sub/pics/unused-sub.png"]);

        // Same-folder config `./`: each document's own folder is the attachment dir.
        write_vault_config(&vault, r#"{"attachmentFolderPath":"./"}"#);
        fs::remove_file(vault.join("pics").join("unused.png")).unwrap();
        fs::remove_file(sub.join("pics").join("unused-sub.png")).unwrap();
        fs::write(sub.join("used-same.png"), b"x").unwrap();
        fs::write(sub.join("unused-same.png"), b"x").unwrap();
        fs::write(sub.join("c.md"), "![x](used-same.png)\n").unwrap();
        fs::create_dir_all(sub.join("deep")).unwrap();
        fs::write(sub.join("deep").join("orphan.png"), b"x").unwrap();
        let unused = find_unused_assets(&vault).unwrap();
        let rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["sub/unused-same.png"]);

        // Broken config falls back to `assets/` only.
        write_vault_config(&vault, "not json");
        fs::create_dir_all(vault.join("attachments")).unwrap();
        fs::write(vault.join("attachments").join("ignored.png"), b"x").unwrap();
        fs::create_dir_all(vault.join("assets")).unwrap();
        fs::write(vault.join("assets").join("legacy.png"), b"x").unwrap();
        let unused = find_unused_assets(&vault).unwrap();
        let rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["assets/legacy.png"]);
        fs::remove_dir_all(&root).unwrap();
    }

    const VALID_CACHE_TAG: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";

    #[test]
    fn unused_assets_scan_skips_cache_dirs_with_valid_tag() {
        let root = temp_dir();
        let assets = root.join("assets");
        let cached_assets = assets.join("cache");
        let cache = root.join("cache");
        fs::create_dir_all(&cached_assets).unwrap();
        fs::create_dir_all(&cache).unwrap();
        for name in ["used.png", "unused.png", "only-in-cached.png"] {
            fs::write(assets.join(name), b"x").unwrap();
        }
        fs::write(assets.join("cache").join("CACHEDIR.TAG"), VALID_CACHE_TAG).unwrap();
        fs::write(cached_assets.join("skipped.png"), b"x").unwrap();
        fs::write(cache.join("CACHEDIR.TAG"), VALID_CACHE_TAG).unwrap();
        fs::write(cache.join("ref.md"), "![](../assets/only-in-cached.png)\n").unwrap();
        fs::write(root.join("visible.md"), "![x](assets/used.png)\n").unwrap();

        let unused = find_unused_assets(&root).unwrap();
        let mut rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(rels, vec!["assets/only-in-cached.png", "assets/unused.png"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn unused_assets_scan_shows_root_even_when_root_has_cache_tag() {
        let root = temp_dir();
        let assets = root.join("assets");
        fs::create_dir_all(&assets).unwrap();
        fs::write(root.join("CACHEDIR.TAG"), VALID_CACHE_TAG).unwrap();
        fs::write(assets.join("orphan.png"), b"x").unwrap();

        let unused = find_unused_assets(&root).unwrap();
        let rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["assets/orphan.png"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn unused_assets_scan_keeps_skipping_obsidian_dir() {
        let root = temp_dir();
        let assets = root.join("assets");
        let obsidian = root.join(".obsidian");
        fs::create_dir_all(&assets).unwrap();
        fs::create_dir_all(obsidian.join("assets")).unwrap();
        fs::write(assets.join("only-obsidian-ref.png"), b"x").unwrap();
        fs::write(obsidian.join("assets").join("inside.png"), b"x").unwrap();
        fs::write(obsidian.join("note.md"), "![](../assets/only-obsidian-ref.png)\n").unwrap();

        let unused = find_unused_assets(&root).unwrap();
        let rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["assets/only-obsidian-ref.png"]);
        fs::remove_dir_all(&root).unwrap();
    }

    fn remove_link(path: &Path) {
        let _ = fs::remove_file(path).or_else(|_| fs::remove_dir(path));
    }

    #[test]
    fn unused_assets_scan_skips_directory_links_junctions() {
        let root = temp_dir();
        let outside = temp_dir();
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::create_dir_all(outside.join("assets")).unwrap();
        fs::write(root.join("assets").join("root-unused.png"), b"x").unwrap();
        fs::write(root.join("assets").join("unused.png"), b"x").unwrap();
        fs::write(outside.join("assets").join("secret.png"), b"x").unwrap();
        // Escaping content would wrongly mark `root-unused.png` as used if traversed.
        fs::write(
            outside.join("secret.md"),
            "![](assets/root-unused.png)\n![](assets/secret.png)\n",
        )
        .unwrap();

        let outside_link = root.join("outside-junction");
        assert!(create_dir_link(&outside_link, &outside));
        let internal_link = root.join("alias-assets");
        assert!(create_dir_link(&internal_link, &root.join("assets")));

        let gone = root.join("gone-dir");
        fs::create_dir_all(&gone).unwrap();
        let dead_link = root.join("dead-link");
        assert!(create_dir_link(&dead_link, &gone));
        fs::remove_dir(&gone).unwrap();

        let unused = find_unused_assets(&root).unwrap();
        let mut rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(rels, vec!["assets/root-unused.png", "assets/unused.png"]);
        let configured = configured_attachment_dirs(&root).unwrap();
        assert!(
            configured.is_empty(),
            "directory links must not contribute vault configs: {configured:?}"
        );

        remove_link(&dead_link);
        remove_link(&internal_link);
        remove_link(&outside_link);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn unused_assets_scan_skips_obsidian_directory_links() {
        let root = temp_dir();
        let outside = temp_dir();
        write_vault_config(&outside, r#"{"attachmentFolderPath":"attachments"}"#);
        let assets = root.join("assets");
        fs::create_dir_all(&assets).unwrap();
        fs::write(assets.join("unused.png"), b"x").unwrap();
        let obsidian_link = root.join(".obsidian");
        if !create_dir_link(&obsidian_link, &outside.join(".obsidian")) {
            eprintln!("skipping .obsidian link test: could not create link");
            let _ = fs::remove_dir_all(&root);
            let _ = fs::remove_dir_all(&outside);
            return;
        }

        let configured = configured_attachment_dirs(&root).unwrap();
        assert!(
            configured.is_empty(),
            "a linked .obsidian directory must be ignored: {configured:?}"
        );
        let unused = find_unused_assets(&root).unwrap();
        let rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["assets/unused.png"]);

        remove_link(&obsidian_link);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn unused_assets_scan_follows_only_authorized_file_links() {
        let root = temp_dir();
        let outside = temp_dir();
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        for name in ["unused.png", "refs-from-link.png", "refs-from-outside.png"] {
            fs::write(root.join("assets").join(name), b"x").unwrap();
        }

        // Target lives in an ignored folder; only the symlink's own markdown
        // reference can mark `refs-from-link.png` as used.
        let real_md = root.join(".git").join("real.md");
        fs::write(&real_md, "![](assets/refs-from-link.png)\n").unwrap();
        let link_md = root.join("alias.md");
        if !crate::allowed::test_support::try_create_file_symlink(&link_md, &real_md) {
            crate::allowed::test_support::assert_symlink_decision_fallback();
            let _ = fs::remove_dir_all(&root);
            let _ = fs::remove_dir_all(&outside);
            return;
        }
        let outside_md = outside.join("secret.md");
        fs::write(&outside_md, "![](assets/refs-from-outside.png)\n").unwrap();
        let escape_md = root.join("escape.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &escape_md,
            &outside_md
        ));
        let dead_md = root.join("dead.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &dead_md,
            &root.join("missing.md")
        ));

        let real_img = root.join(".git").join("real.png");
        fs::write(&real_img, b"img").unwrap();
        let linked_img = root.join("assets").join("linked.png");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &linked_img,
            &real_img
        ));
        fs::write(root.join("note.md"), "![](assets/linked.png)\n").unwrap();
        let outside_img = outside.join("secret.png");
        fs::write(&outside_img, b"img").unwrap();
        let escape_img = root.join("assets").join("escape.png");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &escape_img,
            &outside_img
        ));
        let dead_img = root.join("assets").join("dead.png");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &dead_img,
            &root.join("assets").join("missing.png")
        ));

        let unused = find_unused_assets(&root).unwrap();
        let mut rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(
            rels,
            vec!["assets/refs-from-outside.png", "assets/unused.png"]
        );
        let linked = find_unused_assets(&root).unwrap();
        assert!(!linked.iter().any(|a| a.rel_path.contains("escape.png")));
        assert!(!linked.iter().any(|a| a.rel_path.contains("dead.png")));

        remove_link(&dead_img);
        remove_link(&escape_img);
        remove_link(&linked_img);
        remove_link(&dead_md);
        remove_link(&escape_md);
        remove_link(&link_md);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn clipboard_limit_is_64mb_and_paste_write_cap_stays_20mb() {
        assert_eq!(MAX_IMAGE_BYTES, 20 * 1024 * 1024);
        assert_eq!(MAX_CLIPBOARD_IMAGE_BYTES, 64 * 1024 * 1024);
    }

    #[test]
    fn clipboard_image_decodes_supported_raster_formats() {
        let dir = temp_dir();
        for (name, format, mime) in [
            ("pic.png", image::ImageFormat::Png, "image/png"),
            ("pic.jpg", image::ImageFormat::Jpeg, "image/jpeg"),
            ("pic.jpeg", image::ImageFormat::Jpeg, "image/jpeg"),
            ("pic.webp", image::ImageFormat::WebP, "image/webp"),
            ("pic.gif", image::ImageFormat::Gif, "image/gif"),
        ] {
            let path = dir.join(name);
            let rgba = image::RgbaImage::from_pixel(3, 2, image::Rgba([10, 20, 30, 255]));
            image::DynamicImage::ImageRgba8(rgba)
                .save_with_format(&path, format)
                .unwrap();

            let decoded = read_image_for_clipboard(&path).unwrap();
            assert_eq!((decoded.width, decoded.height), (3, 2), "{name}");
            assert_eq!(decoded.mime, mime, "{name}");
            assert_eq!(decoded.rgba.len(), 3 * 2 * 4, "{name}");
            assert_eq!(
                decoded.byte_length,
                fs::metadata(&path).unwrap().len(),
                "{name}"
            );
            if name.ends_with(".png") {
                assert_eq!(&decoded.rgba[0..4], &[10, 20, 30, 255], "{name}");
            }
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn clipboard_image_rejects_svg_non_images_folders_and_corrupt_bytes() {
        let dir = temp_dir();

        let svg = dir.join("icon.svg");
        fs::write(&svg, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();
        let err = read_image_for_clipboard(&svg).unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");
        assert!(err.to_string().contains("SVG must use frontend copy path"), "{err}");

        let txt = dir.join("note.txt");
        fs::write(&txt, "hello").unwrap();
        assert!(matches!(
            read_image_for_clipboard(&txt),
            Err(AppError::InvalidPath(_))
        ));

        let corrupt = dir.join("corrupt.png");
        fs::write(&corrupt, b"\x89PNG\r\n\x1a\nnot a real png").unwrap();
        assert!(matches!(
            read_image_for_clipboard(&corrupt),
            Err(AppError::InvalidPath(_))
        ));

        let folder = dir.join("folder.png");
        fs::create_dir_all(&folder).unwrap();
        assert!(matches!(
            read_image_for_clipboard(&folder),
            Err(AppError::InvalidPath(_))
        ));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn clipboard_image_size_cap_accepts_exactly_64mb_and_rejects_one_byte_over() {
        let dir = temp_dir();

        let at_cap = dir.join("at-cap.png");
        let file = fs::File::create(&at_cap).unwrap();
        file.set_len(MAX_CLIPBOARD_IMAGE_BYTES as u64).unwrap();
        drop(file);
        // Exactly 64 MB passes the size gate; a zero-filled body is not a valid
        // image, so the failure is a decode error, not AssetTooLarge.
        let err = read_image_for_clipboard(&at_cap).unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");

        let over_cap = dir.join("over-cap.png");
        let file = fs::File::create(&over_cap).unwrap();
        file.set_len(MAX_CLIPBOARD_IMAGE_BYTES as u64 + 1).unwrap();
        drop(file);
        let err = read_image_for_clipboard(&over_cap).unwrap_err();
        assert!(matches!(err, AppError::AssetTooLarge(_)), "{err:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn clipboard_image_gate_allows_sizes_between_paste_cap_and_64mb() {
        let dir = temp_dir();
        let between = dir.join("between.png");
        let file = fs::File::create(&between).unwrap();
        // 30 MB: above the 20 MB paste/drag write cap but below the 64 MB
        // clipboard cap, so it must reach the decoder instead of AssetTooLarge.
        file.set_len(30 * 1024 * 1024).unwrap();
        drop(file);
        let err = read_image_for_clipboard(&between).unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)), "{err:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn clipboard_image_rejects_decompression_bomb_dimensions() {
        let dir = temp_dir();
        // A valid PNG one pixel wider than the 16384 strict limit: tiny on
        // disk, but decoding must stop at the dimension Limit with
        // AssetTooLarge instead of allocating pixel buffers.
        let bomb = dir.join("bomb.png");
        let wide = image::RgbaImage::from_pixel(
            MAX_CLIPBOARD_IMAGE_DIMENSION + 1,
            1,
            image::Rgba([1, 2, 3, 255]),
        );
        image::DynamicImage::ImageRgba8(wide)
            .save_with_format(&bomb, image::ImageFormat::Png)
            .unwrap();
        assert!(fs::metadata(&bomb).unwrap().len() < 1024 * 1024);

        let err = read_image_for_clipboard(&bomb).unwrap_err();
        assert!(matches!(err, AppError::AssetTooLarge(_)), "{err:?}");

        // The same canvas at the strict limit is accepted.
        let edge = dir.join("edge.png");
        let wide_ok = image::RgbaImage::from_pixel(
            MAX_CLIPBOARD_IMAGE_DIMENSION,
            1,
            image::Rgba([1, 2, 3, 255]),
        );
        image::DynamicImage::ImageRgba8(wide_ok)
            .save_with_format(&edge, image::ImageFormat::Png)
            .unwrap();
        let decoded = read_image_for_clipboard(&edge).unwrap();
        assert_eq!(decoded.width, MAX_CLIPBOARD_IMAGE_DIMENSION);
        assert_eq!(decoded.height, 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn clipboard_resolution_enforces_allow_list_and_rejects_escapes() {
        let root = temp_dir();
        let vault = root.join("vault");
        let doc = vault.join("sub").join("doc.md");
        let pic = vault.join("assets").join("pic.png");
        let outside = root.join("outside").join("secret.png");
        fs::create_dir_all(doc.parent().unwrap()).unwrap();
        fs::create_dir_all(pic.parent().unwrap()).unwrap();
        fs::create_dir_all(outside.parent().unwrap()).unwrap();
        fs::write(&doc, "note").unwrap();
        fs::write(&pic, b"png").unwrap();
        fs::write(&outside, b"secret").unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&vault).unwrap();

        let resolved = resolve_clipboard_image(&allowed, &doc, "../assets/pic.png").unwrap();
        assert_eq!(resolved, fs::canonicalize(&pic).unwrap());

        let outside_abs = outside.to_string_lossy().into_owned();
        for bad in [
            "../../outside/secret.png",
            outside_abs.as_str(),
            "//server/share/pic.png",
            "../assets/missing.png",
        ] {
            let err = resolve_clipboard_image(&allowed, &doc, bad).unwrap_err();
            assert!(
                matches!(err, AppError::PathOutsideWorkspace(_)),
                "{bad}: {err:?}"
            );
        }

        // A document outside the session allow-list cannot be used as an anchor.
        let denied_doc = root.join("elsewhere").join("doc.md");
        fs::create_dir_all(denied_doc.parent().unwrap()).unwrap();
        fs::write(&denied_doc, "note").unwrap();
        assert!(matches!(
            resolve_clipboard_image(&allowed, &denied_doc, "pic.png"),
            Err(AppError::PathOutsideWorkspace(_))
        ));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
