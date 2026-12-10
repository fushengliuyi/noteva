use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("Workspace not found: {0}")]
    WorkspaceNotFound(String),
    #[error("Path access denied outside authorized workspace: {0}")]
    PathOutsideWorkspace(String),
    #[error("Invalid path: {0}")]
    InvalidPath(String),
    #[error("Unsupported binary file: {0}")]
    BinaryFile(String),
    #[error("External file conflict: disk hash changed since load")]
    ExternalConflict { disk_sha256: String },
    #[error("Snapshot not found: {0}")]
    SnapshotNotFound(String),
    #[error("Sync error: {0}")]
    Sync(String),
    #[error("Keyring error: {0}")]
    Keyring(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("Trash error: {0}")]
    Trash(String),
    #[error("Internal state lock poisoned")]
    LockPoisoned,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SerializedError {
    code: &'static str,
    message: String,
    disk_sha256: Option<String>,
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        let (code, disk_sha256) = match self {
            AppError::WorkspaceNotFound(_) => ("WORKSPACE_NOT_FOUND", None),
            AppError::PathOutsideWorkspace(_) => ("PATH_OUTSIDE_WORKSPACE", None),
            AppError::InvalidPath(_) => ("INVALID_PATH", None),
            AppError::BinaryFile(_) => ("BINARY_FILE", None),
            AppError::ExternalConflict { disk_sha256 } => {
                ("EXTERNAL_CONFLICT", Some(disk_sha256.clone()))
            }
            AppError::SnapshotNotFound(_) => ("SNAPSHOT_NOT_FOUND", None),
            AppError::Sync(_) => ("SYNC_ERROR", None),
            AppError::Keyring(_) => ("KEYRING_ERROR", None),
            AppError::Io(_) => ("IO_ERROR", None),
            AppError::Db(_) => ("DB_ERROR", None),
            AppError::Trash(_) => ("TRASH_ERROR", None),
            AppError::LockPoisoned => ("LOCK_POISONED", None),
        };
        let payload = SerializedError {
            code,
            message: self.to_string(),
            disk_sha256,
        };
        payload.serialize(serializer)
    }
}
