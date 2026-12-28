pub mod comments;
pub mod export_zip;
pub mod import;
pub mod keybindings;
pub mod overview;
pub mod paths;
pub mod picker;
pub mod quick_note;
pub mod session;
pub mod settings;
pub mod templates;
pub mod themes;
pub mod trash;
pub mod tray;
pub mod window;

use crate::error::AppError;

/// Run blocking filesystem/database work off Tauri's async runtime threads so
/// large reads, writes, and slow OS calls cannot stall the UI event loop.
pub(crate) async fn run_blocking<T, F>(work: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| AppError::Io(std::io::Error::other(err.to_string())))?
}
