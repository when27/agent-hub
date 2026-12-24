//! What the user did to single cards with the right-click menu, and the menu's content.
//! A port of `page/cards.js` and the menu functions of `page/menu.js`; no egui type lives here.

use super::{Node, NodeKind, OtherProgram, Tree};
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
        let mut parents: HashMap<&str, &str> = HashMap::with_capacity(tree.nodes.len());
        for node in &tree.nodes {
            if let Some(parent) = node
                .parent_id
                .as_deref()
                .filter(|parent| !parent.is_empty())
            {
                parents.insert(node.id.as_str(), parent);
            }
        }
        let is_closed = |id: &str| {
            let mut seen: HashSet<&str> = HashSet::new();
            let mut at = Some(id);
            while let Some(current) = at {
                if !seen.insert(current) {
                    break;
                }
                if closed.contains_key(current) {
                    return true;
                }
                at = parents.get(current).copied();
            }
            false
        };
        let nodes: Vec<Node> = tree
            .nodes
            .iter()
            .filter(|node| !is_closed(node.id.as_str()))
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
pub fn canvas_menu(closed_count: usize) -> Vec<Vec<MenuItem>> {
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
    groups.push(vec![item(MenuId::Clear, "Clear finished helpers")]);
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
}

#[cfg(test)]
mod tests;
