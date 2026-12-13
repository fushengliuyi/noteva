use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::fs::atomic::sha256_hex;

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
        fs::write(
            self.path_crash_draft_path(path),
            serde_json::to_string(&draft)
                .map_err(|e| AppError::InvalidPath(format!("Serialize draft: {e}")))?,
        )?;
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
