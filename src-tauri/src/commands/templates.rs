use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

use crate::allowed::AllowedPaths;
use crate::error::AppError;
use crate::fs::atomic::{
    create_file_new_direct, prepare_new_file_temp, publish_new_file_link, CreateOutcome, LinkError,
};
use crate::fs::trash::unique_conflict_name;
use crate::security::display_root_path;
use crate::AppState;

use super::paths::validate_entry_name;
use super::run_blocking;

/// File name for a template title (PM ruling E3): a title ending in `.md` or
/// `.markdown` (any case) keeps its suffix, every other title gets `.md`
/// appended. Uses an explicit suffix check rather than `Path::extension()`,
/// which would treat `v1.2 计划` as already having an extension.
fn template_file_name(title: &str) -> String {
    let trimmed = title.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.ends_with(".md") || lower.ends_with(".markdown") {
        trimmed.to_string()
    } else {
        format!("{trimmed}.md")
    }
}

/// Map the trash-flavoured exhaustion error to the template flow's own
/// `NameConflict` code; everything else passes through unchanged.
fn map_name_error(err: AppError) -> AppError {
    match err {
        AppError::TrashConflict => AppError::NameConflict,
        other => other,
    }
}

/// Next collision-free candidate name in `parent`.
fn next_candidate_name(parent: &Path, base_file_name: &str) -> Result<String, AppError> {
    unique_conflict_name(parent, base_file_name, "file").map_err(map_name_error)
}

/// Create the new document without ever overwriting an existing entry.
///
/// Main path (PM ruling E1): write the content to a guarded temp file in the
/// same directory, then publish it with `hard_link` (atomic, never
/// overwrites). `AlreadyExists` moves on to the next candidate name with the
/// same temp file. On volumes without hard links the temp file is dropped and
/// the exclusive `create_new` fallback takes over, also advancing on
/// `AlreadyExists`. Every return path removes the temp file, and an existing
/// target is never modified.
fn create_new_template_file<L>(
    parent: &Path,
    base_file_name: &str,
    content: &[u8],
    link: &L,
) -> Result<PathBuf, AppError>
where
    L: Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
{
    let pending = prepare_new_file_temp(parent, content)?;
    loop {
        let candidate = next_candidate_name(parent, base_file_name)?;
        let target = parent.join(&candidate);
        match link(pending.path(), &target) {
            Ok(CreateOutcome::Created) => return Ok(target),
            Ok(CreateOutcome::AlreadyExists) => continue,
            Err(LinkError::Unsupported) => break,
        }
    }
    drop(pending);

    loop {
        let candidate = next_candidate_name(parent, base_file_name)?;
        let target = parent.join(&candidate);
        match create_file_new_direct(&target, content)? {
            CreateOutcome::Created => return Ok(target),
            CreateOutcome::AlreadyExists => continue,
        }
    }
}

fn create_template_document_with<L>(
    allowed: &AllowedPaths,
    parent_dir: &str,
    title: &str,
    content: &str,
    link: L,
) -> Result<String, AppError>
where
    L: Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
{
    let parent = allowed.ensure(Path::new(parent_dir))?;
    if !parent.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "Not a folder: {}",
            parent.display()
        )));
    }
    let title = validate_entry_name(title)?;
    let base_file_name = template_file_name(&title);
    let target = create_new_template_file(&parent, &base_file_name, content.as_bytes(), &link)?;
    Ok(display_root_path(&target))
}

fn create_template_document_core(
    allowed: &AllowedPaths,
    parent_dir: &str,
    title: &str,
    content: &str,
) -> Result<String, AppError> {
    create_template_document_with(allowed, parent_dir, title, content, publish_new_file_link)
}

/// Create a Markdown document from a template inside an authorized folder.
/// Writes UTF-8 bytes exactly as given (LF, no BOM added), never overwrites,
/// and returns the display path of the created file.
#[tauri::command]
pub async fn create_template_document(
    app: AppHandle,
    parent_dir: String,
    title: String,
    content: String,
) -> Result<String, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        create_template_document_core(&allowed, &parent_dir, &title, &content)
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::fs;
    use std::path::{Path, PathBuf};

    use super::{
        create_template_document_core, create_template_document_with, template_file_name,
    };
    use crate::allowed::AllowedPaths;
    use crate::error::AppError;
    use crate::fs::atomic::{publish_new_file_link, CreateOutcome, LinkError};

    fn setup() -> (PathBuf, AllowedPaths) {
        let root = std::env::temp_dir().join(format!("noteva-templates-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();
        (root, allowed)
    }

    fn root_str(root: &Path) -> String {
        root.to_string_lossy().into_owned()
    }

    fn leftover_temps(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".noteva-tmp-"))
            .collect()
    }

    fn file_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| !name.starts_with(".noteva-tmp-"))
            .collect();
        names.sort();
        names
    }

    #[test]
    fn creates_document_with_utf8_content_and_returns_display_path() {
        let (root, allowed) = setup();
        let content = "# 第 12 周\n\n日期：2026-12-25\n";
        let created = create_template_document_core(&allowed, &root_str(&root), "第 12 周", content)
            .unwrap();

        let path = PathBuf::from(&created);
        assert!(path.is_absolute());
        assert!(created.ends_with("第 12 周.md"));
        assert_eq!(path.file_name().unwrap(), "第 12 周.md");
        assert_eq!(
            fs::canonicalize(path.parent().unwrap()).unwrap(),
            fs::canonicalize(&root).unwrap()
        );
        assert_eq!(fs::read(path).unwrap(), content.as_bytes());
        assert!(leftover_temps(&root).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn auto_renames_conflicts_case_insensitively_without_touching_existing_files() {
        let (root, allowed) = setup();
        let root_path = root_str(&root);

        let first = create_template_document_core(&allowed, &root_path, "周报", "first").unwrap();
        let second = create_template_document_core(&allowed, &root_path, "周报", "second").unwrap();
        let third = create_template_document_core(&allowed, &root_path, "周报", "third").unwrap();
        assert!(first.ends_with("周报.md"));
        assert!(second.ends_with("周报 (2).md"));
        assert!(third.ends_with("周报 (3).md"));
        assert_eq!(fs::read_to_string(&first).unwrap(), "first");
        assert_eq!(fs::read_to_string(&second).unwrap(), "second");
        assert_eq!(fs::read_to_string(&third).unwrap(), "third");
        assert!(leftover_temps(&root).is_empty());

        // Existing uppercase file collides with the lower-case title.
        let upper = create_template_document_core(&allowed, &root_path, "REPORT", "one").unwrap();
        assert!(upper.ends_with("REPORT.md"));
        let lower = create_template_document_core(&allowed, &root_path, "report", "two").unwrap();
        assert!(lower.ends_with("report (2).md"));
        assert_eq!(fs::read_to_string(&upper).unwrap(), "one");
        assert_eq!(fs::read_to_string(&lower).unwrap(), "two");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn applies_explicit_markdown_suffix_rule() {
        assert_eq!(template_file_name("周报"), "周报.md");
        assert_eq!(template_file_name("  周报  "), "周报.md");
        assert_eq!(template_file_name("周报.md"), "周报.md");
        assert_eq!(template_file_name("报告.MD"), "报告.MD");
        assert_eq!(template_file_name("计划.markdown"), "计划.markdown");
        assert_eq!(template_file_name("计划.MarkDown"), "计划.MarkDown");
        assert_eq!(template_file_name("v1.2 计划"), "v1.2 计划.md");
        assert_eq!(template_file_name("v1.2 计划.md"), "v1.2 计划.md");
        assert_eq!(template_file_name("v1.2 计划.MD"), "v1.2 计划.MD");
        assert_eq!(template_file_name("v1.2 计划.mdX"), "v1.2 计划.mdX.md");

        let (root, allowed) = setup();
        let root_path = root_str(&root);
        let dotted = create_template_document_core(&allowed, &root_path, "v1.2 计划", "a").unwrap();
        let md = create_template_document_core(&allowed, &root_path, "周报.md", "b").unwrap();
        let upper = create_template_document_core(&allowed, &root_path, "报告.MD", "c").unwrap();
        assert!(dotted.ends_with("v1.2 计划.md"));
        assert!(md.ends_with("周报.md"));
        assert!(upper.ends_with("报告.MD"));
        assert_eq!(
            file_names(&root),
            vec!["v1.2 计划.md", "周报.md", "报告.MD"]
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_invalid_titles_with_invalid_path() {
        let (root, allowed) = setup();
        let root_path = root_str(&root);
        let long_title = "长".repeat(201);
        for title in ["", "   ", "a/b", "CON", "周报.", "bad:name", long_title.as_str()] {
            let err = create_template_document_core(&allowed, &root_path, title, "x").unwrap_err();
            assert!(
                matches!(err, AppError::InvalidPath(_)),
                "title {title:?} should be rejected, got {err:?}"
            );
        }
        assert!(file_names(&root).is_empty());
        assert!(leftover_temps(&root).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_parent_outside_the_authorized_roots() {
        let (root, allowed) = setup();
        let outside = std::env::temp_dir().join(format!("noteva-outside-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&outside).unwrap();

        let err =
            create_template_document_core(&allowed, &root_str(&outside), "标题", "x").unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)));
        assert!(file_names(&outside).is_empty());
        assert!(fs::read_dir(&outside).unwrap().next().is_none());

        let _ = fs::remove_dir_all(&outside);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn falls_back_to_create_new_when_hard_links_are_unsupported() {
        let (root, allowed) = setup();
        let root_path = root_str(&root);
        let unsupported = |_temp: &Path, _target: &Path| -> Result<CreateOutcome, LinkError> {
            Err(LinkError::Unsupported)
        };

        let created =
            create_template_document_with(&allowed, &root_path, "复盘", "正文", unsupported)
                .unwrap();
        assert!(created.ends_with("复盘.md"));
        assert_eq!(fs::read_to_string(&created).unwrap(), "正文");
        assert!(leftover_temps(&root).is_empty());

        // The fallback also advances past an existing target without overwriting it.
        let existing = root.join("复盘.md");
        assert_eq!(fs::read_to_string(&existing).unwrap(), "正文");
        let second =
            create_template_document_with(&allowed, &root_path, "复盘", "第二份", unsupported)
                .unwrap();
        assert!(second.ends_with("复盘 (2).md"));
        assert_eq!(fs::read_to_string(&existing).unwrap(), "正文");
        assert_eq!(fs::read_to_string(&second).unwrap(), "第二份");
        assert!(leftover_temps(&root).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn retries_next_candidate_when_link_reports_existing() {
        let (root, allowed) = setup();
        let root_path = root_str(&root);
        let calls = Cell::new(0usize);
        let racer = root.join("竞态.md");

        let created = create_template_document_with(
            &allowed,
            &root_path,
            "竞态",
            "mine",
            |temp, target| {
                if calls.get() == 0 {
                    calls.set(1);
                    // Simulate another writer winning the scanned candidate.
                    fs::write(target, b"racer").unwrap();
                    return Ok(CreateOutcome::AlreadyExists);
                }
                publish_new_file_link(temp, target)
            },
        )
        .unwrap();

        assert_eq!(calls.get(), 1);
        assert!(created.ends_with("竞态 (2).md"));
        assert_eq!(fs::read(&racer).unwrap(), b"racer");
        assert_eq!(fs::read_to_string(&created).unwrap(), "mine");
        assert!(leftover_temps(&root).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn maps_candidate_exhaustion_to_name_conflict() {
        let mapped = super::map_name_error(AppError::TrashConflict);
        assert!(matches!(mapped, AppError::NameConflict));
        let other = super::map_name_error(AppError::InvalidPath("x".into()));
        assert!(matches!(other, AppError::InvalidPath(_)));
    }
}
