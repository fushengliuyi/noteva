use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::fs::atomic::{sha256_hex, write_binary_atomic};

/// The state Noteva persists in AppData: the recent-files list, per-file crash
/// drafts, and one Hot Exit session snapshot (open folder/tabs). User
/// documents remain the single source of truth.
///
/// The inner `rusqlite::Connection` is not `Sync`, so it lives inside a
/// `Mutex`; this keeps `&AppDb` shareable across threads and async tasks.
pub struct AppDb {
    conn: Mutex<Connection>,
    app_data_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentFileRecord {
    pub path: String,
    pub file_name: String,
    pub last_opened_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarSortPrefs {
    pub global_mode: String,
    pub manual_orders: HashMap<String, Vec<String>>,
    pub folder_overrides: HashMap<String, String>,
}

impl Default for SidebarSortPrefs {
    fn default() -> Self {
        Self {
            global_mode: "name".to_string(),
            manual_orders: HashMap::new(),
            folder_overrides: HashMap::new(),
        }
    }
}

fn is_valid_sort_mode(mode: &str) -> bool {
    matches!(mode, "name" | "modified" | "manual")
}

fn is_valid_folder_override(mode: &str) -> bool {
    matches!(mode, "name" | "modified")
}

fn parent_key_of(key: &str) -> String {
    match key.rfind('/') {
        Some(index) if index > 0 => key[..index].to_string(),
        _ => String::new(),
    }
}

fn base_name_of(path: &str) -> String {
    path.replace('\\', "/")
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string()
}

fn is_under_or_self(key: &str, prefix_key: &str) -> bool {
    key == prefix_key || key.starts_with(&format!("{prefix_key}/"))
}

fn load_manual_orders(conn: &Connection) -> Result<HashMap<String, Vec<String>>, AppError> {
    let mut stmt = conn.prepare("SELECT parent_key, names FROM manual_sort_orders")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut out = HashMap::new();
    for row in rows {
        let (key, raw) = row?;
        let Ok(names) = serde_json::from_str::<Vec<String>>(&raw) else {
            continue;
        };
        let normalized_key = path_key(&key);
        if normalized_key.is_empty() {
            continue;
        }
        let cleaned: Vec<String> = names
            .into_iter()
            .filter(|name| !name.is_empty())
            .collect();
        out.insert(normalized_key, cleaned);
    }
    Ok(out)
}

fn load_folder_overrides(conn: &Connection) -> Result<HashMap<String, String>, AppError> {
    let mut stmt = conn.prepare("SELECT folder_key, mode FROM folder_sort_overrides")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut out = HashMap::new();
    for row in rows {
        let (key, mode) = row?;
        if !is_valid_folder_override(&mode) {
            continue;
        }
        let normalized_key = path_key(&key);
        if normalized_key.is_empty() {
            continue;
        }
        out.insert(normalized_key, mode);
    }
    Ok(out)
}

fn replace_manual_orders(
    conn: &Connection,
    orders: &HashMap<String, Vec<String>>,
) -> Result<(), AppError> {
    conn.execute("DELETE FROM manual_sort_orders", [])?;
    for (key, names) in orders {
        if names.is_empty() {
            continue;
        }
        let raw = serde_json::to_string(names)
            .map_err(|e| AppError::InvalidPath(format!("Serialize sort order: {e}")))?;
        conn.execute(
            "INSERT INTO manual_sort_orders (parent_key, names) VALUES (?1, ?2)",
            params![key, raw],
        )?;
    }
    Ok(())
}

fn replace_folder_overrides(
    conn: &Connection,
    overrides: &HashMap<String, String>,
) -> Result<(), AppError> {
    conn.execute("DELETE FROM folder_sort_overrides", [])?;
    for (key, mode) in overrides {
        if !is_valid_folder_override(mode) {
            continue;
        }
        conn.execute(
            "INSERT INTO folder_sort_overrides (folder_key, mode) VALUES (?1, ?2)",
            params![key, mode],
        )?;
    }
    Ok(())
}

/// Case- and separator-insensitive key used only for comparing paths; the
/// original string is stored so the UI sees the casing the user picked.
fn path_key(path: &str) -> String {
    path.replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

fn relative_suffix(path: &str, prefix_key: &str) -> Option<String> {
    let prefix_parts = prefix_key.split('/').count();
    let normalized = path.replace('\\', "/");
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts.len() < prefix_parts {
        return None;
    }
    if parts[..prefix_parts].join("/").to_lowercase() != prefix_key {
        return None;
    }
    Some(parts[prefix_parts..].join("/"))
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl AppDb {
    pub fn open(app_data_dir: &Path) -> Result<Self, AppError> {
        fs::create_dir_all(app_data_dir)?;
        fs::create_dir_all(app_data_dir.join("crash-recovery"))?;

        let db_path = app_data_dir.join("state.db");
        let conn = Connection::open(db_path)?;
        // New databases only carry the tables the editor-first app still uses.
        // Databases from older releases keep their legacy workspace/snapshot
        // tables untouched; nothing reads or writes them anymore.
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS recent_files (
                 path              TEXT PRIMARY KEY,
                 file_name         TEXT NOT NULL,
                 last_opened_at    INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS session_state (
                 id                INTEGER PRIMARY KEY CHECK (id = 1),
                 payload           TEXT NOT NULL,
                 updated_at        INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS pinned_files (
                 path              TEXT PRIMARY KEY,
                 pinned_at         INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS sidebar_sort_state (
                 id                INTEGER PRIMARY KEY CHECK (id = 1),
                 mode              TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS manual_sort_orders (
                 parent_key        TEXT PRIMARY KEY,
                 names             TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS folder_sort_overrides (
                 folder_key        TEXT PRIMARY KEY,
                 mode              TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS document_created_times (
                 path_key          TEXT PRIMARY KEY,
                 created_ms        INTEGER NOT NULL
             );",
        )?;

        Ok(Self {
            conn: Mutex::new(conn),
            app_data_dir: app_data_dir.to_path_buf(),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, AppError> {
        self.conn.lock().map_err(|_| AppError::LockPoisoned)
    }

    pub fn record_recent_file(&self, path: &str, file_name: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO recent_files (path, file_name, last_opened_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(path) DO UPDATE SET
                file_name = excluded.file_name,
                last_opened_at = excluded.last_opened_at",
            params![path, file_name, now_ms()],
        )?;
        conn.execute(
            "DELETE FROM recent_files WHERE path NOT IN (
                SELECT path FROM recent_files ORDER BY last_opened_at DESC LIMIT 50
             )",
            [],
        )?;
        Ok(())
    }

    pub fn list_recent_files(&self) -> Result<Vec<RecentFileRecord>, AppError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT path, file_name, last_opened_at FROM recent_files
             ORDER BY last_opened_at DESC LIMIT 50",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(RecentFileRecord {
                path: r.get(0)?,
                file_name: r.get(1)?,
                last_opened_at: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn remove_recent_file(&self, path: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM recent_files WHERE path = ?1", params![path])?;
        Ok(())
    }

    /// Pin or unpin a document. Pins live in AppData only; the user's folder
    /// never receives a metadata file.
    pub fn set_file_pinned(&self, path: &str, pinned: bool) -> Result<(), AppError> {
        let conn = self.lock()?;
        let key = path_key(path);
        let mut stmt = conn.prepare("SELECT path FROM pinned_files")?;
        let existing: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .filter_map(|row| row.ok())
            .collect();
        for stored in existing {
            if path_key(&stored) == key {
                conn.execute("DELETE FROM pinned_files WHERE path = ?1", params![stored])?;
            }
        }
        if pinned {
            conn.execute(
                "INSERT INTO pinned_files (path, pinned_at) VALUES (?1, ?2)",
                params![path, now_ms()],
            )?;
        }
        Ok(())
    }

    pub fn list_pinned_files(&self) -> Result<Vec<String>, AppError> {
        let conn = self.lock()?;
        let mut stmt =
            conn.prepare("SELECT path FROM pinned_files ORDER BY pinned_at DESC, path ASC")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Drop a single pinned path (normalized comparison).
    pub fn remove_pinned_file(&self, path: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        let key = path_key(path);
        let mut stmt = conn.prepare("SELECT path FROM pinned_files")?;
        let existing: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .filter_map(|row| row.ok())
            .collect();
        for stored in existing {
            if path_key(&stored) == key {
                conn.execute("DELETE FROM pinned_files WHERE path = ?1", params![stored])?;
            }
        }
        Ok(())
    }

    /// Drop pins for a path and, when it is a folder, everything beneath it.
    pub fn remove_pinned_under(&self, prefix: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        let prefix_key = path_key(prefix);
        let mut stmt = conn.prepare("SELECT path FROM pinned_files")?;
        let existing: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .filter_map(|row| row.ok())
            .collect();
        for stored in existing {
            let key = path_key(&stored);
            let under = key == prefix_key
                || key.starts_with(&format!("{prefix_key}/"));
            if under {
                conn.execute("DELETE FROM pinned_files WHERE path = ?1", params![stored])?;
            }
        }
        Ok(())
    }

    /// Keep pins attached to files and folders across rename/move operations.
    pub fn rename_pinned_under(&self, old_prefix: &str, new_prefix: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        let old_key = path_key(old_prefix);
        let mut stmt = conn.prepare("SELECT path, pinned_at FROM pinned_files")?;
        let existing: Vec<(String, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .filter_map(|row| row.ok())
            .collect();
        drop(stmt);
        let mut moved: Vec<(String, i64)> = Vec::new();
        for (stored, pinned_at) in existing {
            if let Some(suffix) = relative_suffix(&stored, &old_key) {
                let updated = if suffix.is_empty() {
                    new_prefix.to_string()
                } else {
                    format!("{}/{}", new_prefix.trim_end_matches(['/', '\\']), suffix)
                };
                conn.execute("DELETE FROM pinned_files WHERE path = ?1", params![stored])?;
                moved.push((updated, pinned_at));
            }
        }
        for (updated, pinned_at) in moved {
            let updated_key = path_key(&updated);
            let mut stmt2 = conn.prepare("SELECT path FROM pinned_files")?;
            let clashes: Vec<String> = stmt2
                .query_map([], |r| r.get::<_, String>(0))?
                .filter_map(|row| row.ok())
                .filter(|stored| path_key(stored) == updated_key)
                .collect();
            drop(stmt2);
            for clash in clashes {
                conn.execute("DELETE FROM pinned_files WHERE path = ?1", params![clash])?;
            }
            conn.execute(
                "INSERT OR REPLACE INTO pinned_files (path, pinned_at) VALUES (?1, ?2)",
                params![updated, pinned_at],
            )?;
        }
        Ok(())
    }

    /// Sidebar sort preferences live only in AppData (`state.db`); user folders
    /// never receive ordering metadata files.
    pub fn get_sidebar_sort_prefs(&self) -> Result<SidebarSortPrefs, AppError> {
        let conn = self.lock()?;
        let mode: Option<String> = conn
            .query_row("SELECT mode FROM sidebar_sort_state WHERE id = 1", [], |r| {
                r.get(0)
            })
            .optional()?;
        let global_mode = mode
            .filter(|value| is_valid_sort_mode(value))
            .unwrap_or_else(|| "name".to_string());
        Ok(SidebarSortPrefs {
            global_mode,
            manual_orders: load_manual_orders(&conn)?,
            folder_overrides: load_folder_overrides(&conn)?,
        })
    }

    pub fn set_sidebar_sort_mode(&self, mode: &str) -> Result<(), AppError> {
        if !is_valid_sort_mode(mode) {
            return Err(AppError::InvalidPath(format!(
                "Invalid sidebar sort mode: {mode}"
            )));
        }
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO sidebar_sort_state (id, mode) VALUES (1, ?1)
             ON CONFLICT(id) DO UPDATE SET mode = excluded.mode",
            params![mode],
        )?;
        Ok(())
    }

    /// Replace the manual order of direct children under `parent_path`.
    /// An empty list removes the stored row.
    pub fn set_manual_sort_order(
        &self,
        parent_path: &str,
        names: &[String],
    ) -> Result<(), AppError> {
        let conn = self.lock()?;
        let key = path_key(parent_path);
        if key.is_empty() {
            return Err(AppError::InvalidPath(
                "Manual sort parent path is empty".to_string(),
            ));
        }
        if names.iter().any(|name| name.is_empty()) {
            return Err(AppError::InvalidPath(
                "Manual sort order contains an empty name".to_string(),
            ));
        }
        if names.is_empty() {
            conn.execute(
                "DELETE FROM manual_sort_orders WHERE parent_key = ?1",
                params![key],
            )?;
            return Ok(());
        }
        let raw = serde_json::to_string(names)
            .map_err(|e| AppError::InvalidPath(format!("Serialize sort order: {e}")))?;
        conn.execute(
            "INSERT INTO manual_sort_orders (parent_key, names) VALUES (?1, ?2)
             ON CONFLICT(parent_key) DO UPDATE SET names = excluded.names",
            params![key, raw],
        )?;
        Ok(())
    }

    /// Set or clear a folder-level sort override. Only `name` and `modified`
    /// are valid overrides; `None` removes the override and follows the global
    /// (or nearest ancestor) mode again.
    pub fn set_folder_sort_override(
        &self,
        folder_path: &str,
        mode: Option<&str>,
    ) -> Result<(), AppError> {
        let conn = self.lock()?;
        let key = path_key(folder_path);
        if key.is_empty() {
            return Err(AppError::InvalidPath(
                "Sort override folder path is empty".to_string(),
            ));
        }
        match mode {
            None => {
                conn.execute(
                    "DELETE FROM folder_sort_overrides WHERE folder_key = ?1",
                    params![key],
                )?;
                Ok(())
            }
            Some(value) if is_valid_folder_override(value) => {
                conn.execute(
                    "INSERT INTO folder_sort_overrides (folder_key, mode) VALUES (?1, ?2)
                     ON CONFLICT(folder_key) DO UPDATE SET mode = excluded.mode",
                    params![key, value],
                )?;
                Ok(())
            }
            Some(value) => Err(AppError::InvalidPath(format!(
                "Invalid folder sort override: {value}"
            ))),
        }
    }

    /// Drop manual orders/overrides for a removed path and its descendants, and
    /// remove the name from the parent directory's manual order list.
    pub fn remove_sort_state_under(&self, prefix: &str) -> Result<(), AppError> {
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let key = path_key(prefix);
        if key.is_empty() {
            return Ok(());
        }
        let base = base_name_of(prefix).to_lowercase();
        let mut orders = load_manual_orders(&tx)?;
        orders.retain(|stored_key, _| !is_under_or_self(stored_key, &key));
        let parent = parent_key_of(&key);
        if let Some(row) = orders.get_mut(&parent) {
            row.retain(|name| name.to_lowercase() != base);
            if row.is_empty() {
                orders.remove(&parent);
            }
        }
        let mut overrides = load_folder_overrides(&tx)?;
        overrides.retain(|stored_key, _| !is_under_or_self(stored_key, &key));
        replace_manual_orders(&tx, &orders)?;
        replace_folder_overrides(&tx, &overrides)?;
        tx.commit()?;
        Ok(())
    }

    /// Migrate manual orders and folder overrides when `old_prefix` is renamed
    /// or moved to `new_prefix`, and keep the parent manual child lists in sync.
    pub fn rename_sort_state_under(&self, old_prefix: &str, new_prefix: &str) -> Result<(), AppError> {
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let old_key = path_key(old_prefix);
        let new_key = path_key(new_prefix);
        if old_key.is_empty() || new_key.is_empty() || old_key == new_key {
            return Ok(());
        }
        let mut orders = load_manual_orders(&tx)?;
        let under_orders: Vec<String> = orders
            .keys()
            .filter(|stored_key| is_under_or_self(stored_key, &old_key))
            .cloned()
            .collect();
        for stored_key in under_orders {
            if let Some(names) = orders.remove(&stored_key) {
                let suffix = &stored_key[old_key.len()..];
                orders.insert(format!("{new_key}{suffix}"), names);
            }
        }
        let mut overrides = load_folder_overrides(&tx)?;
        let under_overrides: Vec<String> = overrides
            .keys()
            .filter(|stored_key| is_under_or_self(stored_key, &old_key))
            .cloned()
            .collect();
        for stored_key in under_overrides {
            if let Some(mode) = overrides.remove(&stored_key) {
                let suffix = &stored_key[old_key.len()..];
                overrides.insert(format!("{new_key}{suffix}"), mode);
            }
        }

        let old_base = base_name_of(old_prefix).to_lowercase();
        let new_display = base_name_of(new_prefix);
        let new_base = new_display.to_lowercase();
        let old_parent = parent_key_of(&old_key);
        let new_parent = parent_key_of(&new_key);
        if old_parent == new_parent {
            if let Some(row) = orders.get_mut(&old_parent) {
                for name in row.iter_mut() {
                    if name.to_lowercase() == old_base {
                        *name = new_display.clone();
                    }
                }
            }
        } else {
            if let Some(row) = orders.get_mut(&old_parent) {
                row.retain(|name| name.to_lowercase() != old_base);
                if row.is_empty() {
                    orders.remove(&old_parent);
                }
            }
            if let Some(row) = orders.get_mut(&new_parent) {
                if !row.iter().any(|name| name.to_lowercase() == new_base) {
                    row.push(new_display.clone());
                }
            }
        }

        replace_manual_orders(&tx, &orders)?;
        replace_folder_overrides(&tx, &overrides)?;
        tx.commit()?;
        Ok(())
    }

    /// First-seen creation timestamp for a document path, where callers pass
    /// the filesystem creation time or its modified-time fallback. Existing
    /// records win, so atomic rewrites (which reset creation time on Windows)
    /// cannot change it. Returns the effective value.
    pub fn record_document_created(
        &self,
        path: &str,
        fs_created_ms: u64,
    ) -> Result<u64, AppError> {
        let key = path_key(path);
        if key.is_empty() {
            return Ok(fs_created_ms);
        }
        let conn = self.lock()?;
        if let Some(existing) = conn
            .query_row(
                "SELECT created_ms FROM document_created_times WHERE path_key = ?1",
                params![key],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
        {
            return Ok(existing.max(0) as u64);
        }
        let stored = i64::try_from(fs_created_ms).unwrap_or(i64::MAX);
        conn.execute(
            "INSERT INTO document_created_times (path_key, created_ms) VALUES (?1, ?2)",
            params![key, stored],
        )?;
        Ok(fs_created_ms)
    }

    /// Move first-seen creation records for a renamed/moved file or folder.
    pub fn rename_document_created_under(
        &self,
        old_prefix: &str,
        new_prefix: &str,
    ) -> Result<(), AppError> {
        let old_key = path_key(old_prefix);
        let new_key = path_key(new_prefix);
        if old_key.is_empty() || new_key.is_empty() || old_key == new_key {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let rows: Vec<(String, i64)> = {
            let mut stmt = tx.prepare(
                "SELECT path_key, created_ms FROM document_created_times",
            )?;
            let mapped = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?;
            mapped.collect::<Result<Vec<_>, _>>()?
        };
        for (stored_key, value) in rows {
            if !is_under_or_self(&stored_key, &old_key) {
                continue;
            }
            let suffix = &stored_key[old_key.len()..];
            tx.execute(
                "DELETE FROM document_created_times WHERE path_key = ?1",
                params![stored_key],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO document_created_times (path_key, created_ms) VALUES (?1, ?2)",
                params![format!("{new_key}{suffix}"), value],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Remove first-seen creation records for a deleted file/folder subtree.
    pub fn remove_document_created_under(&self, prefix: &str) -> Result<(), AppError> {
        let key = path_key(prefix);
        if key.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let rows: Vec<String> = {
            let mut stmt = tx.prepare("SELECT path_key FROM document_created_times")?;
            let mapped = stmt.query_map([], |row| row.get::<_, String>(0))?;
            mapped.collect::<Result<Vec<_>, _>>()?
        };
        for stored_key in rows {
            if is_under_or_self(&stored_key, &key) {
                tx.execute(
                    "DELETE FROM document_created_times WHERE path_key = ?1",
                    params![stored_key],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn save_session(&self, payload: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO session_state (id, payload, updated_at) VALUES (1, ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET
                payload = excluded.payload,
                updated_at = excluded.updated_at",
            params![payload, now_ms()],
        )?;
        Ok(())
    }

    pub fn load_session(&self) -> Result<Option<String>, AppError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare("SELECT payload FROM session_state WHERE id = 1")?;
        let mut rows = stmt.query([])?;
        match rows.next()? {
            Some(row) => Ok(Some(row.get(0)?)),
            None => Ok(None),
        }
    }

    fn path_crash_draft_path(&self, path: &str) -> PathBuf {
        let key = sha256_hex(format!("standalone::{path}").as_bytes());
        self.app_data_dir
            .join("crash-recovery")
            .join(format!("{key}.json"))
    }

    pub fn write_path_crash_draft(
        &self,
        path: &str,
        content: &str,
        base_disk_sha256: &str,
    ) -> Result<(), AppError> {
        let draft = serde_json::json!({
            "path": path,
            "content": content,
            "baseDiskSha256": base_disk_sha256,
            "updatedAt": now_ms(),
        });
        let file = self.path_crash_draft_path(path);
        if let Some(parent) = file.parent() {
            fs::create_dir_all(parent)?;
        }
        let serialized = serde_json::to_string(&draft)
            .map_err(|e| AppError::InvalidPath(format!("Serialize draft: {e}")))?;
        // Crash drafts must survive a power loss: write a temp file, fsync it,
        // then atomically rename over the previous draft.
        write_binary_atomic(&file, serialized.as_bytes())?;
        Ok(())
    }

    pub fn clear_path_crash_draft(&self, path: &str) -> Result<(), AppError> {
        let file = self.path_crash_draft_path(path);
        if file.exists() {
            let _ = fs::remove_file(file);
        }
        Ok(())
    }

    pub fn list_path_crash_drafts(&self) -> Result<Vec<serde_json::Value>, AppError> {
        let dir = self.app_data_dir.join("crash-recovery");
        let mut out = Vec::new();
        if !dir.exists() {
            return Ok(out);
        }
        for entry in fs::read_dir(dir)? {
            let Ok(entry) = entry else { continue };
            let Ok(raw) = fs::read_to_string(entry.path()) else { continue };
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
                if value.get("path").is_some() {
                    out.push(value);
                }
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db() -> (PathBuf, AppDb) {
        let dir = std::env::temp_dir().join(format!("noteva-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = AppDb::open(&dir).unwrap();
        (dir, db)
    }

    #[test]
    fn pins_persist_and_toggle() {
        let (dir, db) = temp_db();
        db.set_file_pinned(r"F:\Notes\a.md", true).unwrap();
        db.set_file_pinned(r"F:\Notes\b.md", true).unwrap();
        let listed = db.list_pinned_files().unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().any(|p| p.ends_with("a.md")));

        // Unpin using a different separator/casing still matches.
        db.set_file_pinned("f:/notes/A.MD", false).unwrap();
        let after = db.list_pinned_files().unwrap();
        assert_eq!(after.len(), 1);
        assert!(after[0].ends_with("b.md"));

        // Reopening the on-disk database keeps the pin.
        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(reopened.list_pinned_files().unwrap().len(), 1);
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pins_follow_renames_and_moves() {
        let (dir, db) = temp_db();
        db.set_file_pinned(r"F:\Notes\sub\a.md", true).unwrap();
        db.set_file_pinned(r"F:\Notes\other.md", true).unwrap();

        db.rename_pinned_under(r"F:\Notes\sub\a.md", r"F:\Notes\archive\a.md")
            .unwrap();
        let listed = db.list_pinned_files().unwrap();
        assert!(listed.iter().any(|p| p.replace('\\', "/").to_lowercase() == "f:/notes/archive/a.md"));
        assert!(!listed.iter().any(|p| p.ends_with("sub\\a.md")));

        // Folder renames move every pin below the folder.
        db.rename_pinned_under(r"F:\Notes", r"F:\Vault").unwrap();
        let moved = db.list_pinned_files().unwrap();
        assert_eq!(moved.len(), 2);
        assert!(moved.iter().all(|p| p.replace('\\', "/").starts_with("F:/Vault/") || p.replace('\\', "/").starts_with("f:/vault/")));

        db.remove_pinned_under(r"F:\Vault\archive").unwrap();
        assert_eq!(db.list_pinned_files().unwrap().len(), 1);
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn names(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn sort_key(path: &str) -> String {
        path_key(path)
    }

    #[test]
    fn sidebar_sort_prefs_default_persist_and_validate() {
        let (dir, db) = temp_db();
        let defaults = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(defaults.global_mode, "name");
        assert!(defaults.manual_orders.is_empty());
        assert!(defaults.folder_overrides.is_empty());

        db.set_sidebar_sort_mode("manual").unwrap();
        db.set_manual_sort_order(r"F:\Notes\", &names(&["b.md", "a.md"]))
            .unwrap();
        db.set_folder_sort_override(r"F:\Notes\Docs\", Some("modified"))
            .unwrap();

        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(prefs.global_mode, "manual");
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes")),
            Some(&names(&["b.md", "a.md"]))
        );
        assert_eq!(
            prefs.folder_overrides.get(&sort_key(r"F:/Notes/Docs")),
            Some(&"modified".to_string())
        );

        // Invalid modes / overrides are rejected without touching stored state.
        assert!(db.set_sidebar_sort_mode("recent").is_err());
        assert!(db
            .set_folder_sort_override(r"F:\Notes\Docs", Some("manual"))
            .is_err());
        assert!(db
            .set_manual_sort_order(r"F:\Notes", &names(&[""]))
            .is_err());

        // Replacing, clearing and removing rows use normalized keys.
        db.set_folder_sort_override(r"f:/notes/docs", Some("name"))
            .unwrap();
        db.set_folder_sort_override(r"F:\NOTES\DOCS", None)
            .unwrap();
        db.set_folder_sort_override(r"F:\Notes\Other", Some("name"))
            .unwrap();
        db.set_manual_sort_order(r"F:\NOTES", &[]).unwrap();
        let after = db.get_sidebar_sort_prefs().unwrap();
        assert!(after.manual_orders.is_empty());
        assert_eq!(
            after.folder_overrides.get(&sort_key(r"F:/Notes/Other")),
            Some(&"name".to_string())
        );
        assert_eq!(after.folder_overrides.len(), 1);

        // Reopening state.db keeps the persisted mode and overrides.
        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        let persisted = reopened.get_sidebar_sort_prefs().unwrap();
        assert_eq!(persisted.global_mode, "manual");
        assert_eq!(persisted.folder_overrides.len(), 1);
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn legacy_database_without_sort_tables_upgrades_with_defaults() {
        let dir = std::env::temp_dir().join(format!("noteva-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        {
            let conn = Connection::open(dir.join("state.db")).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE recent_files (
                     path TEXT PRIMARY KEY,
                     file_name TEXT NOT NULL,
                     last_opened_at INTEGER NOT NULL
                 );
                 CREATE TABLE session_state (
                     id INTEGER PRIMARY KEY CHECK (id = 1),
                     payload TEXT NOT NULL,
                     updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE pinned_files (
                     path TEXT PRIMARY KEY,
                     pinned_at INTEGER NOT NULL
                 );
                 INSERT INTO pinned_files (path, pinned_at) VALUES ('F:/Notes/a.md', 1);",
            )
            .unwrap();
        }
        let db = AppDb::open(&dir).unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(prefs, SidebarSortPrefs::default());
        assert_eq!(db.list_pinned_files().unwrap(), vec!["F:/Notes/a.md"]);
        db.set_sidebar_sort_mode("modified").unwrap();
        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(
            reopened.get_sidebar_sort_prefs().unwrap().global_mode,
            "modified"
        );
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn sort_state_cleanup_removes_subtrees_and_parent_list_names() {
        let (dir, db) = temp_db();
        db.set_sidebar_sort_mode("manual").unwrap();
        db.set_manual_sort_order(r"F:\Notes", &names(&["docs", "a.md", "b.md"]))
            .unwrap();
        db.set_manual_sort_order(r"F:\Notes\docs", &names(&["z.md", "x.md"]))
            .unwrap();
        db.set_manual_sort_order(
            r"F:\Notes\docs\child",
            &names(&["inner.md"]),
        )
        .unwrap();
        db.set_manual_sort_order(r"F:\Notes\other", &names(&["o.md"]))
            .unwrap();
        db.set_folder_sort_override(r"F:\Notes\docs", Some("modified"))
            .unwrap();
        db.set_folder_sort_override(r"F:\Notes\docs\child", Some("name"))
            .unwrap();
        db.set_folder_sort_override(r"F:\Notes\other", Some("modified"))
            .unwrap();

        db.remove_sort_state_under(r"F:\Notes\docs").unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes")),
            Some(&names(&["a.md", "b.md"]))
        );
        assert_eq!(prefs.manual_orders.len(), 2);
        assert!(!prefs
            .manual_orders
            .contains_key(&sort_key(r"F:/Notes/docs")));
        assert!(!prefs
            .manual_orders
            .contains_key(&sort_key(r"F:/Notes/docs/child")));
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes/other")),
            Some(&names(&["o.md"]))
        );
        assert_eq!(prefs.folder_overrides.len(), 1);
        assert!(prefs
            .folder_overrides
            .contains_key(&sort_key(r"F:/Notes/other")));

        // Removing a file only drops its own name from the parent list.
        db.remove_sort_state_under(r"F:\Notes\A.MD").unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes")),
            Some(&names(&["b.md"]))
        );
        db.remove_sort_state_under(r"F:\Notes\b.md").unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert!(!prefs.manual_orders.contains_key(&sort_key(r"F:/Notes")));
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn sort_state_migration_updates_keys_lists_and_override() {
        let (dir, db) = temp_db();
        db.set_sidebar_sort_mode("manual").unwrap();
        db.set_manual_sort_order(r"F:\Notes", &names(&["docs", "a.md", "b.md"]))
            .unwrap();
        db.set_manual_sort_order(r"F:\Notes\docs", &names(&["z.md", "x.md"]))
            .unwrap();
        db.set_manual_sort_order(
            r"F:\Notes\docs\child",
            &names(&["inner.md"]),
        )
        .unwrap();
        db.set_manual_sort_order(r"F:\Notes\other", &names(&["o.md"]))
            .unwrap();
        db.set_folder_sort_override(r"F:\Notes\docs", Some("modified"))
            .unwrap();
        db.set_folder_sort_override(r"F:\Notes\docs\child", Some("name"))
            .unwrap();

        // Same-parent folder rename preserves position and updates casing.
        db.rename_sort_state_under(r"F:\Notes\docs", r"F:\Notes\Guides")
            .unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes")),
            Some(&names(&["Guides", "a.md", "b.md"]))
        );
        assert!(!prefs
            .manual_orders
            .contains_key(&sort_key(r"F:/Notes/docs")));
        assert_eq!(
            prefs
                .manual_orders
                .get(&sort_key(r"F:/Notes/Guides")),
            Some(&names(&["z.md", "x.md"]))
        );
        assert_eq!(
            prefs
                .manual_orders
                .get(&sort_key(r"F:/Notes/Guides/child")),
            Some(&names(&["inner.md"]))
        );
        assert_eq!(
            prefs
                .folder_overrides
                .get(&sort_key(r"F:/Notes/Guides")),
            Some(&"modified".to_string())
        );
        assert_eq!(
            prefs
                .folder_overrides
                .get(&sort_key(r"F:/Notes/Guides/child")),
            Some(&"name".to_string())
        );

        // File rename updates the parent's list in place.
        db.rename_sort_state_under(r"F:\Notes\b.md", r"F:\Notes\c.md")
            .unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes")),
            Some(&names(&["Guides", "a.md", "c.md"]))
        );

        // Cross-parent moves drop from the source and append to an existing
        // destination list; a destination without a list stays untouched.
        db.rename_sort_state_under(r"F:\Notes\a.md", r"F:\Notes\other\a2.md")
            .unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes")),
            Some(&names(&["Guides", "c.md"]))
        );
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes/other")),
            Some(&names(&["o.md", "a2.md"]))
        );
        db.rename_sort_state_under(r"F:\Notes\Guides", r"F:\Notes\other\Guides")
            .unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes")),
            Some(&names(&["c.md"]))
        );
        assert_eq!(
            prefs.manual_orders.get(&sort_key(r"F:/Notes/other")),
            Some(&names(&["o.md", "a2.md", "Guides"]))
        );
        assert_eq!(
            prefs
                .manual_orders
                .get(&sort_key(r"F:/Notes/other/Guides")),
            Some(&names(&["z.md", "x.md"]))
        );
        assert_eq!(
            prefs
                .folder_overrides
                .get(&sort_key(r"F:/Notes/other/Guides")),
            Some(&"modified".to_string())
        );
        db.rename_sort_state_under(r"F:\Notes\c.md", r"F:\Notes\fresh\c.md")
            .unwrap();
        let prefs = db.get_sidebar_sort_prefs().unwrap();
        assert!(!prefs
            .manual_orders
            .contains_key(&sort_key(r"F:/Notes/fresh")));
        assert!(!prefs.manual_orders.contains_key(&sort_key(r"F:/Notes")));
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn crash_draft_is_written_atomically_and_readable() {
        let (dir, db) = temp_db();
        db.write_path_crash_draft(r"F:\Notes\a.md", "draft body", "abc123")
            .unwrap();
        let drafts = db.list_path_crash_drafts().unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0]["content"], "draft body");
        // Replacing an existing draft leaves exactly one file and no temp files.
        db.write_path_crash_draft(r"F:\Notes\a.md", "new body", "abc123")
            .unwrap();
        let drafts = db.list_path_crash_drafts().unwrap();
        assert_eq!(drafts.len(), 1);
        assert_eq!(drafts[0]["content"], "new body");
        let entries: Vec<_> = fs::read_dir(dir.join("crash-recovery"))
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(entries.len(), 1);
        assert!(!entries[0].file_name().to_string_lossy().starts_with(".noteva-tmp-"));
        db.clear_path_crash_draft(r"F:\Notes\a.md").unwrap();
        assert!(db.list_path_crash_drafts().unwrap().is_empty());
        drop(db);
        fs::remove_dir_all(&dir).unwrap();
    }


    #[test]
    fn document_created_times_keep_first_seen_value() {
        let (dir, db) = temp_db();
        assert_eq!(
            db.record_document_created(r"F:\Notes\a.md", 1_000).unwrap(),
            1_000
        );
        // Repeated reads keep the original value even if fs created changes.
        assert_eq!(
            db.record_document_created("f:/notes/A.MD", 9_999).unwrap(),
            1_000
        );
        // Callers fall back to the modified time before recording a first sight.
        assert_eq!(
            db.record_document_created(r"F:\Notes\b.md", 2_000).unwrap(),
            2_000
        );
        // Both missing still records a stable value.
        assert_eq!(
            db.record_document_created(r"F:\Notes\c.md", 0).unwrap(),
            0
        );
        assert_eq!(
            db.record_document_created(r"F:\Notes\c.md", 5_000).unwrap(),
            0
        );
        // Reopening keeps the records.
        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(
            reopened.record_document_created(r"F:\Notes\a.md", 7).unwrap(),
            1_000
        );
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn document_created_times_follow_renames_and_removals() {
        let (dir, db) = temp_db();
        db.record_document_created(r"F:\Notes\sub\a.md", 100).unwrap();
        db.record_document_created(r"F:\Notes\sub\b.md", 200).unwrap();
        db.record_document_created(r"F:\Notes\other.md", 300).unwrap();

        // File rename follows.
        db.rename_document_created_under(r"F:\Notes\sub\a.md", r"F:\Notes\moved.md")
            .unwrap();
        assert_eq!(
            db.record_document_created(r"F:\Notes\moved.md", 1).unwrap(),
            100
        );

        // Folder move migrates all remaining descendants.
        db.rename_document_created_under(r"F:\Notes\sub", r"F:\Vault\sub")
            .unwrap();
        assert_eq!(
            db.record_document_created(r"F:\Vault\sub\b.md", 1).unwrap(),
            200
        );
        // Removed prefix is forgotten (a new record takes the new value).
        assert_eq!(
            db.record_document_created(r"F:\Notes\sub\b.md", 500).unwrap(),
            500
        );
        // Unrelated path untouched.
        assert_eq!(
            db.record_document_created(r"F:\Notes\other.md", 1).unwrap(),
            300
        );

        // Removing a folder clears descendants.
        db.remove_document_created_under(r"F:\Vault").unwrap();
        assert_eq!(
            db.record_document_created(r"F:\Vault\sub\b.md", 900).unwrap(),
            900
        );
        assert_eq!(
            db.record_document_created(r"F:\Notes\other.md", 1).unwrap(),
            300
        );
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn document_created_table_is_added_to_legacy_databases() {
        let dir = std::env::temp_dir().join(format!("noteva-db-legacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        {
            let conn = Connection::open(dir.join("state.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE recent_files (
                    path TEXT PRIMARY KEY,
                    file_name TEXT NOT NULL,
                    last_opened_at INTEGER NOT NULL
                 );
                 CREATE TABLE manual_sort_orders (
                    parent_key TEXT PRIMARY KEY,
                    names TEXT NOT NULL
                 );
                 INSERT INTO recent_files (path, file_name, last_opened_at)
                    VALUES ('F:\\Notes\\old.md', 'old.md', 1);",
            )
            .unwrap();
        }
        let db = AppDb::open(&dir).unwrap();
        assert_eq!(db.list_recent_files().unwrap().len(), 1);
        assert_eq!(
            db.record_document_created(r"F:\Notes\old.md", 42).unwrap(),
            42
        );
        assert_eq!(
            db.record_document_created(r"F:\Notes\old.md", 43).unwrap(),
            42
        );
        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
