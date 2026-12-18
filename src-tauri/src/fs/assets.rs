use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::Serialize;

use crate::error::AppError;
use crate::fs::atomic::write_binary_atomic;
use crate::fs::tree::IGNORED_DIRS;
use crate::security::resolve_new_within;

const ALLOWED_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "svg"];
/// Pasted images are bounded so a stray multi-hundred-MB paste cannot fill the disk.
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedImageAsset {
    pub rel_path: String,
    pub markdown_path: String,
    pub absolute_path: String,
}

/// Lowercased extension when it names a supported image type.
pub(crate) fn image_ext(original_name: &str) -> Option<String> {
    Path::new(original_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| ALLOWED_IMAGE_EXTS.contains(&s.as_str()))
}

/// Write image bytes into `<folder>/assets/` under a unique name and return
/// the document-relative path used in Markdown.
fn write_asset_bytes(folder: &Path, ext: &str, bytes: &[u8]) -> Result<SavedImageAsset, AppError> {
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

    let rel_path = format!("assets/{generated_name}");
    let target = resolve_new_within(folder, &rel_path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    write_binary_atomic(&target, bytes)?;

    Ok(SavedImageAsset {
        rel_path,
        markdown_path: format!("assets/{generated_name}"),
        absolute_path: target.to_string_lossy().into_owned(),
    })
}

/// Write a pasted image into `<document folder>/assets/` atomically.
pub fn save_image_asset_to_folder(
    folder: &Path,
    original_name: &str,
    base64_data: &str,
) -> Result<SavedImageAsset, AppError> {
    let ext = image_ext(original_name).unwrap_or_else(|| "png".to_string());
    let bytes = BASE64
        .decode(base64_data.trim())
        .map_err(|e| AppError::InvalidPath(format!("Invalid base64 image: {e}")))?;
    write_asset_bytes(folder, &ext, &bytes)
}

/// Copy a dragged local image into `<document folder>/assets/` atomically.
/// Both paths are validated by the caller against the session allow-list; this
/// helper only checks the source really is a supported image within the size cap.
pub fn archive_image_asset_from_path(
    source: &Path,
    folder: &Path,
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
    write_asset_bytes(folder, &ext, &bytes)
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

fn is_markdown_name(name: &str) -> bool {
    matches!(
        Path::new(name).extension().and_then(|s| s.to_str()).map(|s| s.to_ascii_lowercase()).as_deref(),
        Some("md") | Some("markdown")
    )
}

fn walk_for_assets(
    root: &Path,
    dir: &Path,
    visited: &mut HashSet<PathBuf>,
    assets: &mut Vec<AssetEntry>,
    markdowns: &mut Vec<(String, PathBuf)>,
    depth: usize,
) -> Result<(), AppError> {
    if depth > 24 {
        return Ok(());
    }
    for entry_res in fs::read_dir(dir)? {
        let Ok(entry) = entry_res else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".noteva-tmp-") || name == ".DS_Store" || name == "Thumbs.db" {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            if IGNORED_DIRS.contains(&name.as_str()) {
                continue;
            }
            if let Ok(canon) = fs::canonicalize(&path) {
                if !visited.insert(canon) {
                    continue;
                }
            }
            walk_for_assets(root, &path, visited, assets, markdowns, depth + 1)?;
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
            markdowns.push((rel_path, path));
        } else if image_ext(&name).is_some()
            && rel_path
                .split('/')
                .any(|part| part.eq_ignore_ascii_case("assets"))
        {
            assets.push(AssetEntry {
                name: name.clone(),
                rel_path,
                size_bytes: meta.len(),
                used: false,
            });
        }
    }
    Ok(())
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

/// Find supported image files under any `assets/` folder in the opened folder
/// that no Markdown document references. Only files — the command validates
/// every returned relative path again before moving it to the system trash.
pub fn find_unused_assets(root: &Path) -> Result<Vec<UnusedAsset>, AppError> {
    let canon = fs::canonicalize(root)?;
    let mut visited = HashSet::new();
    visited.insert(canon.clone());
    let mut assets: Vec<AssetEntry> = Vec::new();
    let mut markdowns: Vec<(String, PathBuf)> = Vec::new();
    walk_for_assets(&canon, &canon, &mut visited, &mut assets, &mut markdowns, 0)?;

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
        for (md_rel, md_path) in &markdowns {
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
        let dir = std::env::temp_dir().join(format!(
            "noteva-assets-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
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

}
