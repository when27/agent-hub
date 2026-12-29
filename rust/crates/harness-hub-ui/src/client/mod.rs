//! Talks to `src/harness-hub/server.js` on 127.0.0.1 from a thread of its own.

use crate::layout::js_round;
use hub_protocol::StreamMessage;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use tokio::sync::watch;

/// Retry delays after a dropped stream, in milliseconds: 1, 2, 4, 8, then 15 seconds.
const RETRY_DELAYS_MS: [u64; 5] = [1000, 2000, 4000, 8000, 15000];
/// Lines on the stream may not grow past this, so a broken peer cannot use up our memory.
const MAX_LINE_BYTES: usize = 64 * 1024 * 1024;
/// The start-up line from `bin/harness-hub.js` is short.
const MAX_STARTUP_LINE_BYTES: usize = 4096;
/// Error answers are one short sentence.
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
/// The server pings every 10 seconds, so 45 silent seconds mean the stream is dead.
const IDLE_TIMEOUT: Duration = Duration::from_secs(45);
/// A dead loopback server refuses quickly; this only bounds a stuck handshake.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// Ordinary page requests, settings saves and `/open` must finish within this time.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// `/models` probes each enabled CLI with a 15-second deadline, `/update?refresh=1` checks
/// GitHub with a 15-second deadline, and `/restart` may wait 10 seconds for the hub mutex
/// (twice when restoring a failed spawn) plus 2 seconds for the replacement process.
const ACTION_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// `POST /update` runs the updater subprocess with a 15-minute deadline, then waits for the
/// replacement window. Keep this above both server deadlines.
const UPDATE_REQUEST_TIMEOUT: Duration = Duration::from_secs(16 * 60);
/// `POST /rea/action` may install REA with npm, whose install deadline is 15 minutes.
const REA_ACTION_TIMEOUT: Duration = Duration::from_secs(16 * 60);
/// The server gives up on a map after 90 seconds and makes two at once. This window asks for at
/// most [`MAX_IN_FLIGHT_REQUESTS`], so one may wait for another first.
const INDEX_MAP_REQUEST_TIMEOUT: Duration = Duration::from_secs(185);
/// Used when the command channel closes without an explicit [`ClientCommand::Shutdown`].
const CLOSED_CHANNEL_LIMIT: Duration = Duration::from_millis(800);
/// Successful page answers are JSON; this cap keeps one answer from filling memory.
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024; // the map of a very large project takes some megabytes
/// At most this many page requests run at the same time.
const MAX_IN_FLIGHT_REQUESTS: usize = 4;
/// Page requests waiting for a free slot. When full, the next request fails at once.
const REQUEST_QUEUE_LIMIT: usize = 8;
/// Restart and update requests waiting for earlier page writes before entering the request pool.
const MAX_WAITING_REQUESTS: usize = REQUEST_QUEUE_LIMIT;
/// Short messages for page request failures that happen before Harness Hub sends a usable answer.
const REQUEST_BUSY_MESSAGE: &str = "Harness Hub is busy with other requests.";
const REQUEST_TIMEOUT_MESSAGE: &str = "Harness Hub took too long to answer.";
const REQUEST_UNREACHABLE_MESSAGE: &str = "Could not reach Harness Hub.";
const REQUEST_INVALID_MESSAGE: &str = "Harness Hub sent an invalid answer.";
const REQUEST_TOO_LARGE_MESSAGE: &str = "Harness Hub sent an answer that is too large.";

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct WindowBounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The one line of JSON that `bin/harness-hub.js` writes to our stdin. `code` is a one-time password, so
/// it never appears on the command line, in an error or in `Debug` output.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Startup {
    pub port: u16,
    pub code: String,
    #[serde(default)]
    pub bounds: Option<WindowBounds>,
    #[serde(default)]
    pub always_on_top: bool,
}

impl fmt::Debug for Startup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Startup")
            .field("port", &self.port)
            .field("code", &"[hidden]")
            .field("bounds", &self.bounds)
            .field("always_on_top", &self.always_on_top)
            .finish()
    }
}

impl Startup {
    /// Check the line: a port above 0, a code of 32 lowercase hex characters, and bounds that pass
    /// `saneBounds` in `browser.js` (dropped when they do not). The error never repeats the input.
    pub fn parse(line: &str) -> Result<Self, String> {
        if line.len() > MAX_STARTUP_LINE_BYTES {
            return Err("The start-up line is too long.".to_string());
        }
        let value: serde_json::Value = serde_json::from_str(line)
            .map_err(|_| "The start-up line is not valid JSON.".to_string())?;
        let Some(object) = value.as_object() else {
            return Err("The start-up line must be a JSON object.".to_string());
        };
        let Some(port_value) = object.get("port") else {
            return Err("The start-up line has no port.".to_string());
        };
        let port = match port_value.as_u64() {
            Some(port) if port > 0 && port <= u64::from(u16::MAX) => port as u16,
            _ => return Err("The start-up port is not valid.".to_string()),
        };
        let Some(code) = object.get("code").and_then(serde_json::Value::as_str) else {
            return Err("The start-up code is not valid.".to_string());
        };
        if !is_lower_hex(code, 32) {
            return Err("The start-up code is not valid.".to_string());
        }
        let bounds = object.get("bounds").and_then(sane_bounds);
        let always_on_top = object
            .get("alwaysOnTop")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        Ok(Self {
            port,
            code: code.to_string(),
            bounds,
            always_on_top,
        })
    }
}

/// `saneBounds` from `browser.js`, including its rounding.
fn sane_bounds(value: &serde_json::Value) -> Option<WindowBounds> {
    let object = value.as_object()?;
    let x = object.get("x")?.as_f64()?;
    let y = object.get("y")?.as_f64()?;
    let w = object.get("w")?.as_f64()?;
    let h = object.get("h")?.as_f64()?;
    if !(x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite()) {
        return None;
    }
    if w < 200.0 || w > 6000.0 || h < 150.0 || h > 6000.0 {
        return None;
    }
    if x < -20000.0 || x > 20000.0 || y < -20000.0 || y > 20000.0 {
        return None;
    }
    Some(WindowBounds {
        x: js_round(x),
        y: js_round(y),
        w: js_round(w),
        h: js_round(h),
    })
}

fn is_lower_hex(input: &str, length: usize) -> bool {
    input.len() == length
        && input
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// A read or action for the Presets, Settings, Changelog and update pages.
#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    /// `GET /models`, or `GET /models?refresh=1` when true.
    Models(bool),
    /// `GET /pipeline`.
    Pipeline,
    /// `GET /plugins`, or `GET /plugins?refresh=1` when true.
    Plugins(bool),
    /// `GET /skills`: every skill file, and how often each skill was used.
    Skills,
    /// `GET /tools`: the hub's own tools, and how often each was used.
    Tools,
    /// `GET /indexes`: every project index on this computer.
    Indexes,
    /// `GET /indexes/map?id=`: the pieces of one index.
    IndexMap(String),
    /// `GET /update?refresh=1`, the page's "Check for updates" action.
    CheckUpdate,
    /// `POST /update`.
    Update,
    /// `POST /restart`.
    Restart,
    /// `GET /changelog`.
    Changelog,
    /// `GET /rea`, or `GET /rea?refresh=1` when true.
    Rea { refresh: bool },
    /// `POST /rea/action` with this body.
    ReaAction { body: serde_json::Value },
    /// `POST /rea/identify` with this file path.
    ReaIdentify { file_path: String },
    /// `POST /manager`, opens the Agent Hub Manager window.
    Manager,
    /// `POST /client-update` with `{"id": app}`, updates one agent app.
    ClientUpdate(&'static str),
}

/// Reading or changing one skill. It carries text of its own, so it isn't a [`Request`].
#[derive(Debug, Clone, PartialEq)]
pub enum SkillCall {
    /// `GET /skills/text?key=`.
    Read(String),
    /// `POST /skills/save` with this body.
    Save(serde_json::Value),
    /// `POST /skills/remove` with this body.
    Remove(serde_json::Value),
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClientEvent {
    /// The stream is open; `hello` follows.
    Connected,
    /// The stream dropped. It is tried again after this time: 1, 2, 4, 8, then 15 seconds.
    Disconnected {
        retry_in_ms: u64,
    },
    Message(Box<StreamMessage>),
    /// The server said `close` or answered 410: the window must close. Nothing follows.
    Close,
    /// `POST /open` was refused or failed, so there is no session. Nothing follows.
    OpenFailed(String),
    SettingSaved {
        id: u64,
        /// `settingsRev` from the answer, when the server sends one.
        rev: Option<u64>,
        /// `settings` from the answer, when the server sends one.
        settings: Option<serde_json::Value>,
    },
    SettingFailed {
        id: u64,
        message: String,
    },
    /// `POST /clear` did not work, with the words the page shows.
    ClearFailed(String),
    /// The answer to one [`ClientCommand::Request`]. `Ok` is the JSON body of a 2xx answer;
    /// `Err` is a short sentence for the page to show.
    Response {
        request: Request,
        result: Result<serde_json::Value, String>,
    },
    /// The answer to the [`ClientCommand::Skill`] with this `id`.
    Skill {
        id: u64,
        result: Result<serde_json::Value, String>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClientCommand {
    /// `patch` is a partial settings object. `id` comes back in the answer.
    SaveSettings {
        id: u64,
        patch: serde_json::Value,
    },
    /// `POST /clear` with `{"keep": [...]}`: finished helpers to keep because they are pinned.
    ClearFinished(Vec<String>),
    /// `POST /clear` with `{"only": [...]}`: just these helpers, as far as they are finished.
    ClearHelpers(Vec<String>),
    ReportBounds(WindowBounds),
    /// One authenticated read or action for a page. The answer arrives as [`ClientEvent::Response`]
    /// with the same [`Request`].
    Request(Request),
    /// `id` comes back in the answer, a [`ClientEvent::Skill`].
    Skill {
        id: u64,
        call: SkillCall,
    },
    /// Drops the live stream and opens a new one, so that the hub sends its current state again.
    Reconnect,
    /// Stop at once: queued writes get at most `limit` in total to reach the server.
    Shutdown {
        limit: Duration,
    },
}

pub struct ClientHandle {
    pub events: Receiver<ClientEvent>,
    commands: UnboundedSender<ClientCommand>,
    finished: Receiver<()>,
}

impl ClientHandle {
    /// Never blocks. A command sent after the client ended is dropped.
    pub fn send(&self, command: ClientCommand) {
        let _ = self.commands.send(command);
    }

    /// Tell the client to stop and wait until it has sent what was still queued, at most `limit`.
    pub fn finish(&mut self, limit: std::time::Duration) {
        let _ = self.commands.send(ClientCommand::Shutdown { limit });
        let _ = self.finished.recv_timeout(limit);
    }
}

/// Start the client thread. `wake` runs after every event, so the window can redraw.
pub fn start(startup: Startup, wake: Arc<dyn Fn() + Send + Sync>) -> std::io::Result<ClientHandle> {
    start_with_config(startup, wake, ClientConfig::default())
}

fn start_with_config(
    startup: Startup,
    wake: Arc<dyn Fn() + Send + Sync>,
    config: ClientConfig,
) -> std::io::Result<ClientHandle> {
    let (events_tx, events_rx) = std::sync::mpsc::channel::<ClientEvent>();
    let (commands_tx, commands_rx) = tokio::sync::mpsc::unbounded_channel::<ClientCommand>();
    let sink = EventSink {
        events: events_tx,
        wake,
    };
    let (finished_tx, finished_rx) = std::sync::mpsc::channel::<()>();
    let _ = std::thread::Builder::new()
        .name("harness-hub-client".to_string())
        .spawn(move || {
            client_thread(startup, sink, commands_rx, config);
            drop(finished_tx);
        })?;
    Ok(ClientHandle {
        events: events_rx,
        commands: commands_tx,
        finished: finished_rx,
    })
}

#[cfg(test)]
pub(crate) use offline_handle as test_handle;

/// A handle without a hub: nothing arrives, and the commands can be read from the second value.
pub(crate) fn offline_handle() -> (ClientHandle, UnboundedReceiver<ClientCommand>) {
    let (_events_tx, events) = std::sync::mpsc::channel();
    let (commands, commands_rx) = tokio::sync::mpsc::unbounded_channel();
    let (_finished_tx, finished) = std::sync::mpsc::channel();
    (
        ClientHandle {
            events,
            commands,
            finished,
        },
        commands_rx,
    )
}

#[derive(Debug, Clone)]
struct ClientConfig {
    retry_delays_ms: Vec<u64>,
    idle_timeout: Duration,
    connect_timeout: Duration,
    request_timeout: Duration,
    action_timeout: Duration,
    update_timeout: Duration,
    max_response_bytes: usize,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            retry_delays_ms: RETRY_DELAYS_MS.to_vec(),
            idle_timeout: IDLE_TIMEOUT,
            connect_timeout: CONNECT_TIMEOUT,
            request_timeout: REQUEST_TIMEOUT,
            action_timeout: ACTION_REQUEST_TIMEOUT,
            update_timeout: UPDATE_REQUEST_TIMEOUT,
            max_response_bytes: MAX_RESPONSE_BYTES,
        }
    }
}

#[derive(Clone)]
struct EventSink {
    events: Sender<ClientEvent>,
    wake: Arc<dyn Fn() + Send + Sync>,
}

impl EventSink {
    /// Delivers one event and wakes the window. False means nobody listens any more.
    fn send(&self, event: ClientEvent) -> bool {
        if self.events.send(event).is_err() {
            return false;
        }
        (self.wake)();
        true
    }
}

fn client_thread(
    startup: Startup,
    sink: EventSink,
    commands: UnboundedReceiver<ClientCommand>,
    config: ClientConfig,
) {
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(_) => {
            let _ = sink.send(ClientEvent::OpenFailed(
                "Could not start the Harness Hub client.".to_string(),
            ));
            return;
        }
    };
    runtime.block_on(run_client(startup, sink, commands, config));
}

enum OpenResult {
    /// The session cookie, and this window's number from the server for `write_header`.
    Opened(String, u64),
    Gone,
    Failed(String),
}

enum Control {
    /// HTTP 410 from the request task: the window must close once.
    Close,
    /// The event receiver is gone; stop reading the stream and let the worker drain.
    Stop,
}

/// Why the session loop ended.
enum ClientEnd {
    /// The server said `close` or answered 410: send `Close` and stop at once.
    Close,
    /// Shutdown or a closed channel: let queued POSTs finish briefly, without an event.
    Finish { deadline: tokio::time::Instant },
}

impl ClientEnd {
    fn finish(limit: Duration) -> Self {
        Self::Finish {
            deadline: tokio::time::Instant::now() + limit,
        }
    }
}

enum CommandOutcome {
    /// The command was queued for the POST worker.
    Continue,
    /// The window asked to stop.
    Shutdown { limit: Duration },
    /// The POST worker had already stopped; `close` is true when it saw HTTP 410.
    WorkerGone { close: bool },
}

impl CommandOutcome {
    /// Why the session ends after this command, or `None` when it keeps running.
    fn stop(self) -> Option<ClientEnd> {
        match self {
            Self::Continue => None,
            Self::Shutdown { limit } => Some(ClientEnd::finish(limit)),
            Self::WorkerGone { close: true } => Some(ClientEnd::Close),
            Self::WorkerGone { close: false } => Some(ClientEnd::finish(CLOSED_CHANNEL_LIMIT)),
        }
    }
}

#[cfg_attr(test, derive(Debug, PartialEq))]
#[derive(Clone)]
enum PostRequest {
    SaveSettings { id: u64, patch: serde_json::Value },
    Clear(serde_json::Value),
    ReportBounds(WindowBounds),
}

#[cfg_attr(test, derive(Debug, PartialEq))]
#[derive(Clone)]
struct QueuedPost {
    seq: u64,
    request: PostRequest,
}

/// What the pool of page requests can do.
#[derive(Debug, Clone)]
enum Work {
    Page(Request),
    Skill { id: u64, call: SkillCall },
}

impl Work {
    fn answered(self, result: Result<serde_json::Value, String>) -> ClientEvent {
        match self {
            Self::Page(request) => ClientEvent::Response { request, result },
            Self::Skill { id, .. } => ClientEvent::Skill { id, result },
        }
    }
}

/// One page request with the number of earlier writes a restart or update must wait for.
struct QueuedRequest {
    work: Work,
    after_write: u64,
}

/// Last write state the request worker can see.
#[derive(Debug, Clone, Copy)]
enum WriteProgress {
    Handled(u64),
    Stopped,
}

/// Tracks queued and handled page writes so restart and update can wait for earlier ones without
/// blocking the POST worker or the request worker's other requests.
struct WriteOrder {
    queued: AtomicU64,
    progress: watch::Sender<WriteProgress>,
}

impl WriteOrder {
    fn new() -> Self {
        let (progress, _) = watch::channel(WriteProgress::Handled(0));
        Self {
            queued: AtomicU64::new(0),
            progress,
        }
    }

    fn next_seq(&self) -> u64 {
        self.queued.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn queued(&self) -> u64 {
        self.queued.load(Ordering::SeqCst)
    }

    fn complete(&self, seq: u64) {
        self.progress.send_if_modified(|progress| {
            if matches!(*progress, WriteProgress::Stopped) {
                return false;
            }
            *progress = WriteProgress::Handled(seq);
            true
        });
    }

    fn stop(&self) {
        let _ = self.progress.send_replace(WriteProgress::Stopped);
    }

    fn subscribe(&self) -> watch::Receiver<WriteProgress> {
        self.progress.subscribe()
    }
}

/// Queues page writes and records their order for restart and update barriers.
struct PostSender {
    sender: UnboundedSender<QueuedPost>,
    order: Arc<WriteOrder>,
}

impl PostSender {
    fn send(&self, request: PostRequest) -> bool {
        let seq = self.order.next_seq();
        self.sender.send(QueuedPost { seq, request }).is_ok()
    }

    fn queued(&self) -> u64 {
        self.order.queued()
    }
}

#[derive(Clone)]
struct PostContext {
    client: reqwest::Client,
    base_url: String,
    cookie_header: String,
    sink: EventSink,
    control: UnboundedSender<Control>,
    request_timeout: Duration,
    order: Arc<WriteOrder>,
    events_alive: Arc<AtomicBool>,
    /// The number the server gave this window when it opened (see `write_header`).
    window: u64,
}

enum PostResult {
    Continue,
    Close,
}

enum PostOutcome {
    Response(reqwest::Response),
    Gone,
    Unreachable,
}

enum StreamEnd {
    /// The server sent `close` or a command request got HTTP 410.
    Close,
    /// Shutdown, a closed command channel, or a closed event channel.
    Stop { deadline: tokio::time::Instant },
    /// The stream ended or broke and should be retried.
    Dropped,
    /// The user asked for a fresh stream at once, without a retry delay.
    Reconnect,
}

enum LineEnd {
    Continue,
    Close,
    Stop,
}

#[derive(Serialize)]
struct WindowPayload {
    bounds: WindowBounds,
}

async fn run_client(
    startup: Startup,
    sink: EventSink,
    mut commands: UnboundedReceiver<ClientCommand>,
    config: ClientConfig,
) {
    let client = match reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(config.connect_timeout)
        .build()
    {
        Ok(client) => client,
        Err(_) => {
            let _ = sink.send(ClientEvent::OpenFailed(
                "Could not start the Harness Hub client.".to_string(),
            ));
            return;
        }
    };

    let port = startup.port;
    let open = open_session(&client, port, startup, config.request_timeout);
    tokio::pin!(open);
    let mut pending = Vec::new();
    let mut shutdown_deadline = None;
    let opened = loop {
        tokio::select! {
            result = &mut open => break result,
            command = commands.recv() => {
                let limit = match command {
                    Some(ClientCommand::Shutdown { limit }) => limit,
                    None => CLOSED_CHANNEL_LIMIT,
                    Some(other) => {
                        pending.push(other);
                        continue;
                    }
                };
                if pending.is_empty() {
                    return;
                }
                // The window closes before it was connected. What was chosen is still sent within
                // the deadline, and the session ends when the queue is drained.
                let deadline = tokio::time::Instant::now() + limit;
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                match tokio::time::timeout(remaining, &mut open).await {
                    Ok(result) => {
                        shutdown_deadline = Some(deadline);
                        break result;
                    }
                    Err(_) => return,
                }
            }
        }
    };
    let (cookie, window) = match opened {
        OpenResult::Opened(cookie, window) => (cookie, window),
        OpenResult::Gone => {
            let _ = sink.send(ClientEvent::Close);
            return;
        }
        OpenResult::Failed(message) => {
            let _ = sink.send(ClientEvent::OpenFailed(message));
            return;
        }
    };

    let base_url = format!("http://127.0.0.1:{port}");
    let cookie_header = format!("ah_view={cookie}");
    let order = Arc::new(WriteOrder::new());
    let (post_sender, post_rx) = tokio::sync::mpsc::unbounded_channel::<QueuedPost>();
    let post_tx = PostSender {
        sender: post_sender,
        order: Arc::clone(&order),
    };
    let (request_tx, request_rx) = tokio::sync::mpsc::channel::<QueuedRequest>(REQUEST_QUEUE_LIMIT);
    let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel::<Control>();
    let (finish_tx, finish_rx) = tokio::sync::oneshot::channel::<()>();
    let post_handle = tokio::spawn(post_worker(
        PostContext {
            client: client.clone(),
            base_url: base_url.clone(),
            cookie_header: cookie_header.clone(),
            sink: sink.clone(),
            control: control_tx.clone(),
            request_timeout: config.request_timeout,
            order: Arc::clone(&order),
            events_alive: Arc::new(AtomicBool::new(true)),
            window,
        },
        post_rx,
        finish_rx,
    ));
    let request_handle = tokio::spawn(request_worker(
        RequestClient {
            client: client.clone(),
            base_url: base_url.clone(),
            cookie_header: cookie_header.clone(),
            timeouts: RequestTimeouts {
                default: config.request_timeout,
                action: config.action_timeout,
                update: config.update_timeout,
            },
            max_response_bytes: config.max_response_bytes,
        },
        request_rx,
        sink.clone(),
        control_tx,
        order.subscribe(),
    ));

    let end = 'session: {
        for command in pending {
            if matches!(command, ClientCommand::Reconnect) {
                continue;
            }
            if let Some(end) =
                handle_command(command, &post_tx, &request_tx, &mut control_rx, &sink).stop()
            {
                break 'session end;
            }
        }
        if let Some(deadline) = shutdown_deadline {
            break 'session ClientEnd::Finish { deadline };
        }

        let stream_url = format!("{base_url}/stream");
        let mut backoff = Backoff::new(config.retry_delays_ms.clone());
        'streams: loop {
            let connect = client
                .get(&stream_url)
                .header(reqwest::header::COOKIE, cookie_header.clone())
                .send();
            tokio::pin!(connect);
            let idle = tokio::time::sleep(config.idle_timeout);
            tokio::pin!(idle);
            let connected = loop {
                tokio::select! {
                    result = &mut connect => break Some(result),
                    _ = &mut idle => break None,
                    command = commands.recv() => {
                        match command {
                            Some(ClientCommand::Reconnect) => {
                                backoff.reset();
                                continue 'streams;
                            }
                            Some(command) => {
                                if let Some(end) = handle_command(
                                    command,
                                    &post_tx,
                                    &request_tx,
                                    &mut control_rx,
                                    &sink,
                                )
                                .stop()
                                {
                                    break 'session end;
                                }
                            }
                            None => break 'session ClientEnd::finish(CLOSED_CHANNEL_LIMIT),
                        }
                    }
                    control = control_rx.recv() => {
                        match control {
                            Some(Control::Close) => break 'session ClientEnd::Close,
                            Some(Control::Stop) | None => {
                                break 'session ClientEnd::finish(CLOSED_CHANNEL_LIMIT);
                            }
                        }
                    }
                }
            };
            let response = match connected {
                Some(Ok(response)) => response,
                _ => {
                    if let Some(end) = wait_after_drop(
                        &mut backoff,
                        &mut commands,
                        &mut control_rx,
                        &post_tx,
                        &request_tx,
                        &sink,
                    )
                    .await
                    {
                        break 'session end;
                    }
                    continue;
                }
            };
            let status = response.status();
            if status == reqwest::StatusCode::GONE {
                break 'session ClientEnd::Close;
            }
            if status != reqwest::StatusCode::OK {
                drop(response);
                if let Some(end) = wait_after_drop(
                    &mut backoff,
                    &mut commands,
                    &mut control_rx,
                    &post_tx,
                    &request_tx,
                    &sink,
                )
                .await
                {
                    break 'session end;
                }
                continue;
            }
            if !sink.send(ClientEvent::Connected) {
                break 'session ClientEnd::finish(CLOSED_CHANNEL_LIMIT);
            }
            backoff.reset();
            match read_stream(
                response,
                &mut commands,
                &mut control_rx,
                &post_tx,
                &request_tx,
                &sink,
                &config,
            )
            .await
            {
                StreamEnd::Close => break 'session ClientEnd::Close,
                StreamEnd::Stop { deadline } => break 'session ClientEnd::Finish { deadline },
                StreamEnd::Reconnect => {
                    backoff.reset();
                    continue 'streams;
                }
                StreamEnd::Dropped => {
                    if let Some(end) = wait_after_drop(
                        &mut backoff,
                        &mut commands,
                        &mut control_rx,
                        &post_tx,
                        &request_tx,
                        &sink,
                    )
                    .await
                    {
                        break 'session end;
                    }
                }
            }
        }
    };

    match end {
        ClientEnd::Close => {
            order.stop();
            let _ = sink.send(ClientEvent::Close);
        }
        ClientEnd::Finish { deadline } => {
            order.stop();
            let _ = finish_tx.send(());
            drop(post_tx);
            drop(request_tx);
            let finish = async {
                let _ = post_handle.await;
                let _ = request_handle.await;
            };
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let _ = tokio::time::timeout(remaining, finish).await;
        }
    }
}

/// Posts the one-time code once. It is never retried and never appears in an error.
async fn open_session(
    client: &reqwest::Client,
    port: u16,
    startup: Startup,
    timeout: Duration,
) -> OpenResult {
    let url = format!("http://127.0.0.1:{port}/open");
    let Startup { mut code, .. } = startup;
    let mut body = Vec::with_capacity(5 + code.len());
    body.extend_from_slice(b"code=");
    body.extend_from_slice(code.as_bytes());
    code.clear();
    drop(code);
    let response = client
        .post(&url)
        .header(reqwest::header::ORIGIN, "null")
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(body)
        .timeout(timeout)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(_) => return OpenResult::Failed("Could not reach Harness Hub.".to_string()),
    };
    let status = response.status();
    if status == reqwest::StatusCode::GONE {
        return OpenResult::Gone;
    }
    if status != reqwest::StatusCode::OK {
        return OpenResult::Failed(format!(
            "Could not open the window (HTTP {}).",
            status.as_u16()
        ));
    }
    // A server without window numbers ignores write numbers too.
    let window = response
        .headers()
        .get("x-hub-window")
        .and_then(|value| value.to_str().ok()?.parse().ok())
        .unwrap_or(0);
    match view_cookie(response.headers()) {
        Some(cookie) => OpenResult::Opened(cookie, window),
        None => OpenResult::Failed("Harness Hub did not send a valid session cookie.".to_string()),
    }
}

fn view_cookie(headers: &reqwest::header::HeaderMap) -> Option<String> {
    headers
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find_map(parse_view_cookie)
}

/// Pulls the `ah_view` token out of one `Set-Cookie` header. Only 64 lowercase hex characters pass.
fn parse_view_cookie(header: &str) -> Option<String> {
    let first = header.split(';').next()?;
    let (name, value) = first.split_once('=')?;
    if name.trim() != "ah_view" || !is_lower_hex(value, 64) {
        return None;
    }
    Some(value.to_string())
}

/// Queues one command; when the POST worker is gone, reports whether HTTP 410 asked to close.
fn handle_command(
    command: ClientCommand,
    post_tx: &PostSender,
    request_tx: &tokio::sync::mpsc::Sender<QueuedRequest>,
    control: &mut UnboundedReceiver<Control>,
    sink: &EventSink,
) -> CommandOutcome {
    let request = match command {
        ClientCommand::Shutdown { limit } => return CommandOutcome::Shutdown { limit },
        ClientCommand::Reconnect => return CommandOutcome::Continue,
        ClientCommand::Request(request) => {
            let after_write = if matches!(&request, Request::Restart | Request::Update) {
                post_tx.queued()
            } else {
                0
            };
            let work = Work::Page(request);
            let queued = QueuedRequest { work, after_write };
            return dispatch_request(queued, request_tx, control, sink);
        }
        ClientCommand::Skill { id, call } => {
            let work = Work::Skill { id, call };
            let queued = QueuedRequest {
                work,
                after_write: 0,
            };
            return dispatch_request(queued, request_tx, control, sink);
        }
        ClientCommand::SaveSettings { id, patch } => PostRequest::SaveSettings { id, patch },
        ClientCommand::ClearFinished(keep) => {
            PostRequest::Clear(serde_json::json!({ "keep": keep }))
        }
        ClientCommand::ClearHelpers(only) => {
            PostRequest::Clear(serde_json::json!({ "only": only }))
        }
        ClientCommand::ReportBounds(bounds) => PostRequest::ReportBounds(bounds),
    };
    if post_tx.send(request) {
        return CommandOutcome::Continue;
    }
    // The worker reports why it stopped before dropping the queue, so any `Close` is already queued.
    let mut close = false;
    while let Ok(message) = control.try_recv() {
        if matches!(message, Control::Close) {
            close = true;
        }
    }
    CommandOutcome::WorkerGone { close }
}

/// Queues one page request without blocking. A full queue gets an immediate busy error.
fn dispatch_request(
    request: QueuedRequest,
    request_tx: &tokio::sync::mpsc::Sender<QueuedRequest>,
    control: &mut UnboundedReceiver<Control>,
    sink: &EventSink,
) -> CommandOutcome {
    match request_tx.try_send(request) {
        Ok(()) => CommandOutcome::Continue,
        Err(tokio::sync::mpsc::error::TrySendError::Full(request)) => {
            if sink.send(request.work.answered(Err(REQUEST_BUSY_MESSAGE.to_string()))) {
                CommandOutcome::Continue
            } else {
                CommandOutcome::WorkerGone { close: false }
            }
        }
        Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
            // The request worker stops when the server asks us to close; its `Close` is queued.
            let mut close = false;
            while let Ok(message) = control.try_recv() {
                if matches!(message, Control::Close) {
                    close = true;
                }
            }
            CommandOutcome::WorkerGone { close }
        }
    }
}

/// Serialize writes until close so restart and update can wait for earlier writes.
async fn post_worker(
    context: PostContext,
    mut queue: UnboundedReceiver<QueuedPost>,
    mut finish: tokio::sync::oneshot::Receiver<()>,
) {
    let mut tasks = tokio::task::JoinSet::new();
    let in_flight = loop {
        let next = tokio::select! {
            biased;
            _ = &mut finish => break None,
            next = queue.recv() => next,
        };
        let Some(queued) = next else {
            context.order.stop();
            return;
        };
        spawn_post(&mut tasks, &context, queued.clone());
        let joined = tokio::select! {
            biased;
            _ = &mut finish => break Some(queued),
            joined = tasks.join_next() => joined,
        };
        if let Some(Ok(PostResult::Close)) = joined {
            context.order.stop();
            let _ = context.control.send(Control::Close);
            return;
        }
        // A panicked task must not block the next write: it counts as handled.
        context.order.complete(queued.seq);
    };

    // Start every remaining write before waiting for any slow response.
    let queued = std::iter::from_fn(|| queue.try_recv().ok());
    for post in coalesce_finish_posts(in_flight, queued) {
        spawn_post(&mut tasks, &context, post);
    }
    while tasks.join_next().await.is_some() {}
}

/// A later save must include the in-flight patch in case it reaches the server first.
/// Only resend that patch as part of a newer save, with the newer write number.
fn coalesce_finish_posts(
    in_flight: Option<QueuedPost>,
    queued: impl IntoIterator<Item = QueuedPost>,
) -> Vec<QueuedPost> {
    use PostRequest::{ReportBounds, SaveSettings};
    use serde_json::Value::Object;

    let mut patch = match in_flight.map(|post| post.request) {
        Some(SaveSettings {
            patch: Object(map), ..
        }) => map,
        _ => Default::default(),
    };
    let mut writes = Vec::new();
    let mut settings = None;
    let mut bounds = None;
    for post in queued {
        match post.request {
            SaveSettings {
                id,
                patch: Object(map),
            } => {
                patch.extend(map);
                settings = Some((post.seq, id));
            }
            ReportBounds(_) => bounds = Some(post),
            _ => writes.push(post),
        }
    }
    if let Some((seq, id)) = settings {
        writes.push(QueuedPost {
            seq,
            request: SaveSettings {
                id,
                patch: Object(patch),
            },
        });
    }
    writes.extend(bounds);
    writes
}

fn spawn_post(
    tasks: &mut tokio::task::JoinSet<PostResult>,
    context: &PostContext,
    QueuedPost { seq, request }: QueuedPost,
) {
    let context = context.clone();
    tasks.spawn(async move { handle_post(&context, seq, request).await });
}

/// The server compares (window, write) per route and skips a write older than one it applied.
fn write_header(context: &PostContext, seq: u64) -> String {
    format!("{}-{seq}", context.window)
}

async fn handle_post(context: &PostContext, seq: u64, request: PostRequest) -> PostResult {
    match request {
        PostRequest::SaveSettings { id, patch } => {
            let body = match serde_json::to_vec(&patch) {
                Ok(body) => body,
                Err(_) => {
                    send_event(
                        context,
                        ClientEvent::SettingFailed {
                            id,
                            message: "Could not save the setting.".to_string(),
                        },
                    );
                    return PostResult::Continue;
                }
            };
            let url = format!("{}/settings", context.base_url);
            let outcome = post_json(
                &context.client,
                &url,
                &context.cookie_header,
                &context.base_url,
                Some(write_header(context, seq)),
                body,
                context.request_timeout,
            )
            .await;
            match outcome {
                PostOutcome::Gone => PostResult::Close,
                PostOutcome::Unreachable => {
                    send_event(
                        context,
                        ClientEvent::SettingFailed {
                            id,
                            message: "Could not reach Harness Hub.".to_string(),
                        },
                    );
                    PostResult::Continue
                }
                PostOutcome::Response(response) => {
                    let status = response.status();
                    if status == reqwest::StatusCode::OK {
                        let (rev, settings) = read_settings_answer(response).await;
                        send_event(context, ClientEvent::SettingSaved { id, rev, settings });
                    } else {
                        let status_code = status.as_u16();
                        let bytes = read_start(response, MAX_ERROR_BODY_BYTES).await;
                        let message = setting_failure_message(status_code, &bytes);
                        send_event(context, ClientEvent::SettingFailed { id, message });
                    }
                    PostResult::Continue
                }
            }
        }
        PostRequest::Clear(which) => {
            let url = format!("{}/clear", context.base_url);
            let Ok(body) = serde_json::to_vec(&which) else {
                return PostResult::Continue;
            };
            let outcome = post_json(
                &context.client,
                &url,
                &context.cookie_header,
                &context.base_url,
                None,
                body,
                context.request_timeout,
            )
            .await;
            match outcome {
                PostOutcome::Gone => PostResult::Close,
                PostOutcome::Unreachable => {
                    let message =
                        "Could not clear the finished helpers. Harness Hub did not answer.";
                    send_event(context, ClientEvent::ClearFailed(message.to_string()));
                    PostResult::Continue
                }
                PostOutcome::Response(response) => {
                    let status = response.status();
                    if !status.is_success() {
                        let message = format!(
                            "Could not clear the finished helpers: HTTP {}.",
                            status.as_u16()
                        );
                        send_event(context, ClientEvent::ClearFailed(message));
                    }
                    PostResult::Continue
                }
            }
        }
        PostRequest::ReportBounds(bounds) => {
            let url = format!("{}/window", context.base_url);
            let Ok(body) = serde_json::to_vec(&WindowPayload { bounds }) else {
                return PostResult::Continue;
            };
            let outcome = post_json(
                &context.client,
                &url,
                &context.cookie_header,
                &context.base_url,
                Some(write_header(context, seq)),
                body,
                context.request_timeout,
            )
            .await;
            if let PostOutcome::Gone = outcome {
                PostResult::Close
            } else {
                PostResult::Continue
            }
        }
    }
}

/// Reports one post result. If the window is gone, tells `run_client` once and keeps draining
/// the queue so a save that was already queued still reaches the server while the client finishes.
fn send_event(context: &PostContext, event: ClientEvent) {
    if !context.events_alive.load(Ordering::SeqCst) {
        return;
    }
    if !context.sink.send(event) && context.events_alive.swap(false, Ordering::SeqCst) {
        let _ = context.control.send(Control::Stop);
    }
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    cookie_header: &str,
    origin: &str,
    write: Option<String>,
    body: Vec<u8>,
    timeout: Duration,
) -> PostOutcome {
    let mut request = client
        .post(url)
        .header(reqwest::header::COOKIE, cookie_header)
        .header(reqwest::header::ORIGIN, origin)
        .header(reqwest::header::CONTENT_TYPE, "application/json");
    if let Some(write) = write {
        request = request.header("X-Hub-Write", write);
    }
    let response = request.body(body).timeout(timeout).send().await;
    match response {
        Ok(response) if response.status() == reqwest::StatusCode::GONE => PostOutcome::Gone,
        Ok(response) => PostOutcome::Response(response),
        Err(_) => PostOutcome::Unreachable,
    }
}

/// The HTTP method and path for one page request, matching `src/harness-hub/server.js`.
fn request_route(request: Request) -> (&'static str, &'static str) {
    match request {
        Request::Models(false) => ("GET", "/models"),
        Request::Models(true) => ("GET", "/models?refresh=1"),
        Request::Pipeline => ("GET", "/pipeline"),
        Request::Plugins(false) => ("GET", "/plugins"),
        Request::Plugins(true) => ("GET", "/plugins?refresh=1"),
        Request::Skills => ("GET", "/skills"),
        Request::Tools => ("GET", "/tools"),
        Request::Indexes => ("GET", "/indexes"),
        Request::IndexMap(_) => ("GET", "/indexes/map"),
        Request::Rea { refresh: false } => ("GET", "/rea"),
        Request::Rea { refresh: true } => ("GET", "/rea?refresh=1"),
        Request::ReaAction { .. } => ("POST", "/rea/action"),
        Request::ReaIdentify { .. } => ("POST", "/rea/identify"),
        Request::CheckUpdate => ("GET", "/update?refresh=1"),
        Request::Update => ("POST", "/update"),
        Request::Restart => ("POST", "/restart"),
        Request::Changelog => ("GET", "/changelog"),
        Request::Manager => ("POST", "/manager"),
        Request::ClientUpdate(_) => ("POST", "/client-update"),
    }
}

/// The connection details shared by every page request task.
#[derive(Clone)]
struct RequestClient {
    client: reqwest::Client,
    base_url: String,
    cookie_header: String,
    timeouts: RequestTimeouts,
    max_response_bytes: usize,
}

/// Per-route deadlines, so a slow server action is not cut off by the short page timeout.
#[derive(Debug, Clone, Copy)]
struct RequestTimeouts {
    default: Duration,
    action: Duration,
    update: Duration,
}

impl RequestTimeouts {
    fn for_request(self, request: Request) -> Duration {
        match request {
            Request::Update => self.update,
            Request::ClientUpdate(_) => self.update,
            Request::ReaAction { .. } => REA_ACTION_TIMEOUT,
            Request::IndexMap(_) => INDEX_MAP_REQUEST_TIMEOUT,
            Request::Models(_)
            | Request::Plugins(_)
            | Request::CheckUpdate
            | Request::Restart
            | Request::Manager
            | Request::Rea { .. }
            | Request::ReaIdentify { .. } => self.action,
            Request::Pipeline
            | Request::Changelog
            | Request::Skills
            | Request::Tools
            | Request::Indexes => self.default,
        }
    }
}

/// Runs page requests in a small bounded pool, on their own tasks, so a slow answer never holds
/// up the stream, settings saves or another page request. A restart or update waits for earlier
/// page writes before it enters the pool, so GETs and later writes keep flowing meanwhile.
async fn request_worker(
    context: RequestClient,
    mut queue: tokio::sync::mpsc::Receiver<QueuedRequest>,
    sink: EventSink,
    control: UnboundedSender<Control>,
    mut writes: watch::Receiver<WriteProgress>,
) {
    let mut tasks = tokio::task::JoinSet::new();
    let mut waiting: Vec<QueuedRequest> = Vec::new();
    let mut queue_open = true;
    loop {
        let stopped = matches!(*writes.borrow(), WriteProgress::Stopped);
        if stopped {
            waiting.clear();
        }
        let mut index = 0;
        while tasks.len() < MAX_IN_FLIGHT_REQUESTS && index < waiting.len() {
            if writes_ready(&writes, waiting[index].after_write) {
                let queued = waiting.remove(index);
                spawn_queued_request(&mut tasks, &context, queued.work, &sink, &control);
            } else {
                index += 1;
            }
        }
        if !queue_open && waiting.is_empty() && tasks.is_empty() {
            break;
        }
        // A write can finish after the scan above. Always listen while waiting so
        // that a completion between the scan and select cannot strand a restart.
        let has_pending_barrier = !waiting.is_empty();
        tokio::select! {
            request = queue.recv(), if queue_open
                && tasks.len() < MAX_IN_FLIGHT_REQUESTS
                && waiting.len() < MAX_WAITING_REQUESTS =>
            {
                match request {
                    Some(queued) => {
                        if queued.after_write == 0 {
                            spawn_queued_request(
                                &mut tasks,
                                &context,
                                queued.work,
                                &sink,
                                &control,
                            );
                        } else if !stopped {
                            waiting.push(queued);
                        }
                    }
                    None => queue_open = false,
                }
            }
            changed = writes.changed(), if has_pending_barrier => {
                if changed.is_err() {
                    // No task can report write progress any more, so waiting would spin.
                    waiting.clear();
                }
            }
            joined = tasks.join_next(), if !tasks.is_empty() => {
                // A request reports its own failures through the event sink. A panicked task
                // must not stop the others.
                let _ = joined;
            }
        }
    }
}

fn writes_ready(writes: &watch::Receiver<WriteProgress>, after_write: u64) -> bool {
    if after_write == 0 {
        return true;
    }
    matches!(*writes.borrow(), WriteProgress::Handled(handled) if handled >= after_write)
}

fn spawn_queued_request(
    tasks: &mut tokio::task::JoinSet<()>,
    context: &RequestClient,
    work: Work,
    sink: &EventSink,
    control: &UnboundedSender<Control>,
) {
    tasks.spawn(run_request(
        context.clone(),
        work,
        sink.clone(),
        control.clone(),
    ));
}

enum RequestOutcome {
    Value(serde_json::Value),
    Error(String),
    Gone,
}

async fn run_request(
    context: RequestClient,
    work: Work,
    sink: EventSink,
    control: UnboundedSender<Control>,
) {
    let outcome = fetch_request(&context, &work).await;
    match outcome {
        RequestOutcome::Value(value) => {
            send_response_event(&sink, &control, work.answered(Ok(value)));
        }
        RequestOutcome::Error(message) => {
            send_response_event(&sink, &control, work.answered(Err(message)));
        }
        RequestOutcome::Gone => {
            let _ = control.send(Control::Close);
        }
    }
}

fn send_response_event(sink: &EventSink, control: &UnboundedSender<Control>, event: ClientEvent) {
    if !sink.send(event) {
        let _ = control.send(Control::Stop);
    }
}

/// The method, address and body of one request.
fn http_call(base_url: &str, work: &Work) -> Option<(&'static str, reqwest::Url, Vec<u8>)> {
    let page = |path: &str| reqwest::Url::parse(&format!("{base_url}{path}")).ok();
    match work {
        Work::Page(request) => {
            let (method, path) = request_route(request.clone());
            if let Request::IndexMap(id) = request {
                let mut url = page(path)?;
                url.query_pairs_mut().append_pair("id", id.as_str());
                return Some((method, url, b"{}".to_vec()));
            }
            let body = match request {
                Request::ClientUpdate(app) => serde_json::json!({ "id": app }).to_string(),
                Request::ReaAction { body } => body.to_string(),
                Request::ReaIdentify { file_path } => {
                    serde_json::json!({ "filePath": file_path }).to_string()
                }
                _ => "{}".to_owned(),
            };
            Some((method, page(path)?, body.into_bytes()))
        }
        Work::Skill { call, .. } => match call {
            SkillCall::Read(key) => {
                let mut url = page("/skills/text")?;
                url.query_pairs_mut().append_pair("key", key);
                Some(("GET", url, Vec::new()))
            }
            SkillCall::Save(body) => {
                Some(("POST", page("/skills/save")?, body.to_string().into_bytes()))
            }
            SkillCall::Remove(body) => Some((
                "POST",
                page("/skills/remove")?,
                body.to_string().into_bytes(),
            )),
        },
    }
}

async fn fetch_request(context: &RequestClient, work: &Work) -> RequestOutcome {
    let Some((method, url, body)) = http_call(&context.base_url, work) else {
        return RequestOutcome::Error(REQUEST_INVALID_MESSAGE.to_string());
    };
    let builder = if method == "POST" {
        context
            .client
            .post(url)
            .header(reqwest::header::COOKIE, &context.cookie_header)
            .header(reqwest::header::ORIGIN, &context.base_url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
    } else {
        context
            .client
            .get(url)
            .header(reqwest::header::COOKIE, &context.cookie_header)
    };
    let timeout = match work {
        Work::Page(request) => context.timeouts.for_request(request.clone()),
        Work::Skill { .. } => context.timeouts.default,
    };
    let response = match builder.timeout(timeout).send().await {
        Ok(response) => response,
        Err(error) if error.is_timeout() => {
            return RequestOutcome::Error(REQUEST_TIMEOUT_MESSAGE.to_string());
        }
        Err(_) => return RequestOutcome::Error(REQUEST_UNREACHABLE_MESSAGE.to_string()),
    };
    let status = response.status();
    if status == reqwest::StatusCode::GONE {
        return RequestOutcome::Gone;
    }
    if !status.is_success() {
        let body = read_start(response, MAX_ERROR_BODY_BYTES).await;
        let status = status.as_u16();
        return RequestOutcome::Error(match work {
            Work::Page(request) => request_failure_message(request.clone(), status, &body),
            Work::Skill { .. } => failure_message(status, &body),
        });
    }
    let body = match read_bounded(response, context.max_response_bytes).await {
        BodyRead::Body(body) => body,
        BodyRead::TooLarge => {
            return RequestOutcome::Error(REQUEST_TOO_LARGE_MESSAGE.to_string());
        }
        BodyRead::Failed(error) if error.is_timeout() => {
            return RequestOutcome::Error(REQUEST_TIMEOUT_MESSAGE.to_string());
        }
        BodyRead::Failed(_) => {
            return RequestOutcome::Error(REQUEST_UNREACHABLE_MESSAGE.to_string());
        }
    };
    let value = match serde_json::from_slice::<serde_json::Value>(&body) {
        Ok(value) => value,
        Err(_) => return RequestOutcome::Error(REQUEST_INVALID_MESSAGE.to_string()),
    };
    let failure = match work {
        Work::Page(request) => ok_failure(request.clone(), &value),
        Work::Skill { .. } => None,
    };
    failure.map_or(RequestOutcome::Value(value), RequestOutcome::Error)
}

/// `POST /update`, `POST /restart` and `POST /client-update` can answer 200 with `{ "ok": false }`;
/// treat that as an error like the page does. On success the raw JSON is kept so the page can read
/// `restarting` or `message`.
fn ok_failure(request: Request, value: &serde_json::Value) -> Option<String> {
    if !matches!(
        request,
        Request::Update | Request::Restart | Request::ClientUpdate(_)
    ) {
        return None;
    }
    if value.get("ok").and_then(serde_json::Value::as_bool) != Some(false) {
        return None;
    }
    let message = json_message(value, "error")
        .or_else(|| {
            if matches!(request, Request::Update | Request::ClientUpdate(_)) {
                json_message(value, "message")
            } else {
                None
            }
        })
        .unwrap_or_else(|| match request {
            Request::Update => "Update failed.".to_string(),
            Request::ClientUpdate(_) => "The update failed.".to_string(),
            _ => "Could not restart Harness Hub.".to_string(),
        });
    Some(message)
}

fn request_failure_message(request: Request, status_code: u16, body: &[u8]) -> String {
    if matches!(request, Request::Update | Request::ClientUpdate(_))
        && let Ok(value) = serde_json::from_slice::<serde_json::Value>(body)
        && json_message(&value, "error").is_none()
        && let Some(text) = json_message(&value, "message")
    {
        return text;
    }
    failure_message(status_code, body)
}

fn failure_message(status_code: u16, body: &[u8]) -> String {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|value| json_message(&value, "error"))
        .unwrap_or_else(|| format!("Harness Hub answered HTTP {status_code}."))
}

/// A non-empty string field from a JSON answer, cut to a length that fits in a notice.
fn json_message(value: &serde_json::Value, key: &str) -> Option<String> {
    let text = value.get(key).and_then(serde_json::Value::as_str)?;
    if text.is_empty() {
        return None;
    }
    Some(text.chars().take(200).collect())
}

enum BodyRead {
    Body(Vec<u8>),
    TooLarge,
    Failed(reqwest::Error),
}

/// Reads a successful answer up to `limit` bytes; anything past it is refused, never truncated.
async fn read_bounded(mut response: reqwest::Response, limit: usize) -> BodyRead {
    if let Some(length) = response.content_length()
        && length > limit as u64
    {
        return BodyRead::TooLarge;
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if chunk.is_empty() {
                    continue;
                }
                let Some(room) = limit.checked_sub(body.len()) else {
                    return BodyRead::TooLarge;
                };
                if chunk.len() > room {
                    return BodyRead::TooLarge;
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => return BodyRead::Body(body),
            Err(error) => return BodyRead::Failed(error),
        }
    }
}

/// At most `limit` bytes from the start of an answer, so a huge one cannot fill the memory.
async fn read_start(mut response: reqwest::Response, limit: usize) -> Vec<u8> {
    let mut body = Vec::new();
    while body.len() < limit
        && let Ok(Some(chunk)) = response.chunk().await
    {
        let room = limit - body.len();
        body.extend_from_slice(chunk.get(..room).unwrap_or(&chunk));
    }
    body
}

fn setting_failure_message(status_code: u16, body: &[u8]) -> String {
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(body)
        && let Some(text) = value.get("error").and_then(serde_json::Value::as_str)
        && !text.is_empty()
    {
        return text.chars().take(200).collect();
    }
    format!("Could not save the setting (HTTP {status_code}).")
}

/// Reads the `settingsRev` and `settings` from a successful `POST /settings` answer, if it has them.
async fn read_settings_answer(
    response: reqwest::Response,
) -> (Option<u64>, Option<serde_json::Value>) {
    let bytes = match read_bounded(response, MAX_RESPONSE_BYTES).await {
        BodyRead::Body(bytes) => bytes,
        BodyRead::TooLarge | BodyRead::Failed(_) => return (None, None),
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return (None, None);
    };
    let rev = value.get("settingsRev").and_then(serde_json::Value::as_u64);
    let settings = value
        .get("settings")
        .filter(|settings| settings.is_object())
        .cloned();
    (rev, settings)
}

/// Walks the retry schedule and stays on its last entry.
#[derive(Debug, Clone)]
struct Backoff {
    delays_ms: Vec<u64>,
    index: usize,
}

impl Backoff {
    fn new(delays_ms: Vec<u64>) -> Self {
        Self {
            delays_ms,
            index: 0,
        }
    }

    fn next_ms(&mut self) -> u64 {
        let Some(last) = self.delays_ms.len().checked_sub(1) else {
            return 0;
        };
        let index = self.index.min(last);
        let delay = self.delays_ms.get(index).copied().unwrap_or(0);
        self.index = index.saturating_add(1).min(last);
        delay
    }

    fn reset(&mut self) {
        self.index = 0;
    }
}

async fn wait_after_drop(
    backoff: &mut Backoff,
    commands: &mut UnboundedReceiver<ClientCommand>,
    control: &mut UnboundedReceiver<Control>,
    post_tx: &PostSender,
    request_tx: &tokio::sync::mpsc::Sender<QueuedRequest>,
    sink: &EventSink,
) -> Option<ClientEnd> {
    let delay = backoff.next_ms();
    if !sink.send(ClientEvent::Disconnected { retry_in_ms: delay }) {
        return Some(ClientEnd::finish(CLOSED_CHANNEL_LIMIT));
    }
    wait_retry(delay, commands, control, post_tx, request_tx, sink).await
}

async fn wait_retry(
    delay_ms: u64,
    commands: &mut UnboundedReceiver<ClientCommand>,
    control: &mut UnboundedReceiver<Control>,
    post_tx: &PostSender,
    request_tx: &tokio::sync::mpsc::Sender<QueuedRequest>,
    sink: &EventSink,
) -> Option<ClientEnd> {
    let wait = tokio::time::sleep(Duration::from_millis(delay_ms));
    tokio::pin!(wait);
    loop {
        tokio::select! {
            _ = &mut wait => return None,
            command = commands.recv() => {
                match command {
                    Some(ClientCommand::Reconnect) => return None,
                    Some(command) => {
                        if let Some(end) =
                            handle_command(command, post_tx, request_tx, control, sink).stop()
                        {
                            return Some(end);
                        }
                    }
                    None => return Some(ClientEnd::finish(CLOSED_CHANNEL_LIMIT)),
                }
            }
            control = control.recv() => {
                return Some(match control {
                    Some(Control::Close) => ClientEnd::Close,
                    Some(Control::Stop) | None => ClientEnd::finish(CLOSED_CHANNEL_LIMIT),
                });
            }
        }
    }
}

async fn read_stream(
    mut response: reqwest::Response,
    commands: &mut UnboundedReceiver<ClientCommand>,
    control: &mut UnboundedReceiver<Control>,
    post_tx: &PostSender,
    request_tx: &tokio::sync::mpsc::Sender<QueuedRequest>,
    sink: &EventSink,
    config: &ClientConfig,
) -> StreamEnd {
    let mut splitter = LineSplitter::new();
    let mut lines = Vec::new();
    let idle = tokio::time::sleep(config.idle_timeout);
    tokio::pin!(idle);
    loop {
        let chunk = tokio::select! {
            _ = &mut idle => return StreamEnd::Dropped,
            command = commands.recv() => {
                match command {
                    Some(ClientCommand::Reconnect) => return StreamEnd::Reconnect,
                    Some(command) => {
                        if let Some(end) =
                            handle_command(command, post_tx, request_tx, control, sink).stop()
                        {
                            return match end {
                                ClientEnd::Close => StreamEnd::Close,
                                ClientEnd::Finish { deadline } => StreamEnd::Stop { deadline },
                            };
                        }
                    }
                    None => {
                        return StreamEnd::Stop {
                            deadline: tokio::time::Instant::now() + CLOSED_CHANNEL_LIMIT,
                        };
                    }
                }
                continue;
            }
            control = control.recv() => {
                return match control {
                    Some(Control::Close) => StreamEnd::Close,
                    Some(Control::Stop) | None => StreamEnd::Stop {
                        deadline: tokio::time::Instant::now() + CLOSED_CHANNEL_LIMIT,
                    },
                };
            }
            result = response.chunk() => result,
        };
        match chunk {
            Ok(Some(bytes)) => {
                if bytes.is_empty() {
                    continue;
                }
                idle.as_mut()
                    .reset(tokio::time::Instant::now() + config.idle_timeout);
                lines.clear();
                if !splitter.push(&bytes, &mut lines) {
                    return StreamEnd::Dropped;
                }
                for line in &lines {
                    match handle_stream_line(line, sink) {
                        LineEnd::Continue => {}
                        LineEnd::Close => return StreamEnd::Close,
                        LineEnd::Stop => {
                            return StreamEnd::Stop {
                                deadline: tokio::time::Instant::now() + CLOSED_CHANNEL_LIMIT,
                            };
                        }
                    }
                }
            }
            Ok(None) => {
                if let Some(line) = splitter.finish() {
                    match handle_stream_line(&line, sink) {
                        LineEnd::Continue => {}
                        LineEnd::Close => return StreamEnd::Close,
                        LineEnd::Stop => {
                            return StreamEnd::Stop {
                                deadline: tokio::time::Instant::now() + CLOSED_CHANNEL_LIMIT,
                            };
                        }
                    }
                }
                return StreamEnd::Dropped;
            }
            Err(_) => return StreamEnd::Dropped,
        }
    }
}

fn handle_stream_line(line: &[u8], sink: &EventSink) -> LineEnd {
    let Ok(text) = std::str::from_utf8(line) else {
        return LineEnd::Continue;
    };
    let Some(message) = StreamMessage::parse_line(text, now_ms()) else {
        return LineEnd::Continue;
    };
    if message == StreamMessage::Close {
        return LineEnd::Close;
    }
    if sink.send(ClientEvent::Message(Box::new(message))) {
        LineEnd::Continue
    } else {
        LineEnd::Stop
    }
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Splits stream bytes on `\n` without losing characters that straddle chunk borders.
struct LineSplitter {
    buffer: Vec<u8>,
    max_line_bytes: usize,
}

impl LineSplitter {
    fn new() -> Self {
        Self {
            buffer: Vec::new(),
            max_line_bytes: MAX_LINE_BYTES,
        }
    }

    #[cfg(test)]
    fn with_limit(max_line_bytes: usize) -> Self {
        Self {
            buffer: Vec::new(),
            max_line_bytes,
        }
    }

    /// Adds one chunk. Complete lines go into `lines`; false means one line grew past the limit.
    fn push(&mut self, chunk: &[u8], lines: &mut Vec<Vec<u8>>) -> bool {
        let mut rest = chunk;
        while !rest.is_empty() {
            match rest.iter().position(|&byte| byte == b'\n') {
                Some(at) => {
                    let (part, after) = rest.split_at(at);
                    if !self.append(part) {
                        return false;
                    }
                    lines.push(std::mem::take(&mut self.buffer));
                    match after.strip_prefix(b"\n") {
                        Some(tail) => rest = tail,
                        None => return true,
                    }
                }
                None => return self.append(rest),
            }
        }
        true
    }

    /// The unterminated line left when the stream ends cleanly.
    fn finish(&mut self) -> Option<Vec<u8>> {
        if self.buffer.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.buffer))
        }
    }

    fn append(&mut self, part: &[u8]) -> bool {
        let Some(total) = self.buffer.len().checked_add(part.len()) else {
            return false;
        };
        if total > self.max_line_bytes {
            return false;
        }
        self.buffer.extend_from_slice(part);
        true
    }
}

#[cfg(test)]
mod tests;
