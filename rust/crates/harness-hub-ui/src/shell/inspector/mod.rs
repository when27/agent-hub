//! The resizable right panel: details of the selected chat or helper.

use super::logic;
use super::style;
use crate::state::{Call, HubState, Item, Node, NodeKind, NodeStatus, process_link_ids};
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Color32, CornerRadius, Layout, Margin, RichText, ScrollArea, Stroke};
use hub_protocol::{EndStatus, ItemKind, ProcessRecord, ProcessStatus};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::time::Duration;

pub const INSPECTOR_WIDTH: f32 = 380.0;
pub const INSPECTOR_MIN_WIDTH: f32 = 300.0;
pub const INSPECTOR_MAX_WIDTH: f32 = 720.0;
/// Width of the label column, so all values start at the same place.
const LABEL_WIDTH: f32 = 64.0;
/// How often the running time of the shown helper is drawn again.
const ELAPSED_TICK: Duration = Duration::from_secs(1);
/// Distance from the bottom that still counts as following the latest output.
const STICK_BOTTOM_PX: f32 = 40.0;
const COPY_FEEDBACK_MS: f64 = 1200.0;
const JUMP_ROW_HEIGHT: f32 = 30.0;

#[derive(Debug, Default)]
pub struct InspectorAction {
    pub close: bool,
    /// A parent, child or sibling node the user jumped to.
    pub select: Option<String>,
    pub locate: bool,
    pub reset_position: bool,
}

pub enum InspectorTarget<'a> {
    Chat {
        id: &'a str,
        node: &'a Node,
    },
    Helper {
        id: &'a str,
        call: &'a Call,
    },
    Process {
        id: &'a str,
        process: &'a hub_protocol::ProcessRecord,
    },
}

impl InspectorTarget<'_> {
    pub fn id(&self) -> &str {
        match self {
            Self::Chat { id, .. } => id,
            Self::Helper { id, .. } => id,
            Self::Process { id, .. } => id,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum StepKind {
    #[default]
    All,
    Tool,
    Thinking,
    Error,
}

impl StepKind {
    const ALL: [Self; 4] = [Self::All, Self::Tool, Self::Thinking, Self::Error];

    fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Tool => "Tools",
            Self::Thinking => "Thinking",
            Self::Error => "Errors",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct CopyFeedback {
    label: &'static str,
    until_ms: f64,
}

#[derive(Debug, Clone, PartialEq)]
struct NavEntry {
    id: String,
    title: String,
    role: &'static str,
    /// The model of a helper, the folder of a chat or the PID of a process.
    detail: String,
    status_text: String,
    status: NodeStatus,
    running: bool,
    order: f64,
}

impl NavEntry {
    fn from_node(node: &Node) -> Self {
        Self {
            id: node.id.clone(),
            title: node.title.clone(),
            role: node.role.id(),
            detail: nav_detail(node).to_owned(),
            status_text: node.status_text.clone(),
            status: node.status,
            running: node.running,
            order: node.order,
        }
    }

    fn from_process(process: &ProcessRecord) -> Self {
        Self {
            id: crate::state::process_node_id(&process.id),
            title: crate::state::process_display_name(process),
            role: "process",
            detail: crate::state::process_pid_label(process.pid),
            status_text: crate::state::process_status_label(process.status).to_owned(),
            status: match process.status {
                ProcessStatus::Working => NodeStatus::Working,
                ProcessStatus::Idle => NodeStatus::Idle,
                ProcessStatus::Unknown => NodeStatus::Unknown,
            },
            running: process.status == ProcessStatus::Working,
            order: 0.0,
        }
    }

    fn matches_node(&self, node: &Node) -> bool {
        self.id == node.id
            && self.title == node.title
            && self.role == node.role.id()
            && self.detail == nav_detail(node)
            && self.status_text == node.status_text
            && self.status == node.status
            && self.running == node.running
            && self.order == node.order
    }
}

fn nav_detail(node: &Node) -> &str {
    match node.kind {
        NodeKind::Call => &node.model,
        NodeKind::Session => &node.folder,
    }
}

/// For a process the chats and helpers it runs, for a chat or helper the process that runs it.
fn linked_entries(
    state: &crate::state::HubState,
    trees: &[crate::state::Tree],
    selected: &str,
) -> Vec<NavEntry> {
    if let Some(process_id) = selected.strip_prefix("process:") {
        let Some(process) = state.process(process_id) else {
            return Vec::new();
        };
        return process_link_ids(process)
            .filter_map(|id| find_selected(trees, &id))
            .map(|(_, node)| NavEntry::from_node(node))
            .collect();
    }
    let runs =
        |process: &&hub_protocol::ProcessRecord| process_link_ids(process).any(|id| id == selected);
    state
        .processes
        .iter()
        .filter(runs)
        .map(NavEntry::from_process)
        .collect()
}

#[derive(Debug, Default, Clone, PartialEq)]
struct Navigation {
    selected: String,
    parent: Option<String>,
    prev: Option<String>,
    next: Option<String>,
    /// All helper calls of the selected chat, ordered like `getSessionHelpers`.
    helpers: Vec<NavEntry>,
    /// The program that runs a chat or helper, or what a program runs.
    linked: Vec<NavEntry>,
}

impl Navigation {
    fn from_trees(
        state: &crate::state::HubState,
        trees: &[crate::state::Tree],
        selected: &str,
    ) -> Self {
        let mut navigation = Self {
            selected: selected.to_owned(),
            linked: linked_entries(state, trees, selected),
            ..Self::default()
        };
        let Some((tree, node)) = find_selected(trees, selected) else {
            return navigation;
        };
        if node.kind == NodeKind::Session {
            let mut helpers: Vec<NavEntry> = tree
                .nodes
                .iter()
                .filter(|other| other.id != node.id)
                .map(NavEntry::from_node)
                .collect();
            helpers.sort_by(|a, b| {
                b.running
                    .cmp(&a.running)
                    .then_with(|| b.order.partial_cmp(&a.order).unwrap_or(Ordering::Equal))
            });
            navigation.helpers = helpers;
            return navigation;
        }

        navigation.parent = parent_of(trees, tree, node).map(str::to_owned);
        if let Some(call_id) = node.call_id.as_deref() {
            let (prev, next) = call_sibling_links(state, call_id);
            navigation.prev = prev;
            navigation.next = next;
        }
        navigation
    }

    /// Whether the cached navigation still describes the same selected node, helpers and processes.
    fn matches(
        &self,
        state: &crate::state::HubState,
        trees: &[crate::state::Tree],
        selected: &str,
    ) -> bool {
        if self.selected != selected || self.linked != linked_entries(state, trees, selected) {
            return false;
        }
        let Some((tree, node)) = find_selected(trees, selected) else {
            return self.parent.is_none()
                && self.prev.is_none()
                && self.next.is_none()
                && self.helpers.is_empty();
        };
        match node.kind {
            NodeKind::Session => {
                if self.parent.is_some() || self.prev.is_some() || self.next.is_some() {
                    return false;
                }
                let count = tree
                    .nodes
                    .iter()
                    .filter(|other| other.id != node.id)
                    .count();
                if count != self.helpers.len() {
                    return false;
                }
                tree.nodes
                    .iter()
                    .filter(|other| other.id != node.id)
                    .all(|other| self.helpers.iter().any(|entry| entry.matches_node(other)))
            }
            NodeKind::Call => {
                if !self.helpers.is_empty() {
                    return false;
                }
                let parent = parent_of(trees, tree, node);
                let (prev, next) = node
                    .call_id
                    .as_deref()
                    .map(|call_id| call_sibling_links(state, call_id))
                    .unwrap_or((None, None));
                self.parent.as_deref() == parent && self.prev == prev && self.next == next
            }
        }
    }
}

fn find_selected<'a>(
    trees: &'a [crate::state::Tree],
    selected: &str,
) -> Option<(&'a crate::state::Tree, &'a Node)> {
    trees.iter().find_map(|tree| {
        tree.nodes
            .iter()
            .find(|node| node.id == selected)
            .map(|node| (tree, node))
    })
}

fn node_exists(trees: &[crate::state::Tree], id: &str) -> bool {
    trees
        .iter()
        .any(|tree| tree.nodes.iter().any(|node| node.id == id))
}

fn parent_of<'a>(
    trees: &'a [crate::state::Tree],
    tree: &'a crate::state::Tree,
    node: &'a Node,
) -> Option<&'a str> {
    let direct = node
        .parent_id
        .as_deref()
        .filter(|id| !id.is_empty() && *id != node.id.as_str() && node_exists(trees, id));
    if direct.is_some() {
        return direct;
    }
    match tree.root_id.as_deref() {
        Some(root_id) if root_id != node.id && node_exists(trees, root_id) => Some(root_id),
        _ => None,
    }
}

/// Previous and next calls in the same sibling group as `call_id`, as node ids.
fn call_sibling_links(
    state: &crate::state::HubState,
    call_id: &str,
) -> (Option<String>, Option<String>) {
    let siblings = state.sibling_call_ids(call_id);
    let Some(index) = siblings.iter().position(|other| other == call_id) else {
        return (None, None);
    };
    let prev = index
        .checked_sub(1)
        .and_then(|previous| siblings.get(previous))
        .map(|id| format!("call:{id}"));
    let next = siblings.get(index + 1).map(|id| format!("call:{id}"));
    (prev, next)
}

/// Interaction state that outlives a frame.
#[derive(Debug, Default)]
pub struct InspectorState {
    thinking_open: HashMap<String, bool>,
    thinking_all_open: bool,
    shown: Option<String>,
    /// Bumped on every switch, so each node's scroll areas start fresh at the bottom.
    generation: u64,
    step_filter_text: String,
    step_kind: StepKind,
    navigation: Navigation,
    jump_requested: bool,
    jump_visible: bool,
    copy_feedback: HashMap<String, CopyFeedback>,
}

impl InspectorState {
    fn begin(&mut self, id: &str) {
        if self.shown.as_deref() != Some(id) {
            self.shown = Some(id.to_owned());
            self.step_filter_text.clear();
            self.step_kind = StepKind::All;
            self.thinking_all_open = false;
            self.jump_requested = false;
            self.jump_visible = false;
            self.copy_feedback.clear();
            self.generation = self.generation.wrapping_add(1);
        }
    }

    /// Nothing is selected any more, so even the same node starts fresh at the bottom next time.
    pub fn close(&mut self) {
        self.shown = None;
    }

    /// Refresh the parent, sibling and helper links for `selected` from the current state and trees.
    pub fn set_navigation(
        &mut self,
        state: &crate::state::HubState,
        trees: &[crate::state::Tree],
        selected: &str,
    ) {
        if !self.navigation.matches(state, trees, selected) {
            self.navigation = Navigation::from_trees(state, trees, selected);
        }
    }

    /// The previous or next sibling of the selected node, for the `[` and `]` shortcuts.
    pub fn sibling(&self, next: bool) -> Option<String> {
        if self.navigation.selected.starts_with("process:") {
            return None;
        }
        if next {
            self.navigation.next.clone()
        } else {
            self.navigation.prev.clone()
        }
    }

    fn navigation_for(&self, id: &str) -> Option<&Navigation> {
        (self.navigation.selected == id).then_some(&self.navigation)
    }

    fn copy_label(&self, key: &str, idle: &str, now_ms: f64) -> String {
        match self.copy_feedback.get(key) {
            Some(feedback) if now_ms < feedback.until_ms => feedback.label.to_owned(),
            _ => idle.to_owned(),
        }
    }

    fn set_copy_feedback(&mut self, key: &str, label: &'static str, now_ms: f64) {
        self.copy_feedback.insert(
            key.to_owned(),
            CopyFeedback {
                label,
                until_ms: now_ms + COPY_FEEDBACK_MS,
            },
        );
    }

    fn copy_text(&mut self, ui: &egui::Ui, key: &str, text: &str, now_ms: f64) {
        if text.is_empty() {
            self.set_copy_feedback(key, "Empty", now_ms);
        } else {
            ui.ctx().copy_text(text.to_owned());
            self.set_copy_feedback(key, "Copied", now_ms);
        }
        ui.ctx()
            .request_repaint_after(Duration::from_millis(COPY_FEEDBACK_MS as u64));
    }

    fn is_thinking_open(&self, key: &str) -> bool {
        self.thinking_open
            .get(key)
            .copied()
            .unwrap_or(self.thinking_all_open)
    }
}

pub fn panel(
    ui: &mut egui::Ui,
    palette: &Palette,
    target: InspectorTarget<'_>,
    now_ms: f64,
    state: &mut InspectorState,
) -> InspectorAction {
    let id = target.id().to_owned();
    state.begin(&id);
    let mut action = InspectorAction::default();
    egui::Panel::right("inspector")
        .resizable(true)
        .default_size(INSPECTOR_WIDTH)
        .min_size(INSPECTOR_MIN_WIDTH)
        .max_size(INSPECTOR_MAX_WIDTH)
        .frame(
            egui::Frame::new()
                .fill(palette.surface)
                .inner_margin(Margin::ZERO),
        )
        .show(ui, |ui| {
            action = contents(ui, palette, &target, now_ms, state);
        });
    action
}

fn contents(
    ui: &mut egui::Ui,
    palette: &Palette,
    target: &InspectorTarget<'_>,
    now_ms: f64,
    state: &mut InspectorState,
) -> InspectorAction {
    let mut action = InspectorAction::default();
    match target {
        InspectorTarget::Chat { id, node } => {
            action.close = header(
                ui,
                palette,
                crate::state::role_label("architect"),
                &node.title,
                palette.role_architect,
            );
            ui.separator();
            toolbar(ui, palette, target, now_ms, state, &mut action);
            ui.separator();
            let id = *id;
            let show_jump = state.jump_visible;
            let jump_to_latest = std::mem::take(&mut state.jump_requested);
            let mut scroll = ScrollArea::vertical()
                .id_salt(("inspector_scroll", id, state.generation))
                .auto_shrink([false, false])
                .stick_to_bottom(true);
            if show_jump {
                scroll = scroll.max_height((ui.available_height() - JUMP_ROW_HEIGHT).max(1.0));
            }
            let output = scroll.show(ui, |ui| {
                let (helpers, linked) = match state.navigation_for(id) {
                    Some(navigation) => (&navigation.helpers[..], &navigation.linked[..]),
                    None => (&[][..], &[][..]),
                };
                padded(ui, |ui| {
                    chat_contents(ui, palette, node, helpers, linked, &mut action)
                });
                if jump_to_latest {
                    ui.scroll_to_cursor_animation(
                        Some(egui::Align::BOTTOM),
                        egui::style::ScrollAnimation::none(),
                    );
                }
            });
            state.jump_visible = jump_visible(&output);
            if show_jump {
                jump_button(ui, palette, state);
            }
        }
        InspectorTarget::Helper { id, call } => {
            let call = *call;
            let role = logic::call_role(call);
            let role_name = crate::state::role_label(role);
            let title = logic::format_call_title(call);
            action.close = header(
                ui,
                palette,
                role_name,
                &title,
                style::role_color(palette, role),
            );
            ui.separator();
            toolbar(ui, palette, target, now_ms, state, &mut action);
            ui.separator();
            let id = *id;
            let show_jump = state.jump_visible;
            let jump_to_latest = std::mem::take(&mut state.jump_requested);
            let mut scroll = ScrollArea::vertical()
                .id_salt(("inspector_scroll", id, state.generation))
                .auto_shrink([false, false])
                .stick_to_bottom(true);
            if show_jump {
                scroll = scroll.max_height((ui.available_height() - JUMP_ROW_HEIGHT).max(1.0));
            }
            let output = scroll.show(ui, |ui| {
                let programs = state
                    .navigation_for(id)
                    .map(|navigation| navigation.linked.clone())
                    .unwrap_or_default();
                padded(ui, |ui| {
                    helper_contents(ui, palette, call, &programs, now_ms, state, &mut action)
                });
                if jump_to_latest {
                    ui.scroll_to_cursor_animation(
                        Some(egui::Align::BOTTOM),
                        egui::style::ScrollAnimation::none(),
                    );
                }
            });
            state.jump_visible = jump_visible(&output);
            if show_jump {
                jump_button(ui, palette, state);
            }
        }
        InspectorTarget::Process { id, process } => {
            let process = *process;
            let title = crate::state::process_display_name(process);
            action.close = header(
                ui,
                palette,
                crate::state::role_label("process"),
                &title,
                palette.role_process,
            );
            ui.separator();
            toolbar(ui, palette, target, now_ms, state, &mut action);
            ui.separator();
            let id = *id;
            ScrollArea::vertical()
                .id_salt(("inspector_scroll", id, state.generation))
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    padded(ui, |ui| {
                        process_contents(ui, palette, process);
                        let linked = state.navigation_for(id).map_or(&[][..], |nav| &nav.linked);
                        if !linked.is_empty() {
                            ui.add_space(10.0);
                            section_label(ui, palette, "Runs these cards");
                            links(ui, palette, linked, &mut action);
                        }
                    });
                });
        }
    }
    action
}

fn toolbar(
    ui: &mut egui::Ui,
    palette: &Palette,
    target: &InspectorTarget<'_>,
    now_ms: f64,
    state: &mut InspectorState,
    action: &mut InspectorAction,
) {
    let (parent, prev, next) = match state.navigation_for(target.id()) {
        Some(navigation) => (
            navigation.parent.clone(),
            navigation.prev.clone(),
            navigation.next.clone(),
        ),
        None => (None, None, None),
    };
    let copy_label = state.copy_label("copy_md", "Copy MD", now_ms);
    let is_program =
        matches!(target, InspectorTarget::Process { .. }) || target.id().starts_with("process:");
    egui::Frame::new()
        .fill(palette.surface_subtle)
        .inner_margin(Margin::symmetric(10, 6))
        .show(ui, |ui| {
            ui.horizontal_wrapped(|ui| {
                if toolbar_button(
                    ui,
                    "↑ Parent",
                    parent.is_some(),
                    if parent.is_some() {
                        "Open parent node"
                    } else {
                        "No parent node"
                    },
                ) {
                    action.select = parent.clone();
                }
                if toolbar_button(
                    ui,
                    "← Prev",
                    prev.is_some(),
                    if prev.is_some() {
                        "Previous sibling ([)"
                    } else {
                        "No previous sibling"
                    },
                ) {
                    action.select = prev.clone();
                }
                if toolbar_button(
                    ui,
                    "Next →",
                    next.is_some(),
                    if next.is_some() {
                        "Next sibling (])"
                    } else {
                        "No next sibling"
                    },
                ) {
                    action.select = next.clone();
                }
                if toolbar_button(ui, "Locate", !is_program, "Center on node") {
                    action.locate = true;
                }
                if toolbar_button(ui, "Reset pos", !is_program, "Reset node position") {
                    action.reset_position = true;
                }
                if toolbar_button(ui, &copy_label, !is_program, "Copy Markdown summary") {
                    let markdown = build_markdown(target, &state.navigation, now_ms);
                    state.copy_text(ui, "copy_md", &markdown, now_ms);
                }
            });
        });
}

fn toolbar_button(ui: &mut egui::Ui, label: &str, enabled: bool, tooltip: &str) -> bool {
    ui.add_enabled(enabled, egui::Button::new(RichText::new(label).size(10.5)))
        .on_hover_text(tooltip)
        .clicked()
}

fn jump_visible(output: &egui::containers::scroll_area::ScrollAreaOutput<()>) -> bool {
    let max_offset = (output.content_size.y - output.inner_rect.height()).max(0.0);
    let offset = output.state.clamped_offset().y;
    max_offset > STICK_BOTTOM_PX && max_offset - offset > STICK_BOTTOM_PX
}

fn jump_button(ui: &mut egui::Ui, palette: &Palette, state: &mut InspectorState) {
    ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
        ui.add_space(8.0);
        let button = egui::Button::new(
            RichText::new("Jump to latest")
                .size(11.5)
                .strong()
                .color(palette.accent_fg),
        )
        .fill(palette.accent)
        .stroke(Stroke::new(1.0, palette.accent));
        if ui
            .add(button)
            .on_hover_text("Scroll to the newest output")
            .clicked()
        {
            state.jump_requested = true;
            state.jump_visible = false;
            ui.ctx().request_repaint();
        }
    });
}

fn padded(ui: &mut egui::Ui, add_contents: impl FnOnce(&mut egui::Ui)) {
    egui::Frame::new()
        .inner_margin(Margin {
            left: 14,
            right: 14,
            top: 10,
            bottom: 20,
        })
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add_contents(ui);
        });
}

fn header(
    ui: &mut egui::Ui,
    palette: &Palette,
    role: &str,
    title: &str,
    role_color: Color32,
) -> bool {
    let mut close = false;
    egui::Frame::new()
        .inner_margin(Margin {
            left: 14,
            right: 10,
            top: 10,
            bottom: 8,
        })
        .show(ui, |ui| {
            ui.horizontal_top(|ui| {
                let text_width = (ui.available_width() - 64.0).max(60.0);
                ui.allocate_ui_with_layout(
                    egui::vec2(text_width, 0.0),
                    Layout::top_down(egui::Align::Min),
                    |ui| {
                        // Without this the column shrinks to its text and the button moves next to it.
                        ui.set_min_width(text_width);
                        ui.add(
                            egui::Label::new(
                                RichText::new(format!("«{role}»"))
                                    .monospace()
                                    .size(11.0)
                                    .strong()
                                    .color(role_color),
                            )
                            .selectable(false),
                        );
                        ui.add(
                            egui::Label::new(
                                RichText::new(title).size(14.5).strong().color(palette.fg),
                            )
                            .wrap()
                            .selectable(true),
                        );
                    },
                );
                if ui
                    .add(egui::Button::new(RichText::new("Close").size(11.5)))
                    .on_hover_text("Close (Esc)")
                    .clicked()
                {
                    close = true;
                }
            });
        });
    close
}

fn chat_contents(
    ui: &mut egui::Ui,
    palette: &Palette,
    node: &Node,
    helpers: &[NavEntry],
    programs: &[NavEntry],
    action: &mut InspectorAction,
) {
    meta_row(ui, palette, "Harness", dash(&node.app_title));
    meta_row(ui, palette, "Model", dash(&node.model));
    meta_row(ui, palette, "Effort", dash(&node.effort));
    let folder = if !node.folder_full.is_empty() {
        &node.folder_full
    } else {
        &node.folder
    };
    meta_row(ui, palette, "Folder", dash(folder));
    meta_row(ui, palette, "Status", dash(&node.status_text));
    let tasks = node.steps.max(0.0).trunc() as i64;
    meta_row(ui, palette, "Tasks", &tasks.to_string());
    if let Some(review) = node
        .review_label
        .as_deref()
        .filter(|label| !label.is_empty())
    {
        meta_row(ui, palette, "Review", review);
    }

    if !node.prompt.is_empty() {
        ui.add_space(10.0);
        section_label(ui, palette, "Last prompt");
        text_box(ui, palette.surface_subtle, palette.border, |ui| {
            text_block(ui, &node.prompt, 12.5, palette.fg, false);
        });
    }

    if !programs.is_empty() {
        ui.add_space(10.0);
        let label = if node.status == NodeStatus::Closed {
            "Ran in this app"
        } else {
            "Runs in this program"
        };
        section_label(ui, palette, label);
        links(ui, palette, programs, action);
    }

    ui.add_space(10.0);
    section_label(ui, palette, &format!("Helpers ({})", helpers.len()));
    if helpers.is_empty() {
        boxed_note(ui, palette, "No helper calls yet.");
    } else {
        links(ui, palette, helpers, action);
    }
}

/// One button per card; a click opens that card.
fn links(ui: &mut egui::Ui, palette: &Palette, entries: &[NavEntry], action: &mut InspectorAction) {
    for entry in entries {
        if helper_link(ui, palette, entry) {
            action.select = Some(entry.id.clone());
        }
        ui.add_space(4.0);
    }
}

/// Compact read-only details for an AI program: no prompt, steps, or call controls.
fn process_contents(ui: &mut egui::Ui, palette: &Palette, process: &hub_protocol::ProcessRecord) {
    meta_row(
        ui,
        palette,
        "Provenance",
        crate::state::process_source_label(process.source),
    );
    meta_row(
        ui,
        palette,
        "PID",
        &crate::state::process_pid_label(process.pid),
    );
    meta_row(
        ui,
        palette,
        "Status",
        crate::state::process_status_label(process.status),
    );
    if let Some(seen) = process
        .last_seen_at
        .and_then(crate::state::format_last_seen)
    {
        meta_row(ui, palette, "Last seen", &seen);
    }
    ui.add_space(10.0);
    section_label(ui, palette, "Description");
    text_box(ui, palette.surface_subtle, palette.border, |ui| {
        text_block(
            ui,
            &crate::state::process_description(process),
            12.5,
            palette.fg,
            false,
        );
    });
}

fn helper_link(ui: &mut egui::Ui, palette: &Palette, entry: &NavEntry) -> bool {
    let frame = egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::symmetric(8, 5))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal_top(|ui| {
                let status_width = 64.0;
                let main_width = (ui.available_width() - status_width).max(40.0);
                ui.allocate_ui_with_layout(
                    egui::vec2(main_width, 0.0),
                    Layout::top_down(egui::Align::Min),
                    |ui| {
                        ui.set_min_width(main_width);
                        ui.add(
                            egui::Label::new(
                                RichText::new(&entry.title)
                                    .size(12.0)
                                    .strong()
                                    .color(palette.fg),
                            )
                            .truncate()
                            .selectable(false),
                        );
                        let role_label = crate::state::role_label(entry.role);
                        let role_detail = if entry.detail.is_empty() {
                            format!("«{role_label}»")
                        } else {
                            format!("«{role_label}» · {}", entry.detail)
                        };
                        ui.add(
                            egui::Label::new(
                                RichText::new(role_detail)
                                    .size(10.5)
                                    .color(style::role_color(palette, entry.role)),
                            )
                            .truncate()
                            .selectable(false),
                        );
                    },
                );
                ui.with_layout(Layout::right_to_left(egui::Align::Min), |ui| {
                    ui.add(
                        egui::Label::new(
                            RichText::new(&entry.status_text)
                                .size(10.5)
                                .color(style::status_color(palette, entry.status)),
                        )
                        .selectable(false),
                    );
                });
            });
        });
    frame.response.interact(egui::Sense::click()).clicked()
}

fn helper_contents(
    ui: &mut egui::Ui,
    palette: &Palette,
    call: &Call,
    programs: &[NavEntry],
    now_ms: f64,
    state: &mut InspectorState,
    action: &mut InspectorAction,
) {
    let role = logic::call_role(call);
    let status = logic::call_status_label(call);
    let elapsed = crate::state::format_elapsed(
        call.info.started,
        call.end.as_ref().map(|end| end.at),
        now_ms,
    );
    let asked_by = if call.info.caller.is_empty() {
        String::new()
    } else {
        hub_protocol::harness_label(&call.info.caller)
    };
    meta_row(ui, palette, "Role", crate::state::role_label(role));
    meta_row(ui, palette, "Status", status);
    meta_row(
        ui,
        palette,
        "Model",
        dash(call.info.model.as_deref().unwrap_or("")),
    );
    meta_row(
        ui,
        palette,
        "Effort",
        dash(call.info.effort.as_deref().unwrap_or("")),
    );
    meta_row(
        ui,
        palette,
        "Access",
        dash(logic::access_label(call.info.read_only)),
    );
    meta_row(ui, palette, "Asked by", dash(&asked_by));
    meta_row(ui, palette, "Folder", dash(&call.info.folder));
    meta_row(ui, palette, "Elapsed", &elapsed);
    if call.end.is_none() {
        // The canvas only keeps time for the nodes it shows, and this one may be scrolled away.
        ui.ctx().request_repaint_after(ELAPSED_TICK);
    }
    ui.add_space(10.0);

    if !programs.is_empty() {
        section_label(ui, palette, "Runs in this program");
        links(ui, palette, programs, action);
        ui.add_space(6.0);
    }

    if !call.info.prompt.is_empty() {
        copy_section_head(
            ui,
            palette,
            state,
            "Prompt",
            &format!("copy_prompt:{}", call.id),
            &call.info.prompt,
            now_ms,
        );
        text_box(ui, palette.surface_subtle, palette.border, |ui| {
            text_block(ui, &call.info.prompt, 12.5, palette.fg, false);
        });
        ui.add_space(10.0);
    }

    let hidden_last = logic::has_hidden_last_text(call);
    let shown_items = if hidden_last {
        &call.items[..call.items.len().saturating_sub(1)]
    } else {
        &call.items[..]
    };
    let filter_text = state.step_filter_text.trim().to_lowercase();
    let kind = state.step_kind;
    let filter_active = !filter_text.is_empty() || kind != StepKind::All;
    let tool_ended = call.end.is_some();
    let total = shown_items.len();
    let visible_items: Vec<_> = shown_items
        .iter()
        .filter(|item| {
            let tool_state = logic::tool_state_label(item.state, tool_ended);
            step_matches_filter(item, tool_state, &filter_text, kind)
        })
        .collect();
    let visible_count = visible_items.len();
    let steps_label = if filter_active {
        format!("Steps ({visible_count} of {total})")
    } else {
        format!("Steps ({total})")
    };
    section_label(ui, palette, &steps_label);
    step_filter_bar(ui, palette, call, state);
    if total == 0 {
        let empty_text = if call.end.is_some() {
            "No steps recorded."
        } else {
            "Waiting for steps…"
        };
        boxed_note(ui, palette, empty_text);
    } else if visible_count == 0 {
        boxed_note(ui, palette, "No steps match the filter.");
    } else {
        for item in visible_items {
            step(ui, palette, call, item, state);
            ui.add_space(5.0);
        }
    }

    if let Some(end) = &call.end {
        ui.add_space(4.0);
        let failed = !end.error.is_empty() || end.status != EndStatus::Done;
        if !end.answer.is_empty() {
            copy_section_head(
                ui,
                palette,
                state,
                "Answer",
                &format!("copy_answer:{}", call.id),
                &end.answer,
                now_ms,
            );
            answer_box(ui, palette, &end.answer);
        } else if failed {
            section_label(ui, palette, logic::end_status_label(end.status));
            let text = if end.error.is_empty() {
                format!("Call {}.", logic::end_status_label(end.status))
            } else {
                end.error.clone()
            };
            text_box(
                ui,
                palette.status_failed_bg,
                palette.status_failed_border,
                |ui| {
                    text_block(ui, &text, 12.5, palette.status_failed, false);
                },
            );
        }
    }
}

fn step_matches_filter(item: &Item, tool_state: &str, filter_text: &str, kind: StepKind) -> bool {
    match kind {
        StepKind::All => {}
        StepKind::Tool => {
            if item.kind != ItemKind::Tool {
                return false;
            }
        }
        StepKind::Thinking => {
            if item.kind != ItemKind::Thinking {
                return false;
            }
        }
        StepKind::Error => {
            let is_error = item.kind == ItemKind::Error
                || (item.kind == ItemKind::Tool && tool_state == "failed");
            if !is_error {
                return false;
            }
        }
    }
    if filter_text.is_empty() {
        return true;
    }
    let haystack = format!("{}\n{}", item.text, item.detail).to_lowercase();
    haystack.contains(filter_text)
}

fn step_filter_bar(ui: &mut egui::Ui, palette: &Palette, call: &Call, state: &mut InspectorState) {
    ui.add_space(2.0);
    ui.horizontal_wrapped(|ui| {
        let edit_id = ui.make_persistent_id(("inspector_step_filter", state.generation));
        ui.add(
            egui::TextEdit::singleline(&mut state.step_filter_text)
                .id(edit_id)
                .hint_text("Filter steps…")
                .desired_width(110.0)
                .font(egui::FontId::proportional(11.5)),
        );
        for kind in StepKind::ALL {
            let active = state.step_kind == kind;
            let text = RichText::new(kind.label()).size(10.5);
            let response = if active {
                ui.add(
                    egui::Button::new(text.strong().color(palette.accent))
                        .fill(palette.accent_soft)
                        .stroke(Stroke::new(1.0, palette.accent)),
                )
            } else {
                ui.add(egui::Button::new(text).small())
            };
            if response.clicked() {
                state.step_kind = kind;
                ui.ctx().request_repaint();
            }
        }
        let has_thinking = call
            .items
            .iter()
            .any(|item| item.kind == ItemKind::Thinking);
        let all_open = has_thinking
            && call
                .items
                .iter()
                .filter(|item| item.kind == ItemKind::Thinking)
                .all(|item| state.is_thinking_open(&format!("{}:{}", call.id, item.key)));
        let toggle_label = if all_open {
            "Collapse thinking"
        } else {
            "Expand thinking"
        };
        let response = ui
            .add_enabled(
                has_thinking,
                egui::Button::new(RichText::new(toggle_label).size(10.5)).small(),
            )
            .on_hover_text(if all_open {
                "Collapse all thinking steps"
            } else {
                "Expand all thinking steps"
            });
        if response.clicked() {
            let next = !all_open;
            state.thinking_all_open = next;
            for item in &call.items {
                if item.kind == ItemKind::Thinking {
                    state
                        .thinking_open
                        .insert(format!("{}:{}", call.id, item.key), next);
                }
            }
            ui.ctx().request_repaint();
        }
    });
    ui.add_space(2.0);
}

fn step(
    ui: &mut egui::Ui,
    palette: &Palette,
    call: &Call,
    item: &Item,
    state: &mut InspectorState,
) {
    match item.kind {
        ItemKind::Thinking => thinking_step(ui, palette, call, item, state),
        ItemKind::Tool => tool_step(ui, palette, call, item),
        ItemKind::Error => error_step(ui, palette, item),
        ItemKind::Text => {
            text_block(ui, &item.text, 12.5, palette.fg, false);
        }
    }
}

fn thinking_step(
    ui: &mut egui::Ui,
    palette: &Palette,
    call: &Call,
    item: &Item,
    state: &mut InspectorState,
) {
    let key = format!("{}:{}", call.id, item.key);
    let open = state.is_thinking_open(&key);
    // The triangles live in Hack, egui's default monospace font; Ubuntu-Light has neither.
    let mut label = egui::text::LayoutJob::default();
    label.append(
        if open { "▾" } else { "▸" },
        0.0,
        egui::TextFormat {
            font_id: egui::FontId::monospace(11.5),
            color: palette.fg_muted,
            ..Default::default()
        },
    );
    label.append(
        " Thinking",
        0.0,
        egui::TextFormat {
            font_id: egui::FontId::proportional(11.5),
            color: palette.fg_muted,
            ..Default::default()
        },
    );
    let mut toggle = false;
    egui::Frame::new()
        .fill(palette.surface_subtle)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(4))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let button_width = ui.available_width();
            if ui
                .add(
                    egui::Button::new(label)
                        .frame(false)
                        .min_size(egui::vec2(button_width, 24.0)),
                )
                .on_hover_text("Toggle thinking")
                .clicked()
            {
                toggle = true;
            }
            if open {
                ui.separator();
                egui::Frame::new()
                    .inner_margin(Margin {
                        left: 9,
                        right: 9,
                        top: 6,
                        bottom: 8,
                    })
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        text_block(ui, &item.text, 12.0, palette.fg_muted, false);
                    });
            }
        });
    if toggle {
        state.thinking_open.insert(key, !open);
        ui.ctx().request_repaint();
    }
}

fn tool_step(ui: &mut egui::Ui, palette: &Palette, call: &Call, item: &Item) {
    let state_label = logic::tool_state_label(item.state, call.end.is_some());
    let failed = state_label == "failed";
    let text_color = if failed {
        palette.status_failed
    } else {
        palette.fg
    };
    let state_color = if failed {
        palette.status_failed
    } else {
        palette.fg_faint
    };
    let detail_color = if failed {
        palette.status_failed
    } else {
        palette.fg_muted
    };
    egui::Frame::new()
        .fill(if failed {
            palette.status_failed_bg
        } else {
            palette.surface
        })
        .stroke(Stroke::new(
            1.0,
            if failed {
                palette.status_failed_border
            } else {
                palette.border
            },
        ))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::symmetric(8, 5))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                let name = if item.text.is_empty() {
                    "(tool)".to_owned()
                } else {
                    item.text.clone()
                };
                let name_width = (ui.available_width() - 54.0).max(20.0);
                style::truncated_label(
                    ui,
                    RichText::new(name).monospace().size(11.5).color(text_color),
                    name_width,
                    16.0,
                    true,
                );
                ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.add(
                        egui::Label::new(
                            RichText::new(state_label)
                                .size(10.5)
                                .strong()
                                .color(state_color),
                        )
                        .selectable(false),
                    );
                });
            });
            if !item.detail.is_empty() {
                text_block(ui, &item.detail, 11.0, detail_color, true);
            }
        });
}

fn error_step(ui: &mut egui::Ui, palette: &Palette, item: &Item) {
    let text = if item.detail.is_empty() {
        item.text.clone()
    } else if item.text.is_empty() {
        item.detail.clone()
    } else {
        format!("{}\n{}", item.text, item.detail)
    };
    text_box(
        ui,
        palette.status_failed_bg,
        palette.status_failed_border,
        |ui| {
            text_block(ui, &text, 12.0, palette.status_failed, false);
        },
    );
}

fn copy_section_head(
    ui: &mut egui::Ui,
    palette: &Palette,
    state: &mut InspectorState,
    title: &str,
    key: &str,
    text: &str,
    now_ms: f64,
) {
    let label = state.copy_label(key, "Copy", now_ms);
    let mut clicked = false;
    ui.horizontal(|ui| {
        section_label(ui, palette, title);
        ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
            if ui
                .add(egui::Button::new(RichText::new(label.as_str()).size(11.0)).small())
                .on_hover_text("Copy to clipboard")
                .clicked()
            {
                clicked = true;
            }
        });
    });
    if clicked {
        state.copy_text(ui, key, text, now_ms);
    }
}

fn section_label(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    ui.add(
        egui::Label::new(
            RichText::new(text.to_uppercase())
                .size(11.0)
                .strong()
                .color(palette.fg_faint),
        )
        .selectable(false),
    );
}

fn meta_row(ui: &mut egui::Ui, palette: &Palette, key: &str, value: &str) {
    ui.horizontal_top(|ui| {
        ui.allocate_ui_with_layout(
            egui::vec2(LABEL_WIDTH, 0.0),
            Layout::top_down(egui::Align::Min),
            |ui| {
                ui.set_min_width(LABEL_WIDTH);
                ui.add(
                    egui::Label::new(RichText::new(key).size(12.0).color(palette.fg_faint))
                        .selectable(false),
                );
            },
        );
        let value_width = ui.available_width().max(24.0);
        ui.allocate_ui_with_layout(
            egui::vec2(value_width, 0.0),
            Layout::top_down(egui::Align::Min),
            |ui| {
                ui.add(
                    egui::Label::new(
                        RichText::new(value)
                            .monospace()
                            .size(11.5)
                            .color(palette.fg),
                    )
                    .wrap()
                    .selectable(true),
                );
            },
        );
    });
}

fn text_box(
    ui: &mut egui::Ui,
    fill: Color32,
    border: Color32,
    add_contents: impl FnOnce(&mut egui::Ui),
) {
    egui::Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0, border))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add_contents(ui);
        });
}

fn answer_box(ui: &mut egui::Ui, palette: &Palette, answer: &str) {
    let response = egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            text_block(ui, answer, 12.5, palette.fg, false);
        });
    let rect = response.response.rect;
    let bar = egui::Rect::from_min_max(
        rect.left_top(),
        egui::pos2(rect.left() + 3.0, rect.bottom()),
    );
    ui.painter()
        .rect_filled(bar, CornerRadius::same(1), palette.accent);
}

fn boxed_note(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    text_box(ui, palette.surface_subtle, palette.border, |ui| {
        ui.add(
            egui::Label::new(RichText::new(text).size(12.5).color(palette.fg_muted))
                .wrap()
                .selectable(true),
        );
    });
}

fn text_block(ui: &mut egui::Ui, text: &str, size: f32, color: Color32, monospace: bool) {
    let mut rich = RichText::new(text).size(size).color(color);
    if monospace {
        rich = rich.monospace();
    }
    ui.add(egui::Label::new(rich).wrap().selectable(true));
}

fn build_markdown(target: &InspectorTarget<'_>, navigation: &Navigation, now_ms: f64) -> String {
    match target {
        InspectorTarget::Chat { id, node } => {
            let helpers = if navigation.selected.as_str() == *id {
                navigation.helpers.as_slice()
            } else {
                &[]
            };
            build_session_markdown(node, helpers)
        }
        InspectorTarget::Helper { call, .. } => build_call_markdown(call, now_ms),
        InspectorTarget::Process { .. } => String::new(),
    }
}

/// A chat or helper as Markdown, or "" when it is gone: `nodeMarkdown` in `page/inspector.js`.
pub(super) fn node_markdown(state: &HubState, node_id: &str, now_ms: f64) -> String {
    if let Some(call_id) = node_id.strip_prefix("call:") {
        return state
            .call(call_id)
            .map(|call| build_call_markdown(call, now_ms))
            .unwrap_or_default();
    }
    if node_id.starts_with("session:") {
        let trees = state.visible_trees(hub_protocol::ShowMode::All, now_ms);
        let navigation = Navigation::from_trees(state, &trees, node_id);
        if let Some((_, node)) = find_selected(&trees, node_id) {
            return build_session_markdown(node, &navigation.helpers);
        }
    }
    String::new()
}

fn build_call_markdown(call: &Call, now_ms: f64) -> String {
    let mut lines = Vec::new();
    lines.push(format!("# {}", logic::format_call_title(call)));
    lines.push(String::new());
    lines.push(format!(
        "- Role: {}",
        crate::state::role_label(logic::call_role(call))
    ));
    lines.push(format!("- Status: {}", logic::call_status_label(call)));
    if let Some(model) = call.info.model.as_deref().filter(|value| !value.is_empty()) {
        lines.push(format!("- Model: {model}"));
    }
    if let Some(effort) = call
        .info
        .effort
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        lines.push(format!("- Effort: {effort}"));
    }
    let access = logic::access_label(call.info.read_only);
    if !access.is_empty() {
        lines.push(format!("- Access: {access}"));
    }
    if !call.info.caller.is_empty() {
        lines.push(format!(
            "- Asked by: {}",
            hub_protocol::harness_label(&call.info.caller)
        ));
    }
    if !call.info.folder.is_empty() {
        lines.push(format!("- Folder: {}", call.info.folder));
    }
    lines.push(format!(
        "- Elapsed: {}",
        crate::state::format_elapsed(
            call.info.started,
            call.end.as_ref().map(|end| end.at),
            now_ms
        )
    ));
    if !call.info.prompt.is_empty() {
        lines.push(String::new());
        lines.push("## Prompt".to_owned());
        lines.push(String::new());
        lines.push(call.info.prompt.clone());
    }
    if let Some(end) = &call.end {
        if !end.answer.is_empty() {
            lines.push(String::new());
            lines.push("## Answer".to_owned());
            lines.push(String::new());
            lines.push(end.answer.clone());
        }
        if !end.error.is_empty() {
            lines.push(String::new());
            lines.push("## Error".to_owned());
            lines.push(String::new());
            lines.push(end.error.clone());
        }
    }
    lines.join("\n")
}

fn build_session_markdown(node: &Node, helpers: &[NavEntry]) -> String {
    let harness = if node.app_title.is_empty() {
        "Unknown harness"
    } else {
        node.app_title.as_str()
    };
    let model = if node.model.is_empty() {
        "—"
    } else {
        node.model.as_str()
    };
    let effort = if node.effort.is_empty() {
        "—"
    } else {
        node.effort.as_str()
    };
    let folder = if !node.folder_full.is_empty() {
        node.folder_full.as_str()
    } else if !node.folder.is_empty() {
        node.folder.as_str()
    } else {
        "—"
    };
    let status = if node.status_text.is_empty() {
        "idle"
    } else {
        node.status_text.as_str()
    };
    let tasks = node.steps.max(0.0).trunc() as i64;
    let mut lines = vec![
        format!("# {}", node.title),
        String::new(),
        format!("- Harness: {harness}"),
        format!("- Model: {model}"),
        format!("- Effort: {effort}"),
        format!("- Folder: {folder}"),
        format!("- Status: {status}"),
        format!("- Tasks: {tasks}"),
    ];
    if !node.prompt.is_empty() {
        lines.push(String::new());
        lines.push("## Last prompt".to_owned());
        lines.push(String::new());
        lines.push(node.prompt.clone());
    }
    if !helpers.is_empty() {
        lines.push(String::new());
        lines.push("## Helpers".to_owned());
        lines.push(String::new());
        for helper in helpers {
            lines.push(format!(
                "- {} ({}, {})",
                helper.title,
                crate::state::role_label(helper.role),
                helper.status_text
            ));
        }
    }
    lines.join("\n")
}

fn dash(value: &str) -> &str {
    if value.is_empty() { "—" } else { value }
}

#[cfg(test)]
mod tests;
