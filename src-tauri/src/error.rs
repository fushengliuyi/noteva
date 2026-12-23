use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("Path access denied outside authorized workspace: {0}")]
    PathOutsideWorkspace(String),
    #[error("Invalid path: {0}")]
    InvalidPath(String),
    #[error("Image asset too large: {0}")]
    AssetTooLarge(String),
    #[error("HTML source too large (limit 512 KiB): {0}")]
    HtmlSourceTooLarge(String),
    #[error("Unsupported binary file: {0}")]
    BinaryFile(String),
    #[error("External file conflict: disk hash changed since load")]
    ExternalConflict { disk_sha256: String },
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("Trash error: {0}")]
    Trash(String),
    #[error("Symlink target does not exist: {0}")]
    BrokenSymlink(String),
    #[error("Clipboard error: {0}")]
    Clipboard(String),
    #[error("Internal state lock poisoned")]
    LockPoisoned,
    #[error("Export target is the current document; use Save As instead: {0}")]
    ExportSameFile(String),
    #[error("Export attachment target already exists: {0}")]
    ExportConflict(String),
    #[error("Invalid comment: {0}")]
    InvalidComment(String),
    #[error("Comment not found: {0}")]
    CommentNotFound(String),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SerializedError {
    code: &'static str,
    message: String,
    disk_sha256: Option<String>,
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        let (code, disk_sha256) = match self {
            AppError::PathOutsideWorkspace(_) => ("PATH_OUTSIDE_WORKSPACE", None),
            AppError::InvalidPath(_) => ("INVALID_PATH", None),
            AppError::AssetTooLarge(_) => ("ASSET_TOO_LARGE", None),
            AppError::HtmlSourceTooLarge(_) => ("HTML_SOURCE_TOO_LARGE", None),
            AppError::BinaryFile(_) => ("BINARY_FILE", None),
            AppError::ExternalConflict { disk_sha256 } => {
                ("EXTERNAL_CONFLICT", Some(disk_sha256.clone()))
            }
            AppError::Io(_) => ("IO_ERROR", None),
            AppError::Db(_) => ("DB_ERROR", None),
            AppError::Trash(_) => ("TRASH_ERROR", None),
            AppError::BrokenSymlink(_) => ("BROKEN_SYMLINK", None),
            AppError::Clipboard(_) => ("CLIPBOARD_ERROR", None),
            AppError::LockPoisoned => ("LOCK_POISONED", None),
            AppError::ExportSameFile(_) => ("EXPORT_SAME_FILE", None),
            AppError::ExportConflict(_) => ("EXPORT_CONFLICT", None),
            AppError::InvalidComment(_) => ("INVALID_COMMENT", None),
            AppError::CommentNotFound(_) => ("COMMENT_NOT_FOUND", None),
        };
        let payload = SerializedError {
            code,
            message: self.to_string(),
            disk_sha256,
        };
        payload.serialize(serializer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broken_symlink_serializes_with_stable_code() {
        let value = serde_json::to_value(AppError::BrokenSymlink("C:/vault/dead.md".into()))
            .expect("serialize broken symlink error");
        assert_eq!(value["code"], "BROKEN_SYMLINK");
        assert_eq!(
            value["message"],
            "Symlink target does not exist: C:/vault/dead.md"
        );
        assert!(value["diskSha256"].is_null());
    }

    #[test]
    fn clipboard_error_serializes_with_clipboard_error_code() {
        let value = serde_json::to_value(AppError::Clipboard("write failed".into())).unwrap();
        assert_eq!(value["code"], "CLIPBOARD_ERROR");
        assert_eq!(value["message"], "Clipboard error: write failed");
        assert!(value["diskSha256"].is_null());
    }

    #[test]
    fn comment_errors_serialize_with_codes() {
        let invalid = serde_json::to_value(AppError::InvalidComment("bad".into())).unwrap();
        assert_eq!(invalid["code"], "INVALID_COMMENT");
        assert_eq!(invalid["message"], "Invalid comment: bad");
        let missing = serde_json::to_value(AppError::CommentNotFound("id".into())).unwrap();
        assert_eq!(missing["code"], "COMMENT_NOT_FOUND");
        assert_eq!(missing["message"], "Comment not found: id");
        assert!(missing["diskSha256"].is_null());
    }
}
