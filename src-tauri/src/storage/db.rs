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

pub const TRASH_RETENTION_KEY: &str = "trash.retentionDays";
pub const TRASH_RETENTION_DEFAULT_DAYS: u32 = 30;
pub const APPEARANCE_KEY: &str = "appearance.theme";
pub const KEYBINDINGS_KEY: &str = "keybindings.overrides";
pub const QUICK_NOTE_SETTINGS_KEY: &str = "quickNote.settings";
pub const QUICK_NOTE_DRAFT_KEY: &str = "quickNote.draft";
pub const OPEN_PRESENTATION_KEY: &str = "window.openPresentation";
pub const TRAY_SETTINGS_KEY: &str = "tray.settings";
pub const FOLDER_OVERVIEW_PREFS_KEY: &str = "folder_overview_prefs";
pub const EDITOR_PREFS_KEY: &str = "editor_prefs";

#[derive(Debug, Clone, PartialEq)]
pub struct TrashEntryRecord {
    pub id: String,
    pub original_path: String,
    pub original_path_key: String,
    pub display_name: String,
    pub kind: String,
    pub root_path: Option<String>,
    pub deleted_at: i64,
    pub expires_at: Option<i64>,
    pub size_bytes: i64,
    pub child_count: i64,
    pub payload_name: String,
}

fn is_valid_trash_kind(kind: &str) -> bool {
    matches!(kind, "file" | "dir")
}

fn retention_storage_value(retention: Option<u32>) -> Option<&'static str> {
    match retention {
        Some(7) => Some("7"),
        Some(30) => Some("30"),
        Some(90) => Some("90"),
        None => Some("never"),
        _ => None,
    }
}

fn parse_retention_value(value: &str) -> Option<Option<u32>> {
    match value {
        "7" => Some(Some(7)),
        "30" => Some(Some(30)),
        "90" => Some(Some(90)),
        "never" => Some(None),
        _ => None,
    }
}

fn parse_trash_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TrashEntryRecord> {
    Ok(TrashEntryRecord {
        id: row.get(0)?,
        original_path: row.get(1)?,
        original_path_key: row.get(2)?,
        display_name: row.get(3)?,
        kind: row.get(4)?,
        root_path: row.get(5)?,
        deleted_at: row.get(6)?,
        expires_at: row.get(7)?,
        size_bytes: row.get(8)?,
        child_count: row.get(9)?,
        payload_name: row.get(10)?,
    })
}

const TRASH_COLUMNS: &str = "id, original_path, original_path_key, display_name, kind, root_path, deleted_at, expires_at, size_bytes, child_count, payload_name";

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

/// Normalized document identity used by the comments sidecar. Mirrors the
/// frontend `docPathKey`: forward slashes, verbatim prefix stripped, UNC
/// verbatim folded to `//`, trailing slashes dropped, ASCII/Unicode lowercase.
pub fn comment_doc_key(display: &str) -> String {
    let mut normalized = display.replace('\\', "/");
    let lower_prefix = normalized.to_ascii_lowercase();
    if lower_prefix.starts_with("//?/unc/") {
        normalized = format!("//{}", &normalized[8..]);
    } else if normalized.starts_with("//?/") {
        normalized = normalized[4..].to_string();
    }
    normalized.trim_end_matches('/').to_lowercase()
}

/// Display path stored alongside a comment row: `display_root_path` rules with
/// forward-slash separators. Never canonicalizes the path itself.
pub fn comment_display_path(path: &str) -> String {
    crate::security::display_root_path(Path::new(path)).replace('\\', "/")
}

pub const COMMENT_ANCHOR_VERSION: u32 = 1;
pub const COMMENT_BODY_MAX: usize = 4000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentAnchor {
    pub version: u32,
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
    pub offset: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_ordinal: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_type: Option<String>,
}

pub fn default_comment_anchor() -> CommentAnchor {
    CommentAnchor {
        version: COMMENT_ANCHOR_VERSION,
        quote: String::new(),
        prefix: String::new(),
        suffix: String::new(),
        offset: 0,
        block_ordinal: None,
        block_type: None,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentRecord {
    pub id: String,
    pub doc_path: String,
    pub kind: String,
    pub anchor: CommentAnchor,
    pub body: String,
    pub author: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub resolved: bool,
    pub resolved_at: Option<i64>,
    pub parent_id: Option<String>,
}

fn is_valid_comment_kind(kind: &str) -> bool {
    matches!(kind, "selection" | "block" | "document")
}

fn normalize_comment_body(body: &str) -> Result<String, AppError> {
    let trimmed = body.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > COMMENT_BODY_MAX {
        return Err(AppError::InvalidComment(format!(
            "评论正文长度需为 1–{COMMENT_BODY_MAX} 个字符"
        )));
    }
    Ok(trimmed.to_string())
}

fn validate_comment_anchor(anchor: &CommentAnchor, kind: &str) -> Result<(), AppError> {
    if anchor.version != COMMENT_ANCHOR_VERSION {
        return Err(AppError::InvalidComment("不支持的评论锚版本".to_string()));
    }
    match kind {
        "selection" => {
            if anchor.quote.trim().is_empty() {
                return Err(AppError::InvalidComment("选区评论引文不能为空".to_string()));
            }
        }
        "block" => {
            if anchor.block_ordinal.is_none() {
                return Err(AppError::InvalidComment(
                    "整块评论缺少块序号".to_string(),
                ));
            }
        }
        "document" => {}
        _ => return Err(AppError::InvalidComment("不支持的评论类型".to_string())),
    }
    Ok(())
}

fn comment_anchor_from_json(raw: &str) -> CommentAnchor {
    match serde_json::from_str::<CommentAnchor>(raw) {
        Ok(anchor) if anchor.version == COMMENT_ANCHOR_VERSION => anchor,
        _ => default_comment_anchor(),
    }
}

fn parse_comment_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CommentRecord> {
    let anchor_json: String = row.get(3)?;
    let resolved_int: i64 = row.get(8)?;
    Ok(CommentRecord {
        id: row.get(0)?,
        doc_path: row.get(1)?,
        kind: row.get(2)?,
        anchor: comment_anchor_from_json(&anchor_json),
        body: row.get(4)?,
        author: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
        resolved: resolved_int != 0,
        resolved_at: row.get(9)?,
        parent_id: row.get(10)?,
    })
}

const COMMENT_COLUMNS: &str = "id, doc_path, kind, anchor_json, body, author, created_at, updated_at, resolved, resolved_at, parent_id";

fn fetch_comment_by_id(conn: &Connection, id: &str) -> Result<Option<CommentRecord>, AppError> {
    let sql = format!("SELECT {COMMENT_COLUMNS} FROM comments WHERE id = ?1");
    let record = conn
        .query_row(&sql, params![id], parse_comment_row)
        .optional()?;
    Ok(record.filter(|record| is_valid_comment_kind(&record.kind)))
}

fn fetch_comment_with_key(
    conn: &Connection,
    id: &str,
) -> Result<Option<(CommentRecord, String)>, AppError> {
    let record = fetch_comment_by_id(conn, id)?;
    let Some(record) = record else {
        return Ok(None);
    };
    let sql = "SELECT doc_key FROM comments WHERE id = ?1";
    let doc_key: String = conn.query_row(sql, params![id], |row| row.get(0))?;
    Ok(Some((record, doc_key)))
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
             );
             CREATE TABLE IF NOT EXISTS comments (
                 id                TEXT PRIMARY KEY,
                 doc_key           TEXT NOT NULL,
                 doc_path          TEXT NOT NULL,
                 kind              TEXT NOT NULL CHECK (kind IN ('selection', 'block', 'document')),
                 anchor_json       TEXT NOT NULL,
                 body              TEXT NOT NULL,
                 author            TEXT NOT NULL DEFAULT '我',
                 created_at        INTEGER NOT NULL,
                 updated_at        INTEGER NOT NULL,
                 resolved          INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
                 resolved_at       INTEGER,
                 parent_id         TEXT
             );
             CREATE INDEX IF NOT EXISTS comments_doc_key_idx ON comments(doc_key);
             CREATE INDEX IF NOT EXISTS comments_parent_idx ON comments(parent_id);
             CREATE TABLE IF NOT EXISTS trash_entries (
                 id                TEXT PRIMARY KEY,
                 original_path     TEXT NOT NULL,
                 original_path_key TEXT NOT NULL,
                 display_name      TEXT NOT NULL,
                 kind              TEXT NOT NULL CHECK (kind IN ('file','dir')),
                 root_path         TEXT,
                 deleted_at        INTEGER NOT NULL,
                 expires_at        INTEGER,
                 size_bytes        INTEGER NOT NULL,
                 child_count       INTEGER NOT NULL,
                 payload_name      TEXT NOT NULL UNIQUE
             );
             CREATE INDEX IF NOT EXISTS idx_trash_entries_deleted_at ON trash_entries(deleted_at);
             CREATE TABLE IF NOT EXISTS app_settings (
                 key        TEXT PRIMARY KEY,
                 value      TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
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

    pub fn app_data_dir(&self) -> &Path {
        &self.app_data_dir
    }

    pub fn insert_trash_entry(&self, record: &TrashEntryRecord) -> Result<(), AppError> {
        if !is_valid_trash_kind(&record.kind) {
            return Err(AppError::InvalidPath(format!(
                "Invalid trash kind: {}",
                record.kind
            )));
        }
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO trash_entries
             (id, original_path, original_path_key, display_name, kind, root_path,
              deleted_at, expires_at, size_bytes, child_count, payload_name)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                record.id,
                record.original_path,
                record.original_path_key,
                record.display_name,
                record.kind,
                record.root_path,
                record.deleted_at,
                record.expires_at,
                record.size_bytes,
                record.child_count,
                record.payload_name,
            ],
        )?;
        Ok(())
    }

    pub fn list_trash_entries(&self) -> Result<Vec<TrashEntryRecord>, AppError> {
        let conn = self.lock()?;
        let sql =
            format!("SELECT {TRASH_COLUMNS} FROM trash_entries ORDER BY deleted_at DESC, id ASC");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], parse_trash_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_trash_entry(&self, id: &str) -> Result<Option<TrashEntryRecord>, AppError> {
        let conn = self.lock()?;
        let sql = format!("SELECT {TRASH_COLUMNS} FROM trash_entries WHERE id = ?1");
        let record = conn
            .query_row(&sql, params![id], parse_trash_row)
            .optional()?;
        Ok(record)
    }

    pub fn delete_trash_entry(&self, id: &str) -> Result<bool, AppError> {
        let conn = self.lock()?;
        let changed = conn.execute("DELETE FROM trash_entries WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    pub fn list_expired_trash_entries(&self, now: i64) -> Result<Vec<TrashEntryRecord>, AppError> {
        let conn = self.lock()?;
        let sql = format!(
            "SELECT {TRASH_COLUMNS} FROM trash_entries
             WHERE expires_at IS NOT NULL AND expires_at <= ?1
             ORDER BY deleted_at ASC, id ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![now], parse_trash_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Retention setting; a missing (or unrecognized) row falls back to 30 days.
    pub fn get_trash_retention_days(&self) -> Result<Option<u32>, AppError> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                params![TRASH_RETENTION_KEY],
                |row| row.get(0),
            )
            .optional()?;
        let parsed = raw.as_deref().and_then(parse_retention_value);
        Ok(parsed.unwrap_or(Some(TRASH_RETENTION_DEFAULT_DAYS)))
    }

    /// Persist the retention setting and re-evaluate every stored `expires_at`
    /// in the same transaction. Never deletes entries immediately.
    pub fn set_trash_retention_days(&self, retention: Option<u32>) -> Result<(), AppError> {
        let Some(stored) = retention_storage_value(retention) else {
            return Err(AppError::TrashInvalidRetention);
        };
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at",
            params![TRASH_RETENTION_KEY, stored, now_ms()],
        )?;
        let rows: Vec<(String, i64)> = {
            let mut stmt = tx.prepare("SELECT id, deleted_at FROM trash_entries")?;
            let mapped = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?;
            mapped.collect::<Result<Vec<_>, _>>()?
        };
        for (id, deleted_at) in rows {
            let expires = crate::fs::trash::expires_at_for(deleted_at, retention);
            tx.execute(
                "UPDATE trash_entries SET expires_at = ?1 WHERE id = ?2",
                params![expires, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Raw JSON stored under `appearance.theme`. A missing row returns `None`;
    /// corrupt JSON is tolerated by the command layer, not here.
    pub fn get_appearance(&self) -> Result<Option<String>, AppError> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                params![APPEARANCE_KEY],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw)
    }

    /// Persist the raw JSON appearance settings and bump `updated_at`.
    pub fn set_appearance(&self, json: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at",
            params![APPEARANCE_KEY, json, now_ms()],
        )?;
        Ok(())
    }

    /// Raw JSON stored under `keybindings.overrides`. A missing row returns
    /// `None`; corrupt JSON is tolerated by the command layer, not here.
    pub fn get_keybindings(&self) -> Result<Option<String>, AppError> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                params![KEYBINDINGS_KEY],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw)
    }

    /// Persist the raw JSON keybinding overrides and bump `updated_at`.
    pub fn set_keybindings(&self, json: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at",
            params![KEYBINDINGS_KEY, json, now_ms()],
        )?;
        Ok(())
    }

    pub fn get_quick_note_settings(&self) -> Result<Option<String>, AppError> {
        self.get_app_setting_raw(QUICK_NOTE_SETTINGS_KEY)
    }

    pub fn set_quick_note_settings(&self, json: &str) -> Result<(), AppError> {
        self.set_app_setting_raw(QUICK_NOTE_SETTINGS_KEY, json)
    }

    pub fn delete_quick_note_settings(&self) -> Result<(), AppError> {
        self.delete_app_setting_raw(QUICK_NOTE_SETTINGS_KEY)
    }

    pub fn get_quick_note_draft(&self) -> Result<Option<String>, AppError> {
        self.get_app_setting_raw(QUICK_NOTE_DRAFT_KEY)
    }

    pub fn set_quick_note_draft(&self, json: &str) -> Result<(), AppError> {
        self.set_app_setting_raw(QUICK_NOTE_DRAFT_KEY, json)
    }

    pub fn delete_quick_note_draft(&self) -> Result<(), AppError> {
        self.delete_app_setting_raw(QUICK_NOTE_DRAFT_KEY)
    }

    /// Raw JSON value for the quiet-open presentation preference.
    pub fn get_open_presentation(&self) -> Result<Option<String>, AppError> {
        self.get_app_setting_raw(OPEN_PRESENTATION_KEY)
    }

    pub fn set_open_presentation(&self, json: &str) -> Result<(), AppError> {
        self.set_app_setting_raw(OPEN_PRESENTATION_KEY, json)
    }

    /// Raw JSON value for tray preferences.
    pub fn get_tray_settings(&self) -> Result<Option<String>, AppError> {
        self.get_app_setting_raw(TRAY_SETTINGS_KEY)
    }

    pub fn set_tray_settings(&self, json: &str) -> Result<(), AppError> {
        self.set_app_setting_raw(TRAY_SETTINGS_KEY, json)
    }

    /// Raw JSON value for the folder-overview view/sort preferences.
    pub fn get_folder_overview_prefs_json(&self) -> Result<Option<String>, AppError> {
        self.get_app_setting_raw(FOLDER_OVERVIEW_PREFS_KEY)
    }

    pub fn set_folder_overview_prefs_json(&self, json: &str) -> Result<(), AppError> {
        self.set_app_setting_raw(FOLDER_OVERVIEW_PREFS_KEY, json)
    }

    /// Raw JSON value for the Quiet writing editor preferences.
    pub fn get_editor_prefs_json(&self) -> Result<Option<String>, AppError> {
        self.get_app_setting_raw(EDITOR_PREFS_KEY)
    }

    pub fn set_editor_prefs_json(&self, json: &str) -> Result<(), AppError> {
        self.set_app_setting_raw(EDITOR_PREFS_KEY, json)
    }

    fn get_app_setting_raw(&self, key: &str) -> Result<Option<String>, AppError> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw)
    }

    fn set_app_setting_raw(&self, key: &str, value: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at",
            params![key, value, now_ms()],
        )?;
        Ok(())
    }

    fn delete_app_setting_raw(&self, key: &str) -> Result<(), AppError> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM app_settings WHERE key = ?1", params![key])?;
        Ok(())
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

    /// Fetch a single comment record (root or reply). Invalid kinds are hidden.
    pub fn get_comment(&self, id: &str) -> Result<Option<CommentRecord>, AppError> {
        let conn = self.lock()?;
        fetch_comment_by_id(&conn, id)
    }

    /// Create a top-level comment or a reply. Replies inherit the top-level
    /// thread's kind and anchor; replies to replies are folded into the same
    /// top-level thread (`parent_id` always points at the root).
    pub fn create_comment(
        &self,
        doc_path: &str,
        kind: &str,
        anchor: &CommentAnchor,
        body: &str,
        parent_id: Option<&str>,
    ) -> Result<CommentRecord, AppError> {
        let body = normalize_comment_body(body)?;
        let display = comment_display_path(doc_path);
        let doc_key = comment_doc_key(&display);
        let conn = self.lock()?;
        let now = now_ms();
        let id = uuid::Uuid::new_v4().to_string();
        let (stored_kind, stored_anchor, stored_parent) = match parent_id {
            Some(parent_id) => {
                let parent = fetch_comment_with_key(&conn, parent_id)?.ok_or_else(|| {
                    AppError::InvalidComment("回复的父评论不存在".to_string())
                })?;
                if parent.1 != doc_key {
                    return Err(AppError::InvalidComment(
                        "回复的父评论不属于同一文档".to_string(),
                    ));
                }
                let top_id = parent
                    .0
                    .parent_id
                    .clone()
                    .unwrap_or_else(|| parent.0.id.clone());
                let top = fetch_comment_by_id(&conn, &top_id)?.ok_or_else(|| {
                    AppError::InvalidComment("回复的顶层评论不存在".to_string())
                })?;
                (
                    top.kind,
                    serde_json::to_string(&top.anchor).map_err(|e| {
                        AppError::InvalidComment(format!("序列化评论锚失败：{e}"))
                    })?,
                    Some(top_id),
                )
            }
            None => {
                if !is_valid_comment_kind(kind) {
                    return Err(AppError::InvalidComment("不支持的评论类型".to_string()));
                }
                validate_comment_anchor(anchor, kind)?;
                let anchor_json = serde_json::to_string(anchor)
                    .map_err(|e| AppError::InvalidComment(format!("序列化评论锚失败：{e}")))?;
                (kind.to_string(), anchor_json, None)
            }
        };
        conn.execute(
            "INSERT INTO comments (
                id, doc_key, doc_path, kind, anchor_json, body, author,
                created_at, updated_at, resolved, resolved_at, parent_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, '我', ?7, ?7, 0, NULL, ?8)",
            params![
                id,
                doc_key,
                display,
                stored_kind,
                stored_anchor,
                body,
                now,
                stored_parent
            ],
        )?;
        let anchor = comment_anchor_from_json(&stored_anchor);
        Ok(CommentRecord {
            id,
            doc_path: display,
            kind: stored_kind,
            anchor,
            body,
            author: "我".to_string(),
            created_at: now,
            updated_at: now,
            resolved: false,
            resolved_at: None,
            parent_id: stored_parent,
        })
    }

    /// Edit only the body of an existing comment (root or reply).
    pub fn update_comment_body(&self, id: &str, body: &str) -> Result<CommentRecord, AppError> {
        let body = normalize_comment_body(body)?;
        let conn = self.lock()?;
        let existing = fetch_comment_by_id(&conn, id)?
            .ok_or_else(|| AppError::CommentNotFound(format!("评论不存在：{id}")))?;
        let now = now_ms();
        conn.execute(
            "UPDATE comments SET body = ?1, updated_at = ?2 WHERE id = ?3",
            params![body, now, id],
        )?;
        Ok(CommentRecord {
            body,
            updated_at: now,
            ..existing
        })
    }

    /// Resolve or reopen a top-level thread. Replies cannot be resolved.
    pub fn set_comment_resolved(
        &self,
        id: &str,
        resolved: bool,
    ) -> Result<CommentRecord, AppError> {
        let conn = self.lock()?;
        let existing = fetch_comment_by_id(&conn, id)?
            .ok_or_else(|| AppError::CommentNotFound(format!("评论不存在：{id}")))?;
        if existing.parent_id.is_some() {
            return Err(AppError::InvalidComment("只能解决或重新打开顶层评论".to_string()));
        }
        let resolved_at = if resolved { Some(now_ms()) } else { None };
        conn.execute(
            "UPDATE comments SET resolved = ?1, resolved_at = ?2 WHERE id = ?3",
            params![if resolved { 1i64 } else { 0i64 }, resolved_at, id],
        )?;
        Ok(CommentRecord {
            resolved,
            resolved_at,
            ..existing
        })
    }

    /// Hard-delete a comment; deleting a root also deletes its replies.
    pub fn delete_comment(&self, id: &str) -> Result<(), AppError> {
        let mut conn = self.lock()?;
        let existing = fetch_comment_by_id(&conn, id)?
            .ok_or_else(|| AppError::CommentNotFound(format!("评论不存在：{id}")))?;
        let tx = conn.transaction()?;
        if existing.parent_id.is_none() {
            tx.execute("DELETE FROM comments WHERE parent_id = ?1", params![id])?;
        }
        tx.execute("DELETE FROM comments WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    /// Replace the anchor of a top-level, non-document comment.
    pub fn relocate_comment(
        &self,
        id: &str,
        anchor: &CommentAnchor,
    ) -> Result<CommentRecord, AppError> {
        let conn = self.lock()?;
        let existing = fetch_comment_by_id(&conn, id)?
            .ok_or_else(|| AppError::CommentNotFound(format!("评论不存在：{id}")))?;
        if existing.parent_id.is_some() {
            return Err(AppError::InvalidComment("只能重新定位顶层评论".to_string()));
        }
        if existing.kind == "document" {
            return Err(AppError::InvalidComment("整篇文档评论不支持重新定位".to_string()));
        }
        validate_comment_anchor(anchor, &existing.kind)?;
        let anchor_json = serde_json::to_string(anchor)
            .map_err(|e| AppError::InvalidComment(format!("序列化评论锚失败：{e}")))?;
        let now = now_ms();
        conn.execute(
            "UPDATE comments SET anchor_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![anchor_json, now, id],
        )?;
        Ok(CommentRecord {
            anchor: anchor.clone(),
            updated_at: now,
            ..existing
        })
    }

    /// All comments (roots and replies) for one document path, oldest first.
    pub fn list_comments(&self, doc_path: &str) -> Result<Vec<CommentRecord>, AppError> {
        let doc_key = comment_doc_key(doc_path);
        let conn = self.lock()?;
        let sql = format!(
            "SELECT {COMMENT_COLUMNS} FROM comments
             WHERE doc_key = ?1 AND kind IN ('selection', 'block', 'document')
             ORDER BY created_at ASC, rowid ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![doc_key], parse_comment_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Comments for every document strictly below (or equal to) a folder path.
    /// Matching uses path-segment boundaries, so `C:/foo` never swallows
    /// `C:/foobar`. Result is ordered by creation time then rowid.
    pub fn list_comments_under_prefix(&self, prefix: &str) -> Result<Vec<CommentRecord>, AppError> {
        let prefix_key = comment_doc_key(prefix);
        if prefix_key.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock()?;
        let sql = format!(
            "SELECT {COMMENT_COLUMNS}, doc_key FROM comments
             WHERE kind IN ('selection', 'block', 'document')
             ORDER BY created_at ASC, rowid ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], |row| {
            let key: String = row.get(11)?;
            let record = parse_comment_row(row)?;
            Ok((key, record))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (stored_key, record) = row?;
            if relative_suffix(&stored_key, &prefix_key).is_some() {
                out.push(record);
            }
        }
        Ok(out)
    }

    /// Keep comments attached to files and folders across rename/move.
    pub fn rename_comments_under(
        &self,
        old_prefix: &str,
        new_prefix: &str,
    ) -> Result<(), AppError> {
        let old_key = comment_doc_key(old_prefix);
        if old_key.is_empty() || new_prefix.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let rows: Vec<(String, String, String)> = {
            let mut stmt = tx.prepare("SELECT id, doc_key, doc_path FROM comments")?;
            let mapped = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            mapped.collect::<Result<Vec<_>, _>>()?
        };
        let base = new_prefix.trim_end_matches(['/', '\\']);
        for (id, stored_key, stored_path) in rows {
            let Some(suffix) = relative_suffix(&stored_path, &old_key)
                .or_else(|| relative_suffix(&stored_key, &old_key))
            else {
                continue;
            };
            let updated_path = if suffix.is_empty() {
                base.to_string()
            } else {
                format!("{base}/{suffix}")
            };
            let updated_key = comment_doc_key(&updated_path);
            tx.execute(
                "UPDATE comments SET doc_path = ?1, doc_key = ?2 WHERE id = ?3",
                params![updated_path, updated_key, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Remove all comments under a trashed document or folder subtree.
    pub fn remove_comments_under(&self, prefix: &str) -> Result<(), AppError> {
        let prefix_key = comment_doc_key(prefix);
        if prefix_key.is_empty() {
            return Ok(());
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let rows: Vec<(String, String)> = {
            let mut stmt = tx.prepare("SELECT id, doc_key FROM comments")?;
            let mapped = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            mapped.collect::<Result<Vec<_>, _>>()?
        };
        for (id, stored_key) in rows {
            if relative_suffix(&stored_key, &prefix_key).is_some() {
                tx.execute("DELETE FROM comments WHERE id = ?1", params![id])?;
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

    fn selection_anchor(quote: &str) -> CommentAnchor {
        CommentAnchor {
            version: 1,
            quote: quote.to_string(),
            prefix: "pre".to_string(),
            suffix: "suf".to_string(),
            offset: 4,
            block_ordinal: None,
            block_type: None,
        }
    }

    fn block_anchor(quote: &str, ordinal: u32) -> CommentAnchor {
        CommentAnchor {
            version: 1,
            quote: quote.to_string(),
            prefix: String::new(),
            suffix: String::new(),
            offset: 0,
            block_ordinal: Some(ordinal),
            block_type: Some("paragraph".to_string()),
        }
    }

    #[test]
    fn comment_doc_key_normalizes_windows_and_unc_keys() {
        assert_eq!(comment_doc_key(r"F:\Docs\A.md"), "f:/docs/a.md");
        assert_eq!(comment_doc_key("f:/docs/A.md/"), "f:/docs/a.md");
        assert_eq!(comment_doc_key("f:/docs//A.md/"), "f:/docs//a.md");
        assert_eq!(comment_doc_key(r"\\?\F:\Docs\A.md"), "f:/docs/a.md");
        assert_eq!(
            comment_doc_key(r"\\?\UNC\Server\Share\A.md"),
            "//server/share/a.md"
        );
        assert_eq!(
            comment_doc_key(r"//?/unc/Server/Share/A.md"),
            "//server/share/a.md"
        );
        assert_eq!(
            comment_doc_key(r"\\Server\Share\A.md"),
            "//server/share/a.md"
        );
    }

    #[test]
    fn comments_table_and_indexes_exist_for_fresh_and_legacy_databases() {
        let (_dir, db) = temp_db();
        {
            let conn = db.lock().unwrap();
            let table: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='comments'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(table, 1);
            let indexes: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('comments_doc_key_idx', 'comments_parent_idx')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(indexes, 2);
        }
        let legacy_dir = std::env::temp_dir().join(format!("noteva-db-legacy-comments-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&legacy_dir).unwrap();
        {
            let conn = Connection::open(legacy_dir.join("state.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE pinned_files (path TEXT PRIMARY KEY, pinned_at INTEGER NOT NULL);
                 INSERT INTO pinned_files VALUES ('F:/Notes/a.md', 5);",
            )
            .unwrap();
        }
        let legacy = AppDb::open(&legacy_dir).unwrap();
        assert_eq!(legacy.list_pinned_files().unwrap().len(), 1);
        let conn = legacy.lock().unwrap();
        let table: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='comments'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(table, 1);
    }

    #[test]
    fn comments_crud_replies_resolution_and_cascade_delete() {
        let (_dir, db) = temp_db();
        let first = db
            .create_comment(r"F:\Docs\A.md", "selection", &selection_anchor("hello"), " root ", None)
            .unwrap();
        assert_eq!(first.doc_path, "F:/Docs/A.md");
        assert_eq!(first.body, "root");
        assert_eq!(first.author, "我");
        assert_eq!(first.created_at, first.updated_at);
        assert!(!first.resolved);
        assert!(first.parent_id.is_none());

        let reply = db
            .create_comment(
                "f:/docs/a.md",
                "document",
                &default_comment_anchor(),
                "reply",
                Some(&first.id),
            )
            .unwrap();
        assert_eq!(reply.kind, "selection");
        assert_eq!(reply.anchor.quote, "hello");
        assert_eq!(reply.parent_id.as_deref(), Some(first.id.as_str()));

        // Replies to replies fold into the same top-level thread.
        let nested = db
            .create_comment(
                r"F:\Docs\A.md",
                "document",
                &default_comment_anchor(),
                "nested",
                Some(&reply.id),
            )
            .unwrap();
        assert_eq!(nested.parent_id.as_deref(), Some(first.id.as_str()));

        // Invalid bodies, kinds, parents and anchors are rejected with INVALID_COMMENT.
        assert!(matches!(
            db.create_comment("F:/Docs/A.md", "selection", &selection_anchor("q"), "   ", None),
            Err(AppError::InvalidComment(_))
        ));
        let long_body = "字".repeat(4001);
        assert!(matches!(
            db.create_comment("F:/Docs/A.md", "selection", &selection_anchor("q"), &long_body, None),
            Err(AppError::InvalidComment(_))
        ));
        assert!(matches!(
            db.create_comment("F:/Docs/A.md", "bad", &selection_anchor("q"), "x", None),
            Err(AppError::InvalidComment(_))
        ));
        assert!(matches!(
            db.create_comment(r"F:\Docs\B.md", "selection", &selection_anchor("q"), "x", Some(&first.id)),
            Err(AppError::InvalidComment(_))
        ));
        assert!(matches!(
            db.create_comment("F:/Docs/A.md", "selection", &selection_anchor("q"), "x", Some("missing")),
            Err(AppError::InvalidComment(_))
        ));
        assert!(matches!(
            db.create_comment("F:/Docs/A.md", "selection", &selection_anchor(" "), "x", None),
            Err(AppError::InvalidComment(_))
        ));

        let roots = db.list_comments("F:/Docs/A.md").unwrap();
        assert_eq!(roots.len(), 3);
        assert_eq!(roots[0].id, first.id);
        assert_eq!(roots[1].id, reply.id);

        let edited = db.update_comment_body(&reply.id, " updated ").unwrap();
        assert_eq!(edited.body, "updated");
        assert!(edited.updated_at >= edited.created_at);

        assert!(matches!(
            db.set_comment_resolved(&reply.id, true),
            Err(AppError::InvalidComment(_))
        ));
        let resolved = db.set_comment_resolved(&first.id, true).unwrap();
        assert!(resolved.resolved);
        assert!(resolved.resolved_at.is_some());
        assert_eq!(resolved.updated_at, first.updated_at);
        let reopened = db.set_comment_resolved(&first.id, false).unwrap();
        assert!(!reopened.resolved);
        assert!(reopened.resolved_at.is_none());

        // Relocating a top-level selection replaces the anchor and keeps state.
        db.set_comment_resolved(&first.id, true).unwrap();
        let relocated = db
            .relocate_comment(&first.id, &selection_anchor("new quote"))
            .unwrap();
        assert_eq!(relocated.anchor.quote, "new quote");
        assert!(relocated.resolved);
        assert!(matches!(
            db.relocate_comment(&reply.id, &selection_anchor("x")),
            Err(AppError::InvalidComment(_))
        ));

        let document = db
            .create_comment("F:/Docs/A.md", "document", &default_comment_anchor(), "doc", None)
            .unwrap();
        assert!(matches!(
            db.relocate_comment(&document.id, &selection_anchor("x")),
            Err(AppError::InvalidComment(_))
        ));
        let block = db
            .create_comment("F:/Docs/A.md", "block", &block_anchor("", 2), "block", None)
            .unwrap();
        assert!(matches!(
            db.relocate_comment(&block.id, &selection_anchor("x")),
            Err(AppError::InvalidComment(_))
        ));
        assert!(matches!(
            db.delete_comment("missing"),
            Err(AppError::CommentNotFound(_))
        ));

        db.delete_comment(&first.id).unwrap();
        let remaining = db.list_comments("F:/Docs/A.md").unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().all(|record| record.id != first.id && record.id != reply.id));
        assert!(db.get_comment(&reply.id).unwrap().is_none());
    }

    #[test]
    fn comments_tolerate_corrupt_anchors_without_losing_rows() {
        let (_dir, db) = temp_db();
        let created = db
            .create_comment("F:/Docs/A.md", "selection", &selection_anchor("q"), "body", None)
            .unwrap();
        {
            let conn = db.lock().unwrap();
            conn.execute(
                "UPDATE comments SET anchor_json = '{not json' WHERE id = ?1",
                params![created.id],
            )
            .unwrap();
        }
        let listed = db.list_comments("F:/Docs/A.md").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].anchor, default_comment_anchor());
        assert_eq!(listed[0].kind, "selection");
        {
            let conn = db.lock().unwrap();
            conn.execute(
                "UPDATE comments SET anchor_json = '{\"version\":99,\"quote\":\"q\",\"prefix\":\"\",\"suffix\":\"\",\"offset\":0}' WHERE id = ?1",
                params![created.id],
            )
            .unwrap();
        }
        let listed = db.list_comments("F:/Docs/A.md").unwrap();
        assert_eq!(listed[0].anchor, default_comment_anchor());
    }

    #[test]
    fn comments_follow_renames_and_removals_with_segment_boundaries() {
        let (_dir, db) = temp_db();
        let notes = db
            .create_comment("F:/Notes/a.md", "selection", &selection_anchor("a"), "notes", None)
            .unwrap();
        let notes2 = db
            .create_comment("F:/Notes2/b.md", "selection", &selection_anchor("b"), "notes2", None)
            .unwrap();
        let sub = db
            .create_comment("F:/Notes/sub/c.md", "selection", &selection_anchor("c"), "sub", None)
            .unwrap();
        let unc = db
            .create_comment(
                r"//?/UNC/Server/Share/Notes/d.md",
                "selection",
                &selection_anchor("d"),
                "unc",
                None,
            )
            .unwrap();

        // File rename updates only that document.
        db.rename_comments_under("F:/Notes/a.md", "F:/Notes/renamed.md")
            .unwrap();
        assert!(db.list_comments("F:/Notes/a.md").unwrap().is_empty());
        let moved = db.list_comments("F:/Notes/renamed.md").unwrap();
        assert_eq!(moved.len(), 1);
        assert_eq!(moved[0].doc_path, "F:/Notes/renamed.md");

        // Case-only rename preserves the key but updates display casing.
        db.rename_comments_under("F:/Notes/renamed.md", "F:/NOTES/RENAMED.md")
            .unwrap();
        let cased = db.list_comments("f:/notes/renamed.md").unwrap();
        assert_eq!(cased[0].doc_path, "F:/NOTES/RENAMED.md");

        // Folder rename leaves similarly-prefixed Notes2 untouched.
        db.rename_comments_under("F:/Notes", "F:/Archive/Notes")
            .unwrap();
        assert!(db.list_comments("F:/Archive/Notes/renamed.md").unwrap().len() == 1);
        assert!(db.list_comments("F:/Archive/Notes/sub/c.md").unwrap().len() == 1);
        assert_eq!(db.list_comments("F:/Notes2/b.md").unwrap()[0].id, notes2.id);
        assert!(db.list_comments_under_prefix("F:/Notes").unwrap().is_empty());
        let moved_sub = db.list_comments("F:/Archive/Notes/sub/c.md").unwrap();
        assert_eq!(moved_sub[0].id, sub.id);
        // Unrelated Notes row is still findable under its new path.
        assert_eq!(
            db.list_comments("F:/Archive/Notes/renamed.md").unwrap()[0].id,
            notes.id
        );
        // UNC verbatim row remains under its original display path.
        assert_eq!(
            db.list_comments(r"\\?\UNC\Server\Share\Notes\d.md").unwrap()[0].id,
            unc.id
        );

        // Prefix boundary: F:/Notes never swallows F:/Notes2.
        let under = db.list_comments_under_prefix("F:/Archive/Notes").unwrap();
        assert_eq!(under.len(), 2);
        assert!(under.iter().all(|record| record.id != notes2.id));

        // Folder trash removes its subtree only.
        db.remove_comments_under("F:/Archive/Notes").unwrap();
        assert!(db.list_comments("F:/Archive/Notes/sub/c.md").unwrap().is_empty());
        assert_eq!(db.list_comments("F:/Notes2/b.md").unwrap().len(), 1);

        // File trash removes exact file only.
        db.create_comment("F:/Notes2/other.md", "selection", &selection_anchor("o"), "o", None)
            .unwrap();
        db.remove_comments_under("F:/Notes2/other.md").unwrap();
        assert!(db.list_comments("F:/Notes2/other.md").unwrap().is_empty());
        assert_eq!(db.list_comments("F:/Notes2/b.md").unwrap().len(), 1);
    }

    #[test]
    fn comments_rename_preserves_descendant_display_path_casing() {
        let (_dir, db) = temp_db();
        let root = db
            .create_comment("F:/Notes/Root.md", "selection", &selection_anchor("root"), "root", None)
            .unwrap();
        let sub = db
            .create_comment("F:/Notes/Sub/C.md", "selection", &selection_anchor("c"), "sub", None)
            .unwrap();

        db.rename_comments_under("F:/Notes", "F:/Archive/Notes").unwrap();

        let moved_root = db.list_comments("f:/archive/notes/root.md").unwrap();
        assert_eq!(moved_root.len(), 1);
        assert_eq!(moved_root[0].id, root.id);
        assert_eq!(moved_root[0].doc_path, "F:/Archive/Notes/Root.md");

        let moved_sub = db.list_comments("f:/archive/notes/sub/c.md").unwrap();
        assert_eq!(moved_sub.len(), 1);
        assert_eq!(moved_sub[0].id, sub.id);
        assert_eq!(moved_sub[0].doc_path, "F:/Archive/Notes/Sub/C.md");
        assert!(db.list_comments("f:/notes/sub/c.md").unwrap().is_empty());

        // Direct file rename keeps the mixed-case display path too.
        db.rename_comments_under("F:/Archive/Notes/Sub/C.md", "F:/Archive/Notes/Sub/Renamed.md")
            .unwrap();
        let renamed = db.list_comments("f:/archive/notes/sub/renamed.md").unwrap();
        assert_eq!(renamed.len(), 1);
        assert_eq!(renamed[0].doc_path, "F:/Archive/Notes/Sub/Renamed.md");
    }

    #[test]
    fn comments_under_prefix_never_matches_sibling_prefix() {
        let (_dir, db) = temp_db();
        db.create_comment("C:/foo/a.md", "selection", &selection_anchor("a"), "a", None)
            .unwrap();
        db.create_comment("C:/foobar/b.md", "selection", &selection_anchor("b"), "b", None)
            .unwrap();
        let records = db.list_comments_under_prefix("C:/foo").unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].doc_path, "C:/foo/a.md");
    }

    fn trash_record(id: &str, deleted_at: i64, expires_at: Option<i64>) -> TrashEntryRecord {
        TrashEntryRecord {
            id: id.to_string(),
            original_path: format!(r"F:\Notes\{id}.md"),
            original_path_key: crate::allowed::path_key(Path::new(&format!("F:/Notes/{id}.md"))),
            display_name: format!("{id}.md"),
            kind: "file".to_string(),
            root_path: Some(r"F:\Notes".to_string()),
            deleted_at,
            expires_at,
            size_bytes: 12,
            child_count: 0,
            payload_name: uuid::Uuid::new_v4().to_string(),
        }
    }

    #[test]
    fn trash_entries_crud_sort_expiry_and_reopen() {
        let (dir, db) = temp_db();
        let early = trash_record("early", 1_000, Some(2_000));
        let boundary = trash_record("boundary", 2_000, Some(3_000));
        let never = trash_record("never", 3_000, None);
        db.insert_trash_entry(&early).unwrap();
        db.insert_trash_entry(&boundary).unwrap();
        db.insert_trash_entry(&never).unwrap();

        let listed = db.list_trash_entries().unwrap();
        assert_eq!(
            listed.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            vec!["never", "boundary", "early"]
        );
        assert_eq!(db.get_trash_entry("early").unwrap(), Some(early.clone()));
        assert!(db.get_trash_entry("missing").unwrap().is_none());

        // `expires_at == now` counts as expired; NULL is never selected.
        let expired = db.list_expired_trash_entries(3_000).unwrap();
        assert_eq!(
            expired.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            vec!["early", "boundary"]
        );
        assert_eq!(db.list_expired_trash_entries(2_999).unwrap().len(), 1);

        assert!(db.delete_trash_entry("boundary").unwrap());
        assert!(!db.delete_trash_entry("boundary").unwrap());

        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(reopened.list_trash_entries().unwrap().len(), 2);
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn trash_retention_defaults_persists_and_recalculates_all_rows() {
        let (dir, db) = temp_db();
        assert_eq!(db.get_trash_retention_days().unwrap(), Some(30));
        let deleted = 1_000i64;
        db.insert_trash_entry(&trash_record("a", deleted, Some(deleted + 30 * 86_400_000)))
            .unwrap();
        db.set_trash_retention_days(Some(7)).unwrap();
        assert_eq!(db.get_trash_retention_days().unwrap(), Some(7));
        assert_eq!(
            db.get_trash_entry("a").unwrap().unwrap().expires_at,
            Some(deleted + 7 * 86_400_000)
        );

        db.set_trash_retention_days(Some(90)).unwrap();
        assert_eq!(
            db.get_trash_entry("a").unwrap().unwrap().expires_at,
            Some(deleted + 90 * 86_400_000)
        );
        db.set_trash_retention_days(None).unwrap();
        assert_eq!(db.get_trash_retention_days().unwrap(), None);
        assert_eq!(
            db.get_trash_entry("a").unwrap().unwrap().expires_at,
            None
        );
        // Switching from never back to 7 days can make old entries expired
        // without deleting them immediately.
        db.set_trash_retention_days(Some(7)).unwrap();
        assert_eq!(db.list_expired_trash_entries(i64::MAX).unwrap().len(), 1);
        assert_eq!(db.list_trash_entries().unwrap().len(), 1);

        for invalid in [Some(0), Some(1), Some(31), Some(365)] {
            assert!(matches!(
                db.set_trash_retention_days(invalid),
                Err(AppError::TrashInvalidRetention)
            ));
        }
        assert_eq!(db.get_trash_retention_days().unwrap(), Some(7));

        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(reopened.get_trash_retention_days().unwrap(), Some(7));
        assert_eq!(
            reopened.list_expired_trash_entries(i64::MAX).unwrap().len(),
            1
        );
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn legacy_database_gets_trash_and_settings_tables_on_open() {
        let dir = std::env::temp_dir().join(format!("noteva-db-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        {
            let conn = Connection::open(dir.join("state.db")).unwrap();
            conn.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE pinned_files (path TEXT PRIMARY KEY, pinned_at INTEGER NOT NULL);").unwrap();
        }
        let db = AppDb::open(&dir).unwrap();
        assert!(db.list_trash_entries().unwrap().is_empty());
        assert_eq!(db.get_trash_retention_days().unwrap(), Some(30));
        db.insert_trash_entry(&trash_record("legacy", 1, None)).unwrap();
        db.set_trash_retention_days(Some(30)).unwrap();
        drop(db);
        // Reopening is idempotent and keeps data.
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(reopened.list_trash_entries().unwrap().len(), 1);
        assert_eq!(reopened.get_trash_retention_days().unwrap(), Some(30));
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn appearance_settings_round_trip_overwrite_and_missing() {
        let (dir, db) = temp_db();
        assert_eq!(db.get_appearance().unwrap(), None);

        let first = r#"{"preset":"paper","colorScheme":"light"}"#;
        db.set_appearance(first).unwrap();
        assert_eq!(db.get_appearance().unwrap().as_deref(), Some(first));

        // Overwriting updates both the stored value and `updated_at`.
        {
            let conn = db.lock().unwrap();
            conn.execute(
                "UPDATE app_settings SET updated_at = 0 WHERE key = ?1",
                params![APPEARANCE_KEY],
            )
            .unwrap();
        }
        let second = r#"{"preset":"mist","colorScheme":"dark"}"#;
        db.set_appearance(second).unwrap();
        assert_eq!(db.get_appearance().unwrap().as_deref(), Some(second));
        {
            let conn = db.lock().unwrap();
            let updated_at: i64 = conn
                .query_row(
                    "SELECT updated_at FROM app_settings WHERE key = ?1",
                    params![APPEARANCE_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(updated_at > 0);
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![APPEARANCE_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1);
        }

        // Raw JSON is returned verbatim; corrupt JSON is left for the command layer.
        db.set_appearance("{broken").unwrap();
        assert_eq!(db.get_appearance().unwrap().as_deref(), Some("{broken"));

        db.set_appearance(second).unwrap();
        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(reopened.get_appearance().unwrap().as_deref(), Some(second));
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn keybindings_round_trip_overwrite_and_missing() {
        let (dir, db) = temp_db();
        assert_eq!(db.get_keybindings().unwrap(), None);

        let first = r#"{"v":1,"overrides":{"file.save":"Mod+Alt+S"}}"#;
        db.set_keybindings(first).unwrap();
        assert_eq!(db.get_keybindings().unwrap().as_deref(), Some(first));

        // Overwriting updates both the stored value and `updated_at`.
        {
            let conn = db.lock().unwrap();
            conn.execute(
                "UPDATE app_settings SET updated_at = 0 WHERE key = ?1",
                params![KEYBINDINGS_KEY],
            )
            .unwrap();
        }
        let second = r#"{"v":1,"overrides":{}}"#;
        db.set_keybindings(second).unwrap();
        assert_eq!(db.get_keybindings().unwrap().as_deref(), Some(second));
        {
            let conn = db.lock().unwrap();
            let updated_at: i64 = conn
                .query_row(
                    "SELECT updated_at FROM app_settings WHERE key = ?1",
                    params![KEYBINDINGS_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(updated_at > 0);
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![KEYBINDINGS_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1);
        }

        // Raw JSON is returned verbatim; corrupt JSON is left for the command layer.
        db.set_keybindings("{broken").unwrap();
        assert_eq!(db.get_keybindings().unwrap().as_deref(), Some("{broken"));

        db.set_keybindings(second).unwrap();
        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(reopened.get_keybindings().unwrap().as_deref(), Some(second));
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn quick_note_settings_and_draft_wrappers_persist_and_delete() {
        let (dir, db) = temp_db();
        assert_eq!(db.get_quick_note_settings().unwrap(), None);
        assert_eq!(db.get_quick_note_draft().unwrap(), None);

        let settings = r#"{"v":1,"enabled":false,"shortcut":"Mod+Alt+N","targetDir":null,"saveMode":"newFile"}"#;
        db.set_quick_note_settings(settings).unwrap();
        assert_eq!(
            db.get_quick_note_settings().unwrap().as_deref(),
            Some(settings)
        );
        let draft = r#"{"v":1,"title":"T","body":"B","updatedAt":1730000000000}"#;
        db.set_quick_note_draft(draft).unwrap();
        assert_eq!(db.get_quick_note_draft().unwrap().as_deref(), Some(draft));

        // Upsert keeps one row per key and updates the timestamp.
        db.set_quick_note_settings(r#"{"v":1}"#).unwrap();
        assert_eq!(db.get_quick_note_settings().unwrap().as_deref(), Some(r#"{"v":1}"#));
        {
            let conn = db.lock().unwrap();
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![QUICK_NOTE_SETTINGS_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1);
            let updated_at: i64 = conn
                .query_row(
                    "SELECT updated_at FROM app_settings WHERE key = ?1",
                    params![QUICK_NOTE_SETTINGS_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(updated_at > 0);
        }

        db.delete_quick_note_settings().unwrap();
        db.delete_quick_note_draft().unwrap();
        assert_eq!(db.get_quick_note_settings().unwrap(), None);
        assert_eq!(db.get_quick_note_draft().unwrap(), None);
        // Deleting a missing row is idempotent.
        db.delete_quick_note_draft().unwrap();

        db.set_quick_note_settings(settings).unwrap();
        db.set_quick_note_draft(draft).unwrap();
        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(
            reopened.get_quick_note_settings().unwrap().as_deref(),
            Some(settings)
        );
        assert_eq!(reopened.get_quick_note_draft().unwrap().as_deref(), Some(draft));
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rt19_open_presentation_round_trips_and_survives_reopen() {
        let (dir, db) = temp_db();
        let current = "\"currentScreen\"";
        db.set_open_presentation(current).unwrap();
        assert_eq!(db.get_open_presentation().unwrap().as_deref(), Some(current));
        {
            let conn = db.lock().unwrap();
            let (value, updated_at): (String, i64) = conn
                .query_row(
                    "SELECT value, updated_at FROM app_settings WHERE key = ?1",
                    params![OPEN_PRESENTATION_KEY],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(value, current);
            assert!(updated_at > 0);
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![OPEN_PRESENTATION_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1);
        }

        // Overwriting updates the same row (no duplicate keys).
        let background = "\"backgroundOnly\"";
        db.set_open_presentation(background).unwrap();
        assert_eq!(
            db.get_open_presentation().unwrap().as_deref(),
            Some(background)
        );
        {
            let conn = db.lock().unwrap();
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![OPEN_PRESENTATION_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1);
        }

        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(
            reopened.get_open_presentation().unwrap().as_deref(),
            Some(background)
        );
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rt20_open_presentation_missing_and_invalid_values_fall_back() {
        use crate::window_show::{parse_open_presentation, OpenPresentation};

        let (dir, db) = temp_db();
        let missing = db.get_open_presentation().unwrap();
        assert_eq!(missing, None);
        assert_eq!(
            parse_open_presentation(missing.as_deref()),
            OpenPresentation::OtherScreen
        );

        // Raw invalid/unknown values are preserved verbatim on read (never
        // rewritten) and parse back to the default without failing.
        for invalid in ["not-json", "\"bogus\"", "", "\"OtherScreen\""] {
            db.set_open_presentation(invalid).unwrap();
            let read_back = db.get_open_presentation().unwrap();
            assert_eq!(read_back.as_deref(), Some(invalid));
            assert_eq!(
                parse_open_presentation(read_back.as_deref()),
                OpenPresentation::OtherScreen,
                "invalid={invalid:?}"
            );
        }

        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rt21_tray_settings_round_trips_and_survives_reopen() {
        let (dir, db) = temp_db();
        let initial = r#"{"v":1,"enabled":true,"firstHintShown":false}"#;
        db.set_tray_settings(initial).unwrap();
        assert_eq!(db.get_tray_settings().unwrap().as_deref(), Some(initial));
        {
            let conn = db.lock().unwrap();
            let (value, updated_at): (String, i64) = conn
                .query_row(
                    "SELECT value, updated_at FROM app_settings WHERE key = ?1",
                    params![TRAY_SETTINGS_KEY],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(value, initial);
            assert!(updated_at > 0);
        }

        // Overwriting updates the same row (no duplicate keys).
        let updated = r#"{"v":1,"enabled":false,"firstHintShown":true}"#;
        db.set_tray_settings(updated).unwrap();
        assert_eq!(db.get_tray_settings().unwrap().as_deref(), Some(updated));
        {
            let conn = db.lock().unwrap();
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![TRAY_SETTINGS_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1);
        }

        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(
            reopened.get_tray_settings().unwrap().as_deref(),
            Some(updated)
        );
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rt22_tray_settings_bad_raw_value_is_preserved_and_falls_back() {
        use crate::tray::{parse_tray_settings, TraySettings};

        let (dir, db) = temp_db();
        assert_eq!(db.get_tray_settings().unwrap(), None);
        db.set_tray_settings("{bad").unwrap();
        let read_back = db.get_tray_settings().unwrap();
        assert_eq!(read_back.as_deref(), Some("{bad"));
        assert_eq!(parse_tray_settings(read_back.as_deref()), TraySettings::default());

        drop(db);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn folder_overview_prefs_json_wrapper_persists_upserts_and_survives_reopen() {
        let (dir, db) = temp_db();
        assert_eq!(db.get_folder_overview_prefs_json().unwrap(), None);

        let first = r#"{"version":1,"viewMode":"card","folderSorts":{}}"#;
        db.set_folder_overview_prefs_json(first).unwrap();
        assert_eq!(
            db.get_folder_overview_prefs_json().unwrap().as_deref(),
            Some(first)
        );

        // Upsert keeps one row per key and returns the raw JSON verbatim.
        let second = r#"{"version":1,"viewMode":"list","folderSorts":{"c:/notes":{"key":"size","dir":"desc"}}}"#;
        db.set_folder_overview_prefs_json(second).unwrap();
        assert_eq!(
            db.get_folder_overview_prefs_json().unwrap().as_deref(),
            Some(second)
        );
        {
            let conn = db.lock().unwrap();
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![FOLDER_OVERVIEW_PREFS_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1);
        }

        // Raw JSON is returned verbatim; corrupt JSON is left for the command layer.
        db.set_folder_overview_prefs_json("{broken").unwrap();
        assert_eq!(
            db.get_folder_overview_prefs_json().unwrap().as_deref(),
            Some("{broken")
        );

        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(
            reopened.get_folder_overview_prefs_json().unwrap().as_deref(),
            Some("{broken")
        );
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn editor_prefs_json_wrapper_persists_upserts_and_survives_reopen() {
        let (dir, db) = temp_db();
        assert_eq!(db.get_editor_prefs_json().unwrap(), None);

        let first = r#"{"version":1,"spellcheck":false,"codeBlockLineNumbers":false,"codeBlockWrap":false,"codeBlockIndent":"2","autoPair":false,"smoothCaret":false,"inlineEval":false}"#;
        db.set_editor_prefs_json(first).unwrap();
        assert_eq!(
            db.get_editor_prefs_json().unwrap().as_deref(),
            Some(first)
        );

        // Upsert keeps one row per key and returns the raw JSON verbatim.
        let second = r#"{"version":1,"spellcheck":true,"codeBlockLineNumbers":true,"codeBlockWrap":true,"codeBlockIndent":"tab","autoPair":true,"smoothCaret":true,"inlineEval":true}"#;
        db.set_editor_prefs_json(second).unwrap();
        assert_eq!(
            db.get_editor_prefs_json().unwrap().as_deref(),
            Some(second)
        );
        {
            let conn = db.lock().unwrap();
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM app_settings WHERE key = ?1",
                    params![EDITOR_PREFS_KEY],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1);
        }

        // Raw JSON is returned verbatim; corrupt JSON is left for the command layer.
        db.set_editor_prefs_json("{broken").unwrap();
        assert_eq!(
            db.get_editor_prefs_json().unwrap().as_deref(),
            Some("{broken")
        );

        drop(db);
        let reopened = AppDb::open(&dir).unwrap();
        assert_eq!(
            reopened.get_editor_prefs_json().unwrap().as_deref(),
            Some("{broken")
        );
        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
