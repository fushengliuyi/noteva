use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use reqwest::header::{ACCEPT, AUTHORIZATION, USER_AGENT};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

use crate::error::AppError;
use crate::fs::atomic::{write_file_atomic, ExpectedWrites};
use crate::fs::tree::detect_supported_file_type;
use crate::security::resolve_new_within;
use crate::storage::db::{now_ms, AppDb, SyncBindingRecord, SyncFileStateRecord};
use crate::sync::merge::{three_way_merge, ThreeWayOutcome};
use crate::sync::secrets::{is_blocked_sensitive_path, scan_text_for_secrets, SecretFinding};

const KEYRING_SERVICE: &str = "dev.noteva.desktop";
const MAX_SYNC_FILE_BYTES: u64 = 10 * 1024 * 1024;
const SYNC_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "svg"];
const IGNORED_DIRS: &[&str] = &[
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
pub struct DeviceFlowStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepoSummary {
    pub id: i64,
    pub owner: String,
    pub name: String,
    pub full_name: String,
    pub private: bool,
    pub default_branch: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreviewReport {
    pub workspace_id: String,
    pub has_local_git_dir: bool,
    pub included_files: Vec<String>,
    pub total_bytes: u64,
    pub excluded_files: Vec<String>,
    pub secret_findings: Vec<SecretFinding>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictCopy {
    pub rel_path: String,
    pub conflict_copy_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncExecutionReport {
    pub pushed_count: usize,
    pub pulled_count: usize,
    pub merged_count: usize,
    pub deleted_local_count: usize,
    pub conflicts: Vec<SyncConflictCopy>,
    pub commit_sha: Option<String>,
    pub synced_at: i64,
}

pub fn store_github_token(account_login: &str, token: &str) -> Result<(), AppError> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, account_login)
        .map_err(|e| AppError::Keyring(e.to_string()))?;
    entry
        .set_password(token)
        .map_err(|e| AppError::Keyring(e.to_string()))
}

pub fn load_github_token(account_login: &str) -> Result<String, AppError> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, account_login)
        .map_err(|e| AppError::Keyring(e.to_string()))?;
    entry
        .get_password()
        .map_err(|e| AppError::Keyring(e.to_string()))
}

pub fn delete_github_token(account_login: &str) {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, account_login) {
        let _ = entry.delete_credential();
    }
}

pub fn has_local_git_dir(root: &Path) -> bool {
    root.join(".git").exists()
}

pub fn git_blob_sha1(bytes: &[u8]) -> String {
    let header = format!("blob {}\0", bytes.len());
    let mut hasher = Sha1::new();
    hasher.update(header.as_bytes());
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn is_syncable_file(path: &Path) -> bool {
    if detect_supported_file_type(path).is_some() {
        return true;
    }
    path.extension()
        .and_then(|s| s.to_str())
        .map(|ext| SYNC_IMAGE_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn collect_local_sync_files(
    root: &Path,
    extra_ignores: &[String],
) -> Result<(HashMap<String, PathBuf>, Vec<String>, Vec<SecretFinding>, u64), AppError> {
    let canon_root = fs::canonicalize(root)?;
    let mut included = HashMap::new();
    let mut excluded = Vec::new();
    let mut findings = Vec::new();
    let mut total_bytes = 0u64;
    let mut visited = HashSet::new();
    visited.insert(canon_root.clone());

    fn walk(
        root: &Path,
        dir: &Path,
        extra_ignores: &[String],
        visited: &mut HashSet<PathBuf>,
        included: &mut HashMap<String, PathBuf>,
        excluded: &mut Vec<String>,
        findings: &mut Vec<SecretFinding>,
        total_bytes: &mut u64,
        depth: usize,
    ) -> Result<(), AppError> {
        if depth > 16 {
            return Ok(());
        }
        for entry_res in fs::read_dir(dir)? {
            let Ok(entry) = entry_res else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(".noteva-tmp-") {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            let rel_path = path
                .strip_prefix(root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| name.clone());

            if meta.is_dir() {
                if IGNORED_DIRS.contains(&name.as_str()) {
                    excluded.push(format!("{rel_path}/"));
                    continue;
                }
                if let Ok(canon) = fs::canonicalize(&path) {
                    if !visited.insert(canon) {
                        continue;
                    }
                }
                walk(
                    root,
                    &path,
                    extra_ignores,
                    visited,
                    included,
                    excluded,
                    findings,
                    total_bytes,
                    depth + 1,
                )?;
            } else if meta.is_file() {
                let user_ignored = extra_ignores
                    .iter()
                    .any(|rule| !rule.is_empty() && rel_path.contains(rule));
                if user_ignored
                    || is_blocked_sensitive_path(&rel_path)
                    || !is_syncable_file(&path)
                    || meta.len() > MAX_SYNC_FILE_BYTES
                {
                    excluded.push(rel_path);
                    continue;
                }
                if detect_supported_file_type(&path).is_some() {
                    if let Ok(text) = fs::read_to_string(&path) {
                        findings.extend(scan_text_for_secrets(&rel_path, &text));
                    }
                }
                *total_bytes += meta.len();
                included.insert(rel_path, path);
            }
        }
        Ok(())
    }

    walk(
        &canon_root,
        &canon_root,
        extra_ignores,
        &mut visited,
        &mut included,
        &mut excluded,
        &mut findings,
        &mut total_bytes,
        0,
    )?;

    Ok((included, excluded, findings, total_bytes))
}

pub fn build_sync_preview(
    workspace_id: &str,
    root: &Path,
    extra_ignores: &[String],
) -> Result<SyncPreviewReport, AppError> {
    let (included, excluded, secret_findings, total_bytes) =
        collect_local_sync_files(root, extra_ignores)?;
    let mut included_files: Vec<String> = included.keys().cloned().collect();
    included_files.sort();

    Ok(SyncPreviewReport {
        workspace_id: workspace_id.to_string(),
        has_local_git_dir: has_local_git_dir(root),
        included_files,
        total_bytes,
        excluded_files: excluded,
        secret_findings,
    })
}

fn api_client() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .user_agent("Noteva-Desktop/0.1")
        .build()
        .map_err(|e| AppError::Sync(e.to_string()))
}

pub async fn start_device_flow(client_id: &str) -> Result<DeviceFlowStart, AppError> {
    #[derive(Deserialize)]
    struct RawDeviceResp {
        device_code: String,
        user_code: String,
        verification_uri: String,
        expires_in: u64,
        interval: u64,
    }
    let client = api_client()?;
    let resp = client
        .post("https://github.com/login/device/code")
        .header(ACCEPT, "application/json")
        .form(&[("client_id", client_id), ("scope", "repo")])
        .send()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(AppError::Sync(format!(
            "Device flow init failed: HTTP {}",
            resp.status()
        )));
    }
    let data: RawDeviceResp = resp.json().await.map_err(|e| AppError::Sync(e.to_string()))?;
    Ok(DeviceFlowStart {
        device_code: data.device_code,
        user_code: data.user_code,
        verification_uri: data.verification_uri,
        expires_in: data.expires_in,
        interval: data.interval,
    })
}

pub async fn poll_device_flow_once(
    client_id: &str,
    device_code: &str,
) -> Result<Option<String>, AppError> {
    #[derive(Deserialize)]
    struct TokenResp {
        access_token: Option<String>,
        error: Option<String>,
    }
    let client = api_client()?;
    let resp = client
        .post("https://github.com/login/oauth/access_token")
        .header(ACCEPT, "application/json")
        .form(&[
            ("client_id", client_id),
            ("device_code", device_code),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ])
        .send()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;
    let body: TokenResp = resp.json().await.map_err(|e| AppError::Sync(e.to_string()))?;
    if let Some(token) = body.access_token {
        return Ok(Some(token));
    }
    match body.error.as_deref() {
        Some("authorization_pending") | Some("slow_down") => Ok(None),
        Some(other) => Err(AppError::Sync(format!("GitHub OAuth error: {other}"))),
        None => Ok(None),
    }
}

pub async fn fetch_authenticated_user(token: &str) -> Result<String, AppError> {
    #[derive(Deserialize)]
    struct UserResp {
        login: String,
    }
    let client = api_client()?;
    let resp = client
        .get("https://api.github.com/user")
        .header(ACCEPT, "application/vnd.github+json")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .header(USER_AGENT, "Noteva-Desktop/0.1")
        .send()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(AppError::Sync(format!(
            "Token authentication failed: HTTP {}",
            resp.status()
        )));
    }
    let user: UserResp = resp.json().await.map_err(|e| AppError::Sync(e.to_string()))?;
    Ok(user.login)
}

pub async fn list_accessible_repos(token: &str) -> Result<Vec<GithubRepoSummary>, AppError> {
    #[derive(Deserialize)]
    struct RawOwner {
        login: String,
    }
    #[derive(Deserialize)]
    struct RawRepo {
        id: i64,
        name: String,
        full_name: String,
        private: bool,
        default_branch: String,
        owner: RawOwner,
    }
    let client = api_client()?;
    let resp = client
        .get("https://api.github.com/user/repos?per_page=50&sort=updated&affiliation=owner,collaborator")
        .header(ACCEPT, "application/vnd.github+json")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(AppError::Sync(format!(
            "List repositories failed: HTTP {}",
            resp.status()
        )));
    }
    let repos: Vec<RawRepo> = resp.json().await.map_err(|e| AppError::Sync(e.to_string()))?;
    Ok(repos
        .into_iter()
        .map(|r| GithubRepoSummary {
            id: r.id,
            owner: r.owner.login,
            name: r.name,
            full_name: r.full_name,
            private: r.private,
            default_branch: r.default_branch,
        })
        .collect())
}

fn make_conflict_copy_path(rel_path: &str) -> String {
    let ts = now_ms() / 1000;
    match rel_path.rsplit_once('.') {
        Some((stem, ext)) => format!("{stem}.conflict-{ts}.{ext}"),
        None => format!("{rel_path}.conflict-{ts}"),
    }
}

pub async fn execute_incremental_sync(
    db: &AppDb,
    binding: &SyncBindingRecord,
    root: &Path,
    root_path: &str,
    expected_writes: &ExpectedWrites,
) -> Result<SyncExecutionReport, AppError> {
    let token = load_github_token(&binding.account_login)?;
    let extra_ignores: Vec<String> =
        serde_json::from_str(&binding.ignore_rules_json).unwrap_or_default();
    let (local_files, _excluded, secret_findings, _total_bytes) =
        collect_local_sync_files(root, &extra_ignores)?;

    if !secret_findings.is_empty() {
        let first = &secret_findings[0];
        return Err(AppError::Sync(format!(
            "检测到疑似敏感凭证（{} 第 {} 行：{}），已中止上传以保护隐私。",
            first.rel_path, first.line, first.rule
        )));
    }

    let client = api_client()?;
    let base_url = format!(
        "https://api.github.com/repos/{}/{}",
        binding.repo_owner, binding.repo_name
    );

    #[derive(Deserialize)]
    struct RefObj {
        sha: String,
    }
    #[derive(Deserialize)]
    struct RefResp {
        object: RefObj,
    }
    #[derive(Deserialize)]
    struct TreeEntry {
        path: String,
        #[serde(rename = "type")]
        entry_type: String,
        sha: String,
    }
    #[derive(Deserialize)]
    struct TreeResp {
        sha: String,
        tree: Vec<TreeEntry>,
    }
    #[derive(Deserialize)]
    struct CreatedSha {
        sha: String,
    }

    // 1. Fetch remote branch head & recursive tree.
    let ref_resp = client
        .get(format!("{base_url}/git/refs/heads/{}", binding.branch))
        .header(ACCEPT, "application/vnd.github+json")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;
    if !ref_resp.status().is_success() {
        return Err(AppError::Sync(format!(
            "无法读取远端分支 {} (HTTP {})",
            binding.branch,
            ref_resp.status()
        )));
    }
    let head_commit_sha = ref_resp
        .json::<RefResp>()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?
        .object
        .sha;

    let tree_resp = client
        .get(format!("{base_url}/git/trees/{head_commit_sha}?recursive=1"))
        .header(ACCEPT, "application/vnd.github+json")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;
    if !tree_resp.status().is_success() {
        return Err(AppError::Sync(format!(
            "无法读取远端文件树 (HTTP {})",
            tree_resp.status()
        )));
    }
    let remote_tree: TreeResp = tree_resp
        .json()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;

    let prefix = if binding.sub_path.trim().is_empty() {
        String::new()
    } else {
        format!("{}/", binding.sub_path.trim().trim_matches('/'))
    };

    let mut remote_blobs: HashMap<String, String> = HashMap::new();
    for entry in remote_tree.tree {
        if entry.entry_type != "blob" {
            continue;
        }
        if !prefix.is_empty() {
            if let Some(stripped) = entry.path.strip_prefix(&prefix) {
                remote_blobs.insert(stripped.to_string(), entry.sha);
            }
        } else {
            remote_blobs.insert(entry.path, entry.sha);
        }
    }

    let base_states: HashMap<String, SyncFileStateRecord> = db
        .list_sync_file_states(&binding.workspace_id)?
        .into_iter()
        .filter(|s| s.root_path == root_path || s.root_path.is_empty())
        .map(|s| (s.rel_path.clone(), s))
        .collect();

    let mut all_paths: HashSet<String> = HashSet::new();
    all_paths.extend(local_files.keys().cloned());
    all_paths.extend(remote_blobs.keys().cloned());
    all_paths.extend(base_states.keys().cloned());

    let mut to_upload: Vec<(String, Vec<u8>)> = Vec::new();
    let mut to_delete_remote: Vec<String> = Vec::new();
    let mut pulled_count = 0usize;
    let mut merged_count = 0usize;
    let mut deleted_local_count = 0usize;
    let mut conflicts: Vec<SyncConflictCopy> = Vec::new();

    for rel_path in all_paths {
        let local_bytes = match local_files.get(&rel_path) {
            Some(p) => Some(fs::read(p)?),
            None => None,
        };
        let local_git_sha = local_bytes.as_deref().map(git_blob_sha1);
        let remote_sha = remote_blobs.get(&rel_path).cloned();
        let base_state = base_states.get(&rel_path);
        let base_git_sha = base_state.map(|s| s.remote_git_sha.clone());

        let local_changed = local_git_sha != base_git_sha;
        let remote_changed = remote_sha != base_git_sha;

        if !local_changed && !remote_changed {
            continue;
        }

        match (local_bytes, remote_sha) {
            // Local exists, remote unchanged -> upload.
            (Some(bytes), _) if local_changed && !remote_changed => {
                to_upload.push((rel_path, bytes));
            }
            // Local deleted, remote unchanged -> delete remotely.
            (None, Some(_)) if local_changed && !remote_changed => {
                to_delete_remote.push(rel_path);
            }
            // Remote exists, local unchanged -> pull cleanly.
            (local_opt, Some(r_sha)) if !local_changed && remote_changed => {
                let r_bytes = fetch_remote_blob(&client, &base_url, &token, &r_sha).await?;
                if let Some(old_bytes) = local_opt {
                    let old_text = String::from_utf8_lossy(&old_bytes);
                    let _ = db.create_snapshot(
                        &binding.workspace_id,
                        root_path,
                        &rel_path,
                        &old_text,
                        "utf-8",
                        "pre_sync",
                        None,
                        false,
                    );
                }
                let target = resolve_new_within(root, &rel_path)?;
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                if detect_supported_file_type(&target).is_some() {
                    let r_text = String::from_utf8_lossy(&r_bytes);
                    write_file_atomic(
                        &target,
                        &r_text,
                        "lf",
                        "utf-8",
                        None,
                        Some(expected_writes),
                    )?;
                } else {
                    fs::write(&target, &r_bytes)?;
                }
                let base_blob_sha = db.store_blob(&r_bytes, "utf-8")?;
                db.upsert_sync_file_state(&SyncFileStateRecord {
                    workspace_id: binding.workspace_id.clone(),
                    root_path: root_path.to_string(),
                    rel_path,
                    base_blob_sha256: Some(base_blob_sha),
                    remote_git_sha: r_sha,
                    local_mtime_ms: now_ms(),
                    local_size: r_bytes.len() as i64,
                    sync_status: "synced".to_string(),
                })?;
                pulled_count += 1;
            }
            // Remote deleted, local unchanged -> snapshot then move local to OS trash.
            (Some(old_bytes), None) if !local_changed && remote_changed => {
                let old_text = String::from_utf8_lossy(&old_bytes);
                let _ = db.create_snapshot(
                    &binding.workspace_id,
                    root_path,
                    &rel_path,
                    &old_text,
                    "utf-8",
                    "pre_sync",
                    Some("远端删除前备份"),
                    false,
                );
                if let Some(local_path) = local_files.get(&rel_path) {
                    let _ = trash::delete(local_path);
                }
                db.delete_sync_file_state(&binding.workspace_id, root_path, &rel_path)?;
                deleted_local_count += 1;
            }
            // Both sides changed -> preserve local on delete-vs-modify, or run 3-way merge.
            (Some(l_bytes), None) => {
                to_upload.push((rel_path, l_bytes));
            }
            (None, Some(r_sha)) => {
                let r_bytes = fetch_remote_blob(&client, &base_url, &token, &r_sha).await?;
                let target = resolve_new_within(root, &rel_path)?;
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::write(&target, &r_bytes)?;
                pulled_count += 1;
            }
            (Some(l_bytes), Some(r_sha)) => {
                if local_git_sha.as_deref() == Some(r_sha.as_str()) {
                    continue;
                }
                let r_bytes = fetch_remote_blob(&client, &base_url, &token, &r_sha).await?;
                let is_text = detect_supported_file_type(Path::new(&rel_path)).is_some();
                let base_text = base_state
                    .and_then(|s| s.base_blob_sha256.as_deref())
                    .and_then(|sha| db.read_blob_bytes(sha).ok())
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default();

                if is_text {
                    let l_text = String::from_utf8_lossy(&l_bytes);
                    let r_text = String::from_utf8_lossy(&r_bytes);
                    let _ = db.create_snapshot(
                        &binding.workspace_id,
                        root_path,
                        &rel_path,
                        &l_text,
                        "utf-8",
                        "pre_sync",
                        Some("合并前本地快照"),
                        false,
                    );
                    match three_way_merge(&base_text, &l_text, &r_text) {
                        ThreeWayOutcome::Merged(merged) => {
                            let target = resolve_new_within(root, &rel_path)?;
                            write_file_atomic(
                                &target,
                                &merged,
                                "lf",
                                "utf-8",
                                None,
                                Some(expected_writes),
                            )?;
                            to_upload.push((rel_path, merged.into_bytes()));
                            merged_count += 1;
                        }
                        ThreeWayOutcome::Conflict => {
                            let conflict_rel = make_conflict_copy_path(&rel_path);
                            let conflict_target = resolve_new_within(root, &conflict_rel)?;
                            if let Some(parent) = conflict_target.parent() {
                                fs::create_dir_all(parent)?;
                            }
                            write_file_atomic(
                                &conflict_target,
                                &r_text,
                                "lf",
                                "utf-8",
                                None,
                                Some(expected_writes),
                            )?;
                            conflicts.push(SyncConflictCopy {
                                rel_path,
                                conflict_copy_path: conflict_rel,
                            });
                        }
                    }
                } else {
                    let conflict_rel = make_conflict_copy_path(&rel_path);
                    let conflict_target = resolve_new_within(root, &conflict_rel)?;
                    fs::write(&conflict_target, &r_bytes)?;
                    conflicts.push(SyncConflictCopy {
                        rel_path,
                        conflict_copy_path: conflict_rel,
                    });
                }
            }
            (None, None) => {
                db.delete_sync_file_state(&binding.workspace_id, root_path, &rel_path)?;
            }
        }
    }

    // 2. Push batched atomic commit if there are uploads or remote deletions.
    let pushed_count = to_upload.len();
    let mut new_commit_sha: Option<String> = None;
    let mut new_tree_sha = remote_tree.sha.clone();

    if !to_upload.is_empty() || !to_delete_remote.is_empty() {
        let mut tree_items: Vec<serde_json::Value> = Vec::new();
        let mut uploaded_records: Vec<(String, String, Vec<u8>)> = Vec::new();

        for (rel_path, bytes) in to_upload {
            let blob_res = client
                .post(format!("{base_url}/git/blobs"))
                .header(ACCEPT, "application/vnd.github+json")
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .json(&serde_json::json!({
                    "content": BASE64.encode(&bytes),
                    "encoding": "base64"
                }))
                .send()
                .await
                .map_err(|e| AppError::Sync(e.to_string()))?;
            if !blob_res.status().is_success() {
                return Err(AppError::Sync(format!(
                    "上传文件 {} 失败 (HTTP {})",
                    rel_path,
                    blob_res.status()
                )));
            }
            let blob_sha = blob_res
                .json::<CreatedSha>()
                .await
                .map_err(|e| AppError::Sync(e.to_string()))?
                .sha;
            let full_remote_path = format!("{prefix}{rel_path}");
            tree_items.push(serde_json::json!({
                "path": full_remote_path,
                "mode": "100644",
                "type": "blob",
                "sha": blob_sha
            }));
            uploaded_records.push((rel_path, blob_sha, bytes));
        }

        for rel_path in &to_delete_remote {
            let full_remote_path = format!("{prefix}{rel_path}");
            tree_items.push(serde_json::json!({
                "path": full_remote_path,
                "mode": "100644",
                "type": "blob",
                "sha": serde_json::Value::Null
            }));
        }

        let create_tree_res = client
            .post(format!("{base_url}/git/trees"))
            .header(ACCEPT, "application/vnd.github+json")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .json(&serde_json::json!({
                "base_tree": remote_tree.sha,
                "tree": tree_items
            }))
            .send()
            .await
            .map_err(|e| AppError::Sync(e.to_string()))?;
        if !create_tree_res.status().is_success() {
            return Err(AppError::Sync(format!(
                "创建远端树失败 (HTTP {})",
                create_tree_res.status()
            )));
        }
        new_tree_sha = create_tree_res
            .json::<CreatedSha>()
            .await
            .map_err(|e| AppError::Sync(e.to_string()))?
            .sha;

        let commit_msg = format!(
            "Noteva sync: {} updated, {} removed",
            uploaded_records.len(),
            to_delete_remote.len()
        );
        let commit_res = client
            .post(format!("{base_url}/git/commits"))
            .header(ACCEPT, "application/vnd.github+json")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .json(&serde_json::json!({
                "message": commit_msg,
                "tree": new_tree_sha,
                "parents": [head_commit_sha]
            }))
            .send()
            .await
            .map_err(|e| AppError::Sync(e.to_string()))?;
        if !commit_res.status().is_success() {
            return Err(AppError::Sync(format!(
                "创建远端提交失败 (HTTP {})",
                commit_res.status()
            )));
        }
        let created_commit_sha = commit_res
            .json::<CreatedSha>()
            .await
            .map_err(|e| AppError::Sync(e.to_string()))?
            .sha;

        let ref_patch = client
            .patch(format!("{base_url}/git/refs/heads/{}", binding.branch))
            .header(ACCEPT, "application/vnd.github+json")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .json(&serde_json::json!({
                "sha": created_commit_sha,
                "force": false
            }))
            .send()
            .await
            .map_err(|e| AppError::Sync(e.to_string()))?;
        if !ref_patch.status().is_success() {
            return Err(AppError::Sync(format!(
                "推送分支指针失败（远端可能已被其他设备更新，请重试同步）HTTP {}",
                ref_patch.status()
            )));
        }

        for (rel_path, blob_sha, bytes) in uploaded_records {
            let base_blob_sha = db.store_blob(&bytes, "utf-8")?;
            db.upsert_sync_file_state(&SyncFileStateRecord {
                workspace_id: binding.workspace_id.clone(),
                root_path: root_path.to_string(),
                rel_path,
                base_blob_sha256: Some(base_blob_sha),
                remote_git_sha: blob_sha,
                local_mtime_ms: now_ms(),
                local_size: bytes.len() as i64,
                sync_status: "synced".to_string(),
            })?;
        }
        for rel_path in to_delete_remote {
            db.delete_sync_file_state(&binding.workspace_id, root_path, &rel_path)?;
        }
        new_commit_sha = Some(created_commit_sha);
    }

    let synced_at = now_ms();
    let mut updated_binding = binding.clone();
    updated_binding.last_commit_sha = new_commit_sha.clone().or(Some(head_commit_sha));
    updated_binding.last_tree_sha = Some(new_tree_sha);
    updated_binding.last_synced_at = Some(synced_at);
    db.save_sync_binding(&updated_binding)?;

    Ok(SyncExecutionReport {
        pushed_count,
        pulled_count,
        merged_count,
        deleted_local_count,
        conflicts,
        commit_sha: new_commit_sha,
        synced_at,
    })
}

async fn fetch_remote_blob(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
    blob_sha: &str,
) -> Result<Vec<u8>, AppError> {
    #[derive(Deserialize)]
    struct BlobResp {
        content: String,
    }
    let resp = client
        .get(format!("{base_url}/git/blobs/{blob_sha}"))
        .header(ACCEPT, "application/vnd.github+json")
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(AppError::Sync(format!(
            "拉取远端对象失败 (HTTP {})",
            resp.status()
        )));
    }
    let raw = resp
        .json::<BlobResp>()
        .await
        .map_err(|e| AppError::Sync(e.to_string()))?;
    let cleaned = raw.content.replace('\n', "");
    BASE64
        .decode(cleaned)
        .map_err(|e| AppError::Sync(format!("Decode remote blob failed: {e}")))
}
