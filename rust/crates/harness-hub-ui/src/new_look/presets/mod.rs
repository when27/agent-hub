//! The Presets & Pipeline page of the new look: four teams to choose from, who does what with which model, and how far
//! a run of High is. The browser's page is in `page/new-look/presets.js` and `presets.css`.
//!
//! What it says is in `model`, the same rules as in the page's `presets-model.js`, compared through
//! `rust/fixtures/presets.json`. It changes nothing itself, but returns what was asked for.

mod cards;
mod model;
#[cfg(test)]
mod page_tests;
mod pipeline;
mod table;
#[cfg(test)]
mod tests;

use super::controls::Button;
use super::paint_text;
use super::theme::{LEAD_TITLE, Look, TEXT, TextKind, layout};
use crate::shell::presets::Action;
use eframe::egui::{
    Align, Color32, Frame, Id, Layout, Margin, Rect, Role, ScrollArea, Sense, Ui, UiBuilder, Vec2,
    WidgetInfo, pos2, vec2,
};
use hub_protocol::{HubSettings, PresetId};
use serde_json::{Value, json};

const MOST_WIDTH: f32 = 1120.0;
/// In less room, the right end is cut off. Even the smallest window with an open sidebar has more.
const LEAST_WIDTH: f32 = 200.0;
const SECTION_GAP: f32 = 26.0;
const HEAD_HEIGHT: f32 = 30.0;
const HEAD_GAP: f32 = 8.0;

/// What the page shows.
pub struct Facts<'a> {
    pub settings: &'a HubSettings,
    /// The answer to `GET /models`, once it is there.
    pub models: Option<&'a Value>,
    pub is_loading_models: bool,
    pub models_error: Option<&'a str>,
    /// The answer to `GET /pipeline`, once it is there.
    pub pipeline: Option<&'a Value>,
    pub now_ms: f64,
}

/// How much room the page has, at the same widths as in the browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Room {
    /// One card in a row, and a model above its effort.
    Tiny,
    /// The steps of the pipeline below each other.
    Narrow,
    /// Two cards in a row, and the models below the words.
    Medium,
    Wide,
}

impl Room {
    fn of(width: f32) -> Self {
        match width {
            width if width >= 900.0 => Self::Wide,
            width if width >= 620.0 => Self::Medium,
            width if width >= 460.0 => Self::Narrow,
            _ => Self::Tiny,
        }
    }
}

/// What the page remembers from one frame to the next.
#[derive(Default)]
pub struct Page {
    /// Whether the models of the other presets are open, for the preset it was last said for.
    others: Option<(Option<PresetId>, bool)>,
    /// The run that was chosen in the list.
    run: Option<String>,
    focused: Option<Id>,
}

impl Page {
    pub fn show(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> Action {
        let mut action = Action::default();
        let area = ScrollArea::vertical()
            .auto_shrink(false)
            .id_salt("new_look_presets");
        area.show(ui, |ui| {
            let room = Room::of(ui.available_width());
            let (side, top, bottom) = if room <= Room::Narrow {
                (12, 14, 28)
            } else {
                (26, 22, 40)
            };
            let margin = Margin {
                left: side,
                right: side,
                top,
                bottom,
            };
            let width = ui.available_width().min(MOST_WIDTH) - 2.0 * f32::from(side);
            Frame::new().inner_margin(margin).show(ui, |ui| {
                ui.set_width(width.max(LEAST_WIDTH));
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                self.show_parts(ui, look, facts, room, &mut action);
            });
            self.follow_keyboard(ui);
        });
        action
    }

    fn show_parts(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        facts: &Facts<'_>,
        room: Room,
        action: &mut Action,
    ) {
        let preset = facts.settings.preset;
        if let Some(chosen) = cards::show(ui, look, preset, room) {
            action.patch = Some(json!({ "preset": chosen }));
        }
        let others_open = match self.others {
            Some((of, is_open)) if of == preset => is_open,
            _ => preset.is_none(),
        };
        let others_open = table::show(ui, look, facts, room, others_open, action);
        self.others = Some((preset, others_open));
        action.refresh_pipeline = pipeline::show(ui, look, facts, room, &mut self.run);
    }

    /// Scrolls to the control that the keyboard just came to.
    fn follow_keyboard(&mut self, ui: &Ui) {
        let focused = ui.memory(|memory| memory.focused());
        if focused == self.focused {
            return;
        }
        self.focused = focused;
        let Some(control) = focused.and_then(|id| ui.ctx().read_response(id)) else {
            return;
        };
        // One that is cut off lies on this page, and not in a bar.
        if control.interact_rect != control.rect {
            ui.scroll_to_rect(control.rect.expand(12.0), None);
        }
    }
}

/// Text over as many lines as it needs. Screen readers get it, too.
fn show_text(ui: &mut Ui, text: &str, kind: TextKind, color: Color32) {
    show_text_as(ui, text, kind, color, Role::Label);
}

fn show_text_as(ui: &mut Ui, text: &str, kind: TextKind, color: Color32, role: Role) {
    let width = ui.available_width();
    let words = layout(ui.painter(), text, kind, color, width, usize::MAX);
    let (place, response) = ui.allocate_exact_size(words.size(), Sense::hover());
    response.widget_info(|| WidgetInfo::labeled(role, true, text));
    paint_text(ui.painter(), place.min.round(), words);
}

/// Says `spoken` to screen readers for what is painted in `place`.
fn speak(ui: &Ui, place: Rect, spoken: &str) {
    let id = ui.make_persistent_id(("spoken", spoken));
    ui.interact(place, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(Role::Label, true, spoken));
}

/// The title of a part of the page, with its controls at the right end or, when there is no room, below it.
/// `controls_width` is the room that `controls` needs.
fn show_head<R>(
    ui: &mut Ui,
    look: &Look,
    title: &str,
    controls_width: f32,
    controls: impl FnOnce(&mut Ui) -> R,
) -> R {
    ui.add_space(SECTION_GAP);
    let width = ui.available_width();
    let word = layout(ui.painter(), title, LEAD_TITLE, look.fg, width, 1);
    let is_below = word.size().x + HEAD_GAP + controls_width > width;
    let rows = if is_below { 2.0 } else { 1.0 };
    let (_, place) = ui.allocate_space(vec2(width, rows * HEAD_HEIGHT + (rows - 1.0) * 4.0));
    let at = pos2(
        place.left(),
        place.top() + (HEAD_HEIGHT - word.size().y) / 2.0,
    );
    let heading = Rect::from_min_size(at.round(), word.size());
    let id = ui.make_persistent_id(("heading", title));
    ui.interact(heading, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(Role::Heading, true, title));
    paint_text(ui.painter(), heading.min, word);

    let left = if is_below {
        place.left()
    } else {
        place.right() - controls_width
    };
    let row = Rect::from_min_max(pos2(left, place.bottom() - HEAD_HEIGHT), place.max);
    let mut ui = child(ui, "head", row);
    ui.spacing_mut().item_spacing.x = HEAD_GAP;
    controls(&mut ui)
}

/// A `Ui` in `place`, with its parts beside each other.
fn child(ui: &mut Ui, salt: &str, place: Rect) -> Ui {
    let builder = UiBuilder::new()
        .id_salt(salt)
        .max_rect(place)
        .layout(Layout::left_to_right(Align::Min));
    let mut child = ui.new_child(builder);
    child.spacing_mut().item_spacing = Vec2::ZERO;
    child
}

/// A grey line below a title.
fn show_lead(ui: &mut Ui, look: &Look, text: &str) {
    ui.add_space(2.0);
    show_text(ui, text, TEXT, look.fg3);
}

fn refresh_button(text: &str) -> Button<'_> {
    Button::quiet(text).with_icon(super::icon::REFRESH)
}
