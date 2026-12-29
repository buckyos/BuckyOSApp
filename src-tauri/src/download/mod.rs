//! `files.download.*`: folders and several items of a Zone written into a folder the user chooses on this device
//! (doc/BuckyApi.md). Only system pages may ask for it: the client's session reads all files of the user.

mod engine;
mod names;
mod place;
mod remote;
#[cfg(test)]
mod tests;

#[cfg(target_os = "android")]
mod android;
#[cfg(desktop)]
mod desktop;
#[cfg(target_os = "ios")]
mod ios;

#[cfg(target_os = "android")]
use android as platform;
#[cfg(desktop)]
use desktop as platform;
#[cfg(target_os = "ios")]
use ios as platform;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::Notify;

use crate::content::bridge::{BridgeError, Caller};
use crate::json_file::{read_json, write_json};
use crate::zone::ZoneManager;
use engine::{Counts, Engine, Failure, Outcome, Progress, Selected};
use remote::Remote;

pub const CAPABILITY: &str = "files.download";
const EVENT: &str = "files.download";
const NOTICE_EVENT: &str = "content://download";
const FOLDER: &str = "downloads";
const RECORD_FILE: &str = "download.json";
const TELL_EVERY: Duration = Duration::from_millis(500);

/// The folder the user chose.
struct Chosen {
    /// How `platform::reach` finds it again, also after the client was ended.
    saved: Value,
    name: String,
}

/// What a download needs to go on after the client was ended.
#[derive(Clone, Serialize, Deserialize)]
struct Record {
    account: String,
    zone: String,
    selected: Vec<Selected>,
    place: Value,
    folder: String,
    /// It failed, and waits for the user to try again.
    #[serde(default)]
    failed: Option<Outcome>,
}

#[derive(Clone)]
enum Stage {
    /// Notified, it is cancelled.
    Running(Arc<Notify>),
    Done(Outcome),
    Failed(Outcome),
    Cancelled,
}

struct Task {
    id: String,
    record: Record,
    /// Its own folder in the client's data.
    kept: PathBuf,
    progress: Arc<Progress>,
    engine: tokio::sync::Mutex<Option<Arc<Engine>>>,
    stage: Mutex<Stage>,
    waiting: std::sync::atomic::AtomicBool,
    /// The views that show it.
    watchers: Mutex<Vec<String>>,
    /// A page has shown how it ended.
    seen: std::sync::atomic::AtomicBool,
}

#[derive(Default)]
pub struct Downloads(Mutex<Vec<Arc<Task>>>);

impl Downloads {
    fn all(&self) -> Vec<Arc<Task>> {
        self.0.lock().expect("downloads poisoned").clone()
    }

    fn of(&self, caller: &Caller) -> Vec<Arc<Task>> {
        self.all().into_iter().filter(|task| task.record.account == caller.account && task.record.zone == caller.zone).collect()
    }

    fn find(&self, caller: &Caller, payload: &Value) -> Result<Arc<Task>, BridgeError> {
        let id = payload["id"].as_str().unwrap_or_default();
        let task = self.of(caller).into_iter().find(|task| task.id == id).ok_or_else(|| BridgeError::new("not_found", "no such download"))?;
        task.watch(&caller.view);
        Ok(task)
    }

    fn drop_task(&self, id: &str) {
        self.0.lock().expect("downloads poisoned").retain(|task| task.id != id);
    }
}

impl Task {
    fn new(id: String, record: Record, kept: PathBuf, stage: Stage) -> Arc<Self> {
        Arc::new(Self {
            id,
            record,
            kept,
            progress: Default::default(),
            engine: Default::default(),
            stage: Mutex::new(stage),
            waiting: Default::default(),
            watchers: Default::default(),
            seen: Default::default(),
        })
    }

    fn stage(&self) -> Stage {
        self.stage.lock().expect("download poisoned").clone()
    }

    fn enter(&self, stage: Stage) {
        *self.stage.lock().expect("download poisoned") = stage;
    }

    fn watch(&self, view: &str) {
        let mut watchers = self.watchers.lock().expect("download poisoned");
        if !watchers.iter().any(|known| known == view) {
            watchers.push(view.to_string());
        }
    }

    fn counts(&self) -> Counts {
        self.progress.counts()
    }

    /// As a page sees it: no path of this device is in it.
    fn state(&self) -> Value {
        use std::sync::atomic::Ordering::Relaxed;
        let counts = self.counts();
        let mut state = json!({ "id": self.id, "folder": self.record.folder });
        let result = |outcome: Outcome| json!({ "omitted": outcome.omitted, "renamed": outcome.renamed, "failed": outcome.failed });
        let (stage, result) = match self.stage() {
            Stage::Running(_) if self.waiting.load(Relaxed) => (json!({ "state": "waiting" }), Value::Null),
            Stage::Running(_) if self.is_counting() => (json!({ "state": "counting" }), Value::Null),
            Stage::Running(_) => (json!({ "state": "writing" }), Value::Null),
            Stage::Cancelled => (json!({ "state": "cancelled" }), Value::Null),
            Stage::Done(outcome) => (json!({ "state": "done" }), result(outcome)),
            Stage::Failed(outcome) => (json!({ "state": "failed", "error": outcome.error, "canRetry": true }), result(outcome)),
        };
        for more in [json!(counts), stage, result] {
            if let (Some(state), Value::Object(more)) = (state.as_object_mut(), more) {
                state.extend(more);
            }
        }
        state
    }

    fn is_counting(&self) -> bool {
        self.engine.try_lock().ok().and_then(|engine| engine.as_ref().map(|engine| engine.is_counting())).unwrap_or(true)
    }

    fn save(&self, failed: Option<Outcome>) {
        let record = Record { failed, ..self.record.clone() };
        let saved = std::fs::create_dir_all(&self.kept).and_then(|()| write_json(&self.kept.join(RECORD_FILE), &record));
        if let Err(error) = saved {
            log::warn!("[download] {} will not go on after a restart: {error}", self.id);
        }
    }

    fn forget(&self) {
        if let Err(error) = std::fs::remove_dir_all(&self.kept) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!("[download] {}: {error}", self.id);
            }
        }
    }

    async fn engine<R: Runtime>(&self, app: &AppHandle<R>) -> Result<Arc<Engine>, Failure> {
        let mut engine = self.engine.lock().await;
        if let Some(engine) = &*engine {
            return Ok(engine.clone());
        }
        let zones = app.state::<ZoneManager>();
        let handle = zones.handle_for(&self.record.account, &self.record.zone).map_err(|_| Failure::Auth)?;
        let place = platform::reach(&self.record.place).await.map_err(|error| {
            log::warn!("[download] {}: the folder: {error}", self.id);
            Failure::Folder
        })?;
        let remote = Remote::new(zones.sessions.clone(), handle.key.clone(), handle.host().to_string());
        let made = Arc::new(Engine::new(remote, place, self.record.selected.clone(), self.kept.clone(), self.progress.clone()));
        *engine = Some(made.clone());
        Ok(made)
    }
}

/// The phone's picker of the client plugin.
#[cfg(mobile)]
async fn choose_on_phone() -> Result<Option<Chosen>, BridgeError> {
    #[derive(Deserialize)]
    struct Answer {
        folder: Option<String>,
        #[serde(default)]
        name: String,
    }
    let answer = crate::content::mobile::call::<Answer>("chooseFolder", json!({})).await?;
    Ok(answer.folder.map(|folder| Chosen { saved: json!(folder), name: answer.name }))
}

/// The folder is given back, unless another download still needs it.
async fn leave<R: Runtime>(app: &AppHandle<R>, task: &Task) {
    let others = app.state::<Downloads>().all();
    let needed = |other: &Arc<Task>| other.id != task.id && other.record.place == task.record.place && matches!(other.stage(), Stage::Running(_) | Stage::Failed(_));
    if !others.iter().any(needed) {
        platform::leave(&task.record.place).await;
    }
}

fn run<R: Runtime>(app: &AppHandle<R>, task: Arc<Task>, stop: Arc<Notify>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let stage = match task.engine(&app).await {
            Ok(engine) => work(&app, &task, &engine, &stop).await,
            Err(error) => Stage::Failed(Outcome { error: Some(error), ..Default::default() }),
        };
        match &stage {
            Stage::Failed(outcome) => {
                log::warn!("[download] {} failed: {:?}, {} files", task.id, outcome.error, outcome.failed.len());
                task.save(Some(outcome.clone()));
            }
            _ => {
                leave(&app, &task).await;
                task.forget();
            }
        }
        task.waiting.store(false, std::sync::atomic::Ordering::Relaxed);
        task.enter(stage.clone());
        let shown = tell(&app, &task);
        task.seen.store(shown, std::sync::atomic::Ordering::Relaxed);
        if !shown {
            notice(&app, &task, &stage).await;
        }
    });
}

async fn work<R: Runtime>(app: &AppHandle<R>, task: &Task, engine: &Engine, stop: &Notify) -> Stage {
    let outcome = {
        let run = engine.run();
        tokio::pin!(run);
        let mut tick = tokio::time::interval(TELL_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut told = Value::Null;
        loop {
            tokio::select! {
                outcome = &mut run => break Some(outcome),
                () = stop.notified() => break None,
                _ = tick.tick() => {
                    task.waiting.store(engine.is_waiting(), std::sync::atomic::Ordering::Relaxed);
                    let state = task.state();
                    if state != told {
                        tell(app, task);
                        told = state;
                    }
                }
            }
        }
    };
    match outcome {
        None => {
            engine.discard().await;
            Stage::Cancelled
        }
        Some(outcome) if outcome.error.is_some() => Stage::Failed(outcome),
        Some(outcome) => Stage::Done(outcome),
    }
}

/// Tells the pages that show it; false when there is none any more.
fn tell<R: Runtime>(app: &AppHandle<R>, task: &Task) -> bool {
    let state = task.state();
    let mut watchers = task.watchers.lock().expect("download poisoned");
    watchers.retain(|view| crate::content::emit(app, view, EVENT, &state));
    !watchers.is_empty()
}

/// The page that asked for it was closed meanwhile: the main window says how it ended.
async fn notice<R: Runtime>(app: &AppHandle<R>, task: &Task, stage: &Stage) {
    let (outcome, success) = match stage {
        Stage::Done(outcome) => (outcome, true),
        Stage::Failed(outcome) => (outcome, false),
        _ => return,
    };
    if crate::did::active_account(app).as_deref() != Some(task.record.account.as_str()) {
        return;
    }
    let only = match outcome.names.as_slice() {
        [name] if task.record.selected.len() == 1 => Some(name.as_str()),
        _ => None,
    };
    let notice = json!({
        "view": null,
        "name": only.unwrap_or(&task.record.folder),
        "path": platform::shown_path(&task.record.place, only),
        "success": success,
        "omitted": outcome.omitted.len(),
        // What is missing, and trying again, is there.
        "files": true,
    });
    let _ = app.emit_to("main", NOTICE_EVENT, notice);
}

fn folder<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    Some(app.path().app_data_dir().ok()?.join(FOLDER))
}

/// Goes on with what was not finished when the client was ended.
pub fn resume<R: Runtime>(app: &AppHandle<R>) {
    let kept = folder(app).and_then(|folder| std::fs::read_dir(folder).ok());
    for kept in kept.into_iter().flatten().flatten().map(|entry| entry.path()) {
        load(app, &kept);
    }
}

fn load<R: Runtime>(app: &AppHandle<R>, kept: &Path) {
    let known = |record: &Record| app.state::<ZoneManager>().handle_for(&record.account, &record.zone).is_ok();
    let (Some(record), Some(id)) = (read_json::<Record>(&kept.join(RECORD_FILE)).filter(known), kept.file_name()) else {
        // Of an identity, or a Zone, that is not on this device any more.
        let _ = std::fs::remove_dir_all(kept);
        return;
    };
    let stop = Arc::new(Notify::new());
    let failed = record.failed.clone();
    let stage = failed.clone().map_or(Stage::Running(stop.clone()), Stage::Failed);
    let task = Task::new(id.to_string_lossy().into_owned(), record, kept.to_path_buf(), stage);
    app.state::<Downloads>().0.lock().expect("downloads poisoned").push(task.clone());
    if failed.is_none() {
        run(app, task, stop);
    }
}

pub async fn dispatch<R: Runtime>(app: &AppHandle<R>, caller: &Caller, name: &str, payload: Value) -> Result<Value, BridgeError> {
    if !caller.system {
        return Err(BridgeError::new("not_allowed", "only the Zone's own pages may download with the client's session"));
    }
    let downloads = app.state::<Downloads>();
    match name {
        "files.download.start" => start(app, caller, payload).await,
        "files.download.state" => Ok(downloads.find(caller, &payload)?.state()),
        "files.download.list" => {
            let mut states = Vec::new();
            for task in downloads.of(caller) {
                let ended = matches!(task.stage(), Stage::Done(_) | Stage::Cancelled);
                if ended && task.seen.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    continue;
                }
                task.watch(&caller.view);
                states.push(task.state());
            }
            Ok(json!(states))
        }
        "files.download.cancel" => {
            let task = downloads.find(caller, &payload)?;
            if let Stage::Running(stop) = task.stage() {
                stop.notify_one();
            }
            Ok(Value::Null)
        }
        "files.download.retry" => {
            let task = downloads.find(caller, &payload)?;
            let stop = Arc::new(Notify::new());
            {
                let mut stage = task.stage.lock().expect("download poisoned");
                if !matches!(*stage, Stage::Failed(_)) {
                    drop(stage);
                    return Ok(task.state());
                }
                *stage = Stage::Running(stop.clone());
            }
            task.save(None);
            run(app, task.clone(), stop);
            Ok(task.state())
        }
        // The user has read how it ended. What a failed one has written stays, under its temporary name.
        "files.download.dismiss" => {
            let task = downloads.find(caller, &payload)?;
            if !matches!(task.stage(), Stage::Running(_)) {
                leave(app, &task).await;
                task.forget();
                downloads.drop_task(&task.id);
            }
            Ok(Value::Null)
        }
        _ => Err(BridgeError::unsupported(name)),
    }
}

async fn start<R: Runtime>(app: &AppHandle<R>, caller: &Caller, payload: Value) -> Result<Value, BridgeError> {
    let bad = |message: String| BridgeError::new("failed", message);
    let selected: Vec<Selected> = serde_json::from_value(payload["items"].clone()).map_err(|error| bad(format!("items: {error}")))?;
    if selected.is_empty() || selected.iter().any(|item| !item.path.starts_with('/')) {
        return Err(bad("items: paths of the Zone are needed".into()));
    }
    let Some(Chosen { saved, name }) = platform::choose(app, caller).await? else { return Ok(Value::Null) };
    let id = ulid::Ulid::new().to_string();
    let kept = folder(app).ok_or_else(|| bad("the client has no folder of its own".into()))?.join(&id);
    let record = Record { account: caller.account.clone(), zone: caller.zone.clone(), selected, place: saved, folder: name, failed: None };
    let stop = Arc::new(Notify::new());
    let task = Task::new(id, record, kept, Stage::Running(stop.clone()));
    task.save(None);
    task.watch(&caller.view);
    app.state::<Downloads>().0.lock().expect("downloads poisoned").push(task.clone());
    let state = task.state();
    run(app, task, stop);
    Ok(state)
}
