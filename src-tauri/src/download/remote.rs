//! What a download asks of the file service of a Zone (`/nfs/v1`, buckyos `nfs_server`).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::engine::Fault;
use crate::zone::api::{HttpRequest, HttpResponse, ZoneError};
use crate::zone::session::{refused_token, Sessions, ZoneKey};

/// Seconds between tries while the Zone cannot be reached; the last one again and again, until the user cancels.
const WAITS: [u64; 5] = [1, 2, 4, 8, 15];
/// How often something the Zone answers with a failure of its own is asked again.
const TRIES: usize = 4;
const SECOND: Duration = Duration::from_millis(if cfg!(test) { 1 } else { 1000 });
/// A piece has to get through within one request's time: smaller after each failure or when it took long.
const PIECE: std::ops::RangeInclusive<usize> = 256 * 1024..=4 * 1024 * 1024;
const FIRST_PIECE: usize = 1024 * 1024;
const FAST: Duration = Duration::from_secs(4);
const SLOW: Duration = Duration::from_secs(20);
const PAGE: usize = 1000;

/// Why an item is not in the result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    Name,
    Unreadable,
    Denied,
    BrokenLink,
    DirectoryLink,
    Special,
    Offline,
    Gone,
    Unsupported,
    Changing,
    Write,
}

pub struct Remote {
    sessions: Arc<Sessions>,
    key: ZoneKey,
    host: String,
    session: tokio::sync::Mutex<Option<String>>,
    piece: AtomicUsize,
    /// The last request did not reach the Zone.
    pub offline: AtomicBool,
}

/// A request that brought nothing.
enum Trouble {
    /// The Zone was not reached.
    Lost,
    /// The Zone answered that something went wrong there.
    Broken,
    Fault(Fault),
}

#[derive(Default)]
struct Patience {
    lost: usize,
    broken: usize,
}

impl Patience {
    async fn after(&mut self, trouble: Trouble) -> Result<(), Fault> {
        let wait = match trouble {
            Trouble::Fault(fault) => return Err(fault),
            Trouble::Lost => {
                self.lost += 1;
                WAITS[(self.lost - 1).min(WAITS.len() - 1)]
            }
            Trouble::Broken if self.broken + 1 < TRIES => {
                self.broken += 1;
                WAITS[self.broken - 1]
            }
            Trouble::Broken => return Err(Fault::Item(Reason::Unreadable)),
        };
        tokio::time::sleep(SECOND * wait as u32).await;
        Ok(())
    }
}

/// An item of a folder of the Zone, or one the user selected.
#[derive(Debug)]
pub enum Kind {
    Folder,
    File { url: String, size: u64 },
    /// What a link leads to is only known once it is read.
    Link { url: String },
    None(Reason),
}

#[derive(Debug)]
pub struct Entry {
    pub name: String,
    pub kind: Kind,
    pub mtime: i64,
    /// Where to list it.
    pub at: Value,
}

pub enum Piece {
    Data { version: String, total: u64, bytes: Vec<u8> },
    /// There is nothing at that offset: the file has only this many bytes.
    End(u64),
}

fn header<'a>(response: &'a HttpResponse, name: &str) -> Option<&'a str> {
    response.headers.iter().find(|(known, _)| known.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
}

/// Why the file service refused something; `None` when that says nothing about the item.
fn reason_in(response: &HttpResponse) -> Option<Reason> {
    match (error_of(response), response.status) {
        (Some(error), _) => reason_of(&error),
        // Objects of an app are served by another part of it, which says no more than this.
        (None, 404 | 410) => Some(Reason::Gone),
        (None, 403) => Some(Reason::Denied),
        _ => None,
    }
}

fn reason_of(error: &Value) -> Option<Reason> {
    Some(match (error["reason"].as_str(), error["code"].as_str()?) {
        (Some("broken_link"), _) => Reason::BrokenLink,
        (Some("directory_link"), _) => Reason::DirectoryLink,
        (Some("special_file"), _) => Reason::Special,
        (_, "UNAVAILABLE") => Reason::Offline,
        (_, "PERMISSION_DENIED" | "POLICY_DENIED") => Reason::Denied,
        (_, "NOT_FOUND" | "STALE" | "NOT_A_CONTAINER") => Reason::Gone,
        (_, "UNSUPPORTED" | "INVALID_ARGUMENT") => Reason::Unsupported,
        _ => return None,
    })
}

/// `about` is what a listing says of an item, `attrs` where it says how large and how old it is.
fn kind_of(about: &Value, attrs: &Value) -> Kind {
    match about["target_state"].as_str() {
        None => {}
        Some("denied") => return Kind::None(Reason::Denied),
        Some("offline") => return Kind::None(Reason::Offline),
        Some(_) => return Kind::None(Reason::Gone),
    }
    let flagged = |flag: &str| attrs["flags"].as_array().is_some_and(|flags| flags.iter().any(|known| known == flag));
    if flagged("offline") {
        return Kind::None(Reason::Offline);
    }
    if flagged("special") {
        return Kind::None(Reason::Special);
    }
    let read = || {
        let urls = attrs["access_urls"].as_array()?;
        let read = urls.iter().find(|url| url["kind"] == "read")?;
        read["url"].as_str().filter(|url| url.starts_with('/')).map(str::to_string)
    };
    match (about["kind"].as_str(), read()) {
        (Some("dir"), _) => Kind::Folder,
        (Some("file"), Some(url)) => Kind::File { url, size: attrs["size"].as_u64().unwrap_or_default() },
        (Some("symlink"), Some(url)) => Kind::Link { url },
        _ => Kind::None(Reason::Unsupported),
    }
}

impl Remote {
    pub fn new(sessions: Arc<Sessions>, key: ZoneKey, host: String) -> Self {
        Self { sessions, key, host, session: Default::default(), piece: AtomicUsize::new(FIRST_PIECE), offline: AtomicBool::new(false) }
    }

    async fn once(&self, method: &str, path: &str, headers: Vec<(String, String)>, body: Option<Vec<u8>>) -> Result<HttpResponse, Trouble> {
        let request = HttpRequest { method: method.into(), url: format!("https://{}{path}", self.host), headers, body };
        let mut answer = std::pin::pin!(self.sessions.fetch(&self.key, &self.host, request));
        let answer = match tokio::time::timeout(SLOW, &mut answer).await {
            Ok(answer) => answer,
            // A connection may be lost without a word.
            Err(_) => {
                self.offline.store(true, Ordering::Relaxed);
                answer.await
            }
        };
        let trouble = match answer {
            // The gateway without the service behind it; the service itself says so in JSON.
            Ok(response) if matches!(response.status, 502..=504) && error_of(&response).is_none() => Trouble::Lost,
            Ok(response) if refused_token(&response) => Trouble::Fault(Fault::Auth),
            Ok(response) => {
                self.offline.store(false, Ordering::Relaxed);
                return Ok(response);
            }
            Err(error) if error.is_network() => Trouble::Lost,
            Err(ZoneError::Protocol(message)) => {
                log::warn!("[download] {message}");
                Trouble::Broken
            }
            Err(error) => {
                log::warn!("[download] no session in the Zone: {error}");
                Trouble::Fault(Fault::Auth)
            }
        };
        if matches!(trouble, Trouble::Lost) {
            self.offline.store(true, Ordering::Relaxed);
        }
        Err(trouble)
    }

    async fn post(&self, method: &str, envelope: &Value) -> Result<Result<Value, Value>, Fault> {
        let mut patience = Patience::default();
        loop {
            let headers = vec![("Content-Type".into(), "application/json".into())];
            let trouble = match self.once("POST", &format!("/nfs/v1/{method}"), headers, Some(envelope.to_string().into_bytes())).await {
                Ok(response) => match serde_json::from_slice::<Value>(&response.body) {
                    Ok(mut answer) if answer["ok"] == json!(true) => return Ok(Ok(answer["result"].take())),
                    Ok(mut answer) if answer["error"].is_object() && answer["error"]["code"] != "INTERNAL" => return Ok(Err(answer["error"].take())),
                    _ => Trouble::Broken,
                },
                Err(trouble) => trouble,
            };
            patience.after(trouble).await?;
        }
    }

    async fn ask(&self, method: &str, at: &Value, args: Value) -> Result<Value, Fault> {
        for _ in 0..TRIES {
            let session = {
                let mut session = self.session.lock().await;
                if session.is_none() {
                    let hello = self.post("hello", &json!({ "args": { "versions": ["nfsp/0"] } })).await?;
                    let hello = hello.map_err(|error| Fault::Internal(format!("the file service refused: {error}")))?;
                    *session = hello["session"].as_str().map(str::to_string);
                }
                session.clone()
            };
            let envelope = json!({ "session": session, "at": at, "want": ["base", "ident", "access"], "args": args });
            match self.post(method, &envelope).await? {
                Ok(result) => return Ok(result),
                // The service was started again.
                Err(error) if error["message"].as_str().is_some_and(|message| message.contains("hello again")) => {
                    let mut known = self.session.lock().await;
                    if *known == session {
                        *known = None;
                    }
                }
                Err(error) => return Err(Fault::Item(reason_of(&error).unwrap_or(Reason::Unreadable))),
            }
        }
        Err(Fault::Item(Reason::Unreadable))
    }

    /// One item by its path.
    pub async fn look(&self, path: &str, name: &str) -> Result<Entry, Fault> {
        let at = json!({ "realm": "dfs", "path": path });
        let about = self.ask("stat", &at, json!({})).await?;
        Ok(Entry { name: name.to_string(), kind: kind_of(&about, &about), mtime: about["mtime"].as_i64().unwrap_or_default(), at })
    }

    /// What is in a folder, and what of it the file service itself cannot show.
    pub async fn list(&self, at: &Value) -> Result<(Vec<Entry>, Vec<(String, Reason)>), Fault> {
        let (mut entries, mut omitted) = (Vec::new(), Vec::new());
        let mut cursor = Value::Null;
        loop {
            let mut args = json!({ "limit": PAGE });
            if !cursor.is_null() {
                args["cursor"] = cursor;
            }
            let mut page = self.ask("list", at, args).await?;
            let named = |entry: &Value| entry["name"].as_str().unwrap_or_default().to_string();
            entries.extend(page["entries"].as_array().into_iter().flatten().map(|entry| {
                let target = &entry["target"];
                let kind = match kind_of(target, &target["attrs"]) {
                    // Another folder shown here: as with a link, its content is not of this one.
                    Kind::Folder if entry["binding"] == "reference" => Kind::None(Reason::DirectoryLink),
                    kind => kind,
                };
                Entry { name: named(entry), kind, mtime: target["attrs"]["mtime"].as_i64().unwrap_or_default(), at: json!({ "ref": target["ref"] }) }
            }));
            omitted.extend(page["omitted"].as_array().into_iter().flatten().map(|entry| {
                (named(entry), serde_json::from_value(entry["reason"].clone()).unwrap_or(Reason::Unreadable))
            }));
            cursor = page["next_cursor"].take();
            if cursor.is_null() {
                return Ok((entries, omitted));
            }
        }
    }

    /// What a file has from `offset` on, as much as one request brings.
    pub async fn read(&self, url: &str, offset: u64) -> Result<Piece, Fault> {
        let mut patience = Patience::default();
        loop {
            let piece = self.piece.load(Ordering::Relaxed);
            let started = Instant::now();
            let trouble = match self.read_once(url, offset, piece).await {
                Ok(read) => {
                    let whole = matches!(&read, Piece::Data { bytes, .. } if bytes.len() == piece);
                    match started.elapsed() {
                        took if took > SLOW => self.resize(piece, piece / 2),
                        took if took < FAST && whole => self.resize(piece, piece * 2),
                        _ => {}
                    }
                    return Ok(read);
                }
                Err(trouble) => trouble,
            };
            if matches!(trouble, Trouble::Lost) {
                self.resize(piece, piece / 2);
            }
            patience.after(trouble).await?;
        }
    }

    /// Several files are read at once: what one of them learned counts only if no other was faster.
    fn resize(&self, from: usize, to: usize) {
        let to = to.clamp(*PIECE.start(), *PIECE.end());
        let _ = self.piece.compare_exchange(from, to, Ordering::Relaxed, Ordering::Relaxed);
    }

    async fn read_once(&self, url: &str, offset: u64, length: usize) -> Result<Piece, Trouble> {
        let range = format!("bytes={offset}-{}", offset + length as u64 - 1);
        let response = self.once("GET", url, vec![("Range".into(), range)], None).await?;
        let version = header(&response, "etag").map(str::to_string);
        let range = header(&response, "content-range").and_then(|range| range.strip_prefix("bytes "));
        match (response.status, version) {
            (206, Some(version)) => {
                let (span, total) = range.and_then(|range| range.split_once('/')).ok_or(Trouble::Broken)?;
                let total = total.parse().map_err(|_| Trouble::Broken)?;
                let expected = (offset + length as u64).min(total).saturating_sub(offset);
                if !span.starts_with(&format!("{offset}-")) || response.body.len() as u64 != expected {
                    return Err(Trouble::Broken);
                }
                Ok(Piece::Data { version, total, bytes: response.body })
            }
            (200, Some(version)) if offset == 0 => Ok(Piece::Data { version, total: response.body.len() as u64, bytes: response.body }),
            (416, _) => Ok(Piece::End(range.and_then(|range| range.strip_prefix("*/")?.parse().ok()).ok_or(Trouble::Broken)?)),
            _ => match reason_in(&response) {
                Some(reason) => Err(Trouble::Fault(Fault::Item(reason))),
                None => Err(Trouble::Broken),
            },
        }
    }

    /// The first byte of a file, only to learn how many there are.
    pub async fn size(&self, url: &str) -> Result<u64, Fault> {
        let mut patience = Patience::default();
        loop {
            match self.read_once(url, 0, 1).await {
                Ok(Piece::Data { total, .. } | Piece::End(total)) => return Ok(total),
                Err(trouble) => patience.after(trouble).await?,
            }
        }
    }

    /// Whether a file still is what was read of it.
    pub async fn is_still(&self, url: &str, version: &str) -> Result<bool, Fault> {
        let mut patience = Patience::default();
        loop {
            let headers = vec![("If-None-Match".into(), version.to_string()), ("Range".into(), "bytes=0-0".into())];
            let trouble = match self.once("GET", url, headers, None).await {
                Ok(response) if response.status == 304 => return Ok(true),
                Ok(response) if matches!(response.status, 200 | 206) => return Ok(header(&response, "etag") == Some(version)),
                Ok(response) if response.status == 416 => return Ok(false),
                Ok(response) => match reason_in(&response) {
                    Some(Reason::Gone) => return Ok(false),
                    Some(reason) => Trouble::Fault(Fault::Item(reason)),
                    None => Trouble::Broken,
                },
                Err(trouble) => trouble,
            };
            patience.after(trouble).await?;
        }
    }
}

fn error_of(response: &HttpResponse) -> Option<Value> {
    let mut answer: Value = serde_json::from_slice(&response.body).ok()?;
    answer["error"].is_object().then(|| answer["error"].take())
}
