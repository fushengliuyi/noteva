use std::path::PathBuf;

use tauri::State;

use crate::commands::workspace::primary_workspace_root;
use crate::error::AppError;
use crate::storage::db::SyncBindingRecord;
use crate::sync::github::{
    build_sync_preview, delete_github_token, execute_incremental_sync, fetch_authenticated_user,
    has_local_git_dir, list_accessible_repos, poll_device_flow_once, start_device_flow,
    store_github_token, DeviceFlowStart, GithubRepoSummary, SyncExecutionReport, SyncPreviewReport,
};
use crate::AppState;

#[tauri::command]
pub fn get_sync_binding(
    workspace_id: String,
    state: State<'_, AppState>,
) -> Result<Option<SyncBindingRecord>, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.get_sync_binding(&workspace_id)
}

#[tauri::command]
pub fn check_local_git_repo(
    workspace_id: String,
    state: State<'_, AppState>,
) -> Result<bool, AppError> {
    let root = primary_workspace_root(&state, &workspace_id)?;
    Ok(has_local_git_dir(&PathBuf::from(root)))
}

#[tauri::command]
pub async fn github_start_device_flow(client_id: String) -> Result<DeviceFlowStart, AppError> {
    start_device_flow(&client_id).await
}

#[tauri::command]
pub async fn github_poll_device_flow(
    client_id: String,
    device_code: String,
) -> Result<Option<String>, AppError> {
    let Some(token) = poll_device_flow_once(&client_id, &device_code).await? else {
        return Ok(None);
    };
    let login = fetch_authenticated_user(&token).await?;
    store_github_token(&login, &token)?;
    Ok(Some(login))
}

#[tauri::command]
pub async fn github_connect_with_pat(
    token: String,
) -> Result<(String, Vec<GithubRepoSummary>), AppError> {
    let login = fetch_authenticated_user(&token).await?;
    let repos = list_accessible_repos(&token).await?;
    store_github_token(&login, &token)?;
    Ok((login, repos))
}

#[tauri::command]
pub async fn github_list_repos(account_login: String) -> Result<Vec<GithubRepoSummary>, AppError> {
    let token = crate::sync::github::load_github_token(&account_login)?;
    list_accessible_repos(&token).await
}

#[tauri::command]
pub fn preview_github_sync(
    workspace_id: String,
    ignore_rules: Vec<String>,
    state: State<'_, AppState>,
) -> Result<SyncPreviewReport, AppError> {
    let root = PathBuf::from(primary_workspace_root(&state, &workspace_id)?);
    build_sync_preview(&workspace_id, &root, &ignore_rules)
}

#[tauri::command]
pub fn bind_github_sync(
    workspace_id: String,
    account_login: String,
    repo_owner: String,
    repo_name: String,
    repo_id: i64,
    branch: String,
    sub_path: String,
    auto_sync_enabled: bool,
    ignore_rules: Vec<String>,
    state: State<'_, AppState>,
) -> Result<SyncBindingRecord, AppError> {
    let record = SyncBindingRecord {
        workspace_id,
        provider: "github".to_string(),
        account_login,
        repo_owner,
        repo_name,
        repo_id,
        branch,
        sub_path,
        last_commit_sha: None,
        last_tree_sha: None,
        auto_sync_enabled,
        ignore_rules_json: serde_json::to_string(&ignore_rules).unwrap_or_else(|_| "[]".into()),
        last_synced_at: None,
    };
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.save_sync_binding(&record)?;
    Ok(record)
}

#[tauri::command]
pub fn disconnect_github_sync(
    workspace_id: String,
    revoke_credentials: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    if revoke_credentials.unwrap_or(false) {
        if let Ok(Some(binding)) = db.get_sync_binding(&workspace_id) {
            delete_github_token(&binding.account_login);
        }
    }
    db.delete_sync_binding(&workspace_id)
}

#[tauri::command]
pub async fn run_github_sync(
    workspace_id: String,
    state: State<'_, AppState>,
) -> Result<SyncExecutionReport, AppError> {
    let root_path = primary_workspace_root(&state, &workspace_id)?;
    let (binding, root, app_data_dir, expected_writes) = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        let binding = db
            .get_sync_binding(&workspace_id)?
            .ok_or_else(|| AppError::Sync("当前目录尚未绑定 GitHub 私有仓库".into()))?;
        (
            binding,
            PathBuf::from(&root_path),
            state.app_data_dir.clone(),
            state.expected_writes.clone(),
        )
    };

    // Open a short-lived WAL SQLite connection for the async sync task so the shared mutex is never held across await.
    let sync_db = crate::storage::db::AppDb::open(&app_data_dir)?;
    execute_incremental_sync(&sync_db, &binding, &root, &root_path, &expected_writes).await
}
