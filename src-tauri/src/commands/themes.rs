//! Tauri command shells for appearance settings and custom CSS themes.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::error::AppError;
use crate::fs::theme_css::{
    delete_theme_in, list_themes_in, read_theme_in, save_theme_in, theme_file_path,
    validate_theme_id, MAX_THEME_BYTES,
};
use crate::fs::trash::metadata_is_link;
use crate::security::display_root_path;
use crate::AppState;
use crate::EVENT_THEME_CHANGED;

use super::run_blocking;

// All theme DTOs live beside the pure rules in `fs::theme_css`; re-export the
// remaining listing type here so the command-layer surface stays together.
#[allow(unused_imports)]
pub use crate::fs::theme_css::{
    CustomThemeFileInfo, CustomThemeListing, CustomThemeSource, IgnoredThemeFile,
};

const BUILTIN_PRESETS: &[&str] = &["paper", "mist", "craft", "plain"];
const COLOR_SCHEMES: &[&str] = &["light", "dark", "system"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppearanceSettings {
    pub preset: String,
    pub color_scheme: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeChangedPayload {
    pub kind: String,
    pub settings: Option<AppearanceSettings>,
    pub theme_id: Option<String>,
}

impl ThemeChangedPayload {
    fn appearance(settings: AppearanceSettings) -> Self {
        Self {
            kind: "appearance".to_string(),
            settings: Some(settings),
            theme_id: None,
        }
    }

    fn themes(theme_id: impl Into<String>) -> Self {
        Self {
            kind: "themes".to_string(),
            settings: None,
            theme_id: Some(theme_id.into()),
        }
    }
}

fn themes_dir(state: &State<'_, AppState>) -> Result<PathBuf, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    Ok(db.app_data_dir().join("themes"))
}

fn emit_theme_changed(app: &AppHandle, payload: ThemeChangedPayload) {
    let _ = app.emit(EVENT_THEME_CHANGED, payload);
}

/// Parse the raw `appearance.theme` JSON. Missing rows, corrupt JSON and an
/// invalid `colorScheme` all collapse to `None` so the frontend can migrate or
/// fall back to defaults instead of showing an error.
pub(crate) fn parse_appearance_settings(raw: &str) -> Option<AppearanceSettings> {
    let settings: AppearanceSettings = serde_json::from_str(raw).ok()?;
    if !COLOR_SCHEMES.contains(&settings.color_scheme.as_str()) {
        return None;
    }
    Some(settings)
}

/// Validate `set_appearance_settings` input against the themes directory:
/// built-in presets pass directly; any other preset must be a valid custom id
/// with an existing regular, non-symlink `<id>.css`.
pub(crate) fn validate_appearance_settings(
    settings: &AppearanceSettings,
    themes_dir: &Path,
) -> Result<(), AppError> {
    if !COLOR_SCHEMES.contains(&settings.color_scheme.as_str()) {
        return Err(AppError::ThemeInvalidSetting);
    }
    let preset = settings.preset.as_str();
    if BUILTIN_PRESETS.contains(&preset) {
        return Ok(());
    }
    validate_theme_id(preset)?;
    let target = theme_file_path(themes_dir, preset)?;
    match fs::symlink_metadata(&target) {
        Ok(meta) if !metadata_is_link(&meta) && meta.is_file() => Ok(()),
        Ok(_) => Err(AppError::ThemeNotFound),
        Err(err) if err.kind() == ErrorKind::NotFound => Err(AppError::ThemeNotFound),
        Err(err) => Err(AppError::Io(err)),
    }
}

/// Import a pre-authorized source CSS file into `<themes_dir>/<id>.css`.
/// Size is checked from metadata before reading so oversized files never enter
/// memory; UTF-8 is verified before the hard-forbidden precheck runs.
pub(crate) fn import_theme_css_from_source(
    themes_dir: &Path,
    id: &str,
    source: &Path,
) -> Result<CustomThemeFileInfo, AppError> {
    validate_theme_id(id)?;
    let meta = fs::metadata(source)?;
    if meta.len() > MAX_THEME_BYTES as u64 {
        return Err(AppError::ThemeTooLarge);
    }
    let bytes = fs::read(source)?;
    if bytes.len() > MAX_THEME_BYTES {
        return Err(AppError::ThemeTooLarge);
    }
    let css = String::from_utf8(bytes).map_err(|_| AppError::ThemeInvalidEncoding)?;
    save_theme_in(themes_dir, id, &css)
}

#[tauri::command]
pub fn get_appearance_settings(
    state: State<'_, AppState>,
) -> Result<Option<AppearanceSettings>, AppError> {
    let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
    let raw = db.get_appearance()?;
    Ok(raw.as_deref().and_then(parse_appearance_settings))
}

#[tauri::command]
pub async fn set_appearance_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: AppearanceSettings,
) -> Result<AppearanceSettings, AppError> {
    let themes_dir = themes_dir(&state)?;
    let work_app = app.clone();
    let saved = run_blocking(move || {
        validate_appearance_settings(&settings, &themes_dir)?;
        let json = serde_json::to_string(&settings).map_err(|_| AppError::ThemeInvalidSetting)?;
        {
            let state = work_app.state::<AppState>();
            let db = state.db.lock().map_err(|_| AppError::LockPoisoned)?;
            db.set_appearance(&json)?;
        }
        Ok(settings)
    })
    .await?;
    emit_theme_changed(&app, ThemeChangedPayload::appearance(saved.clone()));
    Ok(saved)
}

#[tauri::command]
pub async fn list_custom_themes(
    state: State<'_, AppState>,
) -> Result<CustomThemeListing, AppError> {
    let themes_dir = themes_dir(&state)?;
    run_blocking(move || list_themes_in(&themes_dir)).await
}

#[tauri::command]
pub async fn read_custom_theme(
    state: State<'_, AppState>,
    id: String,
) -> Result<CustomThemeSource, AppError> {
    let themes_dir = themes_dir(&state)?;
    run_blocking(move || read_theme_in(&themes_dir, &id)).await
}

#[tauri::command]
pub async fn save_custom_theme(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    css: String,
) -> Result<CustomThemeFileInfo, AppError> {
    let themes_dir = themes_dir(&state)?;
    let info = run_blocking(move || save_theme_in(&themes_dir, &id, &css)).await?;
    emit_theme_changed(&app, ThemeChangedPayload::themes(info.id.clone()));
    Ok(info)
}

#[tauri::command]
pub async fn import_theme_css(
    app: AppHandle,
    state: State<'_, AppState>,
    source_path: String,
    id: String,
) -> Result<CustomThemeFileInfo, AppError> {
    validate_theme_id(&id)?;
    let themes_dir = themes_dir(&state)?;
    let work_app = app.clone();
    let info = run_blocking(move || {
        let state = work_app.state::<AppState>();
        let source = {
            let allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
            allowed.ensure(Path::new(&source_path))?
        };
        import_theme_css_from_source(&themes_dir, &id, &source)
    })
    .await?;
    emit_theme_changed(&app, ThemeChangedPayload::themes(info.id.clone()));
    Ok(info)
}

/// Run a blocking native dialog on a blocking-pool thread so the window stays
/// responsive while the picker is open.
async fn run_dialog<T, F>(work: F) -> Result<Option<T>, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Option<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| AppError::Io(std::io::Error::other(err.to_string())))
}

/// Pick a `.css` file for import. The chosen file itself (not its parent
/// folder) is granted so the follow-up `import_theme_css` passes `ensure`.
#[tauri::command]
pub async fn pick_theme_css_file(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, AppError> {
    let dialog_app = app.clone();
    let chosen = run_dialog(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("选择 CSS 主题文件")
            .add_filter("CSS", &["css"])
            .blocking_pick_file()
            .and_then(|picked| picked.into_path().ok())
    })
    .await?;
    let Some(path) = chosen else {
        return Ok(None);
    };
    let canonical = {
        let mut allowed = state.allowed.lock().map_err(|_| AppError::LockPoisoned)?;
        allowed.grant(&path)?
    };
    Ok(Some(display_root_path(&canonical)))
}

#[tauri::command]
pub async fn delete_custom_theme(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), AppError> {
    let themes_dir = themes_dir(&state)?;
    let emit_id = id.clone();
    run_blocking(move || delete_theme_in(&themes_dir, &id)).await?;
    emit_theme_changed(&app, ThemeChangedPayload::themes(emit_id));
    Ok(())
}

#[tauri::command]
pub async fn open_themes_dir(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    use tauri_plugin_opener::OpenerExt;
    let themes_dir = themes_dir(&state)?;
    let work_app = app.clone();
    run_blocking(move || {
        fs::create_dir_all(&themes_dir)?;
        work_app
            .opener()
            .open_path(display_root_path(&themes_dir), None::<&str>)
            .map_err(|err| AppError::Io(std::io::Error::other(err.to_string())))
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use super::{
        import_theme_css_from_source, parse_appearance_settings, validate_appearance_settings,
        AppearanceSettings, ThemeChangedPayload,
    };
    use crate::error::AppError;
    use crate::fs::atomic::sha256_hex;
    use crate::fs::theme_css::{read_theme_in, MAX_THEME_BYTES};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "noteva-theme-cmd-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cleanup(dir: &Path) {
        let _ = fs::remove_dir_all(dir);
    }

    fn settings(preset: &str, color_scheme: &str) -> AppearanceSettings {
        AppearanceSettings {
            preset: preset.to_string(),
            color_scheme: color_scheme.to_string(),
        }
    }

    fn create_file_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, link)
        }
        #[cfg(not(windows))]
        {
            std::os::unix::fs::symlink(target, link)
        }
    }

    #[test]
    fn appearance_settings_and_payload_use_camel_case_json() {
        let value = serde_json::to_value(settings("paper", "dark")).unwrap();
        assert_eq!(
            value,
            serde_json::json!({"preset": "paper", "colorScheme": "dark"})
        );
        let parsed: AppearanceSettings = serde_json::from_value(serde_json::json!({
            "preset": "mist",
            "colorScheme": "system"
        }))
        .unwrap();
        assert_eq!(parsed, settings("mist", "system"));

        let appearance = serde_json::to_value(ThemeChangedPayload::appearance(settings(
            "paper", "dark",
        )))
        .unwrap();
        assert_eq!(appearance["kind"], "appearance");
        assert_eq!(appearance["settings"]["colorScheme"], "dark");
        assert!(appearance["themeId"].is_null());

        let themes = serde_json::to_value(ThemeChangedPayload::themes("sunset")).unwrap();
        assert_eq!(themes["kind"], "themes");
        assert_eq!(themes["themeId"], "sunset");
        assert!(themes["settings"].is_null());
    }

    #[test]
    fn parse_appearance_settings_returns_none_for_bad_json() {
        assert_eq!(parse_appearance_settings(""), None);
        assert_eq!(parse_appearance_settings("{"), None);
        assert_eq!(parse_appearance_settings("{}"), None);
        assert_eq!(parse_appearance_settings(r#"{"preset":"paper"}"#), None);
        assert_eq!(
            parse_appearance_settings(r#"{"preset":"paper","colorScheme":"sepia"}"#),
            None
        );
        assert_eq!(
            parse_appearance_settings(r#"{"preset":"paper","colorScheme":"light"}"#),
            Some(settings("paper", "light"))
        );
    }

    #[test]
    fn validate_appearance_settings_accepts_builtins_and_existing_custom_files() {
        let root = temp_dir("validate");
        let themes = root.join("themes");
        for preset in ["paper", "mist", "craft", "plain"] {
            assert!(validate_appearance_settings(&settings(preset, "light"), &themes).is_ok());
        }
        for scheme in ["light", "dark", "system"] {
            assert!(validate_appearance_settings(&settings("paper", scheme), &themes).is_ok());
        }
        assert!(matches!(
            validate_appearance_settings(&settings("paper", "sepia"), &themes),
            Err(AppError::ThemeInvalidSetting)
        ));
        for invalid_preset in ["Bad", "night", "con", "../x", ""] {
            assert!(matches!(
                validate_appearance_settings(&settings(invalid_preset, "light"), &themes),
                Err(AppError::ThemeInvalidId)
            ));
        }
        assert!(matches!(
            validate_appearance_settings(&settings("sunset", "light"), &themes),
            Err(AppError::ThemeNotFound)
        ));

        fs::create_dir_all(&themes).unwrap();
        fs::write(themes.join("sunset.css"), b"h1 { color: red; }").unwrap();
        assert!(validate_appearance_settings(&settings("sunset", "dark"), &themes).is_ok());

        fs::create_dir(themes.join("folder.css")).unwrap();
        assert!(matches!(
            validate_appearance_settings(&settings("folder", "dark"), &themes),
            Err(AppError::ThemeNotFound)
        ));

        let target = themes.join("real.css");
        fs::write(&target, b"h1 { color: red; }").unwrap();
        let link = themes.join("link.css");
        match create_file_symlink(&target, &link) {
            Ok(()) => {
                assert!(matches!(
                    validate_appearance_settings(&settings("link", "dark"), &themes),
                    Err(AppError::ThemeNotFound)
                ));
            }
            Err(_) => eprintln!("skip validate symlink assertion: cannot create symlink"),
        }
        cleanup(&root);
    }

    #[test]
    fn import_theme_css_from_source_copies_and_overwrites_target() {
        let root = temp_dir("import");
        let themes = root.join("themes");
        let source = root.join("picked.css");
        let css = ":root { --accent: #2563eb; }\r\n";
        fs::write(&source, css).unwrap();

        let info = import_theme_css_from_source(&themes, "sunset", &source).unwrap();
        assert_eq!(info.id, "sunset");
        assert_eq!(info.file_name, "sunset.css");
        assert_eq!(info.sha256, sha256_hex(css.as_bytes()));
        assert_eq!(fs::read(themes.join("sunset.css")).unwrap(), css.as_bytes());
        // Import only reads the source; it is never modified.
        assert_eq!(fs::read(&source).unwrap(), css.as_bytes());

        let replacement = root.join("replacement.css");
        fs::write(&replacement, "h1 { color: #000; }").unwrap();
        let second = import_theme_css_from_source(&themes, "sunset", &replacement).unwrap();
        assert_eq!(second.sha256, sha256_hex(b"h1 { color: #000; }"));
        assert_eq!(
            read_theme_in(&themes, "sunset").unwrap().css,
            "h1 { color: #000; }"
        );
        cleanup(&root);
    }

    #[test]
    fn import_theme_css_from_source_rejects_invalid_inputs_before_writing() {
        let root = temp_dir("import-bad");
        let themes = root.join("themes");

        let missing = root.join("missing.css");
        assert!(matches!(
            import_theme_css_from_source(&themes, "sunset", &missing),
            Err(AppError::Io(_))
        ));

        let source = root.join("source.css");
        fs::write(&source, "h1 { color: red; }").unwrap();
        assert!(matches!(
            import_theme_css_from_source(&themes, "Bad", &source),
            Err(AppError::ThemeInvalidId)
        ));
        assert!(!themes.exists());

        let forbidden = root.join("forbidden.css");
        fs::write(&forbidden, "@import \"x.css\";").unwrap();
        match import_theme_css_from_source(&themes, "sunset", &forbidden) {
            Err(AppError::ThemeForbiddenRemote(message)) => {
                assert!(message.contains("@import"));
                assert!(message.contains("第 1 行"));
            }
            other => panic!("unexpected result: {other:?}"),
        }
        assert!(!themes.join("sunset.css").exists());

        let oversized = root.join("oversized.css");
        fs::write(&oversized, vec![b'a'; MAX_THEME_BYTES + 1]).unwrap();
        assert!(matches!(
            import_theme_css_from_source(&themes, "sunset", &oversized),
            Err(AppError::ThemeTooLarge)
        ));
        assert!(!themes.join("sunset.css").exists());

        let binary = root.join("binary.css");
        fs::write(&binary, [0xffu8, 0xfe]).unwrap();
        assert!(matches!(
            import_theme_css_from_source(&themes, "sunset", &binary),
            Err(AppError::ThemeInvalidEncoding)
        ));
        assert!(!themes.join("sunset.css").exists());

        let invalid_text = root.join("invalid-text.css");
        fs::write(&invalid_text, "h1 { color: red; }\n</style>").unwrap();
        match import_theme_css_from_source(&themes, "sunset", &invalid_text) {
            Err(AppError::ThemeInvalidText(message)) => {
                assert!(message.contains('<'));
                assert!(message.contains("第 2 行"));
            }
            other => panic!("unexpected result: {other:?}"),
        }
        assert!(!themes.join("sunset.css").exists());
        cleanup(&root);
    }
}
