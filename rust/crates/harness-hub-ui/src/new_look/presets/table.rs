//! Who does what, and with which model.

use super::super::badge::plate;
use super::super::controls::{Button, Row, list, list_id, list_of_rows};
use super::super::theme::{Look, MEDIUM, MONO, SMALL, STRONG, TEXT, TextKind, layout};
use super::super::{icon, paint_text};
use super::cards::{BADGE, BADGE_CORNERS};
use super::model::{
    Catalog, ModelChoice, TeamModel, TeamRow, changed_count, choose_effort, choose_model,
    model_catalog, model_choice, models_note, table_titles, team_table,
};
use super::page::{HEAD_GAP, child, show_head, show_lead, show_text, speak};
use super::{Facts, Room, refresh_button};
use crate::shell::presets::Action;
use eframe::egui::{Color32, Galley, Pos2, Rect, Ui, pos2, vec2};
use hub_protocol::{RoleKey, RoleOverride};
use serde_json::{Map, Value, json};
use std::sync::Arc;

const GAP: f32 = 14.0;
/// From the left edge to the name of a role.
const INDENT: f32 = BADGE + GAP;
const ROLE_WIDTH: f32 = 172.0;
const COUNT_WIDTH: f32 = 84.0;
const MODELS_WIDTH: f32 = 410.0;
const LEAST_ROW: f32 = 47.0;

const LIST_HEIGHT: f32 = 30.0;
const LIST_GAP: f32 = 6.0;
const EFFORT_WIDTH: f32 = 152.0;

/// Returns whether the models of the other presets are open now.
pub fn show(
    ui: &mut Ui,
    look: &Look,
    facts: &Facts<'_>,
    room: Room,
    others_open: bool,
    action: &mut Action,
) -> bool {
    let preset = facts.settings.preset;
    let titles = table_titles(preset);
    let needs_focus = show_table_head(ui, look, facts, &titles.title, action);
    show_lead(
        ui,
        look,
        if preset.is_some() {
            "A model you choose counts for every preset. The auditor's is also the final judge's in High."
        } else {
            "Without a preset there's no fixed team. The models below wait until you choose one."
        },
    );
    let note = models_note(facts.models, facts.is_loading_models, facts.models_error);
    if !note.is_empty() {
        ui.add_space(6.0);
        let is_error = facts.models_error.is_some();
        show_text(
            ui,
            &note,
            TEXT,
            if is_error { look.failed } else { look.fg2 },
        );
    }

    let team = team_table(preset);
    let catalog = model_catalog(facts.models, facts.is_loading_models);
    let mut models = team
        .rows
        .iter()
        .chain(&team.others)
        .flat_map(|row| row.models.iter());
    let first = models.next().map(|model| model.key);
    let table = Table {
        look,
        facts,
        room,
        catalog: &catalog,
        focus: first.filter(|_| needs_focus),
    };
    if !team.rows.is_empty() {
        table.show(ui, &team.rows, action);
    }

    ui.add_space(12.0);
    paint_line(ui, look, ui.cursor().min);
    ui.add_space(9.0);
    let keys: Vec<RoleKey> = team
        .others
        .iter()
        .flat_map(|row| row.models.iter().map(|model| model.key))
        .collect();
    let changed = changed_count(facts.settings, &keys);
    let others_open = others_open != show_fold(ui, look, &titles.others, others_open, changed);
    if others_open {
        table.show(ui, &team.others, action);
    }
    others_open
}

/// Returns whether the keyboard needs a new place, because its button goes away and no other can take it.
fn show_table_head(
    ui: &mut Ui,
    look: &Look,
    facts: &Facts<'_>,
    title: &str,
    action: &mut Action,
) -> bool {
    let mut refresh = refresh_button("Refresh models");
    let reset = Button::quiet("Reset all").with_icon(icon::RESET);
    let is_changed = changed_count(facts.settings, &RoleKey::ALL) > 0;
    let reset_width = if is_changed {
        HEAD_GAP + reset.size(ui).x
    } else {
        0.0
    };
    let mut width = refresh.size(ui).x + reset_width;
    if width > ui.available_width() {
        refresh = Button::icon(icon::REFRESH, "Refresh models");
        width = refresh.size(ui).x + reset_width;
    }
    show_head(ui, look, title, width, |ui| {
        let is_reset = is_changed
            && reset
                .show(ui, look)
                .on_hover_text("Give every role its default model again")
                .clicked();
        ui.add_enabled_ui(!facts.is_loading_models, |ui| {
            let refresh = refresh
                .show(ui, look)
                .on_hover_text("Ask your agents again which models they have");
            action.refresh_models = refresh.clicked();
            if is_reset && !facts.is_loading_models {
                refresh.request_focus(); // the other button goes away
            }
        });
        if is_reset {
            let none = RoleKey::ALL.map(|key| (key.setting_name().to_owned(), Value::Null));
            action.patch = Some(Value::Object(Map::from_iter(none)));
        }
        is_reset && facts.is_loading_models
    })
}

/// The title that opens and closes the models of the other presets. Returns whether it was clicked.
fn show_fold(ui: &mut Ui, look: &Look, title: &str, is_open: bool, changed: usize) -> bool {
    let sign = if is_open {
        icon::CARET_DOWN
    } else {
        icon::CARET_RIGHT
    };
    let button = Button::quiet(title)
        .with_icon(sign)
        .changing("other presets", title);
    let (_, place) = ui.allocate_space(vec2(ui.available_width(), LIST_HEIGHT));
    // The arrow stands where the badges do.
    let response = button.show_at(ui, look, place.min - vec2(8.0, 0.0));
    ui.ctx()
        .accesskit_node_builder(response.id, |node| node.set_expanded(is_open));
    if changed > 0 {
        let text = format!("{changed} changed");
        let word = layout(ui.painter(), &text, MEDIUM, look.fg3, f32::INFINITY, 1);
        let at = pos2(
            response.rect.right(),
            place.center().y - word.size().y / 2.0,
        );
        let place = Rect::from_min_size(at.round(), word.size());
        speak(ui, place, &text);
        paint_text(ui.painter(), place.min, word);
    }
    response.clicked()
}

fn paint_line(ui: &Ui, look: &Look, left_top: Pos2) {
    let line = Rect::from_min_size(left_top.round(), vec2(ui.available_width(), 1.0));
    ui.painter().rect_filled(line, 0, look.line);
}

/// Over as many lines as it needs.
fn words(ui: &Ui, text: &str, kind: TextKind, color: Color32, width: f32) -> Arc<Galley> {
    layout(ui.painter(), text, kind, color, width, usize::MAX)
}

struct Table<'a> {
    look: &'a Look,
    facts: &'a Facts<'a>,
    room: Room,
    catalog: &'a Catalog,
    /// The role whose list gets the keyboard now.
    focus: Option<RoleKey>,
}

impl Table<'_> {
    fn show(&self, ui: &mut Ui, rows: &[TeamRow], action: &mut Action) {
        ui.add_space(10.0);
        if self.room == Room::Wide {
            self.show_titles(ui, rows.iter().any(|row| row.count.is_some()));
        }
        for row in rows {
            self.show_row(ui, row, action);
        }
    }

    fn show_titles(&self, ui: &mut Ui, has_count: bool) {
        let (_, place) = ui.allocate_space(vec2(ui.available_width(), SMALL.line + 6.0));
        let models = place.width() - MODELS_WIDTH;
        let mut titles = vec![
            (INDENT, "Role"),
            (ROLE_WIDTH + GAP, "Job"),
            (models, "Model"),
        ];
        if has_count {
            titles.push((models - GAP - COUNT_WIDTH, "How many"));
        }
        for (left, title) in titles {
            let word = words(ui, title, SMALL, self.look.fg3, f32::INFINITY);
            paint_text(ui.painter(), (place.min + vec2(left, 0.0)).round(), word);
        }
    }

    fn show_row(&self, ui: &mut Ui, row: &TeamRow, action: &mut Action) {
        let settings = self.facts.settings;
        let choices: Vec<(&TeamModel, ModelChoice)> = row
            .models
            .iter()
            .map(|model| {
                let choice = model_choice(settings.preset, model.key, settings, self.catalog);
                (model, choice)
            })
            .collect();
        let heights = choices.iter().map(|(_, choice)| self.choice_height(choice));
        let models_height = heights.sum::<f32>() + (choices.len() as f32 - 1.0) * LIST_GAP;

        let width = ui.available_width();
        let count = row.count.as_deref().unwrap_or_default();
        let job_left = ROLE_WIDTH + GAP;
        let (job_width, count_left) = match (self.room, count) {
            (Room::Wide, "") => (width - MODELS_WIDTH - GAP - job_left, 0.0),
            (Room::Wide, _) => {
                let count_left = width - MODELS_WIDTH - GAP - COUNT_WIDTH;
                (count_left - GAP - job_left, count_left)
            }
            (Room::Medium, _) => {
                let count_left = width - COUNT_WIDTH;
                (count_left - GAP - job_left, count_left)
            }
            _ => (width - INDENT, 0.0),
        };
        let job = words(ui, row.job, TEXT, self.look.fg2, job_width);
        let count_word = words(ui, count, MONO, self.look.fg, f32::INFINITY);

        // The middle of the first line, the job's top, the models' place and the height of all, from the row's top.
        let (middle, job_at, models_at, height) = match self.room {
            Room::Wide => {
                let content = BADGE.max(job.size().y).max(models_height);
                let height = LEAST_ROW.max(content + 17.0);
                let middle = 1.0 + (height - 1.0) / 2.0;
                let job_at = vec2(job_left, middle - job.size().y / 2.0);
                let models_at = vec2(width - MODELS_WIDTH, middle - models_height / 2.0);
                (middle, job_at, models_at, height)
            }
            Room::Medium => {
                let line = BADGE.max(job.size().y);
                let middle = 9.0 + line / 2.0;
                let job_at = vec2(job_left, middle - job.size().y / 2.0);
                let models_at = vec2(INDENT, 9.0 + line + 8.0);
                (middle, job_at, models_at, models_at.y + models_height + 8.0)
            }
            Room::Narrow | Room::Tiny => {
                let job_at = vec2(INDENT, 11.0 + BADGE);
                let models_at = vec2(INDENT, job_at.y + job.size().y + 8.0);
                (
                    11.0 + BADGE / 2.0,
                    job_at,
                    models_at,
                    models_at.y + models_height + 10.0,
                )
            }
        };
        let count_left = if self.room <= Room::Narrow {
            width - count_word.size().x
        } else {
            count_left
        };

        let line_top = ui.cursor().min;
        paint_line(ui, self.look, line_top);
        let (_, place) = ui.allocate_space(vec2(width, height.ceil()));
        let spoken = match count {
            "" => format!("{}: {}", row.name, row.job),
            _ => format!("{}, {count}: {}", row.name, row.job),
        };
        speak(ui, place, &spoken);
        let badge = Rect::from_center_size(
            place.min + vec2(BADGE / 2.0, middle.round()),
            vec2(BADGE, BADGE),
        );
        let (fill, symbol) = self.look.badge(row.badge.node_role());
        let sign = row.badge.icon();
        plate(ui.painter(), badge, BADGE_CORNERS, fill, sign, symbol);
        let name = words(ui, row.name, STRONG, self.look.fg, f32::INFINITY);
        let name_at = vec2(INDENT, middle - name.size().y / 2.0);
        let count_at = vec2(count_left, middle - count_word.size().y / 2.0);
        for (at, words) in [(name_at, name), (job_at, job), (count_at, count_word)] {
            paint_text(ui.painter(), (place.min + at).round(), words);
        }

        let mut top = place.top() + models_at.y;
        for (model, choice) in &choices {
            let height = self.choice_height(choice);
            let place = Rect::from_min_max(
                pos2(place.left() + models_at.x, top).round(),
                pos2(place.right(), top + height).round(),
            );
            if let Some(chosen) = self.show_choice(ui, model, choice, place) {
                action.patch = Some(json!({ model.key.setting_name(): chosen }));
            }
            top += height + LIST_GAP;
        }
    }

    fn choice_height(&self, choice: &ModelChoice) -> f32 {
        if self.room == Room::Tiny && !choice.value.is_empty() {
            2.0 * LIST_HEIGHT + LIST_GAP
        } else {
            LIST_HEIGHT
        }
    }

    /// The model of a role, and once one is chosen, its effort and the way back to the default. Returns the new
    /// setting, which is `None` for the default.
    fn show_choice(
        &self,
        ui: &mut Ui,
        model: &TeamModel,
        choice: &ModelChoice,
        place: Rect,
    ) -> Option<Option<RoleOverride>> {
        let (key, settings) = (model.key, self.facts.settings);
        let is_changed = !choice.value.is_empty();
        let has_effort = is_changed && !choice.efforts.is_empty();
        let is_below = self.room == Room::Tiny;
        let reset_width = LIST_HEIGHT;
        let effort_width = match (has_effort, is_below) {
            (false, _) => 0.0,
            (true, false) => EFFORT_WIDTH,
            (true, true) => place.width() - LIST_GAP - reset_width,
        };
        let mut model_width = place.width();
        if is_changed && !is_below {
            model_width -= LIST_GAP + reset_width;
            if has_effort {
                model_width -= LIST_GAP + effort_width;
            }
        }

        let mut ui = child(ui, key.setting_name(), place);
        let model_name = format!("{}: model", model.label);
        let model_list = list_id(&ui, &model_name);
        if self.focus == Some(key) {
            ui.memory_mut(|memory| memory.request_focus(model_list));
        }
        let (rows, values, chosen) = model_rows(choice);
        let picked = list_of_rows(&mut ui, self.look, &model_name, &rows, chosen, model_width);
        let mut answer =
            picked.map(|index| choose_model(key, values[index], settings, self.catalog));
        if !is_changed {
            return answer;
        }

        let left_top = if is_below {
            place.left_top() + vec2(0.0, LIST_HEIGHT + LIST_GAP)
        } else {
            place.left_top() + vec2(model_width + LIST_GAP, 0.0)
        };
        let mut ui = child(&mut ui, "more", Rect::from_min_max(left_top, place.max));
        ui.spacing_mut().item_spacing.x = LIST_GAP;
        if has_effort {
            let name = format!("{}: effort", model.label);
            let texts: Vec<&str> = choice.efforts.iter().map(|one| one.text.as_str()).collect();
            let mut efforts = choice.efforts.iter();
            let now = efforts.position(|one| one.value == choice.effort);
            if let Some(index) = list(
                &mut ui,
                self.look,
                &name,
                &texts,
                now.unwrap_or(0),
                effort_width,
            ) {
                answer = Some(choose_effort(key, &choice.efforts[index].value, settings));
            }
        }
        let name = format!("{}: back to the default", model.label);
        let reset = Button::icon(icon::RESET, &name).show(&mut ui, self.look);
        if reset.clicked() {
            ui.memory_mut(|memory| memory.request_focus(model_list)); // this button goes away
            answer = Some(None);
        }
        answer
    }
}

/// The rows of a list of models, the value of each choice, and which one is chosen.
fn model_rows(choice: &ModelChoice) -> (Vec<Row<'_>>, Vec<&str>, usize) {
    let mut rows = vec![Row::Choice(&choice.default_text)];
    let mut values = vec![""];
    if let Some(unknown) = &choice.unknown {
        rows.push(Row::Choice(&unknown.text));
        values.push(&unknown.value);
    }
    if !choice.hint.is_empty() {
        rows.push(Row::Heading(choice.hint));
    }
    for group in &choice.groups {
        rows.push(Row::Heading(&group.label));
        for option in &group.options {
            rows.push(Row::Choice(&option.text));
            values.push(&option.value);
        }
    }
    let is_chosen = |value: &&str| *value == choice.value;
    let chosen = values.iter().position(is_chosen).unwrap_or(0);
    (rows, values, chosen)
}
