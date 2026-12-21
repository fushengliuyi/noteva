use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::AppError;
use crate::fs::atomic::modified_ms;
use crate::fs::ignore::IgnoreStack;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub file_type: Option<String>,
    /// Last-modified timestamp (Unix ms); 0 when the platform reports none.
    pub modified_ms: u64,
    #[serde(default)]
    pub is_symlink: bool,
    #[serde(default)]
    pub link_broken: bool,
    pub children: Option<Vec<FileNode>>,
}

/// Lightweight extension-based kind for "open any file" mode.
/// Returns the lowercase extension (e.g. "md", "py", "png") or None when the file has none.
pub fn file_kind(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

/// True when the link's own non-following metadata identifies it as a
/// directory symlink or NTFS Junction (Windows sets the directory attribute on
/// the reparse metadata itself). Never touches the link's target.
#[cfg(windows)]
fn link_metadata_is_directory(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::FileTypeExt;
    meta.file_type().is_symlink_dir()
}

#[cfg(not(windows))]
fn link_metadata_is_directory(_meta: &fs::Metadata) -> bool {
    false
}

/// Scan a folder for the editor-first mode: every file is listed (any format),
/// only well-known heavy folders are skipped.
pub fn scan_any_tree(root: &Path) -> Result<Vec<FileNode>, AppError> {
    let canon_root = fs::canonicalize(root)?;
    let stack = IgnoreStack::for_root(&canon_root);
    let mut visited = HashSet::new();
    visited.insert(canon_root.clone());
    scan_any_dir(&canon_root, &canon_root, &stack, &mut visited, 0)
}

fn scan_any_dir(
    root: &Path,
    dir: &Path,
    stack: &IgnoreStack,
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
        let path = entry.path();
        if stack.should_skip_file(&path, &file_name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let entry_mtime = modified_ms(&meta);
        let rel_path = path
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| file_name.clone());

        if meta.file_type().is_symlink() {
            // Never follow directory symlinks or Windows Junctions: skip them
            // entirely so their children can never leak into the tree.
            match fs::canonicalize(&path) {
                Ok(canon_target) => {
                    // Check the containment boundary BEFORE touching any
                    // metadata of the resolved target: escaping links must not
                    // reveal even mtime or file kind.
                    let target_inside_root = canon_target.starts_with(root);
                    if link_metadata_is_directory(&meta) {
                        // Windows identifies directory links/Junctions from the
                        // link's own metadata, so escaping directory links are
                        // skipped without probing the outside target.
                        continue;
                    }
                    let target_ms = if target_inside_root {
                        match fs::metadata(&canon_target) {
                            Ok(target_meta) if target_meta.is_dir() => continue,
                            Ok(target_meta) => modified_ms(&target_meta),
                            Err(_) => {
                                nodes.push(FileNode {
                                    name: file_name,
                                    rel_path,
                                    is_dir: false,
                                    file_type: file_kind(&path),
                                    modified_ms: 0,
                                    is_symlink: true,
                                    link_broken: true,
                                    children: None,
                                });
                                continue;
                            }
                        }
                    } else {
                        0
                    };
                    nodes.push(FileNode {
                        name: file_name,
                        rel_path,
                        is_dir: false,
                        file_type: file_kind(&path),
                        modified_ms: target_ms,
                        is_symlink: true,
                        link_broken: false,
                        children: None,
                    });
                }
                Err(_) => nodes.push(FileNode {
                    name: file_name,
                    rel_path,
                    is_dir: false,
                    file_type: file_kind(&path),
                    modified_ms: 0,
                    is_symlink: true,
                    link_broken: true,
                    children: None,
                }),
            }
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
            let children = scan_any_dir(root, &path, &child_stack, visited, depth + 1)?;
            nodes.push(FileNode {
                name: file_name,
                rel_path,
                is_dir: true,
                file_type: None,
                modified_ms: entry_mtime,
                is_symlink: false,
                link_broken: false,
                children: Some(children),
            });
        } else if meta.is_file() {
            nodes.push(FileNode {
                name: file_name,
                rel_path,
                is_dir: false,
                file_type: file_kind(&path),
                modified_ms: entry_mtime,
                is_symlink: false,
                link_broken: false,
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    const VALID_TAG: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-tree-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(nodes: &[FileNode]) -> Vec<&str> {
        nodes.iter().map(|node| node.name.as_str()).collect()
    }

    fn remove_link(path: &Path) {
        let _ = fs::remove_file(path).or_else(|_| fs::remove_dir(path));
    }

    #[test]
    fn scan_skips_cache_dirs_with_valid_tag() {
        let root = temp_dir();
        fs::write(root.join("notes.md"), "# hi").unwrap();
        fs::create_dir_all(root.join("plain")).unwrap();
        fs::write(root.join("plain").join("inner.md"), "x").unwrap();
        fs::create_dir_all(root.join("cache").join("deep")).unwrap();
        fs::write(root.join("cache").join("CACHEDIR.TAG"), VALID_TAG).unwrap();
        fs::write(root.join("cache").join("hidden.md"), "x").unwrap();
        fs::write(root.join("cache").join("deep").join("more.md"), "x").unwrap();

        let nodes = scan_any_tree(&root).unwrap();
        assert_eq!(names(&nodes), vec!["plain", "notes.md"]);
        assert_eq!(names(nodes[0].children.as_ref().unwrap()), vec!["inner.md"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scan_keeps_dirs_with_invalid_or_non_file_tag() {
        let root = temp_dir();
        for (name, bytes) in [
            ("short", &VALID_TAG[..42]),
            ("wrong", b"Signature: 00000000000000000000000000000000".as_slice()),
        ] {
            fs::create_dir_all(root.join(name)).unwrap();
            fs::write(root.join(name).join("CACHEDIR.TAG"), bytes).unwrap();
            fs::write(root.join(name).join("note.md"), "x").unwrap();
        }
        fs::create_dir_all(root.join("dir-tag").join("CACHEDIR.TAG")).unwrap();
        fs::write(root.join("dir-tag").join("note.md"), "x").unwrap();
        fs::create_dir_all(root.join("none")).unwrap();
        fs::write(root.join("none").join("note.md"), "x").unwrap();

        let nodes = scan_any_tree(&root).unwrap();
        let mut listed = names(&nodes);
        listed.sort();
        assert_eq!(listed, vec!["dir-tag", "none", "short", "wrong"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scan_shows_root_contents_even_when_root_has_cache_tag() {
        let root = temp_dir();
        fs::write(root.join("CACHEDIR.TAG"), VALID_TAG).unwrap();
        fs::write(root.join("root.md"), "x").unwrap();
        fs::create_dir_all(root.join("marked")).unwrap();
        fs::write(root.join("marked").join("CACHEDIR.TAG"), VALID_TAG).unwrap();
        fs::write(root.join("marked").join("child.md"), "x").unwrap();
        fs::create_dir_all(root.join("plain")).unwrap();
        fs::write(root.join("plain").join("child.md"), "x").unwrap();

        let nodes = scan_any_tree(&root).unwrap();
        assert_eq!(names(&nodes), vec!["plain", "CACHEDIR.TAG", "root.md"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scan_keeps_builtin_ignored_dirs_and_files_skipped() {
        let root = temp_dir();
        for dir in [".git", "node_modules", "target", ".venv", "dist", "build", ".idea", ".vscode"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("hidden.md"), "x").unwrap();
        }
        fs::write(root.join(".DS_Store"), b"x").unwrap();
        fs::write(root.join("Thumbs.db"), b"x").unwrap();
        fs::write(root.join(".noteva-tmp-123"), b"x").unwrap();
        fs::write(root.join("visible.md"), "x").unwrap();

        let nodes = scan_any_tree(&root).unwrap();
        assert_eq!(names(&nodes), vec!["visible.md"]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scan_shows_root_even_when_parent_gitignore_matches_its_name() {
        let parent = temp_dir();
        fs::write(parent.join(".gitignore"), "out/\n").unwrap();
        let root = parent.join("out");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("note.md"), "x").unwrap();

        // Rules above the opened root are never read and the root itself is never skipped.
        let nodes = scan_any_tree(&root).unwrap();
        assert_eq!(names(&nodes), vec!["note.md"]);
        fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn scan_respects_git_exclude_and_nested_gitignore() {
        let root = temp_dir();
        fs::create_dir_all(root.join(".git/info")).unwrap();
        fs::write(root.join(".git/info/exclude"), "excluded-by-git/\n").unwrap();
        fs::write(root.join(".gitignore"), "*.log\n").unwrap();
        fs::create_dir_all(root.join("excluded-by-git")).unwrap();
        fs::write(root.join("excluded-by-git/hidden.md"), "x").unwrap();
        fs::write(root.join("debug.log"), "x").unwrap();
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("sub/.gitignore"), "generated/\n").unwrap();
        fs::create_dir_all(root.join("sub/generated")).unwrap();
        fs::write(root.join("sub/generated/hidden.md"), "x").unwrap();
        fs::write(root.join("sub/note.md"), "x").unwrap();

        let nodes = scan_any_tree(&root).unwrap();
        let top = names(&nodes);
        assert!(top.contains(&"sub"), "{top:?}");
        assert!(!top.contains(&"excluded-by-git"), "{top:?}");
        assert!(!top.contains(&"debug.log"), "{top:?}");
        let sub_node = nodes.iter().find(|node| node.name == "sub").unwrap();
        assert_eq!(
            names(sub_node.children.as_ref().unwrap()),
            vec![".gitignore", "note.md"]
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scan_skips_directory_links_junctions_and_flags_broken_links() {
        let root = temp_dir();
        let outside = temp_dir();
        fs::write(outside.join("secret.md"), "secret").unwrap();
        fs::create_dir_all(outside.join("nested")).unwrap();
        fs::write(outside.join("nested").join("leak.md"), "leak").unwrap();

        let escape_link = root.join("outside-junction");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &escape_link,
            &outside
        ));

        let internal = root.join("real-dir");
        fs::create_dir_all(&internal).unwrap();
        fs::write(internal.join("inside.md"), "x").unwrap();
        let internal_link = root.join("internal-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &internal_link,
            &internal
        ));

        let gone = root.join("gone-dir");
        fs::create_dir_all(&gone).unwrap();
        let dead_link = root.join("dead-link");
        assert!(crate::allowed::test_support::try_create_dir_link(
            &dead_link,
            &gone
        ));
        fs::remove_dir(&gone).unwrap();

        let nodes = scan_any_tree(&root).unwrap();
        // Windows classifies directory links/Junctions from the link's own
        // metadata, so both working directory links are skipped without
        // probing their targets. Unix cannot tell a directory symlink from a
        // file symlink without following it, so an escaping directory symlink
        // is listed as a non-directory link node with zeroed metadata and is
        // never traversed; the in-root directory symlink is still skipped.
        #[cfg(windows)]
        assert_eq!(names(&nodes), vec!["real-dir", "dead-link"]);
        #[cfg(unix)]
        assert_eq!(
            names(&nodes),
            vec!["real-dir", "dead-link", "outside-junction"]
        );
        for node in &nodes {
            assert!(
                !node.is_symlink || node.name == "dead-link" || node.name == "outside-junction",
                "unexpected symlink node {}",
                node.name
            );
            if let Some(children) = &node.children {
                let child_names = names(children);
                assert!(!child_names.contains(&"secret.md"), "{child_names:?}");
                assert!(!child_names.contains(&"leak.md"), "{child_names:?}");
            }
        }
        #[cfg(unix)]
        {
            let escape = nodes
                .iter()
                .find(|node| node.name == "outside-junction")
                .unwrap();
            assert!(escape.is_symlink);
            assert!(!escape.link_broken);
            assert!(!escape.is_dir);
            assert_eq!(escape.modified_ms, 0);
            assert!(escape.children.is_none());
        }
        let dead = nodes.iter().find(|node| node.name == "dead-link").unwrap();
        assert!(dead.is_symlink);
        assert!(dead.link_broken);
        assert!(!dead.is_dir);
        assert_eq!(dead.modified_ms, 0);
        assert!(dead.children.is_none());

        // The real internal directory still lists its own child.
        let real_dir = nodes.iter().find(|node| node.name == "real-dir").unwrap();
        assert_eq!(
            names(real_dir.children.as_ref().unwrap()),
            vec!["inside.md"]
        );

        remove_link(&dead_link);
        remove_link(&internal_link);
        remove_link(&escape_link);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn scan_lists_file_links_with_target_metadata_and_zeroes_escaping_links() {
        let root = temp_dir();
        let outside = temp_dir();
        let real = root.join("real.md");
        fs::write(&real, "content").unwrap();
        let link = root.join("link.md");
        if !crate::allowed::test_support::try_create_file_symlink(&link, &real) {
            crate::allowed::test_support::assert_symlink_decision_fallback();
            let _ = fs::remove_dir_all(&root);
            let _ = fs::remove_dir_all(&outside);
            return;
        }

        let outside_file = outside.join("secret.md");
        fs::write(&outside_file, "secret").unwrap();
        let escape_link = root.join("escape.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &escape_link,
            &outside_file
        ));
        let dead_link = root.join("dead.md");
        assert!(crate::allowed::test_support::try_create_file_symlink(
            &dead_link,
            &root.join("missing.md")
        ));

        let nodes = scan_any_tree(&root).unwrap();
        assert_eq!(
            names(&nodes),
            vec!["dead.md", "escape.md", "link.md", "real.md"]
        );

        let dead = &nodes[0];
        assert!(dead.is_symlink);
        assert!(dead.link_broken);
        assert_eq!(dead.modified_ms, 0);
        assert!(!dead.is_dir);

        let escape = &nodes[1];
        assert!(escape.is_symlink);
        assert!(!escape.link_broken);
        assert_eq!(escape.modified_ms, 0);

        let linked = &nodes[2];
        assert!(linked.is_symlink);
        assert!(!linked.link_broken);
        assert!(!linked.is_dir);
        assert_eq!(linked.rel_path, "link.md");
        assert_eq!(
            linked.modified_ms,
            modified_ms(&fs::metadata(&real).unwrap())
        );

        let normal = &nodes[3];
        assert!(!normal.is_symlink);
        assert!(!normal.link_broken);

        remove_link(&dead_link);
        remove_link(&escape_link);
        remove_link(&link);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}
