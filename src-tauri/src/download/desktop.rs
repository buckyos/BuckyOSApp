//! The folder picker of a desktop system.

use serde_json::{json, Value};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::DialogExt;

use super::place::{Folder, Place};
use super::Chosen;
use crate::content::bridge::{BridgeError, Caller};

/// `None` when the user dismissed the picker.
pub async fn choose<R: Runtime>(app: &AppHandle<R>, caller: &Caller) -> Result<Option<Chosen>, BridgeError> {
    let mut dialog = app.dialog().file();
    if let Some(window) = crate::content::windows::window_of(app, &caller.view) {
        dialog = dialog.set_parent(&window);
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |folder| drop(sender.send(folder)));
    let Some(folder) = receiver.await.ok().flatten() else { return Ok(None) };
    let path = folder.into_path().map_err(|error| BridgeError::new("failed", error.to_string()))?;
    let saved = path.to_str().ok_or_else(|| BridgeError::new("failed", "the folder's path is not text"))?;
    Ok(Some(Chosen { name: name_of(&path), saved: json!(saved) }))
}

/// A drive has no name but its letter.
fn name_of(path: &Path) -> String {
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned());
    name.unwrap_or_else(|| path.to_string_lossy().trim_end_matches('\\').to_string())
}

fn path_of(saved: &Value) -> Option<PathBuf> {
    saved.as_str().map(PathBuf::from)
}

pub async fn reach(saved: &Value) -> io::Result<Arc<dyn Place>> {
    let path = path_of(saved).ok_or(io::ErrorKind::NotFound)?;
    Ok(Arc::new(Folder::new(&path)?))
}

/// What the main window shows in the file manager: the one item, or the folder.
pub fn shown_path(saved: &Value, item: Option<&str>) -> Option<PathBuf> {
    let path = path_of(saved)?;
    Some(item.map(|item| path.join(item)).unwrap_or(path))
}

pub async fn leave(_saved: &Value) {}
