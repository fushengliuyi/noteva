use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde::Serialize;

use crate::error::AppError;
use crate::fs::atomic::write_binary_atomic;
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
fn image_ext(original_name: &str) -> Option<String> {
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
