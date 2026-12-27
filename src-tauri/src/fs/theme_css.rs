//! Pure CSS theme normalization, hard-forbidden precheck, id validation and
//! AppData `themes/` file operations.
//!
//! No Tauri handle is used here: every function takes a directory path so the
//! rules can be unit-tested against temporary folders.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::fs::atomic::{modified_ms, sha256_hex, write_binary_atomic};
use crate::fs::trash::metadata_is_link;

/// Maximum raw byte size of a theme CSS file (64 KiB).
pub const MAX_THEME_BYTES: usize = 64 * 1024;
/// Maximum number of custom theme files that may be listed at once.
pub const MAX_THEME_FILES: usize = 100;

/// Reserved ids that must never be used as custom theme ids.
pub const RESERVED_THEME_IDS: &[&str] = &[
    "night", "light", "dark", "system", "default", "custom", "noteva",
];

const RESERVED_WINDOWS_DEVICE_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

const CODE_INVALID_TEXT: &str = "THEME_INVALID_TEXT";
const CODE_FORBIDDEN_REMOTE: &str = "THEME_FORBIDDEN_REMOTE";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomThemeFileInfo {
    pub id: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoredThemeFile {
    pub file_name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomThemeListing {
    pub themes: Vec<CustomThemeFileInfo>,
    pub ignored: Vec<IgnoredThemeFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomThemeSource {
    pub id: String,
    pub css: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

/// A file-level text problem found while normalizing or scanning CSS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeTextViolation {
    pub line: usize,
    pub construct: String,
}

/// A hit from the hard-forbidden CSS precheck.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThemeCssViolation {
    pub code: &'static str,
    pub line: usize,
    pub construct: String,
}

impl From<ThemeTextViolation> for ThemeCssViolation {
    fn from(value: ThemeTextViolation) -> Self {
        Self {
            code: CODE_INVALID_TEXT,
            line: value.line,
            construct: value.construct,
        }
    }
}

impl ThemeCssViolation {
    /// Chinese message used by `AppError::ThemeInvalidText` /
    /// `AppError::ThemeForbiddenRemote`, including the original line number and
    /// the matched construct name.
    pub fn message(&self) -> String {
        if self.code == CODE_INVALID_TEXT {
            if self.construct == "<" {
                return format!("自定义主题不允许包含 < 字符（第 {} 行）", self.line);
            }
            return format!(
                "主题文件包含不允许的控制字符或 < 字符（第 {} 行）",
                self.line
            );
        }
        match self.construct.as_str() {
            "@import" => format!("自定义主题不允许 @import（第 {} 行）", self.line),
            "url()" => format!(
                "自定义主题不允许 url() 资源引用（第 {} 行）；图片请使用文档自身资源，主题只改样式",
                self.line
            ),
            "expression()" | "javascript:" | "vbscript:" => format!(
                "自定义主题包含不允许的脚本表达式（第 {} 行，命中 {}）",
                self.line, self.construct
            ),
            "-moz-binding" | "behavior:" => format!(
                "自定义主题包含不允许的属性（第 {} 行，命中 {}）",
                self.line, self.construct
            ),
            other => format!("自定义主题不允许 {}（第 {} 行）", other, self.line),
        }
    }

    pub fn to_app_error(&self) -> AppError {
        if self.code == CODE_INVALID_TEXT {
            AppError::ThemeInvalidText(self.message())
        } else {
            AppError::ThemeForbiddenRemote(self.message())
        }
    }
}

/// Normalized scan text with a byte-index → original 1-based line map.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedCss {
    pub text: String,
    pub line_map: Vec<usize>,
}

impl NormalizedCss {
    /// Original 1-based line for a byte index in `text`.
    pub fn line_at(&self, byte_index: usize) -> usize {
        self.line_map.get(byte_index).copied().unwrap_or(1)
    }
}

fn is_css_whitespace(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\n' | '\r' | '\u{c}')
}

fn strip_bom(input: &str) -> &str {
    input.strip_prefix('\u{feff}').unwrap_or(input)
}

fn strip_comments(chars: &[(char, usize)]) -> Vec<(char, usize)> {
    let mut out = Vec::with_capacity(chars.len());
    let mut index = 0usize;
    let mut in_comment = false;
    let mut quote: Option<char> = None;
    while index < chars.len() {
        let (ch, ch_line) = chars[index];
        if in_comment {
            if ch == '*' && chars.get(index + 1).map(|(next, _)| *next) == Some('/') {
                in_comment = false;
                index += 2;
            } else {
                index += 1;
            }
            continue;
        }
        if let Some(active_quote) = quote {
            out.push((ch, ch_line));
            index += 1;
            if ch == '\\' {
                if let Some(&(escaped, escaped_line)) = chars.get(index) {
                    out.push((escaped, escaped_line));
                    index += 1;
                }
            } else if ch == active_quote {
                quote = None;
            }
            continue;
        }
        if ch == '/' && chars.get(index + 1).map(|(next, _)| *next) == Some('*') {
            in_comment = true;
            index += 2;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
        }
        out.push((ch, ch_line));
        index += 1;
    }
    out
}

fn decode_escapes(chars: &[(char, usize)]) -> Vec<(char, usize)> {
    let mut out = Vec::with_capacity(chars.len());
    let mut index = 0usize;
    while index < chars.len() {
        let (ch, ch_line) = chars[index];
        if ch != '\\' {
            out.push((ch, ch_line));
            index += 1;
            continue;
        }
        let Some(&(next, _)) = chars.get(index + 1) else {
            // A trailing backslash cannot form an escape or a forbidden token.
            index += 1;
            continue;
        };
        if next == '\n' || next == '\r' {
            index += 2;
            if next == '\r' && chars.get(index).map(|(c, _)| *c) == Some('\n') {
                index += 1;
            }
            continue;
        }
        if next.is_ascii_hexdigit() {
            let mut value: u32 = 0;
            let mut consumed = 0usize;
            let mut cursor = index + 1;
            while cursor < chars.len() && consumed < 6 {
                let current = chars[cursor].0;
                let Some(digit) = current.to_digit(16) else {
                    break;
                };
                value = value * 16 + digit;
                consumed += 1;
                cursor += 1;
            }
            if cursor < chars.len() && is_css_whitespace(chars[cursor].0) {
                let whitespace = chars[cursor].0;
                cursor += 1;
                if whitespace == '\r' && chars.get(cursor).map(|(c, _)| *c) == Some('\n') {
                    cursor += 1;
                }
            }
            let decoded = if value == 0 || value > 0x10_FFFF {
                '\u{fffd}'
            } else {
                char::from_u32(value).unwrap_or('\u{fffd}')
            };
            out.push((decoded, ch_line));
            index = cursor;
            continue;
        }
        out.push((next, ch_line));
        index += 2;
    }
    out
}

fn push_mapped(text: &mut String, line_map: &mut Vec<usize>, ch: char, line: usize) {
    let before = text.len();
    text.push(ch);
    let added = text.len() - before;
    for _ in 0..added {
        line_map.push(line);
    }
}

fn finalize_scan_text(chars: &[(char, usize)]) -> NormalizedCss {
    let mut text = String::new();
    let mut line_map = Vec::new();
    let mut pending_space: Option<usize> = None;
    for &(ch, ch_line) in chars {
        if is_css_whitespace(ch) {
            if pending_space.is_none() {
                pending_space = Some(ch_line);
            }
            continue;
        }
        if let Some(space_line) = pending_space.take() {
            push_mapped(&mut text, &mut line_map, ' ', space_line);
        }
        push_mapped(
            &mut text,
            &mut line_map,
            ch.to_ascii_lowercase(),
            ch_line,
        );
    }
    if let Some(space_line) = pending_space {
        push_mapped(&mut text, &mut line_map, ' ', space_line);
    }
    NormalizedCss { text, line_map }
}

/// PRD §5.5 steps 1–4: strip BOM, reject control characters (except `\t`, `\n`,
/// `\r`), remove comments quote-aware, decode CSS escapes, lowercase ASCII and
/// collapse whitespace runs. Keeps an original-line map for each output byte.
pub fn normalize_for_scan(input: &str) -> Result<NormalizedCss, ThemeTextViolation> {
    let source = strip_bom(input);
    let mut chars: Vec<(char, usize)> = Vec::with_capacity(source.len());
    let mut line = 1usize;
    for ch in source.chars() {
        if ch == '\0' || (ch.is_control() && !matches!(ch, '\t' | '\n' | '\r')) {
            let construct = if ch == '\0' {
                "NUL".to_string()
            } else {
                format!("U+{:04X}", ch as u32)
            };
            return Err(ThemeTextViolation { line, construct });
        }
        chars.push((ch, line));
        if ch == '\n' {
            line += 1;
        }
    }
    let without_comments = strip_comments(&chars);
    let decoded = decode_escapes(&without_comments);
    Ok(finalize_scan_text(&decoded))
}

#[derive(Debug, Clone, Copy)]
enum Pattern {
    AtImport,
    KeywordThen {
        keyword: &'static str,
        follower: char,
    },
    Literal(&'static str),
}

/// Hard-forbidden constructs from PRD §5.5. Order is the tie-break when two
/// constructs start at the same byte; the earliest match still wins.
const PATTERNS: &[(&str, Pattern)] = &[
    ("@import", Pattern::AtImport),
    (
        "url()",
        Pattern::KeywordThen {
            keyword: "url",
            follower: '(',
        },
    ),
    (
        "image-set()",
        Pattern::KeywordThen {
            keyword: "image-set",
            follower: '(',
        },
    ),
    (
        "-webkit-image-set()",
        Pattern::KeywordThen {
            keyword: "-webkit-image-set",
            follower: '(',
        },
    ),
    (
        "cross-fade()",
        Pattern::KeywordThen {
            keyword: "cross-fade",
            follower: '(',
        },
    ),
    (
        "src()",
        Pattern::KeywordThen {
            keyword: "src",
            follower: '(',
        },
    ),
    (
        "expression()",
        Pattern::KeywordThen {
            keyword: "expression",
            follower: '(',
        },
    ),
    ("javascript:", Pattern::Literal("javascript:")),
    ("vbscript:", Pattern::Literal("vbscript:")),
    ("-moz-binding", Pattern::Literal("-moz-binding")),
    (
        "behavior:",
        Pattern::KeywordThen {
            keyword: "behavior",
            follower: ':',
        },
    ),
    ("<", Pattern::Literal("<")),
];

fn find_pattern(text: &str, pattern: Pattern) -> Option<usize> {
    match pattern {
        Pattern::AtImport => {
            for (index, _) in text.match_indices('@') {
                let rest = text[index + 1..].trim_start_matches(' ');
                if rest.starts_with("import") {
                    return Some(index);
                }
            }
            None
        }
        Pattern::KeywordThen { keyword, follower } => {
            for (index, _) in text.match_indices(keyword) {
                let rest = text[index + keyword.len()..].trim_start_matches(' ');
                if rest.starts_with(follower) {
                    return Some(index);
                }
            }
            None
        }
        Pattern::Literal(literal) => text.find(literal),
    }
}

/// Hard-forbidden precheck on normalized CSS (PRD §5.5 step 5). Rejects the
/// whole file on the first (earliest-offset) match.
pub fn precheck(css: &str) -> Result<(), ThemeCssViolation> {
    let normalized = normalize_for_scan(css).map_err(ThemeCssViolation::from)?;
    let mut best: Option<(usize, &'static str, &'static str)> = None;
    for &(construct, pattern) in PATTERNS {
        let Some(index) = find_pattern(&normalized.text, pattern) else {
            continue;
        };
        if best.map(|(best_index, _, _)| index < best_index).unwrap_or(true) {
            let code = if construct == "<" {
                CODE_INVALID_TEXT
            } else {
                CODE_FORBIDDEN_REMOTE
            };
            best = Some((index, code, construct));
        }
    }
    match best {
        Some((index, code, construct)) => Err(ThemeCssViolation {
            code,
            line: normalized.line_at(index),
            construct: construct.to_string(),
        }),
        None => Ok(()),
    }
}

fn is_reserved_theme_id(id: &str) -> bool {
    RESERVED_THEME_IDS.contains(&id)
}

fn is_windows_device_name(id: &str) -> bool {
    RESERVED_WINDOWS_DEVICE_NAMES.contains(&id)
}

fn has_valid_theme_id_shape(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// Validate a custom theme id per PRD §3.3.
pub fn validate_theme_id(id: &str) -> Result<(), AppError> {
    if !has_valid_theme_id_shape(id) || is_reserved_theme_id(id) || is_windows_device_name(id) {
        return Err(AppError::ThemeInvalidId);
    }
    Ok(())
}

/// Resolve `<themes_dir>/<id>.css` after validating the id. When `themes_dir`
/// exists, its canonical form is used to assert the target's parent is that
/// canonical directory; otherwise `THEME_UNSAFE_PATH` is returned.
pub fn theme_file_path(themes_dir: &Path, id: &str) -> Result<PathBuf, AppError> {
    validate_theme_id(id)?;
    let file_name = format!("{id}.css");
    let candidate = themes_dir.join(&file_name);
    match fs::canonicalize(themes_dir) {
        Ok(canonical_root) => {
            if !canonical_root.is_dir() {
                return Err(AppError::ThemeUnsafePath);
            }
            let parent = candidate.parent().ok_or(AppError::ThemeUnsafePath)?;
            let canonical_parent =
                fs::canonicalize(parent).map_err(|_| AppError::ThemeUnsafePath)?;
            if canonical_parent != canonical_root {
                return Err(AppError::ThemeUnsafePath);
            }
            Ok(canonical_root.join(file_name))
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(candidate),
        Err(_) => Err(AppError::ThemeUnsafePath),
    }
}

/// Filename classification for `themes/`: `.css` extension is matched
/// case-insensitively, but accepted file names must be all-lowercase ASCII.
fn theme_id_from_file_name(file_name: &str) -> Result<String, &'static str> {
    if !file_name.to_ascii_lowercase().ends_with(".css") {
        return Err("不是 .css 文件");
    }
    if file_name.bytes().any(|byte| byte.is_ascii_uppercase()) {
        return Err("文件名需为小写 ASCII");
    }
    let stem = &file_name[..file_name.len() - 4];
    if is_reserved_theme_id(stem) {
        return Err("保留名称");
    }
    if is_windows_device_name(stem) {
        return Err("Windows 保留设备名");
    }
    if !has_valid_theme_id_shape(stem) {
        return Err("文件名不符合规则");
    }
    Ok(stem.to_string())
}

fn read_file_meta(path: &Path) -> Result<fs::Metadata, AppError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(meta),
        Err(err) if err.kind() == ErrorKind::NotFound => Err(AppError::ThemeNotFound),
        Err(err) => Err(AppError::Io(err)),
    }
}

fn ensure_regular_non_link(meta: &fs::Metadata) -> Result<(), AppError> {
    if metadata_is_link(meta) || meta.is_dir() || !meta.is_file() {
        return Err(AppError::ThemeUnsafePath);
    }
    Ok(())
}

/// Scan `<AppData>/themes/` without returning CSS content.
pub fn list_themes_in(dir: &Path) -> Result<CustomThemeListing, AppError> {
    let read_dir = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(CustomThemeListing::default());
        }
        Err(err) => return Err(AppError::Io(err)),
    };
    let mut entries = Vec::new();
    for item in read_dir {
        entries.push(item?);
    }
    entries.sort_by_key(|entry| entry.file_name().to_string_lossy().into_owned());

    let mut themes: Vec<CustomThemeFileInfo> = Vec::new();
    let mut ignored = Vec::new();
    for entry in entries {
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(err) => {
                ignored.push(IgnoredThemeFile {
                    file_name,
                    reason: format!("读取失败：{err}"),
                });
                continue;
            }
        };
        if metadata_is_link(&meta) {
            ignored.push(IgnoredThemeFile {
                file_name,
                reason: "符号链接不支持".to_string(),
            });
            continue;
        }
        if meta.is_dir() {
            ignored.push(IgnoredThemeFile {
                file_name,
                reason: "目录不支持".to_string(),
            });
            continue;
        }
        if !meta.is_file() {
            ignored.push(IgnoredThemeFile {
                file_name,
                reason: "不是普通文件".to_string(),
            });
            continue;
        }
        let id = match theme_id_from_file_name(&file_name) {
            Ok(id) => id,
            Err(reason) => {
                ignored.push(IgnoredThemeFile {
                    file_name,
                    reason: reason.to_string(),
                });
                continue;
            }
        };
        if themes.len() >= MAX_THEME_FILES {
            ignored.push(IgnoredThemeFile {
                file_name,
                reason: "超过数量上限（最多 100 个）".to_string(),
            });
            continue;
        }
        if meta.len() > MAX_THEME_BYTES as u64 {
            ignored.push(IgnoredThemeFile {
                file_name,
                reason: "文件过大，未加载".to_string(),
            });
            continue;
        }
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) => {
                ignored.push(IgnoredThemeFile {
                    file_name,
                    reason: format!("读取失败：{err}"),
                });
                continue;
            }
        };
        if bytes.len() > MAX_THEME_BYTES {
            ignored.push(IgnoredThemeFile {
                file_name,
                reason: "文件过大，未加载".to_string(),
            });
            continue;
        }
        if std::str::from_utf8(&bytes).is_err() {
            ignored.push(IgnoredThemeFile {
                file_name,
                reason: "编码不是 UTF-8，未加载".to_string(),
            });
            continue;
        }
        themes.push(CustomThemeFileInfo {
            id,
            file_name,
            size_bytes: bytes.len() as u64,
            modified_ms: modified_ms(&meta),
            sha256: sha256_hex(&bytes),
        });
    }
    themes.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(CustomThemeListing { themes, ignored })
}

/// Read one theme file for the frontend parser. No precheck is performed here
/// (PRD §5.5): existing files may be read so the UI can show their summary.
pub fn read_theme_in(dir: &Path, id: &str) -> Result<CustomThemeSource, AppError> {
    let target = theme_file_path(dir, id)?;
    let meta = read_file_meta(&target)?;
    ensure_regular_non_link(&meta)?;
    if meta.len() > MAX_THEME_BYTES as u64 {
        return Err(AppError::ThemeTooLarge);
    }
    let bytes = fs::read(&target)?;
    if bytes.len() > MAX_THEME_BYTES {
        return Err(AppError::ThemeTooLarge);
    }
    let sha256 = sha256_hex(&bytes);
    let size_bytes = bytes.len() as u64;
    let modified_ms = modified_ms(&meta);
    let text = String::from_utf8(bytes).map_err(|_| AppError::ThemeInvalidEncoding)?;
    let css = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
    Ok(CustomThemeSource {
        id: id.to_string(),
        css,
        sha256,
        size_bytes,
        modified_ms,
    })
}

/// Validate + precheck, then atomically write raw UTF-8 bytes (preserving the
/// user's original EOL) into `<themes_dir>/<id>.css`.
pub fn save_theme_in(dir: &Path, id: &str, css: &str) -> Result<CustomThemeFileInfo, AppError> {
    validate_theme_id(id)?;
    let bytes = css.as_bytes();
    if bytes.len() > MAX_THEME_BYTES {
        return Err(AppError::ThemeTooLarge);
    }
    if let Err(violation) = precheck(css) {
        return Err(violation.to_app_error());
    }
    fs::create_dir_all(dir)?;
    let target = theme_file_path(dir, id)?;
    match fs::symlink_metadata(&target) {
        Ok(meta) => ensure_regular_non_link(&meta)?,
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(AppError::Io(err)),
    }
    write_binary_atomic(&target, bytes)?;
    let modified_ms = fs::metadata(&target)
        .map(|meta| modified_ms(&meta))
        .unwrap_or(0);
    Ok(CustomThemeFileInfo {
        id: id.to_string(),
        file_name: format!("{id}.css"),
        size_bytes: bytes.len() as u64,
        modified_ms,
        sha256: sha256_hex(bytes),
    })
}

/// Delete one regular theme file without following symbolic links.
pub fn delete_theme_in(dir: &Path, id: &str) -> Result<(), AppError> {
    let target = theme_file_path(dir, id)?;
    let meta = read_file_meta(&target)?;
    ensure_regular_non_link(&meta)?;
    fs::remove_file(&target)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "noteva-theme-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cleanup(dir: &Path) {
        let _ = fs::remove_dir_all(dir);
    }

    fn assert_invalid_id(id: &str) {
        assert!(
            matches!(validate_theme_id(id), Err(AppError::ThemeInvalidId)),
            "expected THEME_INVALID_ID for {id:?}"
        );
    }

    #[test]
    fn normalize_strips_bom_and_maps_original_lines() {
        let normalized = normalize_for_scan("\u{feff}@import \"x.css\";").unwrap();
        assert_eq!(normalized.text, "@import \"x.css\";");
        assert_eq!(normalized.line_at(0), 1);

        let multiline = normalize_for_scan("h1 {}\n</style>").unwrap();
        let less_than = multiline.text.find('<').unwrap();
        assert_eq!(multiline.line_at(less_than), 2);

        let with_comment = normalize_for_scan("/* line 1\nline 2 */\nh1\n</style>").unwrap();
        let less_than = with_comment.text.find('<').unwrap();
        assert_eq!(with_comment.line_at(less_than), 4);
    }

    #[test]
    fn normalize_preserves_comment_markers_inside_strings() {
        let css = "h1 { content: \"/*\"; color: red; }";
        let normalized = normalize_for_scan(css).unwrap();
        assert_eq!(normalized.text, css);

        let escaped_quote = "a { content: \"x\\\"/*\"; color: red; }";
        let normalized = normalize_for_scan(escaped_quote).unwrap();
        assert!(normalized.text.contains("/*"));
        assert_eq!(precheck(escaped_quote), Ok(()));

        let single_quoted = "a { content: '/*'; }";
        assert_eq!(
            normalize_for_scan(single_quoted).unwrap().text,
            single_quoted
        );
    }

    #[test]
    fn normalize_removes_comments_and_unclosed_comment_to_eof() {
        assert_eq!(
            normalize_for_scan("ur/**/l(x)").unwrap().text,
            "url(x)"
        );
        assert_eq!(
            normalize_for_scan("h1 { color: red; } /* open @import \"x.css\";").unwrap().text,
            "h1 { color: red; } "
        );
    }

    #[test]
    fn normalize_decodes_css_escapes_and_line_continuations() {
        assert_eq!(
            normalize_for_scan("@\\69 mport \"x.css\";").unwrap().text,
            "@import \"x.css\";"
        );
        assert_eq!(
            normalize_for_scan("@\\000069mport \"x.css\";").unwrap().text,
            "@import \"x.css\";"
        );
        assert_eq!(
            normalize_for_scan("\\75 rl(x)").unwrap().text,
            "url(x)"
        );
        assert_eq!(
            normalize_for_scan("\\000075rl(x)").unwrap().text,
            "url(x)"
        );
        assert_eq!(
            normalize_for_scan("u\\72 l(x)").unwrap().text,
            "url(x)"
        );
        assert_eq!(normalize_for_scan("a\\\nb").unwrap().text, "ab");
        assert_eq!(normalize_for_scan("a\\\r\nb").unwrap().text, "ab");
        assert_eq!(normalize_for_scan("a\\\\b").unwrap().text, "a\\b");
    }

    #[test]
    fn normalize_collapses_whitespace_and_lowercases() {
        let normalized = normalize_for_scan("A \t\n\r  B").unwrap();
        assert_eq!(normalized.text, "a b");
        assert_eq!(normalized.line_at(0), 1);
        assert_eq!(normalized.line_at(2), 2);
    }

    #[test]
    fn precheck_rejects_control_characters_and_keeps_line() {
        let nul_line1 = precheck("h1 { color: red; }\u{0}").unwrap_err();
        assert_eq!(nul_line1.code, "THEME_INVALID_TEXT");
        assert_eq!(nul_line1.line, 1);

        let bel_line2 = precheck("h1 { color: red; }\n\u{7}").unwrap_err();
        assert_eq!(bel_line2.code, "THEME_INVALID_TEXT");
        assert_eq!(bel_line2.line, 2);

        assert_eq!(precheck("h1 {\tcolor: red;\r\n}\n").unwrap(), ());
        let normalized = normalize_for_scan("\u{feff}h1\n").unwrap();
        assert_eq!(normalized.text, "h1 ");
    }

    #[test]
    fn shared_reject_fixtures_fail_precheck() {
        // Shared fixture list H-01..H-32 (same text as frontend theme.test.ts).
        // (label, css, code, line, construct)
        let cases: Vec<(&str, &str, &str, usize, Option<&str>)> = vec![
            ("H-01", "@import \"x.css\";", "THEME_FORBIDDEN_REMOTE", 1, Some("@import")),
            ("H-02", "@IMPORT \"x.css\";", "THEME_FORBIDDEN_REMOTE", 1, Some("@import")),
            ("H-03", "@\\69 mport \"x.css\";", "THEME_FORBIDDEN_REMOTE", 1, Some("@import")),
            ("H-04", "@\\000069mport \"x.css\";", "THEME_FORBIDDEN_REMOTE", 1, Some("@import")),
            ("H-05", "h1 { background: url(http://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-06", "h1 { background: URL(https://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-07", "h1 { background: \\75 rl(https://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-08", "h1 { background: \\000075rl(https://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-09", "h1 { background: u\\72 l(https://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-10", "h1 { background: ur/**/l(https://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-11", "h1 { background: url (http://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-12", "h1 { background: url\n(http://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-13", "h1 { background: ur\\\nl(http://example.com/a.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-14", "h1 { background: url(data:image/png;base64,AAAA); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-15", "h1 { background: url(file:///C:/x.png); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-16", "h1 { background: url(#frag); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-17", "h1 { background: image-set(\"https://example.com/x.png\" 1x); }", "THEME_FORBIDDEN_REMOTE", 1, Some("image-set()")),
            ("H-18", "h1 { background: -webkit-image-set(\"https://example.com/x.png\" 1x); }", "THEME_FORBIDDEN_REMOTE", 1, Some("-webkit-image-set()")),
            ("H-19", "h1 { background: cross-fade(a, b); }", "THEME_FORBIDDEN_REMOTE", 1, Some("cross-fade()")),
            ("H-20", "h1 { x: src(foo); }", "THEME_FORBIDDEN_REMOTE", 1, Some("src()")),
            ("H-21", "h1 { width: expression(alert(1)); }", "THEME_FORBIDDEN_REMOTE", 1, Some("expression()")),
            ("H-22", "h1 { x: javascript:alert(1); }", "THEME_FORBIDDEN_REMOTE", 1, Some("javascript:")),
            ("H-23", "h1 { x: vbscript:msgbox(1); }", "THEME_FORBIDDEN_REMOTE", 1, Some("vbscript:")),
            ("H-24", "a { behavior: x; }", "THEME_FORBIDDEN_REMOTE", 1, Some("behavior:")),
            ("H-25", "a { -moz-binding: x; }", "THEME_FORBIDDEN_REMOTE", 1, Some("-moz-binding")),
            ("H-26", "@font-face { font-family: x; src: url(https://example.com/f.woff2); }", "THEME_FORBIDDEN_REMOTE", 1, Some("url()")),
            ("H-27", "h1 { color: red; }\n</style>", "THEME_INVALID_TEXT", 2, Some("<")),
            ("H-28", "<!-- x -->", "THEME_INVALID_TEXT", 1, Some("<")),
            ("H-29", "h1 { x: <sCrIpT>; }", "THEME_INVALID_TEXT", 1, Some("<")),
            ("H-30", "h1 { color: red; }\n\u{0}", "THEME_INVALID_TEXT", 2, None),
            ("H-31", "h1 { color: red; }\n\u{7}", "THEME_INVALID_TEXT", 2, None),
            ("H-32", "/* noteva-theme name: x */\nh1 { color: red; }\n</style>", "THEME_INVALID_TEXT", 3, Some("<")),
        ];
        for (label, css, code, line, construct) in cases {
            let violation = precheck(css)
                .expect_err(&format!("{label}: expected rejection"));
            assert_eq!(violation.code, code, "{label}: code");
            assert_eq!(violation.line, line, "{label}: line");
            if let Some(expected) = construct {
                assert_eq!(violation.construct, expected, "{label}: construct");
            } else {
                assert!(!violation.construct.is_empty(), "{label}: construct present");
            }
            let message = violation.message();
            assert!(
                message.contains(&format!("第 {line} 行")),
                "{label}: message {message:?} missing line"
            );
            println!("{label}: {} (第 {line} 行) {}", violation.code, violation.construct);
        }
    }

    #[test]
    fn shared_allow_fixtures_pass_precheck() {
        // Shared fixture list P-01..P-11 (same text as frontend theme.test.ts).
        let cases: Vec<(&str, &str)> = vec![
            ("P-01", ":root { --bg-canvas: #ffffff; --accent: rgb(37, 99, 235); }"),
            ("P-02", "h1 { color: var(--text-primary); }"),
            ("P-03", ":root[data-color-scheme=\"dark\"] { --bg-canvas: #1c1c1e; --text-primary: #f5f5f4; }"),
            ("P-04", "@media (prefers-color-scheme: dark) { h1 { color: #ffffff; } }"),
            ("P-05", "@font-face { font-family: x; src: local(x); }"),
            ("P-06", "/* < */ h1 { color: #ffffff; }"),
            ("P-07", "/* noteva-theme name: 夹具主题 */\n:root { --accent: #2563eb; }"),
            ("P-08", "h1 { color: color-mix(in srgb, #ffffff 50%, #000000); }"),
            ("P-09", "@charset \"utf-8\";\n:root { --accent: #2563eb; }"),
            ("P-10", ""),
            ("P-11", "/* only comment */"),
        ];
        for (label, css) in cases {
            let result = precheck(css);
            assert!(result.is_ok(), "{label}: expected Ok, got {result:?}");
            println!("{label}: Ok");
        }
    }

    #[test]
    fn validate_theme_id_matrix() {
        let valid = [
            "a",
            "0",
            "paper",
            "con-a",
            "console",
            "a-",
            "a1-b2",
            "x-9",
            &"a".repeat(32),
        ];
        for id in valid {
            assert!(
                validate_theme_id(id).is_ok(),
                "expected valid theme id: {id:?}"
            );
        }

        let mut invalid: Vec<String> = vec![
            String::new(),
            "-a".into(),
            "a".repeat(33),
            "A".into(),
            "Paper".into(),
            "a_b".into(),
            "a b".into(),
            "a.b".into(),
            ".".into(),
            "..".into(),
            "../x".into(),
            "a/b".into(),
            "a\\b".into(),
            "a:b".into(),
            "é".into(),
            "主题".into(),
            "a\nb".into(),
        ];
        for reserved in RESERVED_THEME_IDS {
            invalid.push((*reserved).to_string());
        }
        for device in RESERVED_WINDOWS_DEVICE_NAMES {
            invalid.push((*device).to_string());
        }
        for id in &invalid {
            assert_invalid_id(id);
        }
        assert!(validate_theme_id(&"a".repeat(32)).is_ok());
        assert_invalid_id(&"a".repeat(33));
    }

    #[test]
    fn theme_file_path_checks_containment_and_directory_type() {
        let root = temp_dir("path");
        let missing_themes = root.join("themes");
        assert_eq!(
            theme_file_path(&missing_themes, "sunset").unwrap(),
            missing_themes.join("sunset.css")
        );

        fs::create_dir_all(&missing_themes).unwrap();
        let resolved = theme_file_path(&missing_themes, "sunset").unwrap();
        let canonical_root = fs::canonicalize(&missing_themes).unwrap();
        assert_eq!(resolved, canonical_root.join("sunset.css"));
        assert_eq!(resolved.parent(), Some(canonical_root.as_path()));

        for bad in ["../escape", "a/b", "Bad", "night"] {
            assert!(matches!(
                theme_file_path(&missing_themes, bad),
                Err(AppError::ThemeInvalidId)
            ));
        }

        let not_a_dir = root.join("not-a-dir");
        fs::write(&not_a_dir, b"file").unwrap();
        assert!(matches!(
            theme_file_path(&not_a_dir, "sunset"),
            Err(AppError::ThemeUnsafePath)
        ));
        cleanup(&root);
    }

    #[test]
    fn list_themes_in_missing_dir_is_empty_and_does_not_create_dir() {
        let root = temp_dir("list-missing");
        let themes = root.join("themes");
        let listing = list_themes_in(&themes).unwrap();
        assert_eq!(listing, CustomThemeListing::default());
        assert!(!themes.exists());
        cleanup(&root);
    }

    #[test]
    fn list_themes_in_reports_valid_and_ignored_files() {
        let root = temp_dir("list");
        let themes = root.join("themes");
        fs::create_dir_all(&themes).unwrap();

        fs::write(themes.join("zeta.css"), b"h1 { color: #fff; }").unwrap();
        fs::write(themes.join("alpha.css"), b":root { --a: 1; }").unwrap();
        fs::write(themes.join("Paper.css"), b"h1 { color: red; }").unwrap();
        fs::write(themes.join("night.css"), b"h1 { color: red; }").unwrap();
        fs::write(themes.join("con.css"), b"h1 { color: red; }").unwrap();
        fs::write(themes.join("custom.css"), b"h1 { color: red; }").unwrap();
        fs::write(themes.join("notes.txt"), b"not css").unwrap();
        fs::write(themes.join("bad name.css"), b"bad name").unwrap();
        fs::write(themes.join("broken.css"), [0xffu8, 0xfe]).unwrap();
        fs::write(themes.join("big.css"), vec![b'a'; MAX_THEME_BYTES + 1]).unwrap();
        fs::create_dir(themes.join("folder.css")).unwrap();

        let mut expected_ignored = vec![
            ("Paper.css".to_string(), "文件名需为小写 ASCII".to_string()),
            ("bad name.css".to_string(), "文件名不符合规则".to_string()),
            ("big.css".to_string(), "文件过大，未加载".to_string()),
            ("broken.css".to_string(), "编码不是 UTF-8，未加载".to_string()),
            ("con.css".to_string(), "Windows 保留设备名".to_string()),
            ("custom.css".to_string(), "保留名称".to_string()),
            ("folder.css".to_string(), "目录不支持".to_string()),
            ("night.css".to_string(), "保留名称".to_string()),
            ("notes.txt".to_string(), "不是 .css 文件".to_string()),
        ];

        // Symbolic link creation can require a privilege on Windows; skip only
        // that assertion when the OS refuses to create the link.
        let link_target = themes.join("alpha.css");
        let link_path = themes.join("link.css");
        match create_file_symlink(&link_target, &link_path) {
            Ok(()) => expected_ignored.push((
                "link.css".to_string(),
                "符号链接不支持".to_string(),
            )),
            Err(_) => eprintln!("skip symlink listing assertion: cannot create symlink"),
        }

        let listing = list_themes_in(&themes).unwrap();
        let ids: Vec<&str> = listing.themes.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, vec!["alpha", "zeta"]);
        let alpha = &listing.themes[0];
        assert_eq!(alpha.file_name, "alpha.css");
        assert_eq!(alpha.size_bytes, b":root { --a: 1; }".len() as u64);
        assert_eq!(alpha.sha256, sha256_hex(b":root { --a: 1; }"));
        assert!(alpha.modified_ms > 0);
        let zeta = &listing.themes[1];
        assert_eq!(zeta.file_name, "zeta.css");
        assert_eq!(zeta.sha256, sha256_hex(b"h1 { color: #fff; }"));

        expected_ignored.sort_by(|a, b| a.0.cmp(&b.0));
        let mut actual: Vec<(String, String)> = listing
            .ignored
            .iter()
            .map(|item| (item.file_name.clone(), item.reason.clone()))
            .collect();
        actual.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(actual, expected_ignored);
        cleanup(&root);
    }

    fn create_file_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, link)
        }
        #[cfg(not(windows))]
        {
            std::os::unix::fs::symlink(target, link)
        }
    }

    #[test]
    fn list_themes_in_caps_at_100_valid_files() {
        let root = temp_dir("list-cap");
        let themes = root.join("themes");
        fs::create_dir_all(&themes).unwrap();
        for index in 0..101 {
            let name = format!("a{index:03}.css");
            fs::write(themes.join(&name), format!("h1 {{ color: #{index:03x}; }}")).unwrap();
        }
        let listing = list_themes_in(&themes).unwrap();
        assert_eq!(listing.themes.len(), MAX_THEME_FILES);
        assert_eq!(listing.themes.first().unwrap().id, "a000");
        assert_eq!(listing.themes.last().unwrap().id, "a099");
        assert_eq!(listing.ignored.len(), 1);
        assert_eq!(listing.ignored[0].file_name, "a100.css");
        assert_eq!(
            listing.ignored[0].reason,
            "超过数量上限（最多 100 个）"
        );
        cleanup(&root);
    }

    #[test]
    fn theme_file_name_classification() {
        assert_eq!(theme_id_from_file_name("foo.css"), Ok("foo".to_string()));
        assert_eq!(theme_id_from_file_name("con-a.css"), Ok("con-a".to_string()));
        assert_eq!(
            theme_id_from_file_name("Paper.css"),
            Err("文件名需为小写 ASCII")
        );
        assert_eq!(
            theme_id_from_file_name("foo.CSS"),
            Err("文件名需为小写 ASCII")
        );
        assert_eq!(theme_id_from_file_name("night.css"), Err("保留名称"));
        assert_eq!(
            theme_id_from_file_name("con.css"),
            Err("Windows 保留设备名")
        );
        assert_eq!(theme_id_from_file_name("notes.txt"), Err("不是 .css 文件"));
        assert_eq!(theme_id_from_file_name("a b.css"), Err("文件名不符合规则"));
        assert_eq!(theme_id_from_file_name(".css"), Err("文件名不符合规则"));
        assert_eq!(theme_id_from_file_name("foo.css.css"), Err("文件名不符合规则"));
    }

    #[test]
    fn read_theme_in_returns_source_hash_size_and_strips_bom() {
        let root = temp_dir("read");
        let themes = root.join("themes");
        fs::create_dir_all(&themes).unwrap();
        let raw = "\u{feff}:root { --a: #fff; }\r\n";
        fs::write(themes.join("sample.css"), raw.as_bytes()).unwrap();

        let source = read_theme_in(&themes, "sample").unwrap();
        assert_eq!(source.id, "sample");
        assert_eq!(source.css, ":root { --a: #fff; }\r\n");
        assert_eq!(source.size_bytes, raw.len() as u64);
        assert_eq!(source.sha256, sha256_hex(raw.as_bytes()));
        assert!(source.modified_ms > 0);

        assert!(matches!(
            read_theme_in(&themes, "missing"),
            Err(AppError::ThemeNotFound)
        ));
        assert!(matches!(
            read_theme_in(&themes, "Bad"),
            Err(AppError::ThemeInvalidId)
        ));
        cleanup(&root);
    }

    #[test]
    fn read_theme_in_enforces_size_encoding_and_file_type() {
        let root = temp_dir("read-limits");
        let themes = root.join("themes");
        fs::create_dir_all(&themes).unwrap();

        fs::write(themes.join("exact.css"), vec![b'a'; MAX_THEME_BYTES]).unwrap();
        let source = read_theme_in(&themes, "exact").unwrap();
        assert_eq!(source.size_bytes, MAX_THEME_BYTES as u64);
        assert_eq!(source.css.len(), MAX_THEME_BYTES);

        fs::write(
            themes.join("over.css"),
            vec![b'a'; MAX_THEME_BYTES + 1],
        )
        .unwrap();
        assert!(matches!(
            read_theme_in(&themes, "over"),
            Err(AppError::ThemeTooLarge)
        ));

        fs::write(themes.join("binary.css"), [0xffu8, 0xfe, 0xfd]).unwrap();
        assert!(matches!(
            read_theme_in(&themes, "binary"),
            Err(AppError::ThemeInvalidEncoding)
        ));

        fs::create_dir(themes.join("folder.css")).unwrap();
        assert!(matches!(
            read_theme_in(&themes, "folder"),
            Err(AppError::ThemeUnsafePath)
        ));

        let target = themes.join("target.css");
        fs::write(&target, b"h1 { color: red; }").unwrap();
        let link = themes.join("link.css");
        match create_file_symlink(&target, &link) {
            Ok(()) => {
                assert!(matches!(
                    read_theme_in(&themes, "link"),
                    Err(AppError::ThemeUnsafePath)
                ));
            }
            Err(_) => eprintln!("skip read symlink assertion: cannot create symlink"),
        }
        cleanup(&root);
    }

    #[test]
    fn save_theme_in_round_trips_overwrites_and_preserves_eol() {
        let root = temp_dir("save");
        let themes = root.join("themes");
        let css = "h1 { color: #fff; }\r\nh2 { color: #000; }\n";
        let info = save_theme_in(&themes, "sunset", css).unwrap();
        assert_eq!(info.id, "sunset");
        assert_eq!(info.file_name, "sunset.css");
        assert_eq!(info.size_bytes, css.len() as u64);
        assert_eq!(info.sha256, sha256_hex(css.as_bytes()));
        assert!(info.modified_ms > 0);
        assert_eq!(fs::read(themes.join("sunset.css")).unwrap(), css.as_bytes());

        let source = read_theme_in(&themes, "sunset").unwrap();
        assert_eq!(source.css, css);
        assert_eq!(source.sha256, info.sha256);

        let updated = "h1 { color: #123; }\r\n";
        let second = save_theme_in(&themes, "sunset", updated).unwrap();
        assert_eq!(second.sha256, sha256_hex(updated.as_bytes()));
        assert_eq!(fs::read(themes.join("sunset.css")).unwrap(), updated.as_bytes());
        assert_eq!(read_theme_in(&themes, "sunset").unwrap().css, updated);

        let names: Vec<String> = fs::read_dir(&themes)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["sunset.css".to_string()]);
        cleanup(&root);
    }

    #[test]
    fn save_theme_in_enforces_size_limit_and_treats_independent_limits() {
        let root = temp_dir("save-size");
        let themes = root.join("themes");
        let exact = "a".repeat(MAX_THEME_BYTES);
        assert_eq!(
            save_theme_in(&themes, "exact", &exact).unwrap().size_bytes,
            MAX_THEME_BYTES as u64
        );
        let over = "a".repeat(MAX_THEME_BYTES + 1);
        assert!(matches!(
            save_theme_in(&themes, "over", &over),
            Err(AppError::ThemeTooLarge)
        ));
        assert!(!themes.join("over.css").exists());
        cleanup(&root);
    }

    #[test]
    fn save_theme_in_rejects_forbidden_css_without_touching_old_file() {
        let root = temp_dir("save-reject");
        let themes = root.join("themes");
        let good = "h1 { color: #fff; }";
        save_theme_in(&themes, "sunset", good).unwrap();

        let forbidden = save_theme_in(&themes, "sunset", "@import \"x.css\";").unwrap_err();
        match forbidden {
            AppError::ThemeForbiddenRemote(message) => {
                assert!(message.contains("@import"));
                assert!(message.contains("第 1 行"));
            }
            other => panic!("unexpected error: {other:?}"),
        }
        assert_eq!(fs::read(themes.join("sunset.css")).unwrap(), good.as_bytes());

        let invalid_text = save_theme_in(&themes, "sunset", "h1 { color: red; }\n</style>")
            .unwrap_err();
        match invalid_text {
            AppError::ThemeInvalidText(message) => {
                assert!(message.contains('<'));
                assert!(message.contains("第 2 行"));
            }
            other => panic!("unexpected error: {other:?}"),
        }
        assert_eq!(fs::read(themes.join("sunset.css")).unwrap(), good.as_bytes());

        let control = save_theme_in(&themes, "sunset", "h1 { color: red; }\n\u{0}").unwrap_err();
        assert!(matches!(control, AppError::ThemeInvalidText(_)));
        assert_eq!(fs::read(themes.join("sunset.css")).unwrap(), good.as_bytes());

        let entries: Vec<String> = fs::read_dir(&themes)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["sunset.css".to_string()]);
        cleanup(&root);
    }

    #[test]
    fn save_theme_in_validates_id_before_creating_directory() {
        let root = temp_dir("save-id");
        let themes = root.join("themes");
        assert!(matches!(
            save_theme_in(&themes, "Bad", "h1 { color: red; }"),
            Err(AppError::ThemeInvalidId)
        ));
        assert!(!themes.exists());
        cleanup(&root);
    }

    #[test]
    fn save_theme_in_rejects_symlink_target() {
        let root = temp_dir("save-link");
        let themes = root.join("themes");
        fs::create_dir_all(&themes).unwrap();
        let outside = root.join("outside.css");
        fs::write(&outside, b"h1 { color: red; }").unwrap();
        let link = themes.join("evil.css");
        match create_file_symlink(&outside, &link) {
            Ok(()) => {
                assert!(matches!(
                    save_theme_in(&themes, "evil", "h1 { color: blue; }"),
                    Err(AppError::ThemeUnsafePath)
                ));
                assert_eq!(fs::read(&outside).unwrap(), b"h1 { color: red; }");
            }
            Err(_) => eprintln!("skip save symlink assertion: cannot create symlink"),
        }
        cleanup(&root);
    }

    #[test]
    fn link_targets_are_rejected_without_following() {
        let root = temp_dir("junction");
        let themes = root.join("themes");
        fs::create_dir_all(&themes).unwrap();
        let target_dir = root.join("real-theme-dir");
        fs::create_dir_all(&target_dir).unwrap();
        let link = themes.join("linked.css");
        if !crate::allowed::test_support::try_create_dir_link(&link, &target_dir) {
            eprintln!("skip junction assertion: cannot create directory link");
            cleanup(&root);
            return;
        }

        let listing = list_themes_in(&themes).unwrap();
        assert!(listing.themes.is_empty());
        assert_eq!(listing.ignored.len(), 1);
        assert_eq!(listing.ignored[0].file_name, "linked.css");
        assert_eq!(listing.ignored[0].reason, "符号链接不支持");

        assert!(matches!(
            read_theme_in(&themes, "linked"),
            Err(AppError::ThemeUnsafePath)
        ));
        assert!(matches!(
            save_theme_in(&themes, "linked", "h1 { color: red; }"),
            Err(AppError::ThemeUnsafePath)
        ));
        assert!(!target_dir.join("linked.css").exists());
        assert!(matches!(
            delete_theme_in(&themes, "linked"),
            Err(AppError::ThemeUnsafePath)
        ));
        assert!(fs::symlink_metadata(&link).is_ok());
        cleanup(&root);
    }

    #[test]
    fn delete_theme_in_handles_missing_success_and_unsafe_targets() {
        let root = temp_dir("delete");
        let themes = root.join("themes");
        fs::create_dir_all(&themes).unwrap();
        assert!(matches!(
            delete_theme_in(&themes, "missing"),
            Err(AppError::ThemeNotFound)
        ));
        assert!(matches!(
            delete_theme_in(&themes, "Bad"),
            Err(AppError::ThemeInvalidId)
        ));

        save_theme_in(&themes, "sunset", "h1 { color: #fff; }").unwrap();
        delete_theme_in(&themes, "sunset").unwrap();
        assert!(!themes.join("sunset.css").exists());
        assert!(matches!(
            read_theme_in(&themes, "sunset"),
            Err(AppError::ThemeNotFound)
        ));
        assert!(matches!(
            delete_theme_in(&themes, "sunset"),
            Err(AppError::ThemeNotFound)
        ));

        fs::create_dir(themes.join("folder.css")).unwrap();
        assert!(matches!(
            delete_theme_in(&themes, "folder"),
            Err(AppError::ThemeUnsafePath)
        ));
        assert!(themes.join("folder.css").is_dir());

        let target = themes.join("target.css");
        fs::write(&target, b"h1 { color: red; }").unwrap();
        let link = themes.join("link.css");
        match create_file_symlink(&target, &link) {
            Ok(()) => {
                assert!(matches!(
                    delete_theme_in(&themes, "link"),
                    Err(AppError::ThemeUnsafePath)
                ));
                assert!(target.exists());
            }
            Err(_) => eprintln!("skip delete symlink assertion: cannot create symlink"),
        }
        cleanup(&root);
    }
}
