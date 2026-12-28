//! System tray runtime and close/quit handshake (#37).
//!
//! The pure decision layer at the top of this module never touches Tauri,
//! Win32, or the database, so all state-machine and parsing rules can be
//! tested independently with `cargo test`. Platform tray calls live behind
//! `#[cfg(target_os = "windows")]` / `#[cfg(not(target_os = "windows"))]`
//! helpers. The close/quit state machine is shared by every platform.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::storage::db::AppDb;
use crate::AppState;

pub const TRAY_ID: &str = "noteva-tray";
pub const TRAY_TOOLTIP: &str = "Noteva";

pub const MENU_OPEN_ID: &str = "tray-open";
pub const MENU_NEW_DOCUMENT_ID: &str = "tray-new-document";
pub const MENU_QUIT_ID: &str = "tray-quit";

pub const MENU_OPEN_TEXT: &str = "打开 Noteva";
pub const MENU_NEW_DOCUMENT_TEXT: &str = "新建文档";
pub const MENU_QUIT_TEXT: &str = "退出 Noteva";

pub const EVENT_TRAY_SETTINGS_CHANGED: &str = "app:tray-settings-changed";
pub const EVENT_TRAY_NEW_DOCUMENT: &str = "app:tray-new-document";
pub const EVENT_QUIT_REQUESTED: &str = "app:quit-requested";
pub const EVENT_QUIT_CANCELLED: &str = "app:quit-cancelled";

pub const QUIT_WATCHDOG_MS: u64 = 900;

/// In-memory tray preferences.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TraySettings {
    pub enabled: bool,
    pub first_hint_shown: bool,
}

impl Default for TraySettings {
    fn default() -> Self {
        Self {
            enabled: true,
            first_hint_shown: false,
        }
    }
}

/// Persisted JSON shape for `tray.settings`; field order is part of the
/// normalized write format.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraySettingsFile {
    pub v: u8,
    pub enabled: bool,
    pub first_hint_shown: bool,
}

/// Partial update for `set_tray_settings`; unknown or non-boolean fields are
/// rejected during deserialization.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TraySettingsPatch {
    pub enabled: Option<bool>,
    pub first_hint_shown: Option<bool>,
}

/// Parse the raw persisted JSON. Missing values use defaults; malformed JSON,
/// non-object roots, or wrong field types fall back to the whole default.
pub fn parse_tray_settings(raw: Option<&str>) -> TraySettings {
    let Some(raw) = raw else {
        return TraySettings::default();
    };
    let value: serde_json::Value = match serde_json::from_str(raw) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("[noteva-tray] invalid tray settings JSON; using defaults: {err}");
            return TraySettings::default();
        }
    };
    let Some(object) = value.as_object() else {
        eprintln!("[noteva-tray] tray settings must be a JSON object; using defaults");
        return TraySettings::default();
    };
    let enabled = match object.get("enabled") {
        None => true,
        Some(serde_json::Value::Bool(flag)) => *flag,
        Some(other) => {
            eprintln!(
                "[noteva-tray] tray settings field `enabled` must be boolean (got {other}); using defaults"
            );
            return TraySettings::default();
        }
    };
    let first_hint_shown = match object.get("firstHintShown") {
        None => false,
        Some(serde_json::Value::Bool(flag)) => *flag,
        Some(other) => {
            eprintln!(
                "[noteva-tray] tray settings field `firstHintShown` must be boolean (got {other}); using defaults"
            );
            return TraySettings::default();
        }
    };
    TraySettings {
        enabled,
        first_hint_shown,
    }
}

/// Serialize in the normalized `{"v":1,...}` format.
pub fn serialize_tray_settings(settings: TraySettings) -> String {
    let file = TraySettingsFile {
        v: 1,
        enabled: settings.enabled,
        first_hint_shown: settings.first_hint_shown,
    };
    match serde_json::to_string(&file) {
        Ok(json) => json,
        Err(err) => {
            eprintln!("[noteva-tray] failed to serialize tray settings: {err}");
            r#"{"v":1,"enabled":true,"firstHintShown":false}"#.to_owned()
        }
    }
}

/// Merge a partial update onto the current settings. An empty patch is
/// rejected.
pub fn apply_settings_patch(
    current: TraySettings,
    patch: TraySettingsPatch,
) -> Result<TraySettings, ()> {
    if patch.enabled.is_none() && patch.first_hint_shown.is_none() {
        return Err(());
    }
    Ok(TraySettings {
        enabled: patch.enabled.unwrap_or(current.enabled),
        first_hint_shown: patch
            .first_hint_shown
            .unwrap_or(current.first_hint_shown),
    })
}

/// Action the frontend should take after a main window receives
/// `CloseRequested`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloseAction {
    CloseWindow,
    HideToTray,
    Quit,
    Ignore,
}

pub fn decide_close_action(
    quit_pending: bool,
    other_primary: bool,
    tray_active: bool,
) -> CloseAction {
    if quit_pending {
        CloseAction::Ignore
    } else if other_primary {
        CloseAction::CloseWindow
    } else if tray_active {
        CloseAction::HideToTray
    } else {
        CloseAction::Quit
    }
}

pub fn is_primary_label(label: &str) -> bool {
    label == "main" || label.starts_with("noteva-")
}

pub fn has_other_primary<'a>(
    mut labels: impl Iterator<Item = &'a str>,
    label: &str,
) -> bool {
    labels.any(|other| other != label && is_primary_label(other))
}

/// Deterministic tray target: prefer `main`, otherwise the lexicographically
/// smallest `noteva-*` primary window.
pub fn select_primary_target(labels: &[String]) -> Option<String> {
    if labels.iter().any(|label| label == "main") {
        return Some("main".to_owned());
    }
    labels
        .iter()
        .filter(|label| is_primary_label(label))
        .min()
        .cloned()
}

#[derive(Debug, PartialEq, Eq)]
pub enum QuitStart {
    Ignored,
    Pending(u64),
    FinalizeNow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfirmOutcome {
    Ignored,
    Waiting,
    Finalize,
}

/// Broadcast quit handshake state. All mutations are short and lock-scoped.
#[derive(Debug, Default)]
pub struct QuitSession {
    generation: u64,
    pending: bool,
    expected: HashSet<String>,
    ready: HashSet<String>,
    acked: HashSet<String>,
}

impl QuitSession {
    pub fn start_request(&mut self, expected: HashSet<String>) -> QuitStart {
        if self.pending {
            return QuitStart::Ignored;
        }
        self.generation += 1;
        self.pending = true;
        self.expected = expected;
        self.ready.clear();
        self.acked.clear();
        if self.expected.is_empty() {
            QuitStart::FinalizeNow
        } else {
            QuitStart::Pending(self.generation)
        }
    }

    pub fn begin(&mut self, label: &str) {
        if self.pending && self.expected.contains(label) {
            self.ready.insert(label.to_owned());
        }
    }

    pub fn confirm(&mut self, label: &str) -> ConfirmOutcome {
        if !self.pending {
            return ConfirmOutcome::Ignored;
        }
        if self.expected.contains(label) {
            self.acked.insert(label.to_owned());
        }
        if self.expected.is_subset(&self.acked) {
            ConfirmOutcome::Finalize
        } else {
            ConfirmOutcome::Waiting
        }
    }

    pub fn cancel(&mut self) -> bool {
        if !self.pending {
            return false;
        }
        self.pending = false;
        self.generation += 1;
        self.expected.clear();
        self.ready.clear();
        self.acked.clear();
        true
    }

    pub fn should_force(&self, generation: u64) -> bool {
        self.pending
            && self.generation == generation
            && !self.expected.is_subset(&self.ready)
    }

    pub fn mark_finalized(&mut self) {
        self.pending = false;
        self.generation += 1;
        self.expected.clear();
        self.ready.clear();
        self.acked.clear();
    }

    pub fn is_pending(&self) -> bool {
        self.pending
    }
}

/// Pending `CloseRequested` actions waiting to be consumed by the frontend.
#[derive(Default)]
pub struct PendingCloseActions {
    actions: HashMap<String, CloseAction>,
}

impl PendingCloseActions {
    pub fn store(&mut self, label: &str, action: CloseAction) {
        self.actions.insert(label.to_owned(), action);
    }

    pub fn take(&mut self, label: &str) -> Option<CloseAction> {
        self.actions.remove(label)
    }

    pub fn is_empty(&self) -> bool {
        self.actions.is_empty()
    }
}

#[derive(Debug)]
pub enum QuitSource {
    Tray,
    Shortcut,
}

/// Lock-free read of the current tray settings mirror.
pub fn current_settings(state: &AppState) -> TraySettings {
    TraySettings {
        enabled: state.tray_enabled.load(Ordering::Acquire),
        first_hint_shown: state.tray_first_hint_shown.load(Ordering::Acquire),
    }
}

pub fn tray_active(state: &AppState) -> bool {
    state.tray_available.load(Ordering::Acquire)
        && state.tray_enabled.load(Ordering::Acquire)
}

pub fn store_close_action(state: &AppState, label: &str, action: CloseAction) {
    match state.close_pending.lock() {
        Ok(mut pending) => pending.store(label, action),
        Err(_) => eprintln!("[noteva-tray] close action lock poisoned"),
    }
}

/// Load the persisted tray preference into the atomic mirrors and create the
/// tray on Windows when enabled.
pub fn startup_load(app: &AppHandle, db: &AppDb) {
    let raw = match db.get_tray_settings() {
        Ok(raw) => raw,
        Err(err) => {
            eprintln!("[noteva-tray] read tray settings failed: {err}");
            None
        }
    };
    let settings = parse_tray_settings(raw.as_deref());
    let state = app.state::<AppState>();
    state.tray_enabled.store(settings.enabled, Ordering::Release);
    state
        .tray_first_hint_shown
        .store(settings.first_hint_shown, Ordering::Release);
    state
        .tray_available
        .store(cfg!(target_os = "windows"), Ordering::Release);
    #[cfg(target_os = "windows")]
    {
        if settings.enabled && !ensure_tray(app) {
            state.tray_available.store(false, Ordering::Release);
        }
    }
}

#[cfg(target_os = "windows")]
pub fn apply_enabled(app: &AppHandle, state: &AppState, enabled: bool) {
    if enabled {
        let available = ensure_tray(app);
        state.tray_available.store(available, Ordering::Release);
        if !available {
            eprintln!("[noteva-tray] tray unavailable after enabling");
        }
    } else {
        let _ = remove_tray(app);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn apply_enabled(_app: &AppHandle, state: &AppState, _enabled: bool) {
    state.tray_available.store(false, Ordering::Release);
}

/// Request an application quit. The first caller starts a broadcast handshake
/// to every primary window; duplicate requests are ignored until the session
/// is cancelled or finalized.
pub fn request_quit(app: &AppHandle, state: &AppState, source: QuitSource) {
    if state.quit_done.load(Ordering::Acquire) {
        return;
    }
    let expected_labels: HashSet<String> = app
        .webview_windows()
        .keys()
        .filter(|label| is_primary_label(label))
        .cloned()
        .collect();
    let start = match state.quit.lock() {
        Ok(mut session) => session.start_request(expected_labels.clone()),
        Err(_) => {
            eprintln!("[noteva-tray] quit state lock poisoned");
            return;
        }
    };
    let generation = match start {
        QuitStart::Ignored => return,
        QuitStart::FinalizeNow => {
            finalize_quit(app, state);
            return;
        }
        QuitStart::Pending(generation) => generation,
    };

    if let Some(main) = app.get_webview_window("main") {
        if main.is_visible().unwrap_or(false) {
            let main_window = main.as_ref().window();
            crate::window_state::save(&main_window, app);
        }
    }

    for label in &expected_labels {
        if let Err(err) = app.emit_to(label.as_str(), EVENT_QUIT_REQUESTED, ()) {
            eprintln!("[noteva-tray] failed to emit quit request to {label}: {err}");
        }
    }

    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(QUIT_WATCHDOG_MS));
        let state = handle.state::<AppState>();
        let force = state
            .quit
            .lock()
            .map(|session| session.should_force(generation))
            .unwrap_or(false);
        if force {
            finalize_quit(&handle, state.inner());
        }
    });

    eprintln!("[noteva-tray] quit requested: {source:?}");
}

/// Final exit: idempotent, removes the tray, and asks Tauri to exit.
pub fn finalize_quit(app: &AppHandle, state: &AppState) {
    if state.quit_done.swap(true, Ordering::SeqCst) {
        return;
    }
    match state.quit.lock() {
        Ok(mut session) => session.mark_finalized(),
        Err(_) => eprintln!("[noteva-tray] quit state lock poisoned during finalize"),
    }
    crate::commands::quick_note::mark_exiting();
    let _ = remove_tray(app);
    app.exit(0);
}

/// Deterministically choose the primary window for tray actions.
pub fn primary_target_window(app: &AppHandle) -> Option<WebviewWindow> {
    let labels: Vec<String> = app.webview_windows().keys().cloned().collect();
    let target = select_primary_target(&labels)?;
    app.get_webview_window(&target)
}

/// Show and optionally focus the primary window (tray click/menu semantics).
pub fn show_primary_window(app: &AppHandle, focus: bool) {
    let Some(window) = primary_target_window(app) else {
        eprintln!("[noteva-tray] primary window target unavailable");
        return;
    };
    if window.is_minimized().unwrap_or(false) {
        if let Err(err) = window.unminimize() {
            eprintln!("[noteva-tray] failed to unminimize primary window: {err}");
        }
    }
    if let Err(err) = window.show() {
        eprintln!("[noteva-tray] failed to show primary window: {err}");
    }
    if focus {
        if let Err(err) = window.set_focus() {
            eprintln!("[noteva-tray] failed to focus primary window: {err}");
        }
    }
}

#[cfg(target_os = "windows")]
pub fn ensure_tray(app: &AppHandle) -> bool {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::TrayIconBuilder;

    if app.tray_by_id(TRAY_ID).is_some() {
        return true;
    }
    let Some(icon) = app.default_window_icon().cloned() else {
        eprintln!("[noteva-tray] default window icon unavailable; tray not created");
        return false;
    };
    let open = match MenuItem::with_id(
        app,
        MENU_OPEN_ID,
        MENU_OPEN_TEXT,
        true,
        None::<&str>,
    ) {
        Ok(item) => item,
        Err(err) => {
            eprintln!("[noteva-tray] failed to create tray menu open item: {err}");
            return false;
        }
    };
    let new_document = match MenuItem::with_id(
        app,
        MENU_NEW_DOCUMENT_ID,
        MENU_NEW_DOCUMENT_TEXT,
        true,
        None::<&str>,
    ) {
        Ok(item) => item,
        Err(err) => {
            eprintln!("[noteva-tray] failed to create tray menu new-document item: {err}");
            return false;
        }
    };
    let separator = match PredefinedMenuItem::separator(app) {
        Ok(item) => item,
        Err(err) => {
            eprintln!("[noteva-tray] failed to create tray menu separator: {err}");
            return false;
        }
    };
    let quit = match MenuItem::with_id(
        app,
        MENU_QUIT_ID,
        MENU_QUIT_TEXT,
        true,
        None::<&str>,
    ) {
        Ok(item) => item,
        Err(err) => {
            eprintln!("[noteva-tray] failed to create tray menu quit item: {err}");
            return false;
        }
    };
    let menu = match Menu::with_items(app, &[&open, &new_document, &separator, &quit]) {
        Ok(menu) => menu,
        Err(err) => {
            eprintln!("[noteva-tray] failed to create tray menu: {err}");
            return false;
        }
    };
    match TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(TRAY_TOOLTIP)
        .show_menu_on_left_click(false)
        .show_menu_on_right_click(true)
        .menu(&menu)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(on_tray_event)
        .build(app)
    {
        Ok(_tray_icon) => true,
        Err(err) => {
            eprintln!("[noteva-tray] failed to create tray icon: {err}");
            false
        }
    }
}

#[cfg(target_os = "windows")]
pub fn remove_tray(app: &AppHandle) -> bool {
    match app.remove_tray_by_id(TRAY_ID) {
        Some(_icon) => true,
        None => {
            eprintln!("[noteva-tray] tray icon not present during removal");
            false
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn ensure_tray(_app: &AppHandle) -> bool {
    false
}

#[cfg(not(target_os = "windows"))]
pub fn remove_tray(_app: &AppHandle) -> bool {
    false
}

#[cfg(target_os = "windows")]
pub fn on_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id().as_ref() {
        MENU_OPEN_ID => show_primary_window(app, true),
        MENU_NEW_DOCUMENT_ID => {
            show_primary_window(app, true);
            if let Some(target) = primary_target_window(app) {
                if let Err(err) = target.emit(EVENT_TRAY_NEW_DOCUMENT, ()) {
                    eprintln!("[noteva-tray] failed to emit new-document event: {err}");
                }
            }
        }
        MENU_QUIT_ID => {
            let state = app.state::<AppState>();
            request_quit(app, state.inner(), QuitSource::Tray);
        }
        _ => {}
    }
}

#[cfg(target_os = "windows")]
pub fn on_tray_event(tray: &tauri::tray::TrayIcon, event: tauri::tray::TrayIconEvent) {
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};

    if let TrayIconEvent::Click {
        id,
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
    } = event
    {
        if id.as_ref() == TRAY_ID && tray.id().as_ref() == TRAY_ID {
            show_primary_window(tray.app_handle(), true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_owned()).collect()
    }

    #[test]
    fn rt01_parse_tray_settings_defaults_and_fallbacks() {
        assert_eq!(parse_tray_settings(None), TraySettings::default());
        assert_eq!(
            parse_tray_settings(Some(
                r#"{"v":1,"enabled":false,"firstHintShown":true}"#
            )),
            TraySettings {
                enabled: false,
                first_hint_shown: true,
            }
        );
        // Explicit false must not be overwritten by the default.
        assert_eq!(
            parse_tray_settings(Some(r#"{"enabled":false}"#)),
            TraySettings {
                enabled: false,
                first_hint_shown: false,
            }
        );
        // Missing fields complete with defaults.
        assert_eq!(parse_tray_settings(Some("{}")), TraySettings::default());
        // Malformed JSON and non-object roots fall back to the whole default.
        for invalid in ["{bad", "", "[]", "\"text\"", "null", "42"] {
            assert_eq!(
                parse_tray_settings(Some(invalid)),
                TraySettings::default(),
                "invalid={invalid:?}"
            );
        }
        // Wrong field types fall back to the whole default.
        for invalid in [
            r#"{"enabled":"yes"}"#,
            r#"{"enabled":1}"#,
            r#"{"firstHintShown":"true"}"#,
            r#"{"enabled":false,"firstHintShown":null}"#,
        ] {
            assert_eq!(
                parse_tray_settings(Some(invalid)),
                TraySettings::default(),
                "invalid={invalid:?}"
            );
        }
        // Unknown fields are ignored; missing or future `v` still parses known
        // fields.
        assert_eq!(
            parse_tray_settings(Some(
                r#"{"v":99,"enabled":false,"firstHintShown":true,"futureField":{"x":1}}"#
            )),
            TraySettings {
                enabled: false,
                first_hint_shown: true,
            }
        );
        assert_eq!(
            parse_tray_settings(Some(
                r#"{"v":"two","enabled":false,"firstHintShown":true}"#
            )),
            TraySettings {
                enabled: false,
                first_hint_shown: true,
            }
        );
    }

    #[test]
    fn rt02_serialize_tray_settings_normalized_format() {
        assert_eq!(
            serialize_tray_settings(TraySettings::default()),
            r#"{"v":1,"enabled":true,"firstHintShown":false}"#
        );
        assert_eq!(
            serialize_tray_settings(TraySettings {
                enabled: false,
                first_hint_shown: true,
            }),
            r#"{"v":1,"enabled":false,"firstHintShown":true}"#
        );
    }

    #[test]
    fn rt03_apply_settings_patch_and_patch_validation() {
        let current = TraySettings {
            enabled: true,
            first_hint_shown: false,
        };
        let toggle_enabled: TraySettingsPatch =
            serde_json::from_str(r#"{"enabled":false}"#).expect("valid patch");
        assert_eq!(
            apply_settings_patch(current, toggle_enabled),
            Ok(TraySettings {
                enabled: false,
                first_hint_shown: false,
            })
        );
        let toggle_hint: TraySettingsPatch =
            serde_json::from_str(r#"{"firstHintShown":true}"#).expect("valid patch");
        assert_eq!(
            apply_settings_patch(current, toggle_hint),
            Ok(TraySettings {
                enabled: true,
                first_hint_shown: true,
            })
        );
        let both: TraySettingsPatch = serde_json::from_str(
            r#"{"enabled":false,"firstHintShown":true}"#,
        )
        .expect("valid patch");
        assert_eq!(
            apply_settings_patch(current, both),
            Ok(TraySettings {
                enabled: false,
                first_hint_shown: true,
            })
        );
        // Empty patch deserializes but is rejected by apply.
        let empty: TraySettingsPatch =
            serde_json::from_str("{}").expect("empty object deserializes");
        assert_eq!(apply_settings_patch(current, empty), Err(()));
        // Unknown keys and wrong value types fail during deserialization.
        for invalid in [
            r#"{"unknown":true}"#,
            r#"{"enabled":"yes"}"#,
            r#"{"enabled":1}"#,
            r#"{"firstHintShown":0}"#,
        ] {
            assert!(
                serde_json::from_str::<TraySettingsPatch>(invalid).is_err(),
                "invalid={invalid:?}"
            );
        }
    }

    #[test]
    fn rt04_decide_close_action_matrix_and_label_helpers() {
        assert_eq!(
            decide_close_action(true, false, false),
            CloseAction::Ignore
        );
        assert_eq!(
            decide_close_action(true, true, true),
            CloseAction::Ignore
        );
        assert_eq!(
            decide_close_action(false, true, false),
            CloseAction::CloseWindow
        );
        assert_eq!(
            decide_close_action(false, true, true),
            CloseAction::CloseWindow
        );
        assert_eq!(
            decide_close_action(false, false, true),
            CloseAction::HideToTray
        );
        assert_eq!(decide_close_action(false, false, false), CloseAction::Quit);

        assert!(is_primary_label("main"));
        assert!(is_primary_label("noteva-1234"));
        assert!(!is_primary_label("quick-note"));
        assert!(!is_primary_label("other"));

        let all = ["main", "noteva-a", "quick-note"];
        assert!(has_other_primary(all.into_iter(), "main"));
        assert!(has_other_primary(all.into_iter(), "noteva-a"));
        let only_main = ["main", "quick-note"];
        assert!(!has_other_primary(only_main.into_iter(), "main"));
        assert!(has_other_primary(only_main.into_iter(), "noteva-a"));
        let only_quick = ["quick-note"];
        assert!(!has_other_primary(only_quick.into_iter(), "main"));

        assert_eq!(
            select_primary_target(&labels(&["noteva-b", "main", "noteva-a"])),
            Some("main".to_owned())
        );
        assert_eq!(
            select_primary_target(&labels(&["noteva-b", "noteva-a"])),
            Some("noteva-a".to_owned())
        );
        assert_eq!(
            select_primary_target(&labels(&["quick-note"])),
            None
        );
        assert_eq!(select_primary_target(&[]), None);
    }

    #[test]
    fn rt05_quit_session_request_and_begin() {
        let mut session = QuitSession::default();
        assert!(!session.is_pending());
        assert_eq!(
            session.start_request(HashSet::new()),
            QuitStart::FinalizeNow
        );
        assert!(session.is_pending());
        assert_eq!(session.generation, 1);

        session.mark_finalized();
        assert!(!session.is_pending());

        let expected: HashSet<String> =
            ["main".to_owned(), "noteva-a".to_owned()].into_iter().collect();
        assert_eq!(
            session.start_request(expected.clone()),
            QuitStart::Pending(3)
        );
        // Duplicate requests are ignored and do not bump generation or reset
        // the ready set.
        session.begin("main");
        assert_eq!(
            session.start_request(expected),
            QuitStart::Ignored
        );
        assert_eq!(session.generation, 3);
        // Unknown labels and non-expected target windows are ignored.
        session.begin("noteva-b");
        assert!(!session.ready.contains("noteva-b"));
        assert!(session.ready.contains("main"));

        session.cancel();
        session.begin("main");
        assert!(session.ready.is_empty());
    }

    #[test]
    fn rt05_quit_session_confirm_and_cancel() {
        let mut session = QuitSession::default();
        assert_eq!(
            session.confirm("main"),
            ConfirmOutcome::Ignored
        );
        assert!(!session.cancel());

        let expected: HashSet<String> =
            ["main".to_owned(), "noteva-a".to_owned()].into_iter().collect();
        let QuitStart::Pending(generation) = session.start_request(expected) else {
            panic!("expected pending quit session");
        };
        assert_eq!(session.confirm("main"), ConfirmOutcome::Waiting);
        assert_eq!(session.confirm("unknown"), ConfirmOutcome::Waiting);
        assert_eq!(session.confirm("noteva-a"), ConfirmOutcome::Finalize);

        // Cancel clears sets and invalidates the old watchdog generation.
        session.cancel();
        assert!(!session.is_pending());
        assert!(session.generation > generation);
        assert!(!session.should_force(generation));
        assert_eq!(session.confirm("main"), ConfirmOutcome::Ignored);
        assert!(!session.cancel());
    }

    #[test]
    fn rt05_quit_session_watchdog_should_force() {
        let mut session = QuitSession::default();
        let expected: HashSet<String> =
            ["main".to_owned(), "noteva-a".to_owned()].into_iter().collect();
        let QuitStart::Pending(generation) = session.start_request(expected) else {
            panic!("expected pending quit session");
        };
        assert!(session.should_force(generation));
        session.begin("main");
        assert!(session.should_force(generation));
        session.begin("noteva-a");
        assert!(!session.should_force(generation));
        assert!(!session.should_force(generation + 1));

        session.cancel();
        assert!(!session.should_force(generation));

        let QuitStart::Pending(generation) = session.start_request(
            ["main".to_owned()].into_iter().collect(),
        ) else {
            panic!("expected pending quit session");
        };
        assert!(session.should_force(generation));
        session.mark_finalized();
        assert!(!session.pending);
        assert!(!session.should_force(generation));
    }

    #[test]
    fn rt06_close_action_serializes_camel_case() {
        let cases = [
            (CloseAction::CloseWindow, "\"closeWindow\""),
            (CloseAction::HideToTray, "\"hideToTray\""),
            (CloseAction::Quit, "\"quit\""),
            (CloseAction::Ignore, "\"ignore\""),
        ];
        for (action, json) in cases {
            assert_eq!(serde_json::to_string(&action).expect("serialize"), json);
            let parsed: CloseAction = serde_json::from_str(json).expect("deserialize");
            assert_eq!(parsed, action);
        }
    }

    #[test]
    fn rt07_constants_match_contract() {
        assert_eq!(TRAY_ID, "noteva-tray");
        assert_eq!(TRAY_TOOLTIP, "Noteva");
        assert_eq!(MENU_OPEN_ID, "tray-open");
        assert_eq!(MENU_NEW_DOCUMENT_ID, "tray-new-document");
        assert_eq!(MENU_QUIT_ID, "tray-quit");
        assert_eq!(MENU_OPEN_TEXT, "打开 Noteva");
        assert_eq!(MENU_NEW_DOCUMENT_TEXT, "新建文档");
        assert_eq!(MENU_QUIT_TEXT, "退出 Noteva");
        assert_eq!(EVENT_TRAY_SETTINGS_CHANGED, "app:tray-settings-changed");
        assert_eq!(EVENT_TRAY_NEW_DOCUMENT, "app:tray-new-document");
        assert_eq!(EVENT_QUIT_REQUESTED, "app:quit-requested");
        assert_eq!(EVENT_QUIT_CANCELLED, "app:quit-cancelled");
        assert_eq!(QUIT_WATCHDOG_MS, 900);
        assert_eq!(
            TraySettings::default(),
            TraySettings {
                enabled: true,
                first_hint_shown: false,
            }
        );
    }

    #[test]
    fn rt11_pending_close_actions_store_take_once() {
        let mut pending = PendingCloseActions::default();
        assert!(pending.is_empty());
        assert_eq!(pending.take("main"), None);

        pending.store("main", CloseAction::HideToTray);
        assert!(!pending.is_empty());
        // Storing again overwrites the most recent action.
        pending.store("main", CloseAction::Quit);
        pending.store("noteva-a", CloseAction::CloseWindow);
        assert_eq!(pending.take("main"), Some(CloseAction::Quit));
        // Taking consumes the entry.
        assert_eq!(pending.take("main"), None);
        assert_eq!(
            pending.take("noteva-a"),
            Some(CloseAction::CloseWindow)
        );
        assert!(pending.is_empty());
    }
}
