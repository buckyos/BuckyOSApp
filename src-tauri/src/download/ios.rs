//! Folders of the Files app. A bookmark finds the folder again after the client was ended; while the client has access
//! to it (`Folders.swift`), its files are ordinary ones.

use serde::Deserialize;
use serde_json::{json, Value};
use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Runtime};

use super::place::{Folder, Place};
use super::Chosen;
use crate::content::bridge::{BridgeError, Caller};
use crate::content::mobile;

pub async fn choose<R: Runtime>(_app: &AppHandle<R>, _caller: &Caller) -> Result<Option<Chosen>, BridgeError> {
    super::choose_on_phone().await
}

pub async fn reach(saved: &Value) -> io::Result<Arc<dyn Place>> {
    #[derive(Deserialize)]
    struct Answer {
        path: PathBuf,
    }
    let opened = mobile::call::<Answer>("openFolder", json!({ "folder": saved })).await;
    let opened = opened.map_err(|error| io::Error::new(io::ErrorKind::NotFound, error.message))?;
    Ok(Arc::new(Folder::new(&opened.path)?))
}

/// The client does not write there any more.
pub async fn leave(saved: &Value) {
    let _ = mobile::call::<Value>("leaveFolder", json!({ "folder": saved })).await;
}

pub fn shown_path(_saved: &Value, _item: Option<&str>) -> Option<PathBuf> {
    None
}
