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
    #[error("回收站条目不存在或已被删除")]
    TrashNotFound,
    #[error("要删除的文件或文件夹不存在")]
    TrashSourceMissing,
    #[error("符号链接或目录联接不支持移入回收站")]
    TrashLinkUnsupported,
    #[error("尚未授权访问原位置，请先打开原文件夹或选择新位置")]
    TrashNotAuthorized,
    #[error("原位置文件夹不存在，请选择新位置")]
    TrashParentMissing,
    #[error("目标文件夹未授权或不存在")]
    TrashTargetNotAuthorized,
    #[error("回收站中的文件内容缺失，无法还原")]
    TrashPayloadMissing,
    #[error("目标位置同名项目过多，无法自动重命名")]
    TrashConflict,
    #[error("不支持的保留天数")]
    TrashInvalidRetention,
    #[error("回收站操作失败：{0}")]
    TrashIoError(String),
    #[error("目标位置同名项目过多，无法自动重命名")]
    NameConflict,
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
    #[error("{0}")]
    Import(String),
    #[error("{0}")]
    Export(String),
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
            AppError::TrashNotFound => ("TRASH_NOT_FOUND", None),
            AppError::TrashSourceMissing => ("TRASH_SOURCE_MISSING", None),
            AppError::TrashLinkUnsupported => ("TRASH_LINK_UNSUPPORTED", None),
            AppError::TrashNotAuthorized => ("TRASH_NOT_AUTHORIZED", None),
            AppError::TrashParentMissing => ("TRASH_PARENT_MISSING", None),
            AppError::TrashTargetNotAuthorized => ("TRASH_TARGET_NOT_AUTHORIZED", None),
            AppError::TrashPayloadMissing => ("TRASH_PAYLOAD_MISSING", None),
            AppError::TrashConflict => ("TRASH_CONFLICT", None),
            AppError::TrashInvalidRetention => ("TRASH_INVALID_RETENTION", None),
            AppError::TrashIoError(_) => ("TRASH_IO_ERROR", None),
            AppError::NameConflict => ("NAME_CONFLICT", None),
            AppError::BrokenSymlink(_) => ("BROKEN_SYMLINK", None),
            AppError::Clipboard(_) => ("CLIPBOARD_ERROR", None),
            AppError::LockPoisoned => ("LOCK_POISONED", None),
            AppError::ExportSameFile(_) => ("EXPORT_SAME_FILE", None),
            AppError::ExportConflict(_) => ("EXPORT_CONFLICT", None),
            AppError::InvalidComment(_) => ("INVALID_COMMENT", None),
            AppError::CommentNotFound(_) => ("COMMENT_NOT_FOUND", None),
            AppError::Import(_) => ("IMPORT_ERROR", None),
            AppError::Export(_) => ("EXPORT_ERROR", None),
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

    #[test]
    fn trash_errors_serialize_with_stable_codes_and_messages() {
        let cases: Vec<(AppError, &str, &str)> = vec![
            (AppError::TrashNotFound, "TRASH_NOT_FOUND", "回收站条目不存在或已被删除"),
            (AppError::TrashSourceMissing, "TRASH_SOURCE_MISSING", "要删除的文件或文件夹不存在"),
            (AppError::TrashLinkUnsupported, "TRASH_LINK_UNSUPPORTED", "符号链接或目录联接不支持移入回收站"),
            (AppError::TrashNotAuthorized, "TRASH_NOT_AUTHORIZED", "尚未授权访问原位置，请先打开原文件夹或选择新位置"),
            (AppError::TrashParentMissing, "TRASH_PARENT_MISSING", "原位置文件夹不存在，请选择新位置"),
            (AppError::TrashTargetNotAuthorized, "TRASH_TARGET_NOT_AUTHORIZED", "目标文件夹未授权或不存在"),
            (AppError::TrashPayloadMissing, "TRASH_PAYLOAD_MISSING", "回收站中的文件内容缺失，无法还原"),
            (AppError::TrashConflict, "TRASH_CONFLICT", "目标位置同名项目过多，无法自动重命名"),
            (AppError::TrashInvalidRetention, "TRASH_INVALID_RETENTION", "不支持的保留天数"),
            (AppError::TrashIoError("disk full".into()), "TRASH_IO_ERROR", "回收站操作失败：disk full"),
        ];
        for (error, code, message) in cases {
            let value = serde_json::to_value(error).unwrap();
            assert_eq!(value["code"], code);
            assert_eq!(value["message"], message);
            assert!(value["diskSha256"].is_null());
        }
    }

    #[test]
    fn name_conflict_serializes_with_stable_code() {
        let value = serde_json::to_value(AppError::NameConflict).unwrap();
        assert_eq!(value["code"], "NAME_CONFLICT");
        assert_eq!(value["message"], "目标位置同名项目过多，无法自动重命名");
        assert!(value["diskSha256"].is_null());
    }

    #[test]
    fn export_error_serializes_with_stable_code_and_chinese_detail() {
        let value = serde_json::to_value(AppError::Export(
            "不能把 ZIP 保存到正在导出的文件夹内部，请选择其他位置".into(),
        ))
        .unwrap();
        assert_eq!(value["code"], "EXPORT_ERROR");
        assert_eq!(
            value["message"],
            "不能把 ZIP 保存到正在导出的文件夹内部，请选择其他位置"
        );
        assert!(value["diskSha256"].is_null());
    }

    #[test]
    fn import_error_serializes_with_stable_code_and_chinese_detail() {
        let value = serde_json::to_value(AppError::Import("来源文件夹不存在或已被移除".into())).unwrap();
        assert_eq!(value["code"], "IMPORT_ERROR");
        assert_eq!(value["message"], "来源文件夹不存在或已被移除");
        assert!(value["diskSha256"].is_null());
    }
}
