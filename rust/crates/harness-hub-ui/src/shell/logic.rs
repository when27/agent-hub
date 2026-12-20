//! Plain state machines behind the window: start-up line, settings epochs, bounds reporting,
//! selection and cached trees. No egui type lives here so the rules can be tested directly.

use crate::client::{Startup, WindowBounds};
use crate::state::{Chat, HubState, Node, Tree, filter_collapsed};
use hub_protocol::{EndStatus, ItemState, Role, ShowMode};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Read};

pub const DEFAULT_WIDTH: f64 = 1180.0;
pub const DEFAULT_HEIGHT: f64 = 760.0;
pub const MIN_WIDTH: f64 = 480.0;
pub const MIN_HEIGHT: f64 = 320.0;

/// The longest startup line, without its line ending.
pub const STARTUP_LIMIT: usize = 4096;
pub const STARTUP_MISSING: &str = "The startup line is missing.";
pub const STARTUP_TOO_LONG: &str = "The startup line is too long.";
pub const STARTUP_NOT_TEXT: &str = "The startup line is not valid text.";
pub const STARTUP_READ_FAILED: &str = "Could not read the startup line.";

pub const BOUNDS_DELAY_MS: f64 = 1000.0;

pub fn now_unix_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// Read one line from `reader` (at most 4096 bytes without its line ending) and parse it as the
/// startup line. Errors are short sentences and never repeat the input, which contains the code.
pub fn read_startup(reader: &mut impl BufRead) -> Result<Startup, String> {
    let mut buf = Vec::new();
    // One extra byte for '\n' and one for the '\r' of CRLF; anything longer is too long anyway.
    let mut limited = (&mut *reader).take((STARTUP_LIMIT + 2) as u64);
    limited
        .read_until(b'\n', &mut buf)
        .map_err(|_| STARTUP_READ_FAILED.to_string())?;
    if buf.is_empty() {
        return Err(STARTUP_MISSING.to_string());
    }
    let end = buf
        .iter()
        .position(|&byte| byte == b'\n')
        .unwrap_or(buf.len());
    let line = &buf[..end];
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    if line.len() > STARTUP_LIMIT {
        return Err(STARTUP_TOO_LONG.to_string());
    }
    let text = std::str::from_utf8(line).map_err(|_| STARTUP_NOT_TEXT.to_string())?;
    Startup::parse(text)
}

/// A monitor in logical points, as the window reports bounds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MonitorRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

pub fn monitor_rect(x: i32, y: i32, w: u32, h: u32, scale: f64) -> Option<MonitorRect> {
    if !(scale.is_finite() && scale > 0.0) {
        return None;
    }
    Some(MonitorRect {
        x: f64::from(x) / scale,
        y: f64::from(y) / scale,
        w: f64::from(w) / scale,
        h: f64::from(h) / scale,
    })
}

/// `Math.round` in JavaScript: halves go towards positive infinity, and `-0` becomes `0`.
pub fn js_round(value: f64) -> f64 {
    let rounded = (value + 0.5).floor();
    if rounded == 0.0 { 0.0 } else { rounded }
}

/// Round observed window geometry the way the browser page does, dropping unusable values.
pub fn rounded_bounds(x: f64, y: f64, w: f64, h: f64) -> Option<WindowBounds> {
    if ![x, y, w, h].into_iter().all(|value| value.is_finite()) {
        return None;
    }
    let w = js_round(w);
    let h = js_round(h);
    if w <= 0.0 || h <= 0.0 {
        return None;
    }
    Some(WindowBounds {
        x: js_round(x),
        y: js_round(y),
        w,
        h,
    })
}

/// Drop saved bounds that do not touch any monitor. Unknown monitors keep the bounds as they are.
pub fn filter_bounds_for_monitors(
    bounds: Option<WindowBounds>,
    monitors: &[MonitorRect],
) -> Option<WindowBounds> {
    let bounds = bounds?;
    if monitors.is_empty() {
        return Some(bounds);
    }
    let visible = monitors.iter().any(|monitor| {
        bounds.x < monitor.x + monitor.w
            && bounds.x + bounds.w > monitor.x
            && bounds.y < monitor.y + monitor.h
            && bounds.y + bounds.h > monitor.y
    });
    if visible { Some(bounds) } else { None }
}

/// Top-left position that centres a window of `width` x `height` on a monitor.
pub fn center_in_monitor(monitor: &MonitorRect, width: f64, height: f64) -> (f64, f64) {
    let x = monitor.x + ((monitor.w - width) * 0.5).max(0.0);
    let y = monitor.y + ((monitor.h - height) * 0.5).max(0.0);
    (js_round(x), js_round(y))
}

/// egui's own `max_texture_dimension_2d` default, used when no wgpu render state is available.
pub const DEFAULT_MAX_TEXTURE_DIMENSION_2D: u32 = 8192;

/// Limit a restored window's inner size (in points) so its physical size (`size * scale factor`)
/// never exceeds the largest texture the created device can draw. Broken scale factors fall back
/// to 1, and the result is never below the minimum window size.
pub fn limit_inner_size(
    width: f64,
    height: f64,
    scale_factor: f64,
    max_texture_dimension_2d: u32,
) -> (f64, f64) {
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let limit = f64::from(max_texture_dimension_2d.max(1)) / scale;
    let fit = |value: f64, minimum: f64| {
        let value = if value.is_finite() { value } else { minimum };
        value.min(limit).max(minimum)
    };
    (fit(width, MIN_WIDTH), fit(height, MIN_HEIGHT))
}

pub const NARROW_WINDOW_WIDTH: f32 = 900.0;

/// Mirrors the page's `max-width: 900px` media query: the sidebar folds on the first measurement
/// and when the window crosses down through the limit, but never opens again by itself, so the
/// user can open it while the window stays narrow.
#[derive(Debug, Default)]
pub struct SidebarFolding {
    previous_width: Option<f32>,
}

impl SidebarFolding {
    /// True when the sidebar should be hidden for a window `width` points wide.
    pub fn observe(&mut self, width: f32) -> bool {
        let previous = self.previous_width.replace(width);
        width <= NARROW_WINDOW_WIDTH
            && match previous {
                None => true,
                Some(previous) => previous > NARROW_WINDOW_WIDTH,
            }
    }
}

// ---------------------------------------------------------------------------
// Settings

#[derive(Debug)]
struct PendingSave {
    key: &'static str,
    epoch: u64,
}

#[derive(Debug)]
struct Overlay {
    value: Value,
    /// Whether the stream needs no more patience: it reported this value since it was chosen, or
    /// sent everything again.
    confirmed: bool,
}

/// Per-setting counters like `saveSetting` and `settingEpochs` in `app.js`: an answer or a
/// broadcast from before the latest choice must not undo that choice.
#[derive(Debug, Default)]
pub struct SettingsTracker {
    epochs: HashMap<&'static str, u64>,
    pending: HashMap<&'static str, usize>,
    saves: HashMap<u64, PendingSave>,
    overlay: HashMap<&'static str, Overlay>,
    next_id: u64,
}

impl SettingsTracker {
    /// Record a new choice at once and return the save id and the value to send.
    pub fn choose(&mut self, key: &'static str, value: Value) -> (u64, Value) {
        let epoch = self.epochs.get(key).copied().unwrap_or(0) + 1;
        self.epochs.insert(key, epoch);
        *self.pending.entry(key).or_insert(0) += 1;
        self.next_id = self.next_id.saturating_add(1);
        let id = self.next_id;
        self.saves.insert(id, PendingSave { key, epoch });
        self.overlay.insert(
            key,
            Overlay {
                value: value.clone(),
                confirmed: false,
            },
        );
        (id, value)
    }

    /// A save was accepted. Returns the key when this answer belongs to the latest choice.
    pub fn on_saved(&mut self, id: u64) -> Option<&'static str> {
        let save = self.saves.remove(&id)?;
        self.decrement_pending(save.key);
        self.forget_confirmed_if_idle(save.key);
        let latest = self.epochs.get(save.key).copied().unwrap_or(0) == save.epoch;
        if latest { Some(save.key) } else { None }
    }

    /// A save failed. Only the latest choice is reverted; older failures are ignored.
    pub fn on_failed(&mut self, id: u64, message: String) -> Option<String> {
        let save = self.saves.remove(&id)?;
        self.decrement_pending(save.key);
        let latest = self.epochs.get(save.key).copied().unwrap_or(0) == save.epoch;
        if latest {
            self.overlay.remove(save.key);
            Some(message)
        } else {
            self.forget_confirmed_if_idle(save.key);
            None
        }
    }

    fn decrement_pending(&mut self, key: &'static str) {
        let remaining = match self.pending.get_mut(key) {
            Some(count) => {
                *count = count.saturating_sub(1);
                *count
            }
            None => return,
        };
        if remaining == 0 {
            self.pending.remove(key);
        }
    }

    fn forget_confirmed_if_idle(&mut self, key: &'static str) {
        let is_saving = self.pending.get(key).copied().unwrap_or(0) > 0;
        let confirmed = self
            .overlay
            .get(key)
            .is_some_and(|overlay| overlay.confirmed);
        if !is_saving && confirmed {
            self.overlay.remove(key);
        }
    }

    /// The server sent everything again after a lost connection, in which the report of a choice may
    /// have been lost too. A choice now stays only until its save is answered; the stream brings the rest.
    pub fn on_synced(&mut self) {
        let pending = &self.pending;
        self.overlay
            .retain(|key, _| pending.get(key).copied().unwrap_or(0) > 0);
        for overlay in self.overlay.values_mut() {
            overlay.confirmed = true;
        }
    }

    /// Call this for every message with settings. Mark a choice confirmed when the server reports it. A confirmed choice yields to the
    /// server's current value as soon as no save is running; until then it stays visible, so a
    /// stale broadcast from before the choice cannot undo it.
    pub fn reconcile(&mut self, key: &'static str, server: Value) {
        if let Some(overlay) = self.overlay.get_mut(key)
            && overlay.value == server
        {
            overlay.confirmed = true;
        }
        self.forget_confirmed_if_idle(key);
    }

    pub fn show(&self, server: ShowMode) -> ShowMode {
        self.overlay
            .get("show")
            .and_then(|overlay| parse_show(&overlay.value))
            .unwrap_or(server)
    }
}

fn parse_show(value: &Value) -> Option<ShowMode> {
    match value.as_str()? {
        "task" => Some(ShowMode::Task),
        "active" => Some(ShowMode::Active),
        "all" => Some(ShowMode::All),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Bounds reporting

#[derive(Debug, Clone, PartialEq)]
pub enum BoundsOutcome {
    Idle,
    Wait { after_ms: u64 },
    Report(WindowBounds),
}

/// Reports the window bounds one second after they last changed, never while minimized or
/// maximized (the caller passes `None` then) and only when they differ from the last report.
#[derive(Debug, Default)]
pub struct BoundsReporter {
    pending: Option<WindowBounds>,
    changed_at_ms: f64,
    last_reported: Option<WindowBounds>,
}

impl BoundsReporter {
    pub fn observe(&mut self, observed: Option<WindowBounds>, now_ms: f64) -> BoundsOutcome {
        let Some(bounds) = observed else {
            return BoundsOutcome::Idle;
        };
        if !valid_bounds(&bounds) {
            return BoundsOutcome::Idle;
        }
        if Some(bounds) == self.last_reported {
            self.pending = None;
            return BoundsOutcome::Idle;
        }
        if self.pending != Some(bounds) {
            self.pending = Some(bounds);
            self.changed_at_ms = now_ms;
        }
        let due_ms = self.changed_at_ms + BOUNDS_DELAY_MS;
        if now_ms >= due_ms {
            self.last_reported = Some(bounds);
            BoundsOutcome::Report(bounds)
        } else {
            let remaining = (due_ms - now_ms).ceil();
            let after_ms = if remaining >= 1.0 {
                remaining as u64
            } else {
                1
            };
            BoundsOutcome::Wait { after_ms }
        }
    }
}

fn valid_bounds(bounds: &WindowBounds) -> bool {
    [bounds.x, bounds.y, bounds.w, bounds.h]
        .into_iter()
        .all(|value| value.is_finite())
        && bounds.w > 0.0
        && bounds.h > 0.0
}

// ---------------------------------------------------------------------------
// Selection and cached trees

/// The selected node, the collapsed nodes and the trees built from the last state change.
#[derive(Debug, Default)]
pub struct ViewModel {
    selected: Option<String>,
    collapsed: HashSet<String>,
    state_revision: u64,
    collapsed_revision: u64,
    seen_state_revision: Option<u64>,
    cache_key: Option<(u64, ShowMode, u64)>,
    trees: Vec<Tree>,
    hidden_counts: HashMap<String, usize>,
    chats: Vec<Chat>,
    #[cfg(test)]
    rebuilds: u32,
}

impl ViewModel {
    pub fn on_state_changed(&mut self) {
        self.state_revision = self.state_revision.wrapping_add(1);
    }

    pub fn state_revision(&self) -> u64 {
        self.state_revision
    }

    pub fn select(&mut self, id: impl Into<String>) {
        self.selected = Some(id.into());
    }

    pub fn clear_selection(&mut self) {
        self.selected = None;
    }

    pub fn selected(&self) -> Option<&str> {
        self.selected.as_deref()
    }

    pub fn toggle_collapse(&mut self, id: &str) {
        if !self.collapsed.remove(id) {
            self.collapsed.insert(id.to_owned());
        }
        self.collapsed_revision = self.collapsed_revision.wrapping_add(1);
    }

    /// Rebuild the chat list and the trees only when the state, the show choice or the collapsed
    /// set changed. Also drops a selection whose node no longer exists.
    pub fn start_frame(&mut self, state: &HubState, show: ShowMode, now_ms: f64) {
        if self.seen_state_revision != Some(self.state_revision) {
            self.seen_state_revision = Some(self.state_revision);
            if let Some(id) = self.selected.clone()
                && !node_exists(state, &id, now_ms)
            {
                self.selected = None;
            }
            self.chats = state.chats(now_ms);
        }
        let key = (self.state_revision, show, self.collapsed_revision);
        if self.cache_key != Some(key) {
            let trees = state.visible_trees(show, now_ms);
            let (trees, hidden_counts) = filter_collapsed(&trees, &self.collapsed);
            self.trees = trees;
            self.hidden_counts = hidden_counts;
            self.cache_key = Some(key);
            #[cfg(test)]
            {
                self.rebuilds = self.rebuilds.saturating_add(1);
            }
        }
    }

    pub fn trees(&self) -> &[Tree] {
        &self.trees
    }

    pub fn hidden_counts(&self) -> &HashMap<String, usize> {
        &self.hidden_counts
    }

    pub fn chats(&self) -> &[Chat] {
        &self.chats
    }

    #[cfg(test)]
    pub fn rebuild_count(&self) -> u32 {
        self.rebuilds
    }
}

pub fn node_exists(state: &HubState, node_id: &str, now_ms: f64) -> bool {
    if let Some(call_id) = node_id.strip_prefix("call:") {
        return state.call(call_id).is_some();
    }
    if let Some(key) = node_id.strip_prefix("session:") {
        return state
            .chats(now_ms)
            .iter()
            .any(|chat| chat.key.as_str() == key);
    }
    false
}

/// Finds a node in `visible_trees(All)`, cached per state revision so an open inspector does not
/// rebuild the full tree list every frame.
#[derive(Debug, Default)]
pub struct NodeLookup {
    key: Option<(u64, String)>,
    node: Option<Node>,
}

impl NodeLookup {
    pub fn get(
        &mut self,
        state: &HubState,
        node_id: &str,
        revision: u64,
        now_ms: f64,
    ) -> Option<&Node> {
        let fresh = match &self.key {
            Some((seen_revision, seen_id)) => {
                *seen_revision == revision && seen_id.as_str() == node_id
            }
            None => false,
        };
        if !fresh {
            self.node = state
                .visible_trees(ShowMode::All, now_ms)
                .into_iter()
                .flat_map(|tree| tree.nodes)
                .find(|node| node.id == node_id);
            self.key = Some((revision, node_id.to_owned()));
        }
        self.node.as_ref()
    }
}

// ---------------------------------------------------------------------------
// Text helpers shared by the panels

/// Whether the last step is a text that repeats the final answer, which the page hides.
pub fn has_hidden_last_text(call: &crate::state::Call) -> bool {
    let Some(end) = &call.end else {
        return false;
    };
    if end.answer.is_empty() {
        return false;
    }
    let Some(last) = call.items.last() else {
        return false;
    };
    if last.kind != hub_protocol::ItemKind::Text {
        return false;
    }
    let shown = last.text.trim();
    let answer = end.answer.trim();
    !shown.is_empty() && shown == answer
}

pub fn call_role(call: &crate::state::Call) -> &'static str {
    match call.info.role {
        Some(Role::Reader) => "reader",
        Some(Role::Planner) => "planner",
        Some(Role::Implementor) => "implementor",
        Some(Role::Auditor) => "auditor",
        None if call.info.read_only == Some(false) => "implementor",
        None => "reader",
    }
}

pub fn access_label(read_only: Option<bool>) -> &'static str {
    match read_only {
        Some(true) => "read only",
        Some(false) => "can edit",
        None => "",
    }
}

pub fn format_call_title(call: &crate::state::Call) -> String {
    if !call.info.title.is_empty() {
        call.info.title.clone()
    } else if !call.info.agent.is_empty() {
        call.info.agent.clone()
    } else {
        call_role(call).to_owned()
    }
}

pub fn end_status_label(status: EndStatus) -> &'static str {
    match status {
        EndStatus::Done => "done",
        EndStatus::Failed => "failed",
        EndStatus::Timeout => "timed out",
        EndStatus::Cancelled => "cancelled",
        EndStatus::Stopped => "stopped",
    }
}

pub fn call_status_label(call: &crate::state::Call) -> &'static str {
    match &call.end {
        None => "working",
        Some(end) => end_status_label(end.status),
    }
}

/// A finished call has no running step, even when its last message never said so.
pub fn tool_state_label(state: Option<ItemState>, ended: bool) -> &'static str {
    match state {
        Some(ItemState::Running) if ended => "done",
        Some(ItemState::Running) => "running",
        Some(ItemState::Failed) => "failed",
        Some(ItemState::Done) | None => "done",
    }
}

pub fn first_line(text: &str) -> &str {
    text.lines().next().unwrap_or("").trim()
}

/// The first `max_chars` characters of `text` and whether anything was cut off.
pub fn preview_chars(text: &str, max_chars: usize) -> (&str, bool) {
    match text.char_indices().nth(max_chars) {
        Some((index, _)) => (&text[..index], true),
        None => (text, false),
    }
}
