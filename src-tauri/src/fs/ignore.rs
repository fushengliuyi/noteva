//! Unified directory/file ignore rules shared by the folder tree, workspace
//! search and unused-asset scan. Built-in heavy folders and the `CACHEDIR.TAG`
//! cache-directory marker live here so every walker agrees on what to skip.
//! Layered rule files (`.gitignore` / `.git/info/exclude`) extend the same
//! `IgnoreStack` interface.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use ignore::gitignore::{Gitignore, GitignoreBuilder};

/// Well-known heavy folders that are always skipped during scans.
pub(crate) const IGNORED_DIRS: &[&str] = &[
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

/// OS thumbnail files that are always skipped during scans.
pub(crate) const IGNORED_FILES: &[&str] = &[".DS_Store", "Thumbs.db"];

const TEMP_FILE_PREFIX: &str = ".noteva-tmp-";
const CACHEDIR_TAG_NAME: &str = "CACHEDIR.TAG";
/// The 43-byte header defined by the CACHEDIR.TAG specification.
const CACHEDIR_SIGNATURE: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";
/// Rule files (`.gitignore`, `.git/info/exclude`) are bounded so a giant or
/// corrupted file can never slow a scan or hide notes unexpectedly.
const MAX_IGNORE_FILE_BYTES: u64 = 64 * 1024;

pub(crate) fn is_temp_file_name(name: &str) -> bool {
    name.starts_with(TEMP_FILE_PREFIX)
}

pub(crate) fn is_ignored_file_name(name: &str) -> bool {
    is_temp_file_name(name) || IGNORED_FILES.contains(&name)
}

/// Whether `dir` is marked as a cache directory by a valid `CACHEDIR.TAG`:
/// a regular, non-symlink file whose first 43 bytes exactly match the spec
/// signature. Missing, truncated, unreadable, non-file or mismatched markers
/// all return `false`.
pub(crate) fn is_cache_dir(dir: &Path) -> bool {
    let tag_path = dir.join(CACHEDIR_TAG_NAME);
    let Ok(meta) = fs::symlink_metadata(&tag_path) else {
        return false;
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return false;
    }
    let Ok(file) = File::open(&tag_path) else {
        return false;
    };
    let mut header = [0u8; 43];
    if file.take(43).read_exact(&mut header).is_err() {
        return false;
    }
    header.as_slice() == CACHEDIR_SIGNATURE
}

/// Read a small UTF-8 rule/metadata file: regular, non-symlink file no larger
/// than 64 KiB. Missing, oversized, non-UTF-8 or unreadable files return None.
fn read_capped_utf8(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return None;
    }
    if meta.len() > MAX_IGNORE_FILE_BYTES {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_IGNORE_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_IGNORE_FILE_BYTES {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// Build a matcher for one rule file rooted at `dir`. A malformed rule line
/// drops the whole file so a broken rule file cannot partially hide notes.
fn build_rule_matcher(dir: &Path, path: &Path) -> Option<Gitignore> {
    let text = read_capped_utf8(path)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let mut builder = GitignoreBuilder::new(dir);
    for line in text.lines() {
        if builder
            .add_line(Some(path.to_path_buf()), line)
            .is_err()
        {
            return None;
        }
    }
    builder.build().ok()
}

/// Locate the `info/exclude` file belonging to `dir`, supporting both a normal
/// `.git` directory and a worktree/submodule `.git` file (`gitdir: ...`,
/// optionally redirected through a `commondir` file). Pure path discovery:
/// nothing is read beyond the bounded `gitdir`/`commondir` pointers.
fn git_exclude_file(dir: &Path) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;
    if meta.is_dir() {
        return Some(dot_git.join("info").join("exclude"));
    }
    if !meta.is_file() {
        return None;
    }
    let text = read_capped_utf8(&dot_git)?;
    let pointer = text.lines().next()?.trim();
    let raw_gitdir = pointer.strip_prefix("gitdir:")?.trim();
    if raw_gitdir.is_empty() {
        return None;
    }
    let raw_gitdir = Path::new(raw_gitdir);
    let gitdir = if raw_gitdir.is_absolute() {
        raw_gitdir.to_path_buf()
    } else {
        dir.join(raw_gitdir)
    };
    let commondir = read_capped_utf8(&gitdir.join("commondir")).and_then(|text| {
        let line = text.lines().next()?.trim();
        if line.is_empty() {
            return None;
        }
        let raw = Path::new(line);
        Some(if raw.is_absolute() {
            raw.to_path_buf()
        } else {
            gitdir.join(raw)
        })
    });
    let base = commondir.unwrap_or(gitdir);
    Some(base.join("info").join("exclude"))
}

/// Rule files of one directory level. Within a level `.gitignore` is checked
/// before `.git/info/exclude`, so a `.gitignore` negation can re-include a
/// path excluded by `exclude`.
#[derive(Debug, Clone)]
struct IgnoreLevel {
    exclude: Option<Gitignore>,
    gitignore: Option<Gitignore>,
}

impl IgnoreLevel {
    fn load(dir: &Path) -> Option<Self> {
        let exclude = git_exclude_file(dir).and_then(|path| build_rule_matcher(dir, &path));
        let gitignore = build_rule_matcher(dir, &dir.join(".gitignore"));
        if exclude.is_none() && gitignore.is_none() {
            return None;
        }
        Some(Self {
            exclude,
            gitignore,
        })
    }

    /// `Some(true)` = ignored, `Some(false)` = whitelisted, `None` = no rule.
    fn matches(&self, path: &Path, is_dir: bool) -> Option<bool> {
        if let Some(gitignore) = &self.gitignore {
            let matched = gitignore.matched(path, is_dir);
            if matched.is_ignore() {
                return Some(true);
            }
            if matched.is_whitelist() {
                return Some(false);
            }
        }
        if let Some(exclude) = &self.exclude {
            let matched = exclude.matched(path, is_dir);
            if matched.is_ignore() {
                return Some(true);
            }
            if matched.is_whitelist() {
                return Some(false);
            }
        }
        None
    }
}

/// Layered ignore evaluator shared by `tree`, `search` and `assets`.
///
/// A stack is created once for the scan root and extended via `enter_dir`
/// before descending into a child directory. Each level layers that
/// directory's `.git/info/exclude` and `.gitignore` on top of its parents;
/// deeper rules win over shallower ones and the last matching rule inside one
/// file wins (including `!` negation). Only rule files inside the scan root
/// are ever read: parent directories above the root and global git excludes
/// are never consulted. The root itself is never passed to `should_skip_*`,
/// so an explicitly opened folder is always shown in full even when it carries
/// a `CACHEDIR.TAG` or matches a rule.
#[derive(Debug, Clone, Default)]
pub(crate) struct IgnoreStack {
    /// Levels from the scan root (shallowest) down to the current directory.
    levels: Vec<IgnoreLevel>,
}

impl IgnoreStack {
    /// Root-level stack; only used to evaluate child entries.
    pub(crate) fn for_root(canon_root: &Path) -> Self {
        let mut stack = Self::default();
        if let Some(level) = IgnoreLevel::load(canon_root) {
            stack.levels.push(level);
        }
        stack
    }

    /// Stack to use while walking entries inside `dir`.
    pub(crate) fn enter_dir(&self, dir: &Path) -> Self {
        let mut next = self.clone();
        if let Some(level) = IgnoreLevel::load(dir) {
            next.levels.push(level);
        }
        next
    }

    /// Whether the child directory `dir` (entry name `name`) and its whole
    /// subtree should be skipped.
    pub(crate) fn should_skip_dir(&self, dir: &Path, name: &str) -> bool {
        if IGNORED_DIRS.contains(&name) || is_cache_dir(dir) {
            return true;
        }
        self.rules_match(dir, true)
    }

    /// Whether the child file `path` (entry name `name`) should be skipped.
    pub(crate) fn should_skip_file(&self, path: &Path, name: &str) -> bool {
        if is_ignored_file_name(name) {
            return true;
        }
        self.rules_match(path, false)
    }

    fn rules_match(&self, path: &Path, is_dir: bool) -> bool {
        for level in self.levels.iter().rev() {
            if let Some(decision) = level.matches(path, is_dir) {
                return decision;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-ignore-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn canon_dir() -> PathBuf {
        let dir = temp_dir();
        fs::canonicalize(&dir).unwrap()
    }

    fn write_file(path: &Path, text: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, text).unwrap();
    }

    fn write_tag(dir: &Path, bytes: &[u8]) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(CACHEDIR_TAG_NAME), bytes).unwrap();
    }

    #[test]
    fn signature_is_exactly_43_bytes() {
        assert_eq!(CACHEDIR_SIGNATURE.len(), 43);
    }

    #[test]
    fn detects_valid_cachedir_tag() {
        let root = temp_dir();
        let exact = root.join("exact");
        write_tag(&exact, CACHEDIR_SIGNATURE);
        assert!(is_cache_dir(&exact));

        // The spec only fixes the first 43 bytes; trailing metadata is allowed.
        let extended = root.join("extended");
        let mut bytes = CACHEDIR_SIGNATURE.to_vec();
        bytes.extend_from_slice(b"\n# trailing text\n");
        write_tag(&extended, &bytes);
        assert!(is_cache_dir(&extended));

        assert!(!is_cache_dir(&root.join("missing")));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_invalid_or_non_file_cachedir_tags() {
        let root = temp_dir();

        let short = root.join("short");
        write_tag(&short, &CACHEDIR_SIGNATURE[..42]);
        assert!(!is_cache_dir(&short));

        let wrong = root.join("wrong");
        write_tag(&wrong, b"Signature: 00000000000000000000000000000000");
        assert!(!is_cache_dir(&wrong));

        let dir_tag = root.join("dir-tag");
        fs::create_dir_all(dir_tag.join(CACHEDIR_TAG_NAME)).unwrap();
        assert!(!is_cache_dir(&dir_tag));

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn builtin_names_are_skipped_by_the_stack() {
        let root = Path::new("/unused");
        let stack = IgnoreStack::for_root(root);
        let child = stack.enter_dir(root);
        for name in IGNORED_DIRS {
            let candidate = root.join(name);
            assert!(child.should_skip_dir(&candidate, name));
        }
        assert!(!child.should_skip_dir(&root.join("notes"), "notes"));
        let candidate = root.join("candidate");
        assert!(child.should_skip_file(&candidate, ".DS_Store"));
        assert!(child.should_skip_file(&candidate, "Thumbs.db"));
        assert!(child.should_skip_file(&candidate, ".noteva-tmp-abc"));
        assert!(!child.should_skip_file(&root.join("note.md"), "note.md"));
    }

    #[test]
    fn root_gitignore_applies_recursively_and_respects_negation() {
        let root = canon_dir();
        write_file(
            &root.join(".gitignore"),
            "out/\n/local-build\n**/generated/\n**/keep*/\n!keep/\n",
        );
        let stack = IgnoreStack::for_root(&root);

        assert!(stack.should_skip_dir(&root.join("out"), "out"));
        assert!(stack.should_skip_dir(&root.join("local-build"), "local-build"));
        assert!(!stack.should_skip_dir(&root.join("keep"), "keep"));
        assert!(stack.should_skip_dir(&root.join("keep-other"), "keep-other"));
        assert!(!stack.should_skip_dir(&root.join("notes"), "notes"));
        assert!(!stack.should_skip_file(&root.join("note.md"), "note.md"));

        // `**/generated/` matches at any depth, while `/local-build` stays anchored.
        let sub = root.join("sub");
        let sub_stack = stack.enter_dir(&sub);
        assert!(sub_stack.should_skip_dir(&sub.join("generated"), "generated"));
        assert!(!sub_stack.should_skip_dir(&sub.join("local-build"), "local-build"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn nested_gitignore_overrides_parent_and_later_lines_win() {
        let root = canon_dir();
        // No `.git` anywhere: plain folders still honor `.gitignore`.
        write_file(
            &root.join(".gitignore"),
            "*.log\nsecret.md\n!secret.md\nbuild-*/\n",
        );
        let stack = IgnoreStack::for_root(&root);
        assert!(stack.should_skip_file(&root.join("debug.log"), "debug.log"));
        assert!(!stack.should_skip_file(&root.join("secret.md"), "secret.md"));
        assert!(stack.should_skip_dir(&root.join("build-temp"), "build-temp"));
        // File-level rules never hide markdown notes or ordinary folders.
        assert!(!stack.should_skip_file(&root.join("note.md"), "note.md"));
        assert!(!stack.should_skip_dir(&root.join("notes"), "notes"));

        let sub = root.join("sub");
        write_file(&sub.join(".gitignore"), "!important.log\n*.tmp\nkeep.md\n");
        let sub_stack = stack.enter_dir(&sub);
        assert!(!sub_stack.should_skip_file(&sub.join("important.log"), "important.log"));
        assert!(sub_stack.should_skip_file(&sub.join("other.log"), "other.log"));
        assert!(sub_stack.should_skip_file(&sub.join("scratch.tmp"), "scratch.tmp"));
        assert!(sub_stack.should_skip_file(&sub.join("keep.md"), "keep.md"));
        // The parent stack is not mutated by entering the child.
        assert!(stack.should_skip_file(&sub.join("important.log"), "important.log"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn git_dir_exclude_is_lower_priority_than_same_level_gitignore() {
        let root = canon_dir();
        write_file(&root.join(".git/info/exclude"), "*.tmp\nsecret.md\nexcluded-dir/\n");
        write_file(&root.join(".gitignore"), "!secret.md\n");
        let stack = IgnoreStack::for_root(&root);

        assert!(stack.should_skip_file(&root.join("scratch.tmp"), "scratch.tmp"));
        assert!(stack.should_skip_dir(&root.join("excluded-dir"), "excluded-dir"));
        // `.gitignore` in the same directory can re-include an excluded path.
        assert!(!stack.should_skip_file(&root.join("secret.md"), "secret.md"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn worktree_git_file_reads_gitdir_and_commondir_excludes() {
        let base = canon_dir();

        // `.git` file pointing at a relative gitdir with its own info/exclude.
        let repo = base.join("repo");
        write_file(&repo.join(".git"), "gitdir: ../gitstore/worktrees/wt\n");
        let gitdir = base.join("gitstore/worktrees/wt");
        write_file(&gitdir.join("info/exclude"), "wt-excluded/\n*.wt\n");
        let stack = IgnoreStack::for_root(&repo);
        assert!(stack.should_skip_dir(&repo.join("wt-excluded"), "wt-excluded"));
        assert!(stack.should_skip_file(&repo.join("x.wt"), "x.wt"));

        // `commondir` redirects the exclude lookup to the main repository.
        let repo2 = base.join("repo2");
        let gitdir2 = base.join("mainrepo/.git/worktrees/wt2");
        write_file(&repo2.join(".git"), "gitdir: ../mainrepo/.git/worktrees/wt2\n");
        write_file(&gitdir2.join("commondir"), "../..\n");
        write_file(&base.join("mainrepo/.git/info/exclude"), "common-excluded/\n");
        let stack2 = IgnoreStack::for_root(&repo2);
        assert!(stack2.should_skip_dir(&repo2.join("common-excluded"), "common-excluded"));
        assert!(!stack2.should_skip_dir(&repo2.join("plain"), "plain"));

        // Malformed or dangling `.git` pointers are ignored without crashing.
        let repo3 = base.join("repo3");
        write_file(&repo3.join(".git"), "not a gitdir pointer\n");
        let stack3 = IgnoreStack::for_root(&repo3);
        assert!(!stack3.should_skip_dir(&repo3.join("plain"), "plain"));
        let repo4 = base.join("repo4");
        write_file(&repo4.join(".git"), "gitdir: ../missing-gitdir\n");
        let stack4 = IgnoreStack::for_root(&repo4);
        assert!(!stack4.should_skip_dir(&repo4.join("plain"), "plain"));
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn oversized_or_corrupt_rule_files_are_skipped() {
        let root = canon_dir();
        let mut big = String::from("big-excluded/\n");
        big.push_str(&"#".repeat(70 * 1024));
        write_file(&root.join(".gitignore"), &big);
        let stack = IgnoreStack::for_root(&root);
        assert!(!stack.should_skip_dir(&root.join("big-excluded"), "big-excluded"));

        let broken = canon_dir();
        let mut bytes = b"bad-excluded/\n".to_vec();
        bytes.extend_from_slice(&[0xFF, 0xFE, 0x80]);
        fs::write(broken.join(".gitignore"), bytes).unwrap();
        let broken_stack = IgnoreStack::for_root(&broken);
        assert!(!broken_stack.should_skip_dir(&broken.join("bad-excluded"), "bad-excluded"));

        let dir_rule = canon_dir();
        fs::create_dir_all(dir_rule.join(".gitignore")).unwrap();
        let dir_stack = IgnoreStack::for_root(&dir_rule);
        assert!(!dir_stack.should_skip_dir(&dir_rule.join("plain"), "plain"));

        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(&broken).unwrap();
        fs::remove_dir_all(&dir_rule).unwrap();
    }

    #[test]
    fn all_scanners_respect_gitignore_rules() {
        use crate::fs::assets::find_unused_assets;
        use crate::fs::search::search_workspace;
        use crate::fs::tree::scan_any_tree;

        let root = temp_dir();
        write_file(
            &root.join(".gitignore"),
            "out/\n/local-build\n**/generated/\n**/keep*/\n!keep/\n",
        );
        write_file(
            &root.join("visible.md"),
            "needle visible\n![x](assets/used.png)\n",
        );
        write_file(&root.join("keep/kept.md"), "needle kept\n");
        write_file(&root.join("keep-other/hidden.md"), "needle keep-other\n");
        write_file(
            &root.join("out/hidden.md"),
            "needle out\n![](../assets/ignored-ref.png)\n",
        );
        write_file(&root.join("out/assets/ignored-orphan.png"), "x");
        write_file(&root.join("keep/assets/kept-orphan.png"), "x");
        write_file(&root.join("local-build/hidden.md"), "needle local-build\n");
        write_file(&root.join("sub/generated/hidden.md"), "needle generated\n");
        write_file(&root.join("sub/plain.md"), "needle plain\n");
        write_file(&root.join("sub/local-build/deep.md"), "needle sub local-build\n");
        for name in ["used.png", "ignored-ref.png", "unused.png"] {
            write_file(&root.join("assets").join(name), "x");
        }

        // Folder tree: ignored dirs are absent, anchored rule keeps sub/local-build.
        let tree = scan_any_tree(&root).unwrap();
        let top: Vec<&str> = tree.iter().map(|node| node.name.as_str()).collect();
        assert!(top.contains(&"keep"), "{top:?}");
        assert!(top.contains(&"sub"), "{top:?}");
        assert!(top.contains(&"visible.md"), "{top:?}");
        assert!(!top.contains(&"out"), "{top:?}");
        assert!(!top.contains(&"local-build"), "{top:?}");
        assert!(!top.contains(&"keep-other"), "{top:?}");
        let sub_node = tree.iter().find(|node| node.name == "sub").unwrap();
        let sub_names: Vec<&str> = sub_node
            .children
            .as_ref()
            .unwrap()
            .iter()
            .map(|node| node.name.as_str())
            .collect();
        assert!(sub_names.contains(&"local-build"), "{sub_names:?}");
        assert!(sub_names.contains(&"plain.md"), "{sub_names:?}");
        assert!(!sub_names.contains(&"generated"), "{sub_names:?}");

        // Search: only matches outside ignored dirs are returned.
        let matches = search_workspace(&root, "needle").unwrap();
        let mut rels: Vec<&str> = matches.iter().map(|m| m.rel_path.as_str()).collect();
        rels.sort();
        assert_eq!(
            rels,
            vec![
                "keep/kept.md",
                "sub/local-build/deep.md",
                "sub/plain.md",
                "visible.md",
            ]
        );

        // Unused assets: references and images inside ignored dirs do not count.
        let unused = find_unused_assets(&root).unwrap();
        let mut asset_rels: Vec<&str> = unused.iter().map(|a| a.rel_path.as_str()).collect();
        asset_rels.sort();
        assert_eq!(
            asset_rels,
            vec![
                "assets/ignored-ref.png",
                "assets/unused.png",
                "keep/assets/kept-orphan.png",
            ]
        );

        fs::remove_dir_all(&root).unwrap();
    }
}
