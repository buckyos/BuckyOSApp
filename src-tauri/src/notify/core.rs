//! One Zone's notifications: connect, read, decide, tell. Nothing here knows Tauri, so that the
//! same code runs in the client and in Android's notification process (TODO N7).

use futures::{future::BoxFuture, stream, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use super::model::{
    clip, event_source, finished_tasks, kevent_segment, new_messages, new_notifies, notifying_schemas, Alert, AlertLevel, AlertTarget,
    LastRecord, MessageRef, NotifyItem, Seen, SessionItem, Source, Summary, TaskItem,
};
use crate::zone::api::{network_error, now_ms, ZoneError};
use crate::zone::session::Sessions;
use crate::zone::ZoneHandle;

const MUTED_FOR: Duration = Duration::from_secs(60);
const DEBOUNCE: Duration = Duration::from_millis(400);
const TASK_POLL_MIN: Duration = Duration::from_secs(10);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
const NAMES_FOR: Duration = Duration::from_secs(300);
const TASK_LOOKBACK_MS: u64 = 7 * 24 * 3_600_000;
/// A conversation shown in a focused window is read within this time; its alert is dropped then.
const READ_GRACE: Duration = Duration::from_millis(1500);
/// A slow lookup for an older message must not hold the event stream until every RPC times out.
const READ_LOOKUP_BUDGET: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionState {
    Connecting,
    Connected,
    Reconnecting,
    NeedLogin,
}

/// Texts of alerts, in the language of the local pages.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Labels {
    pub new_message: String,
    pub many: String,
    pub task_done: String,
    pub task_failed: String,
}

impl Default for Labels {
    fn default() -> Self {
        Self {
            new_message: "New message".into(),
            many: "{count} new notifications".into(),
            task_done: "Finished".into(),
            task_failed: "Failed".into(),
        }
    }
}

/// Which part of a Zone's data changed, for whoever shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Changed {
    All,
    Message,
    Task,
}

/// How often a connection makes itself heard. A phone pays for every time.
#[derive(Debug, Clone, Copy)]
pub struct Pace {
    /// The Zone's sign of life on the stream.
    pub keepalive: Duration,
    /// A stream silent for this long is dead.
    pub idle: Duration,
    /// Reading without an event.
    pub poll: Duration,
}

impl Default for Pace {
    fn default() -> Self {
        Self { keepalive: Duration::from_secs(15), idle: Duration::from_secs(45), poll: Duration::from_secs(60) }
    }
}

/// What a connection needs from where it runs.
pub trait Host: Send + Sync {
    fn pace(&self) -> Pace {
        Pace::default()
    }
    fn load_seen(&self, zone: &ZoneHandle) -> Seen;
    fn save_seen(&self, zone: &ZoneHandle, seen: &Seen);
    fn labels(&self) -> Labels;
    fn state(&self, zone: &ZoneHandle, state: ConnectionState);
    fn counts(&self, zone: &ZoneHandle, summary: Summary, urgent: HashSet<String>);
    fn changed(&self, zone: &ZoneHandle, what: Changed);
    /// Whether the Zone's Message Hub is what the user looks at.
    fn messages_in_front(&self, zone: &ZoneHandle) -> bool;
    /// Nobody needs what this connection reads now: it closes its stream and waits for `wake`.
    fn resting(&self) -> bool {
        false
    }
    /// The message previews still waiting in the tray for this account and Zone.
    fn pending_messages(&self, _zone: &ZoneHandle) -> Vec<MessageRef> {
        Vec::new()
    }
    fn open_notices(&self, _zone: &ZoneHandle, _open: &HashSet<String>) {}
    fn messages_read(&self, _zone: &ZoneHandle, _read: &HashSet<MessageRef>) {}
    fn alerts(&self, zone: &ZoneHandle, alerts: Vec<Alert>);
}

pub fn stream_client(pace: Pace) -> Result<reqwest::Client, reqwest::Error> {
    crate::http_client::zone_builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(pace.idle)
        .build()
}

pub fn zone_label(zone: &ZoneHandle) -> String {
    zone.record.name.clone().unwrap_or_else(|| zone.host().to_string())
}

pub fn make_alert(zone: &ZoneHandle, tag: &str, title: String, body: String, level: AlertLevel, target: AlertTarget) -> Alert {
    Alert {
        tag: format!("{}|{tag}", zone.key.zone),
        account: zone.key.account.clone(),
        zone: zone.key.zone.clone(),
        zone_label: zone_label(zone),
        zone_host: zone.host().into(),
        avatar: zone.record.icon.clone(),
        title,
        body,
        level,
        target,
        at_ms: now_ms(),
    }
}

#[derive(Clone, Default)]
struct AlertProfile {
    name: Option<String>,
    avatar: Option<String>,
}

impl AlertProfile {
    fn display_name(&self, did: &str, fallback: Option<&str>) -> String {
        self.name
            .as_deref()
            .or_else(|| fallback.map(str::trim).filter(|name| !name.is_empty()))
            .unwrap_or_else(|| did.rsplit(':').next().unwrap_or(did))
            .to_owned()
    }
}

struct Reader {
    host: Arc<dyn Host>,
    sessions: Arc<Sessions>,
    stream: reqwest::Client,
    handle: ZoneHandle,
    seen: Seen,
    schemas: Option<(Instant, HashSet<(String, u64)>)>,
    tasks_at: Option<Instant>,
    profiles: Option<(Instant, HashMap<String, AlertProfile>)>,
    muted: HashMap<String, (Instant, bool)>,
    has_summary: bool,
}

impl Reader {
    fn new(host: Arc<dyn Host>, sessions: Arc<Sessions>, stream: reqwest::Client, handle: ZoneHandle) -> Self {
        let seen = host.load_seen(&handle);
        Self { host, sessions, stream, handle, seen, schemas: None, tasks_at: None, profiles: None, muted: HashMap::new(), has_summary: true }
    }

    async fn call(&self, service: &str, method: &str, params: Value) -> Result<Value, ZoneError> {
        self.sessions.call(&self.handle.key, self.handle.host(), service, method, params).await
    }

    fn owner(&self) -> Option<(String, String)> {
        let identity = self.sessions.status(&self.handle.key).identity?;
        Some((identity.did, identity.user_id))
    }

    async fn identity(&self) -> Result<(String, String), ZoneError> {
        // A token first: it also fetches the identity.
        self.sessions.token(&self.handle.key, self.handle.host()).await?;
        if let Some(identity) = self.owner() {
            return Ok(identity);
        }
        self.sessions.check(&self.handle.key, self.handle.host()).await?;
        self.owner().ok_or_else(|| ZoneError::Protocol("no identity in the Zone".into()))
    }

    async fn list_sessions(&self, owner: &str, with_object: bool) -> Result<Vec<SessionItem>, ZoneError> {
        let page = self
            .call(
                "msg-center",
                "msg.list_sessions",
                json!({ "owner": owner, "limit": 50, "with_object": with_object, "lifecycle": "all", "order_by": "activity" }),
            )
            .await?;
        Ok(parse_items(&page, "items"))
    }

    async fn poll(&mut self, with_tasks: bool) -> Result<(), ZoneError> {
        let (owner, user_id) = self.identity().await?;
        // Nothing counts as told before it was shown: what fails on the way is read again.
        let mut seen = self.seen.clone();

        let mut open = Vec::new();
        let mut cursor = None::<String>;
        let mut visited = HashSet::new();
        let mut ids = HashSet::new();
        loop {
            let mut query = json!({ "status": ["open"], "limit": 200 });
            if let Some(token) = cursor.take() { query["cursor"] = json!(token); }
            let page = self.call("msg-center", "notify.list", query).await?;
            let items: Vec<NotifyItem> = serde_json::from_value(page["items"].clone())
                .map_err(|e| ZoneError::Protocol(format!("notify.list: {e}")))?;
            open.extend(items.into_iter().filter(|n| n.delivery_mode.as_deref() != Some("conversation_only")
                && n.status.as_deref().is_none_or(|s| s == "open") && ids.insert(n.notify_id.clone())));
            let Some(next) = text(&page, "next_cursor") else { break; };
            if !visited.insert(next.clone()) { return Err(ZoneError::Protocol("notify.list cursor loop".into())); }
            cursor = Some(next);
        }
        if self.owner() != Some((owner.clone(), user_id.clone())) { return Err(ZoneError::Protocol("account changed".into())); }
        self.host.open_notices(&self.handle, &ids);
        seen.active_notices.retain(|id| ids.contains(id));
        let pending = self.host.pending_messages(&self.handle);
        let sessions = self.list_sessions(&owner, true).await?;

        let mut alerts = Vec::new();
        for item in new_notifies(&mut seen, &open) {
            if let Some(level) = item.alert_level() {
                seen.active_notices.insert(item.notify_id.clone());
                let (title, body) = item.title_and_body();
                let mut alert = make_alert(
                    &self.handle,
                    &format!("notify:{}", item.notify_id),
                    clip(&title, 120),
                    clip(&body, 240),
                    level,
                    AlertTarget::Notify { notify_id: item.notify_id.clone(), link: item.source.link.clone() },
                );
                if cfg!(desktop) {
                    if let Some(agent) = item.source.agent_did.as_deref() {
                        alert.avatar = self.profile_of(&owner, agent).await.avatar.or(alert.avatar);
                    }
                }
                alerts.push(alert);
            }
        }
        for session in new_messages(&mut seen, &sessions) {
            if self.is_muted(&owner, &session.session_id).await {
                continue;
            }
            alerts.push(self.message_alert(&owner, &session).await);
        }
        if with_tasks {
            match self.task_alerts(&mut seen, &user_id).await {
                Ok(tasks) => alerts.extend(tasks),
                Err(error) => log::info!("[notify] tasks of {}: {error}", self.handle.host()),
            }
        }
        // The notifications and messages are there; counts that cannot be read stay what they were.
        let summary = self.summary(&owner, &open, &sessions).await;
        if self.owner() != Some((owner.clone(), user_id.clone())) {
            return Err(ZoneError::Protocol("account changed".into()));
        }
        let urgent = open.iter().filter(|item| item.is_urgent()).map(|item| item.notify_id.clone()).collect();
        let unread = match summary {
            Ok(summary) => {
                self.host.counts(&self.handle, summary, urgent);
                Ok(())
            }
            Err(error) => Err(error),
        };
        seen.primed = true;
        if self.seen != seen {
            self.host.save_seen(&self.handle, &seen);
            self.seen = seen;
        }
        futures::join!(self.show(&owner, alerts), async {
            let read = self.read_messages(pending, &sessions).await;
            if !read.is_empty() {
                self.host.messages_read(&self.handle, &read);
            }
        });
        unread
    }

    async fn message_alert(&mut self, owner: &str, session: &SessionItem) -> Alert {
        let labels = self.host.labels();
        let record = session.last_record.as_ref().map(|last| last.record.clone()).unwrap_or_default();
        let peer = session
            .state
            .peer_did
            .clone()
            .or_else(|| (!session.is_group() && !record.from.is_empty()).then(|| record.from.clone()));
        let sender = self.profile_of(owner, &record.from).await;
        let sender_name = sender.display_name(&record.from, record.from_name.as_deref());
        let (title, avatar) = match (session.is_group(), &peer) {
            (true, Some(group)) => {
                let profile = self.profile_of(owner, group).await;
                (profile.display_name(group, session.state.title.as_deref()), profile.avatar)
            }
            _ => (sender_name.clone(), sender.avatar),
        };
        let mut body = session.preview();
        if body.is_empty() {
            body = labels.new_message;
        }
        if session.is_group() {
            body = format!("{sender_name}: {body}");
        }
        let mut alert = make_alert(
            &self.handle,
            &format!("message:{}", session.session_id),
            clip(&title, 120),
            body,
            AlertLevel::Sound,
            AlertTarget::Message {
                message: MessageRef { session_id: session.session_id.clone(), msg_id: record.msg_id, record_id: record.record_id },
                entity_id: peer,
            },
        );
        alert.avatar = avatar;
        alert
    }

    /// The contact or group profile for a DID, cached per Zone.
    async fn profile_of(&mut self, owner: &str, did: &str) -> AlertProfile {
        let fresh = self.profiles.as_ref().is_some_and(|(at, _)| at.elapsed() < NAMES_FOR);
        if !fresh {
            let mut profiles = HashMap::new();
            if let Ok(contacts) = self.call("msg-center", "contact.list_contacts", json!({ "query": {}, "contact_mgr_owner": owner })).await {
                for contact in contacts.as_array().into_iter().flatten() {
                    if let Some(did) = text(contact, "did") {
                        let profile = AlertProfile { name: text(contact, "name"), avatar: text(contact, "avatar") };
                        // A tunnel message may identify the sender by their bound endpoint.
                        for binding in contact.get("bindings").and_then(Value::as_array).into_iter().flatten() {
                            if let Some(endpoint) = text(binding, "endpoint_did") {
                                profiles.entry(endpoint).or_insert_with(|| profile.clone());
                            }
                        }
                        profiles.insert(did, profile);
                    }
                }
            }
            if let Ok(groups) = self.call("msg-center", "group.list_by_member", json!({})).await {
                let hosted = groups.get("items").and_then(Value::as_array).into_iter().flatten().filter_map(|item| item.get("doc"));
                let joined = groups
                    .get("joined")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|item| item.get("doc_cache"))
                    .map(|cache| cache.get("doc").unwrap_or(cache));
                for doc in hosted.chain(joined) {
                    if let (Some(did), Some(profile)) = (text(doc, "id"), doc.get("profile")) {
                        let cached = profiles.entry(did).or_default();
                        if let Some(name) = text(profile, "name") {
                            cached.name = Some(name);
                        }
                        if let Some(avatar) = text(profile, "avatar").or_else(|| text(profile, "icon")) {
                            cached.avatar = Some(avatar);
                        }
                    }
                }
            }
            self.profiles = Some((Instant::now(), profiles));
        }
        self.profiles
            .as_ref()
            .and_then(|(_, profiles)| profiles.get(did).cloned())
            .unwrap_or_default()
    }

    async fn is_muted(&mut self, owner: &str, session_id: &str) -> bool {
        if let Some((at, muted)) = self.muted.get(session_id) {
            if at.elapsed() < MUTED_FOR {
                return *muted;
            }
        }
        let state = self.call("msg-center", "ui_session.list_state", json!({ "session_id": session_id, "owner": owner })).await;
        let muted = match state {
            Ok(entries) => entries
                .as_array()
                .into_iter()
                .flatten()
                .any(|entry| entry.get("key").and_then(Value::as_str) == Some("ui.muted") && entry.get("value") == Some(&Value::Bool(true))),
            Err(error) => {
                log::info!("[notify] session settings: {error}");
                return false;
            }
        };
        self.muted.insert(session_id.to_string(), (Instant::now(), muted));
        muted
    }

    async fn task_alerts(&mut self, seen: &mut Seen, user_id: &str) -> Result<Vec<Alert>, ZoneError> {
        let stale = self.schemas.as_ref().map_or(true, |(at, _)| at.elapsed() > NAMES_FOR * 2);
        if stale {
            let schemas = self.call("task-manager", "list_task_schemas", json!({ "include_disabled": true })).await?;
            self.schemas = Some((Instant::now(), notifying_schemas(&schemas)));
        }
        self.tasks_at = Some(Instant::now());
        let schemas = self.schemas.as_ref().map(|(_, schemas)| schemas.clone()).unwrap_or_default();
        let ids: HashSet<String> = schemas.iter().map(|(id, _)| id.clone()).collect();
        let mut tasks: Vec<TaskItem> = Vec::new();
        for id in ids {
            let page = self
                .call(
                    "task-manager",
                    "list_tasks",
                    json!({ "schema_id": id, "creator_user_id": user_id, "created_after": now_ms().saturating_sub(TASK_LOOKBACK_MS), "newest_first": true, "limit": 100 }),
                )
                .await?;
            tasks.extend(
                parse_items::<TaskItem>(&page, "tasks")
                    .into_iter()
                    .filter(|task| schemas.contains(&(task.schema_id.clone(), task.schema_version))),
            );
        }
        let labels = self.host.labels();
        Ok(finished_tasks(seen, &tasks)
            .into_iter()
            .map(|task| {
                let state = if task.outcome.as_deref() == Some("Failed") { &labels.task_failed } else { &labels.task_done };
                let body = match task.message.as_deref().map(str::trim).filter(|message| !message.is_empty()) {
                    Some(message) => format!("{state} · {}", clip(message, 160)),
                    None => state.clone(),
                };
                make_alert(
                    &self.handle,
                    &format!("task:{}", task.task_id),
                    clip(&task.name, 120),
                    body,
                    AlertLevel::Silent,
                    AlertTarget::Task { task_id: task.task_id.clone() },
                )
            })
            .collect())
    }

    async fn summary(&mut self, owner: &str, open: &[NotifyItem], sessions: &[SessionItem]) -> Result<Summary, ZoneError> {
        if self.has_summary {
            match self.call("msg-center", "notify.summary", json!({})).await {
                Ok(answer) => {
                    if let Some(summary) = Summary::from_answer(&answer) {
                        return Ok(summary);
                    }
                }
                Err(error) if error.is_network() => return Err(error),
                Err(error) => {
                    log::info!("[notify] {} has no notify.summary: {error}", self.handle.host());
                    self.has_summary = false;
                }
            }
        }
        let mut muted = HashSet::new();
        for session in sessions.iter().filter(|session| session.unread_count > 0 && !session.is_system_notify()) {
            if self.is_muted(owner, &session.session_id).await {
                muted.insert(session.session_id.clone());
            }
        }
        Ok(Summary::counted(open, sessions, &muted))
    }

    async fn show(&self, owner: &str, mut alerts: Vec<Alert>) {
        let messages: Vec<_> = alerts
            .iter()
            .filter_map(|alert| match &alert.target {
                AlertTarget::Message { message, .. } => Some(message.clone()),
                _ => None,
            })
            .collect();
        if !messages.is_empty() && self.host.messages_in_front(&self.handle) {
            tokio::time::sleep(READ_GRACE).await;
            let pending = self.host.pending_messages(&self.handle);
            if let Ok(sessions) = self.list_sessions(owner, false).await {
                let mut read = self.read_messages(messages, &sessions).await;
                read.extend(pending.into_iter().filter(|message| message.read_in(&sessions) == Some(true)));
                if !read.is_empty() {
                    self.host.messages_read(&self.handle, &read);
                    alerts.retain(|alert| !matches!(&alert.target, AlertTarget::Message { message, .. } if read.contains(message)));
                }
            }
        }
        if !alerts.is_empty() && self.owner().is_some_and(|(did, _)| did == owner) {
            self.host.alerts(&self.handle, alerts);
        }
    }

    async fn read_messages(&self, messages: Vec<MessageRef>, sessions: &[SessionItem]) -> HashSet<MessageRef> {
        let mut read = HashSet::new();
        let mut unknown = Vec::new();
        for message in messages {
            match message.read_in(sessions) {
                Some(true) => {
                    read.insert(message);
                }
                None if message.record_id.is_some() => unknown.push(message),
                _ => {}
            }
        }
        if unknown.is_empty() {
            return read;
        }
        // A session can fall off the activity page, or a newer record can hide this one.
        // Only look up the remaining records. Failed or unfinished checks wait for the next poll.
        let checks = stream::iter(unknown)
            .map(|message| async move {
                let params = json!({ "record_id": message.record_id, "with_object": false });
                let answer = self.call("msg-center", "msg.get_record", params).await.ok()?;
                let item: LastRecord = serde_json::from_value(answer).ok()?;
                (item.record.record_id == message.record_id && item.record.is_read() == Some(true)).then_some(message)
            })
            .buffer_unordered(4)
            .take_until(tokio::time::sleep(READ_LOOKUP_BUDGET));
        futures::pin_mut!(checks);
        while let Some(result) = checks.next().await {
            if let Some(message) = result {
                read.insert(message);
            }
        }
        read
    }
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn parse_items<T: serde::de::DeserializeOwned>(answer: &Value, key: &str) -> Vec<T> {
    answer
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| serde_json::from_value(item.clone()).ok())
        .collect()
}

/// Runs until it is dropped. `wake` makes it read (and reconnect) now, or rest when the host says so.
pub fn run(
    host: Arc<dyn Host>,
    sessions: Arc<Sessions>,
    stream: reqwest::Client,
    handle: ZoneHandle,
    wake: Arc<tokio::sync::Notify>,
) -> BoxFuture<'static, ()> {
    Box::pin(async move {
        let mut reader = Reader::new(host.clone(), sessions, stream, handle.clone());
        let mut backoff = Duration::from_secs(1);
        loop {
            while host.resting() {
                wake.notified().await;
            }
            let started = Instant::now();
            // The stream first: it does not repeat what happened before it was open.
            let ended = match open_stream(&reader).await {
                Ok(response) => listen(&mut reader, response, &wake).await,
                // Without events the reading itself may still work.
                Err(error @ (ZoneError::Http(..) | ZoneError::Protocol(_))) => match reader.poll(true).await {
                    Ok(()) => {
                        host.changed(&handle, Changed::All);
                        Err(error)
                    }
                    Err(error) => Err(error),
                },
                Err(error) => Err(error),
            };
            if started.elapsed() > host.pace().idle {
                backoff = Duration::from_secs(1);
            }
            match ended {
                Ok(()) => {}
                Err(ZoneError::NeedPassword) => {
                    host.state(&handle, ConnectionState::NeedLogin);
                    wake.notified().await;
                }
                Err(error) => {
                    log::info!("[notify] {}: {error}", handle.host());
                    host.state(&handle, ConnectionState::Reconnecting);
                    wait(&wake, &mut backoff).await;
                }
            }
        }
    })
}

async fn wait(wake: &tokio::sync::Notify, backoff: &mut Duration) {
    let _ = tokio::time::timeout(*backoff, wake.notified()).await;
    *backoff = (*backoff * 2).min(MAX_BACKOFF);
}

async fn open_stream(reader: &Reader) -> Result<reqwest::Response, ZoneError> {
    let (owner, _) = reader.identity().await?;
    let pace = reader.host.pace();
    let patterns = [
        format!("/obj/msg-center/owners/{}/**", kevent_segment(&owner)),
        "/obj/taskmgr/**".to_string(),
    ];
    let response = reader
        .stream
        .post(format!("https://{}/kapi/kevent/stream", reader.handle.host()))
        .header("Content-Type", "application/json")
        .body(json!({ "patterns": patterns, "keepalive_ms": pace.keepalive.as_millis() as u64 }).to_string())
        .send()
        .await
        .map_err(network_error)?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(ZoneError::Http(response.status().as_u16(), String::new()));
    }
    Ok(response)
}

/// Reads the event stream until it ends. `Ok` when it was healthy for a while.
async fn listen(reader: &mut Reader, mut response: reqwest::Response, wake: &tokio::sync::Notify) -> Result<(), ZoneError> {
    let pace = reader.host.pace();
    let opened = Instant::now();
    let mut buffer: Vec<u8> = Vec::new();
    let mut dirty: HashSet<Source> = HashSet::new();
    let mut due: Option<Instant> = None;
    // What came before the stream was open is read right away.
    let mut poll_at = Instant::now();
    let mut connected = false;
    // By the wall clock: timers stand still while a device sleeps.
    let mut heard = SystemTime::now();
    loop {
        let next = due.unwrap_or(poll_at).min(poll_at);
        tokio::select! {
            chunk = response.chunk() => match chunk.map_err(network_error)? {
                Some(chunk) => {
                    heard = SystemTime::now();
                    buffer.extend_from_slice(&chunk);
                    if buffer.len() > 1024 * 1024 {
                        return Err(ZoneError::Protocol("event too large".into()));
                    }
                    while let Some(end) = buffer.iter().position(|byte| *byte == b'\n') {
                        let line: Vec<u8> = buffer.drain(..=end).collect();
                        if let Some(source) = event_of(&line) {
                            dirty.insert(source);
                        }
                    }
                    if dirty.contains(&Source::Messages) {
                        // Not behind a task event that may wait.
                        let soon = Instant::now() + DEBOUNCE;
                        due = Some(due.map_or(soon, |due| due.min(soon)));
                    } else if dirty.contains(&Source::Tasks) && due.is_none() {
                        let since_tasks = reader.tasks_at.map(|at| at.elapsed()).unwrap_or(TASK_POLL_MIN);
                        due = Some(Instant::now() + DEBOUNCE.max(TASK_POLL_MIN.saturating_sub(since_tasks)));
                    }
                }
                None => {
                    return if opened.elapsed() > pace.idle { Ok(()) } else { Err(ZoneError::Network("the stream ended".into())) };
                }
            },
            _ = wake.notified() => {
                if reader.host.resting() {
                    return Ok(());
                }
                if heard.elapsed().is_ok_and(|silent| silent > pace.idle) {
                    return Err(ZoneError::Network("the stream went silent".into()));
                }
                dirty.insert(Source::Messages);
                due = Some(Instant::now());
            }
            _ = tokio::time::sleep_until(next.into()) => {
                let full = Instant::now() >= poll_at;
                let tasks = full || dirty.contains(&Source::Tasks);
                let what = if full { Changed::All } else if dirty.contains(&Source::Messages) { Changed::Message } else { Changed::Task };
                dirty.clear();
                due = None;
                poll_at = Instant::now() + pace.poll;
                reader.poll(tasks).await?;
                if !connected {
                    connected = true;
                    reader.host.state(&reader.handle, ConnectionState::Connected);
                }
                reader.host.changed(&reader.handle, what);
            }
        }
    }
}

fn event_of(line: &[u8]) -> Option<Source> {
    let frame: Value = serde_json::from_slice(line).ok()?;
    if frame.get("type")?.as_str()? != "event" {
        return None;
    }
    let event = frame.get("event")?;
    event_source(event.get("eventid").or_else(|| event.get("event_id"))?.as_str()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(desktop)]
    #[tokio::test]
    async fn a_poll_without_new_alerts_removes_a_read_message_outside_the_session_page() {
        use crate::notify::{ClientHost, NotifyManager};
        use crate::zone::session::tests::signed_in_fixture;
        use tauri::{Manager, test::{mock_builder, mock_context, noop_assets}};

        let (rpc, sessions, key) = signed_in_fixture().await;
        let zone = ZoneHandle {
            record: serde_json::from_value(json!({ "did": key.zone, "host": "bob.example", "source": "manual" })).unwrap(),
            key,
        };
        let app = mock_builder()
            .plugin(tauri_plugin_store::Builder::default().build())
            .manage(NotifyManager { inner: Default::default(), stream: reqwest::Client::new() })
            .build(mock_context(noop_assets()))
            .unwrap();
        let host = Arc::new(ClientHost { app: app.handle().clone() });
        let mut reader = Reader::new(host, Arc::new(sessions), reqwest::Client::new(), zone.clone());
        reader.seen.primed = true;
        let session = serde_json::from_value(json!({
            "session_id": "older", "unread_count": 1,
            "last_record": { "record": { "record_id": "r1", "msg_id": "m1", "box_kind": "INBOX", "state": "UNREAD", "from": "did:bns:bob" } }
        })).unwrap();
        rpc.answer("contact.list_contacts", Ok(json!([])));
        rpc.answer("group.list_by_member", Ok(json!({})));
        let alert = reader.message_alert("did:bns:alice", &session).await;
        assert_eq!(serde_json::to_value(&alert.target).unwrap(), json!({
            "kind": "message", "session_id": "older", "entity_id": "did:bns:bob", "msg_id": "m1"
        }));
        let manager = app.state::<NotifyManager>();
        manager.record_recent(std::slice::from_ref(&alert));

        // Other conversations keep the aggregate count unchanged, even on the final read.
        let record = |id, state| json!({ "record": { "session_id": "older", "record_id": id, "state": state } });
        for (answer, keeps_alert) in [
            (Ok(record("r1", "UNREAD")), true),
            (Err(ZoneError::Network("offline".into())), true),
            (Ok(record("wrong-id", "READ")), true),
            (Ok(record("r1", "READ")), false),
        ] {
            rpc.answer("notify.list", Ok(json!({ "items": [] })));
            rpc.answer("msg.list_sessions", Ok(json!({ "items": [{ "session_id": "another", "unread_count": 1 }] })));
            rpc.answer("notify.summary", Ok(json!({ "messages": { "unread": 3 }, "notify": {} })));
            rpc.answer("msg.get_record", answer);
            reader.poll(false).await.unwrap();
            assert_eq!(manager.has_recent(), keeps_alert);
        }
        let notice = make_alert(&zone, "notify:old", "old".into(), String::new(), AlertLevel::Silent,
            AlertTarget::Notify { notify_id: "old".into(), link: None });
        manager.record_recent(&[notice]);
        reader.seen.primed = false;
        for (items, keep) in [(json!([{"notify_id":"old"}]), true), (json!([]), false)] {
            rpc.answer("notify.list", Ok(json!({"items":[{"notify_id":"first","level":"quiet"}],"next_cursor":"next"})));
            rpc.answer("notify.list", Ok(json!({"items":items})));
            rpc.answer("msg.list_sessions", Ok(json!({"items":[]})));
            rpc.answer("notify.summary", Ok(json!({"messages":{"unread":0},"notify":{"open":1}})));
            reader.poll(false).await.unwrap();
            assert_eq!(manager.has_recent(), keep);
        }
    }

    #[tokio::test]
    async fn a_resting_connection_opens_nothing_until_it_is_woken() {
        use crate::zone::session::tests::signed_in_fixture;
        use std::sync::atomic::{AtomicBool, Ordering};

        #[derive(Default)]
        struct Resting {
            resting: AtomicBool,
            states: std::sync::Mutex<Vec<ConnectionState>>,
        }
        impl Host for Resting {
            fn load_seen(&self, _: &ZoneHandle) -> Seen {
                Seen::default()
            }
            fn save_seen(&self, _: &ZoneHandle, _: &Seen) {}
            fn labels(&self) -> Labels {
                Labels::default()
            }
            fn state(&self, _: &ZoneHandle, state: ConnectionState) {
                self.states.lock().unwrap().push(state);
            }
            fn counts(&self, _: &ZoneHandle, _: Summary, _: HashSet<String>) {}
            fn changed(&self, _: &ZoneHandle, _: Changed) {}
            fn messages_in_front(&self, _: &ZoneHandle) -> bool {
                false
            }
            fn alerts(&self, _: &ZoneHandle, _: Vec<Alert>) {}
            fn resting(&self) -> bool {
                self.resting.load(Ordering::SeqCst)
            }
        }

        let (_rpc, sessions, key) = signed_in_fixture().await;
        let zone = ZoneHandle {
            record: serde_json::from_value(json!({ "did": key.zone, "host": "bob.invalid", "source": "manual" })).unwrap(),
            key,
        };
        let host = Arc::new(Resting { resting: AtomicBool::new(true), ..Resting::default() });
        let wake = Arc::new(tokio::sync::Notify::new());
        let task = tokio::spawn(run(host.clone(), Arc::new(sessions), reqwest::Client::new(), zone, wake.clone()));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(host.states.lock().unwrap().is_empty(), "a resting connection tries nothing");

        host.resting.store(false, Ordering::SeqCst);
        wake.notify_one();
        // Now it tries; the host does not exist, so it ends up waiting to reconnect.
        tokio::time::timeout(Duration::from_secs(20), async {
            while host.states.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("it tried once woken");
        task.abort();
    }

    #[test]
    fn reads_stream_lines() {
        let event = |id: &str| format!("{{\"type\":\"event\",\"event\":{{\"eventid\":\"{id}\",\"data\":{{}}}}}}\n");
        assert_eq!(event_of(event("/obj/msg-center/owners/x1/sessions/inbox").as_bytes()), Some(Source::Messages));
        assert_eq!(event_of(event("/obj/taskmgr/t1/changed").as_bytes()), Some(Source::Tasks));
        assert_eq!(event_of(b"{\"type\":\"keepalive\",\"at_ms\":1}\n"), None);
        assert_eq!(event_of(b"garbage\n"), None);
    }
}
