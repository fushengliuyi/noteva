use tauri::{AppHandle, Emitter, State, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

use crate::error::AppError;
use crate::window_show::{self, OpenPresentation};
use crate::AppState;

pub const EVENT_OPEN_PRESENTATION_CHANGED: &str = "app:open-presentation-changed";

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

/// Current quiet-open presentation from the lock-free in-memory mirror, which
/// is seeded from AppData during setup.
#[tauri::command]
pub fn get_open_presentation(
    state: State<'_, AppState>,
) -> Result<OpenPresentation, AppError> {
    Ok(window_show::current_presentation(state.inner()))
}

/// Persist and broadcast a new quiet-open presentation. Only the next
/// second-instance file open is affected; existing windows are not moved.
#[tauri::command]
pub fn set_open_presentation(
    app: AppHandle,
    state: State<'_, AppState>,
    value: OpenPresentation,
) -> Result<OpenPresentation, AppError> {
    let json = serde_json::to_string(&value)
        .map_err(|err| AppError::Io(std::io::Error::other(err.to_string())))?;

    // Short locked scope; the guard is released before the mirror update and
    // event emission. A database write failure leaves the mirror untouched.
    {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_open_presentation(&json)?;
    }

    window_show::store_current_presentation(state.inner(), value);
    let _ = app.emit(EVENT_OPEN_PRESENTATION_CHANGED, &value);
    Ok(value)
}
