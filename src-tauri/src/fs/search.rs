use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::AppError;
use crate::fs::atomic::read_text_for_search;
use crate::fs::ignore::IgnoreStack;
use crate::fs::tree::file_kind;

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
    let stack = IgnoreStack::for_root(&canon_root);
    let mut visited = HashSet::new();
    visited.insert(canon_root.clone());
    let mut results = Vec::new();
    walk_and_search(
        &canon_root,
        &canon_root,
        &stack,
        &needle,
        &mut visited,
        &mut results,
        0,
    )?;
    Ok(results)
}

fn collect_matches(
    results: &mut Vec<SearchMatch>,
    root: &Path,
    path: &Path,
    file_name: &str,
    file_type: &str,
    content: &str,
    needle: &str,
) {
    let rel_path = path
        .strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| file_name.to_string());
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
                file_name: file_name.to_string(),
                file_type: file_type.to_string(),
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

fn walk_and_search(
    root: &Path,
    dir: &Path,
    stack: &IgnoreStack,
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
        let path = entry.path();
        if stack.should_skip_file(&path, &file_name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.file_type().is_symlink() {
            // Never read broken links, escaping links, or directory links /
            // Junctions. A valid file link inside the root reads its target
            // but reports matches under the link's own relative path.
            let Ok(canon_target) = fs::canonicalize(&path) else { continue };
            if !canon_target.starts_with(root) {
                continue;
            }
            let Ok(target_meta) = fs::metadata(&canon_target) else { continue };
            if !target_meta.is_file() || target_meta.len() > 5 * 1024 * 1024 {
                continue;
            }
            let Some(file_type) = file_kind(&path) else {
                continue;
            };
            let Ok(content) = read_text_for_search(&canon_target) else {
                continue;
            };
            collect_matches(
                results, root, &path, &file_name, &file_type, &content, needle,
            );
            continue;
        }
        if meta.is_dir() {
            if stack.should_skip_dir(&path, &file_name) {
                continue;
            }
            if let Ok(canon) = fs::canonicalize(&path) {
                if !visited.insert(canon) {
                    continue;
                }
            }
            let child_stack = stack.enter_dir(&path);
            walk_and_search(root, &path, &child_stack, needle, visited, results, depth + 1)?;
        } else if meta.is_file() && meta.len() <= 5 * 1024 * 1024 {
            let Some(file_type) = file_kind(&path) else {
                continue;
            };
            // Editor-first mode: search any text file; binaries are skipped by the reader.
            // This path skips SHA-256/EOL work — search only needs the decoded text.
            let Ok(content) = read_text_for_search(&path) else {
                continue;
            };
            collect_matches(
                results, root, &path, &file_name, &file_type, &content, needle,
            );
        }
    }
    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    fn remove_link(path: &Path) {
        let _ = fs::remove_file(path).or_else(|_| fs::remove_dir(path));
    }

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

    #[test]
    fn skips_cache_dirs_with_valid_tag() {
        let dir = std::env::temp_dir().join(format!("noteva-search-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("cache").join("deep")).unwrap();
        std::fs::write(
            dir.join("cache").join("CACHEDIR.TAG"),
            b"Signature: 8a477f597d28d172789f06886806bc55",
        )
        .unwrap();
        std::fs::write(dir.join("cache").join("hidden.md"), "needle inside cache\n").unwrap();
        std::fs::write(
            dir.join("cache").join("deep").join("more.md"),
            "needle deeper inside cache\n",
        )
        .unwrap();
        std::fs::write(dir.join("visible.md"), "needle in visible\n").unwrap();

        let matches = search_workspace(&dir, "needle").unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].rel_path, "visible.md");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn keeps_root_contents_when_root_has_cache_tag() {
        let dir = std::env::temp_dir().join(format!("noteva-search-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("marked")).unwrap();
        std::fs::write(
            dir.join("CACHEDIR.TAG"),
            b"Signature: 8a477f597d28d172789f06886806bc55",
        )
        .unwrap();
        std::fs::write(
            dir.join("marked").join("CACHEDIR.TAG"),
            b"Signature: 8a477f597d28d172789f06886806bc55",
        )
        .unwrap();
        std::fs::write(dir.join("marked").join("hidden.md"), "needle marked\n").unwrap();
        std::fs::write(dir.join("root.md"), "needle root\n").unwrap();

        let matches = search_workspace(&dir, "needle").unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].rel_path, "root.md");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn skips_builtin_ignored_dirs() {
        let dir = std::env::temp_dir().join(format!("noteva-search-{}", uuid::Uuid::new_v4()));
        for ignored in ["node_modules", ".git", "target", ".venv", "dist"] {
            std::fs::create_dir_all(dir.join(ignored)).unwrap();
            std::fs::write(dir.join(ignored).join("cache.md"), "needle ignored\n").unwrap();
        }
        std::fs::create_dir_all(dir.join("notes")).unwrap();
        std::fs::write(dir.join("notes").join("ok.md"), "needle ok\n").unwrap();

        let matches = search_workspace(&dir, "needle").unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].rel_path, "notes/ok.md");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn skips_directory_links_junctions_and_escaping_content() {
        let dir = std::env::temp_dir().join(format!("noteva-search-{}", uuid::Uuid::new_v4()));
        let outside = std::env::temp_dir().join(format!("noteva-search-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.md"), "needle outside\n").unwrap();

        let outside_link = dir.join("outside-junction");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &outside_link,
            &outside
        ));
        fs::create_dir_all(dir.join("notes")).unwrap();
        fs::write(dir.join("notes").join("ok.md"), "needle inside\n").unwrap();

        let gone = dir.join("gone");
        fs::create_dir_all(&gone).unwrap();
        let dead_link = dir.join("dead-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &dead_link,
            &gone
        ));
        fs::remove_dir(&gone).unwrap();

        let matches = search_workspace(&dir, "needle").unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].rel_path, "notes/ok.md");

        remove_link(&dead_link);
        remove_link(&outside_link);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn follows_only_authorized_file_links_and_skips_broken_or_escaping_links() {
        let dir = std::env::temp_dir().join(format!("noteva-search-{}", uuid::Uuid::new_v4()));
        let outside = std::env::temp_dir().join(format!("noteva-search-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let real = dir.join("real.md");
        fs::write(&real, "needle real\n").unwrap();
        let link = dir.join("alias.md");
        if !crate::allowed::test_support::try_create_file_symlink(&link, &real) {
            crate::allowed::test_support::assert_symlink_decision_fallback();
            let _ = fs::remove_dir_all(&dir);
            let _ = fs::remove_dir_all(&outside);
            return;
        }

        let outside_file = outside.join("secret.md");
        fs::write(&outside_file, "needle outside\n").unwrap();
        let escape_link = dir.join("escape.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &escape_link,
            &outside_file
        ));
        let dead_link = dir.join("dead.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &dead_link,
            &dir.join("missing.md")
        ));

        let matches = search_workspace(&dir, "needle").unwrap();
        let mut rels: Vec<&str> = matches.iter().map(|m| m.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(rels, vec!["alias.md", "real.md"]);
        assert!(matches
            .iter()
            .all(|m| m.preview.contains("needle real")));
        assert!(matches
            .iter()
            .all(|m| m.file_name == "alias.md" || m.file_name == "real.md"));

        remove_link(&dead_link);
        remove_link(&escape_link);
        remove_link(&link);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }
}
