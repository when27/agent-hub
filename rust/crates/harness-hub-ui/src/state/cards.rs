//! What the user did to single cards with the right-click menu, and the menu's content.
//! A port of `page/cards.js` and the menu functions of `page/menu.js`; no egui type lives here.

use super::{Node, NodeKind, NodeRole, NodeStatus, OtherProgram, Tree};
use hub_protocol::harness_label;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

pub const CARD_COLORS: [CardColor; 4] = [
    CardColor::Yellow,
    CardColor::Green,
    CardColor::Blue,
    CardColor::Pink,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CardColor {
    Yellow,
    Green,
    Blue,
    Pink,
}

impl CardColor {
    pub fn id(self) -> &'static str {
        match self {
            Self::Yellow => "yellow",
            Self::Green => "green",
            Self::Blue => "blue",
            Self::Pink => "pink",
        }
    }

    #[cfg(test)]
    fn parse(value: &str) -> Option<Self> {
        CARD_COLORS.into_iter().find(|color| color.id() == value)
    }
}

/// Marks live only in the open window, never on disk. `closed` holds the chat's prompt count at
/// that moment, so a chat comes back with its next prompt.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CardMarks {
    pub pinned: BTreeSet<String>,
    pub colors: BTreeMap<String, CardColor>,
    pub closed: BTreeMap<String, f64>,
}

impl CardMarks {
    pub fn has_marks(&self) -> bool {
        !self.pinned.is_empty() || !self.colors.is_empty() || !self.closed.is_empty()
    }

    /// The raw call ids of pinned helpers, for `POST /clear { keep: [...] }`.
    pub fn pinned_call_ids(&self) -> Vec<String> {
        self.pinned
            .iter()
            .filter_map(|id| id.strip_prefix("call:").map(str::to_owned))
            .collect()
    }
}

fn prompt_count(node: &Node) -> f64 {
    if node.kind == NodeKind::Session && node.steps.is_finite() {
        node.steps
    } else {
        0.0
    }
}

/// Takes a card off the canvas, together with the helpers below it. Ends no program.
pub fn close_card(marks: &mut CardMarks, node: &Node) {
    marks.closed.insert(node.id.clone(), prompt_count(node));
    marks.pinned.remove(&node.id);
}

/// Forgets the marks of cards that are gone and brings back closed chats that got a new prompt.
/// Returns whether marks changed.
pub fn refresh_card_marks(marks: &mut CardMarks, nodes: &[&Node]) -> bool {
    let prompts: BTreeMap<&str, f64> = nodes
        .iter()
        .map(|node| (node.id.as_str(), prompt_count(node)))
        .collect();
    let is_gone = |id: &str| !prompts.contains_key(id);
    let before = (marks.pinned.len(), marks.colors.len(), marks.closed.len());
    marks.pinned.retain(|id| !is_gone(id));
    marks.colors.retain(|id, _| !is_gone(id));
    marks.closed.retain(|id, _| !is_gone(id));
    marks
        .closed
        .retain(|id, count| !prompts.get(id.as_str()).is_some_and(|&turn| turn > *count));
    before != (marks.pinned.len(), marks.colors.len(), marks.closed.len())
}

fn parents_of(nodes: &[Node]) -> HashMap<&str, &str> {
    nodes
        .iter()
        .filter_map(|node| {
            let parent = node.parent_id.as_deref().filter(|id| !id.is_empty())?;
            Some((node.id.as_str(), parent))
        })
        .collect()
}

/// The ids of a card and of the ones above it, nearest first.
fn ids_upwards<'a>(id: &'a str, parents: &HashMap<&'a str, &'a str>) -> Vec<&'a str> {
    let mut ids = vec![id];
    let mut at = id;
    while let Some(&parent) = parents.get(at) {
        if ids.contains(&parent) {
            break;
        }
        ids.push(parent);
        at = parent;
    }
    ids
}

/// The ids of the cards that `is_needed` names, and of all cards above them.
fn with_cards_above(nodes: &[Node], is_needed: impl Fn(&Node) -> bool) -> HashSet<&str> {
    let parents = parents_of(nodes);
    nodes
        .iter()
        .filter(|node| is_needed(node))
        .flat_map(|node| ids_upwards(&node.id, &parents))
        .collect()
}

/// The trees without closed cards and what is below them.
pub fn hide_closed_cards(trees: &[Tree], closed: &BTreeMap<String, f64>) -> Vec<Tree> {
    if closed.is_empty() {
        return trees.to_vec();
    }
    let mut shown = Vec::with_capacity(trees.len());
    for tree in trees {
        if tree
            .root_id
            .as_deref()
            .is_some_and(|id| closed.contains_key(id))
        {
            continue;
        }
        let parents = parents_of(&tree.nodes);
        let is_closed = |node: &Node| {
            ids_upwards(&node.id, &parents)
                .iter()
                .any(|id| closed.contains_key(*id))
        };
        let nodes: Vec<Node> = tree
            .nodes
            .iter()
            .filter(|node| !is_closed(node))
            .cloned()
            .collect();
        shown.push(Tree {
            key: tree.key.clone(),
            root_id: tree.root_id.clone(),
            nodes,
        });
    }
    shown
}

/// The cards that "Close all" closes: whole chats, or single helpers where a pinned card keeps the
/// chat on the canvas.
pub fn closable_cards(trees: &[Tree], marks: &CardMarks) -> Vec<Node> {
    let mut closable = Vec::new();
    for tree in hide_closed_cards(trees, &marks.closed) {
        let needed = with_cards_above(&tree.nodes, |node| marks.pinned.contains(&node.id));
        let is_top = |node: &Node| match node.parent_id.as_deref() {
            None | Some("") => true,
            Some(parent) => needed.contains(parent),
        };
        closable.extend(
            tree.nodes
                .iter()
                .filter(|node| !needed.contains(node.id.as_str()) && is_top(node))
                .cloned(),
        );
    }
    closable
}

pub fn is_closed_chat(node: &Node) -> bool {
    node.kind == NodeKind::Session && node.status == NodeStatus::Closed
}

/// The finished helpers of a tree that can go: nothing below them is running or pinned.
fn finished_helpers<'a>(nodes: &'a [Node], pinned: &BTreeSet<String>) -> Vec<&'a Node> {
    let needed = with_cards_above(nodes, |node| node.running || pinned.contains(&node.id));
    nodes
        .iter()
        .filter(|node| node.kind == NodeKind::Call && !needed.contains(node.id.as_str()))
        .collect()
}

/// The finished helpers of one role and the ones below them, by the ids that the server knows.
pub fn helpers_to_clear(trees: &[Tree], pinned: &BTreeSet<String>, role: NodeRole) -> Vec<String> {
    let mut clear = Vec::new();
    for tree in trees {
        let parents = parents_of(&tree.nodes);
        let going: HashSet<&str> = finished_helpers(&tree.nodes, pinned)
            .into_iter()
            .filter(|node| node.role == role)
            .map(|node| node.id.as_str())
            .collect();
        for node in &tree.nodes {
            let above = ids_upwards(&node.id, &parents);
            if above.iter().any(|id| going.contains(id)) {
                clear.extend(node.call_id.clone());
            }
        }
    }
    clear
}

/// What the menu of the empty canvas can offer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CanvasMenuOptions {
    pub closed_count: usize,
    pub finished_roles: Vec<NodeRole>,
    pub has_closed_chats: bool,
    pub can_close_all: bool,
}

/// `trees` are all cards there are, shown or not.
pub fn canvas_menu_options(trees: &[Tree], marks: &CardMarks) -> CanvasMenuOptions {
    let closable = closable_cards(trees, marks);
    let mut finished_roles = Vec::new();
    for tree in trees {
        for node in finished_helpers(&tree.nodes, &marks.pinned) {
            if !finished_roles.contains(&node.role) {
                finished_roles.push(node.role);
            }
        }
    }
    CanvasMenuOptions {
        closed_count: marks.closed.len(),
        finished_roles,
        has_closed_chats: closable.iter().any(is_closed_chat),
        can_close_all: !closable.is_empty(),
    }
}

/// Title and text of an empty canvas while the user has closed cards.
pub const CLOSED_CARDS_TEXT: (&str, &str) = (
    "Nothing to show here",
    "You closed some cards. Right-click the canvas to bring them back.",
);

/// The roles a helper can have, in the order of `ROLES` in `page/model.js`.
const HELPER_ROLES: [NodeRole; 7] = [
    NodeRole::Reader,
    NodeRole::Planner,
    NodeRole::Implementor,
    NodeRole::Auditor,
    NodeRole::TestWriter,
    NodeRole::Merger,
    NodeRole::Debloater,
];

pub fn helper_role(id: &str) -> Option<NodeRole> {
    HELPER_ROLES.into_iter().find(|role| role.id() == id)
}

/// One of the four apps the hub can update, by its id.
pub fn known_harness(harness: &str) -> Option<&'static str> {
    match harness {
        "claude" => Some("claude"),
        "codex" => Some("codex"),
        "antigravity" => Some("antigravity"),
        "deepseek" => Some("deepseek"),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CardMenuState {
    pub color: Option<CardColor>,
    pub is_pinned: bool,
    pub is_moved: bool,
    pub is_collapsed: bool,
    pub has_children: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MenuId {
    Open,
    Collapse,
    Pin,
    Reset,
    Highlight,
    Copy,
    CopyText,
    Update,
    Close,
    Reopen,
    Arrange,
    Fit,
    Clear,
    ClearRole,
    ClearChats,
    CloseAll,
}

/// One menu entry. Its JSON shape matches the item objects built by `page/menu.js`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MenuItem {
    pub id: MenuId,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub colors: Option<[CardColor; 4]>,
    /// `Some(None)` is the highlight item with no colour yet (`"color": null`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<Option<CardColor>>,
}

fn item(id: MenuId, label: impl Into<String>) -> MenuItem {
    MenuItem {
        id,
        label: label.into(),
        hint: None,
        value: None,
        colors: None,
        color: None,
    }
}

/// The item to update an app, when the hub can.
fn update_item(harness: &str) -> Option<MenuItem> {
    let harness = known_harness(harness)?;
    let mut entry = item(MenuId::Update, format!("Update {}", harness_label(harness)));
    entry.value = Some(harness.to_owned());
    Some(entry)
}

fn pid_item(pid: Option<u64>) -> Option<MenuItem> {
    let mut entry = item(MenuId::CopyText, "Copy process ID");
    entry.value = Some(pid.filter(|&pid| pid > 0)?.to_string());
    Some(entry)
}

fn close_hint(kind: NodeKind) -> &'static str {
    match kind {
        NodeKind::Session => "The chat goes on. Its card returns with the next prompt.",
        NodeKind::Call => "Hides this helper and the ones below it. They keep running.",
    }
}

/// The menu for a card, in groups.
pub fn node_menu(node: &Node, state: &CardMenuState) -> Vec<Vec<MenuItem>> {
    let mut first = vec![item(MenuId::Open, "Open details")];
    if state.has_children || state.is_collapsed {
        first.push(item(
            MenuId::Collapse,
            if state.is_collapsed {
                "Show helpers"
            } else {
                "Hide helpers"
            },
        ));
    }

    let mut second = vec![item(
        MenuId::Pin,
        if state.is_pinned { "Unpin" } else { "Pin here" },
    )];
    if state.is_moved && !state.is_pinned {
        second.push(item(MenuId::Reset, "Reset position"));
    }
    let mut highlight = item(MenuId::Highlight, "Highlight");
    highlight.colors = Some(CARD_COLORS);
    highlight.color = Some(state.color);
    second.push(highlight);

    let mut third = vec![item(MenuId::Copy, "Copy summary")];
    if !node.folder_full.is_empty() {
        let mut entry = item(MenuId::CopyText, "Copy folder path");
        entry.value = Some(node.folder_full.clone());
        third.push(entry);
    }
    third.extend(pid_item(
        node.runs_in.as_ref().and_then(|program| program.pid),
    ));

    let mut groups = vec![first, second, third];
    groups.extend(update_item(&node.harness).map(|entry| vec![entry]));
    let mut close = item(MenuId::Close, "Close card");
    close.hint = Some(close_hint(node.kind).to_owned());
    groups.push(vec![close]);
    groups
}

/// The menu for a row of `other_programs`.
pub fn program_menu(program: &OtherProgram) -> Vec<Vec<MenuItem>> {
    let mut groups = vec![vec![item(MenuId::Open, "Open details")]];
    groups.extend(pid_item(program.pid).map(|entry| vec![entry]));
    groups.extend(update_item(&program.harness).map(|entry| vec![entry]));
    groups
}

/// The menu for the empty canvas.
pub fn canvas_menu(options: &CanvasMenuOptions) -> Vec<Vec<MenuItem>> {
    let closed_count = options.closed_count;
    let mut groups = Vec::new();
    if closed_count > 0 {
        let label = if closed_count == 1 {
            "Show the closed card".to_owned()
        } else {
            format!("Show {closed_count} closed cards")
        };
        groups.push(vec![item(MenuId::Reopen, label)]);
    }
    groups.push(vec![
        item(MenuId::Arrange, "Auto-arrange"),
        item(MenuId::Fit, "Fit to view"),
    ]);
    let mut clear = vec![item(MenuId::Clear, "Clear finished helpers")];
    for role in HELPER_ROLES {
        if options.finished_roles.contains(&role) {
            let label = format!("Clear finished {}s", role.label().to_lowercase());
            let mut entry = item(MenuId::ClearRole, label);
            entry.value = Some(role.id().to_owned());
            clear.push(entry);
        }
    }
    if options.has_closed_chats {
        let mut entry = item(MenuId::ClearChats, "Clear closed chats");
        entry.hint = Some("They return with their next prompt.".to_owned());
        clear.push(entry);
    }
    groups.push(clear);
    if options.can_close_all {
        let mut entry = item(MenuId::CloseAll, "Close all cards");
        entry.hint = Some("Pinned cards stay. Chats and helpers keep running.".to_owned());
        groups.push(vec![entry]);
    }
    groups
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CardChoice {
    Open,
    Collapse,
    Pin,
    ResetPosition,
    Highlight(Option<CardColor>),
    CopySummary,
    CopyText(String),
    Update(&'static str),
    Close,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CanvasChoice {
    Reopen,
    Arrange,
    Fit,
    Clear,
    ClearRole(NodeRole),
    ClearChats,
    CloseAll,
}

#[cfg(test)]
mod tests;
