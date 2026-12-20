//! Talks to `src/harness-hub/server.js` on 127.0.0.1 from a thread of its own.

use hub_protocol::StreamMessage;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};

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
/// Every request except the long stream must finish within this time.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// A closing window waits at most this long for already queued POST requests to finish.
const FINISH_TIMEOUT: Duration = Duration::from_millis(800);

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

/// `Math.round` in `browser.js` rounds halves toward positive infinity, which Rust's `round` does not.
fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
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
    },
    SettingFailed {
        id: u64,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClientCommand {
    /// `patch` is a partial settings object. `id` comes back in the answer.
    SaveSettings {
        id: u64,
        patch: serde_json::Value,
    },
    ClearFinished,
    ReportBounds(WindowBounds),
    Shutdown,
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
        let _ = self.commands.send(ClientCommand::Shutdown);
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

#[derive(Debug, Clone)]
struct ClientConfig {
    retry_delays_ms: Vec<u64>,
    idle_timeout: Duration,
    connect_timeout: Duration,
    request_timeout: Duration,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            retry_delays_ms: RETRY_DELAYS_MS.to_vec(),
            idle_timeout: IDLE_TIMEOUT,
            connect_timeout: CONNECT_TIMEOUT,
            request_timeout: REQUEST_TIMEOUT,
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
    Opened(String),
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
    Finish,
}

enum CommandOutcome {
    /// The command was queued for the POST worker.
    Continue,
    /// The window asked to stop.
    Shutdown,
    /// The POST worker had already stopped; `close` is true when it saw HTTP 410.
    WorkerGone { close: bool },
}

impl CommandOutcome {
    /// Why the session ends after this command, or `None` when it keeps running.
    fn stop(self) -> Option<ClientEnd> {
        match self {
            Self::Continue => None,
            Self::Shutdown => Some(ClientEnd::Finish),
            Self::WorkerGone { close: true } => Some(ClientEnd::Close),
            Self::WorkerGone { close: false } => Some(ClientEnd::Finish),
        }
    }
}

enum PostRequest {
    SaveSettings { id: u64, patch: serde_json::Value },
    ClearFinished,
    ReportBounds(WindowBounds),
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
    Stop,
    /// The stream ended or broke and should be retried.
    Dropped,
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
    let opened = loop {
        tokio::select! {
            result = &mut open => break result,
            command = commands.recv() => {
                match command {
                    Some(ClientCommand::Shutdown) | None if pending.is_empty() => return,
                    Some(ClientCommand::Shutdown) | None => {
                        // The window closes before it was connected. What was chosen is still sent,
                        // and `Shutdown` after it ends the session.
                        pending.push(ClientCommand::Shutdown);
                        match tokio::time::timeout(FINISH_TIMEOUT, &mut open).await {
                            Ok(result) => break result,
                            Err(_) => return,
                        }
                    }
                    Some(other) => pending.push(other),
                }
            }
        }
    };
    let cookie = match opened {
        OpenResult::Opened(cookie) => cookie,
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
    let (post_tx, post_rx) = tokio::sync::mpsc::unbounded_channel::<PostRequest>();
    let (control_tx, mut control_rx) = tokio::sync::mpsc::unbounded_channel::<Control>();
    let post_handle = tokio::spawn(post_worker(
        client.clone(),
        base_url.clone(),
        cookie_header.clone(),
        post_rx,
        sink.clone(),
        control_tx,
        config.request_timeout,
    ));

    let end = 'session: {
        for command in pending {
            if let Some(end) = handle_command(command, &post_tx, &mut control_rx).stop() {
                break 'session end;
            }
        }

        let stream_url = format!("{base_url}/stream");
        let mut backoff = Backoff::new(config.retry_delays_ms.clone());
        loop {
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
                            Some(command) => {
                                if let Some(end) =
                                    handle_command(command, &post_tx, &mut control_rx).stop()
                                {
                                    break 'session end;
                                }
                            }
                            None => break 'session ClientEnd::Finish,
                        }
                    }
                    control = control_rx.recv() => {
                        match control {
                            Some(Control::Close) => break 'session ClientEnd::Close,
                            Some(Control::Stop) | None => break 'session ClientEnd::Finish,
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
                    &sink,
                )
                .await
                {
                    break 'session end;
                }
                continue;
            }
            if !sink.send(ClientEvent::Connected) {
                break 'session ClientEnd::Finish;
            }
            backoff.reset();
            match read_stream(
                response,
                &mut commands,
                &mut control_rx,
                &post_tx,
                &sink,
                &config,
            )
            .await
            {
                StreamEnd::Close => break 'session ClientEnd::Close,
                StreamEnd::Stop => break 'session ClientEnd::Finish,
                StreamEnd::Dropped => {
                    if let Some(end) = wait_after_drop(
                        &mut backoff,
                        &mut commands,
                        &mut control_rx,
                        &post_tx,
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
            let _ = sink.send(ClientEvent::Close);
        }
        ClientEnd::Finish => {
            drop(post_tx);
            let _ = tokio::time::timeout(FINISH_TIMEOUT, post_handle).await;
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
    match view_cookie(response.headers()) {
        Some(cookie) => OpenResult::Opened(cookie),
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
    post_tx: &UnboundedSender<PostRequest>,
    control: &mut UnboundedReceiver<Control>,
) -> CommandOutcome {
    let request = match command {
        ClientCommand::Shutdown => return CommandOutcome::Shutdown,
        ClientCommand::SaveSettings { id, patch } => PostRequest::SaveSettings { id, patch },
        ClientCommand::ClearFinished => PostRequest::ClearFinished,
        ClientCommand::ReportBounds(bounds) => PostRequest::ReportBounds(bounds),
    };
    if post_tx.send(request).is_ok() {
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

/// One task owns every POST so saves reach the server in the order they were sent.
async fn post_worker(
    client: reqwest::Client,
    base_url: String,
    cookie_header: String,
    mut queue: UnboundedReceiver<PostRequest>,
    sink: EventSink,
    control: UnboundedSender<Control>,
    request_timeout: Duration,
) {
    let mut events_alive = true;
    while let Some(request) = queue.recv().await {
        match request {
            PostRequest::SaveSettings { id, patch } => {
                let body = match serde_json::to_vec(&patch) {
                    Ok(body) => body,
                    Err(_) => {
                        send_setting_event(
                            &sink,
                            &control,
                            &mut events_alive,
                            ClientEvent::SettingFailed {
                                id,
                                message: "Could not save the setting.".to_string(),
                            },
                        );
                        continue;
                    }
                };
                let url = format!("{base_url}/settings");
                let outcome = post_json(
                    &client,
                    &url,
                    &cookie_header,
                    &base_url,
                    body,
                    request_timeout,
                )
                .await;
                match outcome {
                    PostOutcome::Gone => {
                        let _ = control.send(Control::Close);
                        return;
                    }
                    PostOutcome::Unreachable => {
                        send_setting_event(
                            &sink,
                            &control,
                            &mut events_alive,
                            ClientEvent::SettingFailed {
                                id,
                                message: "Could not reach Harness Hub.".to_string(),
                            },
                        );
                    }
                    PostOutcome::Response(response) => {
                        let status = response.status();
                        if status == reqwest::StatusCode::OK {
                            send_setting_event(
                                &sink,
                                &control,
                                &mut events_alive,
                                ClientEvent::SettingSaved { id },
                            );
                        } else {
                            let status_code = status.as_u16();
                            let bytes = read_start(response, MAX_ERROR_BODY_BYTES).await;
                            let message = setting_failure_message(status_code, &bytes);
                            send_setting_event(
                                &sink,
                                &control,
                                &mut events_alive,
                                ClientEvent::SettingFailed { id, message },
                            );
                        }
                    }
                }
            }
            PostRequest::ClearFinished => {
                let url = format!("{base_url}/clear");
                let outcome = post_json(
                    &client,
                    &url,
                    &cookie_header,
                    &base_url,
                    b"{}".to_vec(),
                    request_timeout,
                )
                .await;
                if let PostOutcome::Gone = outcome {
                    let _ = control.send(Control::Close);
                    return;
                }
            }
            PostRequest::ReportBounds(bounds) => {
                let url = format!("{base_url}/window");
                let Ok(body) = serde_json::to_vec(&WindowPayload { bounds }) else {
                    continue;
                };
                let outcome = post_json(
                    &client,
                    &url,
                    &cookie_header,
                    &base_url,
                    body,
                    request_timeout,
                )
                .await;
                if let PostOutcome::Gone = outcome {
                    let _ = control.send(Control::Close);
                    return;
                }
            }
        }
    }
}

/// Reports one setting result. If the window is gone, tells `run_client` once and keeps draining
/// the queue so a save that was already queued still reaches the server while the client finishes.
fn send_setting_event(
    sink: &EventSink,
    control: &UnboundedSender<Control>,
    events_alive: &mut bool,
    event: ClientEvent,
) {
    if !*events_alive {
        return;
    }
    if !sink.send(event) {
        *events_alive = false;
        let _ = control.send(Control::Stop);
    }
}

async fn post_json(
    client: &reqwest::Client,
    url: &str,
    cookie_header: &str,
    origin: &str,
    body: Vec<u8>,
    timeout: Duration,
) -> PostOutcome {
    let response = client
        .post(url)
        .header(reqwest::header::COOKIE, cookie_header)
        .header(reqwest::header::ORIGIN, origin)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .timeout(timeout)
        .send()
        .await;
    match response {
        Ok(response) if response.status() == reqwest::StatusCode::GONE => PostOutcome::Gone,
        Ok(response) => PostOutcome::Response(response),
        Err(_) => PostOutcome::Unreachable,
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
    post_tx: &UnboundedSender<PostRequest>,
    sink: &EventSink,
) -> Option<ClientEnd> {
    let delay = backoff.next_ms();
    if !sink.send(ClientEvent::Disconnected { retry_in_ms: delay }) {
        return Some(ClientEnd::Finish);
    }
    wait_retry(delay, commands, control, post_tx).await
}

async fn wait_retry(
    delay_ms: u64,
    commands: &mut UnboundedReceiver<ClientCommand>,
    control: &mut UnboundedReceiver<Control>,
    post_tx: &UnboundedSender<PostRequest>,
) -> Option<ClientEnd> {
    let wait = tokio::time::sleep(Duration::from_millis(delay_ms));
    tokio::pin!(wait);
    loop {
        tokio::select! {
            _ = &mut wait => return None,
            command = commands.recv() => {
                match command {
                    Some(command) => {
                        if let Some(end) = handle_command(command, post_tx, control).stop() {
                            return Some(end);
                        }
                    }
                    None => return Some(ClientEnd::Finish),
                }
            }
            control = control.recv() => {
                return Some(match control {
                    Some(Control::Close) => ClientEnd::Close,
                    Some(Control::Stop) | None => ClientEnd::Finish,
                });
            }
        }
    }
}

async fn read_stream(
    mut response: reqwest::Response,
    commands: &mut UnboundedReceiver<ClientCommand>,
    control: &mut UnboundedReceiver<Control>,
    post_tx: &UnboundedSender<PostRequest>,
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
                    Some(command) => {
                        if let Some(end) = handle_command(command, post_tx, control).stop() {
                            return match end {
                                ClientEnd::Close => StreamEnd::Close,
                                ClientEnd::Finish => StreamEnd::Stop,
                            };
                        }
                    }
                    None => return StreamEnd::Stop,
                }
                continue;
            }
            control = control.recv() => {
                return match control {
                    Some(Control::Close) => StreamEnd::Close,
                    Some(Control::Stop) | None => StreamEnd::Stop,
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
                        LineEnd::Stop => return StreamEnd::Stop,
                    }
                }
            }
            Ok(None) => {
                if let Some(line) = splitter.finish() {
                    match handle_stream_line(&line, sink) {
                        LineEnd::Continue => {}
                        LineEnd::Close => return StreamEnd::Close,
                        LineEnd::Stop => return StreamEnd::Stop,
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
