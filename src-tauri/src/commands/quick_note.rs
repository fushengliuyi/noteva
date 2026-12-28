use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{
    Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState,
};

use crate::allowed::AllowedPaths;
use crate::commands::picker::{self, AuthorizedPath};
use crate::error::AppError;
use crate::fs::atomic::{
    create_file_new_direct, decode_text, prepare_new_file_temp, publish_new_file_link, sha256_hex,
    write_file_atomic, CreateOutcome, LinkError, WriteDocumentPayload,
};
use crate::fs::trash::unique_conflict_name;
use crate::security::display_root_path;
use crate::storage::db::now_ms;
use crate::AppState;

use super::run_blocking;

pub const EVENT_QUICK_NOTE_SETTINGS_CHANGED: &str = "app:quick-note-settings-changed";
pub const EVENT_QUICK_NOTE_STATUS_CHANGED: &str = "app:quick-note-status-changed";
pub const EVENT_QUICK_NOTE_SAVED: &str = "app:quick-note-saved";
pub const EVENT_QUICK_NOTE_SHOW: &str = "app:quick-note-show";

pub const QUICK_NOTE_TITLE_MAX_CHARS: usize = 200;
pub const QUICK_NOTE_TITLE_HEADING_MAX_CHARS: usize = 120;
pub const QUICK_NOTE_CONTENT_MAX_BYTES: usize = 1_048_576;
pub const QUICK_NOTE_DAILY_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const QUICK_NOTE_DRAFT_MAX_BYTES: usize = 4 * 1024 * 1024;

const MAX_CHORD_BYTES: usize = 48;
const MAX_SETTINGS_JSON_BYTES: usize = 32 * 1024;
const QUICK_NOTE_WINDOW_LABEL: &str = "quick-note";
const QUICK_NOTE_HTML: &str = "quick-note.html";
const QUICK_NOTE_WINDOW_TITLE: &str = "Noteva 速记";
const QUICK_NOTE_WIDTH: f64 = 520.0;
const QUICK_NOTE_HEIGHT: f64 = 360.0;
const QUICK_NOTE_MIN_WIDTH: f64 = 420.0;
const QUICK_NOTE_MIN_HEIGHT: f64 = 280.0;
const MIN_VISIBLE_OVERLAP: i64 = 64;

const TARGET_INVALID_MESSAGE: &str = "速记保存文件夹无效，请重新选择";
const TARGET_UNAVAILABLE_MESSAGE: &str = "速记保存文件夹不存在或不可用，请重新选择";
const TARGET_DRIVE_ROOT_MESSAGE: &str = "不能把磁盘根目录设为速记保存位置，请选择其下的文件夹";

static EXITING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteSettings {
    pub v: u8,
    pub enabled: bool,
    pub shortcut: Option<String>,
    pub target_dir: Option<String>,
    pub save_mode: QuickNoteSaveMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuickNoteSaveMode {
    NewFile,
    Append,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteRuntimeStatus {
    pub hotkey_active: bool,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteDraft {
    pub v: u8,
    pub title: String,
    pub body: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickNoteSaved {
    pub path: String,
    pub file_name: String,
    pub target_dir: String,
    pub mode: QuickNoteSaveMode,
    pub created: bool,
}

#[derive(Debug, Default)]
pub struct QuickNoteRuntime {
    pub active_chord: Option<String>,
    pub registered: Option<Shortcut>,
    pub last_error: Option<String>,
    pub creating: bool,
}

pub fn default_quick_note_settings() -> QuickNoteSettings {
    QuickNoteSettings {
        v: 1,
        enabled: false,
        shortcut: Some("Mod+Alt+N".to_string()),
        target_dir: None,
        save_mode: QuickNoteSaveMode::NewFile,
    }
}

fn unsupported_chord_token(chord: &str) -> bool {
    chord.split('+').any(|token| {
        let token = token.trim();
        token == "*"
            || matches!(
                token.to_ascii_lowercase().as_str(),
                "super" | "win" | "meta" | "cmd" | "command" | "os"
            )
    })
}

fn is_function_key(key: &str) -> bool {
    matches!(
        key,
        "F1" | "F2" | "F3" | "F4" | "F5" | "F6" | "F7" | "F8" | "F9" | "F10" | "F11" | "F12"
    )
}

fn is_named_key(key: &str) -> bool {
    matches!(
        key,
        "ArrowUp"
            | "ArrowDown"
            | "ArrowLeft"
            | "ArrowRight"
            | "Enter"
            | "Escape"
            | "Tab"
            | "Space"
            | "Backspace"
            | "Delete"
            | "Home"
            | "End"
            | "PageUp"
            | "PageDown"
            | "Insert"
    )
}

fn is_symbol_or_alnum(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.len() != 1 {
        return false;
    }
    let byte = bytes[0];
    byte.is_ascii_digit()
        || byte.is_ascii_uppercase()
        || matches!(
            byte,
            b'-' | b'='
                | b'['
                | b']'
                | b'\\'
                | b'/'
                | b';'
                | b'\''
                | b','
                | b'.'
                | b'`'
                | b'*'
        )
}

fn is_valid_key(key: &str) -> bool {
    is_function_key(key) || is_named_key(key) || is_symbol_or_alnum(key)
}

/// Noteva chord grammar shared with the keybinding panel: `Mod` -> `Alt` ->
/// `Shift` in that fixed order, each used at most once; the main key follows
/// and a chord without `Mod`/`Alt` must be a function key.
pub fn is_valid_chord(chord: &str) -> bool {
    if chord.is_empty() || chord.len() > MAX_CHORD_BYTES {
        return false;
    }
    let parts: Vec<&str> = chord.split('+').collect();
    let mut index = 0usize;
    let has_mod = parts.get(index).copied() == Some("Mod");
    if has_mod {
        index += 1;
    }
    let has_alt = parts.get(index).copied() == Some("Alt");
    if has_alt {
        index += 1;
    }
    let has_shift = parts.get(index).copied() == Some("Shift");
    if has_shift {
        index += 1;
    }
    if parts.len() != index + 1 {
        return false;
    }
    let key = parts[index];
    if !is_valid_key(key) {
        return false;
    }
    if !has_mod && !has_alt && !is_function_key(key) {
        return false;
    }
    true
}

fn key_code(token: &str) -> Option<Code> {
    match token {
        "A" => Some(Code::KeyA),
        "B" => Some(Code::KeyB),
        "C" => Some(Code::KeyC),
        "D" => Some(Code::KeyD),
        "E" => Some(Code::KeyE),
        "F" => Some(Code::KeyF),
        "G" => Some(Code::KeyG),
        "H" => Some(Code::KeyH),
        "I" => Some(Code::KeyI),
        "J" => Some(Code::KeyJ),
        "K" => Some(Code::KeyK),
        "L" => Some(Code::KeyL),
        "M" => Some(Code::KeyM),
        "N" => Some(Code::KeyN),
        "O" => Some(Code::KeyO),
        "P" => Some(Code::KeyP),
        "Q" => Some(Code::KeyQ),
        "R" => Some(Code::KeyR),
        "S" => Some(Code::KeyS),
        "T" => Some(Code::KeyT),
        "U" => Some(Code::KeyU),
        "V" => Some(Code::KeyV),
        "W" => Some(Code::KeyW),
        "X" => Some(Code::KeyX),
        "Y" => Some(Code::KeyY),
        "Z" => Some(Code::KeyZ),
        "0" => Some(Code::Digit0),
        "1" => Some(Code::Digit1),
        "2" => Some(Code::Digit2),
        "3" => Some(Code::Digit3),
        "4" => Some(Code::Digit4),
        "5" => Some(Code::Digit5),
        "6" => Some(Code::Digit6),
        "7" => Some(Code::Digit7),
        "8" => Some(Code::Digit8),
        "9" => Some(Code::Digit9),
        "F1" => Some(Code::F1),
        "F2" => Some(Code::F2),
        "F3" => Some(Code::F3),
        "F4" => Some(Code::F4),
        "F5" => Some(Code::F5),
        "F6" => Some(Code::F6),
        "F7" => Some(Code::F7),
        "F8" => Some(Code::F8),
        "F9" => Some(Code::F9),
        "F10" => Some(Code::F10),
        "F11" => Some(Code::F11),
        "F12" => Some(Code::F12),
        "ArrowUp" => Some(Code::ArrowUp),
        "ArrowDown" => Some(Code::ArrowDown),
        "ArrowLeft" => Some(Code::ArrowLeft),
        "ArrowRight" => Some(Code::ArrowRight),
        "Enter" => Some(Code::Enter),
        "Escape" => Some(Code::Escape),
        "Tab" => Some(Code::Tab),
        "Space" => Some(Code::Space),
        "Backspace" => Some(Code::Backspace),
        "Delete" => Some(Code::Delete),
        "Home" => Some(Code::Home),
        "End" => Some(Code::End),
        "PageUp" => Some(Code::PageUp),
        "PageDown" => Some(Code::PageDown),
        "Insert" => Some(Code::Insert),
        "-" => Some(Code::Minus),
        "=" => Some(Code::Equal),
        "[" => Some(Code::BracketLeft),
        "]" => Some(Code::BracketRight),
        "\\" => Some(Code::Backslash),
        "/" => Some(Code::Slash),
        ";" => Some(Code::Semicolon),
        "'" => Some(Code::Quote),
        "," => Some(Code::Comma),
        "." => Some(Code::Period),
        "`" => Some(Code::Backquote),
        _ => None,
    }
}

/// Map a Noteva canonical chord to the plugin's typed shortcut. Unsupported
/// keys (`*`, `Super`/`Win`/`Meta`/`Cmd`/`Command`/`OS`, case-insensitive) are
/// reported separately so the UI can explain that the combination cannot be
/// registered globally.
pub fn chord_to_shortcut(chord: &str) -> Result<Shortcut, AppError> {
    if unsupported_chord_token(chord) {
        return Err(AppError::QuickNoteShortcutUnsupported);
    }
    if !is_valid_chord(chord) {
        return Err(AppError::QuickNoteInvalidSettings);
    }
    let parts: Vec<&str> = chord.split('+').collect();
    let mut index = 0usize;
    let mut mods = Modifiers::empty();
    if parts[index] == "Mod" {
        mods |= Modifiers::CONTROL;
        index += 1;
    }
    if parts[index] == "Alt" {
        mods |= Modifiers::ALT;
        index += 1;
    }
    if parts[index] == "Shift" {
        mods |= Modifiers::SHIFT;
        index += 1;
    }
    let key = parts[index];
    let code = key_code(key).ok_or(AppError::QuickNoteShortcutUnsupported)?;
    let mods = if mods.is_empty() { None } else { Some(mods) };
    Ok(Shortcut::new(mods, code))
}

pub fn parse_quick_note_settings(raw: &str) -> Option<QuickNoteSettings> {
    if raw.is_empty() || raw.len() > MAX_SETTINGS_JSON_BYTES {
        return None;
    }
    let mut settings: QuickNoteSettings = serde_json::from_str(raw).ok()?;
    if settings.v != 1 {
        return None;
    }
    if let Some(shortcut) = &settings.shortcut {
        chord_to_shortcut(shortcut).ok()?;
    } else {
        settings.enabled = false;
    }
    if let Some(dir) = &settings.target_dir {
        if dir.is_empty() {
            return None;
        }
    }
    Some(settings)
}

pub fn normalize_quick_note_settings_input(
    input: QuickNoteSettings,
) -> Result<QuickNoteSettings, AppError> {
    let save_mode = input.save_mode;
    let enabled = input.enabled;
    let shortcut = match input.shortcut {
        Some(shortcut) => {
            chord_to_shortcut(&shortcut)?;
            Some(shortcut)
        }
        None => None,
    };
    let target_dir = match input.target_dir {
        Some(dir) if dir.is_empty() => None,
        Some(dir) => {
            if !Path::new(&dir).is_absolute() {
                return Err(AppError::QuickNoteInvalidSettings);
            }
            Some(dir)
        }
        None => None,
    };
    Ok(QuickNoteSettings {
        v: 1,
        enabled: if shortcut.is_none() { false } else { enabled },
        shortcut,
        target_dir,
        save_mode,
    })
}

pub fn parse_quick_note_draft(raw: &str) -> Option<QuickNoteDraft> {
    let draft: QuickNoteDraft = serde_json::from_str(raw).ok()?;
    if draft.v != 1 {
        return None;
    }
    Some(draft)
}

pub trait HotkeyRegistrar {
    fn register(&self, shortcut: Shortcut) -> Result<(), String>;
    fn unregister(&self, shortcut: Shortcut) -> Result<(), String>;
    fn unregister_all(&self) -> Result<(), String>;
}

struct PluginHotkeyRegistrar<'a> {
    app: &'a AppHandle,
}

impl HotkeyRegistrar for PluginHotkeyRegistrar<'_> {
    fn register(&self, shortcut: Shortcut) -> Result<(), String> {
        self.app
            .global_shortcut()
            .register(shortcut)
            .map_err(|err| err.to_string())
    }

    fn unregister(&self, shortcut: Shortcut) -> Result<(), String> {
        self.app
            .global_shortcut()
            .unregister(shortcut)
            .map_err(|err| err.to_string())
    }

    fn unregister_all(&self) -> Result<(), String> {
        self.app
            .global_shortcut()
            .unregister_all()
            .map_err(|err| err.to_string())
    }
}

fn map_register_failure(message: &str) -> AppError {
    let lower = message.to_ascii_lowercase();
    if lower.contains("already registered")
        || lower.contains("1409")
        || lower.contains("alreadyregistered")
    {
        AppError::QuickNoteShortcutTaken
    } else {
        AppError::QuickNoteShortcutUnsupported
    }
}

fn runtime_status(runtime: &QuickNoteRuntime) -> QuickNoteRuntimeStatus {
    QuickNoteRuntimeStatus {
        hotkey_active: runtime.active_chord.is_some() && runtime.registered.is_some(),
        last_error: runtime.last_error.clone(),
    }
}

fn status_snapshot(runtime: &QuickNoteRuntime) -> (bool, Option<String>) {
    (
        runtime.active_chord.is_some() && runtime.registered.is_some(),
        runtime.last_error.clone(),
    )
}

fn status_changed_since(runtime: &QuickNoteRuntime, before: &(bool, Option<String>)) -> bool {
    status_snapshot(runtime) != *before
}

pub fn should_activate(state: ShortcutState) -> bool {
    state == ShortcutState::Pressed
}

/// Register the persisted startup hotkey. The caller must be on the main
/// thread for the real plugin registrar; tests inject a fake registrar.
pub fn register_startup_hotkey(
    registrar: &dyn HotkeyRegistrar,
    runtime: &mut QuickNoteRuntime,
    settings: &QuickNoteSettings,
) -> bool {
    let before = status_snapshot(runtime);
    if !settings.enabled {
        return false;
    }
    let Some(chord) = settings.shortcut.as_deref() else {
        return false;
    };
    let shortcut = match chord_to_shortcut(chord) {
        Ok(shortcut) => shortcut,
        Err(error) => {
            runtime.active_chord = None;
            runtime.registered = None;
            runtime.last_error = Some(format!("启动时全局快捷键注册失败：{error}"));
            return status_changed_since(runtime, &before);
        }
    };
    match registrar.register(shortcut) {
        Ok(()) => {
            runtime.active_chord = Some(chord.to_string());
            runtime.registered = Some(shortcut);
            runtime.last_error = None;
        }
        Err(message) => {
            let error = map_register_failure(&message);
            runtime.active_chord = None;
            runtime.registered = None;
            runtime.last_error = Some(format!("启动时全局快捷键注册失败：{error}"));
        }
    }
    status_changed_since(runtime, &before)
}

#[derive(Debug)]
pub struct SettingsApplyError {
    pub error: AppError,
    pub status_changed: bool,
}

fn restore_previous_hotkey_after_db_failure(
    registrar: &dyn HotkeyRegistrar,
    runtime: &mut QuickNoteRuntime,
    old_active: Option<String>,
    old_registered: Option<Shortcut>,
    old_last_error: Option<String>,
) {
    let current_registered = runtime.registered;
    if current_registered != old_registered {
        if let Some(current) = current_registered {
            if let Err(err) = registrar.unregister(current) {
                eprintln!("[noteva-quick-note] rollback unregister failed: {err}");
            }
        }
        if let Some(old) = old_registered {
            match registrar.register(old) {
                Ok(()) => {
                    runtime.active_chord = old_active;
                    runtime.registered = Some(old);
                    runtime.last_error = old_last_error;
                }
                Err(message) => {
                    let error = map_register_failure(&message);
                    runtime.active_chord = None;
                    runtime.registered = None;
                    runtime.last_error = Some(format!("保存设置失败，且恢复原快捷键失败：{error}"));
                }
            }
            return;
        }
    }
    runtime.active_chord = old_active;
    runtime.registered = old_registered;
    runtime.last_error = old_last_error;
}

/// Apply a settings change following the PRD §3.5 state machine. The persist
/// closure writes the database only after the hotkey transition succeeds; a
/// database failure rolls the hotkey back to the previous state.
pub fn apply_quick_note_settings<P>(
    registrar: &dyn HotkeyRegistrar,
    runtime: &mut QuickNoteRuntime,
    settings: &QuickNoteSettings,
    persist: P,
) -> Result<bool, SettingsApplyError>
where
    P: FnOnce() -> Result<(), AppError>,
{
    let before = status_snapshot(runtime);
    let old_active = runtime.active_chord.clone();
    let old_registered = runtime.registered;
    let old_last_error = runtime.last_error.clone();

    let target_chord = if settings.enabled {
        settings.shortcut.clone()
    } else {
        None
    };

    if let Some(chord) = target_chord {
        let target_shortcut = match chord_to_shortcut(&chord) {
            Ok(shortcut) => shortcut,
            Err(error) => {
                return Err(SettingsApplyError {
                    error,
                    status_changed: status_changed_since(runtime, &before),
                });
            }
        };
        let already_active = runtime.active_chord.as_deref() == Some(chord.as_str())
            && runtime.registered == Some(target_shortcut);
        if already_active {
            runtime.last_error = None;
        } else {
            if let Some(old) = runtime.registered {
                if let Err(err) = registrar.unregister(old) {
                    eprintln!("[noteva-quick-note] unregister old shortcut failed: {err}");
                }
            }
            match registrar.register(target_shortcut) {
                Ok(()) => {
                    runtime.active_chord = Some(chord);
                    runtime.registered = Some(target_shortcut);
                    runtime.last_error = None;
                }
                Err(message) => {
                    let error = map_register_failure(&message);
                    if let Some(old) = old_registered {
                        match registrar.register(old) {
                            Ok(()) => {
                                runtime.active_chord = old_active.clone();
                                runtime.registered = Some(old);
                                runtime.last_error = old_last_error.clone();
                            }
                            Err(rollback_message) => {
                                let rollback_error = map_register_failure(&rollback_message);
                                runtime.active_chord = None;
                                runtime.registered = None;
                                runtime.last_error = Some(format!(
                                    "切换速记快捷键失败，且恢复原快捷键失败：{rollback_error}"
                                ));
                            }
                        }
                    } else {
                        runtime.active_chord = None;
                        runtime.registered = None;
                        runtime.last_error = old_last_error.clone();
                    }
                    return Err(SettingsApplyError {
                        error,
                        status_changed: status_changed_since(runtime, &before),
                    });
                }
            }
        }
    } else {
        if let Some(old) = runtime.registered {
            if let Err(err) = registrar.unregister(old) {
                eprintln!("[noteva-quick-note] unregister shortcut failed: {err}");
            }
        }
        runtime.active_chord = None;
        runtime.registered = None;
        runtime.last_error = None;
    }

    match persist() {
        Ok(()) => Ok(status_changed_since(runtime, &before)),
        Err(error) => {
            restore_previous_hotkey_after_db_failure(
                registrar,
                runtime,
                old_active,
                old_registered,
                old_last_error,
            );
            Err(SettingsApplyError {
                error,
                status_changed: status_changed_since(runtime, &before),
            })
        }
    }
}

fn shutdown_with_registrar(registrar: &dyn HotkeyRegistrar, runtime: &mut QuickNoteRuntime) {
    if runtime.registered.is_some() {
        if let Err(err) = registrar.unregister_all() {
            eprintln!("[noteva-quick-note] exit unregister failed: {err}");
        }
    }
    runtime.active_chord = None;
    runtime.registered = None;
}

pub fn mark_exiting() {
    EXITING.store(true, Ordering::SeqCst);
}

pub fn is_exiting() -> bool {
    EXITING.load(Ordering::SeqCst)
}

pub fn shutdown(app: &AppHandle) {
    mark_exiting();
    let registrar = PluginHotkeyRegistrar { app };
    let state = app.state::<AppState>();
    if let Ok(mut runtime) = state.quick_note.lock() {
        shutdown_with_registrar(&registrar, &mut runtime);
    } else {
        eprintln!("[noteva-quick-note] runtime lock poisoned during shutdown");
    };
}

pub fn on_global_shortcut(app: &AppHandle, _shortcut: &Shortcut, event: ShortcutEvent) {
    if !should_activate(event.state) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let main_handle = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if let Err(err) = toggle_quick_note(&main_handle) {
                eprintln!("[noteva-quick-note] toggle quick note failed: {err}");
            }
        });
    });
}

fn has_parent_dir_component(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::ParentDir))
}

fn is_root_or_parent_path(path: &Path) -> bool {
    is_drive_root(path) || has_parent_dir_component(path)
}

fn canonicalizes_to_drive_root(path: &Path) -> bool {
    fs::canonicalize(path)
        .map(|canon| is_drive_root(&canon))
        .unwrap_or(false)
}

fn quick_note_dir_is_real(path: &Path) -> bool {
    path.is_absolute()
        && !is_root_or_parent_path(path)
        && path.is_dir()
        && !is_symlink_path(path)
}

/// Resolve a directory that may be re-granted at startup. Parent-dir escapes,
/// raw drive roots and paths whose canonical target is a drive root are all
/// rejected.
fn resolve_authorizable_dir(path: &Path) -> Option<PathBuf> {
    if !quick_note_dir_is_real(path) {
        return None;
    }
    let canon = fs::canonicalize(path).ok()?;
    if !canon.is_dir() || is_drive_root(&canon) {
        return None;
    }
    Some(canon)
}

fn is_symlink_path(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}

fn is_drive_root(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let mut components = path.components();
        matches!(
            components.next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        ) && matches!(components.next(), Some(Component::RootDir))
            && components.next().is_none()
    }
    #[cfg(not(windows))]
    {
        path.parent().is_none() && path.is_absolute()
    }
}

/// Load persisted quick-note settings during `.setup` (main thread): re-grant
/// the remembered target folder when it is still a real directory, then
/// attempt the startup hotkey registration. Every failure is logged only.
pub fn startup_load(app: &AppHandle) {
    let state = app.state::<AppState>();
    let settings = match state.db.lock() {
        Ok(db) => match db.get_quick_note_settings() {
            Ok(raw) => raw
                .as_deref()
                .and_then(parse_quick_note_settings)
                .unwrap_or_else(default_quick_note_settings),
            Err(err) => {
                eprintln!("[noteva-quick-note] read settings failed: {err}");
                default_quick_note_settings()
            }
        },
        Err(_) => {
            eprintln!("[noteva-quick-note] database lock poisoned during startup");
            default_quick_note_settings()
        }
    };

    if let Some(dir) = settings.target_dir.as_deref() {
        let path = Path::new(dir);
        match resolve_authorizable_dir(path) {
            Some(canon) => {
                if let Ok(mut allowed) = state.allowed.lock() {
                    if let Err(err) = allowed.grant(&canon) {
                        eprintln!("[noteva-quick-note] re-grant target folder failed: {err}");
                    }
                }
            }
            None => eprintln!(
                "[noteva-quick-note] target folder rejected or unavailable: {}",
                path.display()
            ),
        }
    }

    let registrar = PluginHotkeyRegistrar { app };
    if let Ok(mut runtime) = state.quick_note.lock() {
        let changed = register_startup_hotkey(&registrar, &mut runtime, &settings);
        if changed {
            if let Some(err) = runtime.last_error.as_deref() {
                eprintln!("[noteva-quick-note] {err}");
            }
        }
    } else {
        eprintln!("[noteva-quick-note] runtime lock poisoned during startup");
    };
}

fn validate_settings_target_dir(
    allowed: &AllowedPaths,
    target_dir: &str,
) -> Result<PathBuf, AppError> {
    let path = Path::new(target_dir);
    if is_root_or_parent_path(path) || canonicalizes_to_drive_root(path) {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_DRIVE_ROOT_MESSAGE.to_string(),
        ));
    }
    let canon = allowed.ensure(path).map_err(|err| match err {
        AppError::PathOutsideWorkspace(detail) => AppError::PathOutsideWorkspace(detail),
        _ => AppError::QuickNoteTargetInvalid(TARGET_UNAVAILABLE_MESSAGE.to_string()),
    })?;
    if is_drive_root(&canon) {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_DRIVE_ROOT_MESSAGE.to_string(),
        ));
    }
    if is_symlink_path(path) || !path.is_dir() || !canon.is_dir() {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_UNAVAILABLE_MESSAGE.to_string(),
        ));
    }
    Ok(canon)
}

fn resolve_save_target_dir(
    allowed: &AllowedPaths,
    target_dir: &str,
) -> Result<PathBuf, AppError> {
    let path = Path::new(target_dir);
    if is_root_or_parent_path(path) || canonicalizes_to_drive_root(path) {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_DRIVE_ROOT_MESSAGE.to_string(),
        ));
    }
    let canon = allowed.ensure(path).map_err(|err| match err {
        AppError::PathOutsideWorkspace(_) => AppError::QuickNoteTargetNotAuthorized,
        AppError::Io(io_err) => map_quick_note_io_error(io_err),
        other => other,
    })?;
    if is_drive_root(&canon) {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_DRIVE_ROOT_MESSAGE.to_string(),
        ));
    }
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            return Err(AppError::QuickNoteTargetMissing);
        }
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Err(AppError::QuickNoteTargetMissing);
        }
        Err(err) => return Err(map_quick_note_io_error(err)),
    }
    if !canon.is_dir() {
        return Err(AppError::QuickNoteTargetMissing);
    }
    Ok(canon)
}

fn map_quick_note_io_error(err: io::Error) -> AppError {
    if err.kind() == io::ErrorKind::PermissionDenied {
        return AppError::QuickNotePermissionDenied;
    }
    match err.raw_os_error() {
        Some(5) => AppError::QuickNotePermissionDenied,
        Some(32) | Some(33) => AppError::QuickNoteFileBusy,
        Some(39) | Some(112) => AppError::QuickNoteDiskFull,
        _ => AppError::Io(err),
    }
}

fn map_quick_note_app_error(err: AppError) -> AppError {
    match err {
        AppError::Io(io_err) => map_quick_note_io_error(io_err),
        other => other,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalParts {
    pub year: u16,
    pub month: u8,
    pub day: u8,
    pub hour: u8,
    pub minute: u8,
    pub second: u8,
}

impl LocalParts {
    fn format_date(&self) -> String {
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }

    fn format_time_hm(&self) -> String {
        format!("{:02}:{:02}", self.hour, self.minute)
    }

    fn new_file_name(&self) -> String {
        format!(
            "{:04}-{:02}-{:02}-{:02}{:02}{:02}.md",
            self.year, self.month, self.day, self.hour, self.minute, self.second
        )
    }

    fn daily_file_name(&self) -> String {
        format!("{:04}-{:02}-{:02}.md", self.year, self.month, self.day)
    }

    fn fallback_title(&self) -> String {
        format!(
            "速记 {:04}-{:02}-{:02} {:02}:{:02}",
            self.year, self.month, self.day, self.hour, self.minute
        )
    }
}

#[cfg(windows)]
mod windows_time {
    #[repr(C)]
    pub struct SystemTime {
        pub year: u16,
        pub month: u16,
        pub day_of_week: u16,
        pub day: u16,
        pub hour: u16,
        pub minute: u16,
        pub second: u16,
        pub milliseconds: u16,
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn GetLocalTime(system_time: *mut SystemTime);
    }
}

#[cfg(windows)]
pub fn local_now() -> LocalParts {
    let mut system_time = windows_time::SystemTime {
        year: 0,
        month: 0,
        day_of_week: 0,
        day: 0,
        hour: 0,
        minute: 0,
        second: 0,
        milliseconds: 0,
    };
    // SAFETY: GetLocalTime writes into the stack-allocated SYSTEMTIME buffer.
    unsafe { windows_time::GetLocalTime(&mut system_time) };
    LocalParts {
        year: system_time.year,
        month: system_time.month as u8,
        day: system_time.day as u8,
        hour: system_time.hour as u8,
        minute: system_time.minute as u8,
        second: system_time.second as u8,
    }
}

#[cfg(not(windows))]
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m as u32, d as u32)
}

#[cfg(not(windows))]
pub fn local_now() -> LocalParts {
    use std::time::{SystemTime, UNIX_EPOCH};
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0);
    let days = seconds.div_euclid(86_400);
    let rest = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    LocalParts {
        year: year.clamp(0, u16::MAX as i64) as u16,
        month: month as u8,
        day: day as u8,
        hour: (rest / 3_600) as u8,
        minute: ((rest % 3_600) / 60) as u8,
        second: (rest % 60) as u8,
    }
}

fn normalize_title(raw: &str) -> String {
    let mut text = raw.trim();
    while let Some(rest) = text.strip_prefix('#') {
        text = rest.trim_start();
    }
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut truncated: String = collapsed
        .chars()
        .take(QUICK_NOTE_TITLE_HEADING_MAX_CHARS)
        .collect();
    if collapsed.chars().count() > QUICK_NOTE_TITLE_HEADING_MAX_CHARS {
        truncated = truncated.trim_end().to_string();
    }
    truncated
}

fn normalize_body(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim_end();
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}\n")
    }
}

fn render_new_note(title_raw: &str, body_raw: &str, now: &LocalParts) -> String {
    let normalized_title = normalize_title(title_raw);
    let title = if normalized_title.is_empty() {
        now.fallback_title()
    } else {
        normalized_title
    };
    let body = normalize_body(body_raw);
    if body.is_empty() {
        format!("# {title}\n")
    } else {
        format!("# {title}\n\n{body}")
    }
}

fn append_block(now: &LocalParts, title_raw: &str, body_raw: &str) -> String {
    let title = normalize_title(title_raw);
    let body = normalize_body(body_raw);
    let mut heading = format!("## {}", now.format_time_hm());
    if !title.is_empty() {
        heading.push(' ');
        heading.push_str(&title);
    }
    if body.is_empty() {
        heading.push('\n');
        heading
    } else {
        format!("{heading}\n\n{body}")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DailyAppendPlan {
    content: String,
    encoding: &'static str,
    eol: &'static str,
}

fn plan_daily_append(
    existing: Option<&[u8]>,
    now: &LocalParts,
    title_raw: &str,
    body_raw: &str,
) -> Result<DailyAppendPlan, AppError> {
    let block = append_block(now, title_raw, body_raw);
    match existing {
        None => Ok(DailyAppendPlan {
            content: format!("# {}\n\n{block}", now.format_date()),
            encoding: "utf-8",
            eol: "lf",
        }),
        Some([]) => Ok(DailyAppendPlan {
            content: format!("# {}\n\n{block}", now.format_date()),
            encoding: "utf-8",
            eol: "lf",
        }),
        Some(raw) => {
            if raw.len() as u64 > QUICK_NOTE_DAILY_MAX_BYTES {
                return Err(AppError::QuickNoteDailyTooLarge);
            }
            let (decoded, encoding) =
                decode_text(raw, Path::new("daily.md")).map_err(|_| AppError::QuickNoteDailyUnreadable)?;
            let eol = if decoded.contains("\r\n") {
                "crlf"
            } else {
                "lf"
            };
            let normalized = decoded.replace("\r\n", "\n");
            let content = if normalized.is_empty() {
                format!("# {}\n\n{block}", now.format_date())
            } else {
                let base = normalized.trim_end_matches('\n');
                format!("{base}\n\n{block}")
            };
            Ok(DailyAppendPlan {
                content,
                encoding,
                eol,
            })
        }
    }
}

fn quick_note_candidate_within_cap(base: &str, candidate: &str) -> bool {
    if candidate == base {
        return true;
    }
    let stem = base.strip_suffix(".md").unwrap_or(base);
    candidate
        .strip_prefix(stem)
        .and_then(|rest| rest.strip_prefix(" ("))
        .and_then(|rest| rest.strip_suffix(").md"))
        .and_then(|digits| digits.parse::<u32>().ok())
        .map(|index| (2..=999).contains(&index))
        .unwrap_or(false)
}

fn next_quick_note_candidate(parent: &Path, base: &str) -> Result<String, AppError> {
    let candidate = unique_conflict_name(parent, base, "file").map_err(|err| match err {
        AppError::TrashConflict => AppError::NameConflict,
        other => other,
    })?;
    if quick_note_candidate_within_cap(base, &candidate) {
        Ok(candidate)
    } else {
        Err(AppError::NameConflict)
    }
}

fn create_new_quick_note_file(
    parent: &Path,
    base_file_name: &str,
    content: &[u8],
    link: &dyn Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
) -> Result<PathBuf, AppError> {
    let pending = prepare_new_file_temp(parent, content).map_err(map_quick_note_app_error)?;
    loop {
        let candidate = next_quick_note_candidate(parent, base_file_name)?;
        let target = parent.join(&candidate);
        match link(pending.path(), &target) {
            Ok(CreateOutcome::Created) => return Ok(target),
            Ok(CreateOutcome::AlreadyExists) => continue,
            Err(LinkError::Unsupported) => break,
        }
    }
    drop(pending);

    loop {
        let candidate = next_quick_note_candidate(parent, base_file_name)?;
        let target = parent.join(&candidate);
        match create_file_new_direct(&target, content).map_err(map_quick_note_app_error)? {
            CreateOutcome::Created => return Ok(target),
            CreateOutcome::AlreadyExists => continue,
        }
    }
}

fn create_exclusive_daily_file(
    parent: &Path,
    target: &Path,
    content: &[u8],
    link: &dyn Fn(&Path, &Path) -> Result<CreateOutcome, LinkError>,
) -> Result<CreateOutcome, AppError> {
    let pending = prepare_new_file_temp(parent, content).map_err(map_quick_note_app_error)?;
    match link(pending.path(), target) {
        Ok(outcome) => Ok(outcome),
        Err(LinkError::Unsupported) => {
            drop(pending);
            create_file_new_direct(target, content).map_err(map_quick_note_app_error)
        }
    }
}

fn append_daily_note_file_with<W>(
    parent: &Path,
    now: &LocalParts,
    title: &str,
    body: &str,
    rewrite: W,
) -> Result<(PathBuf, bool), AppError>
where
    W: Fn(&Path, &str, &str, &str, Option<&str>) -> Result<WriteDocumentPayload, AppError>,
{
    let target = parent.join(now.daily_file_name());
    let mut last_conflict: Option<AppError> = None;
    for attempt in 0..=1 {
        match fs::symlink_metadata(&target) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                let plan = plan_daily_append(None, now, title, body)?;
                match create_exclusive_daily_file(
                    parent,
                    &target,
                    plan.content.as_bytes(),
                    &publish_new_file_link,
                )? {
                    CreateOutcome::Created => return Ok((target, true)),
                    CreateOutcome::AlreadyExists => {
                        if attempt == 0 {
                            continue;
                        }
                        return Err(AppError::ExternalConflict {
                            disk_sha256: String::new(),
                        });
                    }
                }
            }
            Err(err) => return Err(map_quick_note_io_error(err)),
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(AppError::QuickNoteTargetNotAuthorized);
                }
                if meta.is_dir() {
                    return Err(AppError::Io(io::Error::other(format!(
                        "Not a file: {}",
                        target.display()
                    ))));
                }
                if meta.len() > QUICK_NOTE_DAILY_MAX_BYTES {
                    return Err(AppError::QuickNoteDailyTooLarge);
                }
                let raw = match fs::read(&target) {
                    Ok(raw) => raw,
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        if attempt == 0 {
                            continue;
                        }
                        return Err(map_quick_note_io_error(err));
                    }
                    Err(err) => return Err(map_quick_note_io_error(err)),
                };
                if raw.len() as u64 > QUICK_NOTE_DAILY_MAX_BYTES {
                    return Err(AppError::QuickNoteDailyTooLarge);
                }
                let plan = plan_daily_append(Some(&raw), now, title, body)?;
                let sha = sha256_hex(&raw);
                match rewrite(&target, &plan.content, plan.eol, plan.encoding, Some(&sha)) {
                    Ok(_) => return Ok((target, false)),
                    Err(AppError::ExternalConflict { disk_sha256 }) => {
                        last_conflict = Some(AppError::ExternalConflict { disk_sha256 });
                        if attempt == 0 {
                            continue;
                        }
                        return Err(last_conflict.unwrap());
                    }
                    Err(AppError::Io(err)) => return Err(map_quick_note_io_error(err)),
                    Err(other) => return Err(other),
                }
            }
        }
    }
    Err(last_conflict.unwrap_or_else(|| AppError::ExternalConflict {
        disk_sha256: String::new(),
    }))
}

fn append_daily_note_file(
    parent: &Path,
    now: &LocalParts,
    title: &str,
    body: &str,
) -> Result<(PathBuf, bool), AppError> {
    append_daily_note_file_with(parent, now, title, body, |target, content, eol, encoding, sha| {
        write_file_atomic(target, content, eol, encoding, sha)
    })
}

fn save_quick_note_core(
    app: &AppHandle,
    title: &str,
    body: &str,
) -> Result<QuickNoteSaved, AppError> {
    let state = app.state::<AppState>();
    let settings = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        let raw = db.get_quick_note_settings()?;
        raw.as_deref()
            .and_then(parse_quick_note_settings)
            .unwrap_or_else(default_quick_note_settings)
    };
    let target_dir = settings.target_dir.ok_or(AppError::QuickNoteNoTarget)?;
    if target_dir.is_empty() {
        return Err(AppError::QuickNoteNoTarget);
    }
    if title.trim().is_empty() && body.trim().is_empty() {
        return Err(AppError::QuickNoteEmpty);
    }
    if title.chars().count() > QUICK_NOTE_TITLE_MAX_CHARS
        || body.len() > QUICK_NOTE_CONTENT_MAX_BYTES
    {
        return Err(AppError::QuickNoteContentTooLarge);
    }
    let now = local_now();
    let canonical_dir = {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        resolve_save_target_dir(&allowed, &target_dir)?
    };
    let _write_guard = state
        .quick_note_write
        .lock()
        .map_err(|_| AppError::LockPoisoned)?;

    let (file_path, created) = match settings.save_mode {
        QuickNoteSaveMode::NewFile => {
            let content = render_new_note(title, body, &now);
            let base = now.new_file_name();
            let path = create_new_quick_note_file(
                &canonical_dir,
                &base,
                content.as_bytes(),
                &publish_new_file_link,
            )?;
            (path, true)
        }
        QuickNoteSaveMode::Append => append_daily_note_file(&canonical_dir, &now, title, body)?,
    };

    let file_name = file_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string();
    let display_path = display_root_path(&file_path);
    match state.db.lock() {
        Ok(db) => {
            if let Err(err) = db.delete_quick_note_draft() {
                eprintln!("[noteva-quick-note] clear draft after save failed: {err}");
            }
            if let Err(err) = db.record_recent_file(&display_path, &file_name) {
                eprintln!("[noteva-quick-note] record recent quick note failed: {err}");
            }
        }
        Err(_) => eprintln!("[noteva-quick-note] database lock poisoned after save"),
    }

    Ok(QuickNoteSaved {
        path: display_path,
        file_name,
        target_dir,
        mode: settings.save_mode,
        created,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuickNoteWindowPlan {
    pub create: bool,
    pub show: bool,
    pub unminimize: bool,
    pub focus: bool,
    pub emit_show: bool,
    pub recenter: bool,
}

/// Pure decision table for showing the singleton quick-note window.
pub fn plan_quick_note_window(
    exists: bool,
    visible: bool,
    on_screen: bool,
) -> QuickNoteWindowPlan {
    if !exists {
        QuickNoteWindowPlan {
            create: true,
            show: true,
            unminimize: false,
            focus: true,
            emit_show: true,
            recenter: true,
        }
    } else if !visible {
        QuickNoteWindowPlan {
            create: false,
            show: true,
            unminimize: true,
            focus: true,
            emit_show: true,
            recenter: !on_screen,
        }
    } else {
        QuickNoteWindowPlan {
            create: false,
            show: false,
            unminimize: true,
            focus: true,
            emit_show: true,
            recenter: !on_screen,
        }
    }
}

fn overlaps_work_area(rect: (i32, i32, u32, u32), area: (i32, i32, u32, u32)) -> bool {
    let (x, y, width, height) = rect;
    let (left, top, area_width, area_height) = area;
    let monitor_right = left as i64 + area_width as i64;
    let monitor_bottom = top as i64 + area_height as i64;
    let window_right = x as i64 + width as i64;
    let window_bottom = y as i64 + height as i64;
    let overlap_x = (monitor_right.min(window_right) - (left as i64).max(x as i64)).max(0);
    let overlap_y = (monitor_bottom.min(window_bottom) - (top as i64).max(y as i64)).max(0);
    overlap_x >= MIN_VISIBLE_OVERLAP && overlap_y >= MIN_VISIBLE_OVERLAP
}

fn quick_note_window_on_screen(window: &WebviewWindow, app: &AppHandle) -> bool {
    let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return false;
    };
    let monitors = app.available_monitors().unwrap_or_default();
    let rect = (position.x, position.y, size.width, size.height);
    monitors.iter().any(|monitor| {
        let area = monitor.work_area();
        overlaps_work_area(
            rect,
            (
                area.position.x,
                area.position.y,
                area.size.width,
                area.size.height,
            ),
        )
    })
}

fn quick_note_target_monitor(app: &AppHandle) -> Option<tauri::Monitor> {
    if let Some(main) = app.get_webview_window("main") {
        if let Ok(Some(monitor)) = main.current_monitor() {
            return Some(monitor);
        }
    }
    if let Ok(Some(monitor)) = app.primary_monitor() {
        return Some(monitor);
    }
    app.available_monitors()
        .ok()
        .and_then(|mut monitors| {
            if monitors.is_empty() {
                None
            } else {
                Some(monitors.remove(0))
            }
        })
}

fn quick_note_center_on_monitor(monitor: &tauri::Monitor) -> (i32, i32) {
    let area = monitor.work_area();
    let scale = monitor.scale_factor().max(0.1);
    let width = (QUICK_NOTE_WIDTH * scale).round() as i64;
    let height = (QUICK_NOTE_HEIGHT * scale).round() as i64;
    let left = area.position.x as i64;
    let top = area.position.y as i64;
    let area_width = area.size.width as i64;
    let area_height = area.size.height as i64;
    let x = left + ((area_width - width) / 2).max(0);
    let y = top + ((area_height - height) / 2).max(0);
    (
        x.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
        y.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
    )
}

fn quick_note_center_logical(monitor: &tauri::Monitor) -> (f64, f64) {
    let scale = monitor.scale_factor().max(0.1);
    let (x, y) = quick_note_center_on_monitor(monitor);
    (x as f64 / scale, y as f64 / scale)
}

fn recenter_quick_note_window(app: &AppHandle, window: &WebviewWindow) {
    if let Some(monitor) = quick_note_target_monitor(app) {
        let (x, y) = quick_note_center_on_monitor(&monitor);
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
}

fn map_window_error(err: tauri::Error) -> AppError {
    AppError::Io(io::Error::other(err.to_string()))
}

fn build_quick_note_window(app: &AppHandle) -> Result<WebviewWindow, AppError> {
    let mut builder = WebviewWindowBuilder::new(
        app,
        QUICK_NOTE_WINDOW_LABEL,
        WebviewUrl::App(QUICK_NOTE_HTML.into()),
    )
    .title(QUICK_NOTE_WINDOW_TITLE)
    .inner_size(QUICK_NOTE_WIDTH, QUICK_NOTE_HEIGHT)
    .min_inner_size(QUICK_NOTE_MIN_WIDTH, QUICK_NOTE_MIN_HEIGHT)
    .resizable(true)
    .decorations(false)
    .shadow(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(true)
    .focused(true);
    if let Some(monitor) = quick_note_target_monitor(app) {
        let (x, y) = quick_note_center_logical(&monitor);
        builder = builder.position(x, y);
    } else {
        builder = builder.center();
    }
    builder.build().map_err(map_window_error)
}

fn show_or_create_quick_note(app: &AppHandle) -> Result<(), AppError> {
    if let Some(window) = app.get_webview_window(QUICK_NOTE_WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(false);
        let on_screen = quick_note_window_on_screen(&window, app);
        let plan = plan_quick_note_window(true, visible, on_screen);
        if plan.recenter {
            recenter_quick_note_window(app, &window);
        }
        if plan.unminimize {
            let _ = window.unminimize();
        }
        if plan.show {
            let _ = window.show();
        }
        if plan.focus {
            let _ = window.set_focus();
        }
        if plan.emit_show {
            let _ = app.emit_to(QUICK_NOTE_WINDOW_LABEL, EVENT_QUICK_NOTE_SHOW, ());
        }
        return Ok(());
    }

    {
        let state = app.state::<AppState>();
        let mut runtime = state.quick_note.lock().map_err(|_| AppError::LockPoisoned)?;
        if runtime.creating {
            return Ok(());
        }
        runtime.creating = true;
    }
    let build_result = build_quick_note_window(app);
    {
        let state = app.state::<AppState>();
        if let Ok(mut runtime) = state.quick_note.lock() {
            runtime.creating = false;
        };
    }
    let window = build_result?;
    let _ = window.show();
    let _ = window.set_focus();
    let _ = app.emit_to(QUICK_NOTE_WINDOW_LABEL, EVENT_QUICK_NOTE_SHOW, ());
    Ok(())
}

pub fn toggle_quick_note(app: &AppHandle) -> Result<(), AppError> {
    show_or_create_quick_note(app)
}

#[tauri::command]
pub fn get_quick_note_settings(
    state: State<'_, AppState>,
) -> Result<QuickNoteSettings, AppError> {
    let raw = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.get_quick_note_settings()?
    };
    Ok(raw
        .as_deref()
        .and_then(parse_quick_note_settings)
        .unwrap_or_else(default_quick_note_settings))
}

#[tauri::command]
pub fn set_quick_note_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: QuickNoteSettings,
) -> Result<QuickNoteSettings, AppError> {
    let normalized = normalize_quick_note_settings_input(settings)?;
    if let Some(target_dir) = normalized.target_dir.as_deref() {
        let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        validate_settings_target_dir(&allowed, target_dir)?;
    }
    let json = serde_json::to_string(&normalized)
        .map_err(|err| AppError::Io(io::Error::other(err.to_string())))?;

    let (apply_result, status) = {
        let mut runtime = state.quick_note.lock().map_err(|_| AppError::LockPoisoned)?;
        let registrar = PluginHotkeyRegistrar { app: &app };
        let result = apply_quick_note_settings(&registrar, &mut runtime, &normalized, || {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.set_quick_note_settings(&json)
        });
        (result, runtime_status(&runtime))
    };

    match apply_result {
        Ok(status_changed) => {
            let _ = app.emit(EVENT_QUICK_NOTE_SETTINGS_CHANGED, &normalized);
            if status_changed {
                let _ = app.emit(EVENT_QUICK_NOTE_STATUS_CHANGED, &status);
            }
            Ok(normalized)
        }
        Err(failure) => {
            if failure.status_changed {
                let _ = app.emit(EVENT_QUICK_NOTE_STATUS_CHANGED, &status);
            }
            Err(failure.error)
        }
    }
}

#[tauri::command]
pub fn get_quick_note_runtime_status(
    state: State<'_, AppState>,
) -> Result<QuickNoteRuntimeStatus, AppError> {
    let runtime = state.quick_note.lock().map_err(|_| AppError::LockPoisoned)?;
    Ok(runtime_status(&runtime))
}

#[tauri::command]
pub async fn pick_quick_note_folder(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<AuthorizedPath>, AppError> {
    let dialog_app = app.clone();
    let chosen = picker::run_dialog(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("选择速记保存文件夹")
            .blocking_pick_folder()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;
    let Some(path) = chosen else {
        return Ok(None);
    };
    if is_root_or_parent_path(&path) || canonicalizes_to_drive_root(&path) {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_DRIVE_ROOT_MESSAGE.to_string(),
        ));
    }
    if is_symlink_path(&path) || !path.is_dir() {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_UNAVAILABLE_MESSAGE.to_string(),
        ));
    }
    picker::grant_chosen_with(&state, Some(path), false)
}

fn prepare_quick_notes_subfolder(
    allowed: &mut AllowedPaths,
    folder_path: &str,
) -> Result<AuthorizedPath, AppError> {
    let invalid = || AppError::QuickNoteTargetInvalid(TARGET_INVALID_MESSAGE.to_string());
    let folder = Path::new(folder_path);
    if is_root_or_parent_path(folder) || canonicalizes_to_drive_root(folder) {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_DRIVE_ROOT_MESSAGE.to_string(),
        ));
    }
    let folder_canon = allowed.ensure(folder).map_err(|_| invalid())?;
    if is_drive_root(&folder_canon) {
        return Err(AppError::QuickNoteTargetInvalid(
            TARGET_DRIVE_ROOT_MESSAGE.to_string(),
        ));
    }
    if is_symlink_path(folder) || !folder_canon.is_dir() {
        return Err(invalid());
    }
    let candidate = folder_canon.join("速记");
    if is_symlink_path(&candidate) {
        return Err(invalid());
    }
    match fs::symlink_metadata(&candidate) {
        Ok(meta) if !meta.is_dir() => return Err(invalid()),
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(map_quick_note_io_error(err)),
    }
    let planned = allowed
        .grant_planned_folder(&candidate)
        .map_err(|_| invalid())?;
    match fs::symlink_metadata(&planned) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            allowed.revoke(&planned);
            return Err(invalid());
        }
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if let Err(err) = fs::create_dir(&planned) {
                allowed.revoke(&planned);
                return Err(map_quick_note_io_error(err));
            }
        }
        Err(err) => {
            allowed.revoke(&planned);
            return Err(map_quick_note_io_error(err));
        }
    }
    let final_dir = fs::canonicalize(&planned).unwrap_or(planned);
    Ok(AuthorizedPath {
        path: display_root_path(&final_dir),
        is_dir: true,
        name: "速记".to_string(),
    })
}

#[tauri::command]
pub fn use_open_folder_quick_notes(
    state: State<'_, AppState>,
    folder_path: String,
) -> Result<AuthorizedPath, AppError> {
    let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
    prepare_quick_notes_subfolder(&mut allowed, &folder_path)
}

#[tauri::command]
pub async fn save_quick_note(
    app: AppHandle,
    title: String,
    body: String,
) -> Result<QuickNoteSaved, AppError> {
    let handle = app.clone();
    let saved = run_blocking(move || save_quick_note_core(&handle, &title, &body)).await?;
    let _ = app.emit(EVENT_QUICK_NOTE_SAVED, &saved);
    Ok(saved)
}

#[tauri::command]
pub fn get_quick_note_draft(
    state: State<'_, AppState>,
) -> Result<Option<QuickNoteDraft>, AppError> {
    let raw = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.get_quick_note_draft()?
    };
    Ok(raw.as_deref().and_then(parse_quick_note_draft))
}

fn serialize_quick_note_draft(
    title: String,
    body: String,
    updated_at: i64,
) -> Result<Option<String>, AppError> {
    if title.trim().is_empty() && body.trim().is_empty() {
        return Ok(None);
    }
    let draft = QuickNoteDraft {
        v: 1,
        title,
        body,
        updated_at,
    };
    let json = serde_json::to_string(&draft)
        .map_err(|err| AppError::Io(io::Error::other(err.to_string())))?;
    if json.len() > QUICK_NOTE_DRAFT_MAX_BYTES {
        return Ok(None);
    }
    Ok(Some(json))
}

#[tauri::command]
pub fn save_quick_note_draft(
    state: State<'_, AppState>,
    title: String,
    body: String,
) -> Result<(), AppError> {
    let Some(json) = serialize_quick_note_draft(title, body, now_ms())? else {
        return Ok(());
    };
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.set_quick_note_draft(&json)?;
    Ok(())
}

#[tauri::command]
pub fn clear_quick_note_draft(state: State<'_, AppState>) -> Result<(), AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    db.delete_quick_note_draft()?;
    Ok(())
}

#[tauri::command]
pub fn show_quick_note_window(app: AppHandle) -> Result<(), AppError> {
    show_or_create_quick_note(&app)
}

#[tauri::command]
pub fn hide_quick_note_window(window: WebviewWindow) -> Result<(), AppError> {
    if window.label() != QUICK_NOTE_WINDOW_LABEL {
        return Ok(());
    }
    window.hide().map_err(map_window_error)
}

#[tauri::command]
pub fn begin_quick_note_drag(window: WebviewWindow) -> Result<(), AppError> {
    if window.label() != QUICK_NOTE_WINDOW_LABEL {
        return Ok(());
    }
    window.start_dragging().map_err(map_window_error)
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};
    use std::thread;

    use encoding_rs::GB18030;
    use serde_json::json;

    use super::*;

    fn error_code(err: &AppError) -> String {
        serde_json::to_value(err).unwrap()["code"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn error_message(err: &AppError) -> String {
        serde_json::to_value(err).unwrap()["message"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn settings(
        enabled: bool,
        shortcut: Option<&str>,
        target_dir: Option<&str>,
        save_mode: QuickNoteSaveMode,
    ) -> QuickNoteSettings {
        QuickNoteSettings {
            v: 1,
            enabled,
            shortcut: shortcut.map(str::to_string),
            target_dir: target_dir.map(str::to_string),
            save_mode,
        }
    }

    fn shortcut(chord: &str) -> Shortcut {
        chord_to_shortcut(chord).unwrap()
    }

    fn runtime_with(chord: &str) -> QuickNoteRuntime {
        QuickNoteRuntime {
            active_chord: Some(chord.to_string()),
            registered: Some(shortcut(chord)),
            last_error: None,
            creating: false,
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum HotkeyCall {
        Register(Shortcut),
        Unregister(Shortcut),
        UnregisterAll,
    }

    struct FakeRegistrar {
        calls: RefCell<Vec<HotkeyCall>>,
        register_results: RefCell<VecDeque<Result<(), String>>>,
        unregister_results: RefCell<VecDeque<Result<(), String>>>,
        unregister_all_results: RefCell<VecDeque<Result<(), String>>>,
        register_failure: RefCell<Option<String>>,
    }

    impl FakeRegistrar {
        fn new() -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                register_results: RefCell::new(VecDeque::new()),
                unregister_results: RefCell::new(VecDeque::new()),
                unregister_all_results: RefCell::new(VecDeque::new()),
                register_failure: RefCell::new(None),
            }
        }

        fn with_failing_register(message: &str) -> Self {
            let fake = Self::new();
            *fake.register_failure.borrow_mut() = Some(message.to_string());
            fake
        }

        fn push_register_result(&self, result: Result<(), String>) {
            self.register_results.borrow_mut().push_back(result);
        }

        fn push_unregister_all_result(&self, result: Result<(), String>) {
            self.unregister_all_results.borrow_mut().push_back(result);
        }

        fn calls(&self) -> Vec<HotkeyCall> {
            self.calls.borrow().clone()
        }
    }

    impl HotkeyRegistrar for FakeRegistrar {
        fn register(&self, shortcut: Shortcut) -> Result<(), String> {
            self.calls
                .borrow_mut()
                .push(HotkeyCall::Register(shortcut));
            if let Some(result) = self.register_results.borrow_mut().pop_front() {
                return result;
            }
            match self.register_failure.borrow().as_deref() {
                Some(message) => Err(message.to_string()),
                None => Ok(()),
            }
        }

        fn unregister(&self, shortcut: Shortcut) -> Result<(), String> {
            self.calls
                .borrow_mut()
                .push(HotkeyCall::Unregister(shortcut));
            self.unregister_results
                .borrow_mut()
                .pop_front()
                .unwrap_or(Ok(()))
        }

        fn unregister_all(&self) -> Result<(), String> {
            self.calls.borrow_mut().push(HotkeyCall::UnregisterAll);
            self.unregister_all_results
                .borrow_mut()
                .pop_front()
                .unwrap_or(Ok(()))
        }
    }

    #[test]
    fn settings_default_serialization_parse_and_normalize() {
        let default = default_quick_note_settings();
        assert_eq!(
            serde_json::to_value(&default).unwrap(),
            json!({
                "v": 1,
                "enabled": false,
                "shortcut": "Mod+Alt+N",
                "targetDir": null,
                "saveMode": "newFile"
            })
        );
        let raw = serde_json::to_string(&default).unwrap();
        assert_eq!(parse_quick_note_settings(&raw), Some(default.clone()));

        for bad in [
            "",
            "not json",
            r#"{"v":2,"enabled":false,"shortcut":null,"targetDir":null,"saveMode":"newFile"}"#,
            r#"{"v":1,"enabled":false,"shortcut":null,"targetDir":null,"saveMode":"x"}"#,
            r#"{"v":1,"enabled":false,"shortcut":"Bad+","targetDir":null,"saveMode":"newFile"}"#,
            r#"{"v":1,"enabled":false,"shortcut":123,"targetDir":null,"saveMode":"newFile"}"#,
            r#"{"v":1,"enabled":false,"shortcut":null,"targetDir":"","saveMode":"newFile"}"#,
            r#"{"v":1,"enabled":false,"shortcut":"Mod+Alt+*","targetDir":null,"saveMode":"newFile"}"#,
        ] {
            assert!(parse_quick_note_settings(bad).is_none(), "input: {bad}");
        }

        let null_shortcut = r#"{"v":1,"enabled":true,"shortcut":null,"targetDir":null,"saveMode":"newFile","futureField":1}"#;
        let parsed = parse_quick_note_settings(null_shortcut).unwrap();
        assert!(!parsed.enabled);
        assert_eq!(parsed.shortcut, None);
        assert_eq!(parsed.save_mode, QuickNoteSaveMode::NewFile);

        let normalized = normalize_quick_note_settings_input(QuickNoteSettings {
            v: 2,
            enabled: true,
            shortcut: None,
            target_dir: Some(String::new()),
            save_mode: QuickNoteSaveMode::Append,
        })
        .unwrap();
        assert_eq!(normalized.v, 1);
        assert!(!normalized.enabled);
        assert_eq!(normalized.target_dir, None);
        assert_eq!(normalized.save_mode, QuickNoteSaveMode::Append);

        let invalid_target = normalize_quick_note_settings_input(settings(
            false,
            Some("Mod+Alt+N"),
            Some("relative/folder"),
            QuickNoteSaveMode::NewFile,
        ))
        .unwrap_err();
        assert_eq!(error_code(&invalid_target), "QUICK_NOTE_INVALID_SETTINGS");

        let unsupported = normalize_quick_note_settings_input(settings(
            true,
            Some("Mod+Alt+*"),
            None,
            QuickNoteSaveMode::NewFile,
        ))
        .unwrap_err();
        assert_eq!(
            error_code(&unsupported),
            "QUICK_NOTE_SHORTCUT_UNSUPPORTED"
        );

        let saved = QuickNoteSaved {
            path: "C:/notes/2026-12-28-143205.md".to_string(),
            file_name: "2026-12-28-143205.md".to_string(),
            target_dir: "C:/notes".to_string(),
            mode: QuickNoteSaveMode::Append,
            created: true,
        };
        let saved_json = serde_json::to_value(&saved).unwrap();
        assert_eq!(saved_json["targetDir"], "C:/notes");
        assert_eq!(saved_json["fileName"], "2026-12-28-143205.md");
        assert_eq!(saved_json["mode"], "append");
        let status = QuickNoteRuntimeStatus {
            hotkey_active: true,
            last_error: None,
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({"hotkeyActive": true, "lastError": null})
        );
    }

    #[test]
    fn chord_validation_and_shortcut_mapping() {
        for invalid in [
            "",
            "Alt+Mod+N",
            "Mod+Mod+N",
            "N",
            "Shift+N",
            "mod+Alt+N",
            "Mod+Alt+Unknown",
            "Mod+Alt+Alt+N",
            "Mod+Alt+\\+",
            "Mod+Alt+F13",
            "Mod+BracketLeft",
            "Mod+Backquote",
        ] {
            assert!(!is_valid_chord(invalid), "expected invalid: {invalid}");
        }
        for valid in [
            "Mod+Alt+N",
            "Shift+F9",
            "F9",
            "Mod+Shift+Space",
            "Alt+-",
            "Mod+Alt+Enter",
            "Alt+=",
            "Mod+[",
        ] {
            assert!(is_valid_chord(valid), "expected valid: {valid}");
        }
        assert_eq!(shortcut("Mod+[").key, Code::BracketLeft);

        let first = shortcut("Mod+Alt+N");
        assert_eq!(first.mods, Modifiers::CONTROL | Modifiers::ALT);
        assert_eq!(first.key, Code::KeyN);

        let shift_f9 = shortcut("Shift+F9");
        assert_eq!(shift_f9.mods, Modifiers::SHIFT);
        assert_eq!(shift_f9.key, Code::F9);

        let bare_f9 = shortcut("F9");
        assert!(bare_f9.mods.is_empty());
        assert_eq!(bare_f9.key, Code::F9);

        assert_eq!(shortcut("Mod+Alt+ArrowLeft").key, Code::ArrowLeft);
        assert_eq!(shortcut("Mod+Shift+Space").key, Code::Space);
        assert_eq!(
            shortcut("Mod+Shift+Space").mods,
            Modifiers::CONTROL | Modifiers::SHIFT
        );
        let alt_minus = shortcut("Alt+-");
        assert_eq!(alt_minus.mods, Modifiers::ALT);
        assert_eq!(alt_minus.key, Code::Minus);
        assert_eq!(shortcut("Mod+Alt+Enter").key, Code::Enter);
        for (chord, code) in [
            ("Mod+Alt+ArrowUp", Code::ArrowUp),
            ("Mod+Alt+ArrowDown", Code::ArrowDown),
            ("Mod+Alt+ArrowRight", Code::ArrowRight),
            ("Mod+Alt+Escape", Code::Escape),
            ("Mod+Alt+Tab", Code::Tab),
            ("Mod+Alt+Backspace", Code::Backspace),
            ("Mod+Alt+Delete", Code::Delete),
            ("Mod+Alt+Home", Code::Home),
            ("Mod+Alt+End", Code::End),
            ("Mod+Alt+PageUp", Code::PageUp),
            ("Mod+Alt+PageDown", Code::PageDown),
            ("Mod+Alt+Insert", Code::Insert),
            ("Mod+Alt+=", Code::Equal),
            ("Mod+Alt+]", Code::BracketRight),
            ("Mod+Alt+\\", Code::Backslash),
            ("Mod+Alt+/", Code::Slash),
            ("Mod+Alt+;", Code::Semicolon),
            ("Mod+Alt+'", Code::Quote),
            ("Mod+Alt+,", Code::Comma),
            ("Mod+Alt+.", Code::Period),
            ("Mod+Alt+`", Code::Backquote),
            ("Mod+Alt+0", Code::Digit0),
            ("Mod+Alt+9", Code::Digit9),
        ] {
            assert_eq!(shortcut(chord).key, code, "chord: {chord}");
        }

        let star = chord_to_shortcut("Mod+Alt+*").unwrap_err();
        assert_eq!(error_code(&star), "QUICK_NOTE_SHORTCUT_UNSUPPORTED");
        for unsupported in [
            "Super+N",
            "Win+N",
            "Meta+N",
            "Cmd+N",
            "Command+N",
            "OS+N",
            "cmd+n",
            "super+n",
            "win+n",
            "meta+N",
            " SUPER+N ",
            "Cmd+*",
        ] {
            let err = chord_to_shortcut(unsupported).unwrap_err();
            assert_eq!(
                error_code(&err),
                "QUICK_NOTE_SHORTCUT_UNSUPPORTED",
                "chord: {unsupported}"
            );
            assert_eq!(
                error_message(&err),
                "该快捷键无法注册为全局快捷键，请换一个组合键",
                "chord: {unsupported}"
            );

            let normalized_err = normalize_quick_note_settings_input(settings(
                true,
                Some(unsupported),
                None,
                QuickNoteSaveMode::NewFile,
            ))
            .unwrap_err();
            assert_eq!(
                error_code(&normalized_err),
                "QUICK_NOTE_SHORTCUT_UNSUPPORTED",
                "normalize chord: {unsupported}"
            );

            let raw = serde_json::to_string(&settings(
                true,
                Some(unsupported),
                None,
                QuickNoteSaveMode::NewFile,
            ))
            .unwrap();
            assert!(
                parse_quick_note_settings(&raw).is_none(),
                "parse chord: {unsupported}"
            );
        }
        for invalid in [
            "N",
            "Mod+Alt+Unknown",
            "Mod+Alt+F13",
            "shift+F9",
            "Ctrl+N",
            "Mod+N+Shift",
        ] {
            let err = chord_to_shortcut(invalid).unwrap_err();
            assert_eq!(
                error_code(&err),
                "QUICK_NOTE_INVALID_SETTINGS",
                "chord: {invalid}"
            );
        }
    }

    #[test]
    fn startup_hotkey_registration_and_status() {
        let registrar = FakeRegistrar::new();
        let mut runtime = QuickNoteRuntime::default();
        assert!(!register_startup_hotkey(
            &registrar,
            &mut runtime,
            &default_quick_note_settings()
        ));
        assert!(registrar.calls().is_empty());
        assert_eq!(runtime.active_chord, None);
        assert_eq!(runtime.registered, None);

        let enabled = settings(
            true,
            Some("Mod+Alt+N"),
            None,
            QuickNoteSaveMode::NewFile,
        );
        assert!(register_startup_hotkey(&registrar, &mut runtime, &enabled));
        assert_eq!(
            registrar.calls(),
            vec![HotkeyCall::Register(shortcut("Mod+Alt+N"))]
        );
        assert_eq!(runtime.active_chord.as_deref(), Some("Mod+Alt+N"));
        assert_eq!(runtime.registered, Some(shortcut("Mod+Alt+N")));
        assert_eq!(runtime.last_error, None);
        assert!(runtime_status(&runtime).hotkey_active);

        let failing = FakeRegistrar::with_failing_register(
            "HotKey already registered: HotKey { mods: CONTROL | ALT, key: KeyN }",
        );
        let mut runtime = QuickNoteRuntime::default();
        assert!(register_startup_hotkey(&failing, &mut runtime, &enabled));
        assert_eq!(failing.calls().len(), 1);
        assert_eq!(runtime.active_chord, None);
        assert_eq!(runtime.registered, None);
        let last_error = runtime.last_error.unwrap();
        assert!(last_error.contains("启动时全局快捷键注册失败"));
        assert!(last_error.contains("快捷键已被其他应用占用"));

        let unsupported_registrar = FakeRegistrar::new();
        let mut runtime = QuickNoteRuntime::default();
        let unsupported = settings(
            true,
            Some("Super+N"),
            None,
            QuickNoteSaveMode::NewFile,
        );
        assert!(register_startup_hotkey(
            &unsupported_registrar,
            &mut runtime,
            &unsupported
        ));
        assert!(unsupported_registrar.calls().is_empty());
        assert_eq!(runtime.active_chord, None);
        assert!(runtime
            .last_error
            .unwrap()
            .contains("该快捷键无法注册为全局快捷键"));
    }

    #[test]
    fn settings_apply_enable_and_idempotent_repeat() {
        let registrar = FakeRegistrar::new();
        let mut runtime = QuickNoteRuntime::default();
        let stored = RefCell::new(None::<QuickNoteSettings>);
        let writes = Cell::new(0usize);
        let target = settings(
            true,
            Some("Mod+Alt+N"),
            None,
            QuickNoteSaveMode::NewFile,
        );

        let changed = apply_quick_note_settings(&registrar, &mut runtime, &target, || {
            writes.set(writes.get() + 1);
            *stored.borrow_mut() = Some(target.clone());
            Ok(())
        })
        .unwrap();
        assert!(changed);
        assert_eq!(
            registrar.calls(),
            vec![HotkeyCall::Register(shortcut("Mod+Alt+N"))]
        );
        assert_eq!(runtime.active_chord.as_deref(), Some("Mod+Alt+N"));
        assert_eq!(runtime.registered, Some(shortcut("Mod+Alt+N")));
        assert_eq!(writes.get(), 1);
        assert_eq!(stored.borrow().as_ref(), Some(&target));

        let changed_again = apply_quick_note_settings(&registrar, &mut runtime, &target, || {
            writes.set(writes.get() + 1);
            Ok(())
        })
        .unwrap();
        assert!(!changed_again);
        assert_eq!(registrar.calls().len(), 1);
        assert_eq!(writes.get(), 2);
    }

    #[test]
    fn settings_apply_enable_failure_leaves_no_state_or_db_change() {
        let registrar = FakeRegistrar::with_failing_register(
            "HotKey already registered: HotKey { mods: CONTROL | ALT, key: KeyN }",
        );
        let mut runtime = QuickNoteRuntime::default();
        let writes = Cell::new(0usize);
        let target = settings(
            true,
            Some("Mod+Alt+N"),
            None,
            QuickNoteSaveMode::NewFile,
        );
        let failure = apply_quick_note_settings(&registrar, &mut runtime, &target, || {
            writes.set(writes.get() + 1);
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error_code(&failure.error), "QUICK_NOTE_SHORTCUT_TAKEN");
        assert!(!failure.status_changed);
        assert_eq!(registrar.calls().len(), 1);
        assert_eq!(writes.get(), 0);
        assert_eq!(runtime.active_chord, None);
        assert_eq!(runtime.registered, None);

        let unsupported_registrar =
            FakeRegistrar::with_failing_register("Failed to register hotkey: unsupported");
        let mut runtime = QuickNoteRuntime::default();
        let failure =
            apply_quick_note_settings(&unsupported_registrar, &mut runtime, &target, || Ok(()))
                .unwrap_err();
        assert_eq!(
            error_code(&failure.error),
            "QUICK_NOTE_SHORTCUT_UNSUPPORTED"
        );
    }

    #[test]
    fn settings_apply_replace_failure_rolls_back_old_shortcut() {
        let old_chord = "Mod+Alt+N";
        let new_chord = "Mod+Alt+M";
        let old = shortcut(old_chord);
        let new = shortcut(new_chord);
        let registrar = FakeRegistrar::new();
        registrar.push_register_result(Err(
            "HotKey already registered: HotKey { mods: CONTROL | ALT, key: KeyM }".to_string(),
        ));
        registrar.push_register_result(Ok(()));
        let mut runtime = runtime_with(old_chord);
        let writes = Cell::new(0usize);
        let target = settings(
            true,
            Some(new_chord),
            None,
            QuickNoteSaveMode::NewFile,
        );
        let failure = apply_quick_note_settings(&registrar, &mut runtime, &target, || {
            writes.set(writes.get() + 1);
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error_code(&failure.error), "QUICK_NOTE_SHORTCUT_TAKEN");
        assert!(!failure.status_changed);
        assert_eq!(
            registrar.calls(),
            vec![
                HotkeyCall::Unregister(old),
                HotkeyCall::Register(new),
                HotkeyCall::Register(old),
            ]
        );
        assert_eq!(runtime.active_chord.as_deref(), Some(old_chord));
        assert_eq!(runtime.registered, Some(old));
        assert_eq!(runtime.last_error, None);
        assert_eq!(writes.get(), 0);
    }

    #[test]
    fn settings_apply_replace_rollback_failure_surfaces_error() {
        let old_chord = "Mod+Alt+N";
        let new_chord = "Mod+Alt+M";
        let old = shortcut(old_chord);
        let new = shortcut(new_chord);
        let registrar = FakeRegistrar::new();
        registrar.push_register_result(Err(
            "HotKey already registered: HotKey { mods: CONTROL | ALT, key: KeyM }".to_string(),
        ));
        registrar.push_register_result(Err("Failed to register hotkey: rollback".to_string()));
        let mut runtime = runtime_with(old_chord);
        let target = settings(
            true,
            Some(new_chord),
            None,
            QuickNoteSaveMode::NewFile,
        );
        let failure = apply_quick_note_settings(&registrar, &mut runtime, &target, || Ok(()))
            .unwrap_err();
        assert_eq!(error_code(&failure.error), "QUICK_NOTE_SHORTCUT_TAKEN");
        assert!(failure.status_changed);
        assert_eq!(
            registrar.calls(),
            vec![
                HotkeyCall::Unregister(old),
                HotkeyCall::Register(new),
                HotkeyCall::Register(old),
            ]
        );
        assert_eq!(runtime.active_chord, None);
        assert_eq!(runtime.registered, None);
        assert!(runtime
            .last_error
            .as_deref()
            .unwrap()
            .contains("且恢复原快捷键失败"));
    }

    #[test]
    fn settings_apply_disable_unregisters_only_registered_shortcut() {
        let old_chord = "Mod+Alt+N";
        let old = shortcut(old_chord);
        let registrar = FakeRegistrar::new();
        let mut runtime = runtime_with(old_chord);
        let disabled = settings(false, Some(old_chord), None, QuickNoteSaveMode::NewFile);
        let changed =
            apply_quick_note_settings(&registrar, &mut runtime, &disabled, || Ok(())).unwrap();
        assert!(changed);
        assert_eq!(registrar.calls(), vec![HotkeyCall::Unregister(old)]);
        assert_eq!(runtime.active_chord, None);
        assert_eq!(runtime.registered, None);
        assert_eq!(runtime.last_error, None);

        let registrar = FakeRegistrar::new();
        let mut runtime = QuickNoteRuntime::default();
        let changed =
            apply_quick_note_settings(&registrar, &mut runtime, &disabled, || Ok(())).unwrap();
        assert!(!changed);
        assert!(registrar.calls().is_empty());
    }

    fn db_failure() -> AppError {
        AppError::Db(rusqlite::Error::InvalidQuery)
    }

    #[test]
    fn settings_apply_db_failure_rolls_back_enable_and_replace() {
        let new = shortcut("Mod+Alt+M");
        let target = settings(
            true,
            Some("Mod+Alt+M"),
            None,
            QuickNoteSaveMode::NewFile,
        );

        let registrar = FakeRegistrar::new();
        let mut runtime = QuickNoteRuntime::default();
        let failure =
            apply_quick_note_settings(&registrar, &mut runtime, &target, || Err(db_failure()))
                .unwrap_err();
        assert_eq!(error_code(&failure.error), "DB_ERROR");
        assert!(!failure.status_changed);
        assert_eq!(
            registrar.calls(),
            vec![HotkeyCall::Register(new), HotkeyCall::Unregister(new)]
        );
        assert_eq!(runtime.active_chord, None);
        assert_eq!(runtime.registered, None);

        let old_chord = "Mod+Alt+N";
        let old = shortcut(old_chord);
        let registrar = FakeRegistrar::new();
        let mut runtime = runtime_with(old_chord);
        let failure =
            apply_quick_note_settings(&registrar, &mut runtime, &target, || Err(db_failure()))
                .unwrap_err();
        assert_eq!(error_code(&failure.error), "DB_ERROR");
        assert!(!failure.status_changed);
        assert_eq!(
            registrar.calls(),
            vec![
                HotkeyCall::Unregister(old),
                HotkeyCall::Register(new),
                HotkeyCall::Unregister(new),
                HotkeyCall::Register(old),
            ]
        );
        assert_eq!(runtime.active_chord.as_deref(), Some(old_chord));
        assert_eq!(runtime.registered, Some(old));

        let registrar = FakeRegistrar::new();
        registrar.push_register_result(Ok(()));
        registrar.push_register_result(Err("Failed to register hotkey: rollback".to_string()));
        let mut runtime = runtime_with(old_chord);
        let failure =
            apply_quick_note_settings(&registrar, &mut runtime, &target, || Err(db_failure()))
                .unwrap_err();
        assert_eq!(error_code(&failure.error), "DB_ERROR");
        assert!(failure.status_changed);
        assert_eq!(runtime.active_chord, None);
        assert_eq!(runtime.registered, None);
        assert!(runtime
            .last_error
            .as_deref()
            .unwrap()
            .contains("保存设置失败，且恢复原快捷键失败"));
    }

    #[test]
    fn settings_apply_db_failure_rolls_back_disable() {
        let old_chord = "Mod+Alt+N";
        let old = shortcut(old_chord);
        let registrar = FakeRegistrar::new();
        let mut runtime = runtime_with(old_chord);
        let disabled = settings(false, Some(old_chord), None, QuickNoteSaveMode::NewFile);
        let failure =
            apply_quick_note_settings(&registrar, &mut runtime, &disabled, || Err(db_failure()))
                .unwrap_err();
        assert_eq!(error_code(&failure.error), "DB_ERROR");
        assert!(!failure.status_changed);
        assert_eq!(
            registrar.calls(),
            vec![HotkeyCall::Unregister(old), HotkeyCall::Register(old)]
        );
        assert_eq!(runtime.active_chord.as_deref(), Some(old_chord));
        assert_eq!(runtime.registered, Some(old));
    }

    #[test]
    fn shutdown_unregisters_only_when_registered() {
        let registrar = FakeRegistrar::new();
        let mut runtime = runtime_with("Mod+Alt+N");
        runtime.last_error = Some("old".to_string());
        shutdown_with_registrar(&registrar, &mut runtime);
        assert_eq!(registrar.calls(), vec![HotkeyCall::UnregisterAll]);
        assert_eq!(runtime.active_chord, None);
        assert_eq!(runtime.registered, None);

        let registrar = FakeRegistrar::new();
        let mut runtime = QuickNoteRuntime::default();
        shutdown_with_registrar(&registrar, &mut runtime);
        assert!(registrar.calls().is_empty());

        let registrar = FakeRegistrar::new();
        registrar.push_unregister_all_result(Err("ignore me".to_string()));
        let mut runtime = runtime_with("Mod+Alt+N");
        shutdown_with_registrar(&registrar, &mut runtime);
        assert_eq!(registrar.calls(), vec![HotkeyCall::UnregisterAll]);
        assert_eq!(runtime.registered, None);
    }

    #[test]
    fn local_parts_format_file_names_time_and_fallback_titles() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        assert_eq!(now.new_file_name(), "2026-12-28-143205.md");
        assert_eq!(now.daily_file_name(), "2026-12-28.md");
        assert_eq!(now.format_time_hm(), "14:32");
        assert_eq!(now.fallback_title(), "速记 2026-12-28 14:32");
        let plan = plan_daily_append(None, &now, "", "").unwrap();
        assert!(plan.content.starts_with("# 2026-12-28\n\n## 14:32\n"));

        let padded = LocalParts {
            year: 2026,
            month: 1,
            day: 9,
            hour: 0,
            minute: 5,
            second: 3,
        };
        assert_eq!(padded.new_file_name(), "2026-01-09-000503.md");
        assert_eq!(padded.daily_file_name(), "2026-01-09.md");
        assert_eq!(padded.format_time_hm(), "00:05");
        assert_eq!(padded.fallback_title(), "速记 2026-01-09 00:05");
    }

    #[test]
    fn title_and_body_normalization_rules() {
        assert_eq!(normalize_title("## 记 "), "记");
        assert_eq!(normalize_title("\n# 标题\n第二行\n"), "标题 第二行");
        assert_eq!(normalize_title("  a  b\tc "), "a b c");
        assert_eq!(normalize_title("   "), "");
        assert_eq!(normalize_title("###"), "");
        let long = "a".repeat(121);
        assert_eq!(normalize_title(&long).chars().count(), 120);
        assert_eq!(normalize_title(&long), "a".repeat(120));

        assert_eq!(normalize_body("a\r\nb\rc\n"), "a\nb\nc\n");
        assert_eq!(normalize_body("  a\n\n b"), "  a\n\n b\n");
        assert_eq!(
            normalize_body("  indented\n\nline\n\n\n"),
            "  indented\n\nline\n"
        );
        assert_eq!(normalize_body("line   \n \t\n"), "line\n");
        assert_eq!(normalize_body(""), "");
        assert_eq!(normalize_body(" \n\t\n"), "");
    }

    #[test]
    fn new_note_rendering_uses_fixed_template_and_fallback_title() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        assert_eq!(render_new_note("T", "body", &now), "# T\n\nbody\n");
        assert_eq!(render_new_note("T", "", &now), "# T\n");
        assert_eq!(render_new_note("", "", &now), "# 速记 2026-12-28 14:32\n");
        assert_eq!(
            render_new_note("  ## 标题  ", "a\r\nb\r\n", &now),
            "# 标题\n\na\nb\n"
        );
    }

    #[test]
    fn daily_append_plan_handles_new_and_existing_content() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let expected_block = "## 14:32 T\n\nbody\n";
        let plan = plan_daily_append(None, &now, "T", "body").unwrap();
        assert_eq!(plan.encoding, "utf-8");
        assert_eq!(plan.eol, "lf");
        assert_eq!(plan.content, format!("# 2026-12-28\n\n{expected_block}"));

        let plan = plan_daily_append(Some(b""), &now, "T", "body").unwrap();
        assert_eq!(plan.encoding, "utf-8");
        assert_eq!(plan.eol, "lf");
        assert_eq!(plan.content, format!("# 2026-12-28\n\n{expected_block}"));

        for existing in [b"old".as_slice(), b"old\n", b"old\n\n", b"old\n\n\n"] {
            let plan = plan_daily_append(Some(existing), &now, "T", "body").unwrap();
            assert_eq!(plan.content, format!("old\n\n{expected_block}"));
            assert_eq!(plan.encoding, "utf-8");
            assert_eq!(plan.eol, "lf");
        }

        let plan = plan_daily_append(Some(b"old\n"), &now, "", "body").unwrap();
        assert_eq!(plan.content, "old\n\n## 14:32\n\nbody\n");
        let plan = plan_daily_append(Some(b"old\n"), &now, "T", "").unwrap();
        assert_eq!(plan.content, "old\n\n## 14:32 T\n");
        let plan = plan_daily_append(Some(b"old\n"), &now, "", "").unwrap();
        assert_eq!(plan.content, "old\n\n## 14:32\n");

        let bom = b"\xEF\xBB\xBFold\n";
        let plan = plan_daily_append(Some(bom), &now, "T", "body").unwrap();
        assert_eq!(plan.encoding, "utf-8-bom");
        assert_eq!(plan.content, format!("old\n\n{expected_block}"));
        assert!(!plan.content.contains('\u{feff}'));

        let mut utf16le = vec![0xFF, 0xFE];
        for unit in "old\r\n".encode_utf16() {
            utf16le.extend_from_slice(&unit.to_le_bytes());
        }
        let plan = plan_daily_append(Some(&utf16le), &now, "T", "body").unwrap();
        assert_eq!(plan.encoding, "utf-16le");
        assert_eq!(plan.eol, "crlf");
        assert_eq!(plan.content, format!("old\n\n{expected_block}"));

        let (gbk_bytes, _, _) = GB18030.encode("旧日志\n");
        let plan = plan_daily_append(Some(gbk_bytes.as_ref()), &now, "T", "body").unwrap();
        assert_eq!(plan.encoding, "gb18030");
        assert_eq!(plan.content, format!("旧日志\n\n{expected_block}"));

        let plan = plan_daily_append(Some(b"old\r\n"), &now, "T", "body").unwrap();
        assert_eq!(plan.eol, "crlf");
        assert_eq!(plan.content, format!("old\n\n{expected_block}"));
    }

    #[test]
    fn daily_append_plan_rejects_oversized_and_binary_existing_files() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let huge = vec![b'a'; (QUICK_NOTE_DAILY_MAX_BYTES + 1) as usize];
        let err = plan_daily_append(Some(&huge), &now, "T", "body").unwrap_err();
        assert_eq!(error_code(&err), "QUICK_NOTE_DAILY_TOO_LARGE");
        assert_eq!(
            error_message(&err),
            "当日日志文件过大，无法追加；请改用「新建速记文件」或手动归档当日日志"
        );
        let err = plan_daily_append(Some(b"abc\0def"), &now, "T", "body").unwrap_err();
        assert_eq!(error_code(&err), "QUICK_NOTE_DAILY_UNREADABLE");
        assert_eq!(error_message(&err), "当日日志无法识别为文本，已停止追加");
    }

    #[test]
    fn io_errors_map_to_chinese_quick_note_errors() {
        let cases = [
            (
                io::Error::from_raw_os_error(5),
                "QUICK_NOTE_PERMISSION_DENIED",
                "没有写入权限，请检查文件夹权限",
            ),
            (
                io::Error::new(io::ErrorKind::PermissionDenied, "denied"),
                "QUICK_NOTE_PERMISSION_DENIED",
                "没有写入权限，请检查文件夹权限",
            ),
            (
                io::Error::from_raw_os_error(32),
                "QUICK_NOTE_FILE_BUSY",
                "文件正被其他程序占用，请关闭后重试",
            ),
            (
                io::Error::from_raw_os_error(33),
                "QUICK_NOTE_FILE_BUSY",
                "文件正被其他程序占用，请关闭后重试",
            ),
            (
                io::Error::from_raw_os_error(39),
                "QUICK_NOTE_DISK_FULL",
                "磁盘空间不足，保存失败",
            ),
            (
                io::Error::from_raw_os_error(112),
                "QUICK_NOTE_DISK_FULL",
                "磁盘空间不足，保存失败",
            ),
        ];
        for (err, code, message) in cases {
            let mapped = map_quick_note_io_error(err);
            assert_eq!(error_code(&mapped), code);
            assert_eq!(error_message(&mapped), message);
        }
        let other = map_quick_note_io_error(io::Error::new(io::ErrorKind::NotFound, "missing"));
        assert_eq!(error_code(&other), "IO_ERROR");
    }

    #[test]
    fn draft_serialization_roundtrip_bad_data_and_size_limit() {
        let json = serialize_quick_note_draft("标题".into(), "正文".into(), 1_730_000_000_000)
            .unwrap()
            .unwrap();
        let parsed = parse_quick_note_draft(&json).unwrap();
        assert_eq!(parsed.v, 1);
        assert_eq!(parsed.title, "标题");
        assert_eq!(parsed.body, "正文");
        assert_eq!(parsed.updated_at, 1_730_000_000_000);

        let stamp = now_ms();
        assert!(stamp > 0);
        let live = serialize_quick_note_draft("T".into(), "B".into(), stamp)
            .unwrap()
            .unwrap();
        let parsed_live = parse_quick_note_draft(&live).unwrap();
        assert_eq!(parsed_live.updated_at, stamp);
        assert!(parsed_live.updated_at > 0);

        assert!(serialize_quick_note_draft(" ".into(), "\n\t".into(), stamp)
            .unwrap()
            .is_none());
        let huge_body = "x".repeat(QUICK_NOTE_DRAFT_MAX_BYTES);
        assert!(serialize_quick_note_draft("T".into(), huge_body, stamp)
            .unwrap()
            .is_none());

        assert!(parse_quick_note_draft("not json").is_none());
        assert!(parse_quick_note_draft(
            r#"{"v":2,"title":"T","body":"B","updatedAt":1}"#
        )
        .is_none());
    }

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "noteva-quicknote-test-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }

        fn allowed(&self) -> AllowedPaths {
            let mut allowed = AllowedPaths::default();
            allowed.grant(&self.path).unwrap();
            allowed
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn path_str(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    fn leftover_temps(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".noteva-tmp-"))
            .collect()
    }

    fn utf16_bom(text: &str, little_endian: bool) -> Vec<u8> {
        let mut bytes = if little_endian {
            vec![0xFF, 0xFE]
        } else {
            vec![0xFE, 0xFF]
        };
        for unit in text.encode_utf16() {
            if little_endian {
                bytes.extend_from_slice(&unit.to_le_bytes());
            } else {
                bytes.extend_from_slice(&unit.to_be_bytes());
            }
        }
        bytes
    }

    #[test]
    fn new_file_writes_exact_bytes_and_increments_conflict_names() {
        let dir = TestDir::new("new-file");
        let allowed = dir.allowed();
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let canon = resolve_save_target_dir(&allowed, &path_str(dir.path())).unwrap();
        let content = render_new_note("T", "body", &now);
        let created = create_new_quick_note_file(
            &canon,
            &now.new_file_name(),
            content.as_bytes(),
            &publish_new_file_link,
        )
        .unwrap();
        assert_eq!(
            created.file_name().unwrap().to_string_lossy(),
            "2026-12-28-143205.md"
        );
        assert_eq!(fs::read(&created).unwrap(), b"# T\n\nbody\n");
        assert!(leftover_temps(dir.path()).is_empty());

        let base = now.new_file_name();
        fs::write(dir.path().join(&base), b"one").unwrap();
        fs::write(dir.path().join("2026-12-28-143205 (2).md"), b"two").unwrap();
        let second =
            create_new_quick_note_file(&canon, &base, b"three", &publish_new_file_link).unwrap();
        assert_eq!(
            second.file_name().unwrap().to_string_lossy(),
            "2026-12-28-143205 (3).md"
        );
        assert_eq!(fs::read(&second).unwrap(), b"three");
        assert_eq!(fs::read(dir.path().join(&base)).unwrap(), b"one");
        assert_eq!(
            fs::read(dir.path().join("2026-12-28-143205 (2).md")).unwrap(),
            b"two"
        );
        assert!(leftover_temps(dir.path()).is_empty());
    }

    #[test]
    fn new_file_reports_name_conflict_after_999_candidates() {
        let dir = TestDir::new("new-file-exhausted");
        let allowed = dir.allowed();
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let canon = resolve_save_target_dir(&allowed, &path_str(dir.path())).unwrap();
        let base = now.new_file_name();
        fs::write(dir.path().join(&base), b"x").unwrap();
        for index in 2..=999 {
            let name = format!("2026-12-28-143205 ({index}).md");
            fs::write(dir.path().join(name), b"x").unwrap();
        }
        let err =
            create_new_quick_note_file(&canon, &base, b"new", &publish_new_file_link).unwrap_err();
        assert_eq!(error_code(&err), "NAME_CONFLICT");
        assert!(leftover_temps(dir.path()).is_empty());
    }

    #[test]
    fn append_preserves_encoding_bom_and_eol_across_matrix() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let gbk_initial = GB18030.encode("旧日志\n").0.into_owned();
        let cases: Vec<(&str, Vec<u8>, &str, &str)> = vec![
            ("utf8", "旧日志\n".as_bytes().to_vec(), "utf-8", "lf"),
            (
                "utf8bom",
                b"\xEF\xBB\xBF\xE6\x97\xA7\xE6\x97\xA5\xE5\xBF\x97\n".to_vec(),
                "utf-8-bom",
                "lf",
            ),
            ("utf16le", utf16_bom("旧日志\n", true), "utf-16le", "lf"),
            ("utf16be", utf16_bom("旧日志\n", false), "utf-16be", "lf"),
            ("gb18030", gbk_initial, "gb18030", "lf"),
            ("crlf", "旧日志\r\n".as_bytes().to_vec(), "utf-8", "crlf"),
        ];
        for (tag, initial, expected_encoding, expected_eol) in cases {
            let dir = TestDir::new(tag);
            let target = dir.path().join(now.daily_file_name());
            fs::write(&target, &initial).unwrap();
            let (written, created) =
                append_daily_note_file(dir.path(), &now, "标题", "正文").unwrap();
            assert_eq!(written, target);
            assert!(!created, "existing file is not newly created: {tag}");
            let bytes = fs::read(&target).unwrap();
            assert!(
                bytes.starts_with(&initial),
                "original bytes must stay a prefix for {tag}"
            );
            let (decoded, encoding) = decode_text(&bytes, &target).unwrap();
            assert_eq!(encoding, expected_encoding, "encoding for {tag}");
            assert!(!decoded.contains('\u{feff}'), "no duplicated BOM for {tag}");
            assert!(decoded.contains("旧日志"));
            assert!(decoded.contains("## 14:32 标题"));
            assert!(decoded.contains("正文"));
            if expected_eol == "crlf" {
                assert!(decoded.contains("\r\n## 14:32 标题\r\n\r\n正文\r\n"));
            } else {
                assert!(decoded.contains("\n## 14:32 标题\n\n正文\n"));
            }
            if expected_encoding == "utf-8-bom" {
                let bom_count = bytes
                    .windows(3)
                    .filter(|window| *window == [0xEF, 0xBB, 0xBF])
                    .count();
                assert_eq!(bom_count, 1, "BOM appears once for {tag}");
            }
            assert!(leftover_temps(dir.path()).is_empty());
        }
    }

    #[test]
    fn append_creates_missing_or_empty_daily_file_with_exclusive_header() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let dir = TestDir::new("append-create");
        let (path, created) = append_daily_note_file(dir.path(), &now, "T", "body").unwrap();
        assert!(created);
        assert_eq!(
            path.file_name().unwrap().to_string_lossy(),
            "2026-12-28.md"
        );
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "# 2026-12-28\n\n## 14:32 T\n\nbody\n"
        );
        assert!(leftover_temps(dir.path()).is_empty());

        let dir2 = TestDir::new("append-empty");
        let target = dir2.path().join(now.daily_file_name());
        fs::write(&target, b"").unwrap();
        let (path, created) = append_daily_note_file(dir2.path(), &now, "T", "body").unwrap();
        assert_eq!(path, target);
        assert!(!created);
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "# 2026-12-28\n\n## 14:32 T\n\nbody\n"
        );
        assert!(leftover_temps(dir2.path()).is_empty());
    }

    #[test]
    fn append_failure_when_target_is_directory_leaves_it_untouched() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let dir = TestDir::new("append-dir-target");
        let target = dir.path().join(now.daily_file_name());
        fs::create_dir(&target).unwrap();
        let err = append_daily_note_file(dir.path(), &now, "T", "body").unwrap_err();
        assert_eq!(error_code(&err), "IO_ERROR");
        assert!(target.is_dir());
        assert!(fs::read_dir(&target).unwrap().next().is_none());
        assert!(leftover_temps(dir.path()).is_empty());
    }

    #[test]
    fn append_conflict_retries_once_with_latest_disk_content() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let dir = TestDir::new("append-conflict-retry");
        let target = dir.path().join(now.daily_file_name());
        fs::write(&target, "base\n").unwrap();
        let calls = Cell::new(0usize);
        let (_, created) = append_daily_note_file_with(
            dir.path(),
            &now,
            "T",
            "body",
            |target, content, eol, encoding, sha| {
                let call = calls.get();
                calls.set(call + 1);
                if call == 0 {
                    let mut changed = fs::read_to_string(target).unwrap();
                    changed.push_str("external\n");
                    fs::write(target, changed).unwrap();
                    return Err(AppError::ExternalConflict {
                        disk_sha256: "stale".to_string(),
                    });
                }
                write_file_atomic(target, content, eol, encoding, sha)
            },
        )
        .unwrap();
        assert!(!created);
        assert_eq!(calls.get(), 2);
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "base\nexternal\n\n## 14:32 T\n\nbody\n"
        );
        assert!(leftover_temps(dir.path()).is_empty());
    }

    #[test]
    fn append_reports_external_conflict_after_second_conflict() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let dir = TestDir::new("append-conflict-twice");
        let target = dir.path().join(now.daily_file_name());
        fs::write(&target, "base\n").unwrap();
        let calls = Cell::new(0usize);
        let err = append_daily_note_file_with(
            dir.path(),
            &now,
            "T",
            "body",
            |_target, _content, _eol, _encoding, _sha| {
                calls.set(calls.get() + 1);
                Err(AppError::ExternalConflict {
                    disk_sha256: "changed".to_string(),
                })
            },
        )
        .unwrap_err();
        assert_eq!(error_code(&err), "EXTERNAL_CONFLICT");
        assert_eq!(calls.get(), 2);
        assert_eq!(fs::read_to_string(&target).unwrap(), "base\n");
    }

    #[test]
    fn concurrent_appends_under_write_lock_keep_both_blocks() {
        let now = LocalParts {
            year: 2026,
            month: 12,
            day: 28,
            hour: 14,
            minute: 32,
            second: 5,
        };
        let dir = TestDir::new("append-concurrent");
        let lock = Arc::new(Mutex::new(()));
        let dir_path = dir.path().to_path_buf();
        let results = thread::scope(|scope| {
            let mut handles = Vec::new();
            for (title, body) in [("A", "alpha"), ("B", "beta")] {
                let dir_for_thread = dir_path.clone();
                let lock_for_thread = lock.clone();
                handles.push(scope.spawn(move || {
                    let _guard = lock_for_thread.lock().unwrap();
                    append_daily_note_file(&dir_for_thread, &now, title, body)
                }));
            }
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .collect::<Vec<_>>()
        });
        for result in results {
            assert!(result.is_ok());
        }
        let content = fs::read_to_string(dir.path().join(now.daily_file_name())).unwrap();
        assert!(content.starts_with("# 2026-12-28\n\n"));
        assert!(content.contains("## 14:32 A\n\nalpha\n"));
        assert!(content.contains("## 14:32 B\n\nbeta\n"));
        assert!(leftover_temps(dir.path()).is_empty());
    }

    #[test]
    fn window_plan_and_shortcut_state_are_pure_decisions() {
        assert!(should_activate(ShortcutState::Pressed));
        assert!(!should_activate(ShortcutState::Released));

        assert_eq!(
            plan_quick_note_window(false, false, false),
            QuickNoteWindowPlan {
                create: true,
                show: true,
                unminimize: false,
                focus: true,
                emit_show: true,
                recenter: true,
            }
        );
        assert_eq!(
            plan_quick_note_window(true, false, true),
            QuickNoteWindowPlan {
                create: false,
                show: true,
                unminimize: true,
                focus: true,
                emit_show: true,
                recenter: false,
            }
        );
        assert_eq!(
            plan_quick_note_window(true, true, true),
            QuickNoteWindowPlan {
                create: false,
                show: false,
                unminimize: true,
                focus: true,
                emit_show: true,
                recenter: false,
            }
        );
        assert!(plan_quick_note_window(true, true, false).recenter);

        assert!(overlaps_work_area((100, 100, 520, 360), (0, 0, 1920, 1040)));
        assert!(!overlaps_work_area((5000, 100, 520, 360), (0, 0, 1920, 1040)));
        assert!(!overlaps_work_area((100, 100, 63, 360), (0, 0, 1920, 1040)));
        assert!(!overlaps_work_area((100, 100, 520, 360), (0, 0, 64, 63)));
    }

    #[test]
    fn subfolder_and_save_target_validation_respect_authorization() {
        let dir = TestDir::new("auth");
        let mut allowed = dir.allowed();
        let created = prepare_quick_notes_subfolder(&mut allowed, &path_str(dir.path())).unwrap();
        assert!(created.is_dir);
        assert_eq!(created.name, "速记");
        let child = PathBuf::from(&created.path);
        assert!(child.is_dir());
        assert!(allowed.ensure(&child).is_ok());
        let again = prepare_quick_notes_subfolder(&mut allowed, &path_str(dir.path())).unwrap();
        assert_eq!(again.path, created.path);

        let other = TestDir::new("auth-other");
        let err = prepare_quick_notes_subfolder(&mut allowed, &path_str(other.path())).unwrap_err();
        assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");

        let file_parent = dir.path().join("file-parent");
        fs::create_dir(&file_parent).unwrap();
        fs::write(file_parent.join("速记"), b"not a folder").unwrap();
        let err = prepare_quick_notes_subfolder(&mut allowed, &path_str(&file_parent)).unwrap_err();
        assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");
        assert!(file_parent.join("速记").is_file());

        #[cfg(windows)]
        {
            let link_parent = dir.path().join("link-parent");
            let real_target = dir.path().join("real-target");
            fs::create_dir(&link_parent).unwrap();
            fs::create_dir(&real_target).unwrap();
            let link = link_parent.join("速记");
            if std::os::windows::fs::symlink_dir(&real_target, &link).is_ok() {
                let err = prepare_quick_notes_subfolder(&mut allowed, &path_str(&link_parent))
                    .unwrap_err();
                assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");
            }
        }

        let validated = validate_settings_target_dir(&allowed, &path_str(dir.path())).unwrap();
        assert!(validated.is_dir());
        let not_dir = dir.path().join("not-a-dir.txt");
        fs::write(&not_dir, b"x").unwrap();
        let err = validate_settings_target_dir(&allowed, &path_str(&not_dir)).unwrap_err();
        assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");
        assert_eq!(error_message(&err), TARGET_UNAVAILABLE_MESSAGE);
        let err =
            validate_settings_target_dir(&AllowedPaths::default(), &path_str(dir.path()))
                .unwrap_err();
        assert_eq!(error_code(&err), "PATH_OUTSIDE_WORKSPACE");

        let unauthorized =
            resolve_save_target_dir(&AllowedPaths::default(), &path_str(dir.path())).unwrap_err();
        assert_eq!(
            error_code(&unauthorized),
            "QUICK_NOTE_TARGET_NOT_AUTHORIZED"
        );
        let canon_dir = allowed.ensure(dir.path()).unwrap();
        let canon_str = path_str(&canon_dir);
        fs::remove_dir_all(dir.path()).unwrap();
        let missing = resolve_save_target_dir(&allowed, &canon_str).unwrap_err();
        assert_eq!(error_code(&missing), "QUICK_NOTE_TARGET_MISSING");

        assert!(is_drive_root(Path::new("C:\\")));
        assert!(is_drive_root(Path::new("C:/")));
        assert!(!is_drive_root(Path::new("C:\\速记")));
        let drive_root_err = validate_settings_target_dir(&allowed, "C:\\").unwrap_err();
        assert_eq!(error_code(&drive_root_err), "QUICK_NOTE_TARGET_INVALID");
        assert_eq!(error_message(&drive_root_err), TARGET_DRIVE_ROOT_MESSAGE);
    }

    #[test]
    fn parent_dir_and_canonical_drive_root_targets_are_rejected() {
        let dir = TestDir::new("parent-escape");
        let mut allowed = dir.allowed();
        let sub = dir.path().join("sub");
        fs::create_dir(&sub).unwrap();
        let escape = sub.join("..");
        assert_eq!(
            resolve_authorizable_dir(dir.path()),
            Some(allowed.ensure(dir.path()).unwrap())
        );

        let err = validate_settings_target_dir(&allowed, &path_str(&escape)).unwrap_err();
        assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");
        assert_eq!(error_message(&err), TARGET_DRIVE_ROOT_MESSAGE);

        let err = resolve_save_target_dir(&allowed, &path_str(&escape)).unwrap_err();
        assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");
        assert_eq!(error_message(&err), TARGET_DRIVE_ROOT_MESSAGE);

        let err = prepare_quick_notes_subfolder(&mut allowed, &path_str(&escape)).unwrap_err();
        assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");
        assert_eq!(error_message(&err), TARGET_DRIVE_ROOT_MESSAGE);

        #[cfg(windows)]
        {
            let drive_escape = Path::new("C:\\Users\\..\\..");
            assert!(!quick_note_dir_is_real(drive_escape));
            assert!(resolve_authorizable_dir(drive_escape).is_none());
            assert!(resolve_authorizable_dir(&escape).is_none());
            assert!(!quick_note_dir_is_real(Path::new("relative\\dir")));

            let err = validate_settings_target_dir(&allowed, "C:\\Users\\..\\..").unwrap_err();
            assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");
            assert_eq!(error_message(&err), TARGET_DRIVE_ROOT_MESSAGE);

            let err = resolve_save_target_dir(&allowed, "C:\\Users\\..\\..").unwrap_err();
            assert_eq!(error_code(&err), "QUICK_NOTE_TARGET_INVALID");
            assert_eq!(error_message(&err), TARGET_DRIVE_ROOT_MESSAGE);
        }
    }
}
