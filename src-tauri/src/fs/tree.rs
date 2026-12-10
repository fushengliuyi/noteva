use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::AppError;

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

const IGNORED_FILES: &[&str] = &[".DS_Store", "Thumbs.db"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub file_type: Option<String>,
    pub children: Option<Vec<FileNode>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootNode {
    pub path: String,
    pub label: String,
    pub missing: bool,
    pub children: Vec<FileNode>,
}

/// Noteva is a Markdown document workspace: only `.md` / `.markdown` are surfaced.
/// SQL, Python and other languages live inside fenced code blocks of a Markdown file.
pub fn detect_supported_file_type(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" => Some("md".to_string()),
        _ => None,
    }
}

pub fn scan_workspace_tree(
    root: &Path,
    include_all_files: bool,
) -> Result<Vec<FileNode>, AppError> {
    let canon_root = fs::canonicalize(root)?;
    let mut visited = HashSet::new();
    visited.insert(canon_root.clone());
    scan_dir(&canon_root, &canon_root, include_all_files, &mut visited, 0)
}

fn scan_dir(
    root: &Path,
    dir: &Path,
    include_all_files: bool,
    visited: &mut HashSet<PathBuf>,
    depth: usize,
) -> Result<Vec<FileNode>, AppError> {
    if depth > 16 {
        return Ok(Vec::new());
    }

    let mut nodes = Vec::new();
    let entries = fs::read_dir(dir)?;

    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.starts_with(".noteva-tmp-") || IGNORED_FILES.contains(&file_name.as_str()) {
            continue;
        }

        let path = entry.path();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };

        let rel_path = path
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| file_name.clone());

        if meta.is_dir() {
            if IGNORED_DIRS.contains(&file_name.as_str()) {
                continue;
            }
            if let Ok(canon) = fs::canonicalize(&path) {
                if !visited.insert(canon) {
                    continue;
                }
            }
            let children = scan_dir(root, &path, include_all_files, visited, depth + 1)?;
            nodes.push(FileNode {
                name: file_name,
                rel_path,
                is_dir: true,
                file_type: None,
                children: Some(children),
            });
        } else if meta.is_file() {
            let file_type = detect_supported_file_type(&path);
            if file_type.is_some() || include_all_files {
                nodes.push(FileNode {
                    name: file_name,
                    rel_path,
                    is_dir: false,
                    file_type,
                    children: None,
                });
            }
        }
    }

    nodes.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    Ok(nodes)
}

/// Lightweight extension-based kind for "open any file" mode.
/// Returns the lowercase extension (e.g. "md", "py", "png") or None when the file has none.
pub fn file_kind(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

/// Scan a folder for the editor-first mode: every file is listed (any format),
/// only well-known heavy folders are skipped.
pub fn scan_any_tree(root: &Path) -> Result<Vec<FileNode>, AppError> {
    let canon_root = fs::canonicalize(root)?;
    let mut visited = HashSet::new();
    visited.insert(canon_root.clone());
    scan_any_dir(&canon_root, &canon_root, &mut visited, 0)
}

fn scan_any_dir(
    root: &Path,
    dir: &Path,
    visited: &mut HashSet<PathBuf>,
    depth: usize,
) -> Result<Vec<FileNode>, AppError> {
    if depth > 16 {
        return Ok(Vec::new());
    }
    let mut nodes = Vec::new();
    for entry_res in fs::read_dir(dir)? {
        let Ok(entry) = entry_res else { continue };
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.starts_with(".noteva-tmp-") || IGNORED_FILES.contains(&file_name.as_str()) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        let rel_path = path
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| file_name.clone());

        if meta.is_dir() {
            if IGNORED_DIRS.contains(&file_name.as_str()) {
                continue;
            }
            if let Ok(canon) = fs::canonicalize(&path) {
                if !visited.insert(canon) {
                    continue;
                }
            }
            let children = scan_any_dir(root, &path, visited, depth + 1)?;
            nodes.push(FileNode {
                name: file_name,
                rel_path,
                is_dir: true,
                file_type: None,
                children: Some(children),
            });
        } else if meta.is_file() {
            nodes.push(FileNode {
                name: file_name,
                rel_path,
                is_dir: false,
                file_type: file_kind(&path),
                children: None,
            });
        }
    }
    nodes.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    Ok(nodes)
}
