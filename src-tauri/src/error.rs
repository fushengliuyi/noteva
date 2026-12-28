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
    #[error("主题标识无效：只能使用小写字母、数字和连字符，不能以连字符开头，最长 32 个字符")]
    ThemeInvalidId,
    #[error("找不到该主题，可能已被删除或重命名")]
    ThemeNotFound,
    #[error("主题文件超过 64 KiB 上限，请精简后再试")]
    ThemeTooLarge,
    #[error("主题文件必须是 UTF-8 编码的文本文件")]
    ThemeInvalidEncoding,
    #[error("{0}")]
    ThemeInvalidText(String),
    #[error("{0}")]
    ThemeForbiddenRemote(String),
    #[error("主题文件路径不安全，已拒绝操作")]
    ThemeUnsafePath,
    #[error("外观设置值无效")]
    ThemeInvalidSetting,
    #[error("快捷键设置无效")]
    KeybindingInvalidSettings,
    #[error("速记设置无效")]
    QuickNoteInvalidSettings,
    #[error("托盘设置无效")]
    TrayInvalidSettings,
    #[error("快捷键已被其他应用占用，请换一个组合键")]
    QuickNoteShortcutTaken,
    #[error("该快捷键无法注册为全局快捷键，请换一个组合键")]
    QuickNoteShortcutUnsupported,
    #[error("尚未选择速记保存文件夹，请先选择保存位置")]
    QuickNoteNoTarget,
    #[error("{0}")]
    QuickNoteTargetInvalid(String),
    #[error("速记保存文件夹不存在或已被移走，请重新选择")]
    QuickNoteTargetMissing,
    #[error("尚未授权该文件夹，请重新选择速记保存位置")]
    QuickNoteTargetNotAuthorized,
    #[error("没有可保存的内容")]
    QuickNoteEmpty,
    #[error("速记内容过长（正文上限 1 MiB）")]
    QuickNoteContentTooLarge,
    #[error("当日日志文件过大，无法追加；请改用「新建速记文件」或手动归档当日日志")]
    QuickNoteDailyTooLarge,
    #[error("当日日志无法识别为文本，已停止追加")]
    QuickNoteDailyUnreadable,
    #[error("没有写入权限，请检查文件夹权限")]
    QuickNotePermissionDenied,
    #[error("磁盘空间不足，保存失败")]
    QuickNoteDiskFull,
    #[error("文件正被其他程序占用，请关闭后重试")]
    QuickNoteFileBusy,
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
            AppError::ThemeInvalidId => ("THEME_INVALID_ID", None),
            AppError::ThemeNotFound => ("THEME_NOT_FOUND", None),
            AppError::ThemeTooLarge => ("THEME_TOO_LARGE", None),
            AppError::ThemeInvalidEncoding => ("THEME_INVALID_ENCODING", None),
            AppError::ThemeInvalidText(_) => ("THEME_INVALID_TEXT", None),
            AppError::ThemeForbiddenRemote(_) => ("THEME_FORBIDDEN_REMOTE", None),
            AppError::ThemeUnsafePath => ("THEME_UNSAFE_PATH", None),
            AppError::ThemeInvalidSetting => ("THEME_INVALID_SETTING", None),
            AppError::KeybindingInvalidSettings => ("KEYBINDING_INVALID_SETTINGS", None),
            AppError::QuickNoteInvalidSettings => ("QUICK_NOTE_INVALID_SETTINGS", None),
            AppError::TrayInvalidSettings => ("TRAY_INVALID_SETTINGS", None),
            AppError::QuickNoteShortcutTaken => ("QUICK_NOTE_SHORTCUT_TAKEN", None),
            AppError::QuickNoteShortcutUnsupported => {
                ("QUICK_NOTE_SHORTCUT_UNSUPPORTED", None)
            }
            AppError::QuickNoteNoTarget => ("QUICK_NOTE_NO_TARGET", None),
            AppError::QuickNoteTargetInvalid(_) => ("QUICK_NOTE_TARGET_INVALID", None),
            AppError::QuickNoteTargetMissing => ("QUICK_NOTE_TARGET_MISSING", None),
            AppError::QuickNoteTargetNotAuthorized => ("QUICK_NOTE_TARGET_NOT_AUTHORIZED", None),
            AppError::QuickNoteEmpty => ("QUICK_NOTE_EMPTY", None),
            AppError::QuickNoteContentTooLarge => ("QUICK_NOTE_CONTENT_TOO_LARGE", None),
            AppError::QuickNoteDailyTooLarge => ("QUICK_NOTE_DAILY_TOO_LARGE", None),
            AppError::QuickNoteDailyUnreadable => ("QUICK_NOTE_DAILY_UNREADABLE", None),
            AppError::QuickNotePermissionDenied => ("QUICK_NOTE_PERMISSION_DENIED", None),
            AppError::QuickNoteDiskFull => ("QUICK_NOTE_DISK_FULL", None),
            AppError::QuickNoteFileBusy => ("QUICK_NOTE_FILE_BUSY", None),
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
    fn theme_errors_serialize_with_stable_codes_and_messages() {
        let cases: Vec<(AppError, &str, &str)> = vec![
            (
                AppError::ThemeInvalidId,
                "THEME_INVALID_ID",
                "主题标识无效：只能使用小写字母、数字和连字符，不能以连字符开头，最长 32 个字符",
            ),
            (
                AppError::ThemeNotFound,
                "THEME_NOT_FOUND",
                "找不到该主题，可能已被删除或重命名",
            ),
            (
                AppError::ThemeTooLarge,
                "THEME_TOO_LARGE",
                "主题文件超过 64 KiB 上限，请精简后再试",
            ),
            (
                AppError::ThemeInvalidEncoding,
                "THEME_INVALID_ENCODING",
                "主题文件必须是 UTF-8 编码的文本文件",
            ),
            (
                AppError::ThemeInvalidText("自定义主题不允许包含 < 字符（第 2 行）".into()),
                "THEME_INVALID_TEXT",
                "自定义主题不允许包含 < 字符（第 2 行）",
            ),
            (
                AppError::ThemeForbiddenRemote("自定义主题不允许 @import（第 1 行）".into()),
                "THEME_FORBIDDEN_REMOTE",
                "自定义主题不允许 @import（第 1 行）",
            ),
            (
                AppError::ThemeUnsafePath,
                "THEME_UNSAFE_PATH",
                "主题文件路径不安全，已拒绝操作",
            ),
            (
                AppError::ThemeInvalidSetting,
                "THEME_INVALID_SETTING",
                "外观设置值无效",
            ),
        ];
        for (error, code, message) in cases {
            let value = serde_json::to_value(error).unwrap();
            assert_eq!(value["code"], code);
            assert_eq!(value["message"], message);
            assert!(value["diskSha256"].is_null());
        }
    }

    #[test]
    fn keybinding_invalid_settings_serializes_with_stable_code_and_message() {
        let value = serde_json::to_value(AppError::KeybindingInvalidSettings).unwrap();
        assert_eq!(value["code"], "KEYBINDING_INVALID_SETTINGS");
        assert_eq!(value["message"], "快捷键设置无效");
        assert!(value["diskSha256"].is_null());
    }

    #[test]
    fn import_error_serializes_with_stable_code_and_chinese_detail() {
        let value = serde_json::to_value(AppError::Import("来源文件夹不存在或已被移除".into())).unwrap();
        assert_eq!(value["code"], "IMPORT_ERROR");
        assert_eq!(value["message"], "来源文件夹不存在或已被移除");
        assert!(value["diskSha256"].is_null());
    }

    #[test]
    fn quick_note_errors_serialize_with_stable_codes_and_messages() {
        let cases: Vec<(AppError, &str, &str)> = vec![
            (
                AppError::QuickNoteInvalidSettings,
                "QUICK_NOTE_INVALID_SETTINGS",
                "速记设置无效",
            ),
            (
                AppError::QuickNoteShortcutTaken,
                "QUICK_NOTE_SHORTCUT_TAKEN",
                "快捷键已被其他应用占用，请换一个组合键",
            ),
            (
                AppError::QuickNoteShortcutUnsupported,
                "QUICK_NOTE_SHORTCUT_UNSUPPORTED",
                "该快捷键无法注册为全局快捷键，请换一个组合键",
            ),
            (
                AppError::QuickNoteNoTarget,
                "QUICK_NOTE_NO_TARGET",
                "尚未选择速记保存文件夹，请先选择保存位置",
            ),
            (
                AppError::QuickNoteTargetInvalid(
                    "不能把磁盘根目录设为速记保存位置，请选择其下的文件夹".into(),
                ),
                "QUICK_NOTE_TARGET_INVALID",
                "不能把磁盘根目录设为速记保存位置，请选择其下的文件夹",
            ),
            (
                AppError::QuickNoteTargetMissing,
                "QUICK_NOTE_TARGET_MISSING",
                "速记保存文件夹不存在或已被移走，请重新选择",
            ),
            (
                AppError::QuickNoteTargetNotAuthorized,
                "QUICK_NOTE_TARGET_NOT_AUTHORIZED",
                "尚未授权该文件夹，请重新选择速记保存位置",
            ),
            (
                AppError::QuickNoteEmpty,
                "QUICK_NOTE_EMPTY",
                "没有可保存的内容",
            ),
            (
                AppError::QuickNoteContentTooLarge,
                "QUICK_NOTE_CONTENT_TOO_LARGE",
                "速记内容过长（正文上限 1 MiB）",
            ),
            (
                AppError::QuickNoteDailyTooLarge,
                "QUICK_NOTE_DAILY_TOO_LARGE",
                "当日日志文件过大，无法追加；请改用「新建速记文件」或手动归档当日日志",
            ),
            (
                AppError::QuickNoteDailyUnreadable,
                "QUICK_NOTE_DAILY_UNREADABLE",
                "当日日志无法识别为文本，已停止追加",
            ),
            (
                AppError::QuickNotePermissionDenied,
                "QUICK_NOTE_PERMISSION_DENIED",
                "没有写入权限，请检查文件夹权限",
            ),
            (
                AppError::QuickNoteDiskFull,
                "QUICK_NOTE_DISK_FULL",
                "磁盘空间不足，保存失败",
            ),
            (
                AppError::QuickNoteFileBusy,
                "QUICK_NOTE_FILE_BUSY",
                "文件正被其他程序占用，请关闭后重试",
            ),
        ];
        for (error, code, message) in cases {
            let value = serde_json::to_value(error).unwrap();
            assert_eq!(value["code"], code);
            assert_eq!(value["message"], message);
            assert!(value["diskSha256"].is_null());
        }
    }
}
