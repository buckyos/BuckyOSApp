//! The engine against a file service in memory and a real folder.

use futures::future::BoxFuture;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use super::engine::*;
use super::names::Rules;
use super::place::{time, Folder, Place};
use super::remote::{Reason, Remote};
use crate::content::bridge::Caller;
use crate::zone::api::{HttpRequest, HttpResponse, ZoneError, ZoneTransport};
use crate::zone::session::tests::signed_in_over;

/// A folder that goes with the test.
pub struct Temporary(pub PathBuf);

impl Temporary {
    pub fn new() -> Self {
        let folder = std::env::temp_dir().join(format!("buckyos-download-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&folder).unwrap();
        Self(folder)
    }
}

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone)]
enum Node {
    Folder,
    File { content: Vec<u8>, version: u64 },
    /// What reading it answers.
    Refused { kind: &'static str, code: &'static str, reason: &'static str },
}

type Hook = Box<dyn FnMut(&mut Service, &HttpRequest) + Send>;

#[derive(Default)]
struct Service {
    nodes: BTreeMap<String, Node>,
    /// The address of a file, when it is not the one made of its path.
    moved: HashMap<String, u64>,
    sessions: usize,
    requests: usize,
    /// Requests to leave without an answer, by their number; `true`: the gateway answers for the service.
    lost: HashMap<usize, bool>,
    /// Bytes of files that were sent, by path.
    sent: HashMap<String, u64>,
    hook: Option<Hook>,
}

const MTIME: i64 = 1_600_000_000;
const PAGE: usize = 3;

fn answer(status: u16, headers: &[(&str, String)], body: impl Into<Vec<u8>>) -> HttpResponse {
    HttpResponse { status, headers: headers.iter().map(|(name, value)| (name.to_string(), value.clone())).collect(), body: body.into() }
}

fn refusal(status: u16, code: &str, message: &str, reason: &str) -> HttpResponse {
    answer(status, &[], json!({ "ok": false, "error": { "code": code, "message": message, "reason": reason } }).to_string())
}

impl Service {
    fn put(&mut self, path: &str, node: Node) {
        for (at, _) in path.match_indices('/').skip(1) {
            self.nodes.entry(path[..at].to_string()).or_insert(Node::Folder);
        }
        self.nodes.insert(path.to_string(), node);
    }

    fn file(&mut self, path: &str, content: &[u8]) {
        let version = match self.nodes.get(path) {
            Some(Node::File { version, .. }) => version + 1,
            _ => 1,
        };
        self.put(path, Node::File { content: content.to_vec(), version });
    }

    fn url(&self, path: &str) -> String {
        format!("/nfs/v1/read/{}?at={}", self.moved.get(path).copied().unwrap_or_default(), hex::encode(path))
    }

    fn attrs(&self, path: &str) -> Value {
        let (kind, size) = match &self.nodes[path] {
            Node::Folder => ("dir", 0),
            Node::File { content, .. } => ("file", content.len()),
            Node::Refused { kind, .. } => (*kind, 7),
        };
        let flags = if matches!(&self.nodes[path], Node::Refused { reason: "special_file", .. }) { vec!["special"] } else { vec![] };
        json!({ "kind": kind, "size": size, "mtime": MTIME, "flags": flags, "access_urls": [{ "kind": "fs", "url": path }, { "kind": "read", "url": self.url(path) }] })
    }

    fn control(&mut self, method: &str, body: &Value) -> HttpResponse {
        let good = |result: Value| answer(200, &[], json!({ "ok": true, "result": result }).to_string());
        if method == "hello" {
            self.sessions += 1;
            return good(json!({ "session": format!("s{}", self.sessions) }));
        }
        if body["session"] != json!(format!("s{}", self.sessions)) {
            return refusal(403, "PERMISSION_DENIED", "unknown or expired session; hello again", "session_expired");
        }
        let path = body["at"]["path"].as_str().or(body["at"]["ref"]["path"].as_str()).unwrap().to_string();
        if !self.nodes.contains_key(&path) {
            return refusal(404, "NOT_FOUND", "gone", "");
        }
        match method {
            "stat" => good(self.attrs(&path)),
            "list" => {
                assert!(matches!(self.nodes[&path], Node::Folder));
                let children: Vec<&String> = self.nodes.keys().filter(|child| child.strip_prefix(&path).is_some_and(|rest| rest.starts_with('/') && !rest[1..].contains('/'))).collect();
                let start = body["args"]["cursor"].as_str().map_or(0, |cursor| cursor.parse().unwrap());
                let entries: Vec<Value> = children
                    .iter()
                    .skip(start)
                    .take(PAGE)
                    .map(|child| {
                        let name = child.rsplit('/').next().unwrap();
                        let attrs = self.attrs(child);
                        let mut target = json!({ "ref": { "path": child }, "kind": attrs["kind"], "attrs": attrs });
                        if name.starts_with("denied") {
                            target = json!({ "ref": { "path": child }, "kind": null, "attrs": {}, "target_state": "denied" });
                        }
                        let binding = if name.starts_with("reference") { "reference" } else { "native" };
                        json!({ "name": name.replace("%2F", "/"), "binding": binding, "target": target })
                    })
                    .collect();
                let mut page = json!({ "entries": entries });
                if start + PAGE < children.len() {
                    page["next_cursor"] = json!((start + PAGE).to_string());
                }
                if start == 0 && path.ends_with("odd") {
                    page["omitted"] = json!([{ "name": "locked", "reason": "unreadable" }]);
                }
                good(page)
            }
            other => panic!("{other}"),
        }
    }

    fn read(&mut self, address: &str, request: &HttpRequest) -> HttpResponse {
        let path = String::from_utf8(hex::decode(address.split_once("?at=").unwrap().1).unwrap()).unwrap();
        if self.url(&path) != format!("/nfs/v1/read/{address}") {
            return refusal(410, "STALE", "replaced", "");
        }
        let header = |wanted: &str| request.headers.iter().find(|(name, _)| name == wanted).map(|(_, value)| value.clone());
        let (content, version) = match self.nodes.get(&path) {
            None => return refusal(404, "NOT_FOUND", "gone", ""),
            Some(Node::Folder) => panic!("{path} is a folder"),
            Some(Node::Refused { code, reason, .. }) => return refusal(if *code == "INTERNAL" { 500 } else { 403 }, code, "no", reason),
            Some(Node::File { content, version }) => (content, *version),
        };
        let etag = format!("W/\"{version}\"");
        if header("If-None-Match").as_ref() == Some(&etag) {
            return answer(304, &[], "");
        }
        let range = header("Range").unwrap();
        let (from, to) = range.strip_prefix("bytes=").unwrap().split_once('-').unwrap();
        let (from, to): (usize, usize) = (from.parse().unwrap(), to.parse().unwrap());
        if from >= content.len() {
            return answer(416, &[("content-range", format!("bytes */{}", content.len()))], "");
        }
        let to = (to + 1).min(content.len());
        *self.sent.entry(path.clone()).or_default() += (to - from) as u64;
        answer(206, &[("content-range", format!("bytes {from}-{}/{}", to - 1, content.len())), ("etag", etag)], &content[from..to])
    }

    fn handle(&mut self, request: &HttpRequest) -> HttpResponse {
        if let Some(mut hook) = self.hook.take() {
            hook(self, request);
            self.hook.get_or_insert(hook);
        }
        let path = request.url.strip_prefix("https://bob.example/nfs/v1/").unwrap();
        match path.strip_prefix("read/") {
            Some(address) => self.read(address, request),
            None => self.control(path, &serde_json::from_slice(request.body.as_ref().unwrap()).unwrap()),
        }
    }
}

struct Fake(Arc<Mutex<Service>>);

impl ZoneTransport for Fake {
    fn send(&self, request: HttpRequest) -> BoxFuture<'_, Result<HttpResponse, ZoneError>> {
        Box::pin(async move {
            // Others get their turn, as they would.
            tokio::task::yield_now().await;
            let mut service = self.0.lock().unwrap();
            service.requests += 1;
            let number = service.requests;
            match service.lost.get(&number) {
                Some(true) => Ok(answer(502, &[], "<html>Bad Gateway</html>")),
                Some(false) => Err(ZoneError::Network("gone".into())),
                None => Ok(service.handle(&request)),
            }
        })
    }
}

/// A folder that is smaller, stricter or worse than the one of the test.
#[derive(Default)]
struct Odd {
    folder: Option<Folder>,
    free: Option<u64>,
    rules: Option<Rules>,
    /// Files whose name starts so cannot be written.
    broken: Option<&'static str>,
    full: bool,
}

impl Odd {
    fn folder(&self) -> &Folder {
        self.folder.as_ref().unwrap()
    }
}

impl Place for Odd {
    fn free(&self) -> io::Result<Option<u64>> {
        if self.free.is_some() { Ok(self.free) } else { self.folder().free() }
    }
    fn rules(&self) -> io::Result<Rules> {
        self.rules.map_or_else(|| self.folder().rules(), Ok)
    }
    fn exists(&self, path: &str) -> io::Result<bool> {
        self.folder().exists(path)
    }
    fn make_folder(&self, path: &str) -> io::Result<()> {
        if self.broken.is_some_and(|broken| path.rsplit('/').next().unwrap().starts_with(broken)) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.folder().make_folder(path)
    }
    fn make_file(&self, path: &str) -> io::Result<()> {
        self.folder().make_file(path)
    }
    fn open(&self, path: &str, keep: bool) -> io::Result<File> {
        if self.full {
            return Err(io::ErrorKind::StorageFull.into());
        }
        self.folder().open(path, keep)
    }
    fn set_folder_time(&self, path: &str, time: SystemTime) -> io::Result<()> {
        self.folder().set_folder_time(path, time)
    }
    fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        self.folder().rename(from, to)
    }
    fn remove(&self, path: &str) -> io::Result<()> {
        self.folder().remove(path)
    }
}

struct Fixture {
    service: Arc<Mutex<Service>>,
    target: Temporary,
    kept: Temporary,
    selected: Vec<Selected>,
}

fn content(size: usize, seed: usize) -> Vec<u8> {
    (0..size).map(|at| ((at * 31 + at / 253 + seed) % 251) as u8).collect()
}

const BIG: usize = 9 * 1024 * 1024 + 17;

impl Fixture {
    fn new(selected: &[&str]) -> Self {
        let selected = selected.iter().map(|path| Selected { path: path.to_string(), name: path.rsplit('/').next().unwrap().to_string() }).collect();
        Self { service: Default::default(), target: Temporary::new(), kept: Temporary::new(), selected }
    }

    /// Two folders and a file.
    fn usual() -> Self {
        let it = Self::new(&["/home/alice/报告", "/home/alice/photos", "/home/alice/notes.txt"]);
        {
            let mut service = it.service();
            service.file("/home/alice/报告/2026/一月/总结.txt", "你好".as_bytes());
            service.file("/home/alice/报告/2026/big.bin", &content(BIG, 1));
            service.put("/home/alice/报告/空目录", Node::Folder);
            for number in 0..8 {
                service.file(&format!("/home/alice/photos/{number}.jpg"), &content(1000 * number, number));
            }
            service.file("/home/alice/notes.txt", b"notes");
        }
        it
    }

    fn service(&self) -> std::sync::MutexGuard<'_, Service> {
        self.service.lock().unwrap()
    }

    fn engine(&self) -> Engine {
        self.engine_in(Odd::default())
    }

    fn engine_in(&self, place: Odd) -> Engine {
        let (sessions, key) = signed_in_over(Arc::new(Fake(self.service.clone())));
        let remote = Remote::new(Arc::new(sessions), key, "bob.example".into());
        let place = Odd { folder: Some(Folder::new(&self.target.0).unwrap()), ..place };
        Engine::new(remote, Arc::new(place), self.selected.clone(), self.kept.0.clone(), Default::default())
    }

    fn here(&self, path: &str) -> PathBuf {
        self.target.0.join(path)
    }

    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&self.target.0).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }

    /// Everything of the service under `path` is in `name`, and nothing else.
    fn assert_same(&self, path: &str, name: &str) {
        let mut expected: BTreeMap<String, Option<Vec<u8>>> = BTreeMap::new();
        for (child, node) in &self.service().nodes {
            let Some(rest) = child.strip_prefix(path).filter(|rest| rest.is_empty() || rest.starts_with('/')) else { continue };
            match node {
                Node::Folder => drop(expected.insert(rest.to_string(), None)),
                Node::File { content, .. } => drop(expected.insert(rest.to_string(), Some(content.clone()))),
                Node::Refused { .. } => {}
            }
        }
        let mut found = BTreeMap::new();
        collect(&self.here(name), "", &mut found);
        assert_eq!(found.keys().collect::<Vec<_>>(), expected.keys().collect::<Vec<_>>());
        assert!(found == expected, "the content differs");
    }

    fn assert_all(&self) {
        for (path, name) in [("/home/alice/报告", "报告"), ("/home/alice/photos", "photos"), ("/home/alice/notes.txt", "notes.txt")] {
            self.assert_same(path, name);
        }
    }

    fn sent(&self) -> u64 {
        self.service().sent.values().sum()
    }
}

fn collect(path: &Path, name: &str, found: &mut BTreeMap<String, Option<Vec<u8>>>) {
    assert_eq!(path.metadata().unwrap().modified().unwrap(), time(MTIME), "{name}");
    if path.is_file() {
        found.insert(name.to_string(), Some(std::fs::read(path).unwrap()));
        return;
    }
    found.insert(name.to_string(), None);
    for entry in std::fs::read_dir(path).unwrap() {
        let entry = entry.unwrap();
        collect(&entry.path(), &format!("{name}/{}", entry.file_name().to_str().unwrap()), found);
    }
}

fn issues(issues: &[Issue]) -> HashSet<(&str, Reason)> {
    issues.iter().map(|issue| (issue.path.as_str(), issue.reason)).collect()
}

#[tokio::test]
async fn folders_and_files_arrive_as_they_are() {
    let it = Fixture::usual();
    let engine = it.engine();
    let outcome = engine.run().await;
    assert_eq!(outcome, Outcome { names: vec!["报告".into(), "photos".into(), "notes.txt".into()], ..Default::default() });
    it.assert_all();
    assert_eq!(it.names(), ["notes.txt", "photos", "报告"]);
    // Nothing is left for another start of the client.
    assert_eq!(std::fs::read_dir(&it.kept.0).unwrap().count(), 0);
}

#[tokio::test]
async fn what_cannot_be_had_is_listed_and_the_rest_is_complete() {
    let mut it = Fixture::new(&["/home/alice/odd", "/home/alice/missing"]);
    it.selected.push(Selected { path: "/home/alice/odd/a.txt".into(), name: "../a.txt".into() });
    {
        let mut service = it.service();
        service.file("/home/alice/odd/a.txt", b"a");
        for (name, reason) in [("loop", "directory_link"), ("broken", "broken_link")] {
            service.put(&format!("/home/alice/odd/{name}"), Node::Refused { kind: "symlink", code: "PERMISSION_DENIED", reason });
        }
        service.put("/home/alice/odd/pipe", Node::Refused { kind: "file", code: "PERMISSION_DENIED", reason: "special_file" });
        service.file("/home/alice/odd/denied.txt", b"secret");
        service.file("/home/alice/odd/reference/x", b"elsewhere");
        service.file("/home/alice/odd/..%2F..%2Fevil", b"evil");
    }
    let outcome = it.engine().run().await;
    assert_eq!(outcome.error, None);
    assert_eq!(
        issues(&outcome.omitted),
        HashSet::from([
            ("missing", Reason::Gone),
            ("../a.txt", Reason::Name),
            ("odd/loop", Reason::DirectoryLink),
            ("odd/broken", Reason::BrokenLink),
            ("odd/pipe", Reason::Special),
            ("odd/denied.txt", Reason::Denied),
            ("odd/reference", Reason::DirectoryLink),
            ("odd/../../evil", Reason::Name),
            ("odd/locked", Reason::Unreadable),
        ])
    );
    assert_eq!(it.names(), ["odd"]);
    assert_eq!(std::fs::read_dir(it.here("odd")).unwrap().count(), 1);
}

#[tokio::test]
async fn a_link_to_a_file_is_saved_as_that_file() {
    let it = Fixture::new(&["/home/alice/d"]);
    it.service().file("/home/alice/d/linked", b"what it leads to");
    // It is listed as a link, with the size of the link.
    let engine = it.engine();
    let entry = super::remote::Entry { name: "linked".into(), kind: super::remote::Kind::Link { url: it.service().url("/home/alice/d/linked") }, mtime: MTIME, at: Value::Null };
    assert!(matches!(engine.measured(entry).await.unwrap().kind, super::remote::Kind::File { size: 16, .. }));
}

#[tokio::test]
async fn what_is_there_stays_and_the_new_gets_a_number() {
    let it = Fixture::usual();
    std::fs::create_dir(it.here("photos")).unwrap();
    std::fs::write(it.here("photos/0.jpg"), "mine").unwrap();
    std::fs::write(it.here("notes.txt"), "mine").unwrap();
    std::fs::write(it.here("notes (2).txt.part"), "mine").unwrap();
    let outcome = it.engine().run().await;
    assert_eq!(outcome.names, ["报告", "photos (2)", "notes (3).txt"]);
    assert_eq!(outcome.renamed, [Renamed { from: "notes.txt".into(), to: "notes (3).txt".into() }, Renamed { from: "photos".into(), to: "photos (2)".into() }]);
    it.assert_same("/home/alice/photos", "photos (2)");
    it.assert_same("/home/alice/notes.txt", "notes (3).txt");
    assert_eq!(std::fs::read(it.here("photos/0.jpg")).unwrap(), b"mine");
    assert_eq!(std::fs::read_dir(it.here("photos")).unwrap().count(), 1);
    assert_eq!(std::fs::read(it.here("notes.txt")).unwrap(), b"mine");
    assert_eq!(std::fs::read(it.here("notes (2).txt.part")).unwrap(), b"mine");
}

#[tokio::test]
async fn a_name_taken_during_the_download_is_not_replaced() {
    let it = Fixture::usual();
    let target = it.target.0.clone();
    it.service().hook = Some(Box::new(move |_, request| {
        if request.method == "GET" {
            let _ = std::fs::write(target.join("notes.txt"), "mine");
        }
    }));
    let outcome = it.engine().run().await;
    assert_eq!(outcome.names, ["报告", "photos", "notes (2).txt"]);
    assert_eq!(std::fs::read(it.here("notes.txt")).unwrap(), b"mine");
    it.assert_same("/home/alice/notes.txt", "notes (2).txt");
}

#[tokio::test]
async fn items_of_one_name_are_told_apart() {
    let it = Fixture::new(&["/home/alice/a/docs", "/home/alice/b/docs", "/home/alice/c/docs"]);
    for (folder, text) in [("a", "one"), ("b", "two"), ("c", "three")] {
        it.service().file(&format!("/home/alice/{folder}/docs/x"), text.as_bytes());
    }
    assert_eq!(it.engine().run().await.names, ["docs", "docs (2)", "docs (3)"]);
    it.assert_same("/home/alice/b/docs", "docs (2)");
}

#[tokio::test]
async fn names_the_folder_refuses_are_changed_and_listed() {
    let it = Fixture::new(&["/home/alice/a:b"]);
    for name in ["Readme", "README", "con", "x?/y", "ok"] {
        it.service().file(&format!("/home/alice/a:b/{name}"), name.as_bytes());
    }
    let strict = Odd { rules: Some(Rules { strict: true, fold: true }), ..Default::default() };
    let outcome = it.engine_in(strict).run().await;
    assert_eq!(outcome.error, None);
    let renamed: HashSet<(&str, &str)> = outcome.renamed.iter().map(|renamed| (renamed.from.as_str(), renamed.to.as_str())).collect();
    // The service lists by the bytes of the names: `README` comes first.
    assert_eq!(renamed, HashSet::from([("a:b", "a_b"), ("a:b/Readme", "Readme (2)"), ("a:b/con", "con_"), ("a:b/x?", "x_")]));
    assert_eq!(std::fs::read(it.here("a_b/x_/y")).unwrap(), b"x?/y");
    assert_eq!(std::fs::read(it.here("a_b/Readme (2)")).unwrap(), b"Readme");
}

#[tokio::test]
async fn a_lost_answer_changes_nothing() {
    for gateway in [false, true] {
        for request in 1..=30 {
            let it = Fixture::usual();
            it.service().lost.insert(request, gateway);
            let outcome = it.engine().run().await;
            assert_eq!((outcome.error, outcome.failed, outcome.omitted), (None, vec![], vec![]), "request {request}");
            it.assert_all();
        }
    }
}

#[tokio::test]
async fn it_waits_for_the_connection_and_goes_on_where_it_was() {
    let it = Fixture::usual();
    let engine = it.engine();
    let lost = |from: usize| (from..from + 200).map(|request| (request, false)).collect();
    // Everything is listed, and the large file has begun.
    it.service().hook = Some(Box::new(move |service, _| {
        if service.sent.values().sum::<u64>() > 3 * 1024 * 1024 && service.lost.is_empty() {
            service.lost = lost(service.requests + 1);
        }
    }));
    let run = engine.run();
    tokio::pin!(run);
    let mut waited = false;
    let outcome = loop {
        tokio::select! {
            outcome = &mut run => break outcome,
            () = tokio::time::sleep(Duration::from_millis(1)) => waited |= engine.is_waiting(),
        }
    };
    assert!(waited && !engine.is_waiting());
    assert_eq!(outcome.error, None);
    it.assert_all();
    let size: usize = it.service().nodes.values().map(|node| if let Node::File { content, .. } = node { content.len() } else { 0 }).sum();
    assert_eq!(it.sent(), size as u64, "nothing is sent twice");
}

#[tokio::test]
async fn it_asks_for_a_new_session_when_the_service_was_started_again() {
    let it = Fixture::usual();
    it.service().hook = Some(Box::new(|service, _| {
        if service.requests == 5 {
            service.sessions += 1;
        }
    }));
    assert_eq!(it.engine().run().await.error, None);
    it.assert_all();
}

#[tokio::test]
async fn cancelling_leaves_only_what_was_there() {
    for after in [2, 6, 12, 20, 26] {
        let it = Fixture::usual();
        std::fs::write(it.here("notes.txt"), "mine").unwrap();
        std::fs::write(it.here("photos.part"), "mine").unwrap();
        let engine = it.engine();
        let stop = Arc::new(tokio::sync::Notify::new());
        let stopper = stop.clone();
        it.service().hook = Some(Box::new(move |service, _| {
            if service.requests == after {
                stopper.notify_one();
            }
        }));
        tokio::select! {
            biased;
            () = stop.notified() => {}
            outcome = engine.run() => panic!("{outcome:?}"),
        }
        engine.discard().await;
        assert_eq!(it.names(), ["notes.txt", "photos.part"], "after {after}");
        assert_eq!(std::fs::read(it.here("photos.part")).unwrap(), b"mine");
        assert_eq!(std::fs::read_dir(&it.kept.0).unwrap().count(), 0);
    }
}

#[tokio::test]
async fn it_goes_on_after_the_client_was_ended() {
    // While listing, in the middle of the content, and right before the end.
    for after in 1..=32 {
        let it = Fixture::usual();
        let stop = Arc::new(tokio::sync::Notify::new());
        let stopper = stop.clone();
        it.service().hook = Some(Box::new(move |service, _| {
            if service.requests == after {
                stopper.notify_one();
            }
        }));
        let engine = it.engine();
        let finished = tokio::select! {
            biased;
            () = stop.notified() => false,
            _ = engine.run() => true,
        };
        // Nothing has to wait after the last requests, so the end may come first.
        if finished {
            assert!(after > 30, "after {after}");
            continue;
        }
        it.service().hook = None;
        engine.written().await;
        let engine = it.engine();
        let outcome = engine.run().await;
        assert_eq!((outcome.error, outcome.names.as_slice()), (None, ["报告".to_string(), "photos".into(), "notes.txt".into()].as_slice()), "after {after}");
        it.assert_all();
        assert_eq!(it.names().len(), 3);
        let counts = engine.progress().counts();
        assert_eq!((counts.done_items, counts.done_bytes), (counts.items, counts.bytes));
    }
}

#[tokio::test]
async fn cancelling_right_after_a_new_start_removes_it_too() {
    let it = Fixture::usual();
    it.service().put("/home/alice/photos/bad.jpg", Node::Refused { kind: "file", code: "INTERNAL", reason: "" });
    assert_eq!(it.engine().run().await.error, Some(Failure::Incomplete));
    assert_eq!(it.names(), ["notes.txt", "photos.part", "报告"]);
    it.engine().discard().await;
    // What was finished stays.
    assert_eq!(it.names(), ["notes.txt", "报告"]);
}

#[tokio::test]
async fn a_file_that_changed_is_read_again_from_its_start() {
    let it = Fixture::usual();
    let path = "/home/alice/报告/2026/big.bin";
    let newer = content(BIG - 5, 9);
    let written = newer.clone();
    it.service().hook = Some(Box::new(move |service, _| {
        if service.sent.get(path).is_some_and(|sent| *sent > 3 * 1024 * 1024) && matches!(service.nodes[path], Node::File { version: 1, .. }) {
            service.file(path, &written);
        }
    }));
    assert_eq!(it.engine().run().await.error, None);
    assert!(std::fs::read(it.here("报告/2026/big.bin")).unwrap() == newer);
    it.assert_all();
}

#[tokio::test]
async fn a_change_during_the_last_piece_is_noticed() {
    let it = Fixture::new(&["/home/alice/a.txt"]);
    it.service().file("/home/alice/a.txt", b"old");
    it.service().hook = Some(Box::new(|service, request| {
        if request.headers.iter().any(|(name, _)| name == "If-None-Match") && matches!(service.nodes["/home/alice/a.txt"], Node::File { version: 1, .. }) {
            service.file("/home/alice/a.txt", b"new content");
        }
    }));
    assert_eq!(it.engine().run().await.error, None);
    it.assert_same("/home/alice/a.txt", "a.txt");
}

#[tokio::test]
async fn a_file_replaced_by_another_is_found_again() {
    let it = Fixture::usual();
    let path = "/home/alice/报告/2026/big.bin";
    it.service().hook = Some(Box::new(move |service, _| {
        if service.sent.get(path).is_some_and(|sent| *sent > 1024 * 1024) && service.moved.is_empty() {
            service.file(path, b"another file");
            service.moved.insert(path.into(), 7);
        }
    }));
    assert_eq!(it.engine().run().await.error, None);
    it.assert_all();
}

#[tokio::test]
async fn a_file_that_keeps_changing_fails_and_only_it_is_tried_again() {
    let it = Fixture::usual();
    let path = "/home/alice/photos/3.jpg";
    it.service().hook = Some(Box::new(move |service, request| {
        if request.headers.iter().any(|(name, _)| name == "If-None-Match") && request.url.ends_with(&hex::encode(path)) {
            service.file(path, &content(50, 1));
        }
    }));
    let engine = it.engine();
    let outcome = engine.run().await;
    assert_eq!(outcome.error, Some(Failure::Incomplete));
    assert_eq!(outcome.failed, [Issue { path: "photos/3.jpg".into(), reason: Reason::Changing }]);
    // The others are complete and have their names; this one does not look so.
    assert_eq!(outcome.names, ["报告", "notes.txt"]);
    assert_eq!(it.names(), ["notes.txt", "photos.part", "报告"]);
    let counts = engine.progress().counts();
    assert_eq!(counts.done_items + 1, counts.items);

    it.service().hook = None;
    it.service().sent.clear();
    // Also by a client that was started again.
    let outcome = it.engine().run().await;
    assert_eq!((outcome.error, outcome.failed), (None, vec![]));
    assert_eq!(it.service().sent.keys().collect::<Vec<_>>(), [path]);
    it.assert_all();
    assert_eq!(it.names(), ["notes.txt", "photos", "报告"]);
}

#[tokio::test]
async fn what_vanished_is_listed_and_leaves_nothing() {
    let it = Fixture::usual();
    it.service().hook = Some(Box::new(|service, request| {
        if request.method == "GET" {
            service.nodes.remove("/home/alice/photos/3.jpg");
            service.nodes.remove("/home/alice/notes.txt");
        }
    }));
    let outcome = it.engine().run().await;
    assert_eq!(outcome.error, None);
    assert_eq!(issues(&outcome.omitted), HashSet::from([("photos/3.jpg", Reason::Gone), ("notes.txt", Reason::Gone)]));
    assert_eq!(it.names(), ["photos", "报告"]);
    it.assert_same("/home/alice/photos", "photos");
}

#[tokio::test]
async fn failures_of_the_service_and_of_the_disk_are_told_apart() {
    let it = Fixture::usual();
    it.service().put("/home/alice/photos/bad.jpg", Node::Refused { kind: "file", code: "INTERNAL", reason: "" });
    it.service().file("/home/alice/photos/unwritable/x", b"x");
    let outcome = it.engine_in(Odd { broken: Some("unwritable"), ..Default::default() }).run().await;
    assert_eq!(outcome.error, Some(Failure::Incomplete));
    assert_eq!(issues(&outcome.failed), HashSet::from([("photos/bad.jpg", Reason::Unreadable), ("photos/unwritable", Reason::Write)]));

    let it = Fixture::usual();
    let outcome = it.engine_in(Odd { full: true, free: Some(u64::MAX), ..Default::default() }).run().await;
    assert!(matches!(outcome.error, Some(Failure::NoSpace { needed, .. }) if needed > BIG as u64));
}

#[tokio::test]
async fn nothing_is_written_without_the_space_or_over_the_limit() {
    let it = Fixture::usual();
    let outcome = it.engine_in(Odd { free: Some(1000), ..Default::default() }).run().await;
    assert!(matches!(outcome.error, Some(Failure::NoSpace { needed, free: 1000 }) if needed > BIG as u64));
    assert!(it.names().is_empty());

    for number in 0..MAX_ITEMS {
        it.service().file(&format!("/home/alice/photos/more/{number}"), b"");
    }
    let outcome = it.engine().run().await;
    assert!(matches!(outcome.error, Some(Failure::TooMany { max_items: MAX_ITEMS, .. })));
    assert!(it.names().is_empty());

    let it = Fixture::new(&["/home/alice/missing"]);
    let outcome = it.engine().run().await;
    assert_eq!((outcome.error, outcome.omitted.len()), (Some(Failure::Empty), 1));
    assert!(it.names().is_empty());
}

#[test]
fn failures_are_told_as_the_page_knows_them() {
    assert_eq!(json!(Failure::NoSpace { needed: 2, free: 1 }), json!({ "code": "no_space", "needed": 2, "free": 1 }));
    assert_eq!(json!(Failure::TooMany { items: 2, max_items: 1 }), json!({ "code": "too_many", "items": 2, "maxItems": 1 }));
    assert_eq!(json!(Issue { path: "a".into(), reason: Reason::BrokenLink }), json!({ "path": "a", "reason": "broken_link" }));
}

#[tokio::test]
async fn an_apps_page_may_not_ask_for_it() {
    let app = tauri::test::mock_app();
    let caller = |system| Caller {
        view: "v".into(),
        account: "did:bns:alice".into(),
        zone: "did:bns:bob".into(),
        zone_label: "bob".into(),
        host: "bob.example".into(),
        activation: false,
        // What a page calls itself is not what counts.
        app: "files".into(),
        app_instance: "files".into(),
        title: "Files".into(),
        system,
    };
    use tauri::Manager;
    app.manage(super::Downloads::default());
    for name in ["start", "state", "list", "cancel", "retry", "dismiss"] {
        let payload = json!({ "items": [{ "path": "/home/alice/x", "name": "x" }] });
        let refused = super::dispatch(app.handle(), &caller(false), &format!("files.download.{name}"), payload).await;
        assert_eq!(refused.unwrap_err().code, "not_allowed", "{name}");
    }
    assert_eq!(super::dispatch(app.handle(), &caller(true), "files.download.list", Value::Null).await.unwrap(), json!([]));
    assert_eq!(super::dispatch(app.handle(), &caller(true), "files.download.state", json!({ "id": "x" })).await.unwrap_err().code, "not_found");
    let listed = |system| crate::content::bridge::capabilities(system).contains(&super::CAPABILITY);
    assert!(listed(true) && !listed(false));
}
