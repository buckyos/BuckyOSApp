// Tray icon for BuckyOS App. Desktop-only (Mac / Windows / Linux).
//
// Architecture:
// - The Rust side owns the OS tray icon and menu objects.
// - The frontend (React) owns translations and confirmation dialogs.
//   It pushes labels via `tray_set_labels` whenever the locale changes
//   and toggles the icon via `tray_set_enabled`.
// - When a user clicks an action item that needs confirmation (start /
//   stop / restart / refresh) the Rust side does NOT execute it; it
//   emits `TRAY_ACTION_EVENT` with the action name. The frontend brings
//   the window to front, asks for confirmation in a translated dialog,
//   and only then invokes the corresponding command.
// - "Open BuckyOS App" is handled directly in Rust (just show + focus).
// - "Quit BuckyOS App" is also handled in Rust (clean app exit).
//
// Service state comes from the `buckyos-node-control` crate, which
// BuckyOS's own tools use too. `node_control::node_check` runs the
// real probe (process scan, TCP, launchctl/systemctl/schtasks query)
// and `node_start` / `node_stop` route through the appropriate
// host-control model internally — the tray layer just calls them.
// Because these calls are blocking and can take 0.5–2s, every tray
// command is `async` and offloads to `tauri::async_runtime::spawn_blocking`.

use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex,
};
use std::time::Duration;

use buckyos_node_control::{
    self as node_control, NodeCheckOptions, NodeCheckReport, NodeFaultLevel, NodeHostControlModel,
    NodeStartRequest, NodeStopRequest,
};
use serde::{Deserialize, Serialize};
use tauri::{
    image::Image,
    menu::{
        CheckMenuItem, CheckMenuItemBuilder, MenuBuilder, MenuItem, MenuItemBuilder, Submenu,
        SubmenuBuilder,
    },
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindowBuilder, Wry,
};

use crate::error::{CommandErrors, CommandResult};
use crate::notify::model::Alert;
use crate::notify::NotifyManager;

pub const TRAY_ID: &str = "buckyos-tray";
pub const TRAY_ACTION_EVENT: &str = "buckyos://tray-action";
pub const TRAY_STATE_EVENT: &str = "buckyos://tray-state";
/// Asks the local page to show one of its tabs.
pub const TRAY_SHOW_EVENT: &str = "buckyos://tray-show";
const POPOVER_LABEL: &str = "aux_tray";
// The corresponding row and section sizes are in windows.css.
const POPOVER_WIDTH: f64 = 368.0;
const POPOVER_ROW: f64 = 56.0;
const POPOVER_ZONE: f64 = 32.0;
const POPOVER_FRAME: f64 = 2.0 + 48.0 + 38.0; // border, header, footer
const POPOVER_MAX_HEIGHT: f64 = 440.0;
/// The pointer may cross the gap between the icon and the popover.
const POPOVER_LEAVE: Duration = Duration::from_millis(450);
const FLASH: Duration = Duration::from_millis(600);
/// macOS menu bar items act on a click, as chat apps' do: the icon opens what arrived, and the
/// popover stays until a click elsewhere. Hovering shows nothing there. Elsewhere the popover
/// follows the pointer.
const CLICK_POPOVER: bool = cfg!(target_os = "macos");
/// A click on the icon that took the popover's focus closes it; it must not open it again.
const REOPEN_GRACE: Duration = Duration::from_millis(300);

const ICON_BYTES: &[u8] = include_bytes!("../icons/32x32.png");

// Time to wait after start/stop before re-probing real state. The host
// service managers (launchd / systemd / schtasks) and node_daemon spawn
// take a moment to settle — too short and the recheck still sees the
// transient state.
const POST_ACTION_SETTLE_MS: u64 = 1500;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceStatus {
    Running,
    #[default]
    Stopped,
    /// Active install/runtime expected to be up but isn't.
    Error,
    /// `etc/node_identity.json` doesn't exist — device hasn't been
    /// activated yet. Service start/stop is meaningless until the user
    /// completes activation in the App.
    NotActivated,
    /// macOS: BuckyOS Runtime is installed but not bound to an OS user yet
    /// (installed while nobody was logged in). Opening BuckyOS Runtime
    /// finishes the setup.
    NeedsSetup,
    Starting,
    Stopping,
    Refreshing,
    /// The client backs up, restores or resets the local BuckyOS (node_backup): nothing else
    /// starts or stops it meanwhile.
    Maintenance,
}

/// How node_daemon is being run on this device.
///
/// Derived from `NodeHostControlModel`:
/// - DirectProcess          → Dev
/// - ServiceManager         → Installed
/// - ScheduledLauncher      → Installed
/// - ContainerizedRuntime   → Installed
/// - Unknown                → Unknown
///
/// `node_control::node_start` / `node_stop` already dispatch to the
/// right backend internally based on the host-control model, so the
/// tray layer never branches on this value for control logic. It is
/// kept purely as a UI hint shown next to the status text.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeploymentMode {
    Dev,
    Installed,
    #[default]
    Unknown,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct TrayLabels {
    pub tooltip: String,
    /// Status text shown at the top of the local services submenu.
    /// Composed as `<status_text>（<deployment_text>）` when the
    /// deployment text is non-empty.
    pub status_running: String,
    pub status_stopped: String,
    pub status_error: String,
    pub status_not_activated: String,
    pub status_needs_setup: String,
    pub status_starting: String,
    pub status_stopping: String,
    pub status_refreshing: String,
    pub status_maintenance: String,
    /// Suffix indicating how node_daemon is hosted on this device.
    pub deployment_dev: String,
    pub deployment_installed: String,
    /// Empty by default — Unknown means "we couldn't tell", so we
    /// usually omit the suffix entirely.
    pub deployment_unknown: String,
    pub submenu_actions: String,
    pub action_start: String,
    pub action_stop: String,
    pub action_restart: String,
    pub action_refresh: String,
    /// macOS only: finish the Runtime setup, request its privacy
    /// permissions, toggle its login autostart.
    pub action_setup: String,
    pub action_permissions: String,
    pub action_autostart: String,
    pub action_open_app: String,
    pub action_quit: String,
    /// What the icon says about unread things; with `{count}`.
    pub unread: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct TrayStateSnapshot {
    pub enabled: bool,
    pub status: ServiceStatus,
    pub deployment: DeploymentMode,
    /// macOS login autostart of BuckyOS Runtime; `None` when not applicable.
    pub autostart: Option<bool>,
}

pub struct TrayState {
    enabled: AtomicBool,
    /// Set by the client for as long as it backs up, restores or resets the local BuckyOS.
    maintenance: AtomicBool,
    inner: Mutex<TrayInner>,
    unread: AtomicU64,
    urgent: AtomicBool,
    flashing: AtomicBool,
    /// Counts pointer enters and leaves, so that a late "leave" does not close a popover the
    /// pointer came back to.
    hover: AtomicU64,
    popover: Mutex<PopoverState>,
}

/// Not every platform reports each pointer enter, so a move over the icon opens the popover too.
#[derive(Default)]
struct PopoverState {
    /// Kept while the pointer moves from the icon to the window.
    anchor: Option<tauri::Rect>,
    height: Option<f64>,
    opening: bool,
    inside: bool,
    /// The desktop may deliver the icon's leave event after the webview's pointer enter.
    over_window: bool,
    /// The system tray can take focus on mouse-down, before we receive the click.
    main_focused: bool,
    /// The icon was clicked; nothing pops up until the pointer left it.
    clicked: bool,
    /// macOS: opened by a click, kept until dismissed.
    pinned: bool,
    /// macOS: when it last closed because something else was clicked.
    dismissed_at: Option<std::time::Instant>,
}

impl PopoverState {
    fn wanted(&self) -> bool {
        if CLICK_POPOVER {
            self.pinned
        } else {
            self.inside && !self.clicked
        }
    }
}

struct TrayInner {
    status: ServiceStatus,
    deployment: DeploymentMode,
    autostart: Option<bool>,
    labels: TrayLabels,
    has_recent: bool,
    tray: Option<TrayIcon<Wry>>,
    items: Option<TrayMenuItems>,
}

struct TrayMenuItems {
    status: MenuItem<Wry>,
    start: MenuItem<Wry>,
    stop: MenuItem<Wry>,
    restart: MenuItem<Wry>,
    refresh: MenuItem<Wry>,
    setup: MenuItem<Wry>,
    permissions: MenuItem<Wry>,
    autostart: CheckMenuItem<Wry>,
    open_app: MenuItem<Wry>,
    quit: MenuItem<Wry>,
    actions_submenu: Submenu<Wry>,
}

impl TrayState {
    pub fn new() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            maintenance: AtomicBool::new(false),
            inner: Mutex::new(TrayInner {
                status: ServiceStatus::Stopped,
                deployment: DeploymentMode::Unknown,
                autostart: None,
                labels: TrayLabels::default(),
                has_recent: false,
                tray: None,
                items: None,
            }),
            unread: AtomicU64::new(0),
            urgent: AtomicBool::new(false),
            flashing: AtomicBool::new(false),
            hover: AtomicU64::new(0),
            popover: Mutex::new(PopoverState::default()),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    fn snapshot(&self) -> TrayStateSnapshot {
        let guard = self.inner.lock().expect("tray state poisoned");
        TrayStateSnapshot {
            enabled: self.is_enabled(),
            status: guard.status,
            deployment: guard.deployment,
            autostart: guard.autostart,
        }
    }
}

fn install_tray(app: &AppHandle, state: &TrayState) -> CommandResult<()> {
    let mut guard = state.inner.lock().expect("tray state poisoned");
    if guard.tray.is_some() {
        return Ok(());
    }

    let labels = guard.labels.clone();
    let status = guard.status;
    let deployment = guard.deployment;
    let autostart = guard.autostart;

    let status_item =
        MenuItemBuilder::with_id("tray_status", &status_text(&labels, status, deployment))
            .enabled(false)
            .build(app)
            .map_err(|e| CommandErrors::internal(format!("tray status item: {e}")))?;
    let start_item = MenuItemBuilder::with_id("tray_start", &or_default(&labels.action_start, "Start"))
        .enabled(can_start(status))
        .build(app)
        .map_err(|e| CommandErrors::internal(format!("tray start item: {e}")))?;
    let stop_item = MenuItemBuilder::with_id("tray_stop", &or_default(&labels.action_stop, "Stop"))
        .enabled(can_stop(status))
        .build(app)
        .map_err(|e| CommandErrors::internal(format!("tray stop item: {e}")))?;
    let restart_item =
        MenuItemBuilder::with_id("tray_restart", &or_default(&labels.action_restart, "Restart"))
            .enabled(can_restart(status))
            .build(app)
            .map_err(|e| CommandErrors::internal(format!("tray restart item: {e}")))?;
    let refresh_item =
        MenuItemBuilder::with_id("tray_refresh", &or_default(&labels.action_refresh, "Refresh"))
            .enabled(can_refresh(status))
            .build(app)
            .map_err(|e| CommandErrors::internal(format!("tray refresh item: {e}")))?;

    let setup_item =
        MenuItemBuilder::with_id("tray_setup", &or_default(&labels.action_setup, "Finish setup…"))
            .enabled(can_setup(status))
            .build(app)
            .map_err(|e| CommandErrors::internal(format!("tray setup item: {e}")))?;
    let permissions_item = MenuItemBuilder::with_id(
        "tray_permissions",
        &or_default(&labels.action_permissions, "Desktop permissions…"),
    )
    .enabled(can_request_permissions(status))
    .build(app)
    .map_err(|e| CommandErrors::internal(format!("tray permissions item: {e}")))?;
    let autostart_item = CheckMenuItemBuilder::with_id(
        "tray_autostart",
        &or_default(&labels.action_autostart, "Start at login"),
    )
    .checked(autostart.unwrap_or(false))
    .enabled(autostart.is_some())
    .build(app)
    .map_err(|e| CommandErrors::internal(format!("tray autostart item: {e}")))?;

    let mut actions_builder = SubmenuBuilder::with_id(
        app,
        "tray_actions",
        &or_default(&labels.submenu_actions, "Local services"),
    )
    .item(&status_item)
    .item(&refresh_item)
    .separator()
    .item(&start_item)
    .item(&stop_item)
    .item(&restart_item);
    if cfg!(target_os = "macos") {
        actions_builder = actions_builder
            .separator()
            .item(&setup_item)
            .item(&permissions_item)
            .item(&autostart_item);
    }
    let actions_submenu = actions_builder
        .build()
        .map_err(|e| CommandErrors::internal(format!("tray actions submenu: {e}")))?;

    let open_app_item = MenuItemBuilder::with_id(
        "tray_open_app",
        &or_default(&labels.action_open_app, "Open BuckyOS App"),
    )
    .build(app)
    .map_err(|e| CommandErrors::internal(format!("tray open-app item: {e}")))?;
    let quit_item = MenuItemBuilder::with_id(
        "tray_quit",
        &or_default(&labels.action_quit, "Quit BuckyOS App"),
    )
    .build(app)
    .map_err(|e| CommandErrors::internal(format!("tray quit item: {e}")))?;

    let menu = MenuBuilder::new(app)
        .item(&open_app_item)
        .item(&actions_submenu)
        .separator()
        .item(&quit_item)
        .build()
        .map_err(|e| CommandErrors::internal(format!("tray menu: {e}")))?;

    let icon = tray_icon(status, false, true)?;

    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        // Render the icon in full color rather than as a macOS template
        // image — the BuckyOS logo is colored, not monochrome.
        .icon_as_template(false)
        .tooltip(or_default(&labels.tooltip, "BuckyOS"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(handle_menu_event)
        .on_tray_icon_event(|tray, event| handle_tray_event(tray.app_handle(), event))
        .build(app)
        .map_err(|e| CommandErrors::internal(format!("tray build: {e}")))?;

    guard.tray = Some(tray);
    guard.items = Some(TrayMenuItems {
        status: status_item,
        start: start_item,
        stop: stop_item,
        restart: restart_item,
        refresh: refresh_item,
        setup: setup_item,
        permissions: permissions_item,
        autostart: autostart_item,
        open_app: open_app_item,
        quit: quit_item,
        actions_submenu,
    });
    state.enabled.store(true, Ordering::Release);
    drop(guard);
    notifications_changed(app);
    Ok(())
}

fn uninstall_tray(app: &AppHandle, state: &TrayState) {
    let mut guard = state.inner.lock().expect("tray state poisoned");
    guard.items = None;
    if guard.tray.take().is_some() {
        let _ = app.remove_tray_by_id(TRAY_ID);
    }
    state.enabled.store(false, Ordering::Release);
    drop(guard);
    {
        let mut popover = state.popover.lock().expect("tray popover poisoned");
        popover.inside = false;
        popover.anchor = None;
        popover.clicked = false;
        popover.main_focused = false;
    }
    close_popover(app);
}

fn refresh_menu(state: &TrayState) {
    let guard = state.inner.lock().expect("tray state poisoned");
    let Some(items) = guard.items.as_ref() else {
        return;
    };

    let labels = &guard.labels;
    let status = guard.status;
    let deployment = guard.deployment;
    let autostart = guard.autostart;

    let _ = items.status.set_text(&status_text(labels, status, deployment));
    let _ = items.start.set_text(&or_default(&labels.action_start, "Start"));
    let _ = items.stop.set_text(&or_default(&labels.action_stop, "Stop"));
    let _ = items
        .restart
        .set_text(&or_default(&labels.action_restart, "Restart"));
    let _ = items
        .refresh
        .set_text(&or_default(&labels.action_refresh, "Refresh"));
    let _ = items
        .actions_submenu
        .set_text(&or_default(&labels.submenu_actions, "Local services"));
    let _ = items
        .open_app
        .set_text(&or_default(&labels.action_open_app, "Open BuckyOS App"));
    let _ = items
        .quit
        .set_text(&or_default(&labels.action_quit, "Quit BuckyOS App"));

    let _ = items.start.set_enabled(can_start(status));
    let _ = items.stop.set_enabled(can_stop(status));
    let _ = items.restart.set_enabled(can_restart(status));
    let _ = items.refresh.set_enabled(can_refresh(status));
    let _ = items
        .setup
        .set_text(&or_default(&labels.action_setup, "Finish setup…"));
    let _ = items
        .permissions
        .set_text(&or_default(&labels.action_permissions, "Desktop permissions…"));
    let _ = items
        .autostart
        .set_text(&or_default(&labels.action_autostart, "Start at login"));
    let _ = items.setup.set_enabled(can_setup(status));
    let _ = items.permissions.set_enabled(can_request_permissions(status));
    let _ = items.autostart.set_enabled(autostart.is_some());
    let _ = items.autostart.set_checked(autostart.unwrap_or(false));

    if let Some(tray) = guard.tray.as_ref() {
        let unread = state.unread.load(Ordering::Acquire);
        let _ = tray.set_tooltip(tooltip(labels, unread, guard.has_recent));
        // While it flashes, the flash draws the icon.
        if !state.flashing.load(Ordering::Acquire) {
            if let Ok(icon) = tray_icon(status, unread > 0, true) {
                let _ = tray.set_icon(Some(icon));
            }
        }
    }
}

/// Nothing where the popover says it: the two would cover each other.
fn tooltip(labels: &TrayLabels, unread: u64, has_recent: bool) -> Option<String> {
    let base = or_default(&labels.tooltip, "BuckyOS");
    if cfg!(any(target_os = "windows", target_os = "macos")) {
        return (!has_recent).then_some(base);
    }
    if unread == 0 {
        return Some(base);
    }
    Some(format!("{base}\n{}", or_default(&labels.unread, "{count} unread").replace("{count}", &badge_text(unread))))
}

fn badge_text(count: u64) -> String {
    if count > 99 {
        "99+".to_string()
    } else {
        count.to_string()
    }
}

// ---------- notifications ----------

/// What the icon says of this device's services, in its lower right corner. It is drawn into the
/// icon, as the unread dot is: text beside the icon shows on macOS only, Windows has no place for
/// it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StatusMark {
    None,
    /// Something to do first: activate the device, or finish setting up the runtime.
    Pending,
    /// Should be running but is not.
    Warning,
}

fn status_mark(status: ServiceStatus) -> StatusMark {
    match status {
        ServiceStatus::Error => StatusMark::Warning,
        ServiceStatus::NotActivated | ServiceStatus::NeedsSetup | ServiceStatus::Maintenance => StatusMark::Pending,
        ServiceStatus::Running
        | ServiceStatus::Stopped
        | ServiceStatus::Starting
        | ServiceStatus::Stopping
        | ServiceStatus::Refreshing => StatusMark::None,
    }
}

/// The icon, with a dot in the upper right corner when something is unread and the status mark in
/// the lower right one. `visible = false` is the dark half of a flash.
fn tray_icon(status: ServiceStatus, unread: bool, visible: bool) -> CommandResult<Image<'static>> {
    let icon = Image::from_bytes(ICON_BYTES).map_err(|e| CommandErrors::internal(format!("tray icon decode: {e}")))?;
    let (width, height) = (icon.width(), icon.height());
    let mut pixels = icon.rgba().to_vec();
    if !visible {
        for pixel in pixels.chunks_exact_mut(4) {
            pixel[3] /= 5;
        }
    }
    if visible {
        mark_status(&mut pixels, width as usize, height as usize, status_mark(status));
    }
    if unread && visible {
        mark_unread(&mut pixels, width as usize, height as usize);
    }
    Ok(Image::new_owned(pixels, width, height))
}

fn mark_unread(pixels: &mut [u8], width: usize, height: usize) {
    const DOT: [u8; 3] = [0xe5, 0x48, 0x4d];
    let radius = width as f32 * 0.2;
    draw_dot(pixels, width, height, (width as f32 - radius - 0.5, radius + 0.5), radius, DOT);
}

fn mark_status(pixels: &mut [u8], width: usize, height: usize, mark: StatusMark) {
    const AMBER: [u8; 3] = [0xf5, 0x9e, 0x0b];
    const GRAY: [u8; 3] = [0x8e, 0x8e, 0x93];
    let color = match mark {
        StatusMark::None => return,
        StatusMark::Pending => GRAY,
        StatusMark::Warning => AMBER,
    };
    let radius = width as f32 * 0.24;
    let center = (width as f32 - radius - 0.5, height as f32 - radius - 0.5);
    draw_dot(pixels, width, height, center, radius, color);
    if mark == StatusMark::Warning {
        draw_exclamation(pixels, width, height, center, radius);
    }
}

/// A filled circle with a clear ring around it, which keeps it apart from the icon.
fn draw_dot(pixels: &mut [u8], width: usize, height: usize, center: (f32, f32), radius: f32, color: [u8; 3]) {
    let ring = width as f32 * 0.06;
    for y in 0..height {
        for x in 0..width {
            let distance = ((x as f32 - center.0).powi(2) + (y as f32 - center.1).powi(2)).sqrt();
            if distance > radius + ring {
                continue;
            }
            let pixel = &mut pixels[(y * width + x) * 4..][..4];
            pixel[..3].copy_from_slice(&color);
            pixel[3] = coverage(distance - radius);
        }
    }
}

/// A white "!" on a dot: a bar, and a point under it.
fn draw_exclamation(pixels: &mut [u8], width: usize, height: usize, center: (f32, f32), radius: f32) {
    let (bar_top, bar_bottom) = (center.1 - radius * 0.52, center.1 + radius * 0.08);
    let bar_half_width = radius * 0.14;
    let (point_y, point_radius) = (center.1 + radius * 0.46, radius * 0.16);
    for y in 0..height {
        for x in 0..width {
            let (px, py) = (x as f32, y as f32);
            let bar = (px - center.0).hypot(py - py.clamp(bar_top, bar_bottom)) - bar_half_width;
            let point = (px - center.0).hypot(py - point_y) - point_radius;
            let ink = coverage(bar.min(point)) as f32 / 255.0;
            if ink == 0.0 {
                continue;
            }
            let pixel = &mut pixels[(y * width + x) * 4..][..4];
            for channel in &mut pixel[..3] {
                *channel = (*channel as f32 + (255.0 - *channel as f32) * ink).round() as u8;
            }
        }
    }
}

/// How much of a pixel lies inside a shape, from its signed distance to the edge: smooth edges.
fn coverage(signed_distance: f32) -> u8 {
    ((0.5 - signed_distance).clamp(0.0, 1.0) * 255.0).round() as u8
}

/// Unread counts or recent notifications changed.
pub fn notifications_changed<R: Runtime>(app: &AppHandle<R>) {
    let Some(manager) = app.try_state::<NotifyManager>() else { return };
    let Some(state) = app.try_state::<TrayState>() else { return };
    let (unread, urgent) = manager.totals();
    state.unread.store(unread, Ordering::Release);
    state.urgent.store(urgent, Ordering::Release);
    {
        let mut guard = state.inner.lock().expect("tray state poisoned");
        guard.has_recent = manager.has_recent();
        if let Some(tray) = guard.tray.as_ref() {
            if !state.flashing.load(Ordering::Acquire) {
                if let Ok(icon) = tray_icon(guard.status, unread > 0, true) {
                    let _ = tray.set_icon(Some(icon));
                }
            }
            let _ = tray.set_tooltip(tooltip(&guard.labels, unread, guard.has_recent));
        }
    }
    if urgent && !state.flashing.swap(true, Ordering::AcqRel) {
        flash(app);
    }
    sync_popover(app);
}

/// Until nothing urgent waits any more.
fn flash<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut visible = false;
        loop {
            let state = app.state::<TrayState>();
            let urgent = state.urgent.load(Ordering::Acquire) && state.is_enabled();
            let unread = state.unread.load(Ordering::Acquire) > 0;
            {
                let guard = state.inner.lock().expect("tray state poisoned");
                if let (Some(tray), Ok(icon)) = (guard.tray.as_ref(), tray_icon(guard.status, unread, visible || !urgent)) {
                    let _ = tray.set_icon(Some(icon));
                }
            }
            if !urgent {
                state.flashing.store(false, Ordering::Release);
                return;
            }
            visible = !visible;
            tokio::time::sleep(FLASH).await;
        }
    });
}

fn handle_tray_event<R: Runtime>(app: &AppHandle<R>, event: TrayIconEvent) {
    if CLICK_POPOVER {
        match event {
            TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, rect, .. } => {
                click_menu_bar_icon(app, rect)
            }
            // the menu opens instead
            TrayIconEvent::Click { button: MouseButton::Right, .. } => close_popover(app),
            _ => {}
        }
        return;
    }
    let state = app.state::<TrayState>();
    match event {
        TrayIconEvent::Click { button, button_state, .. } => {
            state.popover.lock().expect("tray popover poisoned").clicked = true;
            close_popover(app);
            // Every release is one toggle, including both releases of a rapid pair on Windows.
            if button == MouseButton::Left && button_state == MouseButtonState::Up {
                let had_focus = state.popover.lock().expect("tray popover poisoned").main_focused;
                let shown = toggle_main_window(app, had_focus);
                state.popover.lock().expect("tray popover poisoned").main_focused = shown;
            }
        }
        TrayIconEvent::Enter { rect, .. } | TrayIconEvent::Move { rect, .. } => {
            state.hover.fetch_add(1, Ordering::AcqRel);
            let focused = app.get_webview_window("main").is_some_and(|w| w.is_focused().unwrap_or(false));
            {
                let mut popover = state.popover.lock().expect("tray popover poisoned");
                popover.inside = true;
                popover.anchor = Some(rect);
                if !popover.clicked {
                    popover.main_focused = focused;
                }
            }
            open_popover(app, rect);
        }
        TrayIconEvent::Leave { .. } => {
            {
                let mut popover = state.popover.lock().expect("tray popover poisoned");
                popover.clicked = false;
                popover.inside = false;
                popover.main_focused = false;
            }
            leave_popover(app);
        }
        _ => {}
    }
}

#[derive(Debug, PartialEq, Eq)]
enum MenuBarClick {
    ClosePopover,
    OpenPopover,
    ToggleWindow,
}

/// What arrived since the app started, if anything did; otherwise the main window. A second click
/// closes the popover, and so does the click that took its focus.
fn menu_bar_click(popover: &mut PopoverState, shown: bool, now: std::time::Instant) -> MenuBarClick {
    let dismissed = popover.dismissed_at.take().is_some_and(|at| now.duration_since(at) < REOPEN_GRACE);
    if dismissed || shown {
        MenuBarClick::ClosePopover
    } else if popover.height.is_some() {
        popover.pinned = true;
        MenuBarClick::OpenPopover
    } else {
        MenuBarClick::ToggleWindow
    }
}

fn click_menu_bar_icon<R: Runtime>(app: &AppHandle<R>, rect: tauri::Rect) {
    let shown = popover_shown(app);
    let click = {
        let state = app.state::<TrayState>();
        let mut popover = state.popover.lock().expect("tray popover poisoned");
        popover.anchor = Some(rect);
        menu_bar_click(&mut popover, shown, std::time::Instant::now())
    };
    match click {
        MenuBarClick::ClosePopover => close_popover(app),
        MenuBarClick::OpenPopover => open_popover(app, rect),
        MenuBarClick::ToggleWindow => {
            toggle_main_window(app, false);
        }
    }
}

fn popover_shown<R: Runtime>(app: &AppHandle<R>) -> bool {
    let state = app.state::<TrayState>();
    let opening = state.popover.lock().expect("tray popover poisoned").opening;
    opening || app.get_webview_window(POPOVER_LABEL).is_some()
}

/// Read the current list on the UI thread. A delayed update from another Zone must not put
/// cleared rows back, and clicking the tray while a webview is being created must win.
fn sync_popover<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let recent = handle.state::<NotifyManager>().recent();
        let height = if recent.is_empty() {
            None
        } else {
            let zones: std::collections::HashSet<_> = recent.iter().map(|alert| &alert.zone).collect();
            Some(popover_height(recent.len(), zones.len()))
        };
        let state = handle.state::<TrayState>();
        let (resized, anchor, inside, opening) = {
            let mut popover = state.popover.lock().expect("tray popover poisoned");
            let resized = popover.height != height;
            popover.height = height;
            (resized, popover.anchor, popover.inside, popover.opening)
        };
        if let Some(window) = handle.get_webview_window(POPOVER_LABEL) {
            let _ = handle.emit_to(POPOVER_LABEL, "tray://alerts", &recent);
            if opening {
                // The builder reads the latest layout before showing.
                return;
            }
            match (height, anchor) {
                (None, _) => close_popover(&handle),
                (Some(height), Some(rect)) if resized => fit_popover(&window, rect, height),
                _ => {}
            }
        } else if let Some(rect) = anchor.filter(|_| inside) {
            open_popover(&handle, rect);
        }
    });
}

fn popover_height(rows: usize, zones: usize) -> f64 {
    (POPOVER_FRAME + rows as f64 * POPOVER_ROW + zones as f64 * POPOVER_ZONE).min(POPOVER_MAX_HEIGHT)
}

/// What recently arrived, next to the icon, while the pointer is there.
fn open_popover<R: Runtime>(app: &AppHandle<R>, rect: tauri::Rect) {
    let height = {
        let state = app.state::<TrayState>();
        let mut popover = state.popover.lock().expect("tray popover poisoned");
        let Some(height) = popover.height else { return };
        if !state.is_enabled() || popover.opening || !popover.wanted() || app.get_webview_window(POPOVER_LABEL).is_some() {
            return;
        }
        popover.opening = true;
        height
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let built = WebviewWindowBuilder::new(&app, POPOVER_LABEL, WebviewUrl::App("index.html#/tray-popover".into()))
            .title("BuckyOS")
            .inner_size(POPOVER_WIDTH, height)
            .decorations(false)
            .resizable(false)
            .skip_taskbar(true)
            .always_on_top(true)
            // On macOS it takes the focus, so that a click elsewhere or Esc closes it.
            .focusable(CLICK_POPOVER)
            .focused(false)
            .accept_first_mouse(true)
            .visible(false)
            .build();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = handle.state::<TrayState>();
            let layout = {
                let mut popover = state.popover.lock().expect("tray popover poisoned");
                popover.opening = false;
                popover.height.filter(|_| state.is_enabled() && popover.wanted())
                    .map(|height| (popover.anchor.unwrap_or(rect), height))
            };
            let Ok(window) = built else { return };
            if let Some((rect, height)) = layout {
                fit_popover(&window, rect, height);
                let _ = window.show();
                if CLICK_POPOVER {
                    dismiss_on_blur(&window);
                    let _ = window.set_focus();
                }
            } else {
                let _ = window.destroy();
            }
        });
    });
}

/// Beside the icon, using its monitor's scale even if the window was created on another monitor.
fn fit_popover<R: Runtime>(window: &tauri::WebviewWindow<R>, rect: tauri::Rect, height: f64) {
    let app = window.app_handle();
    #[cfg(target_os = "macos")]
    let position = {
        // Cocoa's display bounds are in points. Tao scales the global pointer using the
        // primary display, while tray-icon scales its rectangle using the icon's display.
        let Ok(Some(primary)) = app.primary_monitor() else { return };
        let Ok(pointer) = app.cursor_position() else { return };
        pointer.to_logical::<f64>(primary.scale_factor())
    };
    #[cfg(not(target_os = "macos"))]
    let position = rect.position.to_physical::<f64>(1.0);
    let Some(monitor) = app.monitor_from_point(position.x, position.y).ok().flatten()
        .or_else(|| app.primary_monitor().ok().flatten()) else { return };
    let scale = monitor.scale_factor();
    let icon = rect.position.to_logical::<f64>(scale);
    let icon_size = rect.size.to_logical::<f64>(scale);
    let screen = monitor.position().to_logical::<f64>(scale);
    let screen_size = monitor.size().to_logical::<f64>(scale);
    let width = POPOVER_WIDTH.min((screen_size.width - 12.0).max(1.0));
    let height = height.min((screen_size.height - 12.0).max(1.0));
    let (x, y) = place_popover(
        (icon.x, icon.y, icon_size.width, icon_size.height),
        (screen.x, screen.y, screen_size.width, screen_size.height),
        (width, height),
    );
    let position = tauri::LogicalPosition::new(x, y);
    let size = tauri::LogicalSize::new(width, height);
    // AppKit positions windows in points, Win32 in physical pixels.
    #[cfg(not(target_os = "macos"))]
    let (position, size) = (position.to_physical::<i32>(scale), size.to_physical::<u32>(scale));
    let _ = window.set_position(position);
    let _ = window.set_size(size);
}

type Area = (f64, f64, f64, f64);

fn place_popover(icon: Area, screen: Area, size: (f64, f64)) -> (f64, f64) {
    const GAP: f64 = 6.0;
    let centered = icon.0 + icon.2 / 2.0 - size.0 / 2.0;
    let x = centered.clamp(screen.0 + GAP, (screen.0 + screen.2 - size.0 - GAP).max(screen.0 + GAP));
    let below = icon.1 + icon.3 + GAP;
    let y = if below + size.1 <= screen.1 + screen.3 { below } else { icon.1 - size.1 - GAP };
    (x, y.max(screen.1 + GAP))
}

fn leave_popover<R: Runtime>(app: &AppHandle<R>) {
    let turn = app.state::<TrayState>().hover.fetch_add(1, Ordering::AcqRel) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(POPOVER_LEAVE).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = handle.state::<TrayState>();
            let popover = state.popover.lock().expect("tray popover poisoned");
            let outside = !popover.inside && !popover.over_window;
            drop(popover);
            if outside && state.hover.load(Ordering::Acquire) == turn {
                close_popover(&handle);
            }
        });
    });
}

/// Once it had the focus, losing it means something else was clicked.
fn dismiss_on_blur<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    let app = window.app_handle().clone();
    let focused = AtomicBool::new(false);
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Focused(true) => focused.store(true, Ordering::Release),
        tauri::WindowEvent::Focused(false) if focused.swap(false, Ordering::AcqRel) => {
            app.state::<TrayState>().popover.lock().expect("tray popover poisoned").dismissed_at =
                Some(std::time::Instant::now());
            close_popover(&app);
        }
        _ => {}
    });
}

fn close_popover<R: Runtime>(app: &AppHandle<R>) {
    {
        let state = app.state::<TrayState>();
        let mut popover = state.popover.lock().expect("tray popover poisoned");
        popover.over_window = false;
        popover.pinned = false;
    }
    if let Some(window) = app.get_webview_window(POPOVER_LABEL) {
        let _ = window.destroy();
    }
}

/// The pointer entered or left the popover itself.
#[tauri::command]
pub fn tray_popover_hover(app: AppHandle, inside: bool) {
    if CLICK_POPOVER {
        return;
    }
    let state = app.state::<TrayState>();
    state.popover.lock().expect("tray popover poisoned").over_window = inside;
    if inside {
        state.hover.fetch_add(1, Ordering::AcqRel);
    } else {
        leave_popover(&app);
    }
}

/// Esc in the popover.
#[tauri::command]
pub fn tray_popover_close(app: AppHandle) {
    close_popover(&app);
}

/// A row of the popover was clicked; without an alert, its "all" row.
#[tauri::command]
pub fn tray_popover_open(app: AppHandle, alert: Option<Alert>) {
    close_popover(&app);
    match alert {
        Some(alert) => crate::notify::activate(&app, &alert),
        None => {
            show_main_window(&app);
            let _ = app.emit_to("main", TRAY_SHOW_EVENT, "activity");
        }
    }
}

fn handle_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id.as_ref() {
        "tray_open_app" => show_main_window(app),
        // Only the BuckyOS App process ends. Local services (if any) are
        // NOT affected — see doc/托盘图标需求.md §10.
        "tray_quit" => crate::lifecycle::request_quit(app),
        "tray_start" => emit_action(app, "start"),
        "tray_stop" => emit_action(app, "stop"),
        "tray_restart" => emit_action(app, "restart"),
        "tray_refresh" => emit_action(app, "refresh"),
        "tray_setup" => emit_action(app, "setup"),
        "tray_permissions" => emit_action(app, "permissions"),
        "tray_autostart" => {
            // A checkbox is its own confirmation: apply directly, then show
            // the state the Runtime really has.
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let wanted = !app.state::<TrayState>().snapshot().autostart.unwrap_or(false);
                if let Err(err) = run_set_autostart(wanted).await {
                    log::error!("[tray] set autostart failed: {err}");
                }
                settle_after_action(&app, ServiceStatus::Refreshing).await;
            });
        }
        _ => {}
    }
}

fn emit_action(app: &AppHandle, action: &str) {
    show_main_window(app);
    let _ = app.emit(TRAY_ACTION_EVENT, action.to_string());
}

fn emit_state(app: &AppHandle) {
    let state = app.state::<TrayState>();
    let _ = app.emit(TRAY_STATE_EVENT, state.snapshot());
}

fn toggle_main_window<R: Runtime>(app: &AppHandle<R>, had_focus: bool) -> bool {
    let Some(window) = app.get_webview_window("main") else { return false };
    let foreground = had_focus || window.is_focused().unwrap_or(false);
    if foreground && window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true) {
        let _ = window.hide();
        false
    } else {
        show_main_window(app);
        true
    }
}

pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn or_default(value: &str, fallback: &str) -> String {
    if value.trim().is_empty() {
        fallback.to_string()
    } else {
        value.to_string()
    }
}

fn status_text(labels: &TrayLabels, status: ServiceStatus, deployment: DeploymentMode) -> String {
    let base = match status {
        ServiceStatus::Running => &labels.status_running,
        ServiceStatus::Stopped => &labels.status_stopped,
        ServiceStatus::Error => &labels.status_error,
        ServiceStatus::NotActivated => &labels.status_not_activated,
        ServiceStatus::NeedsSetup => &labels.status_needs_setup,
        ServiceStatus::Starting => &labels.status_starting,
        ServiceStatus::Stopping => &labels.status_stopping,
        ServiceStatus::Refreshing => &labels.status_refreshing,
        ServiceStatus::Maintenance => &labels.status_maintenance,
    };
    let base = or_default(base, "BuckyOS status");

    let suffix = match deployment {
        DeploymentMode::Dev => labels.deployment_dev.trim(),
        DeploymentMode::Installed => labels.deployment_installed.trim(),
        DeploymentMode::Unknown => labels.deployment_unknown.trim(),
    };
    if suffix.is_empty() {
        base
    } else {
        // Use FULLWIDTH parenthesis when the base contains CJK; ASCII
        // otherwise. Cheap heuristic: presence of any non-ASCII char.
        if base.chars().any(|c| !c.is_ascii()) {
            format!("{base}（{suffix}）")
        } else {
            format!("{base} ({suffix})")
        }
    }
}

fn can_start(status: ServiceStatus) -> bool {
    matches!(status, ServiceStatus::Stopped | ServiceStatus::Error)
}
fn can_stop(status: ServiceStatus) -> bool {
    matches!(status, ServiceStatus::Running | ServiceStatus::Error)
}
fn can_restart(status: ServiceStatus) -> bool {
    matches!(status, ServiceStatus::Running | ServiceStatus::Error)
}
fn can_refresh(status: ServiceStatus) -> bool {
    !matches!(
        status,
        ServiceStatus::Starting | ServiceStatus::Stopping | ServiceStatus::Refreshing | ServiceStatus::Maintenance
    )
}
fn can_setup(status: ServiceStatus) -> bool {
    status == ServiceStatus::NeedsSetup
}
fn can_request_permissions(status: ServiceStatus) -> bool {
    matches!(status, ServiceStatus::Running | ServiceStatus::Error | ServiceStatus::NotActivated)
}

/// What the tray shows: during maintenance that, whatever a probe found.
fn shown_status(maintenance: bool, probed: ServiceStatus) -> ServiceStatus {
    if maintenance {
        ServiceStatus::Maintenance
    } else {
        probed
    }
}

/// The client backs up, restores or resets the local BuckyOS: the tray says so and does not start
/// or stop it. Afterwards it shows what the service really does.
pub fn set_maintenance(app: &AppHandle, on: bool) {
    app.state::<TrayState>().maintenance.store(on, Ordering::Release);
    if on {
        apply_state(app, ServiceStatus::Maintenance, None);
    } else {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            apply_state(&app, ServiceStatus::Refreshing, None);
            settle_after_action(&app, ServiceStatus::Refreshing).await;
        });
    }
}

fn refuse_during_maintenance(app: &AppHandle) -> CommandResult<()> {
    if app.state::<TrayState>().maintenance.load(Ordering::Acquire) {
        return Err(CommandErrors::Unsupported("node_maintenance".into()));
    }
    Ok(())
}

// ---------- node_control glue ----------

fn map_report(report: &NodeCheckReport) -> (ServiceStatus, DeploymentMode, Option<bool>) {
    let deployment = match report.host_control.model {
        NodeHostControlModel::DirectProcess => DeploymentMode::Dev,
        NodeHostControlModel::ServiceManager
        | NodeHostControlModel::ScheduledLauncher
        | NodeHostControlModel::ContainerizedRuntime => DeploymentMode::Installed,
        NodeHostControlModel::Unknown => DeploymentMode::Unknown,
    };

    let autostart = report
        .host_control
        .launch_agent
        .as_ref()
        .map(|agent| agent.autostart);
    let status = if report.host_control.pending_user_binding {
        ServiceStatus::NeedsSetup
    } else if !report.activated {
        ServiceStatus::NotActivated
    } else if matches!(report.host_control.service_enabled, Some(false)) {
        // Host service manager says the unit is disabled — user/admin
        // chose to keep it stopped.
        ServiceStatus::Stopped
    } else {
        match report.overall {
            NodeFaultLevel::Green | NodeFaultLevel::Blue => ServiceStatus::Running,
            // Yellow ("booting or degraded") is intentionally surfaced
            // as Error so the user gets the warning indicator. If the
            // system is mid-boot the next refresh will flip it back to
            // Running.
            NodeFaultLevel::Yellow | NodeFaultLevel::Orange | NodeFaultLevel::Red => {
                ServiceStatus::Error
            }
        }
    };

    (status, deployment, autostart)
}

async fn run_node_check() -> Result<NodeCheckReport, String> {
    tauri::async_runtime::spawn_blocking(|| node_control::node_check(None, NodeCheckOptions::standard()))
        .await
        .map_err(|e| format!("node_check task failed: {e}"))
}

async fn run_node_start() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| node_control::node_start(NodeStartRequest::default()))
        .await
        .map_err(|e| format!("node_start task failed: {e}"))?
        .map(|_| ())
}

async fn run_node_stop() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| node_control::node_stop(NodeStopRequest::default()))
        .await
        .map_err(|e| format!("node_stop task failed: {e}"))?
        .map(|_| ())
}

async fn run_set_autostart(enabled: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        node_control::macos_set_autostart(&node_control::resolve_buckyos_root(), enabled)
    })
    .await
    .map_err(|e| format!("set autostart task failed: {e}"))?
    .map(|_| ())
}

/// Launch BuckyOS Runtime through LaunchServices, so macOS attributes the
/// setup prompt and the privacy requests to the Runtime itself, not to this
/// App. Without arguments the Runtime finishes setup, asks for permissions
/// and starts; `--request_permissions` only asks.
fn open_runtime_app(args: &[&str]) -> Result<(), String> {
    let bundle = node_control::macos_runtime_bundle_path(&node_control::resolve_buckyos_root());
    if !bundle.is_dir() {
        return Err(format!("BuckyOS Runtime not found at {}", bundle.display()));
    }
    let mut command = std::process::Command::new("open");
    command.arg("-n").arg(&bundle);
    if !args.is_empty() {
        command.arg("--args").args(args);
    }
    let status = command
        .status()
        .map_err(|e| format!("open {} failed: {e}", bundle.display()))?;
    if !status.success() {
        return Err(format!("open {} exited with {status}", bundle.display()));
    }
    Ok(())
}

async fn settle_after_action(app: &AppHandle, fallback: ServiceStatus) {
    tokio::time::sleep(std::time::Duration::from_millis(POST_ACTION_SETTLE_MS)).await;
    match run_node_check().await {
        Ok(report) => {
            let (status, deployment, autostart) = map_report(&report);
            apply_state(app, status, Some((deployment, autostart)));
        }
        Err(err) => {
            log::warn!("[tray] post-action node_check failed: {err}");
            apply_state(app, fallback, None);
        }
    }
}

fn apply_state(
    app: &AppHandle,
    status: ServiceStatus,
    probed: Option<(DeploymentMode, Option<bool>)>,
) {
    let state = app.state::<TrayState>();
    {
        let mut guard = state.inner.lock().expect("tray state poisoned");
        guard.status = shown_status(state.maintenance.load(Ordering::Acquire), status);
        if let Some((form, autostart)) = probed {
            guard.deployment = form;
            guard.autostart = autostart;
        }
    }
    refresh_menu(&state);
    emit_state(app);
}

// ---------- Tauri commands ----------

#[tauri::command]
pub async fn tray_set_enabled(
    app: AppHandle,
    enabled: bool,
) -> CommandResult<TrayStateSnapshot> {
    {
        let state = app.state::<TrayState>();
        if enabled {
            install_tray(&app, &state)?;
        } else {
            uninstall_tray(&app, &state);
        }
    }

    if enabled {
        // Kick off a real status probe in the background so the tray
        // starts showing live state without blocking the toggle reply.
        let app_for_probe = app.clone();
        tauri::async_runtime::spawn(async move {
            apply_state(&app_for_probe, ServiceStatus::Refreshing, None);
            match run_node_check().await {
                Ok(report) => {
                    let (status, deployment, autostart) = map_report(&report);
                    apply_state(&app_for_probe, status, Some((deployment, autostart)));
                }
                Err(err) => {
                    log::warn!("[tray] initial node_check failed: {err}");
                    apply_state(&app_for_probe, ServiceStatus::Error, None);
                }
            }
        });
    }

    let snapshot = app.state::<TrayState>().snapshot();
    let _ = app.emit(TRAY_STATE_EVENT, snapshot.clone());
    Ok(snapshot)
}

// Not on the main thread: whoever holds the tray's state may be waiting for it.
#[tauri::command(async)]
pub fn tray_set_labels(app: AppHandle, labels: TrayLabels) -> CommandResult<()> {
    {
        let state = app.state::<TrayState>();
        let mut guard = state.inner.lock().expect("tray state poisoned");
        guard.labels = labels;
    }
    let state = app.state::<TrayState>();
    refresh_menu(&state);
    emit_state(&app);
    Ok(())
}

#[tauri::command(async)]
pub fn tray_get_state(app: AppHandle) -> CommandResult<TrayStateSnapshot> {
    Ok(app.state::<TrayState>().snapshot())
}

#[tauri::command]
pub async fn tray_start_service(app: AppHandle) -> CommandResult<TrayStateSnapshot> {
    refuse_during_maintenance(&app)?;
    apply_state(&app, ServiceStatus::Starting, None);
    if let Err(err) = run_node_start().await {
        log::error!("[tray] node_start failed: {err}");
        apply_state(&app, ServiceStatus::Error, None);
        return Err(CommandErrors::internal(format!("node_start failed: {err}")));
    }
    settle_after_action(&app, ServiceStatus::Running).await;
    Ok(app.state::<TrayState>().snapshot())
}

#[tauri::command]
pub async fn tray_stop_service(app: AppHandle) -> CommandResult<TrayStateSnapshot> {
    refuse_during_maintenance(&app)?;
    apply_state(&app, ServiceStatus::Stopping, None);
    if let Err(err) = run_node_stop().await {
        log::error!("[tray] node_stop failed: {err}");
        apply_state(&app, ServiceStatus::Error, None);
        return Err(CommandErrors::internal(format!("node_stop failed: {err}")));
    }
    settle_after_action(&app, ServiceStatus::Stopped).await;
    Ok(app.state::<TrayState>().snapshot())
}

#[tauri::command]
pub async fn tray_restart_service(app: AppHandle) -> CommandResult<TrayStateSnapshot> {
    refuse_during_maintenance(&app)?;
    apply_state(&app, ServiceStatus::Stopping, None);
    if let Err(err) = run_node_stop().await {
        log::error!("[tray] node_stop (restart) failed: {err}");
        apply_state(&app, ServiceStatus::Error, None);
        return Err(CommandErrors::internal(format!("node_stop failed: {err}")));
    }
    apply_state(&app, ServiceStatus::Starting, None);
    if let Err(err) = run_node_start().await {
        log::error!("[tray] node_start (restart) failed: {err}");
        apply_state(&app, ServiceStatus::Error, None);
        return Err(CommandErrors::internal(format!("node_start failed: {err}")));
    }
    settle_after_action(&app, ServiceStatus::Running).await;
    Ok(app.state::<TrayState>().snapshot())
}

#[tauri::command]
pub async fn tray_finish_setup(app: AppHandle) -> CommandResult<TrayStateSnapshot> {
    open_runtime_app(&[]).map_err(CommandErrors::internal)?;
    settle_after_action(&app, ServiceStatus::NeedsSetup).await;
    Ok(app.state::<TrayState>().snapshot())
}

#[tauri::command]
pub async fn tray_request_permissions(app: AppHandle) -> CommandResult<TrayStateSnapshot> {
    open_runtime_app(&["--request_permissions"]).map_err(CommandErrors::internal)?;
    settle_after_action(&app, ServiceStatus::Refreshing).await;
    Ok(app.state::<TrayState>().snapshot())
}

#[tauri::command]
pub async fn tray_set_autostart(app: AppHandle, enabled: bool) -> CommandResult<TrayStateSnapshot> {
    run_set_autostart(enabled)
        .await
        .map_err(CommandErrors::internal)?;
    settle_after_action(&app, ServiceStatus::Refreshing).await;
    Ok(app.state::<TrayState>().snapshot())
}

#[tauri::command]
pub async fn tray_refresh_status(app: AppHandle) -> CommandResult<TrayStateSnapshot> {
    apply_state(&app, ServiceStatus::Refreshing, None);
    match run_node_check().await {
        Ok(report) => {
            let (status, deployment, autostart) = map_report(&report);
            apply_state(&app, status, Some((deployment, autostart)));
        }
        Err(err) => {
            log::warn!("[tray] node_check failed: {err}");
            apply_state(&app, ServiceStatus::Error, None);
        }
    }
    Ok(app.state::<TrayState>().snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn popover_sizing_accounts_for_zone_headings_and_caps_the_scroll_area() {
        assert_eq!(popover_height(1, 1), 176.0);
        assert_eq!(popover_height(3, 2), 320.0);
        assert_eq!(popover_height(20, 5), POPOVER_MAX_HEIGHT);
    }

    #[test]
    fn the_popover_stays_on_the_screen() {
        let screen = (0.0, 0.0, 1280.0, 800.0);
        // a menu bar at the top
        assert_eq!(place_popover((987.0, 0.0, 34.0, 30.0), screen, (340.0, 200.0)), (834.0, 36.0));
        // a task bar at the bottom right
        assert_eq!(place_popover((1250.0, 770.0, 24.0, 24.0), screen, (340.0, 200.0)), (934.0, 564.0));
    }

    #[test]
    fn a_menu_bar_click_opens_what_arrived_or_else_the_window() {
        let now = std::time::Instant::now();
        let mut popover = PopoverState::default();
        assert_eq!(menu_bar_click(&mut popover, false, now), MenuBarClick::ToggleWindow);
        assert!(!popover.pinned);

        popover.height = Some(176.0);
        assert_eq!(menu_bar_click(&mut popover, false, now), MenuBarClick::OpenPopover);
        assert!(popover.pinned);
        assert_eq!(menu_bar_click(&mut popover, true, now), MenuBarClick::ClosePopover);

        // the click on the icon is what took its focus away
        popover.dismissed_at = Some(now);
        assert_eq!(menu_bar_click(&mut popover, false, now + Duration::from_millis(100)), MenuBarClick::ClosePopover);
        assert_eq!(menu_bar_click(&mut popover, false, now + Duration::from_millis(150)), MenuBarClick::OpenPopover);
        popover.dismissed_at = Some(now);
        assert_eq!(menu_bar_click(&mut popover, false, now + REOPEN_GRACE * 2), MenuBarClick::OpenPopover);
    }

    // macOS acts on clicks only: `a_menu_bar_click_opens_what_arrived_or_else_the_window`.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn one_toggle_per_primary_release_with_or_without_unread() {
        use tauri::test::{mock_builder, mock_context, noop_assets};

        let app = mock_builder()
            .manage(TrayState::new())
            .build(mock_context(noop_assets()))
            .unwrap();
        WebviewWindowBuilder::new(&app, "main", WebviewUrl::default()).build().unwrap();
        let state = app.state::<TrayState>();
        let shown = || state.popover.lock().unwrap().main_focused;
        let click = |button, button_state| {
            handle_tray_event(app.handle(), TrayIconEvent::Click {
                id: TRAY_ID.into(), position: Default::default(), rect: Default::default(),
                button, button_state,
            });
        };

        click(MouseButton::Left, MouseButtonState::Down);
        assert!(!shown());
        click(MouseButton::Left, MouseButtonState::Up);
        assert!(shown());
        handle_tray_event(app.handle(), TrayIconEvent::DoubleClick {
            id: TRAY_ID.into(), position: Default::default(), rect: Default::default(),
            button: MouseButton::Left,
        });
        assert!(shown());
        state.unread.store(3, Ordering::Release);
        click(MouseButton::Left, MouseButtonState::Up);
        assert!(!shown());
        click(MouseButton::Right, MouseButtonState::Up);
        assert!(!shown());
    }

    #[test]
    fn unread_marks_the_corner_only() {
        let icon = tray_icon(ServiceStatus::Running, false, true).unwrap();
        let marked = tray_icon(ServiceStatus::Running, true, true).unwrap();
        let (width, height) = (icon.width(), icon.height());
        assert_eq!(pixel(&marked, width - 7, 6), vec![0xe5, 0x48, 0x4d, 255]);
        assert_eq!(pixel(&marked, 2, height - 3), pixel(&icon, 2, height - 3));
        assert_eq!(pixel(&marked, width - 8, height - 8), pixel(&icon, width - 8, height - 8));
    }

    #[test]
    fn a_failed_service_marks_the_other_corner_with_a_warning() {
        let icon = tray_icon(ServiceStatus::Running, true, true).unwrap();
        let failed = tray_icon(ServiceStatus::Error, true, true).unwrap();
        let (width, height) = (icon.width(), icon.height());
        // the badge, with a white "!" in its middle
        let center = (width - 8, height - 8);
        assert_eq!(pixel(&failed, center.0, center.1 - 3), vec![255, 255, 255, 255]);
        assert_eq!(pixel(&failed, center.0 - 4, center.1), vec![0xf5, 0x9e, 0x0b, 255]);
        // the unread dot and the rest of the icon stay
        assert_eq!(pixel(&failed, width - 7, 6), pixel(&icon, width - 7, 6));
        assert_eq!(pixel(&failed, 2, height - 3), pixel(&icon, 2, height - 3));
        // the other statuses leave the icon as it is
        for status in [ServiceStatus::Stopped, ServiceStatus::Starting, ServiceStatus::Refreshing] {
            assert_eq!(tray_icon(status, true, true).unwrap().rgba(), icon.rgba());
        }
        assert_ne!(tray_icon(ServiceStatus::NeedsSetup, true, true).unwrap().rgba(), icon.rgba());
        assert_eq!(
            tray_icon(ServiceStatus::Maintenance, true, true).unwrap().rgba(),
            tray_icon(ServiceStatus::NeedsSetup, true, true).unwrap().rgba()
        );
    }

    #[test]
    fn maintenance_holds_the_status_and_the_service_actions() {
        assert!(!can_start(ServiceStatus::Maintenance));
        assert!(!can_stop(ServiceStatus::Maintenance));
        assert!(!can_restart(ServiceStatus::Maintenance));
        assert!(!can_refresh(ServiceStatus::Maintenance));
        // a probe in between does not end it
        for probed in [ServiceStatus::Running, ServiceStatus::Stopped, ServiceStatus::Error, ServiceStatus::Refreshing] {
            assert_eq!(shown_status(true, probed), ServiceStatus::Maintenance);
            assert_eq!(shown_status(false, probed), probed);
        }
        let labels = TrayLabels { status_maintenance: "Maintenance".into(), ..Default::default() };
        assert_eq!(status_text(&labels, ServiceStatus::Maintenance, DeploymentMode::Unknown), "Maintenance");
        assert_eq!(
            serde_json::to_value(ServiceStatus::Maintenance).unwrap(),
            serde_json::json!("maintenance")
        );
    }

    fn pixel(image: &Image, x: u32, y: u32) -> Vec<u8> {
        image.rgba()[((y * image.width() + x) * 4) as usize..][..4].to_vec()
    }

    #[test]
    fn counts_stay_short() {
        assert_eq!(badge_text(7), "7");
        assert_eq!(badge_text(100), "99+");
    }
}
