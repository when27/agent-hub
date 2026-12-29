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
use super::page;
use super::theme::Look;
use crate::shell::presets::Action;
use eframe::egui::Ui;
use hub_protocol::{HubSettings, PresetId, RoleKey};
use serde_json::{Value, json};

const MOST_WIDTH: f32 = 1120.0;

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

/// The one open model picker: its search text, the agent chip that the user chose for a custom
/// model, and the option that the keyboard is on.
#[derive(Default)]
pub(super) struct Picker {
    open: Option<RoleKey>,
    query: String,
    selected_agent: Option<&'static str>,
    highlight: Option<usize>,
    focus_search: bool,
    focus_trigger: bool,
    scroll_highlight: bool,
}

impl Picker {
    fn close(&mut self) {
        self.open = None;
        self.query.clear();
        self.selected_agent = None;
        self.highlight = None;
        self.focus_search = false;
        self.scroll_highlight = false;
    }
}

/// What the page remembers from one frame to the next.
#[derive(Default)]
pub struct Page {
    /// Whether the models of the other presets are open, for the preset it was last said for.
    others: Option<(Option<PresetId>, bool)>,
    /// The run that was chosen in the list.
    run: Option<String>,
    picker: Picker,
    scroll: page::Scroll,
}

impl Page {
    pub fn show(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> Action {
        let mut action = Action::default();
        let mut scroll = std::mem::take(&mut self.scroll);
        scroll.show(ui, "new_look_presets", MOST_WIDTH, |ui, width| {
            self.show_parts(ui, look, facts, Room::of(width), &mut action);
        });
        self.scroll = scroll;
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
        let others_open = table::show(ui, look, facts, room, others_open, &mut self.picker, action);
        self.others = Some((preset, others_open));
        action.refresh_pipeline = pipeline::show(ui, look, facts, room, &mut self.run);
    }
}

fn refresh_button(text: &str) -> Button<'_> {
    Button::quiet(text).with_icon(super::icon::REFRESH)
}
