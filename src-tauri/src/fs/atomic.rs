use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use encoding_rs::GB18030;
use serde::Serialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::AppError;

const MAX_RICH_EDIT_BYTES: u64 = 5 * 1024 * 1024;
const BINARY_PROBE_LEN: usize = 8192;
const ECHO_SUPPRESSION_WINDOW: Duration = Duration::from_secs(3);

/// Tracks Noteva's own recent writes so the OS filesystem watcher suppresses self-write echoes.
#[derive(Clone, Default)]
pub struct ExpectedWrites {
    inner: Arc<Mutex<HashMap<PathBuf, (String, Instant)>>>,
}

impl ExpectedWrites {
    pub fn register(&self, path: &Path, sha256: &str) {
        if let Ok(mut map) = self.inner.lock() {
            let now = Instant::now();
            map.retain(|_, (_, ts)| now.duration_since(*ts) < ECHO_SUPPRESSION_WINDOW);
            let key = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
            map.insert(key, (sha256.to_string(), now));
        }
    }

    pub fn is_self_write(&self, path: &Path) -> bool {
        let key = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let expected = {
            let Ok(mut map) = self.inner.lock() else {
                return false;
            };
            let now = Instant::now();
            map.retain(|_, (_, ts)| now.duration_since(*ts) < ECHO_SUPPRESSION_WINDOW);
            map.get(&key).map(|(hash, _)| hash.clone())
        };
        let Some(expected_hash) = expected else {
            return false;
        };
        match fs::read(path) {
            Ok(bytes) => sha256_hex(&bytes) == expected_hash,
            Err(_) => false,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadDocumentPayload {
    pub content: String,
    pub sha256: String,
    pub encoding: String,
    pub eol: String,
    pub size_bytes: u64,
    pub is_large_file: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteDocumentPayload {
    pub sha256: String,
    pub size_bytes: u64,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn read_text_document(path: &Path) -> Result<ReadDocumentPayload, AppError> {
    let metadata = fs::metadata(path)?;
    let size_bytes = metadata.len();
    let is_large_file = size_bytes > MAX_RICH_EDIT_BYTES;

    let raw = fs::read(path)?;
    let probe_end = raw.len().min(BINARY_PROBE_LEN);
    if raw[..probe_end].contains(&0u8) {
        return Err(AppError::BinaryFile(path.display().to_string()));
    }

    let sha256 = sha256_hex(&raw);
    let (decoded, encoding) = if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        match std::str::from_utf8(&raw[3..]) {
            Ok(s) => (s.to_string(), "utf-8-bom".to_string()),
            Err(_) => {
                let (cow, _, _) = GB18030.decode(&raw);
                (cow.into_owned(), "gb18030".to_string())
            }
        }
    } else {
        match std::str::from_utf8(&raw) {
            Ok(s) => (s.to_string(), "utf-8".to_string()),
            Err(_) => {
                let (cow, _, _) = GB18030.decode(&raw);
                (cow.into_owned(), "gb18030".to_string())
            }
        }
    };

    let eol = if decoded.contains("\r\n") {
        "crlf".to_string()
    } else {
        "lf".to_string()
    };
    let normalized = decoded.replace("\r\n", "\n");

    Ok(ReadDocumentPayload {
        content: normalized,
        sha256,
        encoding,
        eol,
        size_bytes,
        is_large_file,
    })
}

pub fn write_file_atomic(
    target: &Path,
    content: &str,
    eol: &str,
    encoding: &str,
    expected_disk_sha256: Option<&str>,
    expected_writes: Option<&ExpectedWrites>,
) -> Result<WriteDocumentPayload, AppError> {
    if let Some(expected) = expected_disk_sha256 {
        if target.exists() {
            let current_bytes = fs::read(target)?;
            let current_sha = sha256_hex(&current_bytes);
            if current_sha != expected {
                return Err(AppError::ExternalConflict {
                    disk_sha256: current_sha,
                });
            }
        }
    }

    let with_eol = if eol == "crlf" {
        content.replace("\r\n", "\n").replace('\n', "\r\n")
    } else {
        content.replace("\r\n", "\n")
    };

    let out_bytes: Vec<u8> = match encoding {
        "utf-8-bom" => {
            let mut buf = vec![0xEF, 0xBB, 0xBF];
            buf.extend_from_slice(with_eol.as_bytes());
            buf
        }
        "gb18030" => {
            let (cow, _, _) = GB18030.encode(&with_eol);
            cow.into_owned()
        }
        _ => with_eol.into_bytes(),
    };

    let new_sha = sha256_hex(&out_bytes);
    if let Some(registry) = expected_writes {
        registry.register(target, &new_sha);
    }

    let parent = target
        .parent()
        .ok_or_else(|| AppError::InvalidPath(target.display().to_string()))?;
    let temp_name = format!(".noteva-tmp-{}", Uuid::new_v4());
    let temp_path = parent.join(temp_name);

    {
        let mut temp_file: File = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        temp_file.write_all(&out_bytes)?;
        temp_file.sync_all()?;
    }

    let retry_delays_ms = [50u64, 150, 400];
    let mut last_err = None;
    for attempt in 0..=retry_delays_ms.len() {
        match fs::rename(&temp_path, target) {
            Ok(()) => {
                last_err = None;
                break;
            }
            Err(err) => {
                last_err = Some(err);
                if attempt < retry_delays_ms.len() {
                    thread::sleep(Duration::from_millis(retry_delays_ms[attempt]));
                }
            }
        }
    }

    if let Some(err) = last_err {
        let _ = fs::remove_file(&temp_path);
        return Err(AppError::Io(err));
    }

    if let Some(registry) = expected_writes {
        registry.register(target, &new_sha);
    }

    Ok(WriteDocumentPayload {
        sha256: new_sha,
        size_bytes: out_bytes.len() as u64,
    })
}
