use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::AppError;
use crate::fs::atomic::sha256_hex;

const MAX_WORKSPACE_BLOB_BYTES: i64 = 300 * 1024 * 1024;
const ONE_DAY_MS: i64 = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS: i64 = 7 * ONE_DAY_MS;
const THIRTY_DAYS_MS: i64 = 30 * ONE_DAY_MS;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecord {
    pub id: String,
    pub root_path: String,
    pub display_name: String,
    pub pinned: bool,
    pub last_opened_at: i64,
    pub ui_state_json: String,
    pub sync_mode: String,
    pub roots_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRecord {
    pub id: String,
    pub workspace_id: String,
    pub root_path: String,
    pub rel_path: String,
    pub blob_sha256: String,
    pub trigger_reason: String,
    pub label: Option<String>,
    pub pinned: bool,
    pub created_at: i64,
    pub raw_size: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashDraftRecord {
    pub workspace_id: String,
    pub root_path: String,
    pub rel_path: String,
    pub content: String,
    pub base_disk_sha256: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBindingRecord {
    pub workspace_id: String,
    pub provider: String,
    pub account_login: String,
    pub repo_owner: String,
    pub repo_name: String,
    pub repo_id: i64,
    pub branch: String,
    pub sub_path: String,
    pub last_commit_sha: Option<String>,
    pub last_tree_sha: Option<String>,
    pub auto_sync_enabled: bool,
    pub ignore_rules_json: String,
    pub last_synced_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFileStateRecord {
    pub workspace_id: String,
    pub root_path: String,
    pub rel_path: String,
    pub base_blob_sha256: Option<String>,
    pub remote_git_sha: String,
    pub local_mtime_ms: i64,
    pub local_size: i64,
    pub sync_status: String,
}

/// Thread-safe AppData metadata store.
/// The inner `rusqlite::Connection` is not `Sync`, so it lives inside a `Mutex`;
/// this lets `&AppDb` be shared safely across async sync tasks and Tauri state.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentFileRecord {
    pub path: String,
    pub file_name: String,
    pub last_opened_at: i64,
}

pub struct AppDb {
    conn: Mutex<Connection>,
    app_data_dir: PathBuf,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Parse a workspace's ordered list of root directory paths from its `roots_json` column.
pub fn parse_roots(roots_json: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(roots_json).unwrap_or_default()
}

fn map_row_workspace(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceRecord> {
    Ok(WorkspaceRecord {
        id: row.get(0)?,
        root_path: row.get(1)?,
        display_name: row.get(2)?,
        pinned: row.get::<_, i64>(3)? != 0,
        last_opened_at: row.get(4)?,
        ui_state_json: row.get(5)?,
        sync_mode: row.get(6)?,
        roots_json: row.get(7)?,
    })
}

fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, AppError> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

impl AppDb {
    pub fn open(app_data_dir: &Path) -> Result<Self, AppError> {
        fs::create_dir_all(app_data_dir)?;
        fs::create_dir_all(app_data_dir.join("blobs"))?;
        fs::create_dir_all(app_data_dir.join("crash-recovery"))?;

        let db_path = app_data_dir.join("state.db");
        let conn = Connection::open(db_path)?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS workspaces (
                id                TEXT PRIMARY KEY,
                root_path         TEXT UNIQUE NOT NULL,
                display_name      TEXT NOT NULL,
                pinned            INTEGER DEFAULT 0,
                last_opened_at    INTEGER NOT NULL,
                ui_state_json     TEXT NOT NULL,
                sync_mode         TEXT DEFAULT 'local_only',
                roots_json        TEXT NOT NULL DEFAULT '[]'
            );

            CREATE TABLE IF NOT EXISTS content_blobs (
                sha256            TEXT PRIMARY KEY,
                raw_size          INTEGER NOT NULL,
                compressed_size   INTEGER NOT NULL,
                encoding          TEXT NOT NULL,
                created_at        INTEGER NOT NULL,
                ref_count         INTEGER NOT NULL DEFAULT 1
            );

            CREATE TABLE IF NOT EXISTS file_snapshots (
                id                TEXT PRIMARY KEY,
                workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                root_path         TEXT NOT NULL DEFAULT '',
                rel_path          TEXT NOT NULL,
                blob_sha256       TEXT NOT NULL REFERENCES content_blobs(sha256),
                trigger_reason    TEXT NOT NULL,
                label             TEXT,
                pinned            INTEGER DEFAULT 0,
                created_at        INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_bindings (
                workspace_id      TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
                provider          TEXT NOT NULL DEFAULT 'github',
                account_login     TEXT NOT NULL,
                repo_owner        TEXT NOT NULL,
                repo_name         TEXT NOT NULL,
                repo_id           INTEGER NOT NULL,
                branch            TEXT NOT NULL DEFAULT 'main',
                sub_path          TEXT NOT NULL DEFAULT '',
                last_commit_sha   TEXT,
                last_tree_sha     TEXT,
                auto_sync_enabled INTEGER DEFAULT 0,
                ignore_rules_json TEXT NOT NULL,
                last_synced_at    INTEGER
            );

            CREATE TABLE IF NOT EXISTS recent_files (
                path              TEXT PRIMARY KEY,
                file_name         TEXT NOT NULL,
                last_opened_at    INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_file_states (
                workspace_id      TEXT NOT NULL,
                root_path         TEXT NOT NULL DEFAULT '',
                rel_path          TEXT NOT NULL,
                base_blob_sha256  TEXT REFERENCES content_blobs(sha256),
                remote_git_sha    TEXT NOT NULL,
                local_mtime_ms    INTEGER NOT NULL,
                local_size        INTEGER NOT NULL,
                sync_status       TEXT NOT NULL,
                PRIMARY KEY (workspace_id, root_path, rel_path)
            );
            ",
        )?;

        // Idempotent schema migrations for databases created before multi-root support.
        if !has_column(&conn, "workspaces", "roots_json")? {
            conn.execute_batch(
                "ALTER TABLE workspaces ADD COLUMN roots_json TEXT NOT NULL DEFAULT '[]';",
            )?;
        }
        conn.execute_batch(
            "UPDATE workspaces
             SET roots_json = json_array(root_path)
             WHERE (roots_json = '[]' OR roots_json = '')
               AND root_path <> ''
               AND root_path NOT LIKE 'multi://%';",
        )?;

        if !has_column(&conn, "file_snapshots", "root_path")? {
            conn.execute_batch(
                "ALTER TABLE file_snapshots ADD COLUMN root_path TEXT NOT NULL DEFAULT '';
                 UPDATE file_snapshots
                 SET root_path = COALESCE(
                     (SELECT root_path FROM workspaces WHERE workspaces.id = file_snapshots.workspace_id),
                     ''
                 )
                 WHERE root_path = '';",
            )?;
        }
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_snapshots_file;
             CREATE INDEX IF NOT EXISTS idx_snapshots_file
                 ON file_snapshots(workspace_id, root_path, rel_path, created_at DESC);",
        )?;

        if !has_column(&conn, "sync_file_states", "root_path")? {
            conn.execute_batch(
                "ALTER TABLE sync_file_states RENAME TO sync_file_states_legacy;
                 CREATE TABLE sync_file_states (
                     workspace_id      TEXT NOT NULL,
                     root_path         TEXT NOT NULL DEFAULT '',
                     rel_path          TEXT NOT NULL,
                     base_blob_sha256  TEXT REFERENCES content_blobs(sha256),
                     remote_git_sha    TEXT NOT NULL,
                     local_mtime_ms    INTEGER NOT NULL,
                     local_size        INTEGER NOT NULL,
                     sync_status       TEXT NOT NULL,
                     PRIMARY KEY (workspace_id, root_path, rel_path)
                 );
                 INSERT INTO sync_file_states (
                     workspace_id, root_path, rel_path, base_blob_sha256,
                     remote_git_sha, local_mtime_ms, local_size, sync_status
                 )
                 SELECT
                     s.workspace_id,
                     COALESCE((SELECT w.root_path FROM workspaces w WHERE w.id = s.workspace_id), ''),
                     s.rel_path, s.base_blob_sha256,
                     s.remote_git_sha, s.local_mtime_ms, s.local_size, s.sync_status
                 FROM sync_file_states_legacy s;
                 DROP TABLE sync_file_states_legacy;",
            )?;
        }

        Ok(Self {
            conn: Mutex::new(conn),
            app_data_dir: app_data_dir.to_path_buf(),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, AppError> {
        self.conn.lock().map_err(|_| AppError::LockPoisoned)
    }

    fn blob_path(&self, sha256: &str) -> PathBuf {
        let prefix: String = sha256.chars().take(2).collect();
        self.app_data_dir
            .join("blobs")
            .join(prefix)
            .join(format!("{sha256}.zst"))
    }

    fn crash_draft_path(&self, workspace_id: &str, root_path: &str, rel_path: &str) -> PathBuf {
        let key = sha256_hex(format!("{workspace_id}::{root_path}::{rel_path}").as_bytes());
        self.app_data_dir
            .join("crash-recovery")
            .join(format!("{key}.json"))
    }

    fn store_blob_conn(
        &self,
        conn: &Connection,
        raw_bytes: &[u8],
        encoding: &str,
    ) -> Result<String, AppError> {
        let sha256 = sha256_hex(raw_bytes);
        let exists: Option<i64> = conn
            .query_row(
                "SELECT ref_count FROM content_blobs WHERE sha256 = ?1",
                params![&sha256],
                |r| r.get(0),
            )
            .optional()?;

        if exists.is_some() {
            conn.execute(
                "UPDATE content_blobs SET ref_count = ref_count + 1 WHERE sha256 = ?1",
                params![&sha256],
            )?;
            return Ok(sha256);
        }

        let compressed = zstd::bulk::compress(raw_bytes, 3)?;
        let path = self.blob_path(&sha256);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&path, &compressed)?;

        conn.execute(
            "INSERT INTO content_blobs (sha256, raw_size, compressed_size, encoding, created_at, ref_count)
             VALUES (?1, ?2, ?3, ?4, ?5, 1)",
            params![
                &sha256,
                raw_bytes.len() as i64,
                compressed.len() as i64,
                encoding,
                now_ms()
            ],
        )?;
        Ok(sha256)
    }

    pub fn store_blob(&self, raw_bytes: &[u8], encoding: &str) -> Result<String, AppError> {
        let conn = self.lock()?;
        self.store_blob_conn(&conn, raw_bytes, encoding)
    }

    fn read_blob_bytes_conn(
        &self,
        conn: &Connection,
        sha256: &str,
    ) -> Result<Vec<u8>, AppError> {
        let raw_size: i64 = conn
            .query_row(
                "SELECT raw_size FROM content_blobs WHERE sha256 = ?1",
                params![sha256],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| AppError::SnapshotNotFound(sha256.to_string()))?;
        let compressed = fs::read(self.blob_path(sha256))?;
        let decoded = zstd::bulk::decompress(&compressed, (raw_size as usize).max(1024))?;
        Ok(decoded)
    }

    pub fn read_blob_bytes(&self, sha256: &str) -> Result<Vec<u8>, AppError> {
        let conn = self.lock()?;
        self.read_blob_bytes_conn(&conn, sha256)
    }

    pub fn upsert_workspace(
        &self,
        root_path: &str,
        display_name: &str,
    ) -> Result<WorkspaceRecord, AppError> {
        let conn = self.lock()?;
        let now = now_ms();
        let existing_id: Option<String> = conn
            .query_row(
                "SELECT id FROM workspaces WHERE root_path = ?1",
                params![root_path],
                |row| row.get(0),
            )
            .optional()?;

        let id = match existing_id {
            Some(id) => {
                conn.execute(
                    "UPDATE workspaces SET last_opened_at = ?1 WHERE id = ?2",
                    params![now, &id],
                )?;
                id
            }
            None => {
                let id = Uuid::new_v4().to_string();
                conn.execute(
                    "INSERT INTO workspaces (id, root_path, display_name, pinned, last_opened_at, ui_state_json, sync_mode, roots_json)
                     VALUES (?1, ?2, ?3, 0, ?4, '{}', 'local_only', ?5)",
                    params![
                        &id,
                        root_path,
                        display_name,
                        now,
                        &serde_json::to_string(&[root_path]).unwrap_or_else(|_| "[]".into())
                    ],
                )?;
                id
            }
        };

        conn.query_row(
            "SELECT id, root_path, display_name, pinned, last_opened_at, ui_state_json, sync_mode, roots_json
             FROM workspaces WHERE id = ?1",
            params![&id],
            map_row_workspace,
        )
        .optional()?
        .ok_or(AppError::WorkspaceNotFound(id))
    }

    pub fn get_workspace(&self, id: &str) -> Result<Option<WorkspaceRecord>, AppError> {
        let conn = self.lock()?;
        let record = conn
            .query_row(
                "SELECT id, root_path, display_name, pinned, last_opened_at, ui_state_json, sync_mode, roots_json
                 FROM workspaces WHERE id = ?1",
                params![id],
                map_row_workspace,
            )
            .optional()?;
        Ok(record)
    }

    pub fn list_recent_workspaces(&self) -> Result<Vec<WorkspaceRecord>, AppError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, root_path, display_name, pinned, last_opened_at, ui_state_json, sync_mode, roots_json
             FROM workspaces
             ORDER BY pinned DESC, last_opened_at DESC
             LIMIT 30",
        )?;
        let rows = stmt.query_map([], map_row_workspace)?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        Ok(items)
    }

    pub fn set_workspace_pinned(&self, id: &str, pinned: bool) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE workspaces SET pinned = ?1 WHERE id = ?2",
            params![if pinned { 1 } else { 0 }, id],
        )?;
        Ok(())
    }

    pub fn save_ui_state(&self, id: &str, ui_state_json: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE workspaces SET ui_state_json = ?1 WHERE id = ?2",
            params![ui_state_json, id],
        )?;
        Ok(())
    }

    pub fn set_workspace_sync_mode(&self, id: &str, sync_mode: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE workspaces SET sync_mode = ?1 WHERE id = ?2",
            params![sync_mode, id],
        )?;
        Ok(())
    }

    pub fn touch_workspace(&self, id: &str) -> Result<Option<WorkspaceRecord>, AppError> {
        let conn = self.lock()?;
        let now = now_ms();
        let updated = conn.execute(
            "UPDATE workspaces SET last_opened_at = ?1 WHERE id = ?2",
            params![now, id],
        )?;
        if updated == 0 {
            return Ok(None);
        }
        let record = conn
            .query_row(
                "SELECT id, root_path, display_name, pinned, last_opened_at, ui_state_json, sync_mode, roots_json
                 FROM workspaces WHERE id = ?1",
                params![id],
                map_row_workspace,
            )
            .optional()?;
        Ok(record)
    }

    pub fn set_workspace_roots(&self, id: &str, roots: &[String]) -> Result<WorkspaceRecord, AppError> {
        let conn = self.lock()?;
        let roots_json = serde_json::to_string(roots)
            .map_err(|e| AppError::InvalidPath(format!("serialize roots: {e}")))?;
        let candidate_primary = roots.first().cloned().unwrap_or_default();
        let next_root_path = if !candidate_primary.is_empty() {
            let conflict: Option<String> = conn
                .query_row(
                    "SELECT id FROM workspaces WHERE root_path = ?1 AND id <> ?2",
                    params![&candidate_primary, id],
                    |r| r.get(0),
                )
                .optional()?;
            if conflict.is_none() {
                candidate_primary
            } else {
                format!("multi://{id}")
            }
        } else {
            format!("multi://{id}")
        };

        conn.execute(
            "UPDATE workspaces SET roots_json = ?1, root_path = ?2 WHERE id = ?3",
            params![&roots_json, &next_root_path, id],
        )?;
        let record = conn
            .query_row(
                "SELECT id, root_path, display_name, pinned, last_opened_at, ui_state_json, sync_mode, roots_json
                 FROM workspaces WHERE id = ?1",
                params![id],
                map_row_workspace,
            )
            .optional()?
            .ok_or(AppError::WorkspaceNotFound(id.to_string()))?;
        Ok(record)
    }

    pub fn remove_workspace(&self, id: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM workspaces WHERE id = ?1", params![id])?;
        Ok(())
    }

    fn create_snapshot_conn(
        &self,
        conn: &Connection,
        workspace_id: &str,
        root_path: &str,
        rel_path: &str,
        content: &str,
        encoding: &str,
        trigger_reason: &str,
        label: Option<&str>,
        pinned: bool,
    ) -> Result<SnapshotRecord, AppError> {
        let bytes = content.as_bytes();
        let blob_sha = self.store_blob_conn(conn, bytes, encoding)?;

        if label.is_none() && trigger_reason == "periodic" {
            let latest_sha: Option<String> = conn
                .query_row(
                    "SELECT blob_sha256 FROM file_snapshots
                     WHERE workspace_id = ?1 AND root_path = ?2 AND rel_path = ?3
                     ORDER BY created_at DESC LIMIT 1",
                    params![workspace_id, root_path, rel_path],
                    |r| r.get(0),
                )
                .optional()?;
            if latest_sha.as_deref() == Some(blob_sha.as_str()) {
                if let Some(existing) = self
                    .list_snapshots_conn(conn, workspace_id, root_path, rel_path)?
                    .into_iter()
                    .next()
                {
                    return Ok(existing);
                }
            }
        }

        let id = Uuid::new_v4().to_string();
        let created_at = now_ms();
        conn.execute(
            "INSERT INTO file_snapshots (id, workspace_id, root_path, rel_path, blob_sha256, trigger_reason, label, pinned, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                &id,
                workspace_id,
                root_path,
                rel_path,
                &blob_sha,
                trigger_reason,
                label,
                if pinned { 1 } else { 0 },
                created_at
            ],
        )?;

        let _ = self.prune_workspace_snapshots_conn(conn, workspace_id);

        Ok(SnapshotRecord {
            id,
            workspace_id: workspace_id.to_string(),
            root_path: root_path.to_string(),
            rel_path: rel_path.to_string(),
            blob_sha256: blob_sha,
            trigger_reason: trigger_reason.to_string(),
            label: label.map(|s| s.to_string()),
            pinned,
            created_at,
            raw_size: bytes.len() as i64,
        })
    }

    pub fn create_snapshot(
        &self,
        workspace_id: &str,
        root_path: &str,
        rel_path: &str,
        content: &str,
        encoding: &str,
        trigger_reason: &str,
        label: Option<&str>,
        pinned: bool,
    ) -> Result<SnapshotRecord, AppError> {
        let conn = self.lock()?;
        self.create_snapshot_conn(
            &conn,
            workspace_id,
            root_path,
            rel_path,
            content,
            encoding,
            trigger_reason,
            label,
            pinned,
        )
    }

    fn list_snapshots_conn(
        &self,
        conn: &Connection,
        workspace_id: &str,
        root_path: &str,
        rel_path: &str,
    ) -> Result<Vec<SnapshotRecord>, AppError> {
        let mut stmt = conn.prepare(
            "SELECT s.id, s.workspace_id, s.root_path, s.rel_path, s.blob_sha256, s.trigger_reason,
                    s.label, s.pinned, s.created_at, b.raw_size
             FROM file_snapshots s
             JOIN content_blobs b ON b.sha256 = s.blob_sha256
             WHERE s.workspace_id = ?1 AND s.root_path = ?2 AND s.rel_path = ?3
             ORDER BY s.created_at DESC
             LIMIT 100",
        )?;
        let rows = stmt.query_map(params![workspace_id, root_path, rel_path], |row| {
            Ok(SnapshotRecord {
                id: row.get(0)?,
                workspace_id: row.get(1)?,
                root_path: row.get(2)?,
                rel_path: row.get(3)?,
                blob_sha256: row.get(4)?,
                trigger_reason: row.get(5)?,
                label: row.get(6)?,
                pinned: row.get::<_, i64>(7)? != 0,
                created_at: row.get(8)?,
                raw_size: row.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_snapshots(
        &self,
        workspace_id: &str,
        root_path: &str,
        rel_path: &str,
    ) -> Result<Vec<SnapshotRecord>, AppError> {
        let conn = self.lock()?;
        self.list_snapshots_conn(&conn, workspace_id, root_path, rel_path)
    }

    pub fn read_snapshot_text(&self, snapshot_id: &str) -> Result<String, AppError> {
        let conn = self.lock()?;
        let sha: String = conn
            .query_row(
                "SELECT blob_sha256 FROM file_snapshots WHERE id = ?1",
                params![snapshot_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| AppError::SnapshotNotFound(snapshot_id.to_string()))?;
        let bytes = self.read_blob_bytes_conn(&conn, &sha)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    pub fn set_snapshot_pinned(&self, snapshot_id: &str, pinned: bool) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE file_snapshots SET pinned = ?1 WHERE id = ?2",
            params![if pinned { 1 } else { 0 }, snapshot_id],
        )?;
        Ok(())
    }

    pub fn migrate_snapshot_path(
        &self,
        workspace_id: &str,
        root_path: &str,
        old_rel_path: &str,
        new_rel_path: &str,
    ) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE file_snapshots SET rel_path = ?1 WHERE workspace_id = ?2 AND root_path = ?3 AND rel_path = ?4",
            params![new_rel_path, workspace_id, root_path, old_rel_path],
        )?;
        Ok(())
    }

    fn decrement_blob_ref_conn(&self, conn: &Connection, sha256: &str) -> Result<(), AppError> {
        conn.execute(
            "UPDATE content_blobs SET ref_count = ref_count - 1 WHERE sha256 = ?1",
            params![sha256],
        )?;
        let remaining: Option<i64> = conn
            .query_row(
                "SELECT ref_count FROM content_blobs WHERE sha256 = ?1",
                params![sha256],
                |r| r.get(0),
            )
            .optional()?;
        if remaining.unwrap_or(1) <= 0 {
            conn.execute(
                "DELETE FROM content_blobs WHERE sha256 = ?1",
                params![sha256],
            )?;
            let _ = fs::remove_file(self.blob_path(sha256));
        }
        Ok(())
    }

    fn prune_workspace_snapshots_conn(
        &self,
        conn: &Connection,
        workspace_id: &str,
    ) -> Result<(), AppError> {
        let now = now_ms();
        let mut stmt = conn.prepare(
            "SELECT id, root_path, rel_path, blob_sha256, pinned, created_at
             FROM file_snapshots
             WHERE workspace_id = ?1
             ORDER BY root_path ASC, rel_path ASC, created_at DESC",
        )?;
        let rows: Vec<(String, String, String, String, bool, i64)> = stmt
            .query_map(params![workspace_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get::<_, i64>(4)? != 0,
                    r.get(5)?,
                ))
            })?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);

        let mut seen_hours = std::collections::HashSet::<(String, String, i64)>::new();
        let mut seen_days = std::collections::HashSet::<(String, String, i64)>::new();
        let mut to_delete: Vec<(String, String)> = Vec::new();

        for (id, root_path, rel_path, blob_sha, pinned, created_at) in rows {
            if pinned {
                continue;
            }
            let age = now - created_at;
            if age <= ONE_DAY_MS {
                continue;
            } else if age <= SEVEN_DAYS_MS {
                let hour_bucket = created_at / (60 * 60 * 1000);
                if !seen_hours.insert((root_path, rel_path, hour_bucket)) {
                    to_delete.push((id, blob_sha));
                }
            } else if age <= THIRTY_DAYS_MS {
                let day_bucket = created_at / ONE_DAY_MS;
                if !seen_days.insert((root_path, rel_path, day_bucket)) {
                    to_delete.push((id, blob_sha));
                }
            } else {
                to_delete.push((id, blob_sha));
            }
        }

        for (id, blob_sha) in to_delete {
            conn.execute("DELETE FROM file_snapshots WHERE id = ?1", params![&id])?;
            self.decrement_blob_ref_conn(conn, &blob_sha)?;
        }

        let total_size: i64 = conn.query_row(
            "SELECT COALESCE(SUM(b.compressed_size), 0)
             FROM file_snapshots s
             JOIN content_blobs b ON b.sha256 = s.blob_sha256
             WHERE s.workspace_id = ?1",
            params![workspace_id],
            |r| r.get(0),
        )?;

        if total_size > MAX_WORKSPACE_BLOB_BYTES {
            let mut excess = total_size - MAX_WORKSPACE_BLOB_BYTES;
            let mut oldest_stmt = conn.prepare(
                "SELECT s.id, s.blob_sha256, b.compressed_size
                 FROM file_snapshots s
                 JOIN content_blobs b ON b.sha256 = s.blob_sha256
                 WHERE s.workspace_id = ?1 AND s.pinned = 0
                 ORDER BY s.created_at ASC",
            )?;
            let candidates: Vec<(String, String, i64)> = oldest_stmt
                .query_map(params![workspace_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })?
                .filter_map(Result::ok)
                .collect();
            drop(oldest_stmt);

            for (id, blob_sha, size) in candidates {
                if excess <= 0 {
                    break;
                }
                conn.execute("DELETE FROM file_snapshots WHERE id = ?1", params![&id])?;
                self.decrement_blob_ref_conn(conn, &blob_sha)?;
                excess -= size;
            }
        }

        Ok(())
    }

    pub fn prune_workspace_snapshots(&self, workspace_id: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        self.prune_workspace_snapshots_conn(&conn, workspace_id)
    }

    pub fn write_crash_draft(&self, draft: &CrashDraftRecord) -> Result<(), AppError> {
        let path = self.crash_draft_path(&draft.workspace_id, &draft.root_path, &draft.rel_path);
        let json = serde_json::to_string(draft)
            .map_err(|e| AppError::InvalidPath(format!("Serialize draft error: {e}")))?;
        fs::write(path, json)?;
        Ok(())
    }

    pub fn clear_crash_draft(
        &self,
        workspace_id: &str,
        root_path: &str,
        rel_path: &str,
    ) -> Result<(), AppError> {
        let path = self.crash_draft_path(workspace_id, root_path, rel_path);
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        Ok(())
    }

    pub fn list_crash_drafts(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<CrashDraftRecord>, AppError> {
        let dir = self.app_data_dir.join("crash-recovery");
        let mut results = Vec::new();
        if !dir.exists() {
            return Ok(results);
        }
        for entry in fs::read_dir(dir)? {
            let Ok(entry) = entry else { continue };
            let Ok(raw) = fs::read_to_string(entry.path()) else {
                continue;
            };
            if let Ok(draft) = serde_json::from_str::<CrashDraftRecord>(&raw) {
                if draft.workspace_id == workspace_id {
                    results.push(draft);
                }
            }
        }
        Ok(results)
    }

    pub fn get_sync_binding(
        &self,
        workspace_id: &str,
    ) -> Result<Option<SyncBindingRecord>, AppError> {
        let conn = self.lock()?;
        let row = conn
            .query_row(
                "SELECT workspace_id, provider, account_login, repo_owner, repo_name, repo_id,
                        branch, sub_path, last_commit_sha, last_tree_sha, auto_sync_enabled,
                        ignore_rules_json, last_synced_at
                 FROM sync_bindings WHERE workspace_id = ?1",
                params![workspace_id],
                |r| {
                    Ok(SyncBindingRecord {
                        workspace_id: r.get(0)?,
                        provider: r.get(1)?,
                        account_login: r.get(2)?,
                        repo_owner: r.get(3)?,
                        repo_name: r.get(4)?,
                        repo_id: r.get(5)?,
                        branch: r.get(6)?,
                        sub_path: r.get(7)?,
                        last_commit_sha: r.get(8)?,
                        last_tree_sha: r.get(9)?,
                        auto_sync_enabled: r.get::<_, i64>(10)? != 0,
                        ignore_rules_json: r.get(11)?,
                        last_synced_at: r.get(12)?,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn save_sync_binding(&self, b: &SyncBindingRecord) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO sync_bindings (
                workspace_id, provider, account_login, repo_owner, repo_name, repo_id,
                branch, sub_path, last_commit_sha, last_tree_sha, auto_sync_enabled,
                ignore_rules_json, last_synced_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(workspace_id) DO UPDATE SET
                account_login = excluded.account_login,
                repo_owner = excluded.repo_owner,
                repo_name = excluded.repo_name,
                repo_id = excluded.repo_id,
                branch = excluded.branch,
                sub_path = excluded.sub_path,
                last_commit_sha = excluded.last_commit_sha,
                last_tree_sha = excluded.last_tree_sha,
                auto_sync_enabled = excluded.auto_sync_enabled,
                ignore_rules_json = excluded.ignore_rules_json,
                last_synced_at = excluded.last_synced_at",
            params![
                &b.workspace_id,
                &b.provider,
                &b.account_login,
                &b.repo_owner,
                &b.repo_name,
                b.repo_id,
                &b.branch,
                &b.sub_path,
                &b.last_commit_sha,
                &b.last_tree_sha,
                if b.auto_sync_enabled { 1 } else { 0 },
                &b.ignore_rules_json,
                b.last_synced_at
            ],
        )?;
        conn.execute(
            "UPDATE workspaces SET sync_mode = 'github_private' WHERE id = ?1",
            params![&b.workspace_id],
        )?;
        Ok(())
    }

    pub fn delete_sync_binding(&self, workspace_id: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM sync_file_states WHERE workspace_id = ?1",
            params![workspace_id],
        )?;
        conn.execute(
            "DELETE FROM sync_bindings WHERE workspace_id = ?1",
            params![workspace_id],
        )?;
        conn.execute(
            "UPDATE workspaces SET sync_mode = 'local_only' WHERE id = ?1",
            params![workspace_id],
        )?;
        Ok(())
    }

    pub fn list_sync_file_states(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<SyncFileStateRecord>, AppError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT workspace_id, root_path, rel_path, base_blob_sha256, remote_git_sha,
                    local_mtime_ms, local_size, sync_status
             FROM sync_file_states WHERE workspace_id = ?1",
        )?;
        let rows = stmt.query_map(params![workspace_id], |r| {
            Ok(SyncFileStateRecord {
                workspace_id: r.get(0)?,
                root_path: r.get(1)?,
                rel_path: r.get(2)?,
                base_blob_sha256: r.get(3)?,
                remote_git_sha: r.get(4)?,
                local_mtime_ms: r.get(5)?,
                local_size: r.get(6)?,
                sync_status: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn upsert_sync_file_state(&self, s: &SyncFileStateRecord) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO sync_file_states (
                workspace_id, root_path, rel_path, base_blob_sha256, remote_git_sha,
                local_mtime_ms, local_size, sync_status
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(workspace_id, root_path, rel_path) DO UPDATE SET
                base_blob_sha256 = excluded.base_blob_sha256,
                remote_git_sha = excluded.remote_git_sha,
                local_mtime_ms = excluded.local_mtime_ms,
                local_size = excluded.local_size,
                sync_status = excluded.sync_status",
            params![
                &s.workspace_id,
                &s.root_path,
                &s.rel_path,
                &s.base_blob_sha256,
                &s.remote_git_sha,
                s.local_mtime_ms,
                s.local_size,
                &s.sync_status
            ],
        )?;
        Ok(())
    }

    pub fn delete_sync_file_state(
        &self,
        workspace_id: &str,
        root_path: &str,
        rel_path: &str,
    ) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM sync_file_states WHERE workspace_id = ?1 AND root_path = ?2 AND rel_path = ?3",
            params![workspace_id, root_path, rel_path],
        )?;
        Ok(())
    }

    // ---------- Standalone-file mode (editor-first, no workspace) ----------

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
