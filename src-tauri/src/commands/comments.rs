use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::allowed::AllowedPaths;
use crate::error::AppError;
use crate::security::display_root_path;
use crate::storage::db::{
    comment_display_path, comment_doc_key, default_comment_anchor, CommentAnchor,
    CommentRecord,
};
use crate::AppState;

use super::run_blocking;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveCommentInput {
    pub id: Option<String>,
    pub doc_path: Option<String>,
    pub kind: Option<String>,
    pub anchor: Option<CommentAnchor>,
    pub body: String,
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderCommentGroup {
    pub doc_path: String,
    pub unresolved_count: usize,
    pub resolved_count: usize,
    pub comments: Vec<CommentRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderCommentsResult {
    pub root_path: String,
    pub total_unresolved: usize,
    pub total_resolved: usize,
    pub groups: Vec<FolderCommentGroup>,
}

fn is_markdown_name(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown"))
        .unwrap_or(false)
}

fn display_for_path(path: &Path) -> String {
    comment_display_path(&display_root_path(path))
}

/// Authorize a document path for comment reads/writes. Falls back to `ensure`
/// so the granted root itself passes, matching the sort-folder helper.
fn authorize_document_path(allowed: &AllowedPaths, raw: &str) -> Result<PathBuf, AppError> {
    if raw.trim().is_empty() {
        return Err(AppError::InvalidPath("文档路径为空".to_string()));
    }
    let path = Path::new(raw);
    let resolved = match allowed.ensure_no_follow_final(path) {
        Ok(checked) => checked.link_path,
        Err(first) => match allowed.ensure(path) {
            Ok(canonical) => canonical,
            Err(_) => return Err(first),
        },
    };
    if !is_markdown_name(&resolved) {
        return Err(AppError::InvalidPath("仅 Markdown 文档支持评论".to_string()));
    }
    Ok(resolved)
}

fn authorize_list_document(allowed: &AllowedPaths, raw: &str) -> Result<String, AppError> {
    let resolved = authorize_document_path(allowed, raw)?;
    Ok(display_for_path(&resolved))
}

fn authorize_save_document(allowed: &AllowedPaths, raw: &str) -> Result<String, AppError> {
    let resolved = authorize_document_path(allowed, raw)?;
    if !resolved.is_file() {
        return Err(AppError::InvalidPath(
            "文档尚未保存或不存在".to_string(),
        ));
    }
    Ok(display_for_path(&resolved))
}

/// Authorize a requested folder for folder aggregation. The folder must be
/// inside a granted folder root (the root itself or a descendant such as a
/// sidebar subfolder row) and resolve to an existing directory, so outside
/// paths, files and missing folders are rejected without leaking data.
fn authorize_folder_root(allowed: &AllowedPaths, raw: &str) -> Result<String, AppError> {
    if raw.trim().is_empty() {
        return Err(AppError::PathOutsideWorkspace(raw.to_string()));
    }
    let resolved = allowed
        .ensure(Path::new(raw))
        .map_err(|_| AppError::PathOutsideWorkspace(raw.to_string()))?;
    if !resolved.is_dir() {
        return Err(AppError::PathOutsideWorkspace(raw.to_string()));
    }
    Ok(display_for_path(&resolved))
}

fn compare_records(a: &CommentRecord, b: &CommentRecord) -> std::cmp::Ordering {
    a.created_at
        .cmp(&b.created_at)
        .then_with(|| a.id.cmp(&b.id))
}

/// Group records for the folder dialog: one entry per document, unresolved
/// roots first, replies right after their root, groups sorted by unresolved
/// count descending then document key ascending.
pub fn build_folder_comments(
    root_path: String,
    records: Vec<CommentRecord>,
) -> FolderCommentsResult {
    let mut by_doc: BTreeMap<String, Vec<CommentRecord>> = BTreeMap::new();
    for record in records {
        let key = comment_doc_key(&record.doc_path);
        by_doc.entry(key).or_default().push(record);
    }
    let mut groups: Vec<(String, FolderCommentGroup)> = Vec::new();
    let mut total_unresolved = 0usize;
    let mut total_resolved = 0usize;
    for (key, mut records) in by_doc {
        records.sort_by(compare_records);
        let doc_path = records
            .first()
            .map(|record| record.doc_path.clone())
            .unwrap_or_default();
        let root_ids: std::collections::HashSet<String> = records
            .iter()
            .filter(|record| record.parent_id.is_none())
            .map(|record| record.id.clone())
            .collect();
        let mut replies: BTreeMap<String, Vec<CommentRecord>> = BTreeMap::new();
        let mut roots: Vec<CommentRecord> = Vec::new();
        for record in records {
            match &record.parent_id {
                None => roots.push(record),
                Some(parent) => {
                    if root_ids.contains(parent) {
                        replies.entry(parent.clone()).or_default().push(record);
                    }
                }
            }
        }
        let unresolved_count = roots.iter().filter(|root| !root.resolved).count();
        let resolved_count = roots.iter().filter(|root| root.resolved).count();
        total_unresolved += unresolved_count;
        total_resolved += resolved_count;
        roots.sort_by(|a, b| {
            a.resolved
                .cmp(&b.resolved)
                .then_with(|| compare_records(a, b))
        });
        let mut comments = Vec::new();
        for root in roots {
            let root_id = root.id.clone();
            comments.push(root);
            if let Some(mut thread_replies) = replies.remove(&root_id) {
                thread_replies.sort_by(compare_records);
                comments.extend(thread_replies);
            }
        }
        groups.push((
            key,
            FolderCommentGroup {
                doc_path,
                unresolved_count,
                resolved_count,
                comments,
            },
        ));
    }
    groups.sort_by(|(key_a, group_a), (key_b, group_b)| {
        group_b
            .unresolved_count
            .cmp(&group_a.unresolved_count)
            .then_with(|| key_a.cmp(key_b))
    });
    FolderCommentsResult {
        root_path,
        total_unresolved,
        total_resolved,
        groups: groups.into_iter().map(|(_, group)| group).collect(),
    }
}

#[tauri::command]
pub async fn save_comment(
    app: AppHandle,
    input: SaveCommentInput,
) -> Result<CommentRecord, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        if let Some(id) = input.id.as_deref() {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            return db.update_comment_body(id, &input.body);
        }
        let doc_path = input
            .doc_path
            .as_deref()
            .ok_or_else(|| AppError::InvalidComment("缺少文档路径".to_string()))?;
        let doc_path = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            authorize_save_document(&allowed, doc_path)?
        };
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        // Replies inherit kind/anchor from their top-level root; only roots
        // carry a kind and anchor, so replies accept them as optional/ignored.
        if let Some(parent_id) = input.parent_id.as_deref() {
            return db.create_comment(
                &doc_path,
                "",
                &default_comment_anchor(),
                &input.body,
                Some(parent_id),
            );
        }
        let kind = input
            .kind
            .as_deref()
            .ok_or_else(|| AppError::InvalidComment("缺少评论类型".to_string()))?;
        let anchor = input
            .anchor
            .as_ref()
            .ok_or_else(|| AppError::InvalidComment("缺少评论锚".to_string()))?;
        db.create_comment(&doc_path, kind, anchor, &input.body, None)
    })
    .await
}

#[tauri::command]
pub async fn list_comments(app: AppHandle, doc_path: String) -> Result<Vec<CommentRecord>, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let display = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            authorize_list_document(&allowed, &doc_path)?
        };
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.list_comments(&display)
    })
    .await
}

#[tauri::command]
pub async fn resolve_comment(
    app: AppHandle,
    id: String,
    resolved: bool,
) -> Result<CommentRecord, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_comment_resolved(&id, resolved)
    })
    .await
}

#[tauri::command]
pub async fn delete_comment(app: AppHandle, id: String) -> Result<(), AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.delete_comment(&id)
    })
    .await
}

#[tauri::command]
pub async fn relocate_comment(
    app: AppHandle,
    id: String,
    anchor: CommentAnchor,
) -> Result<CommentRecord, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.relocate_comment(&id, &anchor)
    })
    .await
}

#[tauri::command]
pub async fn list_folder_comments(
    app: AppHandle,
    root_path: String,
) -> Result<FolderCommentsResult, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let root_display = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            authorize_folder_root(&allowed, &root_path)?
        };
        let records = {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.list_comments_under_prefix(&root_display)?
        };
        Ok(build_folder_comments(root_display, records))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db::AppDb;

    fn anchor(quote: &str) -> CommentAnchor {
        CommentAnchor {
            version: 1,
            quote: quote.to_string(),
            prefix: "before".to_string(),
            suffix: "after".to_string(),
            offset: 0,
            block_ordinal: None,
            block_type: None,
        }
    }

    fn record(
        id: &str,
        doc_path: &str,
        body: &str,
        created_at: i64,
        resolved: bool,
        parent_id: Option<&str>,
    ) -> CommentRecord {
        CommentRecord {
            id: id.to_string(),
            doc_path: doc_path.to_string(),
            kind: "selection".to_string(),
            anchor: anchor("q"),
            body: body.to_string(),
            author: "我".to_string(),
            created_at,
            updated_at: created_at,
            resolved,
            resolved_at: if resolved { Some(created_at + 1) } else { None },
            parent_id: parent_id.map(|value| value.to_string()),
        }
    }

    #[test]
    fn folder_groups_sort_and_keep_replies_with_roots() {
        let result = build_folder_comments(
            "F:/Notes".to_string(),
            vec![
                record("a2", "F:/Notes/a.md", "resolved", 20, true, None),
                record("b1", "F:/Notes/sub/b.md", "open", 10, false, None),
                record("a1", "F:/Notes/a.md", "open", 5, false, None),
                record("a1r2", "F:/Notes/a.md", "reply2", 7, false, Some("a1")),
                record("a1r1", "F:/Notes/a.md", "reply1", 6, false, Some("a1")),
                record("orphan", "F:/Notes/a.md", "orphan", 8, false, Some("missing")),
            ],
        );
        assert_eq!(result.total_unresolved, 2);
        assert_eq!(result.total_resolved, 1);
        assert_eq!(result.groups.len(), 2);
        // Both groups have one unresolved root; tie breaks by doc key.
        assert_eq!(result.groups[0].doc_path, "F:/Notes/a.md");
        assert_eq!(result.groups[0].unresolved_count, 1);
        assert_eq!(result.groups[0].resolved_count, 1);
        let ids: Vec<&str> = result.groups[0]
            .comments
            .iter()
            .map(|comment| comment.id.as_str())
            .collect();
        assert_eq!(ids, vec!["a1", "a1r1", "a1r2", "a2"]);
        assert_eq!(result.groups[1].doc_path, "F:/Notes/sub/b.md");
    }

    #[test]
    fn folder_groups_put_more_unresolved_first() {
        let result = build_folder_comments(
            "F:/Notes".to_string(),
            vec![
                record("a1", "F:/Notes/a.md", "one", 1, false, None),
                record("b1", "F:/Notes/b.md", "open", 2, false, None),
                record("b2", "F:/Notes/b.md", "open2", 3, false, None),
            ],
        );
        assert_eq!(result.groups[0].doc_path, "F:/Notes/b.md");
        assert_eq!(result.groups[0].unresolved_count, 2);
    }

    fn setup_state(dir: &Path) -> (AllowedPaths, AppDb) {
        let docs = dir.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        let file = docs.join("a.md");
        std::fs::write(&file, "# A").unwrap();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&docs).unwrap();
        let db = AppDb::open(&dir.join("appdata")).unwrap();
        (allowed, db)
    }

    #[test]
    fn document_and_folder_authorization_checks() {
        let dir = std::env::temp_dir().join(format!("noteva-comments-{}", uuid::Uuid::new_v4()));
        let (mut allowed, db) = setup_state(&dir);
        let file = dir.join("docs").join("a.md");
        let display = authorize_save_document(&allowed, &file.to_string_lossy()).unwrap();
        assert!(display.ends_with("/docs/a.md"));

        let missing = dir.join("docs").join("missing.md");
        let err = authorize_save_document(&allowed, &missing.to_string_lossy()).unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)));

        let txt = dir.join("docs").join("a.txt");
        std::fs::write(&txt, "x").unwrap();
        let err = authorize_document_path(&allowed, &txt.to_string_lossy()).unwrap_err();
        assert!(matches!(err, AppError::InvalidPath(_)));

        let outside = dir.join("outside.md");
        let err = authorize_document_path(&allowed, &outside.to_string_lossy()).unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)));

        let docs_canonical = std::fs::canonicalize(dir.join("docs")).unwrap();
        let root_display = authorize_folder_root(&allowed, &dir.join("docs").to_string_lossy()).unwrap();
        assert_eq!(
            comment_doc_key(&root_display),
            comment_doc_key(&docs_canonical.to_string_lossy())
        );

        // Sidebar subfolder rows pass their own absolute path; it is a valid
        // aggregation root as long as it is a real directory inside the grant.
        let sub = dir.join("docs").join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let sub_canonical = std::fs::canonicalize(&sub).unwrap();
        let sub_display = authorize_folder_root(&allowed, &sub.to_string_lossy()).unwrap();
        assert_eq!(
            comment_doc_key(&sub_display),
            comment_doc_key(&sub_canonical.to_string_lossy())
        );
        std::fs::create_dir_all(sub.join("nested")).unwrap();
        let nested_canonical = std::fs::canonicalize(sub.join("nested")).unwrap();
        let nested_display =
            authorize_folder_root(&allowed, &sub.join("nested").to_string_lossy()).unwrap();
        assert_eq!(
            comment_doc_key(&nested_display),
            comment_doc_key(&nested_canonical.to_string_lossy())
        );

        // The parent outside the grant, a sibling prefix, a file, a missing
        // folder and a traversal back out of the grant are all rejected.
        let err = authorize_folder_root(&allowed, &dir.to_string_lossy()).unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)));
        let sibling = dir.join("docs2");
        std::fs::create_dir_all(&sibling).unwrap();
        let err = authorize_folder_root(&allowed, &sibling.to_string_lossy()).unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)));
        let err = authorize_folder_root(&allowed, &file.to_string_lossy()).unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)));
        let err = authorize_folder_root(&allowed, &dir.join("docs").join("missing").to_string_lossy())
            .unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)));
        let traversal = sub.join("..").join("..").join("docs2");
        let err = authorize_folder_root(&allowed, &traversal.to_string_lossy()).unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(_)));
        let empty = authorize_folder_root(&allowed, "  ").unwrap_err();
        assert!(matches!(empty, AppError::PathOutsideWorkspace(_)));

        let created = db
            .create_comment(&display, "selection", &anchor("q"), " 正文 ", None)
            .unwrap();
        let listed = db.list_comments(&display.replace('/', "\\")).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);
        assert_eq!(listed[0].body, "正文");
        allowed.revoke(&dir.join("docs"));
    }
}
