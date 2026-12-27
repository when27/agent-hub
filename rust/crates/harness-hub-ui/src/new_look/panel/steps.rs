//! The steps of a helper in the details panel, with a search and a choice of what to show.

use super::super::badge::status_symbol;
use super::super::controls::{Button, Field, focus_ring, list};
use super::super::theme::{Look, MEDIUM, MONO, SMALL, TEXT, layout};
use super::super::{icon, paint_text};
use super::model::{SEARCH_FROM, STEP_KINDS, Step, steps, steps_count, steps_note};
use super::{
    Action, RADIUS, ROW_INSET, SECTION_GAP, show_heading_with, show_written, thin_line, written,
};
use crate::state::{Call, NodeStatus};
use eframe::egui::{
    CornerRadius, CursorIcon, Rect, Response, Role, Sense, Ui, WidgetInfo, pos2, vec2,
};
use hub_protocol::ItemKind;
use std::collections::HashSet;

const CONTROLS_GAP: f32 = 8.0;
const KINDS_WIDTH: f32 = 110.0;
const ROW_HEIGHT: f32 = 34.0;
const SYMBOL_SIZE: f32 = 16.0;
const SYMBOL_GAP: f32 = 9.0;
const LINE_GAP: f32 = 3.0;
const DOT_RADIUS: f32 = 3.0;
const DETAIL_ROWS: usize = 6;
/// Below the last line of a step with more than one.
const BELOW_TEXT: f32 = 8.0;

/// What the user chose to see of the steps.
#[derive(Default)]
pub struct View {
    query: String,
    /// A place in [`STEP_KINDS`].
    kind: usize,
    /// The thinking steps that are open. With `is_all_open` it has the closed ones.
    others: HashSet<String>,
    /// What the button for all of them last did. Thoughts that come later follow it.
    is_all_open: bool,
    /// Whether the keyboard was in the search in the last frame.
    is_typing: bool,
    /// Whether a thinking step was opened or closed in the last frame.
    has_toggled: bool,
}

impl View {
    pub fn end_search(&mut self) -> bool {
        if self.is_typing {
            self.query.clear();
        }
        self.is_typing
    }

    /// Whether the text got longer or shorter because the user opened or closed a part of it.
    pub fn take_toggled(&mut self) -> bool {
        std::mem::take(&mut self.has_toggled)
    }

    fn is_open(&self, key: &str) -> bool {
        self.others.contains(key) != self.is_all_open
    }

    fn toggle(&mut self, key: &str) {
        if !self.others.remove(key) {
            self.others.insert(key.to_owned());
        }
        self.has_toggled = true;
    }

    pub fn show(&mut self, ui: &mut Ui, look: &Look, call: &Call) -> Option<Action> {
        let all = steps(call);
        let kind = STEP_KINDS.get(self.kind).and_then(|(_, kind)| *kind);
        let is_shown = |step: &&Step<'_>| step.matches(&self.query, kind);
        let shown: Vec<Step<'_>> = all.iter().filter(is_shown).copied().collect();
        ui.add_space(SECTION_GAP);
        let count = match all.len() {
            0 => String::new(),
            count => steps_count(shown.len(), count),
        };
        let mut buttons = Vec::new();
        let mut asks = Vec::new();
        if !shown.is_empty() {
            let copy = Button::quiet("Copy").with_icon(icon::COPY).small();
            buttons.push(copy.named("Copy the steps"));
            asks.push(Asked::Copy);
        }
        let mut thoughts = all
            .iter()
            .filter(|step| step.kind == ItemKind::Thinking)
            .peekable();
        let has_thoughts = thoughts.peek().is_some();
        let are_all_open = has_thoughts && thoughts.all(|step| self.is_open(step.key));
        if has_thoughts {
            let word = if are_all_open {
                "Hide thinking"
            } else {
                "Show thinking"
            };
            let button = Button::quiet(word).small();
            buttons.push(button.changing("thinking", "Show thinking"));
            asks.push(Asked::Thinking);
        }
        let clicked = show_heading_with(ui, look, "Steps", &count, buttons);
        let asked = clicked.and_then(|place| asks.get(place));
        self.show_controls(ui, look, &all);

        let note = steps_note(shown.len(), all.len(), call.end.is_some());
        if !note.is_empty() {
            ui.add_space(4.0);
            super::super::page::show_text(ui, note, TEXT, look.fg3);
        }
        let mut above = None;
        for step in &shown {
            above = Some(
                ui.push_id(step.key, |ui| self.show_step(ui, look, step, above))
                    .inner,
            );
        }
        if asked == Some(&Asked::Thinking) {
            // From the next frame on, as with a single thought: by then, the panel knows to stay where it is.
            self.is_all_open = !are_all_open;
            self.others.clear();
            self.has_toggled = true;
            ui.ctx().request_repaint();
        }
        (asked == Some(&Asked::Copy)).then(|| Action::Copy(copied(&shown)))
    }

    /// What to show and the search, once there is something to choose from.
    fn show_controls(&mut self, ui: &mut Ui, look: &Look, all: &[Step<'_>]) {
        let has_search = all.len() >= SEARCH_FROM || !self.query.is_empty();
        let is_mixed = all.windows(2).any(|pair| pair[0].kind != pair[1].kind);
        self.is_typing = false;
        if !has_search && !is_mixed && self.kind == 0 {
            return;
        }
        ui.add_space(6.0);
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = CONTROLS_GAP;
            let names = STEP_KINDS.map(|(name, _)| name);
            let name = "Which steps to show";
            if let Some(kind) = list(ui, look, name, &names, self.kind, KINDS_WIDTH) {
                self.kind = kind;
            }
            if has_search {
                let field = Field::search("Find a step", &mut self.query).hint("Find a step");
                self.is_typing = field.show(ui, look).has_focus();
            }
        });
        ui.add_space(2.0);
    }

    /// Draws one step and a line up to the symbol of the one `above`. Returns where the middle of its own symbol is.
    fn show_step(&mut self, ui: &mut Ui, look: &Look, step: &Step<'_>, above: Option<f32>) -> f32 {
        let place = ui.available_rect_before_wrap();
        let symbol = pos2(
            (place.left() + SYMBOL_SIZE / 2.0).round(),
            (place.top() + ROW_HEIGHT / 2.0).round(),
        );
        match step.kind {
            ItemKind::Tool => show_tool(ui, look, step),
            ItemKind::Thinking => {
                let is_open = self.is_open(step.key);
                let caret = if is_open {
                    icon::CARET_DOWN
                } else {
                    icon::CARET_RIGHT
                };
                if show_thinking(ui, look, step, is_open).clicked() {
                    self.toggle(step.key);
                }
                caret.paint(ui.painter(), symbol, SYMBOL_SIZE, look.fg3);
            }
            ItemKind::Error => show_words(ui, look, step, look.failed),
            ItemKind::Text => show_words(ui, look, step, look.fg2),
        }
        let painter = ui.painter();
        if let Some(status) = step.status {
            status_symbol(painter, symbol, SYMBOL_SIZE, look, status);
        } else if step.kind == ItemKind::Text {
            painter.circle_filled(symbol, DOT_RADIUS, look.fg3);
        }
        if let Some(above) = above {
            // Drawn with the lower row, so that it lies over the ground of either.
            let gap = SYMBOL_SIZE / 2.0 + LINE_GAP;
            thin_line(painter, look, symbol.x, above + gap, symbol.y - gap);
        }
        symbol.y
    }
}

/// What the buttons beside the heading ask for.
#[derive(PartialEq)]
enum Asked {
    Copy,
    Thinking,
}

/// The steps as text, each with its detail on the lines below.
fn copied(steps: &[Step<'_>]) -> String {
    let lines = steps.iter().flat_map(|step| [step.text, step.detail]);
    let lines: Vec<&str> = lines.filter(|line| !line.is_empty()).collect();
    lines.join("\n")
}

/// Takes the room of a step and returns the part for its text. Its first line has the height of a row, and `below` comes
/// after it.
fn take_room(ui: &mut Ui, below: f32) -> Rect {
    let width = ui.available_width();
    let (_, place) = ui.allocate_space(vec2(width, ROW_HEIGHT + below));
    place.with_min_x(place.left() + SYMBOL_SIZE + SYMBOL_GAP)
}

fn written_detail(
    ui: &Ui,
    look: &Look,
    step: &Step<'_>,
    width: f32,
) -> Option<std::sync::Arc<eframe::egui::Galley>> {
    let text = step.detail;
    let words = || written(ui.painter(), text, MONO, look.fg3, width, DETAIL_ROWS);
    (!text.is_empty()).then(words)
}

fn show_tool(ui: &mut Ui, look: &Look, step: &Step<'_>) {
    let width = ui.available_width() - SYMBOL_SIZE - SYMBOL_GAP;
    let detail = written_detail(ui, look, step, width);
    let below = detail
        .as_ref()
        .map_or(0.0, |detail| detail.size().y + BELOW_TEXT - 4.0);
    let place = take_room(ui, below);
    if step.status == Some(NodeStatus::Working) {
        let ground = Rect::from_min_max(
            pos2(
                place.left() - SYMBOL_SIZE - SYMBOL_GAP - ROW_INSET,
                place.top(),
            ),
            place.max + vec2(ROW_INSET, 0.0),
        );
        let color = look.working.gamma_multiply(0.12);
        ui.painter()
            .rect_filled(ground, CornerRadius::same(RADIUS), color);
    }
    let middle = place.top() + ROW_HEIGHT / 2.0;
    let word = layout(ui.painter(), step.word, SMALL, look.fg3, f32::INFINITY, 1);
    let word_left = (place.right() - word.size().x).round();
    let word_top = (middle - word.size().y / 2.0).round();
    paint_text(ui.painter(), pos2(word_left, word_top), word);
    let room = word_left - SYMBOL_GAP - place.left();
    let text = layout(ui.painter(), step.text, MONO, look.fg, room, 1);
    let is_cut = text.elided;
    let at = pos2(place.left(), (middle - text.size().y / 2.0).round());
    let words = Rect::from_min_size(at, text.size());
    paint_text(ui.painter(), at, text);
    let response = ui.interact(words, ui.make_persistent_id("text"), Sense::hover());
    let spoken = format!("{}: {}", step.word, step.text);
    response.widget_info(|| WidgetInfo::labeled(Role::Label, true, &spoken));
    if is_cut {
        response.on_hover_text(step.text);
    }
    if let Some(detail) = detail {
        let at = pos2(place.left(), place.top() + ROW_HEIGHT - 4.0);
        show_written(ui, at, detail);
    }
}

/// A text or an error, over as many lines as it needs.
fn show_words(ui: &mut Ui, look: &Look, step: &Step<'_>, color: eframe::egui::Color32) {
    let width = ui.available_width() - SYMBOL_SIZE - SYMBOL_GAP;
    let text = written(ui.painter(), step.text, TEXT, color, width, usize::MAX);
    let detail = written_detail(ui, look, step, width);
    let text_height = text.size().y;
    let detail_height = detail.as_ref().map_or(0.0, |detail| detail.size().y);
    let place = take_room(ui, (text_height - TEXT.line + detail_height).max(0.0));
    let top = place.top() + (ROW_HEIGHT - TEXT.line) / 2.0;
    show_written(ui, pos2(place.left(), top), text);
    if let Some(detail) = detail {
        show_written(ui, pos2(place.left(), top + text_height), detail);
    }
}

/// A line that opens and closes what the helper thought.
fn show_thinking(ui: &mut Ui, look: &Look, step: &Step<'_>, is_open: bool) -> Response {
    let width = ui.available_width() - SYMBOL_SIZE - SYMBOL_GAP;
    let text = is_open.then(|| written(ui.painter(), step.text, TEXT, look.fg2, width, usize::MAX));
    let below = text
        .as_ref()
        .map_or(0.0, |text| text.size().y + BELOW_TEXT - 4.0);
    let place = take_room(ui, below);
    let line = Rect::from_min_max(
        pos2(place.left() - SYMBOL_SIZE - SYMBOL_GAP, place.top()),
        pos2(place.right(), place.top() + ROW_HEIGHT),
    );
    let response = ui
        .interact(line, ui.make_persistent_id("thinking"), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let open = is_open;
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, open, "Thinking"));
    focus_ring(ui, look, &response);
    let color = if response.hovered() {
        look.fg
    } else {
        look.fg2
    };
    let word = layout(ui.painter(), "Thinking", MEDIUM, color, f32::INFINITY, 1);
    let word_right = place.left() + word.size().x;
    let top = (line.center().y - word.size().y / 2.0).round();
    paint_text(ui.painter(), pos2(place.left(), top), word);
    match text {
        Some(text) => {
            let at = pos2(place.left(), line.bottom() - 4.0);
            show_written(ui, at, text);
        }
        None => {
            let left = word_right + SYMBOL_GAP;
            let first = step.text.lines().find(|line| !line.trim().is_empty());
            let first = first.unwrap_or_default();
            let room = place.right() - left;
            let first = layout(ui.painter(), first, TEXT, look.fg3, room, 1);
            let top = (line.center().y - first.size().y / 2.0).round();
            paint_text(ui.painter(), pos2(left, top), first);
        }
    }
    response
}
