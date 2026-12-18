use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::AppError;
use crate::fs::atomic::read_text_for_search;
use crate::fs::tree::file_kind;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "target",
    ".idea",
    ".vscode",
];
const MAX_MATCHES: usize = 200;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub root_path: String,
    pub rel_path: String,
    pub file_name: String,
    pub file_type: String,
    pub line: usize,
    pub column: usize,
    pub preview: String,
}

pub fn search_workspace(root: &Path, query: &str) -> Result<Vec<SearchMatch>, AppError> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let canon_root = fs::canonicalize(root)?;
    let mut visited = HashSet::new();
    visited.insert(canon_root.clone());
    let mut results = Vec::new();
    walk_and_search(&canon_root, &canon_root, &needle, &mut visited, &mut results, 0)?;
    Ok(results)
}

fn walk_and_search(
    root: &Path,
    dir: &Path,
    needle: &str,
    visited: &mut HashSet<PathBuf>,
    results: &mut Vec<SearchMatch>,
    depth: usize,
) -> Result<(), AppError> {
    if depth > 16 || results.len() >= MAX_MATCHES {
        return Ok(());
    }
    for entry_res in fs::read_dir(dir)? {
        if results.len() >= MAX_MATCHES {
            break;
        }
        let Ok(entry) = entry_res else { continue };
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.starts_with(".noteva-tmp-") {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            if IGNORED_DIRS.contains(&file_name.as_str()) {
                continue;
            }
            if let Ok(canon) = fs::canonicalize(&path) {
                if !visited.insert(canon) {
                    continue;
                }
            }
            walk_and_search(root, &path, needle, visited, results, depth + 1)?;
        } else if meta.is_file() && meta.len() <= 5 * 1024 * 1024 {
            let Some(file_type) = file_kind(&path) else {
                continue;
            };
            // Editor-first mode: search any text file; binaries are skipped by the reader.
            // This path skips SHA-256/EOL work — search only needs the decoded text.
            let Ok(content) = read_text_for_search(&path) else {
                continue;
            };
            let rel_path = path
                .strip_prefix(root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| file_name.clone());
            for (idx, line) in content.lines().enumerate() {
                let lower = line.to_lowercase();
                if let Some(byte_col) = lower.find(needle) {
                    // `find` returns a UTF-8 byte offset; report a 1-based
                    // character column so CJK lines don't overshoot 3x.
                    let column = lower[..byte_col].chars().count() + 1;
                    let preview: String = line.trim().chars().take(160).collect();
                    results.push(SearchMatch {
                        root_path: String::new(),
                        rel_path: rel_path.clone(),
                        file_name: file_name.clone(),
                        file_type: file_type.clone(),
                        line: idx + 1,
                        column,
                        preview,
                    });
                    if results.len() >= MAX_MATCHES {
                        break;
                    }
                }
            }
        }
    }
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_character_column_for_cjk_lines() {
        let dir = std::env::temp_dir().join(format!("noteva-search-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("note.md"),
            "第一行\n你好世界 hello 你好世界\n",
        )
        .unwrap();
        let matches = search_workspace(&dir, "世界").unwrap();
        assert_eq!(matches.len(), 1);
        // Two CJK characters precede the hit in the lowercased line.
        assert_eq!(matches[0].line, 2);
        assert_eq!(matches[0].column, 3);
        let hello = search_workspace(&dir, "HELLO").unwrap();
        assert_eq!(hello.len(), 1);
        assert_eq!(hello[0].column, 6);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
