use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use encoding_rs::GB18030;
use serde::Serialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::AppError;

const MAX_RICH_EDIT_BYTES: u64 = 5 * 1024 * 1024;
const BINARY_PROBE_LEN: usize = 8192;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadDocumentPayload {
    pub content: String,
    pub sha256: String,
    pub encoding: String,
    pub eol: String,
    pub size_bytes: u64,
    pub is_large_file: bool,
    pub modified_ms: u64,
    pub created_ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteDocumentPayload {
    pub sha256: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
    pub created_ms: u64,
}

/// Modification time in milliseconds since the Unix epoch (0 when the
/// platform does not report one). Used as the cheap half of the
/// external-change fingerprint together with the file size.
pub fn modified_ms(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Creation time in milliseconds since the Unix epoch, falling back to the
/// modification time on platforms/filesystems that do not expose `created()`.
/// Note: atomic renames change the creation time on Windows, so callers that
/// need the first-seen time persist it in `state.db` instead of trusting this.
pub fn created_ms(metadata: &fs::Metadata) -> u64 {
    let modified = modified_ms(metadata);
    created_ms_from(metadata.created().ok(), modified)
}

fn created_ms_from(created: Option<std::time::SystemTime>, modified: u64) -> u64 {
    created
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(modified)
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
pub(crate) fn decode_text(raw: &[u8], path: &Path) -> Result<(String, &'static str), AppError> {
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
    // Read first, stat second: the reported size/mtime then describe at least
    // the version whose bytes were hashed, instead of a possibly older stat.
    let raw = fs::read(path)?;
    let metadata = fs::metadata(path)?;
    let size_bytes = raw.len() as u64;
    let is_large_file = size_bytes > MAX_RICH_EDIT_BYTES;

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
        modified_ms: modified_ms(&metadata),
        created_ms: created_ms(&metadata),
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
) -> Result<WriteDocumentPayload, AppError> {
    // Read and hash the current file once: the expected-hash conflict check
    // must run first, and the bytes we already hold can prove the incoming
    // write is a no-op below.
    let mut current: Option<(String, Vec<u8>)> = None;
    if let Some(expected) = expected_disk_sha256 {
        if target.exists() {
            let current_bytes = fs::read(target)?;
            let current_sha = sha256_hex(&current_bytes);
            if current_sha != expected {
                return Err(AppError::ExternalConflict {
                    disk_sha256: current_sha,
                });
            }
            current = Some((current_sha, current_bytes));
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

    // Identical rewrite: leave the file untouched. Skipping the temp-file +
    // rename cycle keeps the mtime stable and avoids needless antivirus churn.
    let unchanged = match &current {
        Some((current_sha, current_bytes)) => {
            *current_sha == new_sha && current_bytes.as_slice() == out_bytes.as_slice()
        }
        // Without an expected hash we only probe small files (<= 5 MB). If the
        // conflict check ran and found no file, fall through to a real write.
        None if expected_disk_sha256.is_none() => {
            out_bytes.len() as u64 <= MAX_RICH_EDIT_BYTES
                && fs::metadata(target)
                    .map(|meta| meta.is_file() && meta.len() == out_bytes.len() as u64)
                    .unwrap_or(false)
                && fs::read(target)
                    .map(|disk| disk == out_bytes)
                    .unwrap_or(false)
        }
        None => false,
    };

    if unchanged {
        let metadata = fs::metadata(target)?;
        return Ok(WriteDocumentPayload {
            sha256: new_sha,
            size_bytes: out_bytes.len() as u64,
            modified_ms: modified_ms(&metadata),
            created_ms: created_ms(&metadata),
        });
    }

    write_bytes_atomic(target, &out_bytes)?;
    let metadata = fs::metadata(target)?;

    Ok(WriteDocumentPayload {
        sha256: new_sha,
        size_bytes: out_bytes.len() as u64,
        modified_ms: modified_ms(&metadata),
        created_ms: created_ms(&metadata),
    })
}

/// Removes a temporary file unless it was explicitly disarmed after a
/// successful publish/rename. Shared by atomic writes and attachment copies.
pub(crate) struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Write raw bytes atomically: temp file in the same directory -> fsync -> rename.
fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), AppError> {
    write_bytes_atomic_with(target, |temp_file| {
        temp_file.write_all(bytes)?;
        temp_file.sync_all()?;
        Ok(())
    })
}

/// Testable core of [`write_bytes_atomic`]. The temporary file is guarded so
/// failures during writing, syncing, or renaming never leave `.noteva-tmp-*`
/// leftovers; only a successful rename disarms the cleanup guard.
fn write_bytes_atomic_with<F>(target: &Path, write_temp: F) -> Result<(), AppError>
where
    F: FnOnce(&mut File) -> Result<(), AppError>,
{
    #[cfg(test)]
    ATOMIC_WRITE_CALLS.with(|calls| calls.set(calls.get() + 1));
    let parent = target
        .parent()
        .ok_or_else(|| AppError::InvalidPath(target.display().to_string()))?;
    let temp_path = parent.join(format!(".noteva-tmp-{}", Uuid::new_v4()));

    let mut guard = {
        let mut temp_file: File = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        let guard = TempFileGuard::new(temp_path.clone());
        write_temp(&mut temp_file)?;
        drop(temp_file);
        guard
    };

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
        return Err(AppError::Io(err));
    }
    guard.disarm();
    Ok(())
}

/// Stream into a same-directory `.noteva-tmp-<uuid>` file and publish it at
/// `target` with the same fsync + retrying `fs::rename` semantics as
/// [`write_bytes_atomic_with`]. The temporary file is guarded so any closure
/// error, sync failure, or rename failure leaves no `.noteva-tmp-*` behind and
/// never touches an existing target; only a successful rename disarms cleanup.
pub(crate) fn write_zip_temp_publish<T>(
    target: &Path,
    write_temp: impl FnOnce(&mut File) -> Result<T, AppError>,
) -> Result<T, AppError> {
    let parent = target
        .parent()
        .ok_or_else(|| AppError::InvalidPath(target.display().to_string()))?;
    let temp_path = parent.join(format!(".noteva-tmp-{}", Uuid::new_v4()));

    let (mut guard, value) = {
        let mut temp_file: File = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(|err| AppError::Export(format!("无法在目标位置创建文件：{err}")))?;
        let guard = TempFileGuard::new(temp_path.clone());
        let value = write_temp(&mut temp_file)?;
        temp_file
            .sync_all()
            .map_err(|err| AppError::Export(format!("无法写入目标位置：{err}")))?;
        drop(temp_file);
        (guard, value)
    };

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

    if last_err.is_some() {
        let name = target
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| target.display().to_string());
        return Err(AppError::Export(format!(
            "目标文件无法写入（可能被其他程序占用或只读）：{name}"
        )));
    }
    guard.disarm();
    Ok(value)
}

/// Atomically write binary content (e.g. pasted images) without text encoding.
pub fn write_binary_atomic(target: &Path, bytes: &[u8]) -> Result<(), AppError> {
    write_bytes_atomic(target, bytes)
}

/// Result of a non-overwriting create. `AlreadyExists` means the caller may
/// try the next candidate name; an existing file is never touched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateOutcome {
    Created,
    AlreadyExists,
}

/// Why `hard_link` could not publish a new file. Any failure other than the
/// target already existing is reported as `Unsupported` so the caller falls
/// back to `create_file_new_direct` (e.g. exFAT/FAT32 volumes without hard
/// links); the fallback then surfaces the real I/O error if the cause wasn't
/// actually a missing capability.
#[derive(Debug)]
pub enum LinkError {
    Unsupported,
}

/// Temp file prepared for `hard_link` publication, with its cleanup guard.
/// Dropping it removes the `.noteva-tmp-*` file, whether the publish
/// succeeded, the target already existed, or an error occurred.
pub struct PendingNewFile {
    path: PathBuf,
    _guard: TempFileGuard,
}

impl PendingNewFile {
    /// Path of the prepared temp file, to pass to [`publish_new_file_link`].
    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Create-new preparation (PM ruling E1, main path): write `content` to a
/// fresh `.noteva-tmp-<uuid>` in `parent`, fsync it and close the handle. The
/// returned value owns a `TempFileGuard`, so no early return or panic leaves a
/// temp file behind. Publish it with [`publish_new_file_link`]; on
/// `AlreadyExists` the same temp file can be retried against the next
/// candidate name.
pub fn prepare_new_file_temp(parent: &Path, content: &[u8]) -> Result<PendingNewFile, AppError> {
    let temp_path = parent.join(format!(".noteva-tmp-{}", Uuid::new_v4()));
    let mut temp_file: File = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)?;
    let guard = TempFileGuard::new(temp_path.clone());
    temp_file.write_all(content)?;
    temp_file.sync_all()?;
    drop(temp_file);
    Ok(PendingNewFile {
        path: temp_path,
        _guard: guard,
    })
}

/// Publish a prepared temp file under `target` with `fs::hard_link`, which is
/// atomic and never overwrites: an existing target yields
/// `Ok(CreateOutcome::AlreadyExists)`. Any other link failure is reported as
/// `LinkError::Unsupported` for the caller to retry via `create_file_new_direct`.
pub fn publish_new_file_link(temp: &Path, target: &Path) -> Result<CreateOutcome, LinkError> {
    match fs::hard_link(temp, target) {
        Ok(()) => Ok(CreateOutcome::Created),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            Ok(CreateOutcome::AlreadyExists)
        }
        Err(_) => Err(LinkError::Unsupported),
    }
}

/// Fallback path for volumes without hard links: create `target` exclusively
/// with `create_new`, write `content` and fsync. Never overwrites; if the
/// write or sync fails the freshly created target is removed (best effort)
/// and the error is returned as `IO_ERROR`.
pub(crate) fn create_file_new_direct(
    target: &Path,
    content: &[u8],
) -> Result<CreateOutcome, AppError> {
    create_file_new_direct_with(target, |file| {
        file.write_all(content)?;
        file.sync_all()
    })
}

/// Testable core of [`create_file_new_direct`]; the injected writer lets tests
/// exercise a failed write/sync without a full disk.
fn create_file_new_direct_with<F>(target: &Path, write: F) -> Result<CreateOutcome, AppError>
where
    F: FnOnce(&mut File) -> std::io::Result<()>,
{
    let mut file = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
    {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return Ok(CreateOutcome::AlreadyExists)
        }
        Err(err) => return Err(AppError::Io(err)),
    };
    let write_result = write(&mut file);
    drop(file);
    if let Err(err) = write_result {
        let _ = fs::remove_file(target);
        return Err(AppError::Io(err));
    }
    Ok(CreateOutcome::Created)
}

#[cfg(test)]
thread_local! {
    /// Per-test-thread count of real temp-file writes, so tests can prove the
    /// identical-content fast path never touches disk.
    static ATOMIC_WRITE_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn atomic_write_count() -> usize {
        ATOMIC_WRITE_CALLS.with(|calls| calls.get())
    }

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
    fn payloads_carry_the_disk_modification_time() {
        let path = temp_file("mtime.txt", b"");
        let written = write_file_atomic(&path, "hello", "lf", "utf-8", None).unwrap();
        let metadata = fs::metadata(&path).unwrap();
        assert_eq!(written.modified_ms, modified_ms(&metadata));
        assert!(written.modified_ms > 0);
        let doc = read_text_document(&path).unwrap();
        assert_eq!(doc.modified_ms, written.modified_ms);
        assert_eq!(doc.size_bytes, written.size_bytes);
        cleanup(&path);
    }

    #[test]
    fn writes_utf16le_round_trip() {
        let path = temp_file("out16.txt", b"");
        write_file_atomic(&path, "第一行\n第二行", "lf", "utf-16le", None).unwrap();
        let raw = fs::read(&path).unwrap();
        assert_eq!(&raw[..2], &[0xFF, 0xFE]);
        let doc = read_text_document(&path).unwrap();
        assert_eq!(doc.encoding, "utf-16le");
        assert_eq!(doc.content, "第一行\n第二行");
        cleanup(&path);
    }

    #[test]
    fn identical_rewrite_skips_atomic_write() {
        let path = temp_file("same.txt", b"");
        let first = write_file_atomic(&path, "hello\nworld", "lf", "utf-8", None).unwrap();
        let writes_after_first = atomic_write_count();

        // Same content + encoding + EOL with no expected hash: skip.
        let second = write_file_atomic(&path, "hello\nworld", "lf", "utf-8", None).unwrap();
        assert_eq!(atomic_write_count(), writes_after_first);
        assert_eq!(second.sha256, first.sha256);
        assert_eq!(second.size_bytes, first.size_bytes);
        assert_eq!(second.modified_ms, first.modified_ms);
        assert_eq!(fs::read(&path).unwrap(), b"hello\nworld");

        // Same content with a matching expected hash: skip via preloaded bytes.
        let third =
            write_file_atomic(&path, "hello\nworld", "lf", "utf-8", Some(&first.sha256)).unwrap();
        assert_eq!(atomic_write_count(), writes_after_first);
        assert_eq!(third.sha256, first.sha256);
        assert_eq!(third.modified_ms, first.modified_ms);

        // Skipping creates no temp files and renames nothing.
        assert!(!fs::read_dir(path.parent().unwrap()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".noteva-tmp-")
        }));
        cleanup(&path);
    }

    #[test]
    fn changed_content_encoding_or_eol_still_writes() {
        let path = temp_file("changes.txt", b"");
        write_file_atomic(&path, "line one\nline two", "lf", "utf-8", None).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"line one\nline two");

        // Content change.
        let mut expected_writes = atomic_write_count();
        let payload =
            write_file_atomic(&path, "line one\nline two!", "lf", "utf-8", None).unwrap();
        expected_writes += 1;
        assert_eq!(atomic_write_count(), expected_writes);
        assert_eq!(fs::read(&path).unwrap(), b"line one\nline two!");
        assert_eq!(payload.sha256, sha256_hex(&fs::read(&path).unwrap()));

        // EOL change (lf -> crlf) with the same logical content.
        write_file_atomic(&path, "line one\nline two!", "crlf", "utf-8", None).unwrap();
        expected_writes += 1;
        assert_eq!(atomic_write_count(), expected_writes);
        assert_eq!(fs::read(&path).unwrap(), b"line one\r\nline two!");

        // Encoding changes.
        let cases: [(&str, &str, &[u8]); 4] = [
            ("utf-8-bom", "a\nb", &[0xEF, 0xBB, 0xBF, b'a', b'\n', b'b']),
            ("gb18030", "中文", &[0xD6, 0xD0, 0xCE, 0xC4]),
            (
                "utf-16le",
                "a\nb",
                &[0xFF, 0xFE, b'a', 0, b'\n', 0, b'b', 0],
            ),
            (
                "utf-16be",
                "a\nb",
                &[0xFE, 0xFF, 0, b'a', 0, b'\n', 0, b'b'],
            ),
        ];
        for (encoding, content, expected) in cases {
            write_file_atomic(&path, content, "lf", encoding, None).unwrap();
            expected_writes += 1;
            assert_eq!(atomic_write_count(), expected_writes, "encoding {encoding}");
            assert_eq!(fs::read(&path).unwrap(), expected, "encoding {encoding}");
        }
        cleanup(&path);
    }

    #[test]
    fn conflict_check_runs_before_identical_skip() {
        let path = temp_file("conflict.txt", b"");
        let written = write_file_atomic(&path, "same bytes", "lf", "utf-8", None).unwrap();
        let writes_before = atomic_write_count();

        // Incoming bytes identical to disk must not bypass a stale expected hash.
        let err = write_file_atomic(&path, "same bytes", "lf", "utf-8", Some("deadbeef"))
            .unwrap_err();
        match err {
            AppError::ExternalConflict { disk_sha256 } => {
                assert_eq!(disk_sha256, written.sha256)
            }
            other => panic!("expected ExternalConflict, got {other:?}"),
        }
        assert_eq!(atomic_write_count(), writes_before);
        assert_eq!(fs::read(&path).unwrap(), b"same bytes");

        // A matching expected hash with changed content still writes.
        let updated =
            write_file_atomic(&path, "changed", "lf", "utf-8", Some(&written.sha256)).unwrap();
        assert_eq!(atomic_write_count(), writes_before + 1);
        assert_eq!(fs::read(&path).unwrap(), b"changed");
        assert_ne!(updated.sha256, written.sha256);
        cleanup(&path);
    }

    #[test]
    fn write_or_sync_failures_remove_temporary_files() {
        let dir = std::env::temp_dir().join(format!("noteva-atomic-fail-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("out.txt");
        fs::write(&target, b"old").unwrap();

        let assert_no_temp = || {
            let leftovers: Vec<_> = fs::read_dir(&dir)
                .unwrap()
                .filter_map(|entry| entry.ok())
                .filter(|entry| entry.file_name().to_string_lossy().starts_with(".noteva-tmp-"))
                .collect();
            assert!(leftovers.is_empty(), "temp files must be removed on failure");
        };

        // Failure during write after the temp file already exists.
        let err = write_bytes_atomic_with(&target, |file| {
            file.write_all(b"partial")?;
            Err(AppError::Io(std::io::Error::other("injected write failure")))
        })
        .unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert_no_temp();

        // Failure during sync after bytes were written to the temp file.
        let err = write_bytes_atomic_with(&target, |file| {
            file.write_all(b"new partial")?;
            Err(AppError::Io(std::io::Error::other("injected sync failure")))
        })
        .unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert_no_temp();

        // Successful write still publishes and leaves no temp behind.
        write_bytes_atomic_with(&target, |file| {
            file.write_all(b"new")?;
            file.sync_all()?;
            Ok(())
        })
        .unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_no_temp();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn identical_files_above_probe_cap_still_rewrite() {
        let path = temp_file("big.txt", b"");
        let big = "a".repeat(MAX_RICH_EDIT_BYTES as usize + 1);
        write_file_atomic(&path, &big, "lf", "utf-8", None).unwrap();
        let writes_before = atomic_write_count();

        write_file_atomic(&path, &big, "lf", "utf-8", None).unwrap();
        assert_eq!(atomic_write_count(), writes_before + 1);
        assert_eq!(fs::read(&path).unwrap().len() as u64, MAX_RICH_EDIT_BYTES + 1);
        cleanup(&path);
    }

    #[test]
    fn created_ms_from_falls_back_to_modified_when_created_missing() {
        let modified = 1_700_000_000_123u64;
        assert_eq!(created_ms_from(None, modified), modified);
        let created = std::time::UNIX_EPOCH + std::time::Duration::from_millis(1_600_000_000_456);
        assert_eq!(created_ms_from(Some(created), modified), 1_600_000_000_456);
        let before_epoch = std::time::UNIX_EPOCH - std::time::Duration::from_secs(1);
        assert_eq!(created_ms_from(Some(before_epoch), modified), modified);
    }

    #[test]
    fn read_and_write_payloads_include_created_ms() {
        let path = temp_file("created.txt", b"hello");
        let read = read_text_document(&path).unwrap();
        assert!(read.created_ms > 0 || read.created_ms == read.modified_ms);
        let written = write_file_atomic(&path, "hello world", "lf", "utf-8", None).unwrap();
        let metadata = fs::metadata(&path).unwrap();
        assert_eq!(written.created_ms, created_ms(&metadata));
        cleanup(&path);
    }

    fn fresh_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("noteva-{tag}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn temp_leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".noteva-tmp-"))
            .collect()
    }

    #[test]
    fn prepare_and_link_publishes_without_leftovers() {
        let dir = fresh_dir("newfile");
        let pending = prepare_new_file_temp(&dir, b"hello\nworld").unwrap();
        let temp_path = pending.path().to_path_buf();
        assert!(temp_path.exists());
        assert_eq!(temp_leftovers(&dir).len(), 1);

        let target = dir.join("note.md");
        assert!(matches!(
            publish_new_file_link(pending.path(), &target),
            Ok(CreateOutcome::Created)
        ));
        drop(pending);
        assert_eq!(fs::read(&target).unwrap(), b"hello\nworld");
        assert!(!temp_path.exists());
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn publish_reports_existing_target_and_reuses_temp_for_next_candidate() {
        let dir = fresh_dir("newfile-exists");
        let first = dir.join("周报.md");
        fs::write(&first, b"original bytes").unwrap();

        let pending = prepare_new_file_temp(&dir, b"new content").unwrap();
        assert!(matches!(
            publish_new_file_link(pending.path(), &first),
            Ok(CreateOutcome::AlreadyExists)
        ));
        // Existing file was never touched.
        assert_eq!(fs::read(&first).unwrap(), b"original bytes");

        // The same prepared temp file publishes under the next candidate name.
        let second = dir.join("周报 (2).md");
        assert!(matches!(
            publish_new_file_link(pending.path(), &second),
            Ok(CreateOutcome::Created)
        ));
        drop(pending);
        assert_eq!(fs::read(&first).unwrap(), b"original bytes");
        assert_eq!(fs::read(&second).unwrap(), b"new content");
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dropping_an_unpublished_temp_leaves_nothing_behind() {
        let dir = fresh_dir("newfile-drop");
        let pending = prepare_new_file_temp(&dir, b"scratch").unwrap();
        let temp_path = pending.path().to_path_buf();
        assert!(temp_path.exists());
        drop(pending);
        assert!(!temp_path.exists());
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_file_new_direct_creates_and_never_overwrites() {
        let dir = fresh_dir("newfile-direct");
        let target = dir.join("plan.md");
        assert!(matches!(
            create_file_new_direct(&target, b"line one\n"),
            Ok(CreateOutcome::Created)
        ));
        assert_eq!(fs::read(&target).unwrap(), b"line one\n");

        assert!(matches!(
            create_file_new_direct(&target, b"replacement"),
            Ok(CreateOutcome::AlreadyExists)
        ));
        assert_eq!(fs::read(&target).unwrap(), b"line one\n");
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_file_new_direct_write_failure_removes_created_file() {
        let dir = fresh_dir("newfile-direct-fail");
        let target = dir.join("broken.md");
        let err = create_file_new_direct_with(&target, |file| {
            file.write_all(b"partial")?;
            Err(std::io::Error::other("injected write failure"))
        })
        .unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert!(!target.exists());
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_temp_publish_creates_publication_and_replaces_existing_target() {
        let dir = fresh_dir("zip-publish-ok");
        let target = dir.join("notes.zip");
        fs::write(&target, b"old zip").unwrap();

        let value = write_zip_temp_publish(&target, |file| {
            file.write_all(b"new zip bytes")?;
            file.sync_all()?;
            Ok(42u32)
        })
        .unwrap();
        assert_eq!(value, 42);
        assert_eq!(fs::read(&target).unwrap(), b"new zip bytes");
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);

        // Creating the target for the first time also works.
        let dir = fresh_dir("zip-publish-new");
        let target = dir.join("fresh.zip");
        write_zip_temp_publish(&target, |file| {
            file.write_all(b"fresh")?;
            Ok(())
        })
        .unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"fresh");
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_temp_publish_closure_error_keeps_old_target_and_cleans_temp() {
        let dir = fresh_dir("zip-publish-write-fail");
        let target = dir.join("notes.zip");
        fs::write(&target, b"old zip").unwrap();

        let err = write_zip_temp_publish(&target, |file| -> Result<(), AppError> {
            file.write_all(b"partial")?;
            Err(AppError::Export("注入写入失败".into()))
        })
        .unwrap_err();
        assert!(matches!(err, AppError::Export(ref message) if message == "注入写入失败"));
        assert_eq!(fs::read(&target).unwrap(), b"old zip");
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_temp_publish_rename_failure_cleans_temp_and_reports_chinese_error() {
        let dir = fresh_dir("zip-publish-rename-fail");
        // Renaming a regular file onto an existing directory fails on every
        // supported platform, exercising the retry + cleanup path.
        let target = dir.join("blocked.zip");
        fs::create_dir(&target).unwrap();

        let err = write_zip_temp_publish(&target, |file| {
            file.write_all(b"zip body")?;
            Ok(())
        })
        .unwrap_err();
        match err {
            AppError::Export(message) => {
                assert!(message.contains("目标文件无法写入（可能被其他程序占用或只读）：blocked.zip"), "{message}");
            }
            other => panic!("expected Export error, got {other:?}"),
        }
        assert!(target.is_dir());
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);

        // Missing parent: the temporary file cannot be created at all.
        let dir = fresh_dir("zip-publish-no-parent");
        let target = dir.join("missing").join("out.zip");
        let err = write_zip_temp_publish(&target, |file| {
            file.write_all(b"zip body")?;
            Ok(())
        })
        .unwrap_err();
        assert!(matches!(err, AppError::Export(ref message) if message.contains("无法在目标位置创建文件")), "{err:?}");
        assert!(!target.exists());
        assert!(temp_leftovers(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
