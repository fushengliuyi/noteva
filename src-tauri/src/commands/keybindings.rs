//! Tauri command shells for persisted keybinding overrides.
//!
//! The frontend owns action semantics (known ids, conflicts, reserved chords).
//! Rust only checks the JSON shape, size limits, action-id characters and
//! canonical chord syntax, then stores the canonical serialization in AppData.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::error::AppError;
use crate::{AppState, EVENT_KEYBINDINGS_CHANGED};

const SETTINGS_VERSION: u32 = 1;
const MAX_OVERRIDES: usize = 256;
const MAX_ACTION_ID_BYTES: usize = 64;
const MAX_CHORD_BYTES: usize = 48;
const MAX_SETTINGS_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeybindingSettings {
    pub v: u32,
    pub overrides: BTreeMap<String, Option<String>>,
}

/// Parse a raw `keybindings.overrides` row. Corrupt JSON, wrong shapes and
/// settings that fail the write-side validation all collapse to `None`.
pub fn parse_keybinding_settings(raw: &str) -> Option<KeybindingSettings> {
    if raw.len() > MAX_SETTINGS_BYTES {
        return None;
    }
    let settings: KeybindingSettings = serde_json::from_str(raw).ok()?;
    validate_keybinding_settings(&settings).ok()?;
    Some(settings)
}

/// Validate version, size limits, action-id syntax and canonical chords.
/// Semantic checks against the frontend action table deliberately stay outside
/// Rust.
pub fn validate_keybinding_settings(settings: &KeybindingSettings) -> Result<(), AppError> {
    if settings.v != SETTINGS_VERSION || settings.overrides.len() > MAX_OVERRIDES {
        return Err(AppError::KeybindingInvalidSettings);
    }
    for (action_id, value) in &settings.overrides {
        if !is_valid_action_id(action_id) {
            return Err(AppError::KeybindingInvalidSettings);
        }
        if let Some(chord) = value {
            validate_chord(chord)?;
        }
    }
    let json = serde_json::to_string(settings)
        .map_err(|_| AppError::KeybindingInvalidSettings)?;
    if json.len() > MAX_SETTINGS_BYTES {
        return Err(AppError::KeybindingInvalidSettings);
    }
    Ok(())
}

fn is_valid_action_id(action_id: &str) -> bool {
    if action_id.is_empty() || action_id.len() > MAX_ACTION_ID_BYTES {
        return false;
    }
    let mut segments = action_id.split('.');
    let Some(first) = segments.next() else {
        return false;
    };
    let Some(first_byte) = first.as_bytes().first() else {
        return false;
    };
    if !first_byte.is_ascii_lowercase()
        || !first
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return false;
    }
    let mut tail_segments = 0usize;
    for segment in segments {
        if segment.is_empty() || !segment.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return false;
        }
        tail_segments += 1;
    }
    tail_segments > 0
}

fn validate_chord(chord: &str) -> Result<(), AppError> {
    if chord.is_empty() || chord.len() > MAX_CHORD_BYTES {
        return Err(AppError::KeybindingInvalidSettings);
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
        return Err(AppError::KeybindingInvalidSettings);
    }
    let key = parts[index];
    if !is_valid_key(key) {
        return Err(AppError::KeybindingInvalidSettings);
    }
    if !has_mod && !has_alt && !is_function_key(key) {
        return Err(AppError::KeybindingInvalidSettings);
    }
    Ok(())
}

fn is_valid_key(key: &str) -> bool {
    is_function_key(key) || is_named_key(key) || is_symbol_or_alnum(key)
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

fn is_function_key(key: &str) -> bool {
    matches!(
        key,
        "F1" | "F2" | "F3" | "F4" | "F5" | "F6" | "F7" | "F8" | "F9" | "F10" | "F11" | "F12"
    )
}

/// Read the persisted overrides. Missing rows, corrupt data and invalid
/// settings all return `Ok(None)` so the frontend falls back to defaults; the
/// stored row is never rewritten or cleared here.
#[tauri::command]
pub fn get_keybindings_overrides(
    state: State<'_, AppState>,
) -> Result<Option<KeybindingSettings>, AppError> {
    let raw = {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.get_keybindings()?
    };
    Ok(raw.as_deref().and_then(parse_keybinding_settings))
}

/// Validate and persist the complete override layer, then broadcast the saved
/// settings to every window after the database guard has been released.
#[tauri::command]
pub fn set_keybindings_overrides(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: KeybindingSettings,
) -> Result<KeybindingSettings, AppError> {
    validate_keybinding_settings(&settings)?;
    let json = serde_json::to_string(&settings)
        .map_err(|_| AppError::KeybindingInvalidSettings)?;
    {
        let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
        db.set_keybindings(&json)?;
    }
    let _ = app.emit(EVENT_KEYBINDINGS_CHANGED, &settings);
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_settings(entries: &[(&str, Option<&str>)]) -> KeybindingSettings {
        KeybindingSettings {
            v: SETTINGS_VERSION,
            overrides: entries
                .iter()
                .map(|(action_id, chord)| {
                    ((*action_id).to_string(), chord.map(|value| value.to_string()))
                })
                .collect(),
        }
    }

    fn many_overrides(count: usize) -> BTreeMap<String, Option<String>> {
        (0..count)
            .map(|index| (format!("a.b{index}"), Some("Mod+A".to_string())))
            .collect()
    }

    #[track_caller]
    fn assert_invalid(settings: &KeybindingSettings) {
        let error = validate_keybinding_settings(settings).expect_err("settings should be invalid");
        assert!(matches!(error, AppError::KeybindingInvalidSettings));
        assert_eq!(error.to_string(), "快捷键设置无效");
    }

    #[test]
    fn parse_rejects_malformed_json_and_wrong_shapes() {
        let cases = [
            "{bad",
            "",
            "null",
            "[]",
            r#"{"v":2,"overrides":{}}"#,
            r#"{"overrides":{}}"#,
            r#"{"v":1}"#,
            r#"{"v":1,"overrides":[]}"#,
            r#"{"v":1,"overrides":{"file.save":123}}"#,
            r#"{"v":"1","overrides":{}}"#,
        ];
        for raw in cases {
            assert!(parse_keybinding_settings(raw).is_none(), "raw={raw}");
        }
    }

    #[test]
    fn parse_accepts_legal_settings_and_ignores_unknown_top_level_fields() {
        assert_eq!(
            parse_keybinding_settings(r#"{"v":1,"overrides":{}}"#),
            Some(make_settings(&[]))
        );

        let raw = r#"{"v":1,"overrides":{"tabs.close":null,"file.save":"Mod+Alt+S"},"future":{"x":1}}"#;
        let parsed = parse_keybinding_settings(raw).expect("legal settings should parse");
        assert_eq!(
            parsed,
            make_settings(&[("file.save", Some("Mod+Alt+S")), ("tabs.close", None)])
        );
    }

    #[test]
    fn parse_rejects_oversized_settings() {
        let at_limit = KeybindingSettings {
            v: SETTINGS_VERSION,
            overrides: many_overrides(MAX_OVERRIDES),
        };
        let at_limit_raw = serde_json::to_string(&at_limit).unwrap();
        assert_eq!(
            parse_keybinding_settings(&at_limit_raw),
            Some(at_limit),
            "256 entries should parse"
        );

        let over_limit = KeybindingSettings {
            v: SETTINGS_VERSION,
            overrides: many_overrides(MAX_OVERRIDES + 1),
        };
        let over_limit_raw = serde_json::to_string(&over_limit).unwrap();
        assert!(parse_keybinding_settings(&over_limit_raw).is_none());

        let oversized_raw = format!(
            r#"{{"v":1,"overrides":{{}},"pad":"{}"}}"#,
            "x".repeat(MAX_SETTINGS_BYTES)
        );
        assert!(oversized_raw.len() > MAX_SETTINGS_BYTES);
        assert!(parse_keybinding_settings(&oversized_raw).is_none());
    }

    #[test]
    fn parse_rejects_ac_42_corrupt_db_rows() {
        let cases = [
            "{bad",
            r#"{"v":2,"overrides":{}}"#,
            r#"{"v":1,"overrides":[]}"#,
            r#"{"v":1,"overrides":{"a":"S"}}"#,
            r#"{"v":1,"overrides":{"a":"Ctrl+C"}}"#,
            r#"{"v":1,"overrides":{"a.b":"S"}}"#,
            r#"{"v":1,"overrides":{"a.b":"Ctrl+C"}}"#,
            r#"{"v":1,"overrides":{"a.b":"Shift+A"}}"#,
        ];
        for raw in cases {
            assert!(parse_keybinding_settings(raw).is_none(), "raw={raw}");
        }

        let too_many = KeybindingSettings {
            v: SETTINGS_VERSION,
            overrides: many_overrides(MAX_OVERRIDES + 1),
        };
        let raw = serde_json::to_string(&too_many).unwrap();
        assert!(parse_keybinding_settings(&raw).is_none());
    }

    #[test]
    fn parse_rejects_weak_and_malformed_chords() {
        let rejected = [
            "S",
            "Ctrl+C",
            "Shift+A",
            "Mod+Mod+S",
            "Mod+Shift",
            "Shift+Enter",
        ];
        for chord in rejected {
            let raw = serde_json::json!({
                "v": 1,
                "overrides": { "a.b": chord }
            })
            .to_string();
            assert!(parse_keybinding_settings(&raw).is_none(), "chord={chord}");
        }
    }

    #[test]
    fn parse_accepts_legal_chords() {
        // `Mod+Enter` is the md.softBreak default and carries a strong modifier;
        // fixed/reserved semantics are handled by the frontend, not Rust.
        let accepted = [
            "F8",
            "Alt+Q",
            "Mod+=",
            "Mod+\\",
            "Mod+Shift+1",
            "Mod+Enter",
        ];
        for chord in accepted {
            let raw = serde_json::json!({
                "v": 1,
                "overrides": { "a.b": chord }
            })
            .to_string();
            let parsed = parse_keybinding_settings(&raw)
                .unwrap_or_else(|| panic!("chord should parse: {chord}"));
            assert_eq!(parsed.overrides["a.b"].as_deref(), Some(chord));
        }
    }

    #[test]
    fn validate_enforces_version_and_override_count() {
        assert!(validate_keybinding_settings(&make_settings(&[])).is_ok());
        assert_invalid(&KeybindingSettings {
            v: 2,
            overrides: BTreeMap::new(),
        });
        assert_invalid(&KeybindingSettings {
            v: 0,
            overrides: BTreeMap::new(),
        });

        let at_limit = KeybindingSettings {
            v: SETTINGS_VERSION,
            overrides: many_overrides(MAX_OVERRIDES),
        };
        assert!(validate_keybinding_settings(&at_limit).is_ok());
        let over_limit = KeybindingSettings {
            v: SETTINGS_VERSION,
            overrides: many_overrides(MAX_OVERRIDES + 1),
        };
        assert_invalid(&over_limit);
    }

    #[test]
    fn validate_enforces_action_id_shape_and_length() {
        // The id regex requires at least one dot, so `"a.b"` is the shortest valid id.
        let min_valid = "a.b";
        assert!(validate_keybinding_settings(&make_settings(&[(min_valid, None)])).is_ok());

        let key_64 = format!("a.{}", "b".repeat(62));
        assert_eq!(key_64.len(), MAX_ACTION_ID_BYTES);
        assert!(validate_keybinding_settings(&make_settings(&[(key_64.as_str(), None)])).is_ok());

        let key_65 = format!("a.{}", "b".repeat(63));
        assert_eq!(key_65.len(), MAX_ACTION_ID_BYTES + 1);
        assert_invalid(&make_settings(&[(key_65.as_str(), None)]));

        assert!(validate_keybinding_settings(&make_settings(&[("a.B9", None)])).is_ok());
        assert!(validate_keybinding_settings(&make_settings(&[("md.heading.1", None)])).is_ok());

        let rejected = [
            "",
            "a",
            "ab",
            "A.b",
            "-a.b",
            "a.b-c",
            "a_b.c",
            "a.b c",
            "a.b/c",
            "a..b",
            "a.b.",
            ".a",
            "a.",
            "a.中",
            "a.b_1",
            "1a.b",
            "a. b",
            "a:b.c",
        ];
        for action_id in rejected {
            assert_invalid(&make_settings(&[(action_id, None)]));
        }
    }

    #[test]
    fn validate_enforces_chord_syntax_and_strong_modifier() {
        let accepted = [
            "Mod+Alt+S",
            "Mod+Shift+V",
            "Mod+C",
            "Alt+F4",
            "Alt+3",
            "Mod+Enter",
            "Mod+Alt+Shift+Backspace",
            "Mod+Alt+Shift+ArrowRight",
            "Alt+ArrowLeft",
            "Mod+=",
            "Mod+\\",
            "Mod+Shift+1",
            "Shift+F8",
            "F1",
            "F8",
            "F12",
        ];
        for chord in accepted {
            assert!(
                validate_keybinding_settings(&make_settings(&[("a.b", Some(chord))])).is_ok(),
                "chord should be structurally valid: {chord}"
            );
        }

        for number in 1..=12 {
            let chord = format!("F{number}");
            assert!(
                validate_keybinding_settings(&make_settings(&[("a.b", Some(chord.as_str()))]))
                    .is_ok(),
                "chord should be valid: {chord}"
            );
        }

        let symbols = ["-", "=", "[", "]", "\\", "/", ";", "'", ",", ".", "`", "*"];
        for symbol in symbols {
            let chord = format!("Mod+{symbol}");
            assert!(
                validate_keybinding_settings(&make_settings(&[("a.b", Some(chord.as_str()))]))
                    .is_ok(),
                "symbol chord should be valid: {chord}"
            );
        }

        let named = [
            "ArrowUp",
            "ArrowDown",
            "ArrowLeft",
            "ArrowRight",
            "Enter",
            "Escape",
            "Tab",
            "Space",
            "Backspace",
            "Delete",
            "Home",
            "End",
            "PageUp",
            "PageDown",
            "Insert",
        ];
        for key in named {
            let chord = format!("Alt+{key}");
            assert!(
                validate_keybinding_settings(&make_settings(&[("a.b", Some(chord.as_str()))]))
                    .is_ok(),
                "named chord should be valid: {chord}"
            );
        }

        let rejected = [
            "",
            "S",
            "Ctrl+C",
            "Ctrl+Shift+S",
            "Shift+A",
            "Shift+1",
            "Shift+Enter",
            "Enter",
            "Escape",
            "Tab",
            "Backspace",
            "Delete",
            "Space",
            "ArrowUp",
            "Mod+Mod+S",
            "Alt+Alt+Q",
            "Shift+Shift+A",
            "Mod+Alt+Mod+A",
            "Alt+Mod+S",
            "Shift+Mod+A",
            "Mod+Shift+Alt+A",
            "Shift+Alt+A",
            "Mod+Shift",
            "Mod",
            "Shift",
            "Mod+",
            "Mod+S+S",
            "mod+s",
            "ctrl+s",
            "Meta+S",
            "Command+S",
            "Option+Q",
            "Mod+Ctrl+Q",
            "Mod+KeyA",
            "Mod+Foo",
            "Mod+F13",
            "Mod+F0",
            "F0",
            "F13",
            "F24",
            "F01",
            "f1",
            "F1+Mod",
            "Mod+Shift+Enter+S",
        ];
        for chord in rejected {
            let settings = make_settings(&[("a.b", Some(chord))]);
            let error = validate_keybinding_settings(&settings).expect_err("chord should be rejected");
            assert!(
                matches!(error, AppError::KeybindingInvalidSettings),
                "chord should be rejected: {chord}"
            );
        }

        // `None` (clears an action) is legal.
        assert!(validate_keybinding_settings(&make_settings(&[("tabs.close", None)])).is_ok());
    }

    #[test]
    fn validate_enforces_chord_length_guard() {
        // Under the canonical grammar the longest chord is 24 bytes
        // (`Mod+Alt+Shift+ArrowRight`); the 48-byte cap is a defensive bound.
        let longest_canonical = "Mod+Alt+Shift+ArrowRight";
        assert_eq!(longest_canonical.len(), 24);
        assert!(validate_keybinding_settings(&make_settings(&[(
            "a.b",
            Some(longest_canonical),
        )]))
        .is_ok());

        let overlong = format!("Mod+{}", "A".repeat(45));
        assert_eq!(overlong.len(), MAX_CHORD_BYTES + 1);
        assert_invalid(&make_settings(&[("a.b", Some(overlong.as_str()))]));

        assert_invalid(&make_settings(&[("a.b", Some(""))]));
    }

    #[test]
    fn settings_serialize_in_lexicographic_order_and_empty_state_is_exact() {
        let empty = KeybindingSettings {
            v: SETTINGS_VERSION,
            overrides: BTreeMap::new(),
        };
        assert_eq!(
            serde_json::to_string(&empty).unwrap(),
            r#"{"v":1,"overrides":{}}"#
        );

        let single = make_settings(&[("file.save", Some("Mod+Alt+S"))]);
        assert!(validate_keybinding_settings(&single).is_ok());
        assert_eq!(
            serde_json::to_string(&single).unwrap(),
            r#"{"v":1,"overrides":{"file.save":"Mod+Alt+S"}}"#
        );

        let mut overrides = BTreeMap::new();
        overrides.insert(
            "view.toggleSource".to_string(),
            Some("Mod+Alt+/".to_string()),
        );
        overrides.insert("file.save".to_string(), Some("Mod+Alt+S".to_string()));
        overrides.insert("tabs.close".to_string(), None);
        let mixed = KeybindingSettings {
            v: SETTINGS_VERSION,
            overrides,
        };
        assert!(validate_keybinding_settings(&mixed).is_ok());
        let json = serde_json::to_string(&mixed).unwrap();
        assert_eq!(
            json,
            r#"{"v":1,"overrides":{"file.save":"Mod+Alt+S","tabs.close":null,"view.toggleSource":"Mod+Alt+/"}}"#
        );
        assert_eq!(parse_keybinding_settings(&json), Some(mixed));
    }

    #[test]
    fn event_constant_has_stable_name() {
        assert_eq!(EVENT_KEYBINDINGS_CHANGED, "app:keybindings-changed");
    }
}
