//! Everything the window knows: a port of the state half of `page/model.js`, without any egui type.

use hub_protocol::{
    CallChange, CanvasSources, EndRecord, EndStatus, HubSettings, InfoPatch, ItemKind, ItemOp,
    ItemState, ProcessRecord, ProcessSource, ProcessState, ProcessStatus, Review, ReviewState,
    Role, SessionRecord, SessionStatus, ShowMode, StreamMessage, UpdateStatus, harness_label,
};
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

const MAX_ITEMS: usize = 400;
/// Same text cap as `LIMITS.text` in `src/live-transcript.js`, in UTF-16 code units.
const MAX_TEXT_UNITS: usize = 16_000;
const ORPHAN_SESSION_PREFIX: &str = "orphan:";
pub const PROCESS_ROLE: &str = "process";
pub const PROCESS_LANE: &str = "processes";
pub const PROCESS_LANE_KEY: &str = "lane:processes";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Item {
    pub key: String,
    pub kind: ItemKind,
    pub text: String,
    pub state: Option<ItemState>,
    pub detail: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CallInfo {
    pub caller: String,
    pub agent: String,
    pub title: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub read_only: Option<bool>,
    pub folder: String,
    pub parent: Option<String>,
    pub panel: Option<String>,
    pub role: Option<Role>,
    pub session: Option<String>,
    pub started: f64,
    pub resumed: bool,
    pub prompt: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Call {
    pub id: String,
    /// Counts up as calls arrive, so boxes keep their order.
    pub order: u64,
    pub info: CallInfo,
    pub doing: String,
    /// At most 400; the oldest go first.
    pub items: Vec<Item>,
    pub end: Option<EndRecord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Session,
    Call,
    Process,
}

/// What the main agent or a helper does. Only a chat's own node is the architect.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeRole {
    Architect,
    Reader,
    Planner,
    Implementor,
    Auditor,
    #[serde(rename = "test-writer")]
    TestWriter,
    Debloater,
    Process,
}

impl NodeRole {
    /// The lowercase role id used by filters, data attributes and role colours.
    pub fn id(self) -> &'static str {
        match self {
            Self::Architect => "architect",
            Self::Reader => "reader",
            Self::Planner => "planner",
            Self::Implementor => "implementor",
            Self::Auditor => "auditor",
            Self::TestWriter => "test-writer",
            Self::Debloater => "debloater",
            Self::Process => PROCESS_ROLE,
        }
    }

    /// The friendly display label from `ROLE_LABELS`.
    pub fn label(self) -> &'static str {
        role_label(self.id())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeStatus {
    Working,
    Done,
    Failed,
    Timeout,
    Cancelled,
    Stopped,
    Idle,
    Closed,
    Unknown,
}

/// One box on the canvas. Serializes to the JavaScript node without its `session` and `call` references;
/// `call_id` is left out of a chat's own node, as there.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    /// `session:<key>` or `call:<id>`.
    pub id: String,
    pub kind: NodeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub session_key: String,
    pub parent_id: Option<String>,
    pub role: NodeRole,
    pub title: String,
    pub subtitle: String,
    pub model: String,
    pub effort: String,
    pub access: String,
    pub folder: String,
    pub folder_full: String,
    pub doing: String,
    pub prompt: String,
    pub steps: f64,
    pub steps_label: String,
    /// `reviewLabel`: set on chat nodes only, empty without a review.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_label: Option<String>,
    pub started_at: f64,
    pub ended_at: Option<f64>,
    pub status: NodeStatus,
    pub status_text: String,
    pub running: bool,
    pub order: f64,
    /// Process-only fields. They are skipped for session and call nodes so the serialized
    /// session trees keep the exact JavaScript shape.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_id: Option<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub provenance: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<ProcessSource>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub harness: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub process_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<f64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub refreshing: bool,
    /// Set by `link_processes`: on a chat the PID of the program it runs in, on a process card the ids of the
    /// chats and helpers it runs and the line that says so.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub program: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub links: Vec<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub link_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process: Option<ProcessRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tree {
    /// The session key.
    pub key: String,
    pub root_id: Option<String>,
    pub nodes: Vec<Node>,
    /// Set on the synthetic AI process lane tree (`lane: "processes"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<ProcessState>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub refreshing: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub filtered: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub message: String,
}

/// Counts and copy for the compact AI Processes sidebar summary.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSummary {
    pub total: usize,
    pub mcp: usize,
    pub foreign: usize,
    pub unknown: usize,
    pub show_count: bool,
    pub show_legend: bool,
    pub note: &'static str,
}

impl ProcessSummary {
    pub fn count(&self, source: ProcessSource) -> usize {
        match source {
            ProcessSource::Mcp => self.mcp,
            ProcessSource::Foreign => self.foreign,
            ProcessSource::Unknown => self.unknown,
        }
    }
}

/// One line of the chat list (`listChats`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    pub key: String,
    pub harness: String,
    pub harness_name: String,
    pub folder: String,
    pub folder_full: String,
    pub status: NodeStatus,
    pub status_text: String,
    pub running: usize,
    pub total: usize,
    pub implicit: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct CanvasStats {
    pub total: usize,
    pub running: usize,
    pub done: usize,
    pub failed: usize,
    pub panels: usize,
}

/// `kind` of the JavaScript result, plus whether anything visible changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Applied {
    pub changed: bool,
    pub kind: AppliedKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AppliedKind {
    Hello,
    Harnesses,
    Processes,
    Session,
    SessionGone,
    Change,
    Drop,
    Settings,
    Update,
    Ping,
    Synced,
    Close,
}

#[derive(Debug, Clone, Default)]
pub struct HubState {
    pub version: String,
    pub can_pin: bool,
    pub closed: bool,
    pub update: Option<UpdateStatus>,
    pub agent_apps: String,
    pub settings: HubSettings,
    /// Latest settings revision the server reported (`settingsRev`), when it sends one.
    pub settings_rev: Option<u64>,
    /// `None` means the server does not know.
    pub open_harnesses: Option<Vec<String>>,
    /// Active AI process instances in the order the server reported them.
    pub processes: Vec<ProcessRecord>,
    pub processes_state: ProcessState,
    /// In the order they arrived, like a JavaScript `Map`: replacing keeps the place.
    sessions: Vec<SessionRecord>,
    session_index: HashMap<String, usize>,
    calls: Vec<Call>,
    /// Call id to its place in `calls`, so updates stay constant time.
    call_index: HashMap<String, usize>,
    next_order: u64,
}

impl HubState {
    /// `applyMessage`. `now_ms` is used where the JavaScript uses `Date.now()`.
    pub fn apply(&mut self, message: StreamMessage, now_ms: f64) -> Applied {
        match message {
            StreamMessage::Hello(hello) => {
                let hello = *hello;
                self.version = hello.version;
                self.can_pin = hello.can_pin;
                if let Some(update) = hello.update {
                    self.update = update;
                }
                // Always adopt it: a server restart can reset its revision counter to zero.
                self.settings_rev = hello.settings_rev;
                let _ = self.settings.merge(&hello.settings);
                // Every chat and call follows: what is not sent again no longer exists.
                self.sessions.clear();
                self.session_index.clear();
                self.calls.clear();
                self.call_index.clear();
                self.processes.clear();
                self.processes_state = ProcessState::Loading;
                Applied {
                    changed: true,
                    kind: AppliedKind::Hello,
                }
            }
            StreamMessage::Harnesses(open) => {
                self.open_harnesses = open.map(|list| {
                    list.into_iter()
                        .filter(|harness| !harness.is_empty())
                        .collect()
                });
                Applied {
                    changed: true,
                    kind: AppliedKind::Harnesses,
                }
            }
            StreamMessage::Processes { state, processes } => {
                let processes = if matches!(state, ProcessState::Ready | ProcessState::Loading) {
                    processes
                } else {
                    Vec::new()
                };
                let next_state = if state == ProcessState::Ready && processes.is_empty() {
                    ProcessState::Empty
                } else {
                    state
                };
                let changed = next_state != self.processes_state || processes != self.processes;
                self.processes_state = next_state;
                self.processes = processes;
                Applied {
                    changed,
                    kind: AppliedKind::Processes,
                }
            }
            StreamMessage::Session(session) => {
                let session = *session;
                if session.key.is_empty() {
                    return Applied {
                        changed: false,
                        kind: AppliedKind::Session,
                    };
                }
                self.set_session(session);
                Applied {
                    changed: true,
                    kind: AppliedKind::Session,
                }
            }
            StreamMessage::SessionGone(key) => {
                let deleted = !key.is_empty() && self.remove_session(&key);
                Applied {
                    changed: deleted,
                    kind: AppliedKind::SessionGone,
                }
            }
            StreamMessage::Change(change) => {
                let changed = self.apply_change(*change, now_ms);
                Applied {
                    changed,
                    kind: AppliedKind::Change,
                }
            }
            StreamMessage::Drop(ids) => {
                let changed = self.drop_calls(&ids);
                Applied {
                    changed,
                    kind: AppliedKind::Drop,
                }
            }
            StreamMessage::Settings { settings, rev } => {
                if let (Some(incoming), Some(applied)) = (rev, self.settings_rev)
                    && incoming < applied
                {
                    // A delayed broadcast from before what we already applied must not
                    // overwrite newer settings.
                    return Applied {
                        changed: false,
                        kind: AppliedKind::Settings,
                    };
                }
                if rev.is_some() {
                    self.settings_rev = rev;
                }
                let changed = self.settings.merge(&settings);
                Applied {
                    changed,
                    kind: AppliedKind::Settings,
                }
            }
            StreamMessage::AgentApps(text) => {
                let changed = self.agent_apps != text;
                self.agent_apps = text;
                Applied {
                    changed,
                    kind: AppliedKind::Update,
                }
            }
            StreamMessage::Update(next) => {
                let changed = self.update != next;
                self.update = next;
                Applied {
                    changed,
                    kind: AppliedKind::Update,
                }
            }
            StreamMessage::Ping | StreamMessage::Focus => Applied {
                changed: false,
                kind: AppliedKind::Ping,
            },
            StreamMessage::Synced => Applied {
                changed: true,
                kind: AppliedKind::Synced,
            },
            StreamMessage::Close => {
                self.closed = true;
                Applied {
                    changed: true,
                    kind: AppliedKind::Close,
                }
            }
        }
    }

    pub fn call(&self, id: &str) -> Option<&Call> {
        self.call_index
            .get(id)
            .and_then(|&index| self.calls.get(index))
    }

    pub fn calls(&self) -> &[Call] {
        &self.calls
    }

    /// One normalized process instance by its record id (not its `process:` canvas node id).
    pub fn process(&self, id: &str) -> Option<&ProcessRecord> {
        self.processes.iter().find(|process| process.id == id)
    }

    /// `getVisibleTrees`. `now_ms` is the start time of a chat known only from a helper without one.
    pub fn visible_trees(&self, show: ShowMode, now_ms: f64) -> Vec<Tree> {
        let (_, trees, _) = self.build_trees(show, now_ms);
        trees
    }

    /// The synthetic AI process lane tree, including loading/unavailable/empty state.
    pub fn process_lane(&self) -> Tree {
        build_process_lane(&self.processes, self.processes_state)
    }

    /// `getCanvasTrees`: session trees plus the dedicated process lane.
    pub fn canvas_trees(&self, show: ShowMode, now_ms: f64) -> Vec<Tree> {
        self.canvas_trees_for(show, now_ms, self.settings.canvas_sources)
    }

    /// `getCanvasTrees` for the optimistic source tabs choice the window is showing.
    pub fn canvas_trees_for(
        &self,
        show: ShowMode,
        now_ms: f64,
        sources: CanvasSources,
    ) -> Vec<Tree> {
        let mut trees = self.visible_trees(show, now_ms);
        trees.push(self.process_lane());
        link_processes(&mut trees);
        filter_trees_by_source(trees, sources)
    }

    pub fn chats(&self, now_ms: f64) -> Vec<Chat> {
        self.snapshot(ShowMode::All, now_ms).0
    }

    /// Derive sidebar counts from all calls, even when the canvas hides some helpers.
    pub fn snapshot(&self, show: ShowMode, now_ms: f64) -> (Vec<Chat>, Vec<Tree>) {
        let (sessions, trees, calls_by_session) = self.build_trees(show, now_ms);
        let mut chats = Vec::with_capacity(sessions.len());
        for session in &sessions {
            let calls_for_session: Vec<&Call> = calls_by_session
                .get(&session.key)
                .map(|indices| {
                    indices
                        .iter()
                        .filter_map(|&index| self.calls.get(index))
                        .collect()
                })
                .unwrap_or_default();
            let running = calls_for_session
                .iter()
                .filter(|call| call.end.is_none())
                .count();
            let status = effective_session_status(session, &calls_for_session);
            let short = folder_short(&session.folder);
            chats.push(Chat {
                key: session.key.clone(),
                harness: session.harness.clone(),
                harness_name: harness_label(&session.harness),
                folder: if short.is_empty() {
                    "No folder".to_string()
                } else {
                    short
                },
                folder_full: session.folder.clone(),
                status,
                status_text: status_label(status).to_string(),
                running,
                total: calls_for_session.len(),
                implicit: session.implicit,
            });
        }
        (chats, trees)
    }

    pub fn running_helpers(&self) -> usize {
        self.calls.iter().filter(|call| call.end.is_none()).count()
    }

    /// `collectCanvasStats`.
    pub fn stats(&self, trees: &[Tree]) -> CanvasStats {
        let mut stats = CanvasStats::default();
        let mut panel_groups: HashSet<String> = HashSet::new();
        for tree in trees {
            if tree.lane.as_deref() == Some(PROCESS_LANE) {
                continue;
            }
            for node in &tree.nodes {
                if node.kind == NodeKind::Process {
                    continue;
                }
                stats.total += 1;
                if node.running || node.status == NodeStatus::Working {
                    stats.running += 1;
                }
                if node.status == NodeStatus::Done {
                    stats.done += 1;
                }
                if node.status == NodeStatus::Failed || node.status == NodeStatus::Timeout {
                    stats.failed += 1;
                }
                if node.subtitle == "panel" {
                    let group = node
                        .call_id
                        .as_deref()
                        .and_then(|id| self.call(id))
                        .and_then(|call| call.info.panel.as_deref())
                        .filter(|panel| !panel.is_empty())
                        .map(|panel| panel.to_string())
                        .unwrap_or_else(|| node.id.clone());
                    panel_groups.insert(group);
                }
            }
        }
        stats.panels = panel_groups.len();
        stats
    }

    /// `getSiblingCallIds`: ordered raw call ids for Inspector prev/next stepping.
    /// Panel members stay inside their panel; other calls stay with their session and safe parent.
    pub fn sibling_call_ids(&self, call_id: &str) -> Vec<String> {
        let Some(call) = self.call(call_id) else {
            return Vec::new();
        };
        let mut siblings: Vec<&Call> = Vec::new();
        if let Some(panel) = call.info.panel.as_deref().filter(|panel| !panel.is_empty()) {
            for other in &self.calls {
                if other.info.panel.as_deref() == Some(panel) {
                    siblings.push(other);
                }
            }
        } else {
            let session_key = self.resolve_session_key(call);
            let parent_id = self.safe_parent_id(call);
            for other in &self.calls {
                if self.resolve_session_key(other) != session_key {
                    continue;
                }
                if self.safe_parent_id(other) != parent_id {
                    continue;
                }
                siblings.push(other);
            }
        }
        siblings.sort_by_key(|other| other.order);
        siblings.into_iter().map(|other| other.id.clone()).collect()
    }

    fn apply_change(&mut self, change: CallChange, now_ms: f64) -> bool {
        if change.id.is_empty() {
            return false;
        }
        let existed = self.call(&change.id).is_some();
        let index = self.ensure_call(&change.id, now_ms);
        let mut changed = !existed;
        let Some(call) = self.calls.get_mut(index) else {
            return changed;
        };
        if change.reset {
            call.items.clear();
            call.end = None;
            call.doing.clear();
            changed = true;
        }
        if let Some(info) = &change.info
            && merge_call_info(call, info)
        {
            changed = true;
        }
        if let Some(doing) = &change.doing
            && call.doing != *doing
        {
            call.doing = doing.clone();
            changed = true;
        }
        if apply_item_ops(call, &change.items) {
            changed = true;
        }
        if let Some(end) = change.end {
            call.end = Some(end);
            changed = true;
        }
        changed
    }

    fn ensure_call(&mut self, id: &str, now_ms: f64) -> usize {
        if let Some(&index) = self.call_index.get(id)
            && self.calls.get(index).is_some()
        {
            return index;
        }
        self.next_order = self.next_order.saturating_add(1);
        let index = self.calls.len();
        self.calls.push(Call {
            id: id.to_string(),
            order: self.next_order,
            info: CallInfo {
                started: now_ms,
                ..CallInfo::default()
            },
            doing: String::new(),
            items: Vec::new(),
            end: None,
        });
        self.call_index.insert(id.to_string(), index);
        index
    }

    fn set_session(&mut self, session: SessionRecord) {
        if let Some(&index) = self.session_index.get(&session.key)
            && let Some(slot) = self.sessions.get_mut(index)
        {
            *slot = session;
            return;
        }
        let index = self.sessions.len();
        self.session_index.insert(session.key.clone(), index);
        self.sessions.push(session);
    }

    fn remove_session(&mut self, key: &str) -> bool {
        let before = self.sessions.len();
        self.sessions.retain(|session| session.key != key);
        let removed = self.sessions.len() != before;
        if removed {
            self.rebuild_session_index();
        }
        removed
    }

    fn drop_calls(&mut self, ids: &[String]) -> bool {
        let drop_ids: HashSet<String> = ids.iter().filter(|id| !id.is_empty()).cloned().collect();
        if drop_ids.is_empty() {
            return false;
        }
        let before = self.calls.len();
        self.calls
            .retain(|call| !drop_ids.contains(call.id.as_str()));
        let dropped = self.calls.len() != before;
        if dropped {
            self.rebuild_call_index();
        }
        dropped
    }

    fn rebuild_call_index(&mut self) {
        self.call_index.clear();
        for (index, call) in self.calls.iter().enumerate() {
            self.call_index.insert(call.id.clone(), index);
        }
    }

    fn rebuild_session_index(&mut self) {
        self.session_index.clear();
        for (index, session) in self.sessions.iter().enumerate() {
            self.session_index.insert(session.key.clone(), index);
        }
    }

    fn resolve_session_key(&self, call: &Call) -> String {
        if let Some(session) = call.info.session.as_deref()
            && !session.is_empty()
        {
            return session.to_string();
        }
        let mut seen: HashSet<&str> = HashSet::new();
        seen.insert(call.id.as_str());
        let mut parent_id: Option<&str> = call.info.parent.as_deref();
        while let Some(parent_key) = parent_id {
            if parent_key.is_empty() || !seen.insert(parent_key) {
                break;
            }
            let Some(parent) = self.call(parent_key) else {
                break;
            };
            if let Some(session) = parent.info.session.as_deref()
                && !session.is_empty()
            {
                return session.to_string();
            }
            parent_id = parent.info.parent.as_deref();
        }
        let caller = if call.info.caller.is_empty() {
            "unknown"
        } else {
            call.info.caller.as_str()
        };
        format!("{ORPHAN_SESSION_PREFIX}{caller}")
    }

    fn safe_parent_id(&self, call: &Call) -> Option<String> {
        let direct = call.info.parent.as_deref()?;
        if direct.is_empty() || direct == call.id {
            return None;
        }
        self.call(direct)?;
        let mut seen: HashSet<&str> = HashSet::new();
        seen.insert(call.id.as_str());
        let mut cursor = self.call(direct);
        while let Some(current) = cursor {
            if !seen.insert(current.id.as_str()) {
                return None;
            }
            cursor = match current.info.parent.as_deref() {
                Some(next) if !next.is_empty() => self.call(next),
                _ => None,
            };
        }
        Some(direct.to_string())
    }

    /// Builds the sorted chats and trees together, plus each session's call indices.
    fn build_trees(
        &self,
        show: ShowMode,
        now_ms: f64,
    ) -> (Vec<SessionRecord>, Vec<Tree>, HashMap<String, Vec<usize>>) {
        let mut session_list: Vec<SessionRecord> = self.sessions.clone();
        let mut session_keys: HashSet<String> = session_list
            .iter()
            .map(|session| session.key.clone())
            .collect();
        let mut calls_by_session: HashMap<String, Vec<usize>> = HashMap::new();

        for (call_index, call) in self.calls.iter().enumerate() {
            let key = self.resolve_session_key(call);
            calls_by_session
                .entry(key.clone())
                .or_default()
                .push(call_index);
            if !session_keys.contains(&key) {
                let harness = if let Some(rest) = key.strip_prefix(ORPHAN_SESSION_PREFIX) {
                    rest.to_string()
                } else if call.info.caller.is_empty() {
                    "unknown".to_string()
                } else {
                    call.info.caller.clone()
                };
                let started_at = if call.info.started.is_finite() && call.info.started != 0.0 {
                    call.info.started
                } else {
                    now_ms
                };
                let synthetic = SessionRecord {
                    key: key.clone(),
                    harness: harness.clone(),
                    title: harness_label(&harness),
                    model: None,
                    effort: None,
                    folder: call.info.folder.clone(),
                    status: SessionStatus::Idle,
                    turn: 0.0,
                    turn_at: None,
                    prompt: None,
                    started_at,
                    updated_at: started_at,
                    implicit: true,
                    review: None,
                };
                session_keys.insert(key);
                session_list.push(synthetic);
            }
        }

        // Oldest first whatever the status, so trees and list entries never swap places.
        session_list.sort_by(|a, b| {
            truthy_number(a.started_at)
                .partial_cmp(&truthy_number(b.started_at))
                .unwrap_or(Ordering::Equal)
                .then_with(|| compare_locale_keys(&a.key, &b.key))
        });

        let mut trees = Vec::with_capacity(session_list.len());
        for session in &session_list {
            let mut all_calls: Vec<usize> = calls_by_session
                .get(&session.key)
                .cloned()
                .unwrap_or_default();
            all_calls.sort_by(|a, b| {
                let a_order = self.calls.get(*a).map(|call| call.order).unwrap_or(0);
                let b_order = self.calls.get(*b).map(|call| call.order).unwrap_or(0);
                a_order.cmp(&b_order)
            });

            let mut keep_ids: HashSet<String> = HashSet::new();
            for &call_index in &all_calls {
                let Some(call) = self.calls.get(call_index) else {
                    continue;
                };
                if !is_call_in_filter(call, session, show) {
                    continue;
                }
                keep_ids.insert(call.id.clone());
                // Keep visible ancestors so nested helpers never dangle.
                let mut guard: HashSet<String> = HashSet::new();
                guard.insert(call.id.clone());
                let mut parent_id = self.safe_parent_id(call);
                while let Some(parent_key) = parent_id {
                    if !guard.insert(parent_key.clone()) {
                        break;
                    }
                    keep_ids.insert(parent_key.clone());
                    let Some(parent_call) = self.call(&parent_key) else {
                        break;
                    };
                    if self.resolve_session_key(parent_call) != session.key {
                        break;
                    }
                    parent_id = self.safe_parent_id(parent_call);
                }
            }

            let calls_for_session: Vec<&Call> = all_calls
                .iter()
                .filter_map(|&call_index| self.calls.get(call_index))
                .collect();
            let root_node = build_session_node(session, &calls_for_session);
            let root_id = root_node.id.clone();
            let mut nodes = vec![root_node];

            let visible_calls: Vec<&Call> = all_calls
                .iter()
                .filter_map(|&call_index| self.calls.get(call_index))
                .filter(|call| keep_ids.contains(&call.id))
                .collect();
            let visible_ids: HashSet<String> =
                visible_calls.iter().map(|call| call.id.clone()).collect();
            for call in visible_calls {
                let parent_id = self.safe_parent_id(call);
                let parent_node_id = match parent_id.as_deref() {
                    Some(parent_key)
                        if visible_ids.contains(parent_key)
                            && self.call(parent_key).is_some_and(|parent_call| {
                                self.resolve_session_key(parent_call) == session.key
                            }) =>
                    {
                        format!("call:{parent_key}")
                    }
                    _ => root_id.clone(),
                };
                nodes.push(build_call_node(call, parent_node_id, &session.key));
            }

            trees.push(Tree {
                key: session.key.clone(),
                root_id: Some(root_id),
                nodes,
                lane: None,
                state: None,
                refreshing: false,
                filtered: false,
                message: String::new(),
            });
        }
        (session_list, trees, calls_by_session)
    }
}

fn merge_call_info(call: &mut Call, info: &InfoPatch) -> bool {
    let mut changed = false;

    fn set_string(target: &mut String, value: &Option<String>, changed: &mut bool) {
        if let Some(next) = value
            && target != next
        {
            *target = next.clone();
            *changed = true;
        }
    }

    fn set_nullable_string(
        target: &mut Option<String>,
        value: &Option<Option<String>>,
        changed: &mut bool,
    ) {
        if let Some(next) = value
            && target != next
        {
            *target = next.clone();
            *changed = true;
        }
    }

    set_string(&mut call.info.caller, &info.caller, &mut changed);
    set_string(&mut call.info.agent, &info.agent, &mut changed);
    set_string(&mut call.info.title, &info.title, &mut changed);
    set_string(&mut call.info.folder, &info.folder, &mut changed);
    set_string(&mut call.info.prompt, &info.prompt, &mut changed);

    set_nullable_string(&mut call.info.model, &info.model, &mut changed);
    set_nullable_string(&mut call.info.effort, &info.effort, &mut changed);
    set_nullable_string(&mut call.info.parent, &info.parent, &mut changed);
    set_nullable_string(&mut call.info.panel, &info.panel, &mut changed);
    set_nullable_string(&mut call.info.session, &info.session, &mut changed);

    if let Some(role) = info.role
        && call.info.role != role
    {
        call.info.role = role;
        changed = true;
    }
    if let Some(read_only) = info.read_only
        && call.info.read_only != Some(read_only)
    {
        call.info.read_only = Some(read_only);
        changed = true;
    }
    if let Some(resumed) = info.resumed
        && call.info.resumed != resumed
    {
        call.info.resumed = resumed;
        changed = true;
    }
    if let Some(started) = info.started
        && started.is_finite()
        && call.info.started != started
    {
        call.info.started = started;
        changed = true;
    }
    changed
}

/// Where the server's `cut` ends a too long text, and what follows there; `None` when the text fits.
/// The server can cut a two-unit character in half. Its half arrives as a replacement character, so ours
/// becomes one too, and both texts stay equally long.
fn cut_at(text: &str) -> Option<(usize, &'static str)> {
    // Every UTF-16 unit takes at least one byte, so a short byte length always fits.
    if text.len() <= MAX_TEXT_UNITS {
        return None;
    }
    let mut units = 0;
    let mut kept_units = 0;
    let mut kept_bytes = 0;
    for (index, character) in text.char_indices() {
        units += character.len_utf16();
        if units > MAX_TEXT_UNITS {
            let is_split = kept_units < MAX_TEXT_UNITS - 1;
            return Some((kept_bytes, if is_split { "\u{FFFD}…" } else { "…" }));
        }
        if units < MAX_TEXT_UNITS {
            kept_units = units;
            kept_bytes = index + character.len_utf8();
        }
    }
    None
}

/// Cuts `text` like the server.
fn cut_text(text: &mut String) {
    if let Some((kept, ending)) = cut_at(text) {
        text.truncate(kept);
        text.push_str(ending);
    }
}

/// Appends in place, so a long text is not copied for every small piece. Returns whether it changed.
fn append_text(text: &mut String, addition: &str) -> bool {
    if addition.is_empty() {
        return false;
    }
    let before = text.len();
    text.push_str(addition);
    let Some((kept, ending)) = cut_at(text) else {
        return true;
    };
    // Cutting an already cut text again gives the same text.
    let was_full = before == kept + ending.len() && text.get(kept..before) == Some(ending);
    text.truncate(kept);
    text.push_str(ending);
    !was_full
}

fn apply_item_ops(call: &mut Call, ops: &[ItemOp]) -> bool {
    let mut changed = false;
    for op in ops {
        if op.key.is_empty() {
            continue;
        }
        if let Some(existing) = call.items.iter_mut().find(|item| item.key == op.key) {
            let mut item_changed = false;
            if let Some(kind) = op.kind
                && existing.kind != kind
            {
                existing.kind = kind;
                item_changed = true;
            }
            if let Some(text) = &op.text {
                if op.append {
                    item_changed |= append_text(&mut existing.text, text);
                } else {
                    let mut next_text = text.clone();
                    cut_text(&mut next_text);
                    if existing.text != next_text {
                        existing.text = next_text;
                        item_changed = true;
                    }
                }
            }
            if let Some(state) = op.state
                && existing.state != Some(state)
            {
                existing.state = Some(state);
                item_changed = true;
            }
            if let Some(detail) = &op.detail
                && existing.detail != *detail
            {
                existing.detail = detail.clone();
                item_changed = true;
            }
            if item_changed {
                changed = true;
            }
        } else {
            let Some(kind) = op.kind else { continue };
            let mut text = op.text.clone().unwrap_or_default();
            cut_text(&mut text);
            call.items.push(Item {
                key: op.key.clone(),
                kind,
                text,
                state: op.state,
                detail: op.detail.clone().unwrap_or_default(),
            });
            if call.items.len() > MAX_ITEMS {
                let overflow = call.items.len() - MAX_ITEMS;
                call.items.drain(0..overflow);
            }
            changed = true;
        }
    }
    changed
}

/// Keeps the last complete picture while the server sends everything (`hello` to `synced`), so the canvas
/// never shows half of it. On the first connection that picture is empty, like the page.
#[derive(Debug, Default)]
pub struct SyncedState {
    live: HubState,
    /// The picture from before `hello`, while `synced` has not arrived.
    previous: Option<HubState>,
}

impl SyncedState {
    pub fn apply(&mut self, message: StreamMessage, now_ms: f64) -> Applied {
        match message {
            StreamMessage::Hello(hello) => {
                if self.previous.is_none() {
                    self.previous = Some(self.live.clone());
                }
                self.live.apply(StreamMessage::Hello(hello), now_ms)
            }
            StreamMessage::Synced => {
                let applied = self.live.apply(StreamMessage::Synced, now_ms);
                self.previous = None;
                applied
            }
            StreamMessage::Close => {
                let applied = self.live.apply(StreamMessage::Close, now_ms);
                // Closing must show at once, even though the canvas still draws the old picture.
                if let Some(previous) = self.previous.as_mut() {
                    previous.closed = true;
                }
                applied
            }
            other => self.live.apply(other, now_ms),
        }
    }

    /// What to draw now.
    pub fn visible(&self) -> &HubState {
        self.previous.as_ref().unwrap_or(&self.live)
    }

    pub fn is_syncing(&self) -> bool {
        self.previous.is_some()
    }
}

/// `filterTreesWithCollapse`: the trees without the descendants of collapsed nodes, and how many each
/// collapsed node hides.
pub fn filter_collapsed(
    trees: &[Tree],
    collapsed: &std::collections::HashSet<String>,
) -> (Vec<Tree>, std::collections::HashMap<String, usize>) {
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<Tree> = Vec::with_capacity(trees.len());
    for tree in trees {
        if tree.lane.as_deref() == Some(PROCESS_LANE)
            || collapsed.is_empty()
            || tree.nodes.is_empty()
        {
            out.push(tree.clone());
            continue;
        }
        let mut by_id: HashMap<&str, usize> = HashMap::with_capacity(tree.nodes.len());
        let mut children: HashMap<&str, Vec<&str>> = HashMap::with_capacity(tree.nodes.len());
        for (index, node) in tree.nodes.iter().enumerate() {
            by_id.insert(node.id.as_str(), index);
            children.entry(node.id.as_str()).or_default();
        }
        for node in &tree.nodes {
            if let Some(parent_id) = node.parent_id.as_deref()
                && !parent_id.is_empty()
                && parent_id != node.id.as_str()
                && by_id.contains_key(parent_id)
                && let Some(list) = children.get_mut(parent_id)
            {
                list.push(node.id.as_str());
            }
        }

        let mut hidden: HashSet<&str> = HashSet::new();
        for node in &tree.nodes {
            let mut seen: HashSet<&str> = HashSet::new();
            seen.insert(node.id.as_str());
            let mut parent_id = node.parent_id.as_deref();
            while let Some(pid) = parent_id {
                if pid.is_empty() || !seen.insert(pid) {
                    break;
                }
                if collapsed.contains(pid) {
                    hidden.insert(node.id.as_str());
                    break;
                }
                parent_id = by_id
                    .get(pid)
                    .and_then(|&index| tree.nodes.get(index))
                    .and_then(|parent| parent.parent_id.as_deref());
            }
        }

        let mut next_nodes = Vec::with_capacity(tree.nodes.len());
        for node in &tree.nodes {
            if hidden.contains(node.id.as_str()) {
                continue;
            }
            if collapsed.contains(&node.id) {
                counts.insert(node.id.clone(), descendant_count(&children, &node.id));
            }
            next_nodes.push(node.clone());
        }
        out.push(Tree {
            key: tree.key.clone(),
            root_id: tree.root_id.clone(),
            nodes: next_nodes,
            lane: tree.lane.clone(),
            state: tree.state,
            refreshing: tree.refreshing,
            filtered: tree.filtered,
            message: tree.message.clone(),
        });
    }
    (out, counts)
}

fn descendant_count(children: &HashMap<&str, Vec<&str>>, id: &str) -> usize {
    let mut count = 0usize;
    let mut seen: HashSet<&str> = HashSet::new();
    seen.insert(id);
    let mut stack: Vec<&str> = children.get(id).cloned().unwrap_or_default();
    while let Some(child_id) = stack.pop() {
        if child_id.is_empty() || !seen.insert(child_id) {
            continue;
        }
        count += 1;
        if let Some(grand_children) = children.get(child_id) {
            stack.extend(grand_children.iter().copied());
        }
    }
    count
}

/// `formatElapsed`, e.g. "42s", "3m 05s" or "1h 02m". A missing or zero start gives "0s".
pub fn format_elapsed(started_at: f64, ended_at: Option<f64>, now_ms: f64) -> String {
    if !started_at.is_finite() || started_at <= 0.0 {
        return "0s".to_string();
    }
    let end = match ended_at {
        Some(value) if value.is_finite() && value > 0.0 => value,
        _ => now_ms,
    };
    let total_sec_f = ((end - started_at) / 1000.0).floor();
    if !total_sec_f.is_finite() || total_sec_f <= 0.0 {
        return "0s".to_string();
    }
    let total_sec = total_sec_f as u64;
    if total_sec < 60 {
        return format!("{total_sec}s");
    }
    let hours = total_sec / 3600;
    let mins = (total_sec % 3600) / 60;
    let secs = total_sec % 60;
    if hours > 0 {
        format!("{hours}h {mins:02}m")
    } else {
        format!("{mins}m {secs:02}s")
    }
}

/// Friendly harness or application name for one AI process instance (`processDisplayName`).
pub fn process_display_name(process: &ProcessRecord) -> String {
    let harness = process.harness.trim();
    let name = process.name.trim();
    match harness {
        "claude" => return "Claude Code".to_owned(),
        "codex" => return "OpenAI Codex".to_owned(),
        "antigravity" => return "Google Antigravity".to_owned(),
        "deepseek" => return "DeepSeek Harness".to_owned(),
        _ => {}
    }
    if !name.is_empty() {
        name.to_owned()
    } else if !harness.is_empty() && harness != "unknown" {
        harness.to_owned()
    } else {
        "AI process".to_owned()
    }
}

/// `processSourceLabel`: "MCP native" only for MCP-backed instances.
pub fn process_source_label(source: ProcessSource) -> &'static str {
    match source {
        ProcessSource::Mcp => "MCP native",
        ProcessSource::Foreign => "Foreign AI",
        ProcessSource::Unknown => "Unknown",
    }
}

pub fn process_status_label(status: ProcessStatus) -> &'static str {
    match status {
        ProcessStatus::Working => "working",
        ProcessStatus::Idle => "idle",
        ProcessStatus::Unknown => "unknown",
    }
}

/// PID line for an instance; hub sessions without an OS process keep their own wording.
pub fn process_pid_label(pid: Option<u64>) -> String {
    match pid {
        Some(pid) if pid > 0 => format!("PID {pid}"),
        _ => "Session · no PID".to_owned(),
    }
}

/// What an instance is doing, with a truthful fallback when no activity was reported.
pub fn process_description(process: &ProcessRecord) -> String {
    if !process.description.is_empty() {
        return process.description.clone();
    }
    match process.source {
        ProcessSource::Mcp => {
            if process.status == ProcessStatus::Working {
                "Working through MCP".to_owned()
            } else {
                "Connected through MCP · activity unavailable".to_owned()
            }
        }
        ProcessSource::Foreign | ProcessSource::Unknown => {
            "Running externally · activity unavailable".to_owned()
        }
    }
}

/// Empty-state copy for the AI Processes list. Empty string means the list has rows to show.
pub fn processes_state_message(state: ProcessState, count: usize) -> &'static str {
    match state {
        ProcessState::Loading => {
            if count > 0 {
                ""
            } else {
                "Looking for AI processes…"
            }
        }
        ProcessState::Unavailable => "AI process detection is unavailable right now.",
        ProcessState::Empty => "No AI processes detected.",
        ProcessState::Ready => {
            if count == 0 {
                "No AI processes detected."
            } else {
                ""
            }
        }
    }
}

/// Counts and note for the compact sidebar summary (`renderAiProcesses` in `page/app.js`).
pub fn summarize_processes(processes: &[ProcessRecord], state: ProcessState) -> ProcessSummary {
    let mut mcp = 0usize;
    let mut foreign = 0usize;
    let mut unknown = 0usize;
    for process in processes {
        match process.source {
            ProcessSource::Mcp => mcp += 1,
            ProcessSource::Foreign => foreign += 1,
            ProcessSource::Unknown => unknown += 1,
        }
    }
    let total = processes.len();
    let rows_expected = matches!(state, ProcessState::Loading | ProcessState::Ready);
    let show_count = rows_expected && total > 0;
    let message = processes_state_message(state, total);
    let note = if !message.is_empty() {
        message
    } else if state == ProcessState::Loading {
        "Refreshing process list…"
    } else {
        ""
    };
    ProcessSummary {
        total,
        mcp,
        foreign,
        unknown,
        show_count,
        show_legend: show_count,
        note,
    }
}

/// Stable canvas node id for one normalized AI process record (`processNodeId`).
pub fn process_node_id(process_id: &str) -> String {
    format!("process:{process_id}")
}

/// One flat, read-only canvas node for an AI process record (`buildProcessNode`).
pub fn build_process_node(process: &ProcessRecord, refreshing: bool) -> Node {
    let description = process_description(process);
    let status = match process.status {
        ProcessStatus::Working => NodeStatus::Working,
        ProcessStatus::Idle => NodeStatus::Idle,
        ProcessStatus::Unknown => NodeStatus::Unknown,
    };
    Node {
        id: process_node_id(&process.id),
        kind: NodeKind::Process,
        call_id: None,
        session_key: String::new(),
        parent_id: None,
        role: NodeRole::Process,
        title: process_display_name(process),
        subtitle: process_pid_label(process.pid),
        model: String::new(),
        effort: String::new(),
        access: String::new(),
        folder: String::new(),
        folder_full: String::new(),
        doing: description.clone(),
        prompt: String::new(),
        steps: 0.0,
        steps_label: String::new(),
        review_label: None,
        started_at: 0.0,
        ended_at: None,
        status,
        status_text: process_status_label(process.status).to_owned(),
        running: process.status == ProcessStatus::Working,
        order: 0.0,
        process_id: Some(process.id.clone()),
        provenance: process_source_label(process.source).to_owned(),
        source: Some(process.source),
        harness: process.harness.clone(),
        process_name: process.name.clone(),
        description,
        pid: process.pid,
        last_seen_at: process.last_seen_at,
        refreshing,
        program: String::new(),
        links: vec![],
        link_text: String::new(),
        process: Some(process.clone()),
    }
}

/// Synthetic process lane tree (`buildProcessLane`), ordered by stable record id.
pub fn build_process_lane(processes: &[ProcessRecord], state: ProcessState) -> Tree {
    let mut lane_state = match state {
        ProcessState::Loading => ProcessState::Loading,
        ProcessState::Unavailable => ProcessState::Unavailable,
        ProcessState::Empty => ProcessState::Empty,
        ProcessState::Ready => {
            if processes.is_empty() {
                ProcessState::Empty
            } else {
                ProcessState::Ready
            }
        }
    };
    let mut list: Vec<ProcessRecord> =
        if matches!(lane_state, ProcessState::Loading | ProcessState::Ready) {
            processes.to_vec()
        } else {
            Vec::new()
        };
    if lane_state == ProcessState::Ready && list.is_empty() {
        lane_state = ProcessState::Empty;
    }
    list.sort_by(|a, b| a.id.cmp(&b.id));
    let refreshing = lane_state == ProcessState::Loading;
    let nodes: Vec<Node> = list
        .iter()
        .map(|process| build_process_node(process, refreshing))
        .collect();
    Tree {
        key: PROCESS_LANE_KEY.to_owned(),
        root_id: None,
        nodes,
        lane: Some(PROCESS_LANE.to_owned()),
        state: Some(lane_state),
        refreshing,
        filtered: false,
        message: processes_state_message(lane_state, list.len()).to_owned(),
    }
}

/// `processLinkIds`: the canvas nodes that a process record names, whether they are on the canvas or not.
pub fn process_link_ids(process: &ProcessRecord) -> impl Iterator<Item = String> + '_ {
    let chats = process.chats.iter().map(|key| format!("session:{key}"));
    let calls = process.calls.iter().map(|id| format!("call:{id}"));
    chats.chain(calls)
}

/// `processLinkText`: what a process card says about the chats and helpers it is joined with.
fn process_link_text(nodes: &[&Node]) -> String {
    if let Some(helper) = nodes.iter().find(|node| node.kind == NodeKind::Call) {
        return format!("Runs {}", helper.title);
    }
    let open: Vec<&&Node> = nodes
        .iter()
        .filter(|node| node.status != NodeStatus::Closed)
        .collect();
    match (open.as_slice(), nodes.len()) {
        ([chat], _) => format!("Runs {}", chat.title),
        ([_, ..], _) => format!("Runs {} chats", open.len()),
        ([], 0) => String::new(),
        ([], 1) => "Ran 1 closed chat".to_owned(),
        ([], count) => format!("Ran {count} closed chats"),
    }
}

/// `linkProcesses`: join every process card with the chats and helpers it runs. The card says what it runs, the chat
/// names the PID of that card, and linked cards come first, in the order of their chats.
pub fn link_processes(trees: &mut [Tree]) {
    let is_lane = |tree: &Tree| tree.lane.as_deref() == Some(PROCESS_LANE);
    let mut shown: HashMap<&str, (usize, &Node)> = HashMap::new();
    let nodes = trees.iter().filter(|tree| !is_lane(tree));
    for (place, node) in nodes.flat_map(|tree| &tree.nodes).enumerate() {
        shown.insert(&node.id, (place, node));
    }
    let Some(lane) = trees.iter().find(|tree| is_lane(tree)) else {
        return;
    };

    let mut programs: HashMap<String, Option<String>> = HashMap::new();
    let mut cards: Vec<(usize, Node)> = Vec::with_capacity(lane.nodes.len());
    for card in &lane.nodes {
        let mut links = Vec::new();
        let mut linked = Vec::new();
        let mut first = usize::MAX;
        for id in card.process.iter().flat_map(process_link_ids) {
            let Some(&(place, node)) = shown.get(id.as_str()) else {
                continue;
            };
            first = first.min(place);
            linked.push(node);
            programs
                .entry(id.clone())
                .or_insert_with(|| card.pid.map(|_| card.subtitle.clone()));
            links.push(id);
        }
        let link_text = process_link_text(&linked);
        cards.push((
            first,
            Node {
                links,
                link_text,
                ..card.clone()
            },
        ));
    }
    cards.sort_by_key(|(first, _)| *first);

    for tree in trees {
        if is_lane(tree) {
            tree.nodes = cards.drain(..).map(|(_, card)| card).collect();
            continue;
        }
        for node in &mut tree.nodes {
            let Some(program) = programs
                .get(&node.id)
                .filter(|_| node.kind == NodeKind::Session)
            else {
                continue;
            };
            if node.status == NodeStatus::Closed {
                node.doing = "Chat closed · app still open".to_owned();
            } else {
                node.program = program.clone().unwrap_or_default();
            }
        }
    }
}

/// `filterTreesBySource`: hide session trees when mcp is off and filter the process lane by
/// the selected sources, marking it `filtered`.
pub fn filter_trees_by_source(mut trees: Vec<Tree>, sources: CanvasSources) -> Vec<Tree> {
    if sources.is_all() {
        return trees;
    }
    let is_lane = |tree: &Tree| tree.lane.as_deref() == Some(PROCESS_LANE);
    let keep_sessions = sources.contains(ProcessSource::Mcp);
    trees.retain(|tree| keep_sessions || is_lane(tree));
    for lane in trees.iter_mut().filter(|tree| is_lane(tree)) {
        let had_nodes = !lane.nodes.is_empty();
        lane.nodes
            .retain(|node| node.source.is_some_and(|source| sources.contains(source)));
        lane.filtered = true;
        if had_nodes
            && lane.nodes.is_empty()
            && matches!(
                lane.state,
                Some(ProcessState::Ready | ProcessState::Loading)
            )
        {
            lane.state = Some(ProcessState::Empty);
            lane.message = format!("No {} processes detected.", source_labels(sources));
        }
    }
    trees
}

fn source_labels(sources: CanvasSources) -> String {
    let labels: Vec<&str> = [
        ProcessSource::Mcp,
        ProcessSource::Foreign,
        ProcessSource::Unknown,
    ]
    .into_iter()
    .filter(|source| sources.contains(*source))
    .map(process_source_label)
    .collect();
    labels.join(" or ")
}

/// Deterministic UTC rendering of `lastSeenAt` for the read-only process inspector.
/// The browser uses `Date.toLocaleString()`; the native window avoids locale-dependent tests.
pub fn format_last_seen(ms: f64) -> Option<String> {
    if !ms.is_finite() || ms <= 0.0 {
        return None;
    }
    let total_sec = (ms / 1000.0).floor() as i64;
    let days = total_sec.div_euclid(86_400);
    let rem = total_sec.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    Some(format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02} UTC",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    ))
}

/// Howard Hinnant's `civil_from_days`: days since 1970-01-01 to a proleptic Gregorian date.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn truthy_number(value: f64) -> f64 {
    if value.is_finite() && value != 0.0 {
        value
    } else {
        0.0
    }
}

/// Printable ASCII punctuation in en-US ICU primary order, before digits and letters.
const COLLATION_PUNCTUATION: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";

/// Deterministic approximation of JavaScript `localeCompare` for mixed-case ASCII keys.
/// Non-ASCII characters sort after ASCII by Unicode scalar value, so they stay safe and
/// deterministic, but locale-specific accent ordering is not reproduced.
fn compare_locale_keys(a: &str, b: &str) -> Ordering {
    let mut left = a.chars();
    let mut right = b.chars();
    loop {
        match (left.next(), right.next()) {
            (Some(left_char), Some(right_char)) => {
                let order = collation_rank(left_char).cmp(&collation_rank(right_char));
                if order != Ordering::Equal {
                    return order;
                }
            }
            (Some(_), None) => return Ordering::Greater,
            (None, Some(_)) => return Ordering::Less,
            (None, None) => break,
        }
    }
    // JavaScript compares case only after the primary weights, lowercase before uppercase.
    for (left_char, right_char) in a.chars().zip(b.chars()) {
        let order = u8::from(left_char.is_ascii_uppercase())
            .cmp(&u8::from(right_char.is_ascii_uppercase()));
        if order != Ordering::Equal {
            return order;
        }
    }
    a.as_bytes().cmp(b.as_bytes())
}

fn collation_rank(character: char) -> u32 {
    let punctuation_len = COLLATION_PUNCTUATION.len() as u32;
    if let Some(index) = COLLATION_PUNCTUATION.find(character) {
        return index as u32;
    }
    if character.is_ascii_digit() {
        return punctuation_len + (character as u32 - '0' as u32);
    }
    if character.is_ascii_alphabetic() {
        let lower = character.to_ascii_lowercase() as u32;
        return punctuation_len + 10 + (lower - 'a' as u32);
    }
    punctuation_len + 36 + character as u32
}

fn status_label(status: NodeStatus) -> &'static str {
    match status {
        NodeStatus::Working => "working",
        NodeStatus::Done => "done",
        NodeStatus::Failed => "failed",
        NodeStatus::Timeout => "timed out",
        NodeStatus::Cancelled => "cancelled",
        NodeStatus::Stopped => "stopped",
        NodeStatus::Idle => "idle",
        NodeStatus::Closed => "closed",
        NodeStatus::Unknown => "unknown",
    }
}

fn call_status(call: &Call) -> NodeStatus {
    match &call.end {
        None => NodeStatus::Working,
        Some(end) => match end.status {
            EndStatus::Done => NodeStatus::Done,
            EndStatus::Failed => NodeStatus::Failed,
            EndStatus::Timeout => NodeStatus::Timeout,
            EndStatus::Cancelled => NodeStatus::Cancelled,
            EndStatus::Stopped => NodeStatus::Stopped,
        },
    }
}

fn role_for_call(call: &Call) -> NodeRole {
    if let Some(role) = call.info.role {
        return match role {
            Role::Reader => NodeRole::Reader,
            Role::Planner => NodeRole::Planner,
            Role::Implementor => NodeRole::Implementor,
            Role::Auditor => NodeRole::Auditor,
            Role::TestWriter => NodeRole::TestWriter,
            Role::Debloater => NodeRole::Debloater,
        };
    }
    if call.info.read_only == Some(false) {
        NodeRole::Implementor
    } else {
        NodeRole::Reader
    }
}

/// `roleLabel`: friendly role names for display, with unknown ids unchanged.
pub fn role_label(role: &str) -> &str {
    match role {
        "architect" => "Architect",
        "reader" => "Reader",
        "planner" => "Planner",
        "implementor" => "Implementor",
        "auditor" => "Auditor",
        "test-writer" => "Test Writer",
        "debloater" => "Debloater",
        "process" => "AI Process",
        other => other,
    }
}

fn access_label(read_only: Option<bool>) -> String {
    match read_only {
        Some(true) => "read only".to_string(),
        Some(false) => "can edit".to_string(),
        None => String::new(),
    }
}

fn format_call_title(call: &Call) -> String {
    if !call.info.title.is_empty() {
        call.info.title.clone()
    } else if !call.info.agent.is_empty() {
        call.info.agent.clone()
    } else {
        role_for_call(call).label().to_string()
    }
}

fn folder_short(folder: &str) -> String {
    if folder.trim().is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = folder
        .split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .collect();
    let start = parts.len().saturating_sub(2);
    parts
        .iter()
        .skip(start)
        .copied()
        .collect::<Vec<_>>()
        .join("/")
}

fn effective_session_status(session: &SessionRecord, calls_for_session: &[&Call]) -> NodeStatus {
    if calls_for_session.iter().any(|call| call.end.is_none()) {
        return NodeStatus::Working;
    }
    match session.status {
        SessionStatus::Working => NodeStatus::Working,
        SessionStatus::Closed => NodeStatus::Closed,
        SessionStatus::Idle => NodeStatus::Idle,
    }
}

fn is_call_in_filter(call: &Call, session: &SessionRecord, show: ShowMode) -> bool {
    match show {
        ShowMode::All => true,
        ShowMode::Active => call.end.is_none(),
        ShowMode::Task => {
            if call.end.is_none() {
                return true;
            }
            let Some(turn_at) = session.turn_at else {
                return true;
            };
            if !turn_at.is_finite() {
                return true;
            }
            let started = if call.info.started.is_finite() {
                call.info.started
            } else {
                0.0
            };
            started >= turn_at
        }
    }
}

/// `reviewLabel`: "Audit done · debloat skipped", or "" without a review.
pub fn review_label(review: Option<Review>) -> String {
    let Some(review) = review else {
        return String::new();
    };
    let word = |state: ReviewState| match state {
        ReviewState::Done => "done",
        ReviewState::Missing => "missing",
        ReviewState::Skipped => "skipped",
    };
    let audit = review.audit.map(|state| format!("audit {}", word(state)));
    let debloat = review
        .debloat
        .map(|state| format!("debloat {}", word(state)));
    let text = [audit, debloat]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ");
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn build_session_node(session: &SessionRecord, calls_for_session: &[&Call]) -> Node {
    let running_count = calls_for_session
        .iter()
        .filter(|call| call.end.is_none())
        .count();
    let status = effective_session_status(session, calls_for_session);
    let doing = if running_count > 0 {
        format!(
            "{running_count} {} running",
            if running_count == 1 {
                "helper"
            } else {
                "helpers"
            }
        )
    } else {
        match status {
            NodeStatus::Working => "Working on prompt".to_string(),
            NodeStatus::Closed => "Chat closed".to_string(),
            _ => "Waiting for prompt".to_string(),
        }
    };
    let subtitle = if session.title.is_empty() {
        harness_label(&session.harness)
    } else {
        session.title.clone()
    };
    let turn_start = session.turn_at.map(truthy_number).unwrap_or(0.0);
    let started_at = if turn_start != 0.0 {
        turn_start
    } else {
        truthy_number(session.started_at)
    };
    let ended_at = if status == NodeStatus::Working {
        None
    } else {
        let updated_at = truthy_number(session.updated_at);
        if updated_at != 0.0 {
            Some(updated_at)
        } else {
            None
        }
    };
    let steps = if session.turn > 0.0 {
        session.turn
    } else {
        0.0
    };
    Node {
        id: format!("session:{}", session.key),
        kind: NodeKind::Session,
        call_id: None,
        session_key: session.key.clone(),
        parent_id: None,
        role: NodeRole::Architect,
        title: "The Architect".to_string(),
        subtitle,
        model: session.model.clone().unwrap_or_default(),
        effort: session.effort.clone().unwrap_or_default(),
        access: String::new(),
        folder: folder_short(&session.folder),
        folder_full: session.folder.clone(),
        doing,
        prompt: session.prompt.clone().unwrap_or_default(),
        steps,
        steps_label: if session.turn == 1.0 {
            "1 task".to_string()
        } else {
            format!("{} tasks", session.turn)
        },
        review_label: Some(review_label(session.review)),
        started_at,
        ended_at,
        status,
        status_text: status_label(status).to_string(),
        running: status == NodeStatus::Working,
        order: truthy_number(session.started_at),
        process_id: None,
        provenance: String::new(),
        source: None,
        harness: String::new(),
        process_name: String::new(),
        description: String::new(),
        pid: None,
        last_seen_at: None,
        refreshing: false,
        program: String::new(),
        links: vec![],
        link_text: String::new(),
        process: None,
    }
}

fn build_call_node(call: &Call, parent_node_id: String, session_key: &str) -> Node {
    let status = call_status(call);
    let role = role_for_call(call);
    let running = call.end.is_none();
    let step_count = call.items.len();
    let doing = if !call.doing.is_empty() {
        call.doing.clone()
    } else if running {
        "Working…".to_string()
    } else if let Some(error) = call.end.as_ref().and_then(|end| {
        if end.error.is_empty() {
            None
        } else {
            Some(&end.error)
        }
    }) {
        error.split('\n').next().unwrap_or("").to_string()
    } else {
        status_label(status).to_string()
    };
    Node {
        id: format!("call:{}", call.id),
        kind: NodeKind::Call,
        call_id: Some(call.id.clone()),
        session_key: session_key.to_string(),
        parent_id: Some(parent_node_id),
        role,
        title: format_call_title(call),
        subtitle: if matches!(&call.info.panel, Some(panel) if !panel.is_empty()) {
            "panel".to_string()
        } else {
            String::new()
        },
        model: call.info.model.clone().unwrap_or_default(),
        effort: call.info.effort.clone().unwrap_or_default(),
        access: access_label(call.info.read_only),
        folder: folder_short(&call.info.folder),
        folder_full: call.info.folder.clone(),
        doing,
        prompt: call.info.prompt.clone(),
        steps: step_count as f64,
        review_label: None,
        steps_label: if step_count == 1 {
            "1 step".to_string()
        } else {
            format!("{step_count} steps")
        },
        started_at: truthy_number(call.info.started),
        ended_at: call.end.as_ref().map(|end| end.at),
        status,
        status_text: status_label(status).to_string(),
        running,
        order: call.order as f64,
        process_id: None,
        provenance: String::new(),
        source: None,
        harness: String::new(),
        process_name: String::new(),
        description: String::new(),
        pid: None,
        last_seen_at: None,
        refreshing: false,
        program: String::new(),
        links: vec![],
        link_text: String::new(),
        process: None,
    }
}

#[cfg(test)]
mod tests;
