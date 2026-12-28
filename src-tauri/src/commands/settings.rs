//! Editor preference storage: one small JSON blob in `app_settings`
//! (`editor_prefs`) for the Quiet writing settings. Stored values are
//! normalized field-by-field so a single bad or unknown field never discards
//! the rest of the preferences.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::error::AppError;
use crate::AppState;

use super::run_blocking;

const EDITOR_PREFS_VERSION: u8 = 1;
const DEFAULT_CODE_BLOCK_INDENT: &str = "2";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorPrefs {
    pub version: u8,
    pub spellcheck: bool,
    pub code_block_line_numbers: bool,
    pub code_block_wrap: bool,
    pub code_block_indent: String,
    pub auto_pair: bool,
    pub smooth_caret: bool,
    pub inline_eval: bool,
    pub vim_mode: bool,
}

impl Default for EditorPrefs {
    fn default() -> Self {
        Self {
            version: EDITOR_PREFS_VERSION,
            spellcheck: false,
            code_block_line_numbers: false,
            code_block_wrap: false,
            code_block_indent: DEFAULT_CODE_BLOCK_INDENT.to_string(),
            auto_pair: false,
            smooth_caret: false,
            inline_eval: false,
            vim_mode: false,
        }
    }
}

fn bool_field(value: &Value, key: &str) -> bool {
    value
        .get(key)
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn code_block_indent_field(value: &Value) -> String {
    match value.get("codeBlockIndent").and_then(Value::as_str) {
        Some("2") => "2".to_string(),
        Some("4") => "4".to_string(),
        Some("tab") => "tab".to_string(),
        _ => DEFAULT_CODE_BLOCK_INDENT.to_string(),
    }
}

/// Normalize a JSON value into `EditorPrefs` field-by-field. Non-objects and
/// missing fields fall back to defaults; unknown fields are dropped and
/// `version` is always written as 1.
pub fn editor_prefs_from_value(v: &Value) -> EditorPrefs {
    if !v.is_object() {
        return EditorPrefs::default();
    }
    EditorPrefs {
        version: EDITOR_PREFS_VERSION,
        spellcheck: bool_field(v, "spellcheck"),
        code_block_line_numbers: bool_field(v, "codeBlockLineNumbers"),
        code_block_wrap: bool_field(v, "codeBlockWrap"),
        code_block_indent: code_block_indent_field(v),
        auto_pair: bool_field(v, "autoPair"),
        smooth_caret: bool_field(v, "smoothCaret"),
        inline_eval: bool_field(v, "inlineEval"),
        vim_mode: bool_field(v, "vimMode"),
    }
}

/// Parse a stored preference blob. Missing, corrupt, or non-object JSON falls
/// back to defaults without error.
pub fn parse_editor_prefs(raw: Option<&str>) -> EditorPrefs {
    let Some(raw) = raw else {
        return EditorPrefs::default();
    };
    match serde_json::from_str::<Value>(raw) {
        Ok(value) if value.is_object() => editor_prefs_from_value(&value),
        _ => EditorPrefs::default(),
    }
}

#[tauri::command]
pub async fn get_editor_prefs(app: AppHandle) -> Result<EditorPrefs, AppError> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        let raw = {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.get_editor_prefs_json()?
        };
        Ok(parse_editor_prefs(raw.as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn set_editor_prefs(app: AppHandle, prefs: Value) -> Result<EditorPrefs, AppError> {
    let normalized = editor_prefs_from_value(&prefs);
    let json = serde_json::to_string(&normalized)
        .map_err(|err| AppError::InvalidPath(format!("Serialize editor prefs: {err}")))?;
    run_blocking(move || {
        let state = app.state::<AppState>();
        {
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.set_editor_prefs_json(&json)?;
        }
        Ok(normalized)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn assert_bool_fields(prefs: &EditorPrefs, expected: [bool; 7]) {
        assert_eq!(
            [
                prefs.spellcheck,
                prefs.code_block_line_numbers,
                prefs.code_block_wrap,
                prefs.auto_pair,
                prefs.smooth_caret,
                prefs.inline_eval,
                prefs.vim_mode,
            ],
            expected
        );
    }

    #[test]
    fn editor_prefs_default_matches_prd_constants() {
        let prefs = EditorPrefs::default();
        assert_eq!(
            prefs,
            EditorPrefs {
                version: 1,
                spellcheck: false,
                code_block_line_numbers: false,
                code_block_wrap: false,
                code_block_indent: "2".to_string(),
                auto_pair: false,
                smooth_caret: false,
                inline_eval: false,
                vim_mode: false,
            }
        );
        assert!(!prefs.vim_mode);
        let serialized = serde_json::to_string(&prefs).expect("serialize prefs");
        assert!(serialized.contains(r#""vimMode":false"#));
    }

    #[test]
    fn parse_editor_prefs_none_invalid_and_non_object_fall_back_to_default() {
        assert_eq!(parse_editor_prefs(None), EditorPrefs::default());
        for raw in [
            "{",
            "not json",
            "",
            "[]",
            "1",
            "null",
            "true",
            "\"text\"",
        ] {
            assert_eq!(
                parse_editor_prefs(Some(raw)),
                EditorPrefs::default(),
                "raw={raw}"
            );
        }
    }

    #[test]
    fn parse_editor_prefs_empty_object_returns_default() {
        assert_eq!(parse_editor_prefs(Some("{}")), EditorPrefs::default());
    }

    #[test]
    fn parse_editor_prefs_partial_object_fills_defaults() {
        let parsed = parse_editor_prefs(Some(
            r#"{"spellcheck":true,"codeBlockIndent":"tab"}"#,
        ));
        assert_eq!(
            parsed,
            EditorPrefs {
                spellcheck: true,
                code_block_indent: "tab".to_string(),
                ..EditorPrefs::default()
            }
        );
    }

    #[test]
    fn editor_prefs_from_value_falls_back_per_field_keeping_valid_fields() {
        let fields = [
            ("spellcheck", 0),
            ("codeBlockLineNumbers", 1),
            ("codeBlockWrap", 2),
            ("autoPair", 3),
            ("smoothCaret", 4),
            ("inlineEval", 5),
            ("vimMode", 6),
        ];
        let bad_values = [json!("yes"), json!(1), Value::Null, json!([]), json!({})];
        for (field, index) in fields {
            for bad in &bad_values {
                let mut value = json!({
                    "version": 1,
                    "spellcheck": true,
                    "codeBlockLineNumbers": true,
                    "codeBlockWrap": true,
                    "codeBlockIndent": "4",
                    "autoPair": true,
                    "smoothCaret": true,
                    "inlineEval": true,
                    "vimMode": true,
                });
                let object = value.as_object_mut().expect("test object");
                object.insert(field.to_string(), bad.clone());
                let parsed = editor_prefs_from_value(&value);
                let mut expected = [true; 7];
                expected[index] = false;
                assert_bool_fields(&parsed, expected);
                assert_eq!(parsed.code_block_indent, "4");
                assert_eq!(parsed.version, 1);
            }
        }

        // A bad indent only resets the indent, keeping every valid boolean.
        for bad in [
            json!(" 4 "),
            json!("TAB"),
            json!(4),
            json!(true),
            Value::Null,
            json!(["2"]),
        ] {
            let value = json!({
                "spellcheck": true,
                "codeBlockLineNumbers": true,
                "codeBlockWrap": true,
                "codeBlockIndent": bad,
                "autoPair": true,
                "smoothCaret": true,
                "inlineEval": true,
                "vimMode": true,
            });
            let parsed = editor_prefs_from_value(&value);
            assert_eq!(parsed.code_block_indent, "2");
            assert_bool_fields(&parsed, [true; 7]);
        }
    }

    #[test]
    fn editor_prefs_from_value_ignores_unknown_fields_and_normalizes_version() {
        let value = json!({
            "version": 99,
            "unknown": {"nested": true},
            "extra": [1, 2],
            "spellcheck": true,
        });
        let parsed = editor_prefs_from_value(&value);
        assert_eq!(parsed.version, 1);
        assert!(parsed.spellcheck);
        let serialized = serde_json::to_value(&parsed).expect("serialize prefs");
        assert_eq!(serialized["version"], json!(1));
        assert_eq!(serialized["vimMode"], json!(false));
        let object = serialized.as_object().expect("serialized object");
        assert_eq!(object.len(), 9);
        assert!(!object.contains_key("unknown"));
        assert!(!object.contains_key("extra"));
    }

    #[test]
    fn editor_prefs_code_block_indent_accepts_only_exact_values() {
        for indent in ["2", "4", "tab"] {
            let raw = format!(r#"{{"codeBlockIndent":"{indent}"}}"#);
            let parsed = parse_editor_prefs(Some(&raw));
            assert_eq!(parsed.code_block_indent, indent, "raw={raw}");
        }
        for raw in [
            r#"{"codeBlockIndent":" 4 "}"#,
            r#"{"codeBlockIndent":"TAB"}"#,
            r#"{"codeBlockIndent":"Tab"}"#,
            r#"{"codeBlockIndent":"8"}"#,
            r#"{"codeBlockIndent":"6"}"#,
            r#"{"codeBlockIndent":"two spaces"}"#,
            r#"{"codeBlockIndent":4}"#,
            r#"{"codeBlockIndent":true}"#,
            r#"{"codeBlockIndent":null}"#,
            r#"{"codeBlockIndent":["2"]}"#,
        ] {
            assert_eq!(
                parse_editor_prefs(Some(raw)).code_block_indent,
                "2",
                "raw={raw}"
            );
        }
    }

    #[test]
    fn editor_prefs_serializes_camel_case_fields() {
        let prefs = EditorPrefs {
            version: 1,
            spellcheck: true,
            code_block_line_numbers: true,
            code_block_wrap: true,
            code_block_indent: "tab".to_string(),
            auto_pair: true,
            smooth_caret: true,
            inline_eval: true,
            vim_mode: true,
        };
        let value = serde_json::to_value(&prefs).expect("serialize prefs");
        let object = value.as_object().expect("serialized object");
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "autoPair",
                "codeBlockIndent",
                "codeBlockLineNumbers",
                "codeBlockWrap",
                "inlineEval",
                "smoothCaret",
                "spellcheck",
                "version",
                "vimMode",
            ]
        );
        assert_eq!(object["version"], json!(1));
        assert_eq!(object["spellcheck"], json!(true));
        assert_eq!(object["codeBlockLineNumbers"], json!(true));
        assert_eq!(object["codeBlockWrap"], json!(true));
        assert_eq!(object["codeBlockIndent"], json!("tab"));
        assert_eq!(object["autoPair"], json!(true));
        assert_eq!(object["smoothCaret"], json!(true));
        assert_eq!(object["inlineEval"], json!(true));
        assert_eq!(object["vimMode"], json!(true));
        assert!(object.get("code_block_line_numbers").is_none());
        assert!(object.get("vim_mode").is_none());
    }

    #[test]
    fn editor_prefs_round_trip_preserves_all_fields() {
        let prefs = EditorPrefs {
            version: 1,
            spellcheck: true,
            code_block_line_numbers: false,
            code_block_wrap: true,
            code_block_indent: "4".to_string(),
            auto_pair: true,
            smooth_caret: false,
            inline_eval: true,
            vim_mode: true,
        };
        let json = serde_json::to_string(&prefs).expect("serialize prefs");
        assert_eq!(parse_editor_prefs(Some(&json)), prefs);
    }

    #[test]
    fn parse_editor_prefs_v0621_json_without_vim_mode_keeps_fields_and_defaults_vim_mode_false() {
        let raw = r#"{"version":1,"spellcheck":true,"codeBlockLineNumbers":false,"codeBlockWrap":true,"codeBlockIndent":"4","autoPair":false,"smoothCaret":true,"inlineEval":false}"#;
        let parsed = parse_editor_prefs(Some(raw));
        assert_eq!(
            parsed,
            EditorPrefs {
                version: 1,
                spellcheck: true,
                code_block_line_numbers: false,
                code_block_wrap: true,
                code_block_indent: "4".to_string(),
                auto_pair: false,
                smooth_caret: true,
                inline_eval: false,
                vim_mode: false,
            }
        );
    }

    #[test]
    fn editor_prefs_vim_mode_round_trips_true_and_falls_back_when_non_boolean() {
        let expected = EditorPrefs {
            spellcheck: true,
            code_block_indent: "tab".to_string(),
            inline_eval: true,
            vim_mode: true,
            ..EditorPrefs::default()
        };
        let serialized = serde_json::to_string(&expected).expect("serialize prefs");
        assert!(serialized.contains(r#""vimMode":true"#));
        assert_eq!(parse_editor_prefs(Some(&serialized)), expected);

        for bad in [
            json!("true"),
            json!(1),
            json!(0),
            Value::Null,
            json!([]),
            json!({}),
        ] {
            let value = json!({
                "spellcheck": true,
                "codeBlockLineNumbers": true,
                "codeBlockWrap": true,
                "codeBlockIndent": "tab",
                "autoPair": true,
                "smoothCaret": true,
                "inlineEval": true,
                "vimMode": bad,
            });
            let parsed = editor_prefs_from_value(&value);
            assert!(!parsed.vim_mode, "vimMode={bad}");
            assert_bool_fields(&parsed, [true, true, true, true, true, true, false]);
            assert_eq!(parsed.code_block_indent, "tab");
            assert_eq!(parsed.version, 1);
        }
    }
}
