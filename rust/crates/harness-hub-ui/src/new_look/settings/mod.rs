//! The Settings page of the new look: one column of rows, each with a name, a sentence and one control.
//! What it says and offers comes from [`model`].

mod model;
#[cfg(test)]
mod tests;

use super::controls::{Button, HEIGHT as CONTROL_HEIGHT, list, on_off};
use super::icon;
use super::page;
use super::paint_text;
use super::sidebar::{UPDATE_PROGRESS_HEIGHT, paint_update_progress, progress_label};
use super::theme::{Icon, Look, STRONG, TEXT, TextKind, layout};
use eframe::egui::{Color32, CursorIcon, Galley, Rect, Role, Sense, Ui, WidgetInfo, pos2, vec2};
use hub_protocol::{HubSettings, UpdateProgress, UpdateStatus};
use serde_json::{Value, json};
use std::sync::Arc;

/// What the page asks the window to do after a click.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    None,
    Patch(Value),
    Check,
    Update,
    Restart,
}

const MOST_WIDTH: f32 = 760.0;
const NARROW_BELOW: f32 = 560.0;
const CONTROL_WIDTH: f32 = 240.0;
const COLUMN_GAP: f32 = 24.0;
const ROW_PAD: f32 = 10.0;
const ROW_MIN: f32 = 56.0;
const STACK_GAP: f32 = 8.0;
const SWITCH_WIDTH: f32 = 38.0;
const SWITCH_HEIGHT: f32 = 22.0;
const HINT_GAP: f32 = 2.0;
const STATUS_GAP: f32 = 4.0;
const SYMBOL_INDENT: f32 = 20.0;
const SYMBOL_SIZE: f32 = 15.0;

/// What the page shows. The shell knows it.
pub(crate) struct Facts<'a> {
    pub settings: HubSettings,
    /// Whether this system can keep a window on top.
    pub can_pin: bool,
    /// The version of the hub that runs.
    pub version: &'a str,
    pub update: Option<&'a UpdateStatus>,
    /// Live update progress while Agent Hub is updating.
    pub update_progress: Option<UpdateProgress>,
    /// What the last look at the connected agent apps found.
    pub agent_apps: &'a str,
    /// "check", "update" or "restart" while the hub does that.
    pub busy: Option<&'static str>,
}

#[derive(Default)]
pub(super) struct Page {
    scroll: page::Scroll,
}

impl Page {
    /// Returns what the user asked for.
    pub fn show(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> Action {
        let mut scroll = std::mem::take(&mut self.scroll);
        let action = scroll.show(ui, "settings", MOST_WIDTH, |ui, page_width| {
            show_sections(ui, look, facts, page_width)
        });
        self.scroll = scroll;
        action
    }
}

fn show_sections(ui: &mut Ui, look: &Look, facts: &Facts<'_>, page_width: f32) -> Action {
    let mut action = Action::None;
    for section in model::sections(facts.can_pin) {
        page::show_head(ui, look, section.title, 0.0, |_| ());
        for (index, row) in section.rows.iter().enumerate() {
            if index > 0 {
                show_line(ui, look);
            }
            let next = ui
                .push_id(("settings row", row.key), |ui| {
                    show_setting(ui, look, facts, row, page_width)
                })
                .inner;
            choose(&mut action, next);
        }
    }
    page::show_head(ui, look, model::UPDATES_TITLE, 0.0, |_| ());
    let rows = model::update_rows(facts.update, facts.version, facts.agent_apps, facts.busy);
    let next = ui
        .push_id("row agent hub", |ui| {
            show_agent_hub(
                ui,
                look,
                &rows.agent_hub,
                facts.update_progress.as_ref(),
                page_width,
            )
        })
        .inner;
    choose(&mut action, next);
    show_line(ui, look);
    ui.push_id("row agent apps", |ui| {
        show_agent_apps(ui, look, &rows.agent_apps, page_width);
    });
    show_line(ui, look);
    let next = ui
        .push_id("row restart", |ui| {
            show_restart(ui, look, &rows.restart, page_width)
        })
        .inner;
    choose(&mut action, next);
    action
}

fn choose(action: &mut Action, next: Action) {
    if matches!(action, Action::None) && !matches!(next, Action::None) {
        *action = next;
    }
}

fn show_line(ui: &mut Ui, look: &Look) {
    let (_, line) = ui.allocate_space(vec2(ui.available_width(), 1.0));
    ui.painter().rect_filled(line, 0, look.line);
}

struct CopyText<'a> {
    label: &'a str,
    hint: &'a str,
    status: Option<StatusText<'a>>,
}

struct StatusText<'a> {
    text: &'a str,
    kind: TextKind,
    color: Color32,
    symbol: Option<Icon>,
}

struct Lines {
    label: Arc<Galley>,
    hint: Arc<Galley>,
    status: Option<Arc<Galley>>,
    height: f32,
}

#[derive(Clone, Copy)]
struct RowStart {
    control: Rect,
    label_clicked: bool,
}

fn measure(ui: &Ui, look: &Look, copy: &CopyText<'_>, width: f32) -> Lines {
    let label = layout(ui.painter(), copy.label, STRONG, look.fg, width, usize::MAX);
    let hint = layout(ui.painter(), copy.hint, TEXT, look.fg3, width, usize::MAX);
    let mut height = label.size().y + HINT_GAP + hint.size().y;
    let status = copy.status.as_ref().map(|status| {
        let text_width = if status.symbol.is_some() {
            (width - SYMBOL_INDENT).max(1.0)
        } else {
            width
        };
        let words = layout(
            ui.painter(),
            status.text,
            status.kind,
            status.color,
            text_width,
            usize::MAX,
        );
        height += STATUS_GAP + words.size().y;
        words
    });
    Lines {
        label,
        hint,
        status,
        height,
    }
}

fn begin_row(
    ui: &mut Ui,
    look: &Look,
    key: &str,
    copy: &CopyText<'_>,
    page_width: f32,
    is_toggle: bool,
    // 0 for a row that has only words.
    control_height: f32,
) -> RowStart {
    let width = ui.available_width();
    let is_narrow = page_width < NARROW_BELOW;
    let has_control = control_height > 0.0;
    let is_below = is_narrow && has_control && !is_toggle;
    let column = if is_toggle && is_narrow {
        SWITCH_WIDTH
    } else {
        CONTROL_WIDTH
    };
    let text_width = if is_below || !has_control {
        width
    } else {
        (width - column - COLUMN_GAP).max(1.0)
    };
    let lines = measure(ui, look, copy, text_width);
    let content_height = if !has_control {
        lines.height
    } else if is_below {
        lines.height + STACK_GAP + control_height
    } else {
        lines.height.max(control_height)
    };
    let height = (content_height + 2.0 * ROW_PAD).max(ROW_MIN);
    let (_, row) = ui.allocate_space(vec2(width, height.ceil()));
    let text_top = if is_below {
        row.top() + (row.height() - content_height) / 2.0
    } else {
        row.top() + (row.height() - lines.height) / 2.0
    };
    let text = Rect::from_min_size(pos2(row.left(), text_top), vec2(text_width, lines.height));
    let control = if is_below {
        Rect::from_min_size(
            pos2(row.left(), text.bottom() + STACK_GAP),
            vec2(row.width(), control_height),
        )
    } else {
        let width = if is_toggle {
            SWITCH_WIDTH
        } else {
            CONTROL_WIDTH
        };
        let top = row.top() + (row.height() - control_height) / 2.0;
        Rect::from_min_size(pos2(row.right() - width, top), vec2(width, control_height))
    };
    let label_clicked = paint_copy(ui, key, copy, &lines, text, is_toggle);
    RowStart {
        control,
        label_clicked,
    }
}

fn paint_copy(
    ui: &mut Ui,
    key: &str,
    copy: &CopyText<'_>,
    lines: &Lines,
    place: Rect,
    clickable_label: bool,
) -> bool {
    let mut y = place.top();
    let label_place = Rect::from_min_size(pos2(place.left(), y), lines.label.size());
    let id = ui.make_persistent_id(("label", key));
    let sense = if clickable_label {
        Sense::CLICK
    } else {
        Sense::hover()
    };
    let mut label = ui.interact(label_place, id, sense);
    if clickable_label {
        label = label.on_hover_cursor(CursorIcon::PointingHand);
    }
    label.widget_info(|| WidgetInfo::labeled(Role::Label, true, copy.label));
    paint_text(ui.painter(), label_place.min.round(), lines.label.clone());
    let clicked = label.clicked();
    y += lines.label.size().y + HINT_GAP;

    let hint_place = Rect::from_min_size(pos2(place.left(), y), lines.hint.size());
    let id = ui.make_persistent_id(("hint", key));
    ui.interact(hint_place, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(Role::Label, true, copy.hint));
    paint_text(ui.painter(), hint_place.min.round(), lines.hint.clone());
    y += lines.hint.size().y + STATUS_GAP;

    if let (Some(words), Some(status)) = (&lines.status, &copy.status) {
        if let Some(symbol) = status.symbol {
            let center = pos2(place.left() + SYMBOL_SIZE / 2.0, y + status.kind.line / 2.0);
            symbol.paint(ui.painter(), center.round(), SYMBOL_SIZE, status.color);
        }
        let indent = if status.symbol.is_some() {
            SYMBOL_INDENT
        } else {
            0.0
        };
        let status_place = Rect::from_min_size(pos2(place.left() + indent, y), words.size());
        let id = ui.make_persistent_id(("status", key));
        ui.interact(status_place, id, Sense::hover())
            .widget_info(|| WidgetInfo::labeled(Role::Label, true, status.text));
        paint_text(ui.painter(), status_place.min.round(), Arc::clone(words));
    }
    clicked
}

fn show_setting(
    ui: &mut Ui,
    look: &Look,
    facts: &Facts<'_>,
    row: &model::Row,
    page_width: f32,
) -> Action {
    let is_toggle = row.options.is_none();
    let copy = CopyText {
        label: row.label,
        hint: row.hint,
        status: None,
    };
    let control_height = if is_toggle {
        SWITCH_HEIGHT
    } else {
        CONTROL_HEIGHT
    };
    let start = begin_row(
        ui,
        look,
        row.key,
        &copy,
        page_width,
        is_toggle,
        control_height,
    );
    let control = start.control;
    let current = model::current(&facts.settings, row.key);
    if is_toggle {
        let is_on = matches!(current, Some(model::Current::Flag(true)));
        let mut child = page::child(ui, "control", control);
        let switched = on_off(&mut child, look, row.label, is_on);
        let next = switched.or_else(|| start.label_clicked.then_some(!is_on));
        next.map_or(Action::None, |on| model::patch(row.key, json!(on)))
    } else {
        let Some(options) = row.options else {
            return Action::None;
        };
        let chosen = match current {
            Some(model::Current::Choice(value)) => options
                .iter()
                .position(|(option, _)| *option == value)
                .unwrap_or(0),
            _ => 0,
        };
        let choices: Vec<&str> = options.iter().map(|(_, text)| *text).collect();
        let mut child = page::child(ui, "control", control);
        let picked = list(
            &mut child,
            look,
            row.label,
            &choices,
            chosen,
            control.width(),
        );
        picked.map_or(Action::None, |index| {
            model::patch(row.key, json!(options[index].0))
        })
    }
}

fn status_style(look: &Look, state: model::UpdateState) -> (TextKind, Color32, Option<Icon>) {
    match state {
        model::UpdateState::Working => (TEXT, look.working, Some(icon::WORKING)),
        model::UpdateState::Ready => (STRONG, look.fg, None),
        model::UpdateState::Warning => (TEXT, look.warn, Some(icon::FAILED)),
        model::UpdateState::Done => (TEXT, look.done, Some(icon::CHECK)),
        model::UpdateState::None => (TEXT, look.fg2, None),
    }
}

fn show_button(
    ui: &mut Ui,
    look: &Look,
    salt: &str,
    place: Rect,
    is_off: bool,
    button: Button<'_>,
) -> bool {
    let mut child = page::child(ui, salt, place);
    if is_off {
        child.disable();
    }
    button.show_at(&mut child, look, place.min).clicked()
}

fn show_agent_hub(
    ui: &mut Ui,
    look: &Look,
    row: &model::AgentHubRow,
    update_progress: Option<&UpdateProgress>,
    page_width: f32,
) -> Action {
    let (kind, color, symbol) = status_style(look, row.state);
    let live_status = update_progress.map(progress_label);
    let copy = CopyText {
        label: row.label,
        hint: &row.hint,
        status: Some(StatusText {
            text: live_status.as_deref().unwrap_or(&row.status),
            kind,
            color,
            symbol,
        }),
    };
    let control_height = if update_progress.is_some() {
        UPDATE_PROGRESS_HEIGHT + STACK_GAP + CONTROL_HEIGHT
    } else if row.update.is_some() {
        2.0 * CONTROL_HEIGHT + STACK_GAP
    } else {
        CONTROL_HEIGHT
    };
    let start = begin_row(
        ui,
        look,
        "agent-hub",
        &copy,
        page_width,
        false,
        control_height,
    );
    let control = start.control;
    let mut action = Action::None;
    let mut top = control.top();
    if let Some(progress) = update_progress {
        let place = Rect::from_min_size(
            pos2(control.left(), top),
            vec2(control.width(), UPDATE_PROGRESS_HEIGHT),
        );
        paint_update_progress(ui, look, place, progress);
        top += UPDATE_PROGRESS_HEIGHT + STACK_GAP;
    } else if let Some(update) = &row.update {
        let button = Button::main(&update.text)
            .with_icon(icon::UPDATE)
            .wide(control.width())
            .changing("settings-update", &update.text);
        let place = Rect::from_min_size(
            pos2(control.left(), top),
            vec2(control.width(), CONTROL_HEIGHT),
        );
        if show_button(ui, look, "update button", place, update.is_off, button) {
            action = Action::Update;
        }
        top += CONTROL_HEIGHT + STACK_GAP;
    }
    let button = Button::plain(&row.check.text)
        .with_icon(icon::REFRESH)
        .wide(control.width())
        .changing("settings-check", &row.check.text);
    let place = Rect::from_min_size(
        pos2(control.left(), top),
        vec2(control.width(), CONTROL_HEIGHT),
    );
    if show_button(ui, look, "check button", place, row.check.is_off, button) {
        action = Action::Check;
    }
    action
}

fn show_agent_apps(ui: &mut Ui, look: &Look, row: &model::AgentAppsRow, page_width: f32) {
    let copy = CopyText {
        label: row.label,
        hint: row.hint,
        status: Some(StatusText {
            text: &row.status,
            kind: TEXT,
            color: look.fg2,
            symbol: None,
        }),
    };
    begin_row(ui, look, "agent-apps", &copy, page_width, false, 0.0);
}

fn show_restart(ui: &mut Ui, look: &Look, row: &model::RestartRow, page_width: f32) -> Action {
    let copy = CopyText {
        label: row.label,
        hint: row.hint,
        status: None,
    };
    let start = begin_row(
        ui,
        look,
        "restart",
        &copy,
        page_width,
        false,
        CONTROL_HEIGHT,
    );
    let place = start.control;
    let button = Button::plain(&row.button.text)
        .with_icon(icon::REFRESH)
        .wide(place.width())
        .changing("settings-restart", &row.button.text);
    if show_button(ui, look, "restart button", place, row.button.is_off, button) {
        return Action::Restart;
    }
    Action::None
}
