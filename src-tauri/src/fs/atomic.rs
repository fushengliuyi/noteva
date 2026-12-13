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

/// Decode raw UTF-16 code units (BOM already stripped) into a String.
// `chunks_exact(2)` keeps this compatible with older toolchains than
// `slice::as_chunks` allows; the pair-wise loop is the clearest form here.
#[allow(clippy::chunks_exact_to_as_chunks)]
fn decode_utf16(bytes: &[u8], little_endian: bool) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| {
            if little_endian {
                u16::from_le_bytes([pair[0], pair[1]])
            } else {
                u16::from_be_bytes([pair[0], pair[1]])
            }
        })
        .collect();
    String::from_utf16_lossy(&units)
}

/// Decode text from raw bytes and report the detected encoding. Shared by the
/// editor reader (which also hashes and normalizes) and the lighter search
/// reader used by the folder walker.
fn decode_text(raw: &[u8], path: &Path) -> Result<(String, &'static str), AppError> {
    // UTF-16 text is full of zero bytes, so the BOM must be recognised before
    // the binary probe. UTF-32 (FF FE 00 00) is not supported and still falls
    // through to the probe, which rejects it as binary.
    let is_utf16 = (raw.starts_with(&[0xFF, 0xFE]) || raw.starts_with(&[0xFE, 0xFF]))
        && !raw.starts_with(&[0xFF, 0xFE, 0x00, 0x00]);
    if !is_utf16 {
        let probe_end = raw.len().min(BINARY_PROBE_LEN);
        if raw[..probe_end].contains(&0u8) {
            return Err(AppError::BinaryFile(path.display().to_string()));
        }
    }

    let decoded = if raw.starts_with(&[0xFF, 0xFE]) {
        (decode_utf16(&raw[2..], true), "utf-16le")
    } else if raw.starts_with(&[0xFE, 0xFF]) {
        (decode_utf16(&raw[2..], false), "utf-16be")
    } else if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        match std::str::from_utf8(&raw[3..]) {
            Ok(s) => (s.to_string(), "utf-8-bom"),
            Err(_) => {
                let (cow, _, _) = GB18030.decode(raw);
                (cow.into_owned(), "gb18030")
            }
        }
    } else {
        match std::str::from_utf8(raw) {
            Ok(s) => (s.to_string(), "utf-8"),
            Err(_) => {
                let (cow, _, _) = GB18030.decode(raw);
                (cow.into_owned(), "gb18030")
            }
        }
    };
    Ok(decoded)
}

pub fn read_text_document(path: &Path) -> Result<ReadDocumentPayload, AppError> {
    let metadata = fs::metadata(path)?;
    let size_bytes = metadata.len();
    let is_large_file = size_bytes > MAX_RICH_EDIT_BYTES;

    let raw = fs::read(path)?;
    let (decoded, encoding) = decode_text(&raw, path)?;
    let sha256 = sha256_hex(&raw);

    let eol = if decoded.contains("\r\n") {
        "crlf".to_string()
    } else {
        "lf".to_string()
    };
    let normalized = decoded.replace("\r\n", "\n");

    Ok(ReadDocumentPayload {
        content: normalized,
        sha256,
        encoding: encoding.to_string(),
        eol,
        size_bytes,
        is_large_file,
    })
}

/// Lightweight text read for folder-wide search: decodes and rejects binaries,
/// but skips the SHA-256 digest and CRLF normalization the editor payload needs.
pub fn read_text_for_search(path: &Path) -> Result<String, AppError> {
    let raw = fs::read(path)?;
    let (decoded, _) = decode_text(&raw, path)?;
    Ok(decoded)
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
        "utf-16le" => {
            let mut buf = vec![0xFF, 0xFE];
            buf.reserve(with_eol.len() * 2);
            for unit in with_eol.encode_utf16() {
                buf.extend_from_slice(&unit.to_le_bytes());
            }
            buf
        }
        "utf-16be" => {
            let mut buf = vec![0xFE, 0xFF];
            buf.reserve(with_eol.len() * 2);
            for unit in with_eol.encode_utf16() {
                buf.extend_from_slice(&unit.to_be_bytes());
            }
            buf
        }
        _ => with_eol.into_bytes(),
    };

    let new_sha = sha256_hex(&out_bytes);
    if let Some(registry) = expected_writes {
        registry.register(target, &new_sha);
    }

    write_bytes_atomic(target, &out_bytes)?;

    if let Some(registry) = expected_writes {
        registry.register(target, &new_sha);
    }

    Ok(WriteDocumentPayload {
        sha256: new_sha,
        size_bytes: out_bytes.len() as u64,
    })
}

/// Write raw bytes atomically: temp file in the same directory -> fsync -> rename.
fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), AppError> {
    let parent = target
        .parent()
        .ok_or_else(|| AppError::InvalidPath(target.display().to_string()))?;
    let temp_path = parent.join(format!(".noteva-tmp-{}", Uuid::new_v4()));

    {
        let mut temp_file: File = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        temp_file.write_all(bytes)?;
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
    Ok(())
}

/// Atomically write binary content (e.g. pasted images) without text encoding.
pub fn write_binary_atomic(target: &Path, bytes: &[u8]) -> Result<(), AppError> {
    write_bytes_atomic(target, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str, bytes: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        let mut file = File::create(&path).unwrap();
        file.write_all(bytes).unwrap();
        path
    }

    fn cleanup(path: &Path) {
        if let Some(dir) = path.parent() {
            let _ = fs::remove_dir_all(dir);
        }
    }

    fn utf16_bytes(text: &str, little_endian: bool) -> Vec<u8> {
        let mut bytes = if little_endian {
            vec![0xFF, 0xFE]
        } else {
            vec![0xFE, 0xFF]
        };
        for unit in text.encode_utf16() {
            let pair = if little_endian {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            };
            bytes.extend_from_slice(&pair);
        }
        bytes
    }

    #[test]
    fn reads_utf16le_text() {
        let path = temp_file("u16le.txt", &utf16_bytes("你好，Noteva\r\n第二行", true));
        let doc = read_text_document(&path).unwrap();
        assert_eq!(doc.encoding, "utf-16le");
        assert_eq!(doc.content, "你好，Noteva\n第二行");
        assert_eq!(doc.eol, "crlf");
        cleanup(&path);
    }

    #[test]
    fn reads_utf16be_text() {
        let path = temp_file("u16be.txt", &utf16_bytes("hello\n世界", false));
        let doc = read_text_document(&path).unwrap();
        assert_eq!(doc.encoding, "utf-16be");
        assert_eq!(doc.content, "hello\n世界");
        cleanup(&path);
    }

    #[test]
    fn reads_gb18030_text() {
        // "中文" encoded as GBK/GB18030.
        let path = temp_file("gbk.txt", &[0xD6, 0xD0, 0xCE, 0xC4]);
        let doc = read_text_document(&path).unwrap();
        assert_eq!(doc.encoding, "gb18030");
        assert_eq!(doc.content, "中文");
        cleanup(&path);
    }

    #[test]
    fn rejects_binary_without_bom() {
        let path = temp_file("bin.dat", b"abc\0def");
        assert!(matches!(
            read_text_document(&path),
            Err(AppError::BinaryFile(_))
        ));
        cleanup(&path);
    }

    #[test]
    fn writes_utf16le_round_trip() {
        let path = temp_file("out16.txt", b"");
        write_file_atomic(&path, "第一行\n第二行", "lf", "utf-16le", None, None).unwrap();
        let raw = fs::read(&path).unwrap();
        assert_eq!(&raw[..2], &[0xFF, 0xFE]);
        let doc = read_text_document(&path).unwrap();
        assert_eq!(doc.encoding, "utf-16le");
        assert_eq!(doc.content, "第一行\n第二行");
        cleanup(&path);
    }
}
