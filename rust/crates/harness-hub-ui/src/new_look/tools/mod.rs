//! The Tools page: what the hub's tools do and how often each was used. The browser has the same sizes in
//! `page/new-look/library.css`.

pub mod model;
#[cfg(test)]
mod tests;

use super::badge::joined;
use super::library::model::{Span, Uses, used_text};
use super::library::{Asked, BoardAsked, BoardFacts, Library, List, show_board};
use super::page::{show_head, show_lead, show_text, show_text_as, speak};
use super::theme::{HEADING, Look, MONO, READING, SMALL, TEXT, layout};
use super::{icon, paint_text};
use crate::shell::Loaded;
use eframe::egui::{Rect, Role, Ui, pos2, vec2};
pub use model::Tools;
use model::{Param, Tool};

const TOOL_WIDTH: f32 = 760.0;
const TEXT_GAP: f32 = 14.0;
const PARAMS_GAP: f32 = 24.0;
const LIST_GAP: f32 = 8.0;
const PARAM_TOP: f32 = 10.0;
const PARAM_BOTTOM: f32 = 10.0;
const NEEDED_GAP: f32 = 10.0;

#[derive(Default)]
pub(super) struct Page {
    library: Library,
    /// The tool that is open, "" for the leader board, or None for the list alone in a narrow window.
    open: Option<String>,
    span: Span,
}

impl Page {
    /// Returns whether the numbers should be read again.
    pub fn show(&mut self, ui: &mut Ui, look: &Look, tools: &Loaded<Tools>, now_ms: f64) -> bool {
        let data = tools.data.as_ref();
        let folders = data.map_or_else(Vec::new, |data| data.folders(&self.library.query));
        let note = match &tools.error {
            Some(error) => format!("Could not list the tools: {error}"),
            None if data.is_none() => "Reading the list of tools…".to_owned(),
            None => String::new(),
        };
        let list = List {
            name: "Tools",
            hint: "Find a tool",
            folders: &folders,
            open: self.open.as_deref(),
            note: &note,
            is_error: tools.error.is_some(),
            add: None,
            first: ("Leader board", icon::TROPHY),
        };
        let open = self.open.as_deref().unwrap_or_default();
        let span = &mut self.span;
        let mut from_board = None;
        let asked = self.library.show(ui, look, &list, |ui, side| {
            let Some(data) = data else { return };
            if let Some(tool) = data.find(open) {
                show_tool(ui, look, tool, &data.uses, now_ms);
                return;
            }
            let facts = BoardFacts {
                what: "tool",
                since: data.uses.since,
                uses: &data.uses.tools,
                names: &data.names(),
                now_ms,
            };
            from_board = show_board(ui, look, side, &facts, span);
        });
        match (asked, from_board) {
            (Some(Asked::Open(name)), _) | (_, Some(BoardAsked::Open(name))) => {
                self.open = Some(name);
            }
            (Some(Asked::Back), _) => self.open = None,
            (Some(Asked::Retry), _) | (_, Some(BoardAsked::Refresh)) => return true,
            _ => return false,
        }
        ui.ctx().request_repaint();
        false
    }
}

fn show_tool(ui: &mut Ui, look: &Look, tool: &Tool, uses: &Uses, now_ms: f64) {
    ui.set_max_width(ui.available_width().min(TOOL_WIDTH));
    show_head(ui, look, &tool.title, 0.0, |_| ());
    let used = used_text(uses.tools.get(&tool.name), now_ms);
    show_lead(ui, look, &joined(&[&tool.name, &used]));
    ui.add_space(TEXT_GAP);
    for line in tool.description.lines() {
        if line.trim().is_empty() {
            ui.add_space(READING.line);
        } else {
            show_text(ui, line, READING, look.fg2);
        }
    }
    if tool.params.is_empty() {
        return;
    }
    ui.add_space(PARAMS_GAP);
    let title = "What an agent can pass";
    show_text_as(ui, title, HEADING, look.fg, Role::Heading);
    ui.add_space(LIST_GAP);
    for param in &tool.params {
        show_param(ui, look, param);
    }
}

fn show_param(ui: &mut Ui, look: &Look, param: &Param) {
    let width = ui.available_width();
    let painter = ui.painter();
    let name = layout(painter, &param.name, MONO, look.fg, width, 1);
    let text = layout(
        painter,
        &param.description,
        TEXT,
        look.fg2,
        width,
        usize::MAX,
    );
    let text_top = PARAM_TOP + MONO.line + 3.0;
    let has_text = !param.description.is_empty(); // no text is still one line high
    let text_height = if has_text { text.size().y } else { 0.0 };
    let height = text_top + text_height + PARAM_BOTTOM;
    let (_, place) = ui.allocate_space(vec2(width, height));
    let needed = if param.is_required { "needed" } else { "" };
    speak(
        ui,
        place,
        &joined(&[&param.name, needed, &param.description]),
    );
    let painter = ui.painter();
    let line = Rect::from_min_size(place.min.round(), vec2(width, 1.0));
    painter.rect_filled(line, 0, look.line);
    let needed_left = place.left() + name.size().x + NEEDED_GAP;
    paint_text(painter, pos2(place.left(), place.top() + PARAM_TOP), name);
    let words = layout(painter, needed, SMALL, look.fg3, width, 1);
    paint_text(painter, pos2(needed_left, place.top() + PARAM_TOP), words);
    paint_text(painter, pos2(place.left(), place.top() + text_top), text);
}
