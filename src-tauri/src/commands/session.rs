use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Window};

/// Only the main window owns the global session row; secondary windows
/// ("noteva-…") must never read or overwrite it.
const MAIN_WINDOW_LABEL: &str = "main";

use crate::allowed::AllowedPaths;
use crate::error::AppError;
use crate::AppState;

use super::run_blocking;

/// One tab in the Hot Exit snapshot. Content is only meaningful for unsaved
/// buffers (untitled drafts and dirty files); clean file tabs can be reopened
/// from disk. Session data lives exclusively in AppData.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTabSnapshot {
    pub path: Option<String>,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub encoding: String,
    #[serde(default)]
    pub eol: String,
    #[serde(default)]
    pub dirty: bool,
    /// Disk sha256 the buffered content was based on at snapshot time.
    #[serde(default)]
    pub base_disk_sha256: String,
    #[serde(default)]
    pub untitled_seq: Option<u32>,
    /// Pinned tabs stay at the left of their pane and resist accidental close.
    #[serde(default)]
    pub pinned: bool,
    /// Last reading scroll position in pixels. Optional so older snapshots
    /// (written before scroll memory existed) deserialize cleanly.
    #[serde(default)]
    pub scroll_top: f64,
    /// Tab kind: absent/"document" for document tabs, "overview" for a folder
    /// overview view. Overview tabs carry no content, no path and are pure
    /// view state, so an invalid one is dropped instead of failing the save.
    /// Omitted when absent so document-only snapshots stay byte-compatible.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Trusted root folder the overview tab was opened on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overview_root_path: Option<String>,
    /// Normalized "/"-separated directory relative to the overview root
    /// ("" = the root itself).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overview_rel_dir: Option<String>,
}

/// Saved two-pane split layout. Tab identifiers are absolute paths or
/// `untitled:<n>`; unknown identifiers are ignored by the frontend on restore.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSplitSnapshot {
    #[serde(default = "default_split_ratio")]
    pub ratio: f64,
    #[serde(default = "default_active_pane")]
    pub active_pane: String,
    #[serde(default)]
    pub left_order: Vec<String>,
    #[serde(default)]
    pub right_order: Vec<String>,
    #[serde(default)]
    pub left_active: Option<String>,
    #[serde(default)]
    pub right_active: Option<String>,
}

fn default_split_ratio() -> f64 {
    0.5
}

fn default_active_pane() -> String {
    "left".to_string()
}

/// One top-level folder in the multi-root workspace snapshot. The display
/// name falls back to the folder name in the frontend when it is empty.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRootSnapshot {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    /// Legacy single-folder field, still dual-written with the first root so
    /// older snapshots stay readable. New reads treat `roots` as authoritative.
    #[serde(default)]
    pub folder: Option<String>,
    /// Authoritative list of open folder roots, in open order.
    #[serde(default)]
    pub roots: Vec<SessionRootSnapshot>,
    /// Quick-open / full-text search scope ("active" | "all"); the frontend
    /// normalizes any other value.
    #[serde(default)]
    pub search_scope: Option<String>,
    pub active_tab: Option<String>,
    #[serde(default = "default_sidebar_open")]
    pub sidebar_open: bool,
    #[serde(default)]
    pub tabs: Vec<SessionTabSnapshot>,
    #[serde(default)]
    pub split: Option<SessionSplitSnapshot>,
}

fn default_sidebar_open() -> bool {
    true
}

/// Safety check for an overview tab's relative directory: it must stay
/// relative (no leading slash, no drive prefix, no `..` segment, no NUL and no
/// `:` segment) so it can never address anything outside its root. The empty
/// string is valid and names the root itself.
fn overview_rel_dir_is_safe(rel_dir: &str) -> bool {
    if rel_dir.contains('\0') {
        return false;
    }
    let unified = rel_dir.replace('\\', "/");
    if unified.starts_with('/') {
        return false;
    }
    let bytes = unified.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !unified
        .split('/')
        .any(|segment| segment == ".." || segment.contains(':'))
}

/// Clean up and validate a session snapshot before it is written: empty root
/// entries are dropped, and every root, the legacy `folder` (when it is not
/// the first root) and every tab path must already be trusted this session.
fn sanitize_and_validate_snapshot(
    allowed: &AllowedPaths,
    snapshot: &mut SessionSnapshot,
) -> Result<(), AppError> {
    snapshot.roots.retain(|root| !root.path.trim().is_empty());
    for root in &snapshot.roots {
        if !allowed.is_allowed(Path::new(&root.path)) {
            return Err(AppError::PathOutsideWorkspace(root.path.clone()));
        }
    }
    if let Some(folder) = snapshot.folder.as_deref() {
        if !folder.trim().is_empty() {
            let matches_first_root = snapshot
                .roots
                .first()
                .map(|root| root.path == folder)
                .unwrap_or(false);
            if !matches_first_root && !allowed.is_allowed(Path::new(folder)) {
                return Err(AppError::PathOutsideWorkspace(folder.to_string()));
            }
        }
    }
    for tab in &snapshot.tabs {
        if let Some(path) = tab.path.as_deref() {
            if !allowed.is_allowed(Path::new(path)) {
                return Err(AppError::PathOutsideWorkspace(path.to_string()));
            }
        }
    }
    // Overview tabs are pure view state: drop any whose root is not trusted or
    // whose relDir fails the safety check instead of failing the whole save.
    snapshot.tabs.retain(|tab| {
        if tab.kind.as_deref() != Some("overview") {
            return true;
        }
        let Some(root) = tab.overview_root_path.as_deref() else {
            return false;
        };
        if root.trim().is_empty() || !allowed.is_allowed(Path::new(root)) {
            return false;
        }
        match tab.overview_rel_dir.as_deref() {
            Some(rel_dir) => overview_rel_dir_is_safe(rel_dir),
            None => false,
        }
    });
    Ok(())
}

/// Upgrade an old snapshot that only recorded `folder` into a single root;
/// empty root entries are dropped the same way `save_session` drops them.
fn migrate_loaded_snapshot(snapshot: &mut SessionSnapshot) {
    snapshot.roots.retain(|root| !root.path.trim().is_empty());
    if snapshot.roots.is_empty() {
        if let Some(folder) = snapshot.folder.as_deref() {
            if !folder.trim().is_empty() {
                snapshot.roots.push(SessionRootSnapshot {
                    path: folder.to_string(),
                    name: String::new(),
                    collapsed: false,
                    pinned: false,
                });
            }
        }
    }
}

/// Re-grant only the paths the loaded snapshot names: roots that still exist
/// as folders and tab files that still exist. Deleted entries are skipped.
fn grant_loaded_snapshot(allowed: &mut AllowedPaths, snapshot: &SessionSnapshot) {
    for root in &snapshot.roots {
        if Path::new(&root.path).is_dir() {
            let _ = allowed.grant(Path::new(&root.path));
        }
    }
    for tab in &snapshot.tabs {
        if let Some(path) = tab.path.as_deref() {
            if Path::new(path).is_file() {
                let _ = allowed.grant(Path::new(path));
            }
        }
    }
}

/// Persist the current session. Every path in the snapshot must already be
/// trusted this session: the snapshot is written by our own frontend, but it
/// must never become a way to grant arbitrary paths on the next launch.
#[tauri::command]
pub async fn save_session(
    window: Window,
    app: AppHandle,
    snapshot: SessionSnapshot,
) -> Result<(), AppError> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Ok(());
    }
    run_blocking(move || {
        let state = app.state::<AppState>();
        let mut snapshot = snapshot;
        {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            sanitize_and_validate_snapshot(&allowed, &mut snapshot)?;
        }

        let payload = serde_json::to_string(&snapshot)
            .map_err(|err| AppError::InvalidPath(format!("Serialize session: {err}")))?;
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.save_session(&payload)
    })
    .await
}

/// Read the previous session and re-grant the paths it names. Only paths that
/// Noteva itself recorded are granted, and only while they still exist; a
/// deleted file is silently skipped later by the frontend.
#[tauri::command]
pub async fn load_session(
    window: Window,
    app: AppHandle,
) -> Result<Option<SessionSnapshot>, AppError> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Ok(None);
    }
    run_blocking(move || {
        let state = app.state::<AppState>();
        let raw = {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.load_session()?
        };
        let Some(raw) = raw else { return Ok(None) };
        let Ok(mut snapshot) = serde_json::from_str::<SessionSnapshot>(&raw) else {
            return Ok(None);
        };
        migrate_loaded_snapshot(&mut snapshot);

        {
            let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            grant_loaded_snapshot(&mut allowed, &snapshot);
        }

        Ok(Some(snapshot))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_snapshot_without_new_fields_deserializes_with_defaults() {
        let raw = r#"{
            "folder": null,
            "activeTab": "a.md",
            "sidebarOpen": true,
            "tabs": [{
                "path": "C:/notes/a.md",
                "fileName": "a.md",
                "content": "",
                "encoding": "utf-8",
                "eol": "lf",
                "dirty": false
            }]
        }"#;
        let snapshot: SessionSnapshot = serde_json::from_str(raw).unwrap();
        assert!(snapshot.split.is_none());
        assert_eq!(snapshot.tabs.len(), 1);
        assert!(!snapshot.tabs[0].pinned);
        assert_eq!(snapshot.tabs[0].scroll_top, 0.0);
    }

    #[test]
    fn snapshot_round_trips_pinned_split_and_scroll() {
        let snapshot = SessionSnapshot {
            folder: None,
            roots: vec![],
            search_scope: None,
            active_tab: Some("a.md".into()),
            sidebar_open: false,
            tabs: vec![SessionTabSnapshot {
                path: Some("C:/notes/a.md".into()),
                file_name: "a.md".into(),
                content: String::new(),
                encoding: "utf-8".into(),
                eol: "lf".into(),
                dirty: false,
                base_disk_sha256: String::new(),
                untitled_seq: None,
                pinned: true,
                scroll_top: 640.5,
                kind: None,
                overview_root_path: None,
                overview_rel_dir: None,
            }],
            split: Some(SessionSplitSnapshot {
                ratio: 0.35,
                active_pane: "right".into(),
                left_order: vec!["C:/notes/a.md".into()],
                right_order: vec!["untitled:2".into()],
                left_active: Some("C:/notes/a.md".into()),
                right_active: Some("untitled:2".into()),
            }),
        };
        let raw = serde_json::to_string(&snapshot).unwrap();
        let back: SessionSnapshot = serde_json::from_str(&raw).unwrap();
        assert!(back.tabs[0].pinned);
        assert_eq!(back.tabs[0].scroll_top, 640.5);
        let split = back.split.unwrap();
        assert_eq!(split.ratio, 0.35);
        assert_eq!(split.active_pane, "right");
        assert_eq!(split.left_order, vec!["C:/notes/a.md".to_string()]);
        assert_eq!(split.right_order, vec!["untitled:2".to_string()]);
        assert_eq!(split.right_active.as_deref(), Some("untitled:2"));
    }

    #[test]
    fn partial_split_object_gets_safe_defaults() {
        let raw = r#"{
            "folder": null,
            "activeTab": null,
            "tabs": [],
            "split": {}
        }"#;
        let snapshot: SessionSnapshot = serde_json::from_str(raw).unwrap();
        let split = snapshot.split.unwrap();
        assert_eq!(split.ratio, 0.5);
        assert_eq!(split.active_pane, "left");
        assert!(split.left_order.is_empty());
        assert!(split.right_order.is_empty());
        assert!(split.left_active.is_none());
    }

    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-session-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn root_snapshot(path: &str) -> SessionRootSnapshot {
        SessionRootSnapshot {
            path: path.to_string(),
            name: String::new(),
            collapsed: false,
            pinned: false,
        }
    }

    fn tab_snapshot(path: Option<&str>) -> SessionTabSnapshot {
        SessionTabSnapshot {
            path: path.map(str::to_string),
            file_name: String::new(),
            content: String::new(),
            encoding: String::new(),
            eol: String::new(),
            dirty: false,
            base_disk_sha256: String::new(),
            untitled_seq: None,
            pinned: false,
            scroll_top: 0.0,
            kind: None,
            overview_root_path: None,
            overview_rel_dir: None,
        }
    }

    fn snapshot_with(
        roots: Vec<SessionRootSnapshot>,
        folder: Option<String>,
        tabs: Vec<SessionTabSnapshot>,
    ) -> SessionSnapshot {
        SessionSnapshot {
            folder,
            roots,
            search_scope: None,
            active_tab: None,
            sidebar_open: true,
            tabs,
            split: None,
        }
    }

    #[test]
    fn legacy_snapshot_with_only_folder_migrates_to_single_root() {
        let raw = r#"{
            "folder": "C:/notes",
            "activeTab": "a.md",
            "sidebarOpen": true,
            "tabs": [{
                "path": "C:/notes/a.md",
                "fileName": "a.md"
            }]
        }"#;
        let mut snapshot: SessionSnapshot = serde_json::from_str(raw).unwrap();
        assert!(snapshot.roots.is_empty());

        migrate_loaded_snapshot(&mut snapshot);

        assert_eq!(snapshot.roots.len(), 1);
        assert_eq!(snapshot.roots[0].path, "C:/notes");
        assert_eq!(snapshot.roots[0].name, "");
        assert!(!snapshot.roots[0].collapsed);
        assert!(!snapshot.roots[0].pinned);
        assert_eq!(snapshot.active_tab.as_deref(), Some("a.md"));
        assert!(snapshot.sidebar_open);
        assert_eq!(snapshot.tabs.len(), 1);
        assert_eq!(snapshot.tabs[0].path.as_deref(), Some("C:/notes/a.md"));
    }

    #[test]
    fn snapshot_round_trips_multi_roots_search_scope_pinned_and_collapsed() {
        let snapshot = SessionSnapshot {
            folder: Some("C:/notes".into()),
            roots: vec![
                SessionRootSnapshot {
                    path: "C:/notes".into(),
                    name: "Notes".into(),
                    collapsed: false,
                    pinned: true,
                },
                SessionRootSnapshot {
                    path: "C:/work".into(),
                    name: "Work".into(),
                    collapsed: true,
                    pinned: false,
                },
            ],
            search_scope: Some("all".into()),
            active_tab: Some("C:/work/b.md".into()),
            sidebar_open: true,
            tabs: vec![],
            split: None,
        };
        let raw = serde_json::to_string(&snapshot).unwrap();
        assert!(raw.contains("\"roots\""));
        assert!(raw.contains("\"searchScope\":\"all\""));
        assert!(raw.contains("\"collapsed\":true"));
        assert!(raw.contains("\"pinned\":true"));
        assert!(raw.contains("\"name\":\"Notes\""));
        assert!(raw.contains("\"path\":\"C:/work\""));
        // Field order is part of the JSON shape.
        let folder_at = raw.find("\"folder\"").unwrap();
        let roots_at = raw.find("\"roots\"").unwrap();
        let scope_at = raw.find("\"searchScope\"").unwrap();
        let active_at = raw.find("\"activeTab\"").unwrap();
        assert!(folder_at < roots_at && roots_at < scope_at && scope_at < active_at);

        let back: SessionSnapshot = serde_json::from_str(&raw).unwrap();
        assert_eq!(back.folder.as_deref(), Some("C:/notes"));
        assert_eq!(back.search_scope.as_deref(), Some("all"));
        assert_eq!(back.roots.len(), 2);
        assert_eq!(back.roots[0].path, "C:/notes");
        assert_eq!(back.roots[0].name, "Notes");
        assert!(!back.roots[0].collapsed);
        assert!(back.roots[0].pinned);
        assert_eq!(back.roots[1].path, "C:/work");
        assert_eq!(back.roots[1].name, "Work");
        assert!(back.roots[1].collapsed);
        assert!(!back.roots[1].pinned);
    }

    #[test]
    fn snapshot_tolerates_unknown_fields_and_missing_folder() {
        let raw = r#"{
            "foo": 1,
            "extra": { "x": 1 },
            "activeTab": null,
            "sidebarOpen": true,
            "tabs": []
        }"#;
        let snapshot: SessionSnapshot = serde_json::from_str(raw).unwrap();
        assert!(snapshot.folder.is_none());
        assert!(snapshot.roots.is_empty());
        assert!(snapshot.search_scope.is_none());

        let with_unknown_root_field = r#"{
            "folder": null,
            "searchScope": "active",
            "activeTab": null,
            "tabs": [],
            "roots": [{
                "path": "C:/notes",
                "name": "Notes",
                "collapsed": true,
                "pinned": false,
                "futureField": 42
            }]
        }"#;
        let snapshot: SessionSnapshot = serde_json::from_str(with_unknown_root_field).unwrap();
        assert_eq!(snapshot.roots.len(), 1);
        assert_eq!(snapshot.roots[0].path, "C:/notes");
        assert_eq!(snapshot.roots[0].name, "Notes");
        assert!(snapshot.roots[0].collapsed);
        assert!(!snapshot.roots[0].pinned);
    }

    #[test]
    fn session_root_snapshot_defaults_missing_fields() {
        // A root object with every field omitted falls back to empty strings / false.
        let root: SessionRootSnapshot = serde_json::from_str("{}").unwrap();
        assert_eq!(root.path, "");
        assert_eq!(root.name, "");
        assert!(!root.collapsed);
        assert!(!root.pinned);
    }

    #[test]
    fn save_validation_rejects_unauthorized_roots_tabs_and_drops_empty_paths() {
        let base = temp_dir();
        let a = base.join("a");
        let b = base.join("b");
        let c = base.join("c");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::create_dir_all(&c).unwrap();
        let file = a.join("note.md");
        std::fs::write(&file, "note").unwrap();
        let outside_file = base.join("outside.md");
        std::fs::write(&outside_file, "secret").unwrap();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&a).unwrap();
        allowed.grant(&b).unwrap();
        allowed.grant(&file).unwrap();

        let a_s = a.to_string_lossy().into_owned();
        let b_s = b.to_string_lossy().into_owned();
        let c_s = c.to_string_lossy().into_owned();
        let file_s = file.to_string_lossy().into_owned();
        let outside_file_s = outside_file.to_string_lossy().into_owned();

        // A fully trusted snapshot passes.
        let mut snapshot = snapshot_with(
            vec![root_snapshot(&a_s), root_snapshot(&b_s)],
            Some(a_s.clone()),
            vec![tab_snapshot(Some(&file_s))],
        );
        assert!(sanitize_and_validate_snapshot(&allowed, &mut snapshot).is_ok());

        // An unauthorized root is rejected.
        let mut snapshot = snapshot_with(
            vec![root_snapshot(&c_s)],
            Some(c_s.clone()),
            vec![],
        );
        let err = sanitize_and_validate_snapshot(&allowed, &mut snapshot).unwrap_err();
        assert!(matches!(err, AppError::PathOutsideWorkspace(path) if path == c_s));

        // A legacy folder-only snapshot with an unauthorized folder is rejected.
        let mut snapshot = snapshot_with(vec![], Some(c_s.clone()), vec![]);
        assert!(matches!(
            sanitize_and_validate_snapshot(&allowed, &mut snapshot),
            Err(AppError::PathOutsideWorkspace(_))
        ));

        // An unauthorized tab path is rejected.
        let mut snapshot = snapshot_with(
            vec![root_snapshot(&a_s)],
            Some(a_s.clone()),
            vec![tab_snapshot(Some(&outside_file_s))],
        );
        assert!(matches!(
            sanitize_and_validate_snapshot(&allowed, &mut snapshot),
            Err(AppError::PathOutsideWorkspace(_))
        ));

        // Empty and whitespace-only root entries are dropped instead of rejected.
        let mut snapshot = snapshot_with(
            vec![root_snapshot(&a_s), root_snapshot("  "), root_snapshot("")],
            Some(a_s.clone()),
            vec![],
        );
        assert!(sanitize_and_validate_snapshot(&allowed, &mut snapshot).is_ok());
        assert_eq!(snapshot.roots.len(), 1);
        assert_eq!(snapshot.roots[0].path, a_s);

        // Legacy folder-only snapshots with a trusted folder still save.
        let mut snapshot = snapshot_with(vec![], Some(b_s.clone()), vec![]);
        assert!(sanitize_and_validate_snapshot(&allowed, &mut snapshot).is_ok());

        // A zero-root session is allowed.
        let mut snapshot = snapshot_with(vec![], None, vec![]);
        assert!(sanitize_and_validate_snapshot(&allowed, &mut snapshot).is_ok());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn load_grants_existing_roots_and_tabs_and_skips_missing() {
        let base = temp_dir();
        let a = base.join("a");
        let b = base.join("b");
        let missing_dir = base.join("missing-dir");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let file = a.join("note.md");
        std::fs::write(&file, "note").unwrap();
        let missing_file = base.join("missing.md");

        let a_s = a.to_string_lossy().into_owned();
        let b_s = b.to_string_lossy().into_owned();
        let missing_dir_s = missing_dir.to_string_lossy().into_owned();
        let file_s = file.to_string_lossy().into_owned();
        let missing_file_s = missing_file.to_string_lossy().into_owned();

        let mut allowed = AllowedPaths::default();
        let snapshot = snapshot_with(
            vec![
                root_snapshot(&a_s),
                root_snapshot(&b_s),
                root_snapshot(&missing_dir_s),
            ],
            None,
            vec![
                tab_snapshot(Some(&file_s)),
                tab_snapshot(Some(&missing_file_s)),
            ],
        );

        grant_loaded_snapshot(&mut allowed, &snapshot);

        assert!(allowed.is_allowed(&a));
        assert!(allowed.is_allowed(&b));
        assert!(allowed.is_allowed(&file));
        assert!(!allowed.is_allowed(&missing_dir));
        assert!(!allowed.is_allowed(&missing_file));
        assert_eq!(allowed.folder_roots().len(), 2);

        let _ = std::fs::remove_dir_all(&base);
    }

    fn overview_tab_snapshot(root: Option<&str>, rel_dir: Option<&str>) -> SessionTabSnapshot {
        SessionTabSnapshot {
            path: None,
            file_name: "概览 · 目录".into(),
            content: String::new(),
            encoding: "utf-8".into(),
            eol: "lf".into(),
            dirty: false,
            base_disk_sha256: String::new(),
            untitled_seq: None,
            pinned: false,
            scroll_top: 0.0,
            kind: Some("overview".into()),
            overview_root_path: root.map(str::to_string),
            overview_rel_dir: rel_dir.map(str::to_string),
        }
    }

    #[test]
    fn legacy_tabs_without_overview_fields_deserialize_as_documents() {
        let raw = r#"{
            "folder": null,
            "activeTab": "C:/notes/a.md",
            "tabs": [{
                "path": "C:/notes/a.md",
                "fileName": "a.md"
            }]
        }"#;
        let snapshot: SessionSnapshot = serde_json::from_str(raw).unwrap();
        let tab = &snapshot.tabs[0];
        assert!(tab.kind.is_none());
        assert!(tab.overview_root_path.is_none());
        assert!(tab.overview_rel_dir.is_none());
        // Legacy tabs still serialize without any overview fields.
        let raw = serde_json::to_string(tab).unwrap();
        assert!(!raw.contains("overviewRootPath"));
        assert!(!raw.contains("overviewRelDir"));
    }

    #[test]
    fn overview_tab_round_trips_kind_and_overview_fields() {
        let snapshot = SessionSnapshot {
            folder: None,
            roots: vec![root_snapshot("C:/notes")],
            search_scope: None,
            active_tab: Some("overview:C:/notes::sub/dir".into()),
            sidebar_open: true,
            tabs: vec![overview_tab_snapshot(Some("C:/notes"), Some("sub/dir"))],
            split: None,
        };
        let raw = serde_json::to_string(&snapshot).unwrap();
        assert!(raw.contains("\"kind\":\"overview\""));
        assert!(raw.contains("\"overviewRootPath\":\"C:/notes\""));
        assert!(raw.contains("\"overviewRelDir\":\"sub/dir\""));
        assert!(raw.contains("\"path\":null"));

        let back: SessionSnapshot = serde_json::from_str(&raw).unwrap();
        let tab = &back.tabs[0];
        assert_eq!(tab.kind.as_deref(), Some("overview"));
        assert_eq!(tab.overview_root_path.as_deref(), Some("C:/notes"));
        assert_eq!(tab.overview_rel_dir.as_deref(), Some("sub/dir"));
        assert!(tab.path.is_none());
    }

    #[test]
    fn save_validation_drops_overview_tabs_with_bad_rel_dir_but_keeps_others() {
        let base = temp_dir();
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let note = root.join("note.md");
        std::fs::write(&note, "note").unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let note_s = note.to_string_lossy().into_owned();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();

        let mut snapshot = snapshot_with(
            vec![root_snapshot(&root_s)],
            Some(root_s.clone()),
            vec![
                tab_snapshot(Some(&note_s)),
                overview_tab_snapshot(Some(&root_s), Some("")),
                overview_tab_snapshot(Some(&root_s), Some("sub/nested")),
                overview_tab_snapshot(Some(&root_s), Some("..")),
                overview_tab_snapshot(Some(&root_s), Some("sub/../escape")),
                overview_tab_snapshot(Some(&root_s), Some("/abs/path")),
                overview_tab_snapshot(Some(&root_s), Some("C:/drive")),
                overview_tab_snapshot(Some(&root_s), Some("sub\\..\\escape")),
                overview_tab_snapshot(Some(&root_s), Some("bad\0segment")),
                overview_tab_snapshot(Some(&root_s), None),
            ],
        );

        assert!(sanitize_and_validate_snapshot(&allowed, &mut snapshot).is_ok());
        assert_eq!(snapshot.tabs.len(), 3);
        assert_eq!(snapshot.tabs[0].path.as_deref(), Some(note_s.as_str()));
        assert_eq!(snapshot.tabs[1].overview_rel_dir.as_deref(), Some(""));
        assert_eq!(
            snapshot.tabs[2].overview_rel_dir.as_deref(),
            Some("sub/nested")
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn save_validation_drops_overview_tabs_with_untrusted_root() {
        let base = temp_dir();
        let root = base.join("root");
        let other = base.join("other");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let note = root.join("note.md");
        std::fs::write(&note, "note").unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let other_s = other.to_string_lossy().into_owned();
        let note_s = note.to_string_lossy().into_owned();

        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();

        let mut snapshot = snapshot_with(
            vec![root_snapshot(&root_s)],
            Some(root_s.clone()),
            vec![
                tab_snapshot(Some(&note_s)),
                overview_tab_snapshot(Some(&other_s), Some("")),
                overview_tab_snapshot(None, Some("")),
                overview_tab_snapshot(Some("   "), Some("")),
            ],
        );
        assert!(sanitize_and_validate_snapshot(&allowed, &mut snapshot).is_ok());
        assert_eq!(snapshot.tabs.len(), 1);
        assert_eq!(snapshot.tabs[0].path.as_deref(), Some(note_s.as_str()));

        // A non-overview kind stays on the strict document path rule.
        let mut strict = tab_snapshot(Some(&other_s));
        strict.kind = Some("document".into());
        let mut snapshot = snapshot_with(
            vec![root_snapshot(&root_s)],
            Some(root_s.clone()),
            vec![strict],
        );
        assert!(matches!(
            sanitize_and_validate_snapshot(&allowed, &mut snapshot),
            Err(AppError::PathOutsideWorkspace(_))
        ));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn save_validation_keeps_overview_tab_with_empty_or_backslash_rel_dir() {
        let base = temp_dir();
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let root_s = root.to_string_lossy().into_owned();
        let mut allowed = AllowedPaths::default();
        allowed.grant(&root).unwrap();

        let mut snapshot = snapshot_with(
            vec![root_snapshot(&root_s)],
            Some(root_s.clone()),
            vec![
                overview_tab_snapshot(Some(&root_s), Some("")),
                overview_tab_snapshot(Some(&root_s), Some("sub\\nested")),
                overview_tab_snapshot(Some(&root_s), Some("./sub//nested/")),
            ],
        );
        assert!(sanitize_and_validate_snapshot(&allowed, &mut snapshot).is_ok());
        assert_eq!(snapshot.tabs.len(), 3);

        let _ = std::fs::remove_dir_all(&base);
    }
}
