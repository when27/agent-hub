//! Who does what, and with which model.

use super::super::badge::plate;
use super::super::controls::{Button, Field, field_box, list, list_id};
use super::super::provider_icons::{Provider, paint_provider_icon, provider_for_model};
use super::super::theme::{Look, MENU, MONO, SMALL, STRONG, TEXT, TextKind, layout};
use super::super::{icon, motion, paint_text};
use super::Picker;
use super::cards::{BADGE, BADGE_CORNERS};
use super::model::{
    CUSTOM_AGENTS, Catalog, ChoiceGroup, ChoiceOption, CustomModelResult, ModelChoice, TeamModel,
    TeamRow, build_custom_model_override, changed_count, choose_effort, choose_model,
    default_agent_for_role, filter_model_groups, infer_agent_for_model, model_catalog,
    model_choice, models_note, portable_preset_json, provider_for_choice, table_titles, team_table,
};
use super::page::{HEAD_GAP, child, show_head, show_lead, show_note, speak};
use super::{Facts, Room, refresh_button};
use crate::shell::presets::Action;
use eframe::egui::{
    Align, Color32, CursorIcon, Frame, Galley, Id, Key, Layout, Modifiers, Painter, Popup,
    PopupCloseBehavior, Pos2, Rect, RectAlign, Role, ScrollArea, Sense, SetOpenCommand, Shadow,
    Stroke, StrokeKind, Ui, Vec2, WidgetInfo, pos2, vec2,
};
use hub_protocol::{HubSettings, PresetId, RoleKey, RoleOverride};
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

const PICKER_ICON: f32 = 16.0;
const PICKER_SIDE: f32 = 8.0;
const PICKER_GAP: f32 = 6.0;
const PICKER_CARET: f32 = 14.0;
const OPTION_ICON: f32 = 15.0;
const OPTION_ROW: f32 = 30.0;
const GROUP_ROW: f32 = 24.0;
const BADGE_HEIGHT: f32 = 16.0;
const BADGE_PAD: f32 = 5.0;
const CHIP_ICON: f32 = 13.0;
const CHIP_HEIGHT: f32 = 24.0;
const POPUP_WIDTH: f32 = 380.0;
const POPUP_EDGE: f32 = 8.0;
const POPUP_LIST_HEIGHT: f32 = 300.0;
const POPUP_GAP: f32 = 6.0;

/// Returns whether the models of the other presets are open now.
pub fn show(
    ui: &mut Ui,
    look: &Look,
    facts: &Facts<'_>,
    room: Room,
    others_open: bool,
    picker: &mut Picker,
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
        show_note(ui, look, &note, facts.models_error.is_some());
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
        table.show(ui, &team.rows, picker, action);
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
        table.show(ui, &team.others, picker, action);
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
    let copy_full = Button::quiet("Copy preset").with_icon(icon::COPY);
    let reset_full = Button::quiet("Reset all").with_icon(icon::RESET);
    let refresh_full = refresh_button("Refresh models");
    let is_changed = changed_count(facts.settings, &RoleKey::ALL) > 0;
    let reset_width = |size: f32| if is_changed { HEAD_GAP + size } else { 0.0 };
    let full_width = copy_full.size(ui).x
        + HEAD_GAP
        + reset_width(reset_full.size(ui).x)
        + HEAD_GAP
        + refresh_full.size(ui).x;
    let compact = full_width > ui.available_width();
    let copy = if compact {
        Button::icon(icon::COPY, "Copy preset")
    } else {
        copy_full
    };
    let reset = if compact {
        Button::quiet("").with_icon(icon::RESET).named("Reset all")
    } else {
        reset_full
    };
    let refresh = if compact {
        Button::icon(icon::REFRESH, "Refresh models")
    } else {
        refresh_full
    };
    let width =
        copy.size(ui).x + HEAD_GAP + reset_width(reset.size(ui).x) + HEAD_GAP + refresh.size(ui).x;
    show_head(ui, look, title, width, |ui| {
        let copied = copy
            .show(ui, look)
            .on_hover_text("Copy this preset as portable JSON for another Harness Hub")
            .clicked();
        if copied {
            action.copy = Some(portable_preset_json(facts.settings));
        }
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
    let (note, name) = match changed {
        0 => (String::new(), title.to_owned()),
        _ => (
            format!("{changed} changed"),
            format!("{title}, {changed} changed"),
        ),
    };
    let button = Button::quiet(title)
        .with_icon(sign)
        .with_note(&note)
        .named(&name)
        .changing("other presets", title);
    let (_, place) = ui.allocate_space(vec2(ui.available_width(), LIST_HEIGHT));
    // The arrow stands where the badges do.
    let response = button.show_at(ui, look, place.min - vec2(8.0, 0.0));
    ui.ctx()
        .accesskit_node_builder(response.id, |node| node.set_expanded(is_open));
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
    fn show(&self, ui: &mut Ui, rows: &[TeamRow], picker: &mut Picker, action: &mut Action) {
        ui.add_space(10.0);
        if self.room == Room::Wide {
            self.show_titles(ui, rows.iter().any(|row| row.count.is_some()));
        }
        for row in rows {
            self.show_row(ui, row, picker, action);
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

    fn show_row(&self, ui: &mut Ui, row: &TeamRow, picker: &mut Picker, action: &mut Action) {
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
            if let Some(chosen) = self.show_choice(ui, model, choice, place, picker) {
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
        picker: &mut Picker,
    ) -> Option<Option<RoleOverride>> {
        let (key, settings) = (model.key, self.facts.settings);
        let is_changed = !choice.value.is_empty();
        let efforts: Vec<ChoiceOption> = choice.efforts.clone();
        let has_effort = is_changed && !efforts.is_empty();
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
        let mut answer = show_picker(
            &mut ui,
            self.look,
            key,
            settings,
            self.catalog,
            model.label,
            choice,
            model_width,
            self.focus == Some(key),
            picker,
        );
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
            let texts: Vec<&str> = efforts.iter().map(|one| one.text.as_str()).collect();
            let mut levels = efforts.iter();
            let now = levels.position(|one| one.value == choice.effort);
            if let Some(index) = list(
                &mut ui,
                self.look,
                &name,
                &texts,
                now.unwrap_or(0),
                effort_width,
            ) {
                answer = Some(choose_effort(key, &efforts[index].value, settings));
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

enum PickerOutcome {
    Chosen(Option<RoleOverride>),
    Close,
}

#[derive(Debug, Clone)]
struct FlatOption {
    value: String,
    text: String,
    provider: Provider,
    is_custom: bool,
    is_selected: bool,
}

enum DisplayRow {
    Option { flat: usize },
    Group(String),
    Hint(String),
    Empty(String),
}

#[allow(clippy::too_many_arguments)]
fn show_picker(
    ui: &mut Ui,
    look: &Look,
    key: RoleKey,
    settings: &HubSettings,
    catalog: &Catalog,
    label: &str,
    choice: &ModelChoice,
    width: f32,
    wants_focus: bool,
    picker: &mut Picker,
) -> Option<Option<RoleOverride>> {
    let (_, place) = ui.allocate_space(vec2(width, LIST_HEIGHT));
    let model_name = format!("{label}: model");
    let trigger_id = list_id(ui, &model_name);
    let just_focused = wants_focus || std::mem::take(&mut picker.focus_trigger);
    if just_focused {
        ui.memory_mut(|memory| memory.request_focus(trigger_id));
    }
    let response = ui
        .interact(place, trigger_id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let (text, provider, is_custom) = describe(key, settings, choice);
    let response = response.on_hover_text(format!("{} — {text}", provider.label()));
    let popup_id = Popup::default_response_id(&response);
    let is_popup_open = Popup::is_id_open(ui.ctx(), popup_id);
    if picker.open == Some(key) && !is_popup_open {
        picker.close();
    }

    let mut opened_this_frame = false;
    if picker.open != Some(key) && !just_focused {
        let clicked = response.clicked();
        let mut arrow: i32 = 0;
        let mut enter = false;
        let mut space = false;
        if response.has_focus() {
            ui.input_mut(|input| {
                if input.consume_key(Modifiers::NONE, Key::ArrowDown) {
                    arrow = 1;
                } else if input.consume_key(Modifiers::NONE, Key::ArrowUp) {
                    arrow = -1;
                } else if input.consume_key(Modifiers::NONE, Key::Enter) {
                    enter = true;
                } else if input.consume_key(Modifiers::NONE, Key::Space) {
                    space = true;
                }
            });
        }
        if clicked || arrow != 0 || enter || space {
            opened_this_frame = true;
            let by_key = arrow != 0 || enter || space;
            picker.open = Some(key);
            picker.query.clear();
            picker.selected_agent = None;
            picker.focus_search = clicked && !by_key;
            picker.highlight = if clicked || enter || space {
                None
            } else {
                let flat = flat_options(
                    settings.preset,
                    key,
                    settings,
                    catalog,
                    choice,
                    &choice.groups,
                    "",
                );
                Some(current_index(&flat, choice))
            };
            picker.scroll_highlight = by_key;
        }
    }

    let shape = field_box(ui, look, place, &response, false);
    ui.painter().add(shape);
    paint_trigger(ui.painter(), look, place, provider, &text, is_custom);
    response.widget_info(|| WidgetInfo {
        current_text_value: Some(text.clone()),
        ..WidgetInfo::labeled(Role::ComboBox, ui.is_enabled(), &model_name)
    });

    let mut answer = None;
    if picker.open == Some(key) {
        let popup_width = POPUP_WIDTH
            .min(ui.ctx().content_rect().width() - 2.0 * POPUP_EDGE)
            .max(160.0);
        let label_owned = label.to_owned();
        let outcome = Popup::from_response(&response)
            .open_memory(opened_this_frame.then_some(SetOpenCommand::Bool(true)))
            .align(RectAlign::BOTTOM_END)
            .gap(4.0)
            .width(popup_width)
            .layout(Layout::top_down(Align::Min))
            .close_behavior(PopupCloseBehavior::CloseOnClickOutside)
            .accessible_name(format!("{label}: models"))
            .frame(
                Frame::new()
                    .fill(look.raised)
                    .stroke(Stroke::new(1.0, look.line))
                    .corner_radius(8)
                    .inner_margin(POPUP_EDGE)
                    .shadow(Shadow {
                        offset: [0, 3],
                        blur: 0,
                        spread: 0,
                        color: look.shadow,
                    }),
            )
            .show(|ui| {
                show_picker_body(
                    ui,
                    look,
                    key,
                    settings,
                    catalog,
                    &label_owned,
                    choice,
                    picker,
                    popup_id,
                    opened_this_frame,
                )
            })
            .and_then(|shown| shown.inner);
        match outcome {
            Some(PickerOutcome::Chosen(value)) => {
                answer = Some(value);
                ui.memory_mut(|memory| memory.request_focus(trigger_id));
            }
            Some(PickerOutcome::Close) => {
                ui.memory_mut(|memory| memory.request_focus(trigger_id));
            }
            None => {}
        }
        if picker.open == Some(key) && !Popup::is_id_open(ui.ctx(), popup_id) {
            picker.close();
        }
    }
    answer
}

fn paint_trigger(
    painter: &Painter,
    look: &Look,
    place: Rect,
    provider: Provider,
    text: &str,
    is_custom: bool,
) {
    let middle = place.center().y.round();
    let icon_rect = Rect::from_center_size(
        pos2(place.left() + PICKER_SIDE + PICKER_ICON / 2.0, middle),
        Vec2::splat(PICKER_ICON),
    );
    paint_provider_icon(painter, icon_rect, provider, look.inset, look.fg);
    let text_left = place.left() + PICKER_SIDE + PICKER_ICON + PICKER_GAP;
    let caret_center = pos2(place.right() - PICKER_SIDE - PICKER_CARET / 2.0, middle);
    icon::CARET_DOWN.paint(painter, caret_center, PICKER_CARET, look.fg2);
    let mut text_right = caret_center.x - PICKER_CARET / 2.0 - PICKER_GAP;
    if is_custom {
        let word = layout(painter, "Custom", SMALL, look.accent_line, f32::INFINITY, 1);
        let badge_width = word.size().x + 2.0 * BADGE_PAD;
        let badge = Rect::from_min_size(
            pos2(text_right - badge_width, middle - BADGE_HEIGHT / 2.0).round(),
            vec2(badge_width, BADGE_HEIGHT),
        );
        painter.rect_filled(badge, 4, look.inset);
        paint_text(
            painter,
            (badge.min + vec2(BADGE_PAD, (BADGE_HEIGHT - word.size().y) / 2.0)).round(),
            word,
        );
        text_right = badge.left() - PICKER_GAP;
    }
    let room = (text_right - text_left).max(1.0);
    let word = layout(painter, text, TEXT, look.fg, room, 1);
    let at = pos2(text_left, (middle - word.size().y / 2.0).round());
    paint_text(painter, at.round(), word);
}

fn describe(
    key: RoleKey,
    settings: &HubSettings,
    choice: &ModelChoice,
) -> (String, Provider, bool) {
    if let Some(unknown) = &choice.unknown
        && choice.value == unknown.value
    {
        let provider = match settings.role(key) {
            Some(saved) => provider_for_model(
                Some(&saved.agent),
                saved.model.as_deref(),
                saved.provider.as_deref(),
                saved.label.as_deref(),
                saved.alibaba == Some(true),
            ),
            None => provider_for_model(None, None, None, Some(&unknown.text), false),
        };
        return (unknown.text.clone(), provider, true);
    }
    if !choice.value.is_empty() {
        for group in &choice.groups {
            if let Some(found) = group
                .options
                .iter()
                .find(|option| option.value == choice.value)
            {
                return (found.text.clone(), found.provider, false);
            }
        }
    }
    (
        choice.default_text.clone(),
        provider_for_model(None, None, None, Some(&choice.default_text), false),
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn flat_options(
    preset: Option<PresetId>,
    key: RoleKey,
    settings: &HubSettings,
    catalog: &Catalog,
    choice: &ModelChoice,
    groups: &[ChoiceGroup],
    query: &str,
) -> Vec<FlatOption> {
    let mut flat = vec![FlatOption {
        value: String::new(),
        text: choice.default_text.clone(),
        provider: provider_for_model(None, None, None, Some(&choice.default_text), false),
        is_custom: false,
        is_selected: choice.value.is_empty(),
    }];
    let needle = query.trim().to_lowercase();
    if let Some(unknown) = &choice.unknown {
        let text = format!("{} {}", unknown.text, unknown.value).to_lowercase();
        if needle.is_empty() || text.contains(&needle) {
            flat.push(FlatOption {
                value: unknown.value.clone(),
                text: unknown.text.clone(),
                provider: provider_for_choice(preset, key, settings, catalog),
                is_custom: true,
                is_selected: choice.value == unknown.value,
            });
        }
    }
    for group in groups {
        for option in &group.options {
            flat.push(FlatOption {
                value: option.value.clone(),
                text: option.text.clone(),
                provider: option.provider,
                is_custom: false,
                is_selected: option.value == choice.value && !choice.value.is_empty(),
            });
        }
    }
    flat
}

fn current_index(flat: &[FlatOption], choice: &ModelChoice) -> usize {
    flat.iter()
        .position(|option| option.value == choice.value)
        .unwrap_or(0)
}

fn move_highlight(current: Option<usize>, count: usize, delta: i32) -> Option<usize> {
    if count == 0 {
        return None;
    }
    let next = match current {
        None if delta > 0 => 0,
        None => count - 1,
        Some(index) => {
            let count = count as i64;
            (index as i64 + i64::from(delta) + count).rem_euclid(count) as usize
        }
    };
    Some(next)
}

#[allow(clippy::too_many_arguments)]
fn show_picker_body(
    ui: &mut Ui,
    look: &Look,
    key: RoleKey,
    settings: &HubSettings,
    catalog: &Catalog,
    label: &str,
    choice: &ModelChoice,
    picker: &mut Picker,
    popup_id: Id,
    opened_this_frame: bool,
) -> Option<PickerOutcome> {
    let width = ui.available_width().max(1.0);
    ui.spacing_mut().item_spacing.y = POPUP_GAP;
    let search_name = format!("{label}: search models");
    let search = Field::new(&search_name, &mut picker.query)
        .hint("Search or type a model ID…")
        .show(ui, look);
    let search_id = search.id;
    if !opened_this_frame && std::mem::take(&mut picker.focus_search) {
        search.request_focus();
    }
    if search.changed() {
        picker.highlight = None;
    }

    let groups = filter_model_groups(&choice.groups, &picker.query);
    let flat = flat_options(
        settings.preset,
        key,
        settings,
        catalog,
        choice,
        &groups,
        &picker.query,
    );
    let mut display = vec![DisplayRow::Option { flat: 0 }];
    let mut flat_index = 1;
    if flat.len() > 1 && flat[1].is_custom {
        display.push(DisplayRow::Option { flat: flat_index });
        flat_index += 1;
    }
    if !choice.hint.is_empty() {
        display.push(DisplayRow::Hint(choice.hint.to_owned()));
    }
    for group in &groups {
        display.push(DisplayRow::Group(group.label.clone()));
        for _ in &group.options {
            display.push(DisplayRow::Option { flat: flat_index });
            flat_index += 1;
        }
    }
    if !picker.query.trim().is_empty() && groups.is_empty() && choice.hint.is_empty() {
        display.push(DisplayRow::Empty(
            "No saved model matches. Use the custom model below.".to_owned(),
        ));
    }

    let query = picker.query.trim().to_owned();
    let fallback = default_agent_for_role(settings.preset, key, settings);
    let preview = (!query.is_empty()).then(|| {
        build_custom_model_override(
            &query,
            picker.selected_agent.unwrap_or(""),
            fallback,
            &choice.effort,
        )
    });

    let mut chosen: Option<Option<RoleOverride>> = None;
    let (down, up, enter, escape) = ui.input_mut(|input| {
        (
            input.consume_key(Modifiers::NONE, Key::ArrowDown),
            input.consume_key(Modifiers::NONE, Key::ArrowUp),
            input.consume_key(Modifiers::NONE, Key::Enter),
            input.consume_key(Modifiers::NONE, Key::Escape),
        )
    });
    if escape {
        picker.close();
        Popup::close_id(ui.ctx(), popup_id);
        return Some(PickerOutcome::Close);
    }
    if (down || up) && !flat.is_empty() {
        let next = move_highlight(picker.highlight, flat.len(), if down { 1 } else { -1 });
        if next != picker.highlight {
            picker.scroll_highlight = true;
        }
        picker.highlight = next;
    }
    if enter {
        if let Some(option) = picker.highlight.and_then(|index| flat.get(index)) {
            chosen = Some(choose_model(key, &option.value, settings, catalog));
        } else if let Some(CustomModelResult::Ok(override_value)) = &preview {
            chosen = Some(Some(override_value.clone()));
        } else if preview.is_none()
            && let Some(option) = flat.first()
        {
            chosen = Some(choose_model(key, &option.value, settings, catalog));
        }
    }
    if let Some(value) = chosen {
        picker.close();
        Popup::close_id(ui.ctx(), popup_id);
        return Some(PickerOutcome::Chosen(value));
    }

    let mut clicked_flat: Option<usize> = None;
    let scroll_highlight = std::mem::take(&mut picker.scroll_highlight);
    ScrollArea::vertical()
        .id_salt(("model-picker-list", key.setting_name()))
        .max_height(POPUP_LIST_HEIGHT.min(ui.ctx().content_rect().height() * 0.45))
        .auto_shrink([false, true])
        .show(ui, |ui| {
            ui.spacing_mut().item_spacing.y = 0.0;
            for row in &display {
                match row {
                    DisplayRow::Group(text) => {
                        let (_, place) = ui.allocate_space(vec2(width, GROUP_ROW));
                        speak(ui, place, text);
                        let word = layout(ui.painter(), text, SMALL, look.fg3, width - 16.0, 1);
                        paint_text(
                            ui.painter(),
                            pos2(place.left() + 8.0, place.bottom() - word.size().y - 2.0).round(),
                            word,
                        );
                    }
                    DisplayRow::Hint(text) | DisplayRow::Empty(text) => {
                        let word = layout(ui.painter(), text, SMALL, look.fg3, width - 16.0, 2);
                        let (_, place) = ui.allocate_space(vec2(width, word.size().y + 8.0));
                        speak(ui, place, text);
                        paint_text(
                            ui.painter(),
                            pos2(place.left() + 8.0, place.top() + 4.0).round(),
                            word,
                        );
                    }
                    DisplayRow::Option { flat: index } => {
                        let Some(option) = flat.get(*index) else {
                            continue;
                        };
                        if show_option_row(
                            ui,
                            look,
                            key,
                            width,
                            *index,
                            option,
                            picker.highlight == Some(*index),
                            scroll_highlight,
                        ) {
                            clicked_flat = Some(*index);
                        }
                    }
                }
            }
        });
    if let Some(index) = clicked_flat
        && let Some(option) = flat.get(index)
    {
        let value = choose_model(key, &option.value, settings, catalog);
        picker.close();
        Popup::close_id(ui.ctx(), popup_id);
        return Some(PickerOutcome::Chosen(value));
    }

    if let Some(preview) = &preview {
        let agent = match preview {
            CustomModelResult::Ok(override_value) => override_value.agent.clone(),
            CustomModelResult::Err(_) => picker
                .selected_agent
                .unwrap_or_else(|| infer_agent_for_model(&query, fallback))
                .to_owned(),
        };
        let mut picked_agent: Option<&'static str> = None;
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(4.0, 4.0);
            for (id, chip_label) in CUSTOM_AGENTS {
                let is_on = agent == id;
                let word = layout(
                    ui.painter(),
                    chip_label,
                    SMALL,
                    if is_on { look.fg } else { look.fg2 },
                    f32::INFINITY,
                    1,
                );
                let size = vec2(2.0 * 6.0 + CHIP_ICON + 4.0 + word.size().x, CHIP_HEIGHT);
                let (rect, response) = ui.allocate_exact_size(size, Sense::click());
                response
                    .widget_info(|| WidgetInfo::selected(Role::Button, true, is_on, chip_label));
                let ground = if is_on || response.hovered() {
                    look.inset
                } else {
                    Color32::TRANSPARENT
                };
                let border = if is_on { look.accent_line } else { look.line };
                ui.painter().rect(
                    rect,
                    5,
                    ground,
                    Stroke::new(1.0, border),
                    StrokeKind::Inside,
                );
                let provider = Provider::from_id(id).unwrap_or(Provider::Generic);
                let icon_rect = Rect::from_center_size(
                    pos2(rect.left() + 6.0 + CHIP_ICON / 2.0, rect.center().y),
                    Vec2::splat(CHIP_ICON),
                );
                paint_provider_icon(ui.painter(), icon_rect, provider, look.raised, look.fg);
                paint_text(
                    ui.painter(),
                    pos2(
                        rect.left() + 6.0 + CHIP_ICON + 4.0,
                        (rect.center().y - word.size().y / 2.0).round(),
                    ),
                    word,
                );
                if response.clicked() {
                    picked_agent = Some(id);
                }
            }
        });
        if let Some(id) = picked_agent {
            picker.selected_agent = Some(id);
            picker.highlight = None;
            ui.memory_mut(|memory| memory.request_focus(search_id));
        }

        let apply_text = format!("Use custom model: {query}");
        let is_ok = preview.is_ok();
        let apply_provider = provider_for_model(Some(&agent), Some(&query), None, None, false);
        let (rect, response) = ui.allocate_exact_size(vec2(width, LIST_HEIGHT), Sense::click());
        response.widget_info(|| WidgetInfo::labeled(Role::Button, is_ok, &apply_text));
        let ground = if is_ok {
            if response.hovered() {
                look.accent_hover
            } else {
                look.accent
            }
        } else {
            look.inset
        };
        ui.painter().rect_filled(rect, 6, ground);
        let icon_rect = Rect::from_center_size(
            pos2(rect.left() + 10.0 + OPTION_ICON / 2.0, rect.center().y),
            Vec2::splat(OPTION_ICON),
        );
        paint_provider_icon(ui.painter(), icon_rect, apply_provider, ground, look.fg);
        let color = if is_ok { look.on_accent } else { look.fg3 };
        let word = layout(
            ui.painter(),
            &apply_text,
            STRONG,
            color,
            (width - 10.0 - OPTION_ICON - 8.0 - 10.0).max(1.0),
            1,
        );
        paint_text(
            ui.painter(),
            pos2(
                rect.left() + 10.0 + OPTION_ICON + 8.0,
                (rect.center().y - word.size().y / 2.0).round(),
            ),
            word,
        );
        if is_ok
            && response.clicked()
            && let CustomModelResult::Ok(override_value) = preview
        {
            picker.close();
            Popup::close_id(ui.ctx(), popup_id);
            return Some(PickerOutcome::Chosen(Some(override_value.clone())));
        }
        if let CustomModelResult::Err(error) = preview {
            let word = layout(ui.painter(), error, SMALL, look.failed, width, 2);
            let (_, place) = ui.allocate_space(vec2(width, word.size().y));
            speak(ui, place, error);
            paint_text(ui.painter(), place.min.round(), word);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn show_option_row(
    ui: &mut Ui,
    look: &Look,
    key: RoleKey,
    width: f32,
    index: usize,
    option: &FlatOption,
    is_highlighted: bool,
    scroll_highlight: bool,
) -> bool {
    let (_, place) = ui.allocate_space(vec2(width, OPTION_ROW));
    let id = ui.make_persistent_id(("model-option", key.setting_name(), index));
    let response = ui
        .interact(place, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let spoken = option.text.clone();
    response.widget_info(|| {
        WidgetInfo::selected(Role::ListBoxOption, true, option.is_selected, &spoken)
    });
    if is_highlighted && scroll_highlight {
        ui.scroll_to_rect_animation(place, None, eframe::egui::style::ScrollAnimation::none());
    }
    let plain = if option.is_selected || is_highlighted {
        look.inset
    } else {
        Color32::TRANSPARENT
    };
    let ground = motion::hover(&response, plain, look.inset);
    ui.painter().rect_filled(place, 4, ground);
    let icon_rect = Rect::from_center_size(
        pos2(place.left() + 8.0 + OPTION_ICON / 2.0, place.center().y),
        Vec2::splat(OPTION_ICON),
    );
    paint_provider_icon(
        ui.painter(),
        icon_rect,
        option.provider,
        look.raised,
        look.fg,
    );
    let text_left = place.left() + 8.0 + OPTION_ICON + 7.0;
    let mut text_right = place.right() - 8.0;
    let color = if option.is_selected || is_highlighted || response.hovered() {
        look.fg
    } else {
        look.fg2
    };
    if option.is_custom {
        let badge = layout(
            ui.painter(),
            "Custom",
            SMALL,
            look.accent_line,
            f32::INFINITY,
            1,
        );
        let badge_width = badge.size().x + 2.0 * BADGE_PAD;
        let badge_rect = Rect::from_min_size(
            pos2(
                text_right - badge_width,
                place.center().y - BADGE_HEIGHT / 2.0,
            )
            .round(),
            vec2(badge_width, BADGE_HEIGHT),
        );
        ui.painter().rect_filled(badge_rect, 4, look.inset);
        paint_text(
            ui.painter(),
            (badge_rect.min + vec2(BADGE_PAD, (BADGE_HEIGHT - badge.size().y) / 2.0)).round(),
            badge,
        );
        text_right = badge_rect.left() - 6.0;
    }
    let kind = if option.is_selected { STRONG } else { MENU };
    let word = layout(
        ui.painter(),
        &option.text,
        kind,
        color,
        (text_right - text_left).max(1.0),
        1,
    );
    paint_text(
        ui.painter(),
        pos2(text_left, (place.center().y - word.size().y / 2.0).round()),
        word,
    );
    response.clicked()
}
