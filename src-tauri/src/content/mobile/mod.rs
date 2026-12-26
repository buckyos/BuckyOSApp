//! Content views on a phone: native WebViews below the local pages' own.

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "ios")]
mod ios;
pub mod share;
mod views;

#[cfg(target_os = "android")]
use android as platform;
#[cfg(target_os = "ios")]
use ios as platform;

pub use platform::*;
pub use views::*;

use serde::{Deserialize, Serialize};

use super::ViewInfo;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// What the local pages show, and where (`content_layout`).
#[derive(Debug, Clone, Deserialize)]
pub struct Layout {
    pub view: Option<String>,
    #[serde(default)]
    pub rect: Option<Rect>,
    #[serde(default)]
    pub background: Option<String>,
}

/// Whose the touches are where a content view shows (`content_overlay`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Overlay {
    #[serde(default)]
    pub modal: bool,
    #[serde(default)]
    pub blocks: Vec<Rect>,
    /// Glass under the parts of the local pages that float over the view (iOS draws it natively).
    #[serde(default)]
    pub glass: Vec<Glass>,
    /// The ground of the local pages fading out over the view, under the glass (iOS draws it natively).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fade: Option<Rect>,
    /// Rises with each message: the calls may arrive out of order, and one older than the last is dropped.
    #[serde(default)]
    pub seq: f64,
}

/// One piece of glass: where, how round, and which part it is (a part that stays moves, the others fade).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Glass {
    pub id: String,
    #[serde(flatten)]
    pub rect: Rect,
    #[serde(default)]
    pub radius: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewStatus {
    Loading,
    /// The app is not ready yet and is waited for.
    Starting,
    Ready,
    /// The Zone wants its password again.
    Password,
    Network,
    Denied,
    /// The app did not get ready; `detail` says which way (`ZoneError::AppNotReady`).
    NotReady,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileView {
    #[serde(flatten)]
    pub info: ViewInfo,
    pub presentation: String,
    pub status: ViewStatus,
    pub detail: String,
    /// It has no WebView any more and loads again when it comes to the front.
    pub discarded: bool,
}

pub const ACTIVATION_CLOSED_EVENT: &str = "activation://closed";
/// The page of an activation view could not be loaded.
pub const ACTIVATION_FAILED_EVENT: &str = "activation://failed";

#[derive(Debug, Clone, Serialize)]
pub struct ActivationView {
    pub id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MobileViewChanged {
    pub kind: &'static str,
    pub view: MobileView,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStatus {
    pub battery_unrestricted: bool,
    pub service_running: bool,
    pub multi_profile: bool,
    pub webview: String,
}
