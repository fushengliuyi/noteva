use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize};

use crate::fs::atomic::write_binary_atomic;

/// Window geometry persisted in AppData (never in the user's documents).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

const MIN_WIDTH: u32 = 560;
const MIN_HEIGHT: u32 = 420;
/// A restored window must show at least this much of itself on one monitor.
const MIN_VISIBLE: i64 = 64;

fn state_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("window-state.json"))
}

fn read_state(app: &AppHandle) -> Option<WindowState> {
    let path = state_path(app)?;
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn save(window: &tauri::Window, app: &AppHandle) {
    if window.label() != "main" {
        return;
    }
    let Some(path) = state_path(app) else { return };
    let maximized = window.is_maximized().unwrap_or(false);
    let state = if maximized {
        // Keep the last normal bounds so un-maximizing after a restart lands
        // where the user left it.
        if let Some(mut existing) = read_state(app) {
            existing.maximized = true;
            Some(existing)
        } else {
            None
        }
    } else {
        None
    };
    let state = state.or_else(|| {
        let position = window.outer_position().ok()?;
        let size = window.inner_size().ok()?;
        Some(WindowState {
            x: position.x,
            y: position.y,
            width: size.width.max(MIN_WIDTH),
            height: size.height.max(MIN_HEIGHT),
            maximized,
        })
    });
    let Some(state) = state else { return };
    let Ok(json) = serde_json::to_vec_pretty(&state) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = write_binary_atomic(&path, &json);
}

/// True when the saved rectangle overlaps a monitor's work area enough to be
/// reachable after a monitor was unplugged or the layout changed.
fn visible_on_any_monitor(state: &WindowState, monitors: &[tauri::Monitor]) -> bool {
    monitors.iter().any(|monitor| {
        let area = monitor.work_area();
        let left = area.position.x as i64;
        let top = area.position.y as i64;
        let right = left + area.size.width as i64;
        let bottom = top + area.size.height as i64;
        let overlap_x =
            (right.min(state.x as i64 + state.width as i64) - left.max(state.x as i64))
                .max(0);
        let overlap_y = (bottom.min(state.y as i64 + state.height as i64)
            - top.max(state.y as i64))
            .max(0);
        overlap_x >= MIN_VISIBLE && overlap_y >= MIN_VISIBLE
    })
}

/// Restore the main window's last geometry, falling back to the configured
/// centered default when the saved position is off-screen.
pub fn restore(app: &AppHandle) {
    let Some(saved) = read_state(app) else { return };
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let monitors = app.available_monitors().unwrap_or_default();
    if !visible_on_any_monitor(&saved, &monitors) {
        return;
    }
    let width = saved.width.max(MIN_WIDTH);
    let height = saved.height.max(MIN_HEIGHT);
    let _ = window.set_size(PhysicalSize::new(width, height));
    let _ = window.set_position(PhysicalPosition::new(saved.x, saved.y));
    if saved.maximized {
        let _ = window.maximize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(x: i32, y: i32, width: u32, height: u32) -> WindowState {
        WindowState {
            x,
            y,
            width,
            height,
            maximized: false,
        }
    }

    // Geometry validation is exercised without constructing Tauri monitors by
    // testing the overlap math through a tiny mirror of the monitor work area.
    fn overlaps(state: &WindowState, mon_left: i32, mon_top: i32, width: u32, height: u32) -> bool {
        let left = mon_left as i64;
        let top = mon_top as i64;
        let right = left + width as i64;
        let bottom = top + height as i64;
        let overlap_x =
            (right.min(state.x as i64 + state.width as i64) - left.max(state.x as i64))
                .max(0);
        let overlap_y =
            (bottom.min(state.y as i64 + state.height as i64) - top.max(state.y as i64))
                .max(0);
        overlap_x >= MIN_VISIBLE && overlap_y >= MIN_VISIBLE
    }

    #[test]
    fn rejects_offscreen_and_accepts_visible_geometry() {
        let on_screen = state(100, 100, 1280, 840);
        assert!(overlaps(&on_screen, 0, 0, 1920, 1040));
        let off_right = state(5000, 100, 1280, 840);
        assert!(!overlaps(&off_right, 0, 0, 1920, 1040));
        let mostly_above = state(100, -800, 1280, 840);
        assert!(!overlaps(&mostly_above, 0, 0, 1920, 1040));
    }
}
