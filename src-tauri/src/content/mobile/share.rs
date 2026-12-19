//! What the user shares with the client from another app of the phone. The native side (`Shares.kt`, `Shares.swift`)
//! copies the files and tells how far it is; here they wait for the local page, and are written to a Zone when the user
//! wants that.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use tauri::{AppHandle, Emitter, State};

use super::views::{app, call, spawn, tell};
use crate::error::{CommandErrors, CommandResult};
use crate::zone::upload::{LocalFile, Upload};
use crate::zone::ZoneManager;

const SHARE_EVENT: &str = "share://incoming";
const PROGRESS_EVENT: &str = "share://progress";

#[derive(Clone, Default)]
struct Shared {
    files: Vec<LocalFile>,
    stop: Arc<AtomicBool>,
    upload: Arc<tokio::sync::Mutex<Option<Upload>>>,
}

#[derive(Default)]
struct Inbox {
    /// The local page listens.
    ready: bool,
    /// The last thing heard of a share before that.
    waiting: Option<Value>,
    shares: HashMap<String, Shared>,
}

static INBOX: LazyLock<Mutex<Inbox>> = LazyLock::new(Mutex::default);

fn inbox() -> std::sync::MutexGuard<'static, Inbox> {
    INBOX.lock().expect("shares poisoned")
}

fn files(event: &Value) -> Vec<LocalFile> {
    let folder = Path::new(event["dir"].as_str().unwrap_or_default());
    let files = event["files"].as_array().map(Vec::as_slice).unwrap_or_default();
    files
        .iter()
        .enumerate()
        .map(|(index, file)| LocalFile {
            name: file["name"].as_str().unwrap_or_default().to_string(),
            size: file["size"].as_u64().unwrap_or_default(),
            path: folder.join(index.to_string()),
        })
        .collect()
}

pub(super) fn received(event: Value) {
    let id = event["id"].as_str().unwrap_or_default().to_string();
    let replaced = {
        let mut inbox = inbox();
        if event["state"] == json!("ready") {
            inbox.shares.insert(id.clone(), Shared { files: files(&event), ..Shared::default() });
        }
        match app() {
            Some(app) if inbox.ready => {
                let _ = app.emit_to("main", SHARE_EVENT, event);
                None
            }
            _ => inbox.waiting.replace(event),
        }
    };
    let replaced = replaced.and_then(|event| event["id"].as_str().map(str::to_string)).filter(|old| *old != id);
    if let Some(old) = replaced {
        spawn(async move { forget(&old).await });
    }
}

/// The share extension of iOS opens the client with this address. It names nothing: what was shared is in a folder only
/// the two of them reach, so anyone else who opens it makes the client look there, and no more.
#[cfg(target_os = "ios")]
pub const RECEIVED: &str = "buckyos://share.received";

#[cfg(target_os = "ios")]
pub fn look() {
    spawn(async { tell("takeShares", json!({})).await });
}

/// The local page listens now; it gets the share that came before.
pub fn page_ready(app: &AppHandle) {
    let waiting = {
        let mut inbox = inbox();
        inbox.ready = true;
        inbox.waiting.take()
    };
    if let Some(event) = waiting {
        let _ = app.emit_to("main", SHARE_EVENT, event);
    }
}

async fn forget(id: &str) {
    let share = inbox().shares.remove(id);
    if let Some(share) = share {
        share.stop.store(true, Ordering::SeqCst);
    }
    tell("dropShare", json!({ "id": id })).await;
}

/// Lets one view, and no other, read the files of a share; false when the share is gone.
#[tauri::command]
pub async fn share_give(id: String, view: String) -> CommandResult<bool> {
    #[derive(serde::Deserialize)]
    struct Answer {
        given: bool,
    }
    let answer = call::<Answer>("giveShare", json!({ "id": id, "view": view })).await;
    answer.map(|answer| answer.given).map_err(|error| CommandErrors::Internal(error.message))
}

#[tauri::command]
pub async fn share_drop(id: String) -> CommandResult<()> {
    forget(&id).await;
    Ok(())
}

/// Writes the files of a share to the user's `Downloads` in a Zone and returns their paths there. Asked again after a
/// failure, it goes on where it stopped.
#[tauri::command]
pub async fn share_save(app: AppHandle, manager: State<'_, ZoneManager>, id: String, zone: String) -> CommandResult<Vec<String>> {
    let share = inbox().shares.get(&id).cloned().ok_or_else(|| CommandErrors::NotFound("the share is gone".into()))?;
    let handle = manager.handle(&app, &zone)?;
    let mut upload = share.upload.lock().await;
    share.stop.store(false, Ordering::SeqCst);
    if !upload.as_ref().is_some_and(|upload| upload.is_for(&handle.key, handle.host())) {
        *upload = None;
    }
    let upload = upload.get_or_insert_with(|| Upload::new(handle.key.clone(), handle.host().to_string(), share.files.clone()));
    let told = |done: u64| {
        let _ = app.emit_to("main", PROGRESS_EVENT, json!({ "id": id, "done": done }));
    };
    Ok(upload.run(&manager.sessions, &share.stop, told).await?)
}

#[tauri::command]
pub fn share_stop(id: String) {
    if let Some(share) = inbox().shares.get(&id) {
        share.stop.store(true, Ordering::SeqCst);
    }
}
