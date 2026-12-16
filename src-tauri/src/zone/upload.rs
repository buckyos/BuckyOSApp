//! Files of the phone written to the user's `Downloads` in a Zone through its file service
//! (`/nfs/v1`, buckyos `nfs_server`), piece by piece from the disk.

use serde_json::{json, Value};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use super::api::{HttpRequest, HttpResponse, ZoneError};
use super::session::{Sessions, ZoneKey};
use crate::error::CommandErrors;

const FOLDER: &str = "Downloads";
/// A piece has to get through within one request's time: smaller after each failure, larger again after each success.
const PIECE: std::ops::RangeInclusive<usize> = 256 * 1024..=4 * 1024 * 1024;
/// Seconds between tries while the Zone cannot be reached; after the last one the user is told.
const WAITS: [u64; 5] = [1, 2, 4, 8, 15];
const TICK: Duration = Duration::from_millis(if cfg!(test) { 1 } else { 200 });
/// How often a file starts over because the file service forgot what it had of it.
const MAX_STARTS: usize = 3;
const MAX_NUMBER: usize = 1000;

#[derive(Debug)]
pub enum UploadError {
    Stopped,
    Local(std::io::Error),
    Zone(ZoneError),
}

impl From<ZoneError> for UploadError {
    fn from(error: ZoneError) -> Self {
        Self::Zone(error)
    }
}

impl From<UploadError> for CommandErrors {
    fn from(error: UploadError) -> Self {
        match error {
            UploadError::Stopped => CommandErrors::Canceled,
            UploadError::Local(error) => CommandErrors::NotFound(error.to_string()),
            UploadError::Zone(error) => error.into(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct LocalFile {
    pub name: String,
    pub size: u64,
    pub path: PathBuf,
}

/// What the file service has of the file that is on its way.
struct Staged {
    handle: String,
    lease: String,
    name: String,
}

/// Files on their way into one Zone. It remembers how far it came: after a failure `run` goes on from there.
pub struct Upload {
    key: ZoneKey,
    host: String,
    files: Vec<LocalFile>,
    session: Option<String>,
    sequence: u64,
    folder: Option<(String, Value)>,
    staged: Option<Staged>,
    saved: Vec<String>,
}

#[derive(Default)]
struct Patience(usize);

impl Patience {
    async fn after(&mut self, error: ZoneError, stop: &AtomicBool) -> Result<(), UploadError> {
        let wait = WAITS.get(self.0).filter(|_| error.is_network()).ok_or(error)?;
        self.0 += 1;
        for _ in 0..wait * 5 {
            check(stop)?;
            tokio::time::sleep(TICK).await;
        }
        check(stop)
    }
}

fn check(stop: &AtomicBool) -> Result<(), UploadError> {
    if stop.load(Ordering::SeqCst) {
        return Err(UploadError::Stopped);
    }
    Ok(())
}

fn has_code(error: &UploadError, codes: &[&str]) -> bool {
    matches!(error, UploadError::Zone(ZoneError::Rpc { code: Some(code), .. }) if codes.contains(&code.as_str()))
}

/// `a.jpg`, `a (1).jpg`, `a (2).jpg`…
fn numbered(name: &str, number: usize) -> String {
    match (number, name.rfind('.').filter(|at| *at > 0)) {
        (0, _) => name.to_string(),
        (_, Some(at)) => format!("{} ({number}){}", &name[..at], &name[at..]),
        (_, None) => format!("{name} ({number})"),
    }
}

async fn read_piece(path: &Path, offset: u64, length: usize) -> Result<Vec<u8>, UploadError> {
    let path = path.to_path_buf();
    let read = move || {
        let mut file = std::fs::File::open(path)?;
        file.seek(SeekFrom::Start(offset))?;
        let mut piece = vec![0; length];
        file.read_exact(&mut piece)?;
        Ok(piece)
    };
    tokio::task::spawn_blocking(read)
        .await
        .unwrap_or_else(|error| Err(std::io::Error::other(error)))
        .map_err(UploadError::Local)
}

fn upload_offset(response: &HttpResponse) -> Option<u64> {
    let (_, value) = response.headers.iter().find(|(name, _)| name.eq_ignore_ascii_case("upload-offset"))?;
    value.parse().ok()
}

impl Upload {
    pub fn new(key: ZoneKey, host: String, files: Vec<LocalFile>) -> Self {
        Self { key, host, files, session: None, sequence: 0, folder: None, staged: None, saved: Vec::new() }
    }

    pub fn is_for(&self, key: &ZoneKey, host: &str) -> bool {
        self.key == *key && self.host == host
    }

    /// Writes what is not there yet and returns the paths of all files. `told` gets the bytes that have arrived.
    pub async fn run(&mut self, sessions: &Sessions, stop: &AtomicBool, told: impl Fn(u64)) -> Result<Vec<String>, UploadError> {
        let result = self.write_all(sessions, stop, &told).await;
        if matches!(result, Err(UploadError::Stopped)) {
            if let Some(staged) = self.staged.take() {
                let envelope = self.envelope(None, json!({ "lease_id": staged.lease }));
                let _ = self.send(sessions, "abort_write", envelope).await;
            }
        }
        result
    }

    async fn write_all(&mut self, sessions: &Sessions, stop: &AtomicBool, told: &impl Fn(u64)) -> Result<Vec<String>, UploadError> {
        while let Some(file) = self.files.get(self.saved.len()).cloned() {
            let before: u64 = self.files[..self.saved.len()].iter().map(|file| file.size).sum();
            let mut starts = 0;
            let path = loop {
                match self.write_file(sessions, stop, &file, &|sent| told(before + sent)).await {
                    Err(error) if has_code(&error, &["NOT_FOUND"]) && starts < MAX_STARTS => {
                        starts += 1;
                        (self.staged, self.folder) = (None, None);
                    }
                    other => break other?,
                }
            };
            self.staged = None;
            self.saved.push(path);
            told(before + file.size);
        }
        Ok(self.saved.clone())
    }

    async fn write_file(&mut self, sessions: &Sessions, stop: &AtomicBool, file: &LocalFile, told: &impl Fn(u64)) -> Result<String, UploadError> {
        let (folder, parent) = self.folder(sessions, stop).await?;
        if self.staged.is_none() {
            self.staged = Some(self.stage(sessions, stop, &parent, file).await?);
        }
        let Some(Staged { handle, lease, name }) = &self.staged else { unreachable!() };
        let (handle, lease, mut name) = (handle.clone(), lease.clone(), name.clone());
        self.fill(sessions, stop, &handle, file, told).await?;
        // Something may have taken the name meanwhile; what was sent goes under any other.
        for number in 1..MAX_NUMBER {
            let args = json!({ "name": name, "fb_handle": handle, "lease_id": lease });
            match self.write(sessions, stop, "commit_file", Some(json!({ "ref": parent })), args).await {
                Ok(done) => return Ok(format!("{folder}/{}", done["name"].as_str().unwrap_or(&name))),
                Err(error) if has_code(&error, &["TARGET_MISMATCH", "NAMESPACE_CONFLICT", "LEASE_CONFLICT"]) => name = numbered(&file.name, number),
                Err(error) => return Err(error),
            }
        }
        Err(ZoneError::Protocol(format!("no free name for {}", file.name)).into())
    }

    /// The folder's path and its reference, made when it is missing.
    async fn folder(&mut self, sessions: &Sessions, stop: &AtomicBool) -> Result<(String, Value), UploadError> {
        if let Some(folder) = &self.folder {
            return Ok(folder.clone());
        }
        let mut patience = Patience::default();
        let hello = loop {
            match self.send(sessions, "hello", json!({ "args": { "versions": ["nfsp/0"] } })).await {
                Ok(hello) => break hello,
                Err(error) => patience.after(error, stop).await?,
            }
        };
        let user = hello["identity"]["user_id"].as_str().ok_or_else(|| ZoneError::Protocol("the file service names no user".into()))?;
        let path = format!("/home/{user}/{FOLDER}");
        self.session = Some(hello["session"].as_str().unwrap_or_default().to_string());
        self.sequence = 0;
        let made = self.write(sessions, stop, "mkdir", Some(json!({ "realm": "dfs", "path": path })), json!({})).await?;
        let folder = (path, made["ref"].clone());
        self.folder = Some(folder.clone());
        Ok(folder)
    }

    /// Opens a name that is free.
    async fn stage(&mut self, sessions: &Sessions, stop: &AtomicBool, parent: &Value, file: &LocalFile) -> Result<Staged, UploadError> {
        for number in 0..MAX_NUMBER {
            let name = numbered(&file.name, number);
            let args = json!({ "parent_ref": parent, "name": name, "size": file.size });
            let opened = match self.write(sessions, stop, "open_write", None, args).await {
                Err(error) if has_code(&error, &["NAMESPACE_CONFLICT", "LEASE_CONFLICT"]) => continue,
                opened => opened?,
            };
            let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
            let staged = Staged {
                handle: text(&opened["fb_handle"]),
                lease: text(&opened["lease"]["lease_id"]),
                name: opened["target"]["name"].as_str().unwrap_or(&name).to_string(),
            };
            if opened["target"]["exists"] != json!(true) {
                return Ok(staged);
            }
            self.write(sessions, stop, "abort_write", None, json!({ "lease_id": staged.lease })).await?;
        }
        Err(ZoneError::Protocol(format!("no free name for {}", file.name)).into())
    }

    async fn fill(&self, sessions: &Sessions, stop: &AtomicBool, handle: &str, file: &LocalFile, told: &impl Fn(u64)) -> Result<(), UploadError> {
        let mut patience = Patience::default();
        let mut offset = None;
        let mut piece = *PIECE.end();
        loop {
            check(stop)?;
            let known = match offset {
                Some(offset) => offset,
                // What arrived of a request that failed is for the service to say.
                None => match self.upload(sessions, "HEAD", handle, vec![], None).await {
                    Ok(at) => at,
                    Err(error) => {
                        patience.after(error, stop).await?;
                        continue;
                    }
                },
            };
            told(known);
            if known >= file.size {
                return Ok(());
            }
            let length = (file.size - known).min(piece as u64) as usize;
            let body = read_piece(&file.path, known, length).await?;
            let headers = vec![
                ("Upload-Offset".into(), known.to_string()),
                ("Content-Type".into(), "application/offset+octet-stream".into()),
            ];
            match self.upload(sessions, "PATCH", handle, headers, Some(body)).await {
                Ok(at) => {
                    offset = Some(at);
                    piece = (piece * 2).min(*PIECE.end());
                    patience = Patience::default();
                }
                Err(error) => {
                    log::info!("[upload] a piece at {known} did not arrive: {error}");
                    offset = None;
                    piece = (piece / 2).max(*PIECE.start());
                    patience.after(error, stop).await?;
                }
            }
        }
    }

    /// One request about the bytes of an upload; how many the service has after it.
    async fn upload(&self, sessions: &Sessions, method: &str, handle: &str, headers: Vec<(String, String)>, body: Option<Vec<u8>>) -> Result<u64, ZoneError> {
        let url = format!("https://{}/nfs/v1/uploads/{handle}", self.host);
        let response = sessions.fetch(&self.key, &self.host, HttpRequest { method: method.into(), url, headers, body }).await?;
        match (response.status, upload_offset(&response)) {
            (200 | 204, Some(offset)) => Ok(offset),
            (404, _) => Err(ZoneError::Rpc { code: Some("NOT_FOUND".into()), message: "the upload is gone".into(), data: None }),
            // It still writes the piece before, or has another offset than this one thought.
            (400 | 423, _) => Err(ZoneError::Network(format!("HTTP {}", response.status))),
            (status, _) => Err(ZoneError::Http(status, String::from_utf8_lossy(&response.body).chars().take(300).collect())),
        }
    }

    fn envelope(&mut self, at: Option<Value>, args: Value) -> Value {
        self.sequence += 1;
        let mut envelope = json!({ "session": self.session, "seq": self.sequence, "args": args });
        if let Some(at) = at {
            envelope["at"] = at;
        }
        envelope
    }

    /// A change; sent again with the same number, it is carried out once.
    async fn write(&mut self, sessions: &Sessions, stop: &AtomicBool, method: &str, at: Option<Value>, args: Value) -> Result<Value, UploadError> {
        let envelope = self.envelope(at, args);
        let mut patience = Patience::default();
        loop {
            check(stop)?;
            match self.send(sessions, method, envelope.clone()).await {
                Ok(result) => return Ok(result),
                // The service was started again: nothing of before is there any more.
                Err(ZoneError::Rpc { message, .. }) if message.contains("hello again") => {
                    return Err(ZoneError::Rpc { code: Some("NOT_FOUND".into()), message, data: None }.into());
                }
                Err(error) => patience.after(error, stop).await?,
            }
        }
    }

    async fn send(&self, sessions: &Sessions, method: &str, envelope: Value) -> Result<Value, ZoneError> {
        let request = HttpRequest {
            method: "POST".into(),
            url: format!("https://{}/nfs/v1/{method}", self.host),
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: Some(envelope.to_string().into_bytes()),
        };
        let response = sessions.fetch(&self.key, &self.host, request).await?;
        let mut answer: Value = serde_json::from_slice(&response.body).map_err(|_| ZoneError::Http(response.status, String::new()))?;
        if answer["ok"] == json!(true) {
            return Ok(answer["result"].take());
        }
        let error = answer["error"].take();
        Err(ZoneError::Rpc {
            code: error["code"].as_str().map(str::to_string),
            message: error["message"].as_str().unwrap_or_default().to_string(),
            data: Some(error),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::api::ZoneTransport;
    use super::super::session::tests::signed_in_over;
    use super::*;
    use futures::future::BoxFuture;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Service {
        names: Vec<String>,
        uploads: HashMap<String, (String, Vec<u8>, bool)>,
        written: HashMap<String, Vec<u8>>,
        sessions: usize,
        answered: HashMap<(String, u64), Value>,
        /// Requests to leave without an answer, by their number; `true`: after carrying them out.
        lost: HashMap<usize, bool>,
        /// The service forgets everything before this request.
        restart: Option<usize>,
        requests: usize,
        largest: usize,
    }

    impl Service {
        fn control(&mut self, method: &str, body: &Value) -> Value {
            let fail = |code: &str, message: &str| json!({ "ok": false, "error": { "code": code, "message": message } });
            if method == "hello" {
                self.sessions += 1;
                return json!({ "ok": true, "result": { "session": format!("s{}", self.sessions), "identity": { "user_id": "alice" } } });
            }
            let (session, seq) = (body["session"].as_str().unwrap().to_string(), body["seq"].as_u64().unwrap());
            if session != format!("s{}", self.sessions) {
                return fail("PERMISSION_DENIED", "unknown or expired session; hello again");
            }
            if let Some(known) = self.answered.get(&(session.clone(), seq)) {
                return known.clone();
            }
            let args = &body["args"];
            let name = args["name"].as_str().unwrap_or_default().to_string();
            let result = match method {
                "mkdir" => {
                    assert_eq!(body["at"], json!({ "realm": "dfs", "path": "/home/alice/Downloads" }));
                    json!({ "ref": { "type": "node", "id": "dl" } })
                }
                "open_write" => {
                    let handle = format!("fb{}", self.uploads.len());
                    self.uploads.insert(handle.clone(), (name.clone(), Vec::new(), false));
                    json!({ "fb_handle": handle, "lease": { "lease_id": format!("l-{handle}") }, "target": { "name": name, "exists": self.names.contains(&name) } })
                }
                "abort_write" => {
                    self.uploads.get_mut(args["lease_id"].as_str().unwrap().trim_start_matches("l-")).unwrap().2 = true;
                    json!({ "aborted": true })
                }
                "commit_file" => {
                    assert_eq!(body["at"], json!({ "ref": { "type": "node", "id": "dl" } }));
                    if self.names.contains(&name) {
                        return fail("TARGET_MISMATCH", "target appeared since open_write");
                    }
                    let content = self.uploads[args["fb_handle"].as_str().unwrap()].1.clone();
                    self.names.push(name.clone());
                    self.written.insert(name.clone(), content);
                    json!({ "name": name })
                }
                other => panic!("{other}"),
            };
            let answer = json!({ "ok": true, "result": result });
            self.answered.insert((session, seq), answer.clone());
            answer
        }

        fn handle(&mut self, request: HttpRequest) -> HttpResponse {
            let path = request.url.strip_prefix("https://bob.example/nfs/v1/").unwrap().to_string();
            let body = request.body.unwrap_or_default();
            let Some(handle) = path.strip_prefix("uploads/") else {
                let answer = self.control(&path, &serde_json::from_slice(&body).unwrap());
                return HttpResponse { status: 200, headers: vec![], body: answer.to_string().into_bytes() };
            };
            let Some((_, content, _)) = self.uploads.get_mut(handle) else {
                return HttpResponse { status: 404, headers: vec![], body: vec![] };
            };
            self.largest = self.largest.max(body.len());
            if request.method == "PATCH" {
                let (_, offset) = request.headers.iter().find(|(name, _)| name == "Upload-Offset").unwrap();
                if offset.parse::<usize>().unwrap() != content.len() {
                    return HttpResponse { status: 400, headers: vec![], body: vec![] };
                }
                content.extend(body);
            }
            HttpResponse { status: 204, headers: vec![("upload-offset".into(), content.len().to_string())], body: vec![] }
        }
    }

    struct Fake(Arc<Mutex<Service>>);

    impl ZoneTransport for Fake {
        fn send(&self, request: HttpRequest) -> BoxFuture<'_, Result<HttpResponse, ZoneError>> {
            let mut service = self.0.lock().unwrap();
            service.requests += 1;
            let number = service.requests;
            if service.restart == Some(number) {
                service.uploads.clear();
                service.answered.clear();
                service.sessions += 1;
            }
            let lost = service.lost.get(&number).copied();
            let answer = (lost != Some(false)).then(|| service.handle(request));
            Box::pin(async move { answer.filter(|_| lost.is_none()).ok_or_else(|| ZoneError::Network("gone".into())) })
        }
    }

    struct Fixture {
        service: Arc<Mutex<Service>>,
        sessions: Sessions,
        upload: Upload,
        stop: AtomicBool,
        _folder: Folder,
    }

    struct Folder(PathBuf);

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn content(size: usize) -> Vec<u8> {
        (0..size).map(|at| (at % 251) as u8).collect()
    }

    async fn fixture(files: &[(&str, usize)]) -> Fixture {
        let folder = Folder(std::env::temp_dir().join(format!("buckyos-upload-{}", ulid::Ulid::new())));
        std::fs::create_dir_all(&folder.0).unwrap();
        let files = files
            .iter()
            .enumerate()
            .map(|(index, (name, size))| {
                let path = folder.0.join(index.to_string());
                std::fs::write(&path, content(*size)).unwrap();
                LocalFile { name: name.to_string(), size: *size as u64, path }
            })
            .collect();
        let service = Arc::new(Mutex::new(Service::default()));
        let (sessions, key) = signed_in_over(Arc::new(Fake(service.clone())));
        Fixture { service, sessions, upload: Upload::new(key, "bob.example".into(), files), stop: AtomicBool::new(false), _folder: folder }
    }

    impl Fixture {
        async fn run(&mut self) -> Result<Vec<String>, UploadError> {
            self.upload.run(&self.sessions, &self.stop, |_| {}).await
        }
    }

    #[tokio::test]
    async fn writes_every_file_and_numbers_names_that_are_taken() {
        let mut it = fixture(&[("a.jpg", 10), ("video.mp4", 9 * 1024 * 1024), ("empty", 0)]).await;
        it.service.lock().unwrap().names = vec!["a.jpg".into(), "a (1).jpg".into()];
        let told = Mutex::new(Vec::new());
        let saved = it.upload.run(&it.sessions, &it.stop, |bytes| told.lock().unwrap().push(bytes)).await.unwrap();
        assert_eq!(saved, ["/home/alice/Downloads/a (2).jpg", "/home/alice/Downloads/video.mp4", "/home/alice/Downloads/empty"]);
        let service = it.service.lock().unwrap();
        assert_eq!(service.written["video.mp4"], content(9 * 1024 * 1024));
        assert_eq!(service.largest, *PIECE.end());
        assert_eq!(service.uploads.values().filter(|(_, _, aborted)| *aborted).count(), 2);
        let told = told.into_inner().unwrap();
        assert!(told.is_sorted());
        assert_eq!(told.last(), Some(&(10 + 9 * 1024 * 1024)));
    }

    #[tokio::test]
    async fn a_lost_answer_neither_repeats_nor_leaves_out_anything() {
        for after in [false, true] {
            // hello, mkdir, open_write, HEAD, three pieces, commit_file
            for request in 1..=8 {
                let mut it = fixture(&[("video.mp4", 9 * 1024 * 1024)]).await;
                it.service.lock().unwrap().lost.insert(request, after);
                assert_eq!(it.run().await.unwrap(), ["/home/alice/Downloads/video.mp4"], "request {request}");
                assert_eq!(it.service.lock().unwrap().written["video.mp4"], content(9 * 1024 * 1024));
            }
        }
    }

    #[tokio::test]
    async fn goes_on_where_it_stopped_when_the_network_is_back() {
        let mut it = fixture(&[("a.jpg", 10), ("video.mp4", 9 * 1024 * 1024)]).await;
        it.service.lock().unwrap().lost = (9..60).map(|request| (request, false)).collect();
        assert!(matches!(it.run().await, Err(UploadError::Zone(error)) if error.is_network()));
        let uploads = {
            let mut service = it.service.lock().unwrap();
            service.lost.clear();
            assert_eq!(service.names, ["a.jpg"]);
            service.uploads.len()
        };
        assert_eq!(it.run().await.unwrap(), ["/home/alice/Downloads/a.jpg", "/home/alice/Downloads/video.mp4"]);
        let service = it.service.lock().unwrap();
        assert_eq!(service.uploads.len(), uploads);
        assert_eq!(service.written["video.mp4"], content(9 * 1024 * 1024));
    }

    #[tokio::test]
    async fn starts_a_file_over_when_the_service_forgot_it() {
        for request in 3..=8 {
            let mut it = fixture(&[("video.mp4", 9 * 1024 * 1024)]).await;
            it.service.lock().unwrap().restart = Some(request);
            assert_eq!(it.run().await.unwrap(), ["/home/alice/Downloads/video.mp4"], "request {request}");
            assert_eq!(it.service.lock().unwrap().written["video.mp4"], content(9 * 1024 * 1024));
        }
    }

    #[tokio::test]
    async fn stopping_gives_up_what_was_sent() {
        let mut it = fixture(&[("video.mp4", 9 * 1024 * 1024)]).await;
        let stop = AtomicBool::new(false);
        let result = it.upload.run(&it.sessions, &stop, |bytes| stop.store(bytes > 0, Ordering::SeqCst)).await;
        assert!(matches!(result, Err(UploadError::Stopped)));
        let service = it.service.lock().unwrap();
        assert!(service.names.is_empty() && service.uploads["fb0"].2);
    }

    #[test]
    fn numbers_go_before_the_extension() {
        assert_eq!(numbered("a.jpg", 0), "a.jpg");
        assert_eq!(numbered("a.b.jpg", 2), "a.b (2).jpg");
        assert_eq!(numbered("notes", 1), "notes (1)");
    }
}
