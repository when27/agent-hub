//! One line of `GET /stream`, checked field by field like `applyMessage` in `page/model.js`.

use crate::settings::{is_role_control, trim_js};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashMap;

pub const MAX_PROCESSES: usize = 100;
const PROCESS_ID_MAX: usize = 200;
const PROCESS_HARNESS_MAX: usize = 64;
const PROCESS_NAME_MAX: usize = 120;
const PROCESS_DESCRIPTION_MAX: usize = 400;
const PROCESS_LINKS_MAX: usize = 30;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Reader,
    Planner,
    Implementor,
    Auditor,
    #[serde(rename = "test-writer")]
    TestWriter,
    Merger,
    Debloater,
}

impl Role {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "reader" => Some(Self::Reader),
            "planner" => Some(Self::Planner),
            "implementor" => Some(Self::Implementor),
            "auditor" => Some(Self::Auditor),
            "test-writer" => Some(Self::TestWriter),
            "merger" => Some(Self::Merger),
            "debloater" => Some(Self::Debloater),
            _ => None,
        }
    }
}

/// The state of one `processes` snapshot from the backend.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProcessState {
    #[default]
    Loading,
    Ready,
    Unavailable,
    Empty,
}

impl ProcessState {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "loading" => Some(Self::Loading),
            "ready" => Some(Self::Ready),
            "unavailable" => Some(Self::Unavailable),
            "empty" => Some(Self::Empty),
            _ => None,
        }
    }
}

/// Where a process was discovered. Only live hub evidence makes it MCP-native.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProcessSource {
    Mcp,
    Foreign,
    Unknown,
}

/// Reported activity of one process instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProcessStatus {
    Working,
    Idle,
    Unknown,
}

/// One AI process instance, normalized like `normalizeProcessEntry` in `page/model.js`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRecord {
    pub id: String,
    pub pid: Option<u64>,
    pub harness: String,
    pub name: String,
    pub source: ProcessSource,
    pub status: ProcessStatus,
    pub description: String,
    pub last_seen_at: Option<f64>,
    /// Keys of the chats this process runs, or ran while its app was open.
    pub chats: Vec<String>,
    /// Ids of the helper calls this process does.
    pub calls: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EndStatus {
    Done,
    Failed,
    Timeout,
    Cancelled,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Working,
    Idle,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Text,
    Thinking,
    Tool,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemState {
    Running,
    Done,
    Failed,
}

/// How far one review step of a chat's code changes got.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReviewState {
    Done,
    Missing,
    Skipped,
}

/// The audit and debloat steps a chat reported; at least one is present.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Review {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audit: Option<ReviewState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub debloat: Option<ReviewState>,
}

/// `normalizeSessionPayload`. Times are milliseconds since 1970.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub key: String,
    pub harness: String,
    pub title: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub folder: String,
    pub status: SessionStatus,
    pub turn: f64,
    pub turn_at: Option<f64>,
    pub prompt: Option<String>,
    pub started_at: f64,
    pub updated_at: f64,
    pub implicit: bool,
    pub review: Option<Review>,
}

/// `normalizeUpdateStatus`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub latest_tag: Option<String>,
    pub release_url: Option<String>,
    pub packaged: bool,
    pub checked_at: Option<f64>,
    pub message: String,
    pub warning: Option<String>,
}

/// Live progress reported while an Agent Hub update runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub stage: String,
    pub percent: Option<u8>,
}

/// The fields of `change.info` that were sent and valid. The outer `Option` means "not sent";
/// `Some(None)` means the server sent `null`, which clears the field.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct InfoPatch {
    pub caller: Option<String>,
    pub agent: Option<String>,
    pub title: Option<String>,
    pub folder: Option<String>,
    pub prompt: Option<String>,
    pub model: Option<Option<String>>,
    pub effort: Option<Option<String>>,
    pub parent: Option<Option<String>>,
    pub panel: Option<Option<String>>,
    pub session: Option<Option<String>>,
    pub role: Option<Option<Role>>,
    pub read_only: Option<bool>,
    pub started: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ItemOp {
    pub key: String,
    pub kind: Option<ItemKind>,
    pub text: Option<String>,
    pub append: bool,
    pub state: Option<ItemState>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EndRecord {
    pub status: EndStatus,
    pub at: f64,
    pub answer: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CallChange {
    pub id: String,
    pub reset: bool,
    pub info: Option<InfoPatch>,
    pub doing: Option<String>,
    pub items: Vec<ItemOp>,
    pub end: Option<EndRecord>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Hello {
    pub v: f64,
    pub version: String,
    pub platform: String,
    pub can_pin: bool,
    /// Raw on purpose: `HubSettings::merge` skips each invalid key on its own.
    pub settings: Value,
    /// Optional monotonic settings revision emitted by the server (`settingsRev`).
    pub settings_rev: Option<u64>,
    /// The outer `Option` is `None` when the message had no `update` field at all.
    pub update: Option<Option<UpdateStatus>>,
    /// Active update progress sent in `hello`, if an update is already running.
    pub update_progress: Option<UpdateProgress>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StreamMessage {
    Hello(Box<Hello>),
    /// `None` means the server does not know which harnesses are open.
    Harnesses(Option<Vec<String>>),
    Processes {
        state: ProcessState,
        processes: Vec<ProcessRecord>,
    },
    Session(Box<SessionRecord>),
    SessionGone(String),
    Change(Box<CallChange>),
    Drop(Vec<String>),
    Settings {
        settings: Value,
        rev: Option<u64>,
    },
    Update(Option<UpdateStatus>),
    UpdateProgress(Option<UpdateProgress>),
    /// What the last automatic update of the agent apps did, as one line.
    AgentApps(String),
    Ping,
    Synced,
    Focus,
    Close,
}

impl StreamMessage {
    /// `None` for anything `applyMessage` would ignore: not an object, an unknown type, or a known type
    /// without the fields it needs. `now_ms` fills in times the server left out.
    pub fn from_value(value: &Value, now_ms: f64) -> Option<Self> {
        let Value::Object(message) = value else {
            return None;
        };
        let kind = message.get("type").and_then(Value::as_str)?;
        match kind {
            "hello" => {
                let settings = message.get("settings").cloned().unwrap_or(Value::Null);
                let settings_rev = message.get("settingsRev").and_then(Value::as_u64);
                let update = message.get("update").map(normalize_update_status);
                let update_progress = message
                    .get("updateProgress")
                    .and_then(normalize_update_progress);
                Some(Self::Hello(Box::new(Hello {
                    v: finite_number(message.get("v")).unwrap_or(2.0),
                    version: string_or_empty(message.get("version")),
                    platform: string_or_empty(message.get("platform")),
                    can_pin: message.get("canPin").is_some_and(js_truthy),
                    settings,
                    settings_rev,
                    update,
                    update_progress,
                })))
            }
            "update" => Some(Self::Update(
                message.get("update").and_then(normalize_update_status),
            )),
            "updateProgress" => Some(Self::UpdateProgress(
                message.get("progress").and_then(normalize_update_progress),
            )),
            "agentApps" => Some(Self::AgentApps(string_or_empty(message.get("text")))),
            "harnesses" => match message.get("open") {
                Some(Value::Null) => Some(Self::Harnesses(None)),
                Some(Value::Array(items)) => {
                    let open: Vec<String> = items
                        .iter()
                        .filter_map(|item| match item {
                            Value::String(text) if !text.is_empty() => Some(text.clone()),
                            _ => None,
                        })
                        .collect();
                    Some(Self::Harnesses(Some(open)))
                }
                _ => None,
            },
            "processes" => {
                let state = message
                    .get("state")
                    .and_then(Value::as_str)
                    .and_then(ProcessState::parse)?;
                let Some(Value::Array(items)) = message.get("processes") else {
                    return None;
                };
                let processes = if matches!(state, ProcessState::Ready | ProcessState::Loading) {
                    normalize_process_list(items)
                } else {
                    Vec::new()
                };
                Some(Self::Processes { state, processes })
            }
            "session" => normalize_session_payload(message.get("session"), now_ms)
                .map(|session| Self::Session(Box::new(session))),
            "session-gone" => message
                .get("key")
                .and_then(Value::as_str)
                .filter(|key| !key.is_empty())
                .map(|key| Self::SessionGone(key.to_owned())),
            "change" => convert_change(message.get("change"), now_ms)
                .map(|change| Self::Change(Box::new(change))),
            "drop" => match message.get("ids") {
                Some(Value::Array(ids)) => {
                    let dropped: Vec<String> = ids
                        .iter()
                        .filter_map(|id| match id {
                            Value::String(text) => Some(text.clone()),
                            _ => None,
                        })
                        .collect();
                    Some(Self::Drop(dropped))
                }
                _ => None,
            },
            "settings" => Some(Self::Settings {
                settings: message.get("settings").cloned().unwrap_or(Value::Null),
                rev: message.get("settingsRev").and_then(Value::as_u64),
            }),
            "ping" => Some(Self::Ping),
            "synced" => Some(Self::Synced),
            "focus" => Some(Self::Focus),
            "close" => Some(Self::Close),
            // The server never sends `pipeline`; it is deliberately not a stream message.
            _ => None,
        }
    }

    /// Parse one NDJSON line. Blank and malformed lines give `None`.
    pub fn parse_line(line: &str, now_ms: f64) -> Option<Self> {
        let line = trim_js(line);
        if line.is_empty() {
            return None;
        }
        let value: Value = match serde_json::from_str(line) {
            Ok(value) => value,
            Err(_) => {
                let repaired = replace_lone_surrogate_escapes(line)?;
                serde_json::from_str(&repaired).ok()?
            }
        };
        Self::from_value(&value, now_ms)
    }
}

/// Replace each lone UTF-16 surrogate escape with `\ufffd` after the server split a pair.
/// Returns `None` when the line had no lone surrogate and needs no second parse.
fn replace_lone_surrogate_escapes(line: &str) -> Option<String> {
    const ESCAPE_LEN: usize = 6;
    let mut repaired: Option<String> = None;
    let mut copied = 0;
    let mut index = 0;

    while let Some(ch) = line.get(index..).and_then(|rest| rest.chars().next()) {
        if ch != '\\' {
            index += ch.len_utf8();
            continue;
        }
        let Some(unit) = parse_u_escape(line, index) else {
            // Skip an escaped character too, so `\\ud83d` stays plain text and a broken
            // escape such as a trailing `\u12` is left alone.
            index += 1;
            if let Some(next) = line.get(index..).and_then(|rest| rest.chars().next()) {
                index += next.len_utf8();
            }
            continue;
        };
        if is_high_surrogate(unit) {
            let next = index
                .checked_add(ESCAPE_LEN)
                .and_then(|at| parse_u_escape(line, at));
            if next.is_some_and(is_low_surrogate) {
                index += ESCAPE_LEN * 2;
                continue;
            }
        } else if !is_low_surrogate(unit) {
            index += ESCAPE_LEN;
            continue;
        }
        let output = repaired.get_or_insert_with(|| String::with_capacity(line.len()));
        output.push_str(line.get(copied..index)?);
        output.push_str("\\ufffd");
        copied = index.checked_add(ESCAPE_LEN)?;
        index = copied;
    }
    let mut output = repaired?;
    output.push_str(line.get(copied..)?);
    Some(output)
}

/// Read one JSON `\uXXXX` escape at `start`, returning its UTF-16 code unit.
fn parse_u_escape(line: &str, start: usize) -> Option<u16> {
    let end = start.checked_add(6)?;
    let escape = line.get(start..end)?;
    let hex = escape.strip_prefix("\\u")?;
    if hex.len() != 4 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    u16::from_str_radix(hex, 16).ok()
}

fn is_high_surrogate(unit: u16) -> bool {
    (0xD800..=0xDBFF).contains(&unit)
}

fn is_low_surrogate(unit: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&unit)
}

/// `harnessLabel`: the display name, the raw name when unknown, or "Unknown harness" when empty.
pub fn harness_label(harness: &str) -> String {
    match harness {
        "" => "Unknown harness".to_owned(),
        "claude" => "Claude Code".to_owned(),
        "codex" => "OpenAI Codex".to_owned(),
        "antigravity" => "Google Antigravity".to_owned(),
        "deepseek" => "DeepSeek Harness".to_owned(),
        other => other.to_owned(),
    }
}

fn normalize_session_payload(raw: Option<&Value>, now_ms: f64) -> Option<SessionRecord> {
    let Some(Value::Object(raw)) = raw else {
        return None;
    };
    let key = raw
        .get("key")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())?;
    let harness = raw
        .get("harness")
        .and_then(Value::as_str)
        .filter(|harness| !harness.is_empty())
        .unwrap_or("unknown");
    let title = match raw.get("title").and_then(Value::as_str) {
        Some(title) if !title.is_empty() => title.to_owned(),
        _ => harness_label(harness),
    };
    let status = raw
        .get("status")
        .and_then(Value::as_str)
        .and_then(parse_session_status)
        .unwrap_or(SessionStatus::Idle);
    Some(SessionRecord {
        key: key.to_owned(),
        harness: harness.to_owned(),
        title,
        model: non_empty_string(raw.get("model")),
        effort: non_empty_string(raw.get("effort")),
        folder: raw
            .get("folder")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        status,
        turn: finite_number(raw.get("turn"))
            .filter(|turn| *turn >= 0.0)
            .unwrap_or(0.0),
        turn_at: finite_number(raw.get("turnAt")),
        prompt: non_empty_string(raw.get("prompt")),
        started_at: finite_number(raw.get("startedAt")).unwrap_or(now_ms),
        updated_at: finite_number(raw.get("updatedAt")).unwrap_or(now_ms),
        implicit: raw.get("implicit").is_some_and(js_truthy),
        review: normalize_review(raw.get("review")),
    })
}

/// `normalizeReview`: the known steps and states only, or `None` when nothing valid is left.
fn normalize_review(raw: Option<&Value>) -> Option<Review> {
    let raw = raw?.as_object()?;
    let step = |key: &str| match raw.get(key).and_then(Value::as_str)? {
        "done" => Some(ReviewState::Done),
        "missing" => Some(ReviewState::Missing),
        "skipped" => Some(ReviewState::Skipped),
        _ => None,
    };
    let review = Review {
        audit: step("audit"),
        debloat: step("debloat"),
    };
    (review.audit.is_some() || review.debloat.is_some()).then_some(review)
}

fn normalize_update_status(raw: &Value) -> Option<UpdateStatus> {
    let Value::Object(raw) = raw else {
        return None;
    };
    Some(UpdateStatus {
        available: raw.get("available").is_some_and(js_truthy),
        current_version: string_or_empty(raw.get("currentVersion")),
        latest_version: non_empty_string(raw.get("latestVersion")),
        latest_tag: non_empty_string(raw.get("latestTag")),
        release_url: non_empty_string(raw.get("releaseUrl")),
        packaged: raw.get("packaged").is_some_and(js_truthy),
        checked_at: finite_number(raw.get("checkedAt")),
        message: string_or_empty(raw.get("message")),
        warning: non_empty_string(raw.get("warning")),
    })
}

fn normalize_update_progress(raw: &Value) -> Option<UpdateProgress> {
    let Value::Object(raw) = raw else {
        return None;
    };
    let stage = trim_js(raw.get("stage")?.as_str()?);
    if stage.is_empty() {
        return None;
    }
    let stage: String = stage.chars().take(120).collect();
    let percent =
        finite_number(raw.get("percent")).map(|value| value.round().clamp(0.0, 100.0) as u8);
    Some(UpdateProgress { stage, percent })
}

fn convert_change(raw: Option<&Value>, now_ms: f64) -> Option<CallChange> {
    let Some(Value::Object(change)) = raw else {
        return None;
    };
    let id = change
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?;
    let info = match change.get("info") {
        Some(Value::Object(info)) => Some(convert_info(info)),
        _ => None,
    };
    let items: Vec<ItemOp> = match change.get("items") {
        Some(Value::Array(items)) => items.iter().filter_map(convert_item_op).collect(),
        _ => Vec::new(),
    };
    Some(CallChange {
        id: id.to_owned(),
        reset: matches!(change.get("reset"), Some(Value::Bool(true))),
        info,
        doing: change
            .get("doing")
            .and_then(Value::as_str)
            .map(str::to_owned),
        items,
        end: convert_end(change.get("end"), now_ms),
    })
}

fn convert_info(info: &Map<String, Value>) -> InfoPatch {
    let string_field = |key: &str| info.get(key).and_then(Value::as_str).map(str::to_owned);
    let nullable_string = |key: &str| match info.get(key) {
        Some(Value::Null) => Some(None),
        Some(Value::String(text)) => Some(Some(text.clone())),
        _ => None,
    };
    let role = match info.get("role") {
        Some(Value::Null) => Some(None),
        Some(Value::String(text)) => parse_role(text).map(Some),
        _ => None,
    };
    InfoPatch {
        caller: string_field("caller"),
        agent: string_field("agent"),
        title: string_field("title"),
        folder: string_field("folder"),
        prompt: string_field("prompt"),
        model: nullable_string("model"),
        effort: nullable_string("effort"),
        parent: nullable_string("parent"),
        panel: nullable_string("panel"),
        session: nullable_string("session"),
        role,
        read_only: info.get("readOnly").and_then(Value::as_bool),
        started: finite_number(info.get("started")),
    }
}

fn convert_item_op(value: &Value) -> Option<ItemOp> {
    let Value::Object(op) = value else {
        return None;
    };
    let key = op
        .get("key")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())?;
    Some(ItemOp {
        key: key.to_owned(),
        kind: op
            .get("kind")
            .and_then(Value::as_str)
            .and_then(parse_item_kind),
        text: op.get("text").and_then(Value::as_str).map(str::to_owned),
        append: matches!(op.get("append"), Some(Value::Bool(true))),
        state: op
            .get("state")
            .and_then(Value::as_str)
            .and_then(parse_item_state),
        detail: op.get("detail").and_then(Value::as_str).map(str::to_owned),
    })
}

fn convert_end(raw: Option<&Value>, now_ms: f64) -> Option<EndRecord> {
    let Some(Value::Object(end)) = raw else {
        return None;
    };
    let status = end
        .get("status")
        .and_then(Value::as_str)
        .and_then(parse_end_status)?;
    Some(EndRecord {
        status,
        at: finite_number(end.get("at")).unwrap_or(now_ms),
        answer: string_or_empty(end.get("answer")),
        error: string_or_empty(end.get("error")),
    })
}

fn string_or_empty(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).unwrap_or("").to_owned()
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
}

/// JavaScript `Boolean(value)`: empty strings, zero and null are false; arrays and objects are true.
fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(boolean) => *boolean,
        Value::Number(number) => number
            .as_f64()
            .is_some_and(|number| number != 0.0 && !number.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn parse_role(value: &str) -> Option<Role> {
    Role::parse(value)
}

fn parse_session_status(value: &str) -> Option<SessionStatus> {
    match value {
        "working" => Some(SessionStatus::Working),
        "idle" => Some(SessionStatus::Idle),
        "closed" => Some(SessionStatus::Closed),
        _ => None,
    }
}

fn parse_end_status(value: &str) -> Option<EndStatus> {
    match value {
        "done" => Some(EndStatus::Done),
        "failed" => Some(EndStatus::Failed),
        "timeout" => Some(EndStatus::Timeout),
        "cancelled" => Some(EndStatus::Cancelled),
        "stopped" => Some(EndStatus::Stopped),
        _ => None,
    }
}

fn parse_item_kind(value: &str) -> Option<ItemKind> {
    match value {
        "text" => Some(ItemKind::Text),
        "thinking" => Some(ItemKind::Thinking),
        "tool" => Some(ItemKind::Tool),
        "error" => Some(ItemKind::Error),
        _ => None,
    }
}

fn parse_item_state(value: &str) -> Option<ItemState> {
    match value {
        "running" => Some(ItemState::Running),
        "done" => Some(ItemState::Done),
        "failed" => Some(ItemState::Failed),
        _ => None,
    }
}

fn normalize_process_list(items: &[Value]) -> Vec<ProcessRecord> {
    let mut processes: Vec<ProcessRecord> = Vec::new();
    let mut index_by_id: HashMap<String, usize> = HashMap::new();
    for item in items {
        let Some(process) = normalize_process_entry(item) else {
            continue;
        };
        if let Some(&index) = index_by_id.get(&process.id) {
            // Duplicate ids keep their first position and the last entry's values, like a JS Map.
            processes[index] = process;
        } else if processes.len() < MAX_PROCESSES {
            index_by_id.insert(process.id.clone(), processes.len());
            processes.push(process);
        }
    }
    processes
}

fn normalize_process_entry(value: &Value) -> Option<ProcessRecord> {
    let Value::Object(raw) = value else {
        return None;
    };
    let raw_id = raw.get("id").and_then(Value::as_str)?;
    let id = trim_js(raw_id);
    if id.is_empty()
        || id.encode_utf16().count() > PROCESS_ID_MAX
        || id.chars().any(is_role_control)
    {
        return None;
    }
    // The page checks `raw.pid !== null`, so a missing pid is invalid while an explicit null is
    // the "session without an OS process" case.
    let pid = match raw.get("pid") {
        Some(Value::Null) => None,
        Some(value) => Some(positive_process_id(value)?),
        None => return None,
    };
    let harness = {
        let clean = clean_process_text(raw.get("harness"), PROCESS_HARNESS_MAX);
        if clean.is_empty() {
            "unknown".to_owned()
        } else {
            clean
        }
    };
    let source = match raw.get("source").and_then(Value::as_str) {
        Some("mcp") => ProcessSource::Mcp,
        Some("foreign") => ProcessSource::Foreign,
        _ => ProcessSource::Unknown,
    };
    let status = match raw.get("status").and_then(Value::as_str) {
        Some("working") => ProcessStatus::Working,
        Some("idle") => ProcessStatus::Idle,
        _ => ProcessStatus::Unknown,
    };
    Some(ProcessRecord {
        id: id.to_owned(),
        pid,
        harness,
        name: clean_process_text(raw.get("name"), PROCESS_NAME_MAX),
        source,
        status,
        description: clean_process_text(raw.get("description"), PROCESS_DESCRIPTION_MAX),
        last_seen_at: finite_number(raw.get("lastSeenAt")),
        chats: clean_process_links(raw.get("chats")),
        calls: clean_process_links(raw.get("calls")),
    })
}

/// `cleanProcessLinks`: the chat keys or call ids that a process record names.
fn clean_process_links(value: Option<&Value>) -> Vec<String> {
    let mut links: Vec<String> = Vec::new();
    for id in value.and_then(Value::as_array).into_iter().flatten() {
        let Some(id) = id.as_str() else { continue };
        if id.is_empty()
            || id.encode_utf16().count() > PROCESS_ID_MAX
            || id.chars().any(is_role_control)
            || links.iter().any(|known| known == id)
        {
            continue;
        }
        links.push(id.to_owned());
        if links.len() == PROCESS_LINKS_MAX {
            break;
        }
    }
    links
}

fn positive_process_id(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    if !number.is_finite() || number < 1.0 || number > MAX_SAFE_INTEGER || number.fract() != 0.0 {
        return None;
    }
    Some(number as u64)
}

/// `cleanProcessText`: controls and whitespace runs become one space, trim, then cap in UTF-16 units.
fn clean_process_text(value: Option<&Value>, max: usize) -> String {
    let Some(Value::String(raw)) = value else {
        return String::new();
    };
    let mut clean = String::new();
    let mut pending_space = false;
    for ch in raw.chars() {
        if is_role_control(ch) || crate::settings::is_js_whitespace(ch) {
            pending_space = true;
            continue;
        }
        if pending_space && !clean.is_empty() {
            clean.push(' ');
        }
        pending_space = false;
        clean.push(ch);
    }
    if clean.encode_utf16().count() <= max {
        return clean;
    }
    let limit = max.saturating_sub(1);
    let mut units = 0usize;
    let mut truncated = String::new();
    for ch in clean.chars() {
        let width = ch.len_utf16();
        if units + width > limit {
            break;
        }
        units += width;
        truncated.push(ch);
    }
    truncated.push('…');
    truncated
}
