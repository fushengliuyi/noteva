//! Quiet second-instance window presentation (#66).
//!
//! The pure decision layer at the top of this module never touches Tauri,
//! Win32, or the database, so all screen-selection and geometry rules can be
//! tested independently with `cargo test`. Platform calls live behind
//! `#[cfg(target_os = "windows")]` / `#[cfg(not(target_os = "windows"))]`
//! helpers near the bottom of the file.

use std::sync::atomic::Ordering;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::storage::db::AppDb;
use crate::AppState;

/// How the existing main window is presented when a second Noteva instance
/// opens one or more files.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OpenPresentation {
    /// Default: show on an idle screen that is neither the foreground window's
    /// screen nor the cursor's screen.
    OtherScreen,
    /// Show on the active screen (foreground window -> cursor -> primary).
    CurrentScreen,
    /// Do not show, move, restore, or focus the window at all.
    BackgroundOnly,
}

/// Rectangle in physical pixels. Coordinates may be negative on multi-monitor
/// layouts (a monitor to the left of or above the primary display).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScreenRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MonitorInfo {
    pub index: usize,
    pub bounds: ScreenRect,
    pub work_area: ScreenRect,
    pub name: Option<String>,
    pub primary: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PresentationEnv {
    pub monitors: Vec<MonitorInfo>,
    pub primary_index: Option<usize>,
    pub cursor: Option<(i32, i32)>,
    pub foreground: Option<ScreenRect>,
    pub window_bounds: Option<ScreenRect>,
    pub window_outer_size: Option<(u32, u32)>,
    pub window_minimized: bool,
    pub window_maximized: bool,
    pub window_visible: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MoveGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl MoveGeometry {
    fn as_rect(self) -> ScreenRect {
        ScreenRect {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PresentationPlan {
    /// backgroundOnly: perform no window operation at all.
    DoNothing,
    /// Window is already on the target screen: raise without activating, keep
    /// its position and current maximized/normal state.
    ShowInPlaceNoActivate,
    /// Move to the target work area (centered, clamped) and show without
    /// activating.
    MoveAndShowNoActivate(MoveGeometry),
}

const MIN_WIDTH: u32 = 560;
const MIN_HEIGHT: u32 = 420;

/// Parse the persisted JSON string. Missing, empty, malformed, unknown or
/// wrongly-cased values all fall back to `OtherScreen` without error.
pub fn parse_open_presentation(raw: Option<&str>) -> OpenPresentation {
    match raw {
        Some(raw) => serde_json::from_str::<OpenPresentation>(raw)
            .unwrap_or(OpenPresentation::OtherScreen),
        None => OpenPresentation::OtherScreen,
    }
}

pub fn presentation_to_atomic(v: OpenPresentation) -> u8 {
    match v {
        OpenPresentation::OtherScreen => 0,
        OpenPresentation::CurrentScreen => 1,
        OpenPresentation::BackgroundOnly => 2,
    }
}

pub fn presentation_from_atomic(v: u8) -> OpenPresentation {
    match v {
        1 => OpenPresentation::CurrentScreen,
        2 => OpenPresentation::BackgroundOnly,
        _ => OpenPresentation::OtherScreen,
    }
}

/// Left-closed, right-open point test in physical pixels. Rectangles with a
/// zero width or height contain no points.
pub fn rect_contains(rect: ScreenRect, x: i32, y: i32) -> bool {
    if rect.width == 0 || rect.height == 0 {
        return false;
    }
    let left = i64::from(rect.x);
    let right = left + i64::from(rect.width);
    let top = i64::from(rect.y);
    let bottom = top + i64::from(rect.height);
    let px = i64::from(x);
    let py = i64::from(y);
    px >= left && px < right && py >= top && py < bottom
}

/// Intersection area of two rectangles, saturated to `u64::MAX` for extreme
/// synthetic input. Negative coordinates are handled with i64 arithmetic.
pub fn rect_intersection_area(a: ScreenRect, b: ScreenRect) -> u64 {
    let left = i64::from(a.x).max(i64::from(b.x));
    let right = (i64::from(a.x) + i64::from(a.width))
        .min(i64::from(b.x) + i64::from(b.width));
    let top = i64::from(a.y).max(i64::from(b.y));
    let bottom = (i64::from(a.y) + i64::from(a.height))
        .min(i64::from(b.y) + i64::from(b.height));
    if right <= left || bottom <= top {
        return 0;
    }
    let width = (right - left) as u128;
    let height = (bottom - top) as u128;
    u64::try_from(width.saturating_mul(height)).unwrap_or(u64::MAX)
}

fn saturating_i32(value: i64) -> i32 {
    value
        .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

fn rect_center(rect: ScreenRect) -> (i32, i32) {
    let cx = i64::from(rect.x) + i64::from(rect.width) / 2;
    let cy = i64::from(rect.y) + i64::from(rect.height) / 2;
    (saturating_i32(cx), saturating_i32(cy))
}

/// Returns the `MonitorInfo.index` whose bounds contain the point. Bounds are
/// left-closed and right-open.
pub fn monitor_at_point(monitors: &[MonitorInfo], x: i32, y: i32) -> Option<usize> {
    monitors
        .iter()
        .find(|monitor| rect_contains(monitor.bounds, x, y))
        .map(|monitor| monitor.index)
}

fn screen_with_max_overlap(monitors: &[MonitorInfo], rect: ScreenRect) -> Option<usize> {
    let mut best: Option<(usize, u64)> = None;
    for monitor in monitors {
        let area = rect_intersection_area(monitor.bounds, rect);
        if area == 0 {
            continue;
        }
        match best {
            Some((_, best_area)) if area <= best_area => {}
            _ => best = Some((monitor.index, area)),
        }
    }
    best.map(|(index, _)| index)
}

/// Screen containing the rectangle's center point; otherwise the screen with
/// the largest positive overlap (ties favor the earlier monitor).
pub fn screen_for_rect(monitors: &[MonitorInfo], rect: ScreenRect) -> Option<usize> {
    if rect.width == 0 || rect.height == 0 {
        return None;
    }
    let (cx, cy) = rect_center(rect);
    if let Some(index) = monitor_at_point(monitors, cx, cy) {
        return Some(index);
    }
    screen_with_max_overlap(monitors, rect)
}

fn cursor_screen(env: &PresentationEnv) -> Option<usize> {
    env.cursor
        .and_then(|(x, y)| monitor_at_point(&env.monitors, x, y))
}

fn foreground_screen(env: &PresentationEnv) -> Option<usize> {
    env.foreground
        .and_then(|rect| screen_for_rect(&env.monitors, rect))
}

fn primary_screen(env: &PresentationEnv) -> Option<usize> {
    if env.monitors.is_empty() {
        return None;
    }
    if let Some(index) = env.primary_index {
        if env.monitors.iter().any(|monitor| monitor.index == index) {
            return Some(index);
        }
    }
    if let Some(monitor) = env.monitors.iter().find(|monitor| monitor.primary) {
        return Some(monitor.index);
    }
    env.monitors.first().map(|monitor| monitor.index)
}

/// Active screen: foreground window screen -> cursor screen -> primary screen.
pub fn active_screen(env: &PresentationEnv) -> Option<usize> {
    foreground_screen(env)
        .or_else(|| cursor_screen(env))
        .or_else(|| primary_screen(env))
}

/// Monitors that are neither the foreground screen nor the cursor screen,
/// ordered with primary first and then by `(x, y, width, height)` ascending.
pub fn idle_screens(env: &PresentationEnv) -> Vec<usize> {
    let foreground = foreground_screen(env);
    let cursor = cursor_screen(env);
    let mut idle: Vec<&MonitorInfo> = env
        .monitors
        .iter()
        .filter(|monitor| {
            Some(monitor.index) != foreground && Some(monitor.index) != cursor
        })
        .collect();
    idle.sort_by(|a, b| {
        (!a.primary)
            .cmp(&!b.primary)
            .then_with(|| a.bounds.x.cmp(&b.bounds.x))
            .then_with(|| a.bounds.y.cmp(&b.bounds.y))
            .then_with(|| a.bounds.width.cmp(&b.bounds.width))
            .then_with(|| a.bounds.height.cmp(&b.bounds.height))
    });
    idle.into_iter().map(|monitor| monitor.index).collect()
}

/// Center the window in a work area while keeping its outer size clamped to
/// `[MIN_WIDTH/MIN_HEIGHT, work size]`. The result never exceeds the work area,
/// even when the work area itself is smaller than the minimum size.
pub fn centered_in(work: ScreenRect, outer: (u32, u32)) -> MoveGeometry {
    let work_w = i64::from(work.width);
    let work_h = i64::from(work.height);
    let width = i64::from(outer.0)
        .max(i64::from(MIN_WIDTH))
        .min(work_w);
    let height = i64::from(outer.1)
        .max(i64::from(MIN_HEIGHT))
        .min(work_h);
    let x = i64::from(work.x) + (work_w - width) / 2;
    let y = i64::from(work.y) + (work_h - height) / 2;
    MoveGeometry {
        x: saturating_i32(x),
        y: saturating_i32(y),
        width: u32::try_from(width).unwrap_or(u32::MAX),
        height: u32::try_from(height).unwrap_or(u32::MAX),
    }
}

fn window_screen_index(env: &PresentationEnv) -> Option<usize> {
    env.window_bounds
        .and_then(|bounds| screen_with_max_overlap(&env.monitors, bounds))
}

fn monitor_by_index(monitors: &[MonitorInfo], index: usize) -> Option<&MonitorInfo> {
    monitors.iter().find(|monitor| monitor.index == index)
}

fn move_to_screen(env: &PresentationEnv, screen_index: usize) -> PresentationPlan {
    let Some(outer_size) = env.window_outer_size else {
        // B-27: outer size unavailable -> never guess coordinates.
        return PresentationPlan::ShowInPlaceNoActivate;
    };
    let Some(monitor) = monitor_by_index(&env.monitors, screen_index) else {
        return PresentationPlan::ShowInPlaceNoActivate;
    };
    PresentationPlan::MoveAndShowNoActivate(centered_in(monitor.work_area, outer_size))
}

fn plan_other_screen(env: &PresentationEnv) -> PresentationPlan {
    if env.monitors.is_empty() {
        return PresentationPlan::ShowInPlaceNoActivate;
    }
    let idle = idle_screens(env);
    if !idle.is_empty() {
        let window_screen = window_screen_index(env);
        if let Some(current) = window_screen {
            if idle.contains(&current) {
                // Already on an idle screen: keep position and just show
                // without activation.
                return PresentationPlan::ShowInPlaceNoActivate;
            }
        }
        return move_to_screen(env, idle[0]);
    }
    // No idle screen (single monitor or foreground + cursor occupy all
    // screens): fall back to the active screen (foreground first).
    match active_screen(env) {
        Some(active) if window_screen_index(env) == Some(active) => {
            PresentationPlan::ShowInPlaceNoActivate
        }
        Some(active) => move_to_screen(env, active),
        None => PresentationPlan::ShowInPlaceNoActivate,
    }
}

fn plan_current_screen(env: &PresentationEnv) -> PresentationPlan {
    if env.monitors.is_empty() {
        return PresentationPlan::ShowInPlaceNoActivate;
    }
    match active_screen(env) {
        Some(active) if window_screen_index(env) == Some(active) => {
            PresentationPlan::ShowInPlaceNoActivate
        }
        Some(active) => move_to_screen(env, active),
        None => PresentationPlan::ShowInPlaceNoActivate,
    }
}

/// The single decision entry point for quiet window presentation.
pub fn plan_for_open(presentation: OpenPresentation, env: &PresentationEnv) -> PresentationPlan {
    match presentation {
        // Short-circuit before inspecting monitors/cursor/foreground.
        OpenPresentation::BackgroundOnly => PresentationPlan::DoNothing,
        OpenPresentation::OtherScreen => plan_other_screen(env),
        OpenPresentation::CurrentScreen => plan_current_screen(env),
    }
}

/// Load the persisted presentation during `.setup` and seed the in-memory
/// `AtomicU8` mirror. A read failure is logged and falls back to the default;
/// startup never fails because of this preference.
pub fn startup_load(app: &AppHandle, db: &AppDb) {
    let raw = match db.get_open_presentation() {
        Ok(raw) => raw,
        Err(err) => {
            eprintln!("[noteva-window-show] read open presentation failed: {err}");
            None
        }
    };
    let presentation = parse_open_presentation(raw.as_deref());
    let state = app.state::<AppState>();
    store_current_presentation(state.inner(), presentation);
}

/// Read the in-memory mirror. The single-instance callback uses this instead of
/// touching SQLite, so it stays non-blocking.
pub fn current_presentation(state: &AppState) -> OpenPresentation {
    presentation_from_atomic(state.open_presentation.load(Ordering::Acquire))
}

pub(crate) fn store_current_presentation(state: &AppState, value: OpenPresentation) {
    state
        .open_presentation
        .store(presentation_to_atomic(value), Ordering::Release);
}

fn target_still_available(app: &AppHandle, geometry: MoveGeometry) -> bool {
    let target = geometry.as_rect();
    let monitors = app.available_monitors().unwrap_or_default();
    monitors.iter().any(|monitor| {
        let position = monitor.position();
        let size = monitor.size();
        let bounds = ScreenRect {
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        };
        rect_intersection_area(bounds, target) > 0
    })
}

/// Present the existing main window according to `mode`. All failures are
/// logged and swallowed so `app:open-paths` is always emitted afterwards.
pub fn present_main_window(app: &AppHandle, window: &WebviewWindow, mode: OpenPresentation) {
    if mode == OpenPresentation::BackgroundOnly {
        return;
    }
    let env = collect_env(app, window);
    match plan_for_open(mode, &env) {
        PresentationPlan::DoNothing => {}
        PresentationPlan::ShowInPlaceNoActivate => apply_show_no_activate(window, None),
        PresentationPlan::MoveAndShowNoActivate(geometry) => {
            if target_still_available(app, geometry) {
                apply_show_no_activate(window, Some(geometry));
            } else {
                // Target monitor disappeared between planning and applying.
                apply_show_no_activate(window, None);
            }
        }
    }
}

fn round_to_i32(value: f64) -> i32 {
    let rounded = value.round();
    if rounded >= f64::from(i32::MAX) {
        i32::MAX
    } else if rounded <= f64::from(i32::MIN) {
        i32::MIN
    } else {
        rounded as i32
    }
}

/// Collect a read-only snapshot of the desktop environment for planning.
pub fn collect_env(app: &AppHandle, window: &WebviewWindow) -> PresentationEnv {
    let raw_monitors = app.available_monitors().unwrap_or_default();
    let primary_bounds = app.primary_monitor().ok().flatten().map(|monitor| {
        let position = monitor.position();
        let size = monitor.size();
        (position.x, position.y, size.width, size.height)
    });

    let mut monitors = Vec::with_capacity(raw_monitors.len());
    let mut primary_index = None;
    for (index, monitor) in raw_monitors.iter().enumerate() {
        let position = monitor.position();
        let size = monitor.size();
        let bounds = ScreenRect {
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        };
        let area = monitor.work_area();
        let work_area = ScreenRect {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width,
            height: area.size.height,
        };
        let primary = primary_bounds
            == Some((bounds.x, bounds.y, bounds.width, bounds.height));
        if primary && primary_index.is_none() {
            primary_index = Some(index);
        }
        monitors.push(MonitorInfo {
            index,
            bounds,
            work_area,
            name: monitor.name().cloned(),
            primary,
        });
    }

    let cursor = app.cursor_position().ok().and_then(|position| {
        if position.x.is_finite() && position.y.is_finite() {
            Some((round_to_i32(position.x), round_to_i32(position.y)))
        } else {
            None
        }
    });

    let outer_size = window.outer_size().ok().map(|size| (size.width, size.height));
    let outer_position = window.outer_position().ok();
    let window_bounds = match (outer_position, outer_size) {
        (Some(position), Some(size)) => Some(ScreenRect {
            x: position.x,
            y: position.y,
            width: size.0,
            height: size.1,
        }),
        _ => None,
    };

    PresentationEnv {
        monitors,
        primary_index,
        cursor,
        foreground: foreground_rect(),
        window_bounds,
        window_outer_size: outer_size,
        window_minimized: window.is_minimized().unwrap_or(false),
        window_maximized: window.is_maximized().unwrap_or(false),
        window_visible: window.is_visible().unwrap_or(false),
    }
}

#[cfg(target_os = "windows")]
fn foreground_rect() -> Option<ScreenRect> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowRect, IsIconic, IsWindow,
    };

    // SAFETY: `GetForegroundWindow` takes no arguments and returns a borrowed
    // window handle (NULL when unavailable); the handle is only inspected.
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.is_null() {
        return None;
    }
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    // SAFETY: `IsWindow`/`IsIconic` read the handle's state; `GetWindowRect`
    // writes into the valid stack-allocated RECT above. No ownership transfer.
    unsafe {
        if IsWindow(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return None;
        }
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return None;
        }
    }
    // Minimized/off-screen shell windows report sentinel coordinates such as
    // -32000; treat them as an unknown foreground.
    if rect.left <= -30000 || rect.top <= -30000 {
        return None;
    }
    let width = i64::from(rect.right) - i64::from(rect.left);
    let height = i64::from(rect.bottom) - i64::from(rect.top);
    if width <= 0 || height <= 0 {
        return None;
    }
    Some(ScreenRect {
        x: rect.left,
        y: rect.top,
        width: u32::try_from(width).ok()?,
        height: u32::try_from(height).ok()?,
    })
}

#[cfg(not(target_os = "windows"))]
fn foreground_rect() -> Option<ScreenRect> {
    // TODO(RK-05): macOS/Linux have no native foreground-window probe in this
    // batch; unrecognized foreground is treated as None.
    None
}

#[cfg(target_os = "windows")]
fn apply_show_no_activate(window: &WebviewWindow, geometry: Option<MoveGeometry>) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, IsIconic, SetWindowPos, ShowWindow, HWND_TOP, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
    };

    let hwnd: HWND = match window.hwnd() {
        Ok(hwnd) => hwnd.0 as isize as HWND,
        Err(err) => {
            // Last-resort visibility fallback (PRD 6.1.5): never request focus.
            eprintln!(
                "[noteva-window-show] hwnd unavailable ({err}); falling back to unminimize+show"
            );
            let _ = window.unminimize();
            let _ = window.show();
            return;
        }
    };

    // SAFETY: `GetForegroundWindow` has no preconditions and only reads state.
    let before_foreground = unsafe { GetForegroundWindow() };

    let visible = window.is_visible().unwrap_or(false);
    // SAFETY: `IsIconic` reads the window state for a live handle obtained from
    // Tauri's own window; it performs no writes.
    let minimized = window.is_minimized().unwrap_or(false) || unsafe { IsIconic(hwnd) } != 0;
    if !visible || minimized {
        // Scheme A (PRD 6.1.3 preferred): SW_SHOWNOACTIVATE restores to the most
        // recent size/position without activating. Q-01 still needs real-device
        // confirmation; if it activates a minimized window, switch to scheme B
        // (SetWindowPlacement + SW_SHOWNOACTIVATE) or C (ShowWindowAsync).
        // SAFETY: `ShowWindow` is called with a valid HWND and a documented
        // show command; the return value is intentionally ignored.
        let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
    }

    let foreground_after = match geometry {
        Some(geometry) => {
            let mut moved = true;
            if window.is_maximized().unwrap_or(false) {
                moved = leave_maximized_no_activate(hwnd, geometry);
                if !moved {
                    eprintln!(
                        "[noteva-window-show] unmaximize without activation failed; \
                         keeping window in place (RK-02 plan B)"
                    );
                }
            }
            if moved {
                let width = i32::try_from(geometry.width).unwrap_or(i32::MAX);
                let height = i32::try_from(geometry.height).unwrap_or(i32::MAX);
                // SAFETY: `SetWindowPos` repositions/resizes the live HWND with
                // SWP_NOACTIVATE, so the foreground window and keyboard focus
                // are not requested. `GetLastError` is read immediately on fail.
                let ok = unsafe {
                    SetWindowPos(
                        hwnd,
                        HWND_TOP,
                        geometry.x,
                        geometry.y,
                        width,
                        height,
                        SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    )
                };
                if ok == 0 {
                    let err = unsafe { windows_sys::Win32::Foundation::GetLastError() };
                    eprintln!("[noteva-window-show] SetWindowPos(move) failed: GetLastError={err}");
                }
            } else {
                // SAFETY: same as above; NOMOVE|NOSIZE keeps the maximized
                // window in place while raising it without activation.
                let ok = unsafe {
                    SetWindowPos(
                        hwnd,
                        HWND_TOP,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                    )
                };
                if ok == 0 {
                    let err = unsafe { windows_sys::Win32::Foundation::GetLastError() };
                    eprintln!(
                        "[noteva-window-show] SetWindowPos(in-place fallback) failed: \
                         GetLastError={err}"
                    );
                }
            }
            // SAFETY: read-only foreground check for diagnostics.
            unsafe { GetForegroundWindow() }
        }
        None => {
            // SAFETY: NOMOVE|NOSIZE plus NOACTIVATE raises without activation;
            // SHOWWINDOW also makes hidden windows visible without activating.
            let ok = unsafe {
                SetWindowPos(
                    hwnd,
                    HWND_TOP,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                )
            };
            if ok == 0 {
                let err = unsafe { windows_sys::Win32::Foundation::GetLastError() };
                eprintln!("[noteva-window-show] SetWindowPos(in-place) failed: GetLastError={err}");
            }
            // SAFETY: read-only foreground check for diagnostics.
            unsafe { GetForegroundWindow() }
        }
    };

    if foreground_after != before_foreground {
        eprintln!(
            "[noteva-window-show] foreground changed during quiet show: before={:?} after={:?}",
            before_foreground as isize, foreground_after as isize
        );
    }
}

/// PRD 6.1.4 plan A: leave maximized state without activation via
/// `SetWindowPlacement` (clears `WPF_RESTORETOMAXIMIZED`, writes the target
/// normal rectangle, sets `showCmd = SW_SHOWNOACTIVATE`). Returns false when
/// the caller should fall back to in-place no-activate show (plan B). Never
/// calls Tauri's `unmaximize`/`set_maximized`, which may activate.
#[cfg(target_os = "windows")]
fn leave_maximized_no_activate(
    hwnd: windows_sys::Win32::Foundation::HWND,
    geometry: MoveGeometry,
) -> bool {
    use windows_sys::Win32::Foundation::{GetLastError, POINT, RECT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowPlacement, IsZoomed, SetWindowPlacement, SW_SHOWNOACTIVATE, WINDOWPLACEMENT,
        WPF_RESTORETOMAXIMIZED,
    };

    let mut placement = WINDOWPLACEMENT {
        length: u32::try_from(std::mem::size_of::<WINDOWPLACEMENT>()).unwrap_or(u32::MAX),
        flags: 0,
        showCmd: 0,
        ptMinPosition: POINT { x: 0, y: 0 },
        ptMaxPosition: POINT { x: 0, y: 0 },
        rcNormalPosition: RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        },
    };
    // SAFETY: `GetWindowPlacement` writes into the initialized, properly sized
    // WINDOWPLACEMENT on the stack for a valid HWND.
    let got = unsafe { GetWindowPlacement(hwnd, &mut placement) };
    if got == 0 {
        let err = unsafe { GetLastError() };
        eprintln!("[noteva-window-show] GetWindowPlacement failed: GetLastError={err}");
        return false;
    }
    placement.flags &= !WPF_RESTORETOMAXIMIZED;
    let right = geometry
        .x
        .saturating_add(i32::try_from(geometry.width).unwrap_or(i32::MAX));
    let bottom = geometry
        .y
        .saturating_add(i32::try_from(geometry.height).unwrap_or(i32::MAX));
    placement.rcNormalPosition = RECT {
        left: geometry.x,
        top: geometry.y,
        right,
        bottom,
    };
    placement.showCmd = SW_SHOWNOACTIVATE as u32;
    // SAFETY: `SetWindowPlacement` reads the fully initialized struct; it is
    // passed as a shared pointer and targets the live HWND.
    let set = unsafe { SetWindowPlacement(hwnd, &placement) };
    if set == 0 {
        let err = unsafe { GetLastError() };
        eprintln!("[noteva-window-show] SetWindowPlacement failed: GetLastError={err}");
        return false;
    }
    // SAFETY: `IsZoomed` only reads the window state for the live HWND.
    if unsafe { IsZoomed(hwnd) } != 0 {
        eprintln!(
            "[noteva-window-show] window still maximized after SetWindowPlacement; \
             falling back to in-place show"
        );
        return false;
    }
    true
}

#[cfg(not(target_os = "windows"))]
fn apply_show_no_activate(window: &WebviewWindow, geometry: Option<MoveGeometry>) {
    // TODO(RK-05): macOS/Linux 未编译未实测，需后续专项（不引入任何平台专属
    // crate，也不使用平台原生消息调用）。最小降级：不恢复最小化/隐藏窗口，
    // 不显示、不聚焦；只在能拿到目标位置时用 Tauri set_position 移动。
    if window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(false) {
        return;
    }
    if let Some(geometry) = geometry {
        let _ = window.set_position(tauri::PhysicalPosition::new(geometry.x, geometry.y));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, width: u32, height: u32) -> ScreenRect {
        ScreenRect {
            x,
            y,
            width,
            height,
        }
    }

    fn mon(
        index: usize,
        bounds: ScreenRect,
        work_area: ScreenRect,
        primary: bool,
    ) -> MonitorInfo {
        MonitorInfo {
            index,
            bounds,
            work_area,
            name: None,
            primary,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn env(
        monitors: Vec<MonitorInfo>,
        primary_index: Option<usize>,
        cursor: Option<(i32, i32)>,
        foreground: Option<ScreenRect>,
        window_bounds: Option<ScreenRect>,
        window_outer_size: Option<(u32, u32)>,
    ) -> PresentationEnv {
        PresentationEnv {
            monitors,
            primary_index,
            cursor,
            foreground,
            window_bounds,
            window_outer_size,
            window_minimized: false,
            window_maximized: false,
            window_visible: true,
        }
    }

    fn screen_a(index: usize, primary: bool) -> MonitorInfo {
        mon(
            index,
            rect(0, 0, 1920, 1080),
            rect(0, 0, 1920, 1040),
            primary,
        )
    }

    fn screen_b(index: usize) -> MonitorInfo {
        mon(
            index,
            rect(1920, 0, 1920, 1080),
            rect(1920, 0, 1920, 1040),
            false,
        )
    }

    fn screen_c(index: usize) -> MonitorInfo {
        mon(
            index,
            rect(3840, 0, 1920, 1080),
            rect(3840, 0, 1920, 1040),
            false,
        )
    }

    fn two_screens() -> Vec<MonitorInfo> {
        vec![screen_a(0, true), screen_b(1)]
    }

    fn expect_move(plan: PresentationPlan) -> MoveGeometry {
        match plan {
            PresentationPlan::MoveAndShowNoActivate(geometry) => geometry,
            other => panic!("expected MoveAndShowNoActivate, got {other:?}"),
        }
    }

    #[test]
    fn rt01_parse_open_presentation_maps_known_values_and_falls_back() {
        assert_eq!(parse_open_presentation(None), OpenPresentation::OtherScreen);
        for raw in [
            "",
            "{}",
            "\"bogus\"",
            "\"OtherScreen\"",
            "\"CURRENTSCREEN\"",
            "\" otherScreen \"",
            "\"other_screen\"",
            "null",
            "123",
            "true",
        ] {
            assert_eq!(
                parse_open_presentation(Some(raw)),
                OpenPresentation::OtherScreen,
                "raw={raw:?}"
            );
        }
        assert_eq!(
            parse_open_presentation(Some("\"otherScreen\"")),
            OpenPresentation::OtherScreen
        );
        assert_eq!(
            parse_open_presentation(Some("\"currentScreen\"")),
            OpenPresentation::CurrentScreen
        );
        assert_eq!(
            parse_open_presentation(Some("\"backgroundOnly\"")),
            OpenPresentation::BackgroundOnly
        );
    }

    #[test]
    fn rt02_atomic_mapping_round_trips_and_falls_back() {
        let cases = [
            (OpenPresentation::OtherScreen, 0u8),
            (OpenPresentation::CurrentScreen, 1u8),
            (OpenPresentation::BackgroundOnly, 2u8),
        ];
        for (value, code) in cases {
            assert_eq!(presentation_to_atomic(value), code);
            assert_eq!(presentation_from_atomic(code), value);
        }
        for code in [3u8, 4, 9, 99, 255] {
            assert_eq!(
                presentation_from_atomic(code),
                OpenPresentation::OtherScreen
            );
        }
    }

    #[test]
    fn rt03_single_screen_keeps_position_for_other_and_current() {
        let monitors = vec![screen_a(0, true)];
        let fixture = env(
            monitors,
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(100, 100, 1280, 840)),
            Some((1280, 840)),
        );
        assert_eq!(
            plan_for_open(OpenPresentation::OtherScreen, &fixture),
            PresentationPlan::ShowInPlaceNoActivate
        );
        assert_eq!(
            plan_for_open(OpenPresentation::CurrentScreen, &fixture),
            PresentationPlan::ShowInPlaceNoActivate
        );
    }

    #[test]
    fn rt04_other_screen_moves_to_idle_screen_work_area_center() {
        let fixture = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(100, 100, 1280, 840)),
            Some((1280, 840)),
        );
        let geometry = expect_move(plan_for_open(OpenPresentation::OtherScreen, &fixture));
        assert_eq!(geometry.width, 1280);
        assert_eq!(geometry.height, 840);
        assert_eq!(geometry.x, 1920 + (1920 - 1280) / 2);
        assert_eq!(geometry.x, 2240);
        assert_eq!(geometry.y, (1040 - 840) / 2);
        assert_eq!(geometry.y, 100);
        assert!(
            i64::from(geometry.x) + i64::from(geometry.width)
                <= i64::from(1920i32 + 1920)
        );
    }

    #[test]
    fn rt05_unknown_window_bounds_still_moves_to_idle_screen() {
        let fixture = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            None,
            Some((1280, 840)),
        );
        assert_eq!(active_screen(&fixture), Some(0));
        assert_eq!(idle_screens(&fixture), vec![1]);
        let geometry = expect_move(plan_for_open(OpenPresentation::OtherScreen, &fixture));
        assert_eq!(
            geometry,
            MoveGeometry {
                x: 2240,
                y: 100,
                width: 1280,
                height: 840,
            }
        );
    }

    #[test]
    fn rt06_window_already_on_idle_screen_keeps_position() {
        let fixture = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(2000, 100, 800, 600)),
            Some((1280, 840)),
        );
        assert_eq!(
            plan_for_open(OpenPresentation::OtherScreen, &fixture),
            PresentationPlan::ShowInPlaceNoActivate
        );

        // Straddling A and B with the larger overlap on B also counts as B.
        let straddling = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(1800, 100, 800, 600)),
            Some((800, 600)),
        );
        assert_eq!(
            plan_for_open(OpenPresentation::OtherScreen, &straddling),
            PresentationPlan::ShowInPlaceNoActivate
        );
    }

    #[test]
    fn rt07_current_screen_prefers_foreground_over_cursor() {
        let fixture = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(2000, 100, 800, 600)),
            Some(rect(100, 100, 1280, 840)),
            Some((1280, 840)),
        );
        assert_eq!(active_screen(&fixture), Some(1));
        let geometry = expect_move(plan_for_open(OpenPresentation::CurrentScreen, &fixture));
        assert_eq!(
            geometry,
            MoveGeometry {
                x: 2240,
                y: 100,
                width: 1280,
                height: 840,
            }
        );

        let already_on_b = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(2000, 100, 800, 600)),
            Some(rect(2000, 100, 1280, 840)),
            Some((1280, 840)),
        );
        assert_eq!(
            plan_for_open(OpenPresentation::CurrentScreen, &already_on_b),
            PresentationPlan::ShowInPlaceNoActivate
        );
    }

    #[test]
    fn rt08_background_only_never_reads_environment_or_panics() {
        let empty = env(vec![], None, None, None, None, None);
        assert_eq!(
            plan_for_open(OpenPresentation::BackgroundOnly, &empty),
            PresentationPlan::DoNothing
        );
        let populated = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(2000, 100, 800, 600)),
            Some((1280, 840)),
        );
        assert_eq!(
            plan_for_open(OpenPresentation::BackgroundOnly, &populated),
            PresentationPlan::DoNothing
        );
    }

    #[test]
    fn rt09_no_idle_screen_falls_back_to_foreground_active_screen() {
        let fixture = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(2000, 100, 800, 600)),
            Some(rect(100, 100, 1280, 840)),
            Some((1280, 840)),
        );
        assert!(idle_screens(&fixture).is_empty());
        assert_eq!(active_screen(&fixture), Some(1));
        let geometry = expect_move(plan_for_open(OpenPresentation::OtherScreen, &fixture));
        assert_eq!(
            geometry,
            MoveGeometry {
                x: 2240,
                y: 100,
                width: 1280,
                height: 840,
            }
        );

        let already_on_active = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(2000, 100, 800, 600)),
            Some(rect(2000, 100, 1280, 840)),
            Some((1280, 840)),
        );
        assert_eq!(
            plan_for_open(OpenPresentation::OtherScreen, &already_on_active),
            PresentationPlan::ShowInPlaceNoActivate
        );
    }

    #[test]
    fn rt10_three_screens_stays_on_idle_or_moves_to_first_ranked_idle() {
        let monitors = vec![screen_a(0, true), screen_b(1), screen_c(2)];
        let on_idle_c = env(
            monitors.clone(),
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(4000, 100, 1280, 840)),
            Some((1280, 840)),
        );
        assert_eq!(idle_screens(&on_idle_c), vec![1, 2]);
        assert_eq!(
            plan_for_open(OpenPresentation::OtherScreen, &on_idle_c),
            PresentationPlan::ShowInPlaceNoActivate
        );

        let on_busy_a = env(
            monitors,
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(100, 100, 1280, 840)),
            Some((1280, 840)),
        );
        assert_eq!(idle_screens(&on_busy_a), vec![1, 2]);
        let geometry = expect_move(plan_for_open(OpenPresentation::OtherScreen, &on_busy_a));
        assert_eq!(
            geometry,
            MoveGeometry {
                x: 2240,
                y: 100,
                width: 1280,
                height: 840,
            }
        );
    }

    #[test]
    fn rt11_negative_coordinates_select_and_center_without_overflow() {
        let monitors = vec![
            mon(
                0,
                rect(0, 0, 2560, 1440),
                rect(0, 0, 2560, 1440),
                true,
            ),
            mon(
                1,
                rect(-1920, 0, 1920, 1080),
                rect(-1920, 0, 1920, 1040),
                false,
            ),
        ];
        assert_eq!(monitor_at_point(&monitors, -100, 100), Some(1));
        let fixture = env(
            monitors,
            Some(0),
            Some((-100, 100)),
            Some(rect(100, 100, 800, 600)),
            Some(rect(-1000, 100, 1280, 840)),
            Some((1280, 840)),
        );
        // Foreground screen (primary) and cursor screen (left) exhaust all
        // monitors; active screen is the foreground one.
        assert_eq!(active_screen(&fixture), Some(0));
        assert!(idle_screens(&fixture).is_empty());
        let geometry = expect_move(plan_for_open(OpenPresentation::OtherScreen, &fixture));
        assert_eq!(
            geometry,
            MoveGeometry {
                x: 640,
                y: 300,
                width: 1280,
                height: 840,
            }
        );
        assert!(geometry.x >= 0);
        assert!(geometry.y >= 0);

        let left = rect(-1920, 0, 1920, 1080);
        assert_eq!(rect_intersection_area(left, rect(-1500, 0, 1000, 500)), 500_000);
        assert_eq!(rect_intersection_area(left, rect(0, 0, 100, 100)), 0);
        assert!(rect_contains(left, -1920, 0));
        assert!(rect_contains(left, -1, 1079));
        assert!(!rect_contains(left, 0, 0));
    }

    #[test]
    fn rt12_negative_y_and_edge_bounds_are_left_closed_right_open() {
        let edge_a = rect(0, 0, 1920, 1080);
        let edge_b = rect(1920, 0, 1920, 1080);
        assert!(rect_contains(edge_a, 0, 0));
        assert!(rect_contains(edge_a, 1919, 1079));
        assert!(!rect_contains(edge_a, 1920, 0));
        assert!(!rect_contains(edge_a, 0, 1080));
        assert!(rect_contains(edge_b, 1920, 0));
        assert!(rect_contains(edge_a, 1919, 0));

        let edge_monitors = vec![
            mon(0, edge_a, rect(0, 0, 1920, 1040), true),
            mon(1, edge_b, rect(1920, 0, 1920, 1040), false),
        ];
        assert_eq!(monitor_at_point(&edge_monitors, 1920, 0), Some(1));
        assert_eq!(monitor_at_point(&edge_monitors, 1919, 0), Some(0));

        let upper = rect(0, -1080, 1920, 1080);
        assert_eq!(
            rect_intersection_area(upper, rect(0, -500, 100, 100)),
            10_000
        );
        assert_eq!(rect_intersection_area(upper, rect(0, 0, 100, 100)), 0);

        let monitors = vec![
            mon(0, rect(0, 0, 1920, 1080), rect(0, 0, 1920, 1040), false),
            mon(
                1,
                upper,
                rect(0, -1080, 1920, 1040),
                false,
            ),
            mon(
                2,
                rect(1920, 0, 1920, 1080),
                rect(1920, 0, 1920, 1040),
                true,
            ),
        ];
        let fixture = env(
            monitors,
            Some(2),
            Some((2000, 100)),
            Some(rect(1900, 0, 800, 600)),
            None,
            Some((1280, 840)),
        );
        // Both idle screens are non-primary: negative-y screen sorts first.
        assert_eq!(idle_screens(&fixture), vec![1, 0]);
        let geometry = expect_move(plan_for_open(OpenPresentation::OtherScreen, &fixture));
        assert_eq!(
            geometry,
            MoveGeometry {
                x: 320,
                y: -980,
                width: 1280,
                height: 840,
            }
        );
    }

    #[test]
    fn rt13_invalid_foreground_and_missing_cursor_follow_fallback_chain() {
        let monitors = two_screens();
        let invalid_foreground = rect(-32000, -32000, 100, 100);
        assert_eq!(screen_for_rect(&monitors, invalid_foreground), None);

        let no_cursor = env(
            monitors.clone(),
            Some(0),
            None,
            Some(invalid_foreground),
            Some(rect(100, 100, 800, 600)),
            Some((1280, 840)),
        );
        // Invalid foreground -> None; missing cursor -> None; primary fallback.
        assert_eq!(active_screen(&no_cursor), Some(0));
        assert_eq!(idle_screens(&no_cursor), vec![0, 1]);

        let cursor_only = env(
            monitors.clone(),
            Some(0),
            Some((2000, 100)),
            None,
            Some(rect(2000, 100, 800, 600)),
            Some((1280, 840)),
        );
        assert_eq!(active_screen(&cursor_only), Some(1));
        assert_eq!(idle_screens(&cursor_only), vec![0]);

        let foreground_wins = env(
            monitors.clone(),
            Some(0),
            Some((2000, 100)),
            Some(rect(100, 100, 800, 600)),
            Some(rect(2000, 100, 800, 600)),
            Some((1280, 840)),
        );
        assert_eq!(active_screen(&foreground_wins), Some(0));
        // Foreground screen (0) and cursor screen (1) are both excluded by
        // definition, so this two-screen desktop has no idle screen left.
        assert!(idle_screens(&foreground_wins).is_empty());

        let cursor_in_gap = env(
            monitors,
            Some(0),
            Some((9999, 9999)),
            None,
            None,
            None,
        );
        // Cursor outside every monitor -> ignored; primary screen wins.
        assert_eq!(active_screen(&cursor_in_gap), Some(0));
        assert_eq!(idle_screens(&cursor_in_gap), vec![0, 1]);
    }

    #[test]
    fn rt14_screen_for_rect_uses_center_then_max_overlap() {
        let monitors = vec![
            mon(0, rect(0, 0, 1000, 1000), rect(0, 0, 1000, 1000), false),
            mon(
                1,
                rect(1000, 0, 1000, 1000),
                rect(1000, 0, 1000, 1000),
                false,
            ),
        ];
        // Half on each screen: the center x=1000 falls into the right-open
        // left-closed monitor B.
        assert_eq!(screen_for_rect(&monitors, rect(500, 0, 1000, 1000)), Some(1));
        // 10% on A, 90% on B: center and overlap both choose B.
        assert_eq!(screen_for_rect(&monitors, rect(900, 0, 2000, 1000)), Some(1));
        // Entirely outside every monitor.
        assert_eq!(screen_for_rect(&monitors, rect(5000, 5000, 100, 100)), None);

        // Center point lies in the gap between monitors, so overlap decides.
        let gapped = vec![
            mon(0, rect(0, 0, 1000, 1000), rect(0, 0, 1000, 1000), false),
            mon(
                1,
                rect(2000, 0, 1000, 1000),
                rect(2000, 0, 1000, 1000),
                false,
            ),
        ];
        assert_eq!(screen_for_rect(&gapped, rect(800, 0, 2000, 1000)), Some(1));
        // Equal overlap ties go to the earlier monitor.
        assert_eq!(screen_for_rect(&gapped, rect(500, 0, 2000, 1000)), Some(0));
    }

    #[test]
    fn rt15_centered_in_clamps_to_work_area_and_floors_odd_offsets() {
        let cases = [
            (
                rect(0, 0, 1001, 1001),
                (600, 600),
                MoveGeometry {
                    x: 200,
                    y: 200,
                    width: 600,
                    height: 600,
                },
            ),
            (
                rect(0, 0, 1920, 1040),
                (3000, 2000),
                MoveGeometry {
                    x: 0,
                    y: 0,
                    width: 1920,
                    height: 1040,
                },
            ),
            (
                rect(-500, -400, 300, 200),
                (800, 600),
                MoveGeometry {
                    x: -500,
                    y: -400,
                    width: 300,
                    height: 200,
                },
            ),
            (
                rect(-1920, -1080, 1920, 1040),
                (1280, 840),
                MoveGeometry {
                    x: -1600,
                    y: -980,
                    width: 1280,
                    height: 840,
                },
            ),
            (
                rect(0, 0, 1920, 1040),
                (300, 200),
                MoveGeometry {
                    x: 680,
                    y: 310,
                    width: 560,
                    height: 420,
                },
            ),
        ];
        for (work, outer, expected) in cases {
            let geometry = centered_in(work, outer);
            assert_eq!(geometry, expected, "work={work:?} outer={outer:?}");
            assert!(geometry.width <= work.width);
            assert!(geometry.height <= work.height);
            let right = i64::from(geometry.x) + i64::from(geometry.width);
            let bottom = i64::from(geometry.y) + i64::from(geometry.height);
            let work_right = i64::from(work.x) + i64::from(work.width);
            let work_bottom = i64::from(work.y) + i64::from(work.height);
            assert!(i64::from(geometry.x) >= i64::from(work.x));
            assert!(i64::from(geometry.y) >= i64::from(work.y));
            assert!(right <= work_right);
            assert!(bottom <= work_bottom);
        }
    }

    #[test]
    fn rt16_monitor_list_order_does_not_override_primary_priority() {
        // Same two screens listed [B, A]; A carries the primary flag and
        // primary_index is unknown.
        let reordered = vec![screen_b(0), screen_a(1, true)];
        let fallback = env(
            reordered,
            None,
            None,
            None,
            None,
            Some((1280, 840)),
        );
        assert_eq!(active_screen(&fallback), Some(1));
        assert_eq!(
            plan_for_open(OpenPresentation::CurrentScreen, &fallback),
            PresentationPlan::MoveAndShowNoActivate(MoveGeometry {
                x: 320,
                y: 100,
                width: 1280,
                height: 840,
            })
        );

        // No primary_index and no primary flag -> first monitor (index 0).
        let unflagged = vec![screen_b(0), screen_a(1, false)];
        let fallback_zero = env(unflagged, None, None, None, None, None);
        assert_eq!(active_screen(&fallback_zero), Some(0));

        // Idle ranking puts the primary screen first regardless of list order.
        let three = vec![screen_b(0), screen_a(1, true), screen_c(2)];
        let idle = env(
            three,
            None,
            Some((4000, 100)),
            Some(rect(3900, 100, 800, 600)),
            None,
            Some((1280, 840)),
        );
        assert_eq!(idle_screens(&idle), vec![1, 0]);
    }

    #[test]
    fn rt17_idle_screens_order_is_deterministic_for_three_and_four_screens() {
        let three = vec![screen_a(0, true), screen_b(1), screen_c(2)];
        let three_cases = [
            (
                Some((100, 100)),
                Some(rect(0, 0, 800, 600)),
                vec![1, 2],
            ),
            (
                Some((4000, 100)),
                Some(rect(2000, 100, 800, 600)),
                vec![0],
            ),
            (
                Some((4000, 100)),
                Some(rect(4000, 100, 800, 600)),
                vec![0, 1],
            ),
            (
                Some((2000, 100)),
                Some(rect(0, 0, 800, 600)),
                vec![2],
            ),
            (None, None, vec![0, 1, 2]),
        ];
        for (cursor, foreground, expected) in three_cases {
            let fixture = env(
                three.clone(),
                Some(0),
                cursor,
                foreground,
                None,
                None,
            );
            assert_eq!(
                idle_screens(&fixture),
                expected,
                "cursor={cursor:?} foreground={foreground:?}"
            );
        }

        let four = vec![
            screen_a(0, true),
            mon(
                1,
                rect(-1920, 0, 1920, 1080),
                rect(-1920, 0, 1920, 1040),
                false,
            ),
            screen_b(2),
            mon(
                3,
                rect(0, -1080, 1920, 1080),
                rect(0, -1080, 1920, 1040),
                false,
            ),
        ];
        let four_cases = [
            (None, None, vec![0, 1, 3, 2]),
            (
                Some((100, 100)),
                Some(rect(0, 0, 800, 600)),
                vec![1, 3, 2],
            ),
            (
                Some((2000, 100)),
                Some(rect(0, 0, 800, 600)),
                vec![1, 3],
            ),
            (
                Some((100, -500)),
                Some(rect(-1500, 100, 800, 600)),
                vec![0, 2],
            ),
        ];
        for (cursor, foreground, expected) in four_cases {
            let fixture = env(
                four.clone(),
                Some(0),
                cursor,
                foreground,
                None,
                None,
            );
            assert_eq!(
                idle_screens(&fixture),
                expected,
                "cursor={cursor:?} foreground={foreground:?}"
            );
        }
    }

    #[test]
    fn rt18_window_state_flags_do_not_change_plan() {
        let move_fixture = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(100, 100, 1280, 840)),
            Some((1280, 840)),
        );
        let keep_fixture = env(
            two_screens(),
            Some(0),
            Some((100, 100)),
            Some(rect(0, 0, 800, 600)),
            Some(rect(2000, 100, 1280, 840)),
            Some((1280, 840)),
        );
        for base in [&move_fixture, &keep_fixture] {
            let expected_other = plan_for_open(OpenPresentation::OtherScreen, base);
            let expected_current = plan_for_open(OpenPresentation::CurrentScreen, base);
            for minimized in [false, true] {
                for maximized in [false, true] {
                    for visible in [false, true] {
                        let mut toggled = base.clone();
                        toggled.window_minimized = minimized;
                        toggled.window_maximized = maximized;
                        toggled.window_visible = visible;
                        assert_eq!(
                            plan_for_open(OpenPresentation::OtherScreen, &toggled),
                            expected_other
                        );
                        assert_eq!(
                            plan_for_open(OpenPresentation::CurrentScreen, &toggled),
                            expected_current
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn rt21_open_presentation_serde_matches_storage_format() {
        let cases = [
            (OpenPresentation::OtherScreen, "\"otherScreen\""),
            (OpenPresentation::CurrentScreen, "\"currentScreen\""),
            (OpenPresentation::BackgroundOnly, "\"backgroundOnly\""),
        ];
        for (value, literal) in cases {
            let json = serde_json::to_string(&value).unwrap();
            assert_eq!(json, literal);
            assert_eq!(parse_open_presentation(Some(&json)), value);
        }
        // Unknown/case-mismatched wire values are rejected by serde.
        assert!(serde_json::from_str::<OpenPresentation>("\"bogus\"").is_err());
        assert!(serde_json::from_str::<OpenPresentation>("\"OtherScreen\"").is_err());
    }
}
