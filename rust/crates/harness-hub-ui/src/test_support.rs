//! Helpers shared by the window's tests.

use crate::state::cards::helper_role;
use crate::state::{NodeRole, NodeStatus};
use eframe::egui;

/// An egui context with the window's fonts and widgets set up.
pub(crate) fn context() -> egui::Context {
    let ctx = egui::Context::default();
    crate::new_look::init(&ctx);
    ctx
}

/// [`context`] with the fallback theme of a window whose system says nothing.
pub(crate) fn themed_context(theme: egui::Theme) -> egui::Context {
    let ctx = context();
    ctx.options_mut(|options| options.fallback_theme = theme);
    ctx
}

/// Every text in `shape` and the place it takes. Right-aligned text lies to the left of its position, so ask the
/// text for its place.
pub(crate) fn collect_text_positions(shape: &egui::Shape, out: &mut Vec<(String, egui::Rect)>) {
    match shape {
        egui::Shape::Text(text) => {
            out.push((
                text.galley.text().to_owned(),
                text.galley.rect.translate(text.pos.to_vec2()),
            ));
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_text_positions(shape, out);
            }
        }
        _ => {}
    }
}

/// Every text in `shape`, without its place.
pub(crate) fn collect_texts(shape: &egui::Shape, out: &mut Vec<String>) {
    let mut placed = Vec::new();
    collect_text_positions(shape, &mut placed);
    out.extend(placed.into_iter().map(|(text, _)| text));
}

/// A role by the name the page gives it.
pub(crate) fn role_of(name: &str) -> NodeRole {
    if name == "architect" {
        return NodeRole::Architect;
    }
    helper_role(name).unwrap_or_else(|| panic!("unknown role {name}"))
}

/// A state by the name the page gives it.
pub(crate) fn status_of(name: &str) -> NodeStatus {
    match name {
        "working" => NodeStatus::Working,
        "done" => NodeStatus::Done,
        "failed" => NodeStatus::Failed,
        "timeout" => NodeStatus::Timeout,
        "cancelled" => NodeStatus::Cancelled,
        "stopped" => NodeStatus::Stopped,
        "idle" => NodeStatus::Idle,
        "closed" => NodeStatus::Closed,
        _ => NodeStatus::Unknown,
    }
}
