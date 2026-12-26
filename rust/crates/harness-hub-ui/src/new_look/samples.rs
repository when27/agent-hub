//! Every colour, text size, icon and control on one sheet, to compare with the page's
//! (`node dev/demo-page.js --new-look`). S opens it in the trial.

use super::badge::{Corners, crew_badge, role_badge, status_symbol};
use super::controls::{Button, Field, SwitchKind, list, on_off, switch};
use super::theme::{
    HEADING, LEAD_TITLE, Look, ROLES, SMALL, STATES, STRONG, TEXT, TYPE, TextKind, layout,
};
use super::{icon, paint_text};
use crate::state::NodeStatus;
use eframe::egui::{Color32, Frame, Rect, ScrollArea, Sense, Stroke, StrokeKind, Ui, Vec2, vec2};

const EDGE: f32 = 24.0;
const BETWEEN: f32 = 14.0;
const BETWEEN_SECTIONS: f32 = 28.0;
const BELOW_NAME: f32 = 10.0;
const FIELD_WIDTH: f32 = 210.0;
const MODELS: [&str; 4] = [
    "Gemini 4 Neon",
    "GPT 6.3 Astra",
    "DeepSeek V4.1 Flash",
    "A model with a name that is much too long for this list",
];

/// What was chosen or typed on the sheet, so that every control can be tried.
pub struct Samples {
    preset: usize,
    shown: usize,
    on_off: [bool; 2],
    searches: [String; 2],
    ports: [String; 2],
    model: usize,
}

impl Default for Samples {
    fn default() -> Self {
        Self {
            preset: 2,
            shown: 0,
            on_off: [false, true],
            searches: ["", "checkout"].map(str::to_owned),
            ports: ["8123", "81x3"].map(str::to_owned),
            model: 0,
        }
    }
}

impl Samples {
    pub fn show(&mut self, ui: &mut Ui, look: &Look) {
        ScrollArea::vertical().auto_shrink(false).show(ui, |ui| {
            Frame::new().inner_margin(EDGE).show(ui, |ui| {
                ui.spacing_mut().item_spacing = vec2(BETWEEN, BETWEEN);
                ui.spacing_mut().interact_size.y = 0.0;
                section(ui, look, "Colours", colours);
                section(ui, look, "Text", texts);
                section(ui, look, "Icons", icons);
                section(ui, look, "Badges", badges);
                section(ui, look, "Buttons", buttons);
                section(ui, look, "Switches", |ui, look| self.switches(ui, look));
                section(ui, look, "Fields", |ui, look| self.fields(ui, look));
                section(ui, look, "Lists", |ui, look| self.lists(ui, look));
            });
        });
    }

    fn switches(&mut self, ui: &mut Ui, look: &Look) {
        ui.horizontal_wrapped(|ui| {
            let presets = ["None", "Low", "Medium", "High"];
            let shown = ["Everything", "Running", "This chat"];
            let main = SwitchKind::Main;
            if let Some(it) = switch(ui, look, "Preset", &presets, self.preset, main) {
                self.preset = it;
            }
            if let Some(it) = switch(ui, look, "Show", &shown, self.shown, SwitchKind::Normal) {
                self.shown = it;
            }
            for (index, is_on) in self.on_off.iter_mut().enumerate() {
                let name = ["Sounds", "Auto-fit"][index];
                *is_on = on_off(ui, look, name, *is_on).unwrap_or(*is_on);
            }
            ui.disable();
            on_off(ui, look, "Off and switched off", false);
            on_off(ui, look, "On and switched off", true);
        });
    }

    fn fields(&mut self, ui: &mut Ui, look: &Look) {
        ui.horizontal_top(|ui| {
            for (index, text) in self.searches.iter_mut().enumerate() {
                let field = Field::search(["Search cards", "Search again"][index], text);
                field.hint("Search cards").width(FIELD_WIDTH).show(ui, look);
            }
            for (index, text) in self.ports.iter_mut().enumerate() {
                let is_number = text.parse::<u16>().is_ok_and(|port| port > 0);
                let error = (!is_number).then_some("Use a number from 1 to 65535.");
                let field = Field::new(["Port", "Another port"][index], text);
                field.width(FIELD_WIDTH).error(error).show(ui, look);
            }
        });
    }

    fn lists(&mut self, ui: &mut Ui, look: &Look) {
        ui.horizontal(|ui| {
            let (model, width) = (self.model, FIELD_WIDTH);
            if let Some(it) = list(ui, look, "Auditor", &MODELS, model, width) {
                self.model = it;
            }
            ui.disable();
            list(ui, look, "Switched off", &MODELS, model, width);
        });
    }
}

fn section(ui: &mut Ui, look: &Look, name: &str, content: impl FnOnce(&mut Ui, &Look)) {
    ui.scope(|ui| {
        ui.spacing_mut().item_spacing.y = BELOW_NAME;
        words(ui, name, HEADING, look.fg2);
        content(ui, look);
    });
    ui.add_space(BETWEEN_SECTIONS - BETWEEN);
}

/// One line of text that takes its room from the layout.
fn words(ui: &mut Ui, text: &str, kind: TextKind, color: Color32) {
    let galley = layout(ui.painter(), text, kind, color, f32::INFINITY, 1);
    let (rect, _) = ui.allocate_exact_size(galley.size(), Sense::hover());
    paint_text(ui.painter(), rect.min.round(), galley);
}

fn colours(ui: &mut Ui, look: &Look) {
    ui.horizontal_wrapped(|ui| {
        for (name, color) in look.tokens() {
            let (place, _) = ui.allocate_exact_size(vec2(64.0, 60.0), Sense::hover());
            let swatch = Rect::from_min_size(place.min, vec2(40.0, 40.0));
            let border = Stroke::new(1.0, look.line);
            ui.painter()
                .rect(swatch, 6, color, border, StrokeKind::Inside);
            let word = layout(ui.painter(), name, SMALL, look.fg3, f32::INFINITY, 1);
            let at = place.left_bottom() - vec2(0.0, word.size().y);
            paint_text(ui.painter(), at.round(), word);
        }
    });
}

fn texts(ui: &mut Ui, look: &Look) {
    for (name, kind) in TYPE {
        ui.horizontal(|ui| {
            words(ui, "Build the checkout form 0123", kind, look.fg);
            words(ui, name, SMALL, look.fg3);
        });
    }
    for kind in [LEAD_TITLE, TEXT] {
        words(ui, "Привет, 你好, γειά 👋 ✓", kind, look.fg);
    }
}

fn icons(ui: &mut Ui, look: &Look) {
    ui.horizontal_wrapped(|ui| {
        for (name, icon) in icon::ALL {
            let (rect, response) = ui.allocate_exact_size(Vec2::splat(20.0), Sense::hover());
            icon.paint(ui.painter(), rect.center(), 20.0, look.fg2);
            response.on_hover_text(name);
        }
    });
}

fn badges(ui: &mut Ui, look: &Look) {
    for (size, corners) in [(46.0, Corners::TopLeft(7.0)), (30.0, Corners::All(5.0))] {
        ui.horizontal(|ui| {
            for role in ROLES {
                let (rect, _) = ui.allocate_exact_size(Vec2::splat(size), Sense::hover());
                role_badge(ui.painter(), rect, corners, look, role);
            }
        });
    }
    ui.horizontal(|ui| {
        let states = [
            NodeStatus::Working,
            NodeStatus::Done,
            NodeStatus::Timeout,
            NodeStatus::Failed,
            NodeStatus::Cancelled,
            NodeStatus::Stopped,
            NodeStatus::Idle,
            NodeStatus::Closed,
        ];
        for (role, state) in ROLES.into_iter().zip(states) {
            let (rect, _) = ui.allocate_exact_size(Vec2::splat(22.0), Sense::hover());
            let is_picked = state == NodeStatus::Failed;
            crew_badge(ui.painter(), rect, look, role, state, look.frame, is_picked);
        }
    });
    ui.horizontal(|ui| {
        ui.set_min_height(STRONG.line);
        for state in STATES {
            ui.scope(|ui| {
                ui.spacing_mut().item_spacing.x = 5.0;
                let (rect, _) = ui.allocate_exact_size(Vec2::splat(15.0), Sense::hover());
                status_symbol(ui.painter(), rect.center(), 15.0, look, state);
                words(ui, &format!("{state:?}"), STRONG, look.status(state));
            });
        }
    });
}

fn buttons(ui: &mut Ui, look: &Look) {
    ui.horizontal_wrapped(|ui| {
        for is_enabled in [true, false] {
            ui.push_id(is_enabled, |ui| {
                if !is_enabled {
                    ui.disable();
                }
                for button in [
                    Button::main("Update now").with_icon(icon::UPDATE),
                    Button::plain("Reset").with_icon(icon::RESET),
                    Button::quiet("Clear finished").with_icon(icon::CLEAR),
                ] {
                    button.show(ui, look);
                }
            });
        }
        for button in [
            Button::quiet("Copy").with_icon(icon::COPY).small(),
            Button::icon(icon::MINUS, "Zoom out"),
            Button::icon(icon::PLUS, "Zoom in"),
            Button::icon(icon::CLOSE, "Close").small(),
        ] {
            button.show(ui, look);
        }
    });
}
