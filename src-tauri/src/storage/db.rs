use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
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

}
