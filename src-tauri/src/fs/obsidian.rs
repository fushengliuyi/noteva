//! Read-only support for Obsidian vault attachment settings.
//!
//! Noteva never creates or edits `.obsidian/`; this module only parses
//! `attachmentFolderPath` from an already-authorized vault's `app.json` and
//! converts it into a directory relative to the vault root or the document.

use serde::Deserialize;

/// Noteva's default attachment folder, relative to the document's folder.
pub const DEFAULT_ATTACHMENT_DIR: &str = "assets";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachmentFolderSetting {
    /// Folder relative to the vault root (`attachments`, `files/images`, `/attachments`).
    VaultRelative(String),
    /// Folder relative to the current document's directory (`./pics`).
    DocRelative(String),
    /// Same directory as the current document (`./`).
    SameFolder,
}

#[derive(Debug, Deserialize)]
struct ObsidianAppConfig {
    #[serde(rename = "attachmentFolderPath")]
    attachment_folder_path: Option<String>,
}

/// Normalize a `/`-separated directory path. Rejects parent traversal, drive
/// prefixes, control characters and `.obsidian` (read-only metadata).
fn normalize_relative_dir(raw: &str) -> Option<String> {
    let replaced = raw.replace('\\', "/");
    if replaced.chars().any(char::is_control) {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in replaced.split('/') {
        match part {
            "" | "." => continue,
            ".." => return None,
            name => {
                if name.contains(':') || name.eq_ignore_ascii_case(".obsidian") {
                    return None;
                }
                parts.push(name);
            }
        }
    }
    Some(parts.join("/"))
}

/// Parse `attachmentFolderPath` from `.obsidian/app.json`.
///
/// Obsidian semantics:
/// - `/` or a leading `/` → relative to the vault root;
/// - `./` or `.` → the document's own folder;
/// - `./<sub>` → a subfolder of the document's folder;
/// - any other name → relative to the vault root.
///
/// Missing/empty values, malformed JSON, parent traversal, drive paths and
/// `.obsidian` targets return `None`; callers fall back to Noteva's default
/// `<document folder>/assets/` without surfacing an error.
pub fn parse_attachment_folder_path(app_json: &str) -> Option<AttachmentFolderSetting> {
    let parsed: ObsidianAppConfig = serde_json::from_str(app_json).ok()?;
    let raw = parsed.attachment_folder_path?;
    parse_attachment_folder_path_value(&raw)
}

pub fn parse_attachment_folder_path_value(raw: &str) -> Option<AttachmentFolderSetting> {
    let value = raw.trim().replace('\\', "/");
    if value.is_empty() {
        return None;
    }
    if value == "/" {
        return Some(AttachmentFolderSetting::VaultRelative(String::new()));
    }
    if let Some(rest) = value.strip_prefix('/') {
        let normalized = normalize_relative_dir(rest)?;
        return Some(AttachmentFolderSetting::VaultRelative(normalized));
    }
    if value == "." || value == "./" {
        return Some(AttachmentFolderSetting::SameFolder);
    }
    if let Some(rest) = value.strip_prefix("./") {
        let normalized = normalize_relative_dir(rest)?;
        if normalized.is_empty() {
            return Some(AttachmentFolderSetting::SameFolder);
        }
        return Some(AttachmentFolderSetting::DocRelative(normalized));
    }
    let normalized = normalize_relative_dir(&value)?;
    if normalized.is_empty() {
        return None;
    }
    Some(AttachmentFolderSetting::VaultRelative(normalized))
}

/// Resolve the configured attachment directory relative to the vault root.
/// `doc_dir_from_vault` is the document's folder relative to the vault root
/// (`""` or `"."` for the vault root itself, `notes` for `<vault>/notes`).
/// Returns a `/`-joined path relative to the vault root, with `.` for the
/// vault root itself.
pub fn resolve_attachment_dir(
    doc_dir_from_vault: &str,
    setting: &AttachmentFolderSetting,
) -> String {
    let doc_dir = doc_dir_from_vault.trim_matches('/');
    let doc_dir = if doc_dir == "." { "" } else { doc_dir };
    match setting {
        AttachmentFolderSetting::VaultRelative(sub) => {
            if sub.is_empty() {
                ".".to_string()
            } else {
                sub.clone()
            }
        }
        AttachmentFolderSetting::SameFolder => {
            if doc_dir.is_empty() {
                ".".to_string()
            } else {
                doc_dir.to_string()
            }
        }
        AttachmentFolderSetting::DocRelative(sub) => join_rel(doc_dir, sub),
    }
}

fn join_rel(a: &str, b: &str) -> String {
    match (a.is_empty(), b.is_empty()) {
        (true, true) => ".".to_string(),
        (true, false) => b.to_string(),
        (false, true) => a.to_string(),
        (false, false) => format!("{a}/{b}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_obsidian_attachment_folder_values() {
        assert_eq!(
            parse_attachment_folder_path(r#"{"attachmentFolderPath":"attachments"}"#),
            Some(AttachmentFolderSetting::VaultRelative("attachments".into()))
        );
        assert_eq!(
            parse_attachment_folder_path(r#"{"attachmentFolderPath":"files/images"}"#),
            Some(AttachmentFolderSetting::VaultRelative("files/images".into()))
        );
        assert_eq!(
            parse_attachment_folder_path(r#"{"attachmentFolderPath":"/attachments"}"#),
            Some(AttachmentFolderSetting::VaultRelative("attachments".into()))
        );
        assert_eq!(
            parse_attachment_folder_path(r#"{"attachmentFolderPath":"/"}"#),
            Some(AttachmentFolderSetting::VaultRelative(String::new()))
        );
        assert_eq!(
            parse_attachment_folder_path(r#"{"attachmentFolderPath":"./"}"#),
            Some(AttachmentFolderSetting::SameFolder)
        );
        assert_eq!(
            parse_attachment_folder_path(r#"{"attachmentFolderPath":"."}"#),
            Some(AttachmentFolderSetting::SameFolder)
        );
        assert_eq!(
            parse_attachment_folder_path(r#"{"attachmentFolderPath":"./pics"}"#),
            Some(AttachmentFolderSetting::DocRelative("pics".into()))
        );
        assert_eq!(
            parse_attachment_folder_path(r#"{"attachmentFolderPath":".attachments"}"#),
            Some(AttachmentFolderSetting::VaultRelative(".attachments".into()))
        );
    }

    #[test]
    fn missing_malformed_and_escaping_values_fall_back() {
        for json in [
            "{}",
            r#"{"attachmentFolderPath":""}"#,
            r#"{"attachmentFolderPath":"   "}"#,
            r#"{"attachmentFolderPath":null}"#,
            r#"{"attachmentFolderPath":42}"#,
            "not json",
            r#"{"attachmentFolderPath":"../outside"}"#,
            r#"{"attachmentFolderPath":"./../outside"}"#,
            r#"{"attachmentFolderPath":"/../outside"}"#,
            r#"{"attachmentFolderPath":"C:/Users"}"#,
            r#"{"attachmentFolderPath":".obsidian"}"#,
            r#"{"attachmentFolderPath":"./pics/.obsidian"}"#,
            r#"{"attachmentFolderPath":"/a\u0007b"}"#,
        ] {
            assert_eq!(parse_attachment_folder_path(json), None, "json: {json}");
        }
    }

    #[test]
    fn resolves_attachment_dir_relative_to_vault_root() {
        let vault = AttachmentFolderSetting::VaultRelative("attachments".into());
        assert_eq!(resolve_attachment_dir(".", &vault), "attachments");
        assert_eq!(resolve_attachment_dir("notes", &vault), "attachments");

        let root = AttachmentFolderSetting::VaultRelative(String::new());
        assert_eq!(resolve_attachment_dir("notes", &root), ".");

        let same = AttachmentFolderSetting::SameFolder;
        assert_eq!(resolve_attachment_dir(".", &same), ".");
        assert_eq!(resolve_attachment_dir("notes", &same), "notes");

        let doc_relative = AttachmentFolderSetting::DocRelative("pics".into());
        assert_eq!(resolve_attachment_dir(".", &doc_relative), "pics");
        assert_eq!(resolve_attachment_dir("notes", &doc_relative), "notes/pics");
    }
}
