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

pub fn save_image_asset_to_workspace(
    workspace_root: &Path,
    doc_rel_path: &str,
    original_name: &str,
    base64_data: &str,
) -> Result<SavedImageAsset, AppError> {
    let ext = Path::new(original_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| ALLOWED_IMAGE_EXTS.contains(&s.as_str()))
        .unwrap_or_else(|| "png".to_string());

    let bytes = BASE64
        .decode(base64_data.trim())
        .map_err(|e| AppError::InvalidPath(format!("Invalid base64 image: {e}")))?;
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

    let doc_parent = Path::new(doc_rel_path)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();

    let rel_path = if doc_parent.is_empty() || doc_parent == "." {
        format!("assets/{generated_name}")
    } else {
        format!("{doc_parent}/assets/{generated_name}")
    };

    let target = resolve_new_within(workspace_root, &rel_path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    write_binary_atomic(&target, &bytes)?;

    Ok(SavedImageAsset {
        rel_path,
        markdown_path: format!("assets/{generated_name}"),
        absolute_path: target.to_string_lossy().into_owned(),
    })
}
