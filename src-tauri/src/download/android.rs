//! Folders of the system's storage: files there are documents, reached through `Folders.kt`.

use serde::Deserialize;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, Seek, SeekFrom};
use std::os::fd::FromRawFd;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::SystemTime;
use tauri::{AppHandle, Runtime};

use super::names::Rules;
use super::place::Place;
use super::Chosen;
use crate::content::bridge::{BridgeError, Caller};

struct Tree(String);

#[derive(Default, Deserialize)]
#[serde(default)]
struct Answer {
    error: Option<String>,
    message: String,
    free: Option<u64>,
    exists: bool,
    fd: Option<i32>,
}

impl Tree {
    fn ask(&self, what: &str, path: &str, more: Value) -> io::Result<Answer> {
        let mut ask = json!({ "do": what, "tree": self.0, "path": path });
        if let (Some(ask), Value::Object(more)) = (ask.as_object_mut(), more) {
            ask.extend(more);
        }
        let answer = crate::android::folder(&ask.to_string()).map_err(io::Error::other)?;
        let answer: Answer = serde_json::from_str(&answer)?;
        let kind = match answer.error.as_deref() {
            None => return Ok(answer),
            Some("exists") => io::ErrorKind::AlreadyExists,
            Some("missing") => io::ErrorKind::NotFound,
            Some("denied") => io::ErrorKind::PermissionDenied,
            Some(_) => io::ErrorKind::Other,
        };
        Err(io::Error::new(kind, answer.message))
    }
}

impl Place for Tree {
    fn free(&self) -> io::Result<Option<u64>> {
        Ok(self.ask("free", "", Value::Null)?.free)
    }

    /// The storage of the device takes what Windows takes, and does not tell case apart.
    fn rules(&self) -> io::Result<Rules> {
        Ok(Rules { strict: true, fold: true })
    }

    fn exists(&self, path: &str) -> io::Result<bool> {
        Ok(self.ask("exists", path, Value::Null)?.exists)
    }

    fn make_folder(&self, path: &str) -> io::Result<()> {
        self.ask("makeFolder", path, Value::Null).map(drop)
    }

    fn make_file(&self, path: &str) -> io::Result<()> {
        self.ask("makeFile", path, Value::Null).map(drop)
    }

    fn open(&self, path: &str, keep: bool) -> io::Result<File> {
        let fd = self.ask("open", path, json!({ "keep": keep }))?.fd.ok_or(io::ErrorKind::Other)?;
        // SAFETY: Kotlin gave the descriptor away (`detachFd`); nobody else closes it.
        let mut file = unsafe { File::from_raw_fd(fd) };
        file.seek(SeekFrom::End(0))?;
        Ok(file)
    }

    /// Documents get the time they are changed at, and no other.
    fn set_folder_time(&self, _path: &str, _time: SystemTime) -> io::Result<()> {
        Ok(())
    }

    fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        self.ask("rename", from, json!({ "to": to })).map(drop)
    }

    fn remove(&self, path: &str) -> io::Result<()> {
        self.ask("remove", path, Value::Null).map(drop)
    }
}

pub async fn choose<R: Runtime>(_app: &AppHandle<R>, _caller: &Caller) -> Result<Option<Chosen>, BridgeError> {
    super::choose_on_phone().await
}

pub async fn reach(saved: &Value) -> io::Result<Arc<dyn Place>> {
    let tree = Arc::new(Tree(saved.as_str().ok_or(io::ErrorKind::NotFound)?.to_string()));
    let asked = tree.clone();
    tokio::task::spawn_blocking(move || asked.ask("enter", "", Value::Null)).await.map_err(io::Error::other)??;
    Ok(tree)
}

/// The client does not write there any more.
pub async fn leave(saved: &Value) {
    let tree = Tree(saved.as_str().unwrap_or_default().to_string());
    let _ = tokio::task::spawn_blocking(move || tree.ask("leave", "", Value::Null)).await;
}

pub fn shown_path(_saved: &Value, _item: Option<&str>) -> Option<PathBuf> {
    None
}
