//! What the canvas tells the drawing of a card, and what a card says to a screen reader.

use crate::state::Node;
use crate::state::cards::CardColor;
use eframe::egui::Rect;

/// The collapse button of a node: where it is drawn and the larger area that takes the pointer.
#[derive(Debug, Clone)]
pub struct CollapseButton {
    pub label: String,
    pub title: String,
    pub draw_rect: Rect,
    pub hit_rect: Rect,
}

fn helper_word(count: usize) -> &'static str {
    if count == 1 { "helper" } else { "helpers" }
}

fn review_text(node: &Node) -> &str {
    node.review_label.as_deref().unwrap_or("")
}

/// Screen reader text of a chat or helper card.
pub(super) fn accessible_label(node: &Node) -> String {
    let mut label = format!("{} {}, {}", node.role.label(), node.title, node.status_text);
    if !review_text(node).is_empty() {
        label.push_str(", ");
        label.push_str(review_text(node));
    }
    if let Some(program) = &node.runs_in {
        label.push_str(", runs in ");
        label.push_str(&program.text);
        if !program.shared.is_empty() {
            label.push_str(", ");
            label.push_str(&program.shared);
        }
    }
    label
}

/// What the collapse button of a node does, for its tooltip and for screen readers.
pub fn collapse_title(collapsed: bool, hidden: usize, child_count: usize) -> String {
    if collapsed {
        format!("Expand {hidden} hidden {}", helper_word(hidden))
    } else {
        format!("Collapse {child_count} {}", helper_word(child_count))
    }
}

/// Visual state of one node that comes from the canvas instead of the node data.
#[derive(Debug, Clone, Copy, Default)]
pub struct NodePaintFlags {
    pub selected: bool,
    pub hovered: bool,
    pub keyboard_focused: bool,
    pub collapse_hovered: bool,
    pub collapse_focused: bool,
    /// A filter is active and this node does not match it.
    pub dimmed: bool,
    /// A filter is active and this node matches it.
    pub matched: bool,
    pub pinned: bool,
    pub highlight: Option<CardColor>,
}
