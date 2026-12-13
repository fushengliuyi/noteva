use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::AppError;
use crate::fs::atomic::ExpectedWrites;

/// Windows reports several events (create/modify/access) for one save; coalesce
/// repeats of the same path within this window before doing any disk work.
const EVENT_DEDUPE_WINDOW: Duration = Duration::from_millis(150);

const IGNORED_SEGMENTS: &[&str] = &[
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "target",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsChangedEvent {
    pub workspace_id: String,
    pub root_path: String,
    pub rel_paths: Vec<String>,
    pub kind: String,
}

pub struct WorkspaceWatcher {
    _watcher: RecommendedWatcher,
}

impl WorkspaceWatcher {
    /// Start watching one or more root directories belonging to `workspace_id`.
    /// Each tuple is `(display_root_path, canonical_path)`.
    pub fn start(
        app: AppHandle,
        workspace_id: String,
        roots: Vec<(String, PathBuf)>,
        expected_writes: ExpectedWrites,
    ) -> Result<Self, AppError> {
        let mut canon_roots: Vec<(String, PathBuf)> = Vec::new();
        for (display, path) in roots {
            if let Ok(canon) = std::fs::canonicalize(&path) {
                canon_roots.push((display, canon));
            }
        }
        if canon_roots.is_empty() {
            return Err(AppError::InvalidPath("No valid roots to watch".into()));
        }

        let emit_roots = canon_roots.clone();
        let recent_events: Arc<Mutex<HashMap<PathBuf, Instant>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let dedupe = recent_events.clone();
        let mut watcher = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                let Ok(event) = res else {
                    return;
                };
                let mut by_root: HashMap<String, Vec<String>> = HashMap::new();
                for path in &event.paths {
                    if should_ignore_path(path) {
                        continue;
                    }
                    // Dedupe before the self-write probe, which reads and hashes
                    // the file — the costliest part of handling a save burst.
                    if let Ok(mut recent) = dedupe.lock() {
                        let now = Instant::now();
                        recent.retain(|_, seen| {
                            now.duration_since(*seen) < EVENT_DEDUPE_WINDOW
                        });
                        if recent.contains_key(path) {
                            continue;
                        }
                        recent.insert(path.clone(), now);
                    }
                    if expected_writes.is_self_write(path) {
                        continue;
                    }
                    for (display_root, canon_root) in &emit_roots {
                        if let Ok(stripped) = path.strip_prefix(canon_root) {
                            by_root
                                .entry(display_root.clone())
                                .or_default()
                                .push(stripped.to_string_lossy().replace('\\', "/"));
                            break;
                        }
                    }
                }
                let kind = format!("{:?}", event.kind);
                for (root_path, rel_paths) in by_root {
                    if rel_paths.is_empty() {
                        continue;
                    }
                    let payload = FsChangedEvent {
                        workspace_id: workspace_id.clone(),
                        root_path,
                        rel_paths,
                        kind: kind.clone(),
                    };
                    let _ = app.emit("workspace:fs-changed", payload);
                }
            },
            Config::default(),
        )
        .map_err(|e| AppError::InvalidPath(format!("FS watcher error: {e}")))?;

        for (_, canon_root) in &canon_roots {
            let _ = watcher.watch(canon_root, RecursiveMode::Recursive);
        }

        Ok(Self { _watcher: watcher })
    }
}

fn should_ignore_path(path: &Path) -> bool {
    for comp in path.components() {
        let name = comp.as_os_str().to_string_lossy();
        if name.starts_with(".noteva-tmp-") || IGNORED_SEGMENTS.contains(&name.as_ref()) {
            return true;
        }
    }
    false
}
