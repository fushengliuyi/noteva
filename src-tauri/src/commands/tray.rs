//! Tray preference and close/quit handshake IPC commands (#37).

use std::sync::atomic::Ordering;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

use crate::error::AppError;
use crate::tray::{self, CloseAction, ConfirmOutcome, QuitSource, TraySettings, TraySettingsPatch};
use crate::AppState;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraySettingsView {
    pub enabled: bool,
    pub first_hint_shown: bool,
    pub tray_available: bool,
}

fn current_view(state: &AppState) -> TraySettingsView {
    TraySettingsView {
        enabled: state.tray_enabled.load(Ordering::Acquire),
        first_hint_shown: state.tray_first_hint_shown.load(Ordering::Acquire),
        tray_available: state.tray_available.load(Ordering::Acquire),
    }
}

#[tauri::command]
pub fn get_tray_settings(
    state: State<'_, AppState>,
) -> Result<TraySettingsView, AppError> {
    Ok(current_view(state.inner()))
}

#[tauri::command]
pub fn set_tray_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: TraySettingsPatch,
) -> Result<TraySettingsView, AppError> {
    let current = tray::current_settings(state.inner());
    let next: TraySettings = tray::apply_settings_patch(current, patch)
        .map_err(|_| AppError::TrayInvalidSettings)?;
    let json = tray::serialize_tray_settings(next);

    // Short locked scope; released before mirror/tray/event updates. A write
    // failure leaves the in-memory mirror and tray icon untouched.
    {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_tray_settings(&json)?;
    }

    state
        .tray_enabled
        .store(next.enabled, Ordering::Release);
    state
        .tray_first_hint_shown
        .store(next.first_hint_shown, Ordering::Release);
    if next.enabled != current.enabled {
        tray::apply_enabled(&app, state.inner(), next.enabled);
    }

    let view = TraySettingsView {
        enabled: next.enabled,
        first_hint_shown: next.first_hint_shown,
        tray_available: state.tray_available.load(Ordering::Acquire),
    };
    if let Err(err) = app.emit(tray::EVENT_TRAY_SETTINGS_CHANGED, &view) {
        eprintln!("[noteva-tray] failed to emit settings changed: {err}");
    }
    Ok(view)
}

#[tauri::command]
pub fn hide_window_to_tray(
    window: WebviewWindow,
    _state: State<'_, AppState>,
) -> Result<(), AppError> {
    let label = window.label();
    if !tray::is_primary_label(label) {
        return Err(AppError::InvalidPath(format!(
            "hide_window_to_tray requires a primary window: {label}"
        )));
    }
    #[cfg(target_os = "windows")]
    {
        window
            .hide()
            .map_err(|err| AppError::Io(std::io::Error::other(err.to_string())))?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err(AppError::Io(std::io::Error::other(
            "tray is only supported on Windows",
        )))
    }
}

#[tauri::command]
pub fn quit_app(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    tray::request_quit(&app, state.inner(), QuitSource::Shortcut);
    Ok(())
}

#[tauri::command]
pub fn take_pending_close_action(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<CloseAction>, AppError> {
    let label = window.label();
    if !tray::is_primary_label(label) {
        return Ok(None);
    }
    let mut pending = state
        .close_pending
        .lock()
        .map_err(|_| AppError::LockPoisoned)?;
    Ok(pending.take(label))
}

#[tauri::command]
pub fn close_flow_ready(state: State<'_, AppState>) -> Result<(), AppError> {
    state.frontend_ready.store(true, Ordering::Release);
    Ok(())
}

#[tauri::command]
pub fn begin_quit(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let mut session = state.quit.lock().map_err(|_| AppError::LockPoisoned)?;
    session.begin(window.label());
    Ok(())
}

#[tauri::command]
pub fn confirm_quit(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let outcome = {
        let mut session = state.quit.lock().map_err(|_| AppError::LockPoisoned)?;
        session.confirm(window.label())
    };
    if outcome == ConfirmOutcome::Finalize {
        tray::finalize_quit(&app, state.inner());
    }
    Ok(())
}

#[tauri::command]
pub fn finish_close_quit(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    if state.quit_done.load(Ordering::Acquire) {
        return Ok(());
    }
    tray::finalize_quit(&app, state.inner());
    Ok(())
}

#[tauri::command]
pub fn cancel_quit(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let cancelled = {
        let mut session = state.quit.lock().map_err(|_| AppError::LockPoisoned)?;
        session.cancel()
    };
    if cancelled {
        if let Err(err) = app.emit(tray::EVENT_QUIT_CANCELLED, ()) {
            eprintln!("[noteva-tray] failed to emit quit cancelled: {err}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tray::apply_settings_patch;

    #[test]
    fn rt10_tray_settings_patch_deserialization() {
        for valid in [
            r#"{"enabled":false}"#,
            r#"{"firstHintShown":true}"#,
            r#"{"enabled":true,"firstHintShown":false}"#,
        ] {
            assert!(
                serde_json::from_str::<TraySettingsPatch>(valid).is_ok(),
                "valid={valid:?}"
            );
        }
        let empty: TraySettingsPatch =
            serde_json::from_str("{}").expect("empty patch deserializes");
        assert_eq!(apply_settings_patch(TraySettings::default(), empty), Err(()));
        for invalid in [
            r#"{"unknown":true}"#,
            r#"{"enabled":"yes"}"#,
            r#"{"enabled":1}"#,
            r#"{"firstHintShown":"no"}"#,
        ] {
            assert!(
                serde_json::from_str::<TraySettingsPatch>(invalid).is_err(),
                "invalid={invalid:?}"
            );
        }
    }

    #[test]
    fn rt10_tray_settings_view_serializes_camel_case_keys() {
        let view = TraySettingsView {
            enabled: true,
            first_hint_shown: false,
            tray_available: true,
        };
        let json = serde_json::to_string(&view).expect("serialize view");
        assert_eq!(
            json,
            r#"{"enabled":true,"firstHintShown":false,"trayAvailable":true}"#
        );
        let value = serde_json::to_value(view).expect("view value");
        assert!(value.get("enabled").is_some());
        assert!(value.get("firstHintShown").is_some());
        assert!(value.get("trayAvailable").is_some());
        assert!(value.get("first_hint_shown").is_none());
        assert!(value.get("tray_available").is_none());
    }

    #[test]
    fn rt10_patch_merges_onto_current_settings() {
        let current = TraySettings {
            enabled: true,
            first_hint_shown: false,
        };
        let patch: TraySettingsPatch =
            serde_json::from_str(r#"{"enabled":false}"#).expect("valid patch");
        assert_eq!(
            apply_settings_patch(current, patch),
            Ok(TraySettings {
                enabled: false,
                first_hint_shown: false,
            })
        );
    }
}
