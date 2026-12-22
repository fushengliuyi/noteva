//! Resource-aware relocation for rename and move operations.
//!
//! When a document or folder is renamed, or a document is moved to another
//! folder, Markdown relative references (images, local links, HTML `<img>`,
//! reference definitions, wiki embeds) are rewritten so they keep pointing at
//! the same files. Documents that prefer the shared `assets/` folder keep
//! shared images in place and simply point at them from the new location;
//! images referenced only by the moving document follow it into the target
//! folder's `assets/`, and document-scoped `<name>.assets` folders travel with
//! the document. Every rewritten document is validated through the session
//! allow-list and written atomically with its original encoding and EOL.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::allowed::AllowedPaths;
use crate::error::AppError;
use crate::fs::assets::doc_scoped_asset_dir_path;
use crate::fs::atomic::{read_text_document, write_binary_atomic, write_file_atomic};
use crate::fs::ignore::IgnoreStack;
use crate::security::display_root_path;

/// Documents larger than this are never parsed/rewritten automatically; the
/// editor's large-file protection guard stays authoritative.
const MAX_REWRITE_BYTES: u64 = 5 * 1024 * 1024;
/// Cross-device fallback copies at most this many bytes for a single asset.
const MAX_ASSET_MOVE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_WALK_DEPTH: usize = 24;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathMove {
    pub from: PathBuf,
    pub to: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocatedFile {
    pub path: String,
    pub content: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

/// One file or folder that relocation moved (e.g. a shared image following its
/// document). Returned to the frontend so an undo can restore the original
/// name when the old location is free.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocatedAsset {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Default)]
pub struct RelocateOutcome {
    pub updated_files: Vec<RelocatedFile>,
    pub moved_assets: Vec<RelocatedAsset>,
    pub warnings: Vec<String>,
}

/* ------------------------------------------------------------------------- */
/* Path helpers                                                              */
/* ------------------------------------------------------------------------- */

fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown"))
        .unwrap_or(false)
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.is_dir() && !meta.file_type().is_symlink())
        .unwrap_or(false)
}

fn has_any_entry(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn segments_equal(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

fn path_segments(path: &Path) -> Vec<String> {
    let raw = path.to_string_lossy().replace('\\', "/");
    let raw = raw.strip_prefix("//?/").unwrap_or(&raw);
    raw.split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .map(|part| part.to_string())
        .collect()
}

fn path_key(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let trimmed = raw.strip_prefix("//?/").unwrap_or(&raw);
    let trimmed = trimmed.trim_end_matches('/');
    let trimmed = if trimmed.is_empty() { "/" } else { trimmed };
    trimmed.to_lowercase()
}

fn relative_under(path: &Path, base: &Path) -> Option<Vec<String>> {
    let p = path_segments(path);
    let b = path_segments(base);
    if b.is_empty() || p.len() < b.len() {
        return None;
    }
    for (index, base_segment) in b.iter().enumerate() {
        if !segments_equal(&p[index], base_segment) {
            return None;
        }
    }
    Some(p[b.len()..].to_vec())
}

fn join_segments(base: &Path, rest: &[String]) -> PathBuf {
    let mut out = base.to_path_buf();
    for segment in rest {
        out.push(segment);
    }
    out
}

/// Most specific path mapping wins, so a per-file conflict suffix mapping beats
/// a broader folder rename covering the same file.
fn apply_moves(target: &Path, moves: &[PathMove]) -> Option<PathBuf> {
    let mut best: Option<(usize, PathBuf)> = None;
    for mapping in moves {
        if let Some(rest) = relative_under(target, &mapping.from) {
            let specificity = path_segments(&mapping.from).len();
            if best.as_ref().map(|(len, _)| specificity > *len).unwrap_or(true) {
                best = Some((specificity, join_segments(&mapping.to, &rest)));
            }
        }
    }
    best.map(|(_, path)| path)
}

/// Map a current on-disk path back to its pre-relocation location, so relative
/// references inside a moved/renamed document are resolved against the folder
/// they were originally written for.
fn inverse_moves(current: &Path, moves: &[PathMove]) -> Option<PathBuf> {
    let mut best: Option<(usize, PathBuf)> = None;
    for mapping in moves {
        if let Some(rest) = relative_under(current, &mapping.to) {
            let specificity = path_segments(&mapping.to).len();
            if best.as_ref().map(|(len, _)| specificity > *len).unwrap_or(true) {
                best = Some((specificity, join_segments(&mapping.from, &rest)));
            }
        }
    }
    best.map(|(_, path)| path)
}

/// Resolve a `/`-joined relative reference against a directory without
/// touching the filesystem. Returns `None` when `..` climbs above the root.
fn resolve_lexical(base: &Path, rel: &str) -> Option<PathBuf> {
    let mut out = base.to_path_buf();
    for part in rel.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if !out.pop() {
                    return None;
                }
            }
            other => out.push(other),
        }
    }
    Some(out)
}

/// Minimal relative `/`-joined path from `from_dir` to `target`.
fn relative_from(from_dir: &Path, target: &Path) -> Option<String> {
    let from = path_segments(from_dir);
    let to = path_segments(target);
    if from.is_empty() || to.is_empty() {
        return None;
    }
    if cfg!(windows) && !segments_equal(&from[0], &to[0]) {
        return None;
    }
    if !cfg!(windows) && !(from_dir.is_absolute() && target.is_absolute()) {
        return None;
    }
    let mut common = 0;
    while common < from.len()
        && common < to.len()
        && segments_equal(&from[common], &to[common])
    {
        common += 1;
    }
    let mut parts: Vec<String> = Vec::new();
    for _ in common..from.len() {
        parts.push("..".to_string());
    }
    for segment in &to[common..] {
        parts.push(segment.clone());
    }
    if parts.is_empty() {
        Some(".".to_string())
    } else {
        Some(parts.join("/"))
    }
}

/* ------------------------------------------------------------------------- */
/* Markdown local reference scanner                                          */
/* ------------------------------------------------------------------------- */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RefSpan {
    start: usize,
    end: usize,
    /// Destination was wrapped in `<...>` (spaces may stay literal).
    angle: bool,
    /// Obsidian `![[...]]` embed.
    wiki: bool,
}

fn line_body(line: &str) -> &str {
    line.trim_end_matches(['\n', '\r'])
}

fn merge_ranges(mut ranges: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    ranges.sort_by_key(|(start, _)| *start);
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in ranges {
        if start >= end {
            continue;
        }
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                last.1 = last.1.max(end);
                continue;
            }
        }
        merged.push((start, end));
    }
    merged
}

fn unprotected_segments(text_len: usize, protected: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let mut segments = Vec::new();
    let mut cursor = 0usize;
    for (start, end) in protected {
        if *start > cursor {
            segments.push((cursor, *start));
        }
        cursor = cursor.max(*end);
    }
    if cursor < text_len {
        segments.push((cursor, text_len));
    }
    segments
}

/// Strip nested blockquote markers (`>`, `> >`, …) from a line body.
/// Returns `(depth, content_start_byte_offset)`.
fn parse_quote_prefix(body: &str) -> (usize, usize) {
    let bytes = body.as_bytes();
    let mut index = 0usize;
    let mut depth = 0usize;
    loop {
        let mut probe = index;
        let mut spaces = 0usize;
        while probe < bytes.len() && bytes[probe] == b' ' && spaces < 3 {
            probe += 1;
            spaces += 1;
        }
        if probe < bytes.len() && bytes[probe] == b'>' {
            index = probe + 1;
            depth += 1;
            if index < bytes.len() && (bytes[index] == b' ' || bytes[index] == b'\t') {
                index += 1;
            }
            continue;
        }
        break;
    }
    (depth, index)
}

/// Measure CommonMark indentation columns (tab stops every 4 columns).
fn leading_indent(body: &str, from: usize) -> (usize, usize) {
    let bytes = body.as_bytes();
    let mut index = from;
    let mut width = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            b' ' => {
                width += 1;
                index += 1;
            }
            b'\t' => {
                width += 4 - (width % 4);
                index += 1;
            }
            _ => break,
        }
    }
    (index, width)
}

fn is_atx_heading(rest: &str) -> bool {
    let trimmed = rest.trim_start();
    let bytes = trimmed.as_bytes();
    let mut hashes = 0usize;
    while hashes < bytes.len() && hashes < 6 && bytes[hashes] == b'#' {
        hashes += 1;
    }
    if hashes == 0 {
        return false;
    }
    matches!(bytes.get(hashes), None | Some(b' ') | Some(b'\t'))
}

/// CommonMark thematic break: `***`, `---`, `___` with optional inner spaces.
fn is_thematic_break(rest: &str) -> bool {
    let trimmed = rest.trim_end();
    let bytes = trimmed.as_bytes();
    let mark = match bytes.first() {
        Some(b'*') => b'*',
        Some(b'-') => b'-',
        Some(b'_') => b'_',
        _ => return false,
    };
    let mut count = 0usize;
    for &byte in bytes {
        if byte == b' ' || byte == b'\t' {
            continue;
        }
        if byte != mark {
            return false;
        }
        count += 1;
    }
    count >= 3
}

/// Setext heading underline: a run of `=` or `-` only (no inner spaces).
fn is_setext_underline(rest: &str) -> bool {
    let trimmed = rest.trim_end();
    let bytes = trimmed.as_bytes();
    let first = match bytes.first() {
        Some(b'=') => b'=',
        Some(b'-') => b'-',
        _ => return false,
    };
    bytes.iter().all(|&byte| byte == first)
}

/// Noteva footnote definition label `[^id]:` (not a link reference label).
fn is_footnote_definition(rest: &str) -> bool {
    let bytes = rest.as_bytes();
    if !rest.starts_with("[^") {
        return false;
    }
    let Some(close) = rest[2..].find(']').map(|offset| offset + 2) else {
        return false;
    };
    if close <= 2 {
        return false;
    }
    let label = &rest[2..close];
    if label.is_empty() || label.chars().any(char::is_whitespace) {
        return false;
    }
    bytes.get(close + 1) == Some(&b':')
}

#[derive(Debug, Clone, Copy)]
struct ReferenceDefinition {
    destination_start: usize,
    destination_end: usize,
    angle: bool,
}

/// Parse a single-line CommonMark link reference definition:
/// `[label]: destination "optional title"`. Footnote labels (`[^id]:`) and
/// malformed destinations/titles (e.g. trailing bare words) are rejected.
fn parse_reference_definition(rest: &str) -> Option<ReferenceDefinition> {
    let bytes = rest.as_bytes();
    if bytes.first() != Some(&b'[') {
        return None;
    }
    if bytes.get(1) == Some(&b'^') {
        return None;
    }
    let mut index = 1usize;
    let mut label_chars = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'\\' && index + 1 < bytes.len() {
            index += 2;
            label_chars += 1;
            continue;
        }
        if byte == b'[' {
            return None;
        }
        if byte == b']' {
            break;
        }
        index += 1;
        label_chars += 1;
    }
    if index >= bytes.len() || bytes[index] != b']' || label_chars == 0 {
        return None;
    }
    let close = index;
    if bytes.get(close + 1) != Some(&b':') {
        return None;
    }
    index = close + 2;
    while index < bytes.len() && matches!(bytes[index], b' ' | b'\t') {
        index += 1;
    }
    if index >= bytes.len() {
        return None;
    }

    let destination_start;
    let destination_end;
    let angle;
    if bytes[index] == b'<' {
        angle = true;
        destination_start = index + 1;
        let mut end = destination_start;
        while end < bytes.len()
            && !matches!(bytes[end], b'>' | b'\n' | b'\r')
        {
            end += 1;
        }
        if end >= bytes.len() || bytes[end] != b'>' || end == destination_start {
            return None;
        }
        destination_end = end;
        index = end + 1;
    } else {
        if bytes[index] == b')' {
            return None;
        }
        angle = false;
        destination_start = index;
        let mut depth = 0usize;
        while index < bytes.len() {
            let byte = bytes[index];
            if byte == b'\\' && index + 1 < bytes.len() {
                index += 2;
                continue;
            }
            if byte == b'(' {
                depth += 1;
                index += 1;
                continue;
            }
            if byte == b')' {
                if depth == 0 {
                    return None;
                }
                depth -= 1;
                index += 1;
                continue;
            }
            if matches!(byte, b' ' | b'\t') {
                break;
            }
            index += 1;
        }
        if depth != 0 || index == destination_start {
            return None;
        }
        destination_end = index;
    }

    let mut tail = index;
    while tail < bytes.len() && matches!(bytes[tail], b' ' | b'\t') {
        tail += 1;
    }
    if tail >= bytes.len() {
        return Some(ReferenceDefinition {
            destination_start,
            destination_end,
            angle,
        });
    }
    let open = bytes[tail];
    let close_char = match open {
        b'"' => b'"',
        b'\'' => b'\'',
        b'(' => b')',
        _ => return None,
    };
    let mut title_end = tail + 1;
    let mut closed = false;
    while title_end < bytes.len() {
        let byte = bytes[title_end];
        if byte == b'\\' && title_end + 1 < bytes.len() {
            title_end += 2;
            continue;
        }
        if byte == close_char {
            closed = true;
            break;
        }
        title_end += 1;
    }
    if !closed {
        return None;
    }
    title_end += 1;
    while title_end < bytes.len() && matches!(bytes[title_end], b' ' | b'\t') {
        title_end += 1;
    }
    if title_end != bytes.len() {
        return None;
    }
    Some(ReferenceDefinition {
        destination_start,
        destination_end,
        angle,
    })
}

#[derive(Debug, Clone, Copy)]
struct ListMarker {
    /// Content column relative to the blockquote content origin.
    content_column: usize,
    /// Byte offset in `rest` where the list item content begins.
    content_offset: usize,
    ordered: bool,
    start_number: usize,
    empty: bool,
}

/// Parse a bullet (`-`, `+`, `*`) or ordered (`1.`, `1)`) list marker. The
/// content column is marker start + marker width + 1–4 padding columns
/// (CommonMark: more than 4 spaces falls back to a single space of padding).
fn parse_list_marker(rest: &str, indent_width: usize) -> Option<ListMarker> {
    let bytes = rest.as_bytes();
    let first = *bytes.first()?;
    let marker_width;
    let mut ordered = false;
    let mut start_number = 0usize;
    if matches!(first, b'-' | b'+' | b'*') {
        marker_width = 1;
    } else if first.is_ascii_digit() {
        let mut digits = 0usize;
        while digits < bytes.len() && digits < 10 && bytes[digits].is_ascii_digit() {
            digits += 1;
        }
        if digits > 9 {
            return None;
        }
        let delimiter = *bytes.get(digits)?;
        if delimiter != b'.' && delimiter != b')' {
            return None;
        }
        marker_width = digits + 1;
        ordered = true;
        start_number = rest[..digits].parse::<usize>().ok()?;
    } else {
        return None;
    }
    if let Some(&after) = bytes.get(marker_width) {
        if after != b' ' && after != b'\t' {
            return None;
        }
    }

    let marker_end_column = indent_width + marker_width;
    let mut index = marker_width;
    let mut padding = 0usize;
    while index < bytes.len() && (bytes[index] == b' ' || bytes[index] == b'\t') {
        if bytes[index] == b'\t' {
            padding += 4 - ((marker_end_column + padding) % 4);
        } else {
            padding += 1;
        }
        index += 1;
    }
    let has_content = !rest[index..].trim().is_empty();
    if !has_content {
        return Some(ListMarker {
            content_column: marker_end_column + 1,
            content_offset: rest.len(),
            ordered,
            start_number,
            empty: true,
        });
    }
    if padding <= 4 {
        Some(ListMarker {
            content_column: marker_end_column + padding,
            content_offset: index,
            ordered,
            start_number,
            empty: false,
        })
    } else {
        Some(ListMarker {
            content_column: marker_end_column + 1,
            content_offset: marker_width + 1,
            ordered,
            start_number,
            empty: false,
        })
    }
}

/// Ranges that must never be rewritten: YAML frontmatter, fenced code blocks
/// (including fences inside blockquotes and nested prefixes), CommonMark
/// four-space indented code blocks (accounting for setext/thematic-break block
/// boundaries and list item content columns), HTML comments and inline code
/// spans.
fn protected_ranges(text: &str) -> Vec<(usize, usize)> {
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    let mut lines: Vec<(usize, usize, &str)> = Vec::new();
    let mut offset = 0usize;
    for line in text.split_inclusive('\n') {
        let start = offset;
        offset += line.len();
        lines.push((start, offset, line));
    }
    if lines.is_empty() && !text.is_empty() {
        lines.push((0, text.len(), text));
    }

    let mut first_content_line = 0usize;
    // YAML frontmatter: only when the very first line is `---`.
    if let Some((_, _, first)) = lines.first() {
        if line_body(first).trim_end() == "---" {
            let mut close = None;
            for (index, (_, _, line)) in lines.iter().enumerate().skip(1) {
                let body = line_body(line).trim_end();
                if body == "---" || body == "..." {
                    close = Some(index);
                    break;
                }
            }
            if let Some(index) = close {
                let (_, end, _) = lines[index];
                ranges.push((0, end));
                first_content_line = index + 1;
            }
        }
    }

    // (fence char, run length, start offset, blockquote depth,
    //  list container indent, inner blockquote depth)
    let mut fence: Option<(u8, usize, usize, usize, usize, usize)> = None;
    let mut comment_start: Option<usize> = None;
    let mut paragraph_open = false;
    let mut last_quote_depth: Option<usize> = None;
    let mut list_stack: Vec<usize> = Vec::new();
    let mut index = first_content_line;
    while index < lines.len() {
        let (line_start, line_end, line) = lines[index];
        let body = line_body(line);

        if let Some((
            fence_char,
            fence_len,
            fence_start,
            quote_depth,
            container_indent,
            inner_quote_depth,
        )) = fence
        {
            let (depth, content_start) = parse_quote_prefix(body);
            if depth < quote_depth {
                // The enclosing blockquote ended, so the fenced block ends at
                // the previous line; reprocess this line as outer content.
                ranges.push((fence_start, line_start));
                fence = None;
                paragraph_open = false;
                continue;
            }
            if depth == quote_depth {
                let (rest_start, width) = leading_indent(body, content_start);
                let rest = &body[rest_start..];
                if rest.trim().is_empty() {
                    index += 1;
                    continue;
                }
                if container_indent > 0 && width < container_indent {
                    // The enclosing list item ended, so the fenced block ends
                    // at the previous line; reprocess this line as outer content.
                    ranges.push((fence_start, line_start));
                    fence = None;
                    paragraph_open = false;
                    continue;
                }
                let relative_indent = width.saturating_sub(container_indent);
                let (inner_quote_depth_now, inner_content_start) = parse_quote_prefix(rest);
                if inner_quote_depth_now < inner_quote_depth {
                    ranges.push((fence_start, line_start));
                    fence = None;
                    paragraph_open = false;
                    continue;
                }
                if inner_quote_depth_now == inner_quote_depth && relative_indent <= 3 {
                    let (inner_rest_start, inner_width) =
                        leading_indent(rest, inner_content_start);
                    let inner_rest = &rest[inner_rest_start..];
                    let run = inner_rest
                        .as_bytes()
                        .iter()
                        .take_while(|byte| **byte == fence_char)
                        .count();
                    if inner_width <= 3 && run >= fence_len && inner_rest[run..].trim().is_empty() {
                        ranges.push((fence_start, line_end));
                        fence = None;
                        paragraph_open = false;
                    }
                }
            }
            index += 1;
            continue;
        }

        if let Some(open) = comment_start {
            if let Some(close) = body.find("-->") {
                ranges.push((open, line_start + close + 3));
                comment_start = None;
                paragraph_open = false;
            }
            index += 1;
            continue;
        }

        let (depth, content_start) = parse_quote_prefix(body);
        let (rest_start, width) = leading_indent(body, content_start);
        let rest = &body[rest_start..];
        if rest.trim().is_empty() {
            paragraph_open = false;
            index += 1;
            continue;
        }

        if last_quote_depth != Some(depth) {
            list_stack.clear();
            last_quote_depth = Some(depth);
        }
        while list_stack.last().map(|column| *column > width).unwrap_or(false) {
            list_stack.pop();
        }
        let container_indent = list_stack.last().copied().unwrap_or(0);
        let relative_indent = width.saturating_sub(container_indent);
        let (inner_quote_depth, inner_content_start) = parse_quote_prefix(rest);
        let (inner_rest_start, inner_width) = leading_indent(rest, inner_content_start);
        let inner_rest = &rest[inner_rest_start..];

        // CommonMark indented code (4 columns past any blockquote and list
        // container prefix) cannot interrupt a paragraph.
        if !paragraph_open
            && (relative_indent >= 4 || (inner_quote_depth > 0 && inner_width >= 4))
        {
            ranges.push((line_start, line_end));
            index += 1;
            continue;
        }

        if relative_indent <= 3
            && inner_width <= 3
            && (inner_rest.starts_with("```") || inner_rest.starts_with("~~~"))
        {
            let rest_bytes = inner_rest.as_bytes();
            let fence_char = rest_bytes[0];
            let fence_len = rest_bytes
                .iter()
                .take_while(|byte| **byte == fence_char)
                .count();
            let info = &inner_rest[fence_len..];
            if fence_char != b'`' || !info.contains('`') {
                fence = Some((
                    fence_char,
                    fence_len,
                    line_start,
                    depth,
                    container_indent,
                    inner_quote_depth,
                ));
                paragraph_open = false;
                index += 1;
                continue;
            }
        }

        let can_start_block = relative_indent <= 3;
        // Thematic breaks and Setext heading underlines are leaf blocks: they
        // close any open paragraph, so an indented line after them is code.
        if can_start_block && is_thematic_break(rest) {
            paragraph_open = false;
            index += 1;
            continue;
        }
        if can_start_block && paragraph_open && is_setext_underline(rest) {
            paragraph_open = false;
            index += 1;
            continue;
        }

        let paragraph_was_open = paragraph_open;
        let mut marker: Option<ListMarker> = None;
        if can_start_block {
            if let Some(candidate) = parse_list_marker(rest, width) {
                let interrupts_paragraph = paragraph_was_open
                    && ((candidate.ordered && candidate.start_number != 1) || candidate.empty);
                if !interrupts_paragraph {
                    marker = Some(candidate);
                    list_stack.push(candidate.content_column);
                }
            }
        }

        let mut search = 0usize;
        while let Some(found) = rest[search..].find("<!--") {
            let open = line_start + rest_start + search + found;
            if let Some(close_rel) = rest[search + found + 4..].find("-->") {
                let close = line_start + rest_start + search + found + 4 + close_rel + 3;
                ranges.push((open, close));
                search += found + 4 + close_rel + 3;
            } else {
                comment_start = Some(open);
                break;
            }
        }

        let block_content = match marker {
            Some(marker) => &rest[marker.content_offset..],
            None => rest,
        };
        let block_trimmed = block_content.trim_start();
        let is_footnote = can_start_block && marker.is_none() && is_footnote_definition(rest);
        if is_footnote {
            // Footnote body continuation lines are indented by 4 spaces
            // (Noteva strips that indent before parsing the body), so treat
            // the definition as a content container rather than a link
            // reference definition.
            list_stack.push(width + 4);
        }
        let is_reference = can_start_block
            && marker.is_none()
            && !is_footnote
            && !paragraph_was_open
            && parse_reference_definition(rest).is_some();
        if is_reference {
            paragraph_open = false;
        } else {
            paragraph_open = comment_start.is_none()
                && !block_content.trim().is_empty()
                && !block_trimmed.starts_with("<!--")
                && !(can_start_block && is_atx_heading(block_content))
                && !(can_start_block && is_thematic_break(block_content));
        }
        index += 1;
    }
    if let Some((_, _, fence_start, _, _, _)) = fence {
        ranges.push((fence_start, text.len()));
    }
    if let Some(open) = comment_start {
        ranges.push((open, text.len()));
    }

    // Inline code spans are only searched in segments left unprotected by
    // fences/comments/frontmatter, so a stray backtick can never pair with one
    // on the other side of a fenced block.
    let base = merge_ranges(ranges);
    let segments = unprotected_segments(text.len(), &base);
    let mut code_ranges: Vec<(usize, usize)> = Vec::new();
    let bytes = text.as_bytes();
    for (seg_start, seg_end) in segments {
        let mut cursor = seg_start;
        while cursor < seg_end {
            if bytes[cursor] != b'`' {
                cursor += 1;
                continue;
            }
            let run_len = bytes[cursor..seg_end]
                .iter()
                .take_while(|byte| **byte == b'`')
                .count();
            let mut probe = cursor + run_len;
            let mut closing: Option<usize> = None;
            while probe < seg_end {
                if bytes[probe] == b'`' {
                    let candidate_len = bytes[probe..seg_end]
                        .iter()
                        .take_while(|byte| **byte == b'`')
                        .count();
                    if candidate_len == run_len {
                        closing = Some(probe + candidate_len);
                        break;
                    }
                    probe += candidate_len;
                    continue;
                }
                probe += 1;
            }
            if let Some(end) = closing {
                code_ranges.push((cursor, end));
                cursor = end;
            } else {
                cursor += run_len;
            }
        }
    }
    let mut all = base;
    all.extend(code_ranges);
    merge_ranges(all)
}

fn scan_inline_links(text: &str, seg_start: usize, seg_end: usize, out: &mut Vec<RefSpan>) {
    let bytes = text.as_bytes();
    let mut search = seg_start;
    while search + 1 < seg_end {
        let Some(found) = text[search..seg_end].find("](") else {
            break;
        };
        let marker = search + found;
        let mut cursor = marker + 2;
        while cursor < seg_end && matches!(bytes[cursor], b' ' | b'\t' | b'\n' | b'\r') {
            cursor += 1;
        }
        if cursor >= seg_end {
            break;
        }
        if bytes[cursor] == b'<' {
            let start = cursor + 1;
            let mut end = start;
            while end < seg_end
                && bytes[end] != b'>'
                && bytes[end] != b'\n'
                && bytes[end] != b'\r'
            {
                end += 1;
            }
            if end > start && end < seg_end && bytes[end] == b'>' {
                out.push(RefSpan {
                    start,
                    end,
                    angle: true,
                    wiki: false,
                });
                let mut tail = end + 1;
                while tail < seg_end && bytes[tail] != b')' {
                    tail += 1;
                }
                search = if tail < seg_end { tail + 1 } else { tail };
            } else {
                search = marker + 2;
            }
            continue;
        }
        if bytes[cursor] == b')' {
            search = marker + 2;
            continue;
        }
        let start = cursor;
        let mut depth = 0i32;
        let mut end = cursor;
        while end < seg_end {
            let byte = bytes[end];
            if byte == b'\\' && end + 1 < seg_end {
                end += 2;
                continue;
            }
            if byte == b'(' {
                depth += 1;
                end += 1;
                continue;
            }
            if byte == b')' {
                if depth == 0 {
                    break;
                }
                depth -= 1;
                end += 1;
                continue;
            }
            if matches!(byte, b' ' | b'\t' | b'\n' | b'\r') {
                break;
            }
            end += 1;
        }
        if end > start {
            out.push(RefSpan {
                start,
                end,
                angle: false,
                wiki: false,
            });
        }
        // Skip the rest of the inline link (optional title up to `)`), so a
        // `](` sequence inside a quoted title is never mistaken for a link.
        let mut tail = end.max(marker + 2);
        while tail < seg_end && bytes[tail] != b')' {
            tail += 1;
        }
        search = if tail < seg_end { tail + 1 } else { tail };
    }
}

fn scan_reference_definitions(
    text: &str,
    seg_start: usize,
    seg_end: usize,
    out: &mut Vec<RefSpan>,
) {
    let mut line_start = seg_start;
    while line_start < seg_end {
        let line_end = text[line_start..seg_end]
            .find('\n')
            .map(|offset| line_start + offset)
            .unwrap_or(seg_end);
        let line = &text[line_start..line_end];
        let body = line.trim_end_matches(['\n', '\r']);
        let leading_spaces = body.len() - body.trim_start_matches(' ').len();
        if leading_spaces <= 3 {
            let trimmed = &body[leading_spaces..];
            if let Some(definition) = parse_reference_definition(trimmed) {
                let offset = line_start + leading_spaces;
                out.push(RefSpan {
                    start: offset + definition.destination_start,
                    end: offset + definition.destination_end,
                    angle: definition.angle,
                    wiki: false,
                });
            }
        }
        line_start = line_end + 1;
    }
}

fn scan_html_images(text: &str, seg_start: usize, seg_end: usize, out: &mut Vec<RefSpan>) {
    let segment = &text[seg_start..seg_end];
    let lower = segment.to_ascii_lowercase();
    let mut search = 0usize;
    while let Some(found) = lower[search..].find("<img") {
        let tag_start = search + found;
        let tag_end = lower[tag_start..]
            .find('>')
            .map(|offset| tag_start + offset)
            .unwrap_or(segment.len());
        let tag = &segment[tag_start..tag_end];
        let tag_lower = &lower[tag_start..tag_end];
        let mut attr = 0usize;
        while let Some(found_src) = tag_lower[attr..].find("src") {
            let s = attr + found_src;
            let prev_ok = s == 0
                || tag_lower.as_bytes()[s - 1].is_ascii_whitespace()
                || tag_lower.as_bytes()[s - 1] == b'<';
            let mut cursor = s + 3;
            let bytes = tag.as_bytes();
            while cursor < bytes.len() && (bytes[cursor] == b' ' || bytes[cursor] == b'\t') {
                cursor += 1;
            }
            if prev_ok && cursor < bytes.len() && bytes[cursor] == b'=' {
                cursor += 1;
                while cursor < bytes.len()
                    && (bytes[cursor] == b' ' || bytes[cursor] == b'\t')
                {
                    cursor += 1;
                }
                if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
                    let quote = bytes[cursor];
                    cursor += 1;
                    let value_start = cursor;
                    while cursor < bytes.len() && bytes[cursor] != quote {
                        cursor += 1;
                    }
                    if cursor > value_start {
                        out.push(RefSpan {
                            start: seg_start + tag_start + value_start,
                            end: seg_start + tag_start + cursor,
                            angle: false,
                            wiki: false,
                        });
                    }
                } else {
                    let value_start = cursor;
                    while cursor < bytes.len()
                        && !bytes[cursor].is_ascii_whitespace()
                        && bytes[cursor] != b'>'
                    {
                        cursor += 1;
                    }
                    if cursor > value_start {
                        out.push(RefSpan {
                            start: seg_start + tag_start + value_start,
                            end: seg_start + tag_start + cursor,
                            angle: false,
                            wiki: false,
                        });
                    }
                }
                attr = cursor;
            } else {
                attr = s + 3;
            }
        }
        search = tag_end.max(tag_start + 4);
        if search >= segment.len() {
            break;
        }
    }
}

fn scan_wiki_embeds(text: &str, seg_start: usize, seg_end: usize, out: &mut Vec<RefSpan>) {
    let mut search = seg_start;
    while let Some(found) = text[search..seg_end].find("![[") {
        let open = search + found;
        let inner_start = open + 3;
        let Some(close_rel) = text[inner_start..seg_end].find("]]") else {
            break;
        };
        let inner_end = inner_start + close_rel;
        let inner = &text[inner_start..inner_end];
        let pipe = inner.find('|').unwrap_or(inner.len());
        let target_raw = &inner[..pipe];
        let trimmed = target_raw.trim();
        if !trimmed.is_empty() {
            let leading = target_raw.len() - target_raw.trim_start().len();
            let start = inner_start + leading;
            out.push(RefSpan {
                start,
                end: start + trimmed.len(),
                angle: false,
                wiki: true,
            });
        }
        search = inner_end + 2;
    }
}

fn scan_local_refs(text: &str) -> Vec<RefSpan> {
    let protected = protected_ranges(text);
    let segments = unprotected_segments(text.len(), &protected);
    let mut refs: Vec<RefSpan> = Vec::new();
    for (seg_start, seg_end) in segments {
        scan_inline_links(text, seg_start, seg_end, &mut refs);
        scan_reference_definitions(text, seg_start, seg_end, &mut refs);
        scan_html_images(text, seg_start, seg_end, &mut refs);
        scan_wiki_embeds(text, seg_start, seg_end, &mut refs);
    }
    refs.sort_by_key(|span| (span.start, span.end));
    let mut unique: Vec<RefSpan> = Vec::new();
    for span in refs {
        if span.start >= span.end {
            continue;
        }
        if let Some(last) = unique.last() {
            if span.start < last.end {
                continue;
            }
        }
        unique.push(span);
    }
    unique
}

/* ------------------------------------------------------------------------- */
/* Reference parsing / encoding / rewriting                                  */
/* ------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
struct ParsedRef {
    path: String,
    suffix: String,
    percent_encoded: bool,
    had_dot_slash: bool,
}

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
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push(hi * 16 + lo);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn looks_percent_encoded(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let mut index = 0usize;
    while index + 2 < bytes.len() {
        if bytes[index] == b'%'
            && bytes[index + 1].is_ascii_hexdigit()
            && bytes[index + 2].is_ascii_hexdigit()
        {
            return true;
        }
        index += 1;
    }
    false
}

/// Parse the raw destination text of a reference. Remote URLs, data URIs,
/// protocol-relative addresses, drive paths and root-relative `/...` paths all
/// return `None` and are left untouched.
fn parse_ref(raw: &str, _wiki: bool) -> Option<ParsedRef> {
    let cut = raw.find(['?', '#']).unwrap_or(raw.len());
    let (path_raw, suffix) = raw.split_at(cut);
    if path_raw.is_empty() {
        return None;
    }
    let decoded = percent_decode(path_raw).replace('\\', "/");
    let decoded = decoded.trim();
    if decoded.is_empty() {
        return None;
    }
    if decoded.starts_with("//") || decoded.starts_with('/') {
        return None;
    }
    let first = decoded.split('/').next().unwrap_or("");
    if first.contains(':') {
        return None;
    }
    Some(ParsedRef {
        path: decoded.to_string(),
        suffix: suffix.to_string(),
        percent_encoded: looks_percent_encoded(path_raw),
        had_dot_slash: decoded.starts_with("./"),
    })
}

fn encode_ref_path(path: &str, percent_encoded: bool, lenient_spaces: bool) -> String {
    let mut out = String::new();
    if percent_encoded {
        for byte in path.as_bytes() {
            if byte.is_ascii_alphanumeric()
                || matches!(*byte, b'-' | b'_' | b'.' | b'~' | b'/')
            {
                out.push(*byte as char);
            } else {
                out.push('%');
                out.push_str(&format!("{:02X}", byte));
            }
        }
        return out;
    }
    for ch in path.chars() {
        match ch {
            '%' => out.push_str("%25"),
            ' ' if !lenient_spaces => out.push_str("%20"),
            '(' if !lenient_spaces => out.push_str("%28"),
            ')' if !lenient_spaces => out.push_str("%29"),
            '?' => out.push_str("%3F"),
            '#' => out.push_str("%23"),
            '|' if lenient_spaces => out.push_str("%7C"),
            c if c.is_control() => {
                for byte in c.to_string().as_bytes() {
                    out.push('%');
                    out.push_str(&format!("{:02X}", byte));
                }
            }
            c => out.push(c),
        }
    }
    out
}

#[derive(Debug, Default)]
pub struct TextRewriteReport {
    pub content: String,
    pub changed: bool,
    /// Raw reference targets whose resolved file does not exist.
    pub missing: Vec<String>,
    /// References that could not be expressed relative to the new location
    /// (e.g. a different drive).
    pub unresolved: Vec<String>,
}

/// Pure rewrite of one document's normalized Markdown text. `old_doc_path` is
/// where the document's references were authored (before relocation) and
/// `new_doc_path` is its current location. Existence is checked at the mapped
/// destination, since the filesystem rename/move has already happened.
pub fn rewrite_markdown_text(
    content: &str,
    old_doc_path: &Path,
    new_doc_path: &Path,
    moves: &[PathMove],
) -> TextRewriteReport {
    let old_dir = old_doc_path.parent().unwrap_or_else(|| Path::new(""));
    let new_dir = new_doc_path.parent().unwrap_or_else(|| Path::new(""));
    let spans = scan_local_refs(content);
    let mut replacements: Vec<(usize, usize, String)> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut unresolved: Vec<String> = Vec::new();
    for span in spans {
        let raw = &content[span.start..span.end];
        let Some(parsed) = parse_ref(raw, span.wiki) else {
            continue;
        };
        let Some(old_target) = resolve_lexical(old_dir, &parsed.path) else {
            continue;
        };
        let mapped = apply_moves(&old_target, moves).unwrap_or(old_target);
        if fs::symlink_metadata(&mapped).is_err() {
            missing.push(raw.to_string());
            continue;
        }
        let Some(mut new_rel) = relative_from(new_dir, &mapped) else {
            unresolved.push(raw.to_string());
            continue;
        };
        if new_rel == "." {
            continue;
        }
        if parsed.had_dot_slash
            && !new_rel.starts_with("../")
            && !new_rel.starts_with("./")
        {
            new_rel = format!("./{new_rel}");
        }
        let encoded = encode_ref_path(&new_rel, parsed.percent_encoded, span.angle || span.wiki);
        let replacement = format!("{encoded}{}", parsed.suffix);
        if replacement != raw {
            replacements.push((span.start, span.end, replacement));
        }
    }
    let mut out = content.to_string();
    let changed = !replacements.is_empty();
    for (start, end, replacement) in replacements.into_iter().rev() {
        out.replace_range(start..end, &replacement);
    }
    TextRewriteReport {
        content: out,
        changed,
        missing,
        unresolved,
    }
}

/* ------------------------------------------------------------------------- */
/* Filesystem move helpers                                                   */
/* ------------------------------------------------------------------------- */

fn cross_device_error(err: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        err.raw_os_error() == Some(17) // ERROR_NOT_SAME_DEVICE
    }
    #[cfg(unix)]
    {
        err.raw_os_error() == Some(18) // EXDEV
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = err;
        false
    }
}

fn remove_quietly(path: &Path) {
    if fs::symlink_metadata(path)
        .map(|meta| meta.is_dir())
        .unwrap_or(false)
    {
        let _ = fs::remove_dir_all(path);
    } else {
        let _ = fs::remove_file(path);
    }
}

/// Move a file, directory, or symlink without overwriting an existing target.
/// Cross-device moves copy regular files through the binary atomic writer and
/// then remove the source; any other rename error propagates untouched.
fn move_path_raw(from: &Path, to: &Path) -> Result<(), String> {
    if has_any_entry(to) {
        return Err(format!("目标已存在：{}", display_root_path(to)));
    }
    if let Some(parent) = to.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent).map_err(|err| format!("创建目标文件夹失败：{err}"))?;
        }
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(rename_err) if cross_device_error(&rename_err) => {
            let meta = fs::symlink_metadata(from).map_err(|err| err.to_string())?;
            if meta.file_type().is_symlink() {
                return Err("无法跨盘迁移符号链接".to_string());
            }
            if meta.is_dir() {
                fs::create_dir_all(to).map_err(|err| format!("创建目标文件夹失败：{err}"))?;
                let entries: Vec<_> = fs::read_dir(from)
                    .map_err(|err| err.to_string())?
                    .collect();
                for entry in entries {
                    let entry = entry.map_err(|err| err.to_string())?;
                    let child_to = to.join(entry.file_name());
                    move_path_raw(&entry.path(), &child_to)?;
                }
                if let Err(err) = fs::remove_dir(from) {
                    return Err(format!("移除原文件夹失败：{err}"));
                }
                Ok(())
            } else {
                if meta.len() > MAX_ASSET_MOVE_BYTES {
                    return Err("文件过大，无法跨盘迁移".to_string());
                }
                let bytes = fs::read(from).map_err(|err| format!("读取原文件失败：{err}"))?;
                write_binary_atomic(to, &bytes)
                    .map_err(|err| format!("写入目标文件失败：{err}"))?;
                if let Err(err) = fs::remove_file(from) {
                    remove_quietly(to);
                    return Err(format!("移除原文件失败：{err}"));
                }
                Ok(())
            }
        }
        Err(err) => Err(err.to_string()),
    }
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let candidate = dir.join(name);
    if !has_any_entry(&candidate) {
        return candidate;
    }
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(name);
    let extension = path.extension().and_then(|value| value.to_str());
    for index in 2..10_000u32 {
        let file_name = match extension {
            Some(ext) => format!("{stem} ({index}).{ext}"),
            None => format!("{stem} ({index})"),
        };
        let candidate = dir.join(file_name);
        if !has_any_entry(&candidate) {
            return candidate;
        }
    }
    dir.join(format!("{stem}-{}", uuid::Uuid::new_v4()))
}

fn record_move(
    from: &Path,
    to: &Path,
    moves: &mut Vec<PathMove>,
    moved_assets: &mut Vec<RelocatedAsset>,
) {
    moves.push(PathMove {
        from: from.to_path_buf(),
        to: to.to_path_buf(),
    });
    moved_assets.push(RelocatedAsset {
        from: display_root_path(from),
        to: display_root_path(to),
    });
}

fn record_move_tree(
    from: &Path,
    to: &Path,
    moves: &mut Vec<PathMove>,
    moved_assets: &mut Vec<RelocatedAsset>,
) {
    moves.push(PathMove {
        from: from.to_path_buf(),
        to: to.to_path_buf(),
    });
    moved_assets.push(RelocatedAsset {
        from: display_root_path(from),
        to: display_root_path(to),
    });
}

fn merge_dir_entries(
    allowed: &AllowedPaths,
    old_dir: &Path,
    new_dir: &Path,
    moves: &mut Vec<PathMove>,
    moved_assets: &mut Vec<RelocatedAsset>,
    warnings: &mut Vec<String>,
) {
    let entries = match fs::read_dir(old_dir) {
        Ok(entries) => entries,
        Err(err) => {
            warnings.push(format!(
                "读取资源文件夹失败：{}（{err}）",
                display_root_path(old_dir)
            ));
            return;
        }
    };
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy().into_owned();
        if name_str.starts_with(".noteva-tmp-") {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            warnings.push(format!(
                "跳过符号链接资源：{}",
                display_root_path(&entry_path)
            ));
            continue;
        }
        let candidate = new_dir.join(&name);
        if !has_any_entry(&candidate) {
            if !allowed.is_allowed(&candidate) {
                warnings.push(format!(
                    "目标资源路径不在授权范围内：{}",
                    display_root_path(&candidate)
                ));
                continue;
            }
            match move_path_raw(&entry_path, &candidate) {
                Ok(()) => {
                    if meta.is_dir() {
                        record_move_tree(&entry_path, &candidate, moves, moved_assets);
                    } else {
                        record_move(&entry_path, &candidate, moves, moved_assets);
                    }
                }
                Err(err) => warnings.push(format!(
                    "迁移资源失败：{}（{err}）",
                    display_root_path(&entry_path)
                )),
            }
            continue;
        }
        if meta.is_dir() && is_real_dir(&candidate) {
            merge_dir_entries(allowed, &entry_path, &candidate, moves, moved_assets, warnings);
            let _ = fs::remove_dir(&entry_path);
            continue;
        }
        let target = unique_path(new_dir, &name_str);
        if !allowed.is_allowed(&target) {
            warnings.push(format!(
                "目标资源路径不在授权范围内：{}",
                display_root_path(&target)
            ));
            continue;
        }
        match move_path_raw(&entry_path, &target) {
            Ok(()) => {
                if meta.is_dir() {
                    record_move_tree(&entry_path, &target, moves, moved_assets);
                } else {
                    record_move(&entry_path, &target, moves, moved_assets);
                }
            }
            Err(err) => warnings.push(format!(
                "迁移资源失败：{}（{err}）",
                display_root_path(&entry_path)
            )),
        }
    }
}

/// Move `old_dir` onto `new_dir`; when the destination already exists as a
/// real directory the contents are merged and only same-name entries receive a
/// unique `name (2).ext` suffix, never overwriting. Returns true when the old
/// folder was consumed (renamed or emptied into the destination).
fn move_dir_merge(
    allowed: &AllowedPaths,
    old_dir: &Path,
    new_dir: &Path,
    moves: &mut Vec<PathMove>,
    moved_assets: &mut Vec<RelocatedAsset>,
    warnings: &mut Vec<String>,
) -> bool {
    if !is_real_dir(old_dir) {
        return false;
    }
    if !allowed.is_allowed(old_dir) || !allowed.is_allowed(new_dir) {
        warnings.push(format!(
            "资源文件夹不在授权范围内，未迁移：{}",
            display_root_path(old_dir)
        ));
        return false;
    }
    match fs::symlink_metadata(new_dir) {
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {
            merge_dir_entries(allowed, old_dir, new_dir, moves, moved_assets, warnings);
            let _ = fs::remove_dir(old_dir);
            true
        }
        Ok(_) => {
            warnings.push(format!(
                "目标资源文件夹已被同名文件占用，未迁移：{}",
                display_root_path(new_dir)
            ));
            false
        }
        Err(_) => {
            if new_dir.parent().map(|parent| !parent.exists()).unwrap_or(true) {
                warnings.push(format!(
                    "目标文件夹不存在，未迁移资源文件夹：{}",
                    display_root_path(new_dir)
                ));
                return false;
            }
            match move_path_raw(old_dir, new_dir) {
                Ok(()) => {
                    record_move_tree(old_dir, new_dir, moves, moved_assets);
                    true
                }
                Err(err) => {
                    warnings.push(format!(
                        "迁移资源文件夹失败：{}（{err}）",
                        display_root_path(old_dir)
                    ));
                    false
                }
            }
        }
    }
}

/* ------------------------------------------------------------------------- */
/* Document discovery / rewriting                                            */
/* ------------------------------------------------------------------------- */

struct DocCandidate {
    path: PathBuf,
    is_extra: bool,
}

fn collect_markdown_docs(allowed: &AllowedPaths, extra_docs: &[PathBuf]) -> Vec<DocCandidate> {
    let mut docs: Vec<DocCandidate> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_doc = |path: PathBuf, is_extra: bool| {
        let key = path_key(&path);
        if let Some(existing) = docs.iter_mut().find(|doc| path_key(&doc.path) == key) {
            existing.is_extra = existing.is_extra || is_extra;
        } else if seen.insert(key) {
            docs.push(DocCandidate { path, is_extra });
        }
    };

    for root in allowed.folder_roots() {
        let stack = IgnoreStack::for_root(&root);
        let mut visited: HashSet<PathBuf> = HashSet::new();
        if let Ok(canon) = fs::canonicalize(&root) {
            visited.insert(canon);
        }
        walk_markdown(&root, &stack, 0, &mut visited, &mut push_doc);
    }
    for granted in allowed.granted_files() {
        if is_markdown_path(&granted) && has_any_entry(&granted) {
            push_doc(granted, false);
        }
    }
    for extra in extra_docs {
        if is_markdown_path(extra) && has_any_entry(extra) {
            push_doc(extra.clone(), true);
        }
    }
    docs
}

fn walk_markdown(
    dir: &Path,
    stack: &IgnoreStack,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    push_doc: &mut impl FnMut(PathBuf, bool),
) {
    if depth > MAX_WALK_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy().into_owned();
        let path = entry.path();
        if stack.should_skip_file(&path, &name_str) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if name_str.eq_ignore_ascii_case("assets")
                || (name_str.to_lowercase().ends_with(".assets") && name_str.len() > 7)
                || name_str.eq_ignore_ascii_case(".obsidian")
                || stack.should_skip_dir(&path, &name_str)
            {
                continue;
            }
            if let Ok(canon) = fs::canonicalize(&path) {
                if !visited.insert(canon) {
                    continue;
                }
            }
            let child_stack = stack.enter_dir(&path);
            walk_markdown(&path, &child_stack, depth + 1, visited, push_doc);
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        if is_markdown_path(&path) {
            push_doc(path, false);
        }
    }
}

fn authorized_regular_file(allowed: &AllowedPaths, path: &Path) -> Option<PathBuf> {
    let checked = allowed.ensure_no_follow_final(path).ok()?;
    if checked.is_symlink || checked.is_broken || checked.target_is_dir {
        return None;
    }
    Some(checked.link_path)
}

fn rewrite_documents(
    allowed: &AllowedPaths,
    moves: &[PathMove],
    extra_docs: &[PathBuf],
    warnings: &mut Vec<String>,
) -> Vec<RelocatedFile> {
    let docs = collect_markdown_docs(allowed, extra_docs);
    let mut updated: Vec<RelocatedFile> = Vec::new();
    for doc in docs {
        let some_path = doc.path.clone();
        let Some(target) = authorized_regular_file(allowed, &some_path) else {
            if doc.is_extra && is_markdown_path(&some_path) && has_any_entry(&some_path) {
                warnings.push(format!(
                    "符号链接文档未自动改写链接：{}",
                    display_root_path(&some_path)
                ));
            }
            continue;
        };
        let old_path = inverse_moves(&target, moves).unwrap_or_else(|| target.clone());
        let moved_doc = path_key(&old_path) != path_key(&target);
        if !moved_doc && moves.is_empty() {
            continue;
        }
        let too_large = fs::metadata(&target)
            .map(|meta| meta.len() > MAX_REWRITE_BYTES)
            .unwrap_or(false);
        if too_large {
            if doc.is_extra || moved_doc {
                warnings.push(format!(
                    "文档过大，未自动改写链接：{}",
                    display_root_path(&target)
                ));
            }
            continue;
        }
        let payload = match read_text_document(&target) {
            Ok(payload) => payload,
            Err(err) => {
                if doc.is_extra || moved_doc {
                    warnings.push(format!(
                        "无法读取文档，未改写链接：{}（{err}）",
                        display_root_path(&target)
                    ));
                }
                continue;
            }
        };
        if payload.is_large_file {
            if doc.is_extra || moved_doc {
                warnings.push(format!(
                    "文档过大，未自动改写链接：{}",
                    display_root_path(&target)
                ));
            }
            continue;
        }
        let report = rewrite_markdown_text(&payload.content, &old_path, &target, moves);
        if doc.is_extra {
            for raw in &report.missing {
                warnings.push(format!("资源不存在，链接未改写：{raw}"));
            }
        }
        if moved_doc {
            for raw in &report.unresolved {
                warnings.push(format!("无法计算新相对路径，链接未改写：{raw}"));
            }
        }
        if !report.changed {
            continue;
        }
        match write_file_atomic(
            &target,
            &report.content,
            &payload.eol,
            &payload.encoding,
            Some(&payload.sha256),
        ) {
            Ok(written) => updated.push(RelocatedFile {
                path: display_root_path(&target),
                content: report.content,
                sha256: written.sha256,
                size_bytes: written.size_bytes,
                modified_ms: written.modified_ms,
            }),
            Err(AppError::ExternalConflict { .. }) => warnings.push(format!(
                "文档已被外部修改，未改写链接：{}",
                display_root_path(&target)
            )),
            Err(err) => warnings.push(format!(
                "改写链接失败：{}（{err}）",
                display_root_path(&target)
            )),
        }
    }
    updated
}

/* ------------------------------------------------------------------------- */
/* Shared-asset reference usage                                              */
/* ------------------------------------------------------------------------- */

#[derive(Default)]
struct ReferenceUse {
    paths: HashSet<String>,
    bare_names: HashSet<String>,
}

fn collect_reference_use(
    allowed: &AllowedPaths,
    excluded_doc_keys: &[String],
) -> ReferenceUse {
    let mut usage = ReferenceUse::default();
    let mut seen_docs: HashSet<String> = HashSet::new();
    for doc in collect_markdown_docs(allowed, &[]) {
        let key = path_key(&doc.path);
        if excluded_doc_keys.iter().any(|excluded| excluded == &key) {
            continue;
        }
        let Some(target) = authorized_regular_file(allowed, &doc.path) else {
            continue;
        };
        let target_key = path_key(&target);
        if excluded_doc_keys.iter().any(|excluded| excluded == &target_key) {
            continue;
        }
        if !seen_docs.insert(target_key) {
            continue;
        }
        let too_large = fs::metadata(&target)
            .map(|meta| meta.len() > MAX_REWRITE_BYTES)
            .unwrap_or(false);
        if too_large {
            continue;
        }
        let Ok(payload) = read_text_document(&target) else {
            continue;
        };
        if payload.is_large_file {
            continue;
        }
        let doc_dir = target.parent().unwrap_or_else(|| Path::new(""));
        for span in scan_local_refs(&payload.content) {
            let raw = &payload.content[span.start..span.end];
            let Some(parsed) = parse_ref(raw, span.wiki) else {
                continue;
            };
            if span.wiki || !parsed.path.contains('/') {
                let base = parsed
                    .path
                    .rsplit('/')
                    .next()
                    .unwrap_or("")
                    .to_lowercase();
                if !base.is_empty() {
                    usage.bare_names.insert(base);
                }
            }
            if let Some(abs) = resolve_lexical(doc_dir, &parsed.path) {
                usage.paths.insert(path_key(&abs));
            }
        }
    }
    usage
}

fn find_assets_dir(dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy().eq_ignore_ascii_case("assets") {
            let path = entry.path();
            if is_real_dir(&path) {
                return Some(path);
            }
        }
    }
    None
}

fn relocate_scoped_assets(
    allowed: &AllowedPaths,
    old_doc: &Path,
    new_doc: &Path,
    moves: &mut Vec<PathMove>,
    moved_assets: &mut Vec<RelocatedAsset>,
    warnings: &mut Vec<String>,
) {
    let (Some(old_dir), Some(new_dir)) = (
        doc_scoped_asset_dir_path(old_doc),
        doc_scoped_asset_dir_path(new_doc),
    ) else {
        return;
    };
    if path_key(&old_dir) == path_key(&new_dir) || !is_real_dir(&old_dir) {
        return;
    }
    move_dir_merge(allowed, &old_dir, &new_dir, moves, moved_assets, warnings);
}

/// Migrate shared `assets/` images referenced only by the moving document
/// into the destination folder's `assets/`. Images still referenced by another
/// document stay where they are (the moved document's links are rewritten to
/// point back at the old folder by `rewrite_documents`).
fn migrate_exclusive_shared_assets(
    allowed: &AllowedPaths,
    source_doc: &Path,
    target_doc: &Path,
    restore: &[RelocatedAsset],
    moves: &mut Vec<PathMove>,
    moved_assets: &mut Vec<RelocatedAsset>,
    warnings: &mut Vec<String>,
) {
    let Some(old_dir) = source_doc.parent() else {
        return;
    };
    let Some(new_dir) = target_doc.parent() else {
        return;
    };
    let Some(source_assets_dir) = find_assets_dir(old_dir) else {
        return;
    };
    let Some(target_guard) = authorized_regular_file(allowed, target_doc) else {
        return;
    };
    let too_large = fs::metadata(&target_guard)
        .map(|meta| meta.len() > MAX_REWRITE_BYTES)
        .unwrap_or(false);
    if too_large {
        return;
    }
    let Ok(payload) = read_text_document(&target_guard) else {
        return;
    };
    if payload.is_large_file {
        return;
    }

    // Collect distinct local files in the source folder's shared `assets/`
    // referenced by the moving document.
    let mut candidates: HashMap<String, (PathBuf, Vec<String>)> = HashMap::new();
    for span in scan_local_refs(&payload.content) {
        let raw = &payload.content[span.start..span.end];
        let Some(parsed) = parse_ref(raw, span.wiki) else {
            continue;
        };
        let Some(old_target) = resolve_lexical(old_dir, &parsed.path) else {
            continue;
        };
        let Some(rel_in_assets) = relative_under(&old_target, &source_assets_dir) else {
            continue;
        };
        if rel_in_assets.is_empty() {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&old_target) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        let key = path_key(&old_target);
        candidates
            .entry(key)
            .or_insert_with(|| (old_target, rel_in_assets));
    }
    if candidates.is_empty() {
        return;
    }
    if !allowed.is_allowed(&source_assets_dir) {
        warnings.push(format!(
            "源资源文件夹不在授权范围内，未迁移资源：{}",
            display_root_path(&source_assets_dir)
        ));
        return;
    }

    let usage = collect_reference_use(
        allowed,
        &[path_key(source_doc), path_key(target_doc)],
    );
    let target_assets_dir = find_assets_dir(new_dir).unwrap_or_else(|| new_dir.join("assets"));

    let mut ordered: Vec<(PathBuf, Vec<String>)> = candidates.into_values().collect();
    ordered.sort_by(|left, right| left.0.cmp(&right.0));
    for (asset_path, rel_in_assets) in ordered {
        let asset_key = path_key(&asset_path);
        let file_name = asset_path
            .file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if usage.paths.contains(&asset_key) || usage.bare_names.contains(&file_name) {
            // Still used by another document: keep it in place.
            continue;
        }
        let hint_target = restore
            .iter()
            .find(|hint| path_key(Path::new(&hint.from)) == asset_key)
            .map(|hint| PathBuf::from(&hint.to));
        let destination = if let Some(restore_path) = hint_target {
            // Undo path: put the resource back under its original name unless
            // something else now occupies that path; never overwrite.
            if has_any_entry(&restore_path) {
                warnings.push(format!(
                    "原资源位置已被占用，未覆盖：{}",
                    display_root_path(&restore_path)
                ));
                continue;
            }
            if !allowed.is_allowed(&restore_path) {
                warnings.push(format!(
                    "原资源路径不在授权范围内，未恢复：{}",
                    display_root_path(&restore_path)
                ));
                continue;
            }
            restore_path
        } else {
            let desired = join_segments(&target_assets_dir, &rel_in_assets);
            let destination = if has_any_entry(&desired) {
                let name = desired
                    .file_name()
                    .map(|value| value.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let parent = desired.parent().unwrap_or(&target_assets_dir);
                if !parent.exists() {
                    fs::create_dir_all(parent).ok();
                }
                unique_path(parent, &name)
            } else {
                desired
            };
            if !allowed.is_allowed(&destination) {
                warnings.push(format!(
                    "目标资源路径不在授权范围内，未迁移：{}",
                    display_root_path(&asset_path)
                ));
                continue;
            }
            destination
        };
        match move_path_raw(&asset_path, &destination) {
            Ok(()) => record_move(&asset_path, &destination, moves, moved_assets),
            Err(err) => warnings.push(format!(
                "迁移资源失败：{}（{err}）",
                display_root_path(&asset_path)
            )),
        }
    }
}

/* ------------------------------------------------------------------------- */
/* Public entry points                                                       */
/* ------------------------------------------------------------------------- */

fn is_symlink_path(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}

pub fn relocate_after_rename(
    allowed: &AllowedPaths,
    old_link: &Path,
    new_link: &Path,
) -> RelocateOutcome {
    let mut outcome = RelocateOutcome::default();
    let mut moves: Vec<PathMove> = vec![PathMove {
        from: old_link.to_path_buf(),
        to: new_link.to_path_buf(),
    }];
    if is_markdown_path(old_link) && !is_real_dir(new_link) {
        if is_symlink_path(new_link) {
            outcome.warnings.push(format!(
                "符号链接文档未自动改写链接：{}",
                display_root_path(new_link)
            ));
        } else {
            relocate_scoped_assets(
                allowed,
                old_link,
                new_link,
                &mut moves,
                &mut outcome.moved_assets,
                &mut outcome.warnings,
            );
        }
    }
    outcome.updated_files = rewrite_documents(
        allowed,
        &moves,
        &[new_link.to_path_buf()],
        &mut outcome.warnings,
    );
    outcome
}

#[allow(dead_code)]
pub fn relocate_after_move(
    allowed: &AllowedPaths,
    source_link: &Path,
    target_link: &Path,
) -> RelocateOutcome {
    relocate_after_move_restoring(allowed, source_link, target_link, &[])
}

/// Like [`relocate_after_move`], with restore hints captured from the forward
/// move so an undo puts migrated assets back under their original path instead
/// of leaving a conflict suffix behind.
pub fn relocate_after_move_restoring(
    allowed: &AllowedPaths,
    source_link: &Path,
    target_link: &Path,
    restore: &[RelocatedAsset],
) -> RelocateOutcome {
    let mut outcome = RelocateOutcome::default();
    let mut moves: Vec<PathMove> = vec![PathMove {
        from: source_link.to_path_buf(),
        to: target_link.to_path_buf(),
    }];
    if is_markdown_path(source_link) {
        if is_symlink_path(target_link) {
            outcome.warnings.push(format!(
                "符号链接文档未自动改写链接：{}",
                display_root_path(target_link)
            ));
        } else {
            migrate_exclusive_shared_assets(
                allowed,
                source_link,
                target_link,
                restore,
                &mut moves,
                &mut outcome.moved_assets,
                &mut outcome.warnings,
            );
            relocate_scoped_assets(
                allowed,
                source_link,
                target_link,
                &mut moves,
                &mut outcome.moved_assets,
                &mut outcome.warnings,
            );
        }
    }
    outcome.updated_files = rewrite_documents(
        allowed,
        &moves,
        &[target_link.to_path_buf()],
        &mut outcome.warnings,
    );
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-relocate-{name}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    fn write(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    fn allowed_for(root: &Path) -> AllowedPaths {
        let mut allowed = AllowedPaths::default();
        allowed.grant(root).unwrap();
        allowed
    }

    #[test]
    fn rename_folder_rewrites_paths_through_old_folder_and_keeps_local_ones() {
        let root = temp_root("rename-folder");
        let old_folder = root.join("生活");
        let new_folder = root.join("新生活");
        fs::create_dir_all(old_folder.join("assets")).unwrap();
        write(&old_folder.join("assets/x.png"), "png");
        fs::create_dir_all(new_folder.join("assets")).unwrap();
        write(&new_folder.join("assets/x.png"), "png");
        let sibling = root.join("notes");
        fs::create_dir_all(&sibling).unwrap();

        let old_doc = old_folder.join("a.md");
        let new_doc = new_folder.join("a.md");
        write(&new_doc, "");
        let moves = vec![PathMove {
            from: old_folder.clone(),
            to: new_folder.clone(),
        }];

        // Path written through the old folder name from a sibling document.
        let raw = "![via](../生活/assets/x.png)\n![local](assets/x.png)\n";
        let result = rewrite_markdown_text(raw, &sibling.join("other.md"), &sibling.join("other.md"), &moves);
        assert_eq!(result.content, "![via](../新生活/assets/x.png)\n![local](assets/x.png)\n");

        // Inside the renamed folder: the relative reference stays identical.
        let inside = rewrite_markdown_text(raw, &old_doc, &new_doc, &moves);
        assert_eq!(inside.content, "![via](assets/x.png)\n![local](assets/x.png)\n");
        // The `assets/x.png` reference itself resolves to the moved folder and
        // keeps the same relative spelling, so it is not considered changed.
        let local = "![local](assets/x.png)\n";
        let local_inside = rewrite_markdown_text(local, &old_doc, &new_doc, &moves);
        assert!(!local_inside.changed);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scanner_skips_code_comments_frontmatter_and_preserves_titles() {
        let root = temp_root("scanner");
        let doc = root.join("a.md");
        write(&root.join("assets/x.png"), "png");
        write(&doc, "");
        let raw = concat!(
            "---\ncover: assets/x.png\n---\n",
            "![ok](assets/x.png \"title\")\n",
            "Inline `![code](assets/x.png)` stays.\n",
            "```md\n![fence](assets/x.png)\n```\n",
            "<!-- ![comment](assets/x.png) -->\n",
            "<img src=\"assets/x.png\" alt=\"x\">\n",
            "[ref]: assets/x.png \"t\"\n",
            "![[assets/x.png|200]]\n",
            "![remote](https://example.com/assets/x.png)\n",
            "![abs](/assets/x.png)\n",
            "![data](data:image/png;base64,AAA)\n",
        );
        let new_dir = root.join("moved");
        fs::create_dir_all(&new_dir).unwrap();
        let moves = vec![PathMove {
            from: doc.clone(),
            to: new_dir.join("a.md"),
        }];
        let result = rewrite_markdown_text(raw, &doc, &new_dir.join("a.md"), &moves);
        assert!(result.content.contains("cover: assets/x.png"), "frontmatter untouched");
        assert!(result.content.contains("`![code](assets/x.png)`"), "inline code untouched");
        assert!(result.content.contains("![fence](assets/x.png)"), "fence untouched");
        assert!(result.content.contains("<!-- ![comment](assets/x.png) -->"), "comment untouched");
        assert!(result.content.contains("![ok](../assets/x.png \"title\")"), "title preserved");
        assert!(result.content.contains("<img src=\"../assets/x.png\" alt=\"x\">"));
        assert!(result.content.contains("[ref]: ../assets/x.png \"t\""));
        assert!(result.content.contains("![[../assets/x.png|200]]"));
        assert!(result.content.contains("https://example.com/assets/x.png"));
        assert!(result.content.contains("![abs](/assets/x.png)"));
        assert!(result.content.contains("data:image/png;base64,AAA"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scanner_skips_indented_and_blockquoted_code_blocks() {
        let root = temp_root("scanner-blocks");
        let doc = root.join("a.md");
        write(&root.join("assets/indented.png"), "png");
        write(&root.join("assets/quoted.png"), "png");
        write(&root.join("assets/real.png"), "png");
        write(&doc, "");
        let raw = concat!(
            "    ![indented](assets/indented.png)\n",
            "\n",
            "> ~~~md\n",
            "> ![quoted](assets/quoted.png)\n",
            "> ~~~\n",
            "\n",
            "> > ```md\n",
            "> > ![nested](assets/quoted.png)\n",
            "> > ```\n",
            "\n",
            "![real](assets/real.png)\n",
            "正文\n",
            "    ![lazy](assets/indented.png)\n",
        );
        let new_dir = root.join("moved");
        fs::create_dir_all(&new_dir).unwrap();
        let moves = vec![PathMove {
            from: doc.clone(),
            to: new_dir.join("a.md"),
        }];
        let result = rewrite_markdown_text(raw, &doc, &new_dir.join("a.md"), &moves);
        assert!(
            result.content.contains("    ![indented](assets/indented.png)"),
            "indented code block untouched"
        );
        assert!(
            result.content.contains("> ![quoted](assets/quoted.png)"),
            "blockquote fence untouched"
        );
        assert!(
            result.content.contains("> > ![nested](assets/quoted.png)"),
            "nested blockquote fence untouched"
        );
        assert!(
            result.content.contains("![real](../assets/real.png)"),
            "real reference rewritten"
        );
        // A 4-space line continuing an open paragraph is not an indented code
        // block, so its reference is still rewritten.
        assert!(result.content.contains("![lazy](../assets/indented.png)"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scanner_skips_indented_code_after_thematic_breaks_and_setext_headings() {
        let root = temp_root("scanner-leaf-blocks");
        let doc = root.join("a.md");
        write(&root.join("assets/indented.png"), "png");
        write(&root.join("assets/also-indented.png"), "png");
        write(&root.join("assets/real.png"), "png");
        write(&doc, "");
        let raw = concat!(
            "***\n",
            "    ![indented](assets/indented.png)\n",
            "\n",
            "![real](assets/real.png)\n",
            "\n",
            "Title\n",
            "---\n",
            "    ![also-indented](assets/also-indented.png)\n",
            "\n",
            "Title\n",
            "===\n",
            "    ![indented](assets/indented.png)\n",
        );
        let new_dir = root.join("moved");
        fs::create_dir_all(&new_dir).unwrap();
        let moves = vec![PathMove {
            from: doc.clone(),
            to: new_dir.join("a.md"),
        }];
        let result = rewrite_markdown_text(raw, &doc, &new_dir.join("a.md"), &moves);
        assert!(
            result.content.contains("    ![indented](assets/indented.png)"),
            "indented code after thematic break/setext underline untouched"
        );
        assert!(
            result
                .content
                .contains("    ![also-indented](assets/also-indented.png)"),
            "indented code after setext underline untouched"
        );
        assert!(
            result.content.contains("![real](../assets/real.png)"),
            "real reference rewritten"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scanner_keeps_list_continuation_paragraphs_rewritable() {
        let root = temp_root("scanner-list-continuation");
        let doc = root.join("a.md");
        write(&root.join("assets/nested.png"), "png");
        write(&root.join("assets/x.png"), "png");
        write(&root.join("assets/real.png"), "png");
        write(&root.join("assets/code.png"), "png");
        write(&doc, "");
        let raw = concat!(
            "- outer\n",
            "  - inner\n",
            "\n",
            "    ![nested](assets/nested.png)\n",
            "\n",
            "![real](assets/real.png)\n",
            "\n",
            "- item\n",
            "\n",
            "    ![x](assets/x.png)\n",
            "\n",
            "10. item\n",
            "\n",
            "    ![x2](assets/x.png)\n",
            "\n",
            "- item\n",
            "\n",
            "      ![code](assets/code.png)\n",
        );
        let new_dir = root.join("moved");
        fs::create_dir_all(&new_dir).unwrap();
        let moves = vec![PathMove {
            from: doc.clone(),
            to: new_dir.join("a.md"),
        }];
        let result = rewrite_markdown_text(raw, &doc, &new_dir.join("a.md"), &moves);
        assert!(
            result
                .content
                .contains("    ![nested](../assets/nested.png)"),
            "nested list continuation paragraph rewritten"
        );
        assert!(
            result.content.contains("![real](../assets/real.png)"),
            "real reference rewritten"
        );
        assert!(
            result.content.contains("    ![x](../assets/x.png)"),
            "bullet continuation paragraph rewritten"
        );
        assert!(
            result.content.contains("    ![x2](../assets/x.png)"),
            "ordered list continuation paragraph rewritten"
        );
        assert!(
            result.content.contains("      ![code](assets/code.png)"),
            "six-space indented code inside list item untouched"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scanner_protects_fences_inside_wide_list_items_and_list_blockquotes() {
        let root = temp_root("scanner-list-fences");
        let doc = root.join("a.md");
        write(&root.join("assets/fenced.png"), "png");
        write(&root.join("assets/x.png"), "png");
        write(&root.join("assets/real.png"), "png");
        write(&doc, "");
        let raw = concat!(
            "- outer\n  - inner\n\n    ~~~\n    ![fenced](assets/fenced.png)\n    ~~~\n\n![real](assets/real.png)\n",
            "\n",
            "10. item\n\n    ~~~md\n    ![fenced](assets/fenced.png)\n    ~~~\n\n![real](assets/real.png)\n",
            "\n",
            "100. item\n\n     ~~~md\n     ![fenced](assets/fenced.png)\n     ~~~\n\n![real](assets/real.png)\n",
            "\n",
            "- outer\n  - inner\n\n    ````md\n    ![fenced](assets/fenced.png)\n    `````\n\n![real](assets/real.png)\n",
            "\n",
            "- outer\n  - inner\n\n    ```md\n    ![fenced](assets/fenced.png)\n\n![real](assets/real.png)\n",
            "\n",
            "10. item\n\n    > ~~~\n    > ![x](assets/x.png)\n    > ~~~\n\n![real](assets/real.png)\n",
        );
        let new_dir = root.join("moved");
        fs::create_dir_all(&new_dir).unwrap();
        let moves = vec![PathMove {
            from: doc.clone(),
            to: new_dir.join("a.md"),
        }];
        let result = rewrite_markdown_text(raw, &doc, &new_dir.join("a.md"), &moves);
        assert_eq!(
            result.content.matches("![fenced](assets/fenced.png)").count(),
            5,
            "fenced code content inside list items stays untouched"
        );
        assert_eq!(
            result.content.matches("> ![x](assets/x.png)").count(),
            1,
            "list blockquote fence content stays untouched"
        );
        assert_eq!(
            result.content.matches("![real](../assets/real.png)").count(),
            6,
            "real references outside fences are rewritten"
        );
        assert!(!result.content.contains("../assets/fenced.png"));
        assert!(!result.content.contains("../assets/x.png"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scanner_keeps_footnote_continuations_rewritable() {
        let root = temp_root("scanner-footnotes");
        let doc = root.join("a.md");
        write(&root.join("assets/x.png"), "png");
        write(&doc, "");
        let raw = concat!(
            "[^1]: footnote text\n    ![x](assets/x.png)\n\n",
            "[^1]: 脚注说明\n    第一段\n    ![x](assets/x.png)\n\n",
            "[^1]: 脚注说明\n\n    ![x](assets/x.png)\n\n",
            "[ref]: assets/ref.png extra words\n    ![x](assets/x.png)\n\n",
            "正文[^a]\n\n[^a]: 第一条 **说明**\n",
        );
        let new_dir = root.join("moved");
        fs::create_dir_all(&new_dir).unwrap();
        let moves = vec![PathMove {
            from: doc.clone(),
            to: new_dir.join("a.md"),
        }];
        let result = rewrite_markdown_text(raw, &doc, &new_dir.join("a.md"), &moves);
        assert_eq!(
            result.content.matches("![x](../assets/x.png)").count(),
            4,
            "footnote continuation images are rewritten"
        );
        assert!(result.content.contains("[ref]: assets/ref.png extra words"));
        assert!(result.content.contains("[^a]: 第一条 **说明**"));
        assert!(result.missing.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preserves_angle_brackets_encoding_query_fragment_and_crlf_free_content() {
        let root = temp_root("styles");
        write(&root.join("assets/图 片.png"), "png");
        fs::create_dir_all(root.join("其他")).unwrap();
        let doc = root.join("a.md");
        write(&doc, "");
        let raw = concat!(
            "![angle](<assets/图 片.png>)\n",
            "![pct](assets/%E5%9B%BE%20%E7%89%87.png?raw=1#frag)\n",
            "<img src='assets/图 片.png'>\n",
        );
        let moves = vec![PathMove {
            from: root.join("assets/图 片.png"),
            to: root.join("其他/图 片.png"),
        }];
        fs::rename(root.join("assets/图 片.png"), root.join("其他/图 片.png")).unwrap();
        let result = rewrite_markdown_text(raw, &doc, &doc, &moves);
        assert!(result.content.contains("![angle](<其他/图 片.png>)"));
        assert!(result.content.contains("![pct](%E5%85%B6%E4%BB%96/%E5%9B%BE%20%E7%89%87.png?raw=1#frag)"));
        assert!(result.content.contains("<img src='其他/图%20片.png'>"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_targets_are_reported_and_unchanged() {
        let root = temp_root("missing");
        let doc = root.join("a.md");
        write(&doc, "![missing](assets/none.png)\n");
        let result = rewrite_markdown_text(
            &fs::read_to_string(&doc).unwrap(),
            &doc,
            &doc,
            &[PathMove {
                from: doc.clone(),
                to: root.join("moved/a.md"),
            }],
        );
        assert!(!result.changed);
        assert_eq!(result.missing, vec!["assets/none.png".to_string()]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn move_document_migrates_exclusive_assets_and_keeps_shared_ones() {
        let root = temp_root("shared-assets");
        let src = root.join("src");
        let dest = root.join("dest");
        fs::create_dir_all(src.join("assets")).unwrap();
        fs::create_dir_all(&dest).unwrap();
        write(&src.join("assets/only.png"), "only");
        write(&src.join("assets/shared.png"), "shared");
        let src_doc = src.join("a.md");
        let dest_doc = dest.join("a.md");
        write(&src_doc, "![one](assets/only.png)\n![two](assets/shared.png)\n");
        write(&root.join("other.md"), "![shared](src/assets/shared.png)\n");
        fs::rename(&src_doc, &dest_doc).unwrap();
        let allowed = allowed_for(&root);

        let outcome = relocate_after_move(&allowed, &src_doc, &dest_doc);
        assert!(dest.join("assets/only.png").is_file());
        assert!(!src.join("assets/only.png").exists(), "exclusive asset moved away");
        assert!(src.join("assets/shared.png").is_file(), "shared asset stays");
        assert!(!dest.join("assets/shared.png").exists());
        let moved_content = fs::read_to_string(&dest_doc).unwrap();
        assert_eq!(
            moved_content,
            "![one](assets/only.png)\n![two](../src/assets/shared.png)\n"
        );
        assert_eq!(
            fs::read_to_string(root.join("other.md")).unwrap(),
            "![shared](src/assets/shared.png)\n"
        );
        assert!(outcome.updated_files.iter().any(|file| file.path.replace('\\', "/").ends_with("dest/a.md")));
        assert_eq!(outcome.moved_assets.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn move_document_conflict_uses_unique_suffix_and_undo_restores() {
        let root = temp_root("conflict-undo");
        let src = root.join("src");
        let dest = root.join("dest");
        fs::create_dir_all(src.join("assets")).unwrap();
        fs::create_dir_all(dest.join("assets")).unwrap();
        write(&src.join("assets/pic.png"), "src-pic");
        write(&dest.join("assets/pic.png"), "existing");
        let src_doc = src.join("a.md");
        let dest_doc = dest.join("a.md");
        write(&src_doc, "![p](assets/pic.png)\n");
        fs::rename(&src_doc, &dest_doc).unwrap();
        let allowed = allowed_for(&root);

        let outcome = relocate_after_move(&allowed, &src_doc, &dest_doc);
        assert!(dest.join("assets/pic (2).png").is_file());
        assert_eq!(fs::read_to_string(dest.join("assets/pic.png")).unwrap(), "existing");
        assert_eq!(
            fs::read_to_string(&dest_doc).unwrap(),
            "![p](assets/pic%20%282%29.png)\n"
        );

        let hints: Vec<RelocatedAsset> = outcome
            .moved_assets
            .iter()
            .map(|asset| RelocatedAsset {
                from: asset.to.clone(),
                to: asset.from.clone(),
            })
            .collect();
        // Undo: moving the document back migrates its exclusive image back to
        // the original name, and the existing destination file is never
        // overwritten.
        let undo_doc = src.join("a.md");
        fs::rename(&dest_doc, &undo_doc).unwrap();
        let undo = relocate_after_move_restoring(&allowed, &dest_doc, &undo_doc, &hints);
        let restored_content = fs::read_to_string(&undo_doc).unwrap();
        assert_eq!(restored_content, "![p](assets/pic.png)\n");
        assert_eq!(fs::read_to_string(src.join("assets/pic.png")).unwrap(), "src-pic");
        assert_eq!(fs::read_to_string(dest.join("assets/pic.png")).unwrap(), "existing");
        assert!(undo.moved_assets.iter().any(|asset| asset.to.ends_with("pic.png")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn scoped_asset_folder_follows_rename_and_move() {
        let root = temp_root("scoped");
        fs::create_dir_all(root.join("a.assets")).unwrap();
        write(&root.join("a.assets/pic.png"), "pic");
        let doc = root.join("a.md");
        write(&doc, "![p](a.assets/pic.png)\n");
        fs::rename(&doc, root.join("b.md")).unwrap();
        let allowed = allowed_for(&root);

        let outcome = relocate_after_rename(&allowed, &doc, &root.join("b.md"));
        assert!(root.join("b.assets/pic.png").is_file());
        assert!(!root.join("a.assets").exists());
        assert_eq!(fs::read_to_string(root.join("b.md")).unwrap(), "![p](b.assets/pic.png)\n");
        assert!(outcome.updated_files.iter().any(|file| file.path.ends_with("b.md")));

        // Move to a subfolder: the folder follows and the link changes.
        let dest = root.join("sub");
        fs::create_dir_all(&dest).unwrap();
        fs::rename(root.join("b.md"), dest.join("b.md")).unwrap();
        let moved = relocate_after_move(&allowed, &root.join("b.md"), &dest.join("b.md"));
        assert!(dest.join("b.assets/pic.png").is_file());
        assert!(!root.join("b.assets").exists());
        assert_eq!(
            fs::read_to_string(dest.join("b.md")).unwrap(),
            "![p](b.assets/pic.png)\n"
        );
        assert!(moved.moved_assets.iter().any(|asset| asset.to.ends_with("b.assets")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn folder_rename_rewrites_markdown_through_old_name_and_reports_file_writes() {
        let root = temp_root("folder-rename");
        fs::create_dir_all(root.join("生活/assets")).unwrap();
        fs::create_dir_all(root.join("notes")).unwrap();
        write(&root.join("生活/assets/x.png"), "png");
        write(&root.join("notes/ref.md"), "![x](../生活/assets/x.png)\n");
        write(&root.join("生活/a.md"), "![x](assets/x.png)\n");
        fs::rename(root.join("生活"), root.join("新生活")).unwrap();
        let allowed = allowed_for(&root);

        let outcome = relocate_after_rename(&allowed, &root.join("生活"), &root.join("新生活"));
        assert_eq!(
            fs::read_to_string(root.join("notes/ref.md")).unwrap(),
            "![x](../新生活/assets/x.png)\n"
        );
        assert_eq!(
            fs::read_to_string(root.join("新生活/a.md")).unwrap(),
            "![x](assets/x.png)\n"
        );
        // The document whose relative link resolved identically is not rewritten.
        assert_eq!(outcome.updated_files.len(), 1);
        assert!(outcome.updated_files[0].path.replace('\\', "/").ends_with("notes/ref.md"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preserves_gb18030_and_crlf_when_rewriting() {
        let root = temp_root("encoding");
        fs::create_dir_all(root.join("old")).unwrap();
        fs::create_dir_all(root.join("new")).unwrap();
        write(&root.join("new/x.png"), "png");
        let doc = root.join("old/a.md");
        // "![](../old/x.png)\r\n" in GB18030.
        let text = "![图](../old/x.png)\r\n第二行\r\n";
        let (encoded, _, _) = encoding_rs::GB18030.encode(text);
        write(&doc, "");
        fs::write(&doc, encoded.as_ref()).unwrap();
        let moves = vec![PathMove {
            from: root.join("old"),
            to: root.join("new"),
        }];
        fs::rename(root.join("old/a.md"), root.join("new/a.md")).unwrap();
        let allowed = allowed_for(&root);
        let written = rewrite_documents(&allowed, &moves, &[root.join("new/a.md")], &mut Vec::new());
        assert_eq!(written.len(), 1);
        let bytes = fs::read(root.join("new/a.md")).unwrap();
        let (decoded, _, _) = encoding_rs::GB18030.decode(&bytes);
        assert_eq!(decoded.as_ref(), "![图](x.png)\r\n第二行\r\n");
        let _ = fs::remove_dir_all(&root);
    }
}
