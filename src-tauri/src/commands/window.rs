use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

use crate::error::AppError;

#[tauri::command]
pub fn open_new_window(app: AppHandle) -> Result<(), AppError> {
    let label = format!("noteva-{}", &Uuid::new_v4().to_string()[..8]);
    WebviewWindowBuilder::new(&app, label, WebviewUrl::App("index.html".into()))
        .title("Noteva")
        .inner_size(1280.0, 840.0)
        .min_inner_size(900.0, 600.0)
        .build()
        .map_err(|e| AppError::InvalidPath(format!("Open window failed: {e}")))?;
    Ok(())
}
