//! Writes a selection of a Zone into a folder of this device.
//!
//! First the list of everything is made (`Plan`) and kept on the disk, then the files are read piece by piece. Each
//! item the user selected is called `name.part` until all of the download is there, so nothing looks finished that is
//! not. What is done is noted in the `Journal`: after a failure, or when the client was ended, it goes on from there.

use futures::future::BoxFuture;
use futures::stream::{FuturesUnordered, StreamExt};
use futures::FutureExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::names::{is_refused, part, Names, Rules};
use super::place::{time, Place};
use super::remote::{Entry, Kind, Piece, Reason, Remote};
use crate::json_file::{read_json, write_json};

pub const MAX_ITEMS: usize = if cfg!(test) { 50 } else { 100_000 };
/// Folders listed, and files read, at the same time.
const AT_ONCE: usize = 6;
/// How often a file that changes while it is read is read again.
const REREADS: u64 = 4;
const REREAD_WAIT: Duration = Duration::from_millis(if cfg!(test) { 1 } else { 1000 });
/// What a file or folder takes on the disk at least.
const BLOCK: u64 = 4096;

const PLAN_FILE: &str = "plan.json";
const LOG_FILE: &str = "log";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum Failure {
    NoSpace { needed: u64, free: u64 },
    #[serde(rename_all = "camelCase")]
    TooMany { items: usize, max_items: usize },
    /// Nothing of the selection can be downloaded.
    Empty,
    /// Some files are missing.
    Incomplete,
    /// The chosen folder is gone or takes nothing.
    Folder,
    /// The Zone wants the user to sign in again.
    Auth,
    Internal,
}

#[derive(Debug)]
pub enum Fault {
    Item(Reason),
    Auth,
    Local(io::Error),
    Over(Failure),
    Internal(String),
}

impl From<io::Error> for Fault {
    fn from(error: io::Error) -> Self {
        Self::Local(error)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Issue {
    pub path: String,
    pub reason: Reason,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Renamed {
    pub from: String,
    pub to: String,
}

/// An item as the page names it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Selected {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Top {
    path: String,
    /// As the user knows it.
    shown: String,
    /// As it will be called here, and until then.
    name: String,
    temp: String,
    folder: bool,
}

/// Everything to be written, folders before what is in them.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Item {
    top: usize,
    /// Below the item the user selected, there and here; empty for that item itself.
    path: String,
    local: String,
    /// Where to read it; none for a folder.
    url: Option<String>,
    size: u64,
    mtime: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Plan {
    tops: Vec<Top>,
    items: Vec<Item>,
    omitted: Vec<Issue>,
    renamed: Vec<Renamed>,
}

/// What happened since the plan was made, one line each.
#[derive(Debug, Serialize, Deserialize)]
enum Mark {
    /// The top item was made under its temporary name.
    Made { top: usize, name: String, temp: String },
    /// This version of a file is being read.
    Open(usize, String),
    Done(usize),
    /// It turned out that it cannot be had.
    Left(usize, Reason),
    /// The top item is about to get this name.
    Naming(usize, String),
    Named(usize),
}

#[derive(Default)]
struct Journal {
    folder: PathBuf,
    log: Option<Mutex<File>>,
}

impl Journal {
    /// Without it the download still works, only not across an end of the client.
    fn note(&self, mark: &Mark) {
        let Some(log) = &self.log else { return };
        let mut line = serde_json::to_vec(mark).unwrap_or_default();
        line.push(b'\n');
        if let Err(error) = log.lock().expect("journal poisoned").write_all(&line) {
            log::warn!("[download] the journal was not written: {error}");
        }
    }

    fn start(folder: &Path, plan: &Plan) -> Self {
        let made = write_json(&folder.join(PLAN_FILE), plan).and_then(|()| File::create(folder.join(LOG_FILE)));
        if let Err(error) = &made {
            log::warn!("[download] the journal was not made: {error}");
        }
        Self { folder: folder.to_path_buf(), log: made.ok().map(Mutex::new) }
    }

    fn resume(folder: &Path) -> Option<(Plan, Vec<Mark>, Self)> {
        let plan = read_json(&folder.join(PLAN_FILE))?;
        let path = folder.join(LOG_FILE);
        let lines = io::BufReader::new(File::open(&path).ok()?).lines();
        // The last line may be cut off.
        let marks = lines.map_while(Result::ok).filter_map(|line| serde_json::from_str(&line).ok()).collect();
        let mut log = std::fs::OpenOptions::new().append(true).open(&path).ok()?;
        log.write_all(b"\n").ok()?;
        Some((plan, marks, Self { folder: folder.to_path_buf(), log: Some(Mutex::new(log)) }))
    }

    fn forget(&self) {
        for name in [PLAN_FILE, LOG_FILE] {
            let _ = std::fs::remove_file(self.folder.join(name));
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub items: usize,
    pub bytes: u64,
    pub done_items: usize,
    pub done_bytes: u64,
}

/// What there is to say about a download, from the moment it runs.
#[derive(Default)]
pub struct Progress(Mutex<Counts>);

impl Progress {
    pub fn counts(&self) -> Counts {
        *self.0.lock().expect("progress poisoned")
    }

    fn change(&self, change: impl FnOnce(&mut Counts)) {
        change(&mut self.0.lock().expect("progress poisoned"));
    }
}

/// How a download ended that was not cancelled.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Outcome {
    pub error: Option<Failure>,
    pub omitted: Vec<Issue>,
    pub failed: Vec<Issue>,
    pub renamed: Vec<Renamed>,
    /// The names of the finished top items.
    pub names: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum State {
    Open,
    Done,
    Left,
}

pub struct Engine {
    remote: Remote,
    place: Arc<dyn Place>,
    selected: Vec<Selected>,
    /// Where the journal is.
    folder: PathBuf,
    progress: Arc<Progress>,
    /// Held while something is written, so that cancelling removes nothing that is about to be written.
    writing: Arc<tokio::sync::RwLock<()>>,
    work: Arc<Mutex<Work>>,
}

/// The plan and how far it is.
#[derive(Default)]
struct Work {
    plan: Arc<Plan>,
    journal: Arc<Journal>,
    /// The top items that were made, with the names they got.
    made: HashMap<usize, (String, String)>,
    named: HashMap<usize, String>,
    states: Vec<State>,
    versions: HashMap<usize, String>,
    left: Vec<Issue>,
}

fn joined(parent: &str, name: &str) -> String {
    match (parent, name) {
        ("", only) | (only, "") => only.to_string(),
        _ => format!("{parent}/{name}"),
    }
}

fn on_disk(size: u64) -> u64 {
    size.max(1).div_ceil(BLOCK) * BLOCK
}

/// The disk is full, or the folder is gone: the other files would fail as well.
fn is_general(error: &io::Error) -> bool {
    use io::ErrorKind::*;
    matches!(error.kind(), StorageFull | QuotaExceeded | NotFound | NotADirectory | ReadOnlyFilesystem | StaleNetworkFileHandle)
}

impl Engine {
    pub fn new(remote: Remote, place: Arc<dyn Place>, selected: Vec<Selected>, folder: PathBuf, progress: Arc<Progress>) -> Self {
        Self { remote, place, selected, folder, progress, writing: Default::default(), work: Default::default() }
    }

    #[cfg(test)]
    pub fn progress(&self) -> &Progress {
        &self.progress
    }

    /// The Zone does not answer.
    pub fn is_waiting(&self) -> bool {
        self.remote.offline.load(Ordering::Relaxed)
    }

    /// The list of what is to be written is not complete yet.
    pub fn is_counting(&self) -> bool {
        self.plan().tops.is_empty()
    }

    fn work(&self) -> std::sync::MutexGuard<'_, Work> {
        self.work.lock().expect("download poisoned")
    }

    fn plan(&self) -> Arc<Plan> {
        self.work().plan.clone()
    }

    async fn local<T: Send + 'static>(&self, run: impl FnOnce(&dyn Place) -> io::Result<T> + Send + 'static) -> io::Result<T> {
        let writing = self.writing.clone().read_owned().await;
        let place = self.place.clone();
        let run = move || {
            let _writing = writing;
            run(&*place)
        };
        tokio::task::spawn_blocking(run).await.unwrap_or_else(|error| Err(io::Error::other(error)))
    }

    /// Writes what is not there yet. Called again after a failure, it goes on from there.
    pub fn run(&self) -> BoxFuture<'_, Outcome> {
        self.run_all().boxed()
    }

    async fn run_all(&self) -> Outcome {
        let mut failed = Vec::new();
        let result = self.write_all(&mut failed).await;
        let mut error = match result {
            Ok(()) => None,
            Err(Fault::Over(failure)) => Some(failure),
            Err(Fault::Auth) => Some(Failure::Auth),
            Err(Fault::Local(error)) => {
                log::warn!("[download] the folder: {error}");
                Some(self.local_failure(&error).await)
            }
            Err(Fault::Item(reason)) => {
                log::error!("[download] ended by one item: {reason:?}");
                Some(Failure::Internal)
            }
            Err(Fault::Internal(message)) => {
                log::error!("[download] {message}");
                Some(Failure::Internal)
            }
        };
        if error.is_none() && !failed.is_empty() {
            error = Some(Failure::Incomplete);
        }
        let work = self.work();
        let mut names: Vec<_> = work.named.iter().collect();
        names.sort();
        let renamed = work.made.iter().map(|(top, (name, _))| (&work.plan.tops[*top].shown, work.named.get(top).unwrap_or(name)));
        let mut renamed: Vec<_> = renamed.filter(|(shown, name)| shown != name).map(|(from, to)| Renamed { from: from.clone(), to: to.clone() }).collect();
        renamed.sort_by(|one, other| one.from.cmp(&other.from));
        renamed.extend(work.plan.renamed.iter().cloned());
        Outcome {
            error,
            omitted: work.plan.omitted.iter().chain(&work.left).cloned().collect(),
            failed,
            renamed,
            names: names.into_iter().map(|(_, name)| name.clone()).collect(),
        }
    }

    async fn local_failure(&self, error: &io::Error) -> Failure {
        if matches!(error.kind(), io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded) {
            let free = self.local(|place| place.free()).await.ok().flatten().unwrap_or_default();
            let counts = self.progress.counts();
            return Failure::NoSpace { needed: counts.bytes.saturating_sub(counts.done_bytes), free };
        }
        Failure::Folder
    }

    /// Waits for what was still being written when `run` was dropped.
    pub(super) async fn written(&self) {
        drop(self.writing.write().await);
    }

    /// Removes everything this download has made. `run` must have ended.
    pub async fn discard(&self) {
        self.written().await;
        // Cancelled before it had read how far the client was when it was ended.
        if self.is_counting() {
            if let Ok(Some(work)) = self.kept().await {
                *self.work() = work;
            }
        }
        let parts: Vec<String> = {
            let work = self.work();
            work.made.iter().filter(|(top, _)| !work.named.contains_key(top)).map(|(_, (_, temp))| temp.clone()).collect()
        };
        let place = self.place.clone();
        let removed = tokio::task::spawn_blocking(move || {
            for part in parts {
                if let Err(error) = place.remove(&part) {
                    log::warn!("[download] {part} was not removed: {error}");
                }
            }
        });
        let _ = removed.await;
        self.work().journal.forget();
    }

    // ---- the list ----

    async fn prepare(&self) -> Result<(), Fault> {
        if !self.plan().tops.is_empty() {
            return Ok(());
        }
        let work = match self.kept().await? {
            Some(work) => work,
            None => {
                let rules = self.local(|place| place.rules()).await?;
                let plan = self.count(rules).await?;
                let journal = Journal::start(&self.folder, &plan);
                Work { states: vec![State::Open; plan.items.len()], plan: Arc::new(plan), journal: Arc::new(journal), ..Default::default() }
            }
        };
        self.progress.change(|counts| {
            *counts = Counts::default();
            for (item, state) in work.plan.items.iter().zip(&work.states).filter(|(_, state)| **state != State::Left) {
                counts.items += 1;
                counts.bytes += item.size;
                if *state == State::Done {
                    counts.done_items += 1;
                    counts.done_bytes += item.size;
                }
            }
        });
        *self.work() = work;
        Ok(())
    }

    /// How far the download was when the client was ended.
    async fn kept(&self) -> Result<Option<Work>, Fault> {
        let folder = self.folder.clone();
        let kept = tokio::task::spawn_blocking(move || Journal::resume(&folder)).await;
        let Some((plan, marks, journal)) = kept.ok().flatten() else { return Ok(None) };
        let mut work = Work { states: vec![State::Open; plan.items.len()], plan: Arc::new(plan), journal: Arc::new(journal), ..Default::default() };
        let (tops, items) = (work.plan.tops.len(), work.plan.items.len());
        let mut naming = HashMap::new();
        for mark in marks {
            match mark {
                Mark::Made { top, name, temp } if top < tops => drop(work.made.insert(top, (name, temp))),
                Mark::Naming(top, name) if top < tops => drop(naming.insert(top, name)),
                Mark::Named(top) => work.named.extend(naming.remove(&top).map(|name| (top, name))),
                Mark::Open(item, version) if item < items => drop(work.versions.insert(item, version)),
                Mark::Done(item) if item < items => work.states[item] = State::Done,
                Mark::Left(item, reason) if item < items => {
                    work.states[item] = State::Left;
                    work.left.push(Issue { path: shown(&work.plan, item), reason });
                }
                _ => {}
            }
        }
        // Ended between naming it and noting that.
        for (top, name) in naming {
            let Some((_, temp)) = work.made.get(&top).cloned() else { continue };
            let find = name.clone();
            if self.local(move |place| Ok(!place.exists(&temp)? && place.exists(&find)?)).await? {
                work.named.insert(top, name);
            }
        }
        Ok(Some(work))
    }

    /// Finds everything the selection contains, and what each is called here.
    async fn count(&self, rules: Rules) -> Result<Plan, Fault> {
        self.progress.change(|counts| *counts = Counts::default());
        let mut plan = Plan::default();
        let mut names = Names::new(rules);
        let mut looks = futures::stream::iter(self.selected.clone()).map(|selected| async move {
            let entry = match self.remote.look(&selected.path, &selected.name).await {
                Err(Fault::Item(reason)) => Ok(Entry { name: selected.name.clone(), kind: Kind::None(reason), mtime: 0, at: Default::default() }),
                Ok(entry) => self.measured(entry).await,
                Err(fault) => Err(fault),
            };
            (entry, selected)
        }.boxed()).buffered(AT_ONCE);
        let mut open = Vec::new();
        while let Some((entry, selected)) = looks.next().await {
            let entry = entry?;
            if is_refused(&entry.name) {
                plan.omitted.push(Issue { path: entry.name, reason: Reason::Name });
                continue;
            }
            if let Kind::None(reason) = entry.kind {
                plan.omitted.push(Issue { path: entry.name, reason });
                continue;
            }
            let (name, temp) = self.free_names(&mut names, &entry.name).await?;
            let top = plan.tops.len();
            let folder = matches!(entry.kind, Kind::Folder);
            plan.tops.push(Top { path: selected.path, shown: entry.name.clone(), name, temp, folder });
            if folder {
                open.push((top, String::new(), String::new(), entry.at.clone()));
            }
            self.add(&mut plan, top, String::new(), String::new(), entry)?;
        }
        drop(looks);

        let mut listed = FuturesUnordered::new();
        loop {
            while listed.len() < AT_ONCE {
                let Some((top, path, local, at)) = open.pop() else { break };
                listed.push(async move { (top, path, local, self.contents(&at).await) }.boxed());
            }
            let Some((top, path, local, contents)) = listed.next().await else { break };
            let above = joined(&plan.tops[top].shown, &path);
            let (entries, omitted) = match contents {
                Ok(contents) => contents,
                Err(Fault::Item(reason)) => {
                    plan.omitted.push(Issue { path: above, reason });
                    continue;
                }
                Err(fault) => return Err(fault),
            };
            plan.omitted.extend(omitted.into_iter().map(|(name, reason)| Issue { path: format!("{above}/{name}"), reason }));
            let mut names = Names::new(rules);
            for entry in entries {
                let here = format!("{above}/{}", entry.name);
                let refused = is_refused(&entry.name).then_some(Reason::Name);
                let reason = refused.or(match &entry.kind {
                    Kind::None(reason) => Some(*reason),
                    _ => None,
                });
                if let Some(reason) = reason {
                    plan.omitted.push(Issue { path: here, reason });
                    continue;
                }
                let name = names.give(&entry.name);
                if name != entry.name {
                    plan.renamed.push(Renamed { from: here, to: name.clone() });
                }
                let (path, local) = (joined(&path, &entry.name), joined(&local, &name));
                if matches!(entry.kind, Kind::Folder) {
                    open.push((top, path.clone(), local.clone(), entry.at.clone()));
                }
                self.add(&mut plan, top, path, local, entry)?;
            }
            if plan.omitted.len() > MAX_ITEMS {
                return Err(Fault::Over(Failure::TooMany { items: plan.omitted.len(), max_items: MAX_ITEMS }));
            }
        }
        drop(listed);
        if plan.items.is_empty() {
            // Told with what was left out.
            let mut work = self.work();
            work.plan = Arc::new(plan);
            return Err(Fault::Over(Failure::Empty));
        }
        self.check_space(plan.items.iter().map(|item| on_disk(item.size)).sum()).await?;
        Ok(plan)
    }

    fn add(&self, plan: &mut Plan, top: usize, path: String, local: String, entry: Entry) -> Result<(), Fault> {
        let (url, size) = match entry.kind {
            Kind::File { url, size } => (Some(url), size),
            _ => (None, 0),
        };
        plan.items.push(Item { top, path, local, url, size, mtime: entry.mtime });
        self.progress.change(|counts| {
            counts.items += 1;
            counts.bytes += size;
        });
        if plan.items.len() > MAX_ITEMS {
            return Err(Fault::Over(Failure::TooMany { items: plan.items.len(), max_items: MAX_ITEMS }));
        }
        Ok(())
    }

    async fn contents(&self, at: &serde_json::Value) -> Result<(Vec<Entry>, Vec<(String, Reason)>), Fault> {
        let (entries, omitted) = self.remote.list(at).await?;
        let entries = futures::stream::iter(entries).map(|entry| self.measured(entry).boxed()).buffered(AT_ONCE);
        Ok((futures::TryStreamExt::try_collect(entries).await?, omitted))
    }

    /// A link becomes the file it leads to.
    pub(super) async fn measured(&self, entry: Entry) -> Result<Entry, Fault> {
        let Kind::Link { url } = entry.kind else { return Ok(entry) };
        let kind = match self.remote.size(&url).await {
            Ok(size) => Kind::File { url, size },
            Err(Fault::Item(reason)) => Kind::None(reason),
            Err(fault) => return Err(fault),
        };
        Ok(Entry { kind, ..entry })
    }

    async fn check_space(&self, needed: u64) -> Result<(), Fault> {
        match self.local(|place| place.free()).await? {
            Some(free) if free < needed => Err(Fault::Over(Failure::NoSpace { needed, free })),
            _ => Ok(()),
        }
    }

    /// A name for a top item that nothing in the chosen folder has, and neither its temporary one.
    async fn free_names(&self, names: &mut Names, wanted: &str) -> Result<(String, String), Fault> {
        for name in names.candidates(wanted) {
            let temp = part(&name);
            if !names.is_free(&name) || !names.is_free(&temp) {
                continue;
            }
            let (one, other) = (name.clone(), temp.clone());
            if self.local(move |place| Ok(place.exists(&one)? || place.exists(&other)?)).await? {
                continue;
            }
            names.take(&name);
            names.take(&temp);
            return Ok((name, temp));
        }
        unreachable!("there is always a next number")
    }

    // ---- the content ----

    async fn write_all(&self, failed: &mut Vec<Issue>) -> Result<(), Fault> {
        self.prepare().await?;
        let plan = self.plan();
        let journal = self.work().journal.clone();
        for top in 0..plan.tops.len() {
            self.make_top(&plan, &journal, top).await?;
        }
        let open = |index: &usize| self.work().states[*index] == State::Open;
        // Folders that could not be made; nothing can be written into them either.
        let mut closed: Vec<(usize, String)> = Vec::new();
        let mut files = Vec::new();
        for index in (0..plan.items.len()).filter(open) {
            let item = &plan.items[index];
            if closed.iter().any(|(top, path)| *top == item.top && item.path.strip_prefix(path).is_some_and(|rest| rest.starts_with('/'))) {
                continue;
            }
            if item.url.is_some() {
                files.push(index);
                continue;
            }
            let path = self.local_path(&plan, index);
            match self.local(move |place| place.make_folder(&path)).await {
                Err(error) if error.kind() != io::ErrorKind::AlreadyExists => match local_fault(error) {
                    Fault::Item(reason) => {
                        failed.push(Issue { path: shown(&plan, index), reason });
                        closed.push((item.top, item.path.clone()));
                    }
                    fault => return Err(fault),
                },
                _ => self.settle(&plan, &journal, index, State::Done),
            }
        }
        let mut files = futures::stream::iter(files).map(|index| {
            let (plan, journal) = (plan.clone(), journal.clone());
            async move { (index, self.fetch(&plan, &journal, index).await) }.boxed()
        }).buffer_unordered(AT_ONCE);
        while let Some((index, result)) = files.next().await {
            match result {
                Ok(()) => self.settle(&plan, &journal, index, State::Done),
                // The rest of a drive that went away is not simply left out.
                Err(Fault::Item(reason @ (Reason::Unreadable | Reason::Changing | Reason::Offline | Reason::Write))) => {
                    failed.push(Issue { path: shown(&plan, index), reason });
                }
                Err(Fault::Item(reason)) => {
                    let path = self.local_path(&plan, index);
                    self.local(move |place| place.remove(&path)).await?;
                    journal.note(&Mark::Left(index, reason));
                    self.work().left.push(Issue { path: shown(&plan, index), reason });
                    self.settle(&plan, &journal, index, State::Left);
                }
                Err(fault) => return Err(fault),
            }
        }
        drop(files);
        failed.sort_by(|one, other| one.path.cmp(&other.path));
        self.finish(&plan, &journal).await
    }

    fn settle(&self, plan: &Plan, journal: &Journal, index: usize, state: State) {
        self.work().states[index] = state;
        if state == State::Done {
            journal.note(&Mark::Done(index));
            self.progress.change(|counts| counts.done_items += 1);
        } else {
            self.progress.change(|counts| {
                counts.items -= 1;
                counts.bytes = counts.bytes.saturating_sub(plan.items[index].size);
            });
        }
    }

    fn local_path(&self, plan: &Plan, index: usize) -> String {
        let item = &plan.items[index];
        let work = self.work();
        let temp = work.made.get(&item.top).map(|(_, temp)| temp.as_str()).unwrap_or(&plan.tops[item.top].temp);
        if item.local.is_empty() { temp.to_string() } else { format!("{temp}/{}", item.local) }
    }

    async fn make_top(&self, plan: &Plan, journal: &Arc<Journal>, top: usize) -> Result<(), Fault> {
        if self.work().made.contains_key(&top) {
            return Ok(());
        }
        let Top { name, temp, folder, .. } = plan.tops[top].clone();
        let (mut name, mut temp) = (name, temp);
        let mut names = Names::new(Rules { strict: false, fold: true });
        // The names of the others are theirs, made or not.
        for other in plan.tops.iter().enumerate().filter(|(other, _)| *other != top).map(|(_, other)| other) {
            names.take(&other.name);
            names.take(&other.temp);
        }
        loop {
            let (made, path) = (name.clone(), temp.clone());
            let (work, journal) = (self.work.clone(), journal.clone());
            // Noted in the same step: when `run` is dropped meanwhile, it is still known whose this is.
            let make = move |place: &dyn Place| {
                if folder { place.make_folder(&path)? } else { place.make_file(&path)? }
                journal.note(&Mark::Made { top, name: made.clone(), temp: path.clone() });
                work.lock().expect("download poisoned").made.insert(top, (made, path));
                Ok(())
            };
            match self.local(make).await {
                Ok(()) => return Ok(()),
                // Something took the name since the list was made.
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (name, temp) = self.free_names(&mut names, &name).await?,
                Err(error) => return Err(error.into()),
            }
        }
    }

    async fn fetch(&self, plan: &Plan, journal: &Journal, index: usize) -> Result<(), Fault> {
        let item = &plan.items[index];
        let mut url = item.url.clone().unwrap_or_default();
        let mut version = self.work().versions.get(&index).cloned();
        let path = self.local_path(plan, index);
        let keep = version.is_some();
        let opened = self.local(move |place| {
            let mut file = place.open(&path, keep)?;
            let length = io::Seek::stream_position(&mut file)?;
            Ok((file, length))
        });
        let (mut file, mut offset) = opened.await.map_err(local_fault)?;
        let mut counted = Counted { progress: &self.progress, size: item.size, bytes: 0, whole: false };
        for reread in 0..=REREADS {
            if reread > 0 {
                tokio::time::sleep(REREAD_WAIT * reread as u32).await;
                file = self.emptied(file).await?;
                (offset, version) = (0, None);
            }
            counted.to(offset);
            let part = Part { file, offset, version: version.take() };
            match self.read_through(journal, index, &url, part, &mut counted).await {
                Ok((read, true)) => {
                    let mtime = item.mtime;
                    // Not every folder keeps the time a file gets; the content is what counts.
                    let _ = self.local(move |_| read.set_modified(time(mtime))).await;
                    counted.whole = true;
                    return Ok(());
                }
                Ok((read, false)) => file = read,
                // Replaced by another file, perhaps: it has another address then.
                Err((Fault::Item(Reason::Gone), read)) => {
                    let top = &plan.tops[item.top];
                    let entry = self.remote.look(&joined(top.path.trim_end_matches('/'), &item.path), "").await?;
                    match entry.kind {
                        Kind::File { url: other, .. } | Kind::Link { url: other } if other != url => url = other,
                        Kind::None(reason) => return Err(Fault::Item(reason)),
                        _ => return Err(Fault::Item(Reason::Gone)),
                    }
                    let Some(read) = read else { return Err(Fault::Item(Reason::Gone)) };
                    file = read;
                }
                Err((fault, _)) => return Err(fault),
            }
        }
        Err(Fault::Item(Reason::Changing))
    }

    async fn emptied(&self, file: File) -> Result<File, Fault> {
        let emptied = self.local(move |_| {
            let mut file = file;
            file.set_len(0)?;
            io::Seek::rewind(&mut file)?;
            Ok(file)
        });
        emptied.await.map_err(local_fault)
    }

    /// Reads a file to its end; false when it is not the same any more. The open file comes back for another try.
    async fn read_through(&self, journal: &Journal, index: usize, url: &str, part: Part, counted: &mut Counted<'_>) -> Result<(File, bool), (Fault, Option<File>)> {
        let Part { mut file, mut offset, mut version } = part;
        let resumed = version.is_some();
        loop {
            let piece = match self.remote.read(url, offset).await {
                Ok(piece) => piece,
                Err(fault) => return Err((fault, Some(file))),
            };
            let (now, total, bytes) = match piece {
                Piece::Data { version, total, bytes } => (version, total, bytes),
                // An empty file; or one that was complete when the client was ended.
                Piece::End(total) if total == offset && (total == 0 || resumed) => break,
                Piece::End(_) => return Ok((file, false)),
            };
            match &version {
                Some(version) if *version != now => return Ok((file, false)),
                Some(_) => {}
                None => {
                    journal.note(&Mark::Open(index, now.clone()));
                    self.work().versions.insert(index, now.clone());
                    version = Some(now);
                }
            }
            offset += bytes.len() as u64;
            let written = self.local(move |_| {
                file.write_all(&bytes)?;
                Ok(file)
            });
            file = written.await.map_err(|error| (local_fault(error), None))?;
            counted.to(offset);
            if offset >= total {
                break;
            }
        }
        let still = match &version {
            None => true,
            // An object of an app: what has this tag never changes.
            Some(version) if !resumed && !version.starts_with("W/") => true,
            Some(version) => self.remote.is_still(url, version).await.map_err(|fault| (fault, None))?,
        };
        Ok((file, still))
    }

    /// Top items of which everything is there get their names, and the folders in them their times.
    async fn finish(&self, plan: &Plan, journal: &Journal) -> Result<(), Fault> {
        let ready: Vec<bool> = {
            let work = self.work();
            let open: std::collections::HashSet<usize> = plan.items.iter().zip(&work.states).filter(|(_, state)| **state == State::Open).map(|(item, _)| item.top).collect();
            (0..plan.tops.len()).map(|top| !open.contains(&top) && !work.named.contains_key(&top)).collect()
        };
        for index in (0..plan.items.len()).rev().filter(|index| plan.items[*index].url.is_none()) {
            let item = &plan.items[index];
            // Folders of apps have none.
            if item.mtime == 0 || !ready[item.top] {
                continue;
            }
            let (path, mtime) = (self.local_path(plan, index), item.mtime);
            if let Err(error) = self.local(move |place| place.set_folder_time(&path, time(mtime))).await {
                log::debug!("[download] the time of a folder: {error}");
            }
        }
        let firsts: Vec<usize> = (0..plan.items.len()).filter(|index| plan.items[*index].path.is_empty()).collect();
        for (top, first) in firsts.into_iter().enumerate().filter(|(top, _)| ready[*top]) {
            let (name, temp) = {
                let work = self.work();
                if work.states[first] == State::Left {
                    continue;
                }
                work.made.get(&top).cloned().ok_or_else(|| Fault::Internal("a top item was not made".into()))?
            };
            let names = Names::new(Rules { strict: false, fold: false });
            for name in names.candidates(&name) {
                journal.note(&Mark::Naming(top, name.clone()));
                let (from, to) = (temp.clone(), name.clone());
                match self.local(move |place| place.rename(&from, &to)).await {
                    Ok(()) => {
                        journal.note(&Mark::Named(top));
                        self.work().named.insert(top, name);
                        break;
                    }
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(error) => return Err(error.into()),
                }
            }
        }
        if ready.iter().enumerate().all(|(top, ready)| *ready || self.work().named.contains_key(&top)) {
            journal.forget();
        }
        Ok(())
    }
}

/// The path of an item as the user knows it.
fn shown(plan: &Plan, index: usize) -> String {
    let item = &plan.items[index];
    joined(&plan.tops[item.top].shown, &item.path)
}

fn local_fault(error: io::Error) -> Fault {
    if is_general(&error) {
        return Fault::Local(error);
    }
    log::warn!("[download] a file: {error}");
    Fault::Item(Reason::Write)
}

/// What is here of a file: its first bytes, and the version they are of.
struct Part {
    file: File,
    offset: u64,
    version: Option<String>,
}

/// The bytes of one file in the progress. Those of a file that did not get through do not count.
struct Counted<'a> {
    progress: &'a Progress,
    size: u64,
    bytes: u64,
    whole: bool,
}

impl Counted<'_> {
    fn to(&mut self, bytes: u64) {
        let before = std::mem::replace(&mut self.bytes, bytes);
        let size = self.size;
        self.progress.change(|counts| {
            counts.done_bytes = (counts.done_bytes + bytes).saturating_sub(before);
            // It grew since it was counted.
            let (known, now) = (size.max(before), size.max(bytes));
            counts.bytes = (counts.bytes + now).saturating_sub(known);
        });
    }
}

impl Drop for Counted<'_> {
    fn drop(&mut self) {
        if !self.whole {
            self.to(0);
        }
    }
}
