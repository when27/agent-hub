//! What the manager window draws, with the controls of [`crate::new_look`].

use super::state::{
    ButtonId, ClientInfo, ConfirmKind, Dialog, ManagerState, Page, Phase, ReaStatus,
    event_status_word, is_https_url, mode_name, normalize_mode,
};
use crate::new_look::controls::{Button, Field, on_off};
use crate::new_look::icon;
use crate::new_look::page;
use crate::new_look::paint_text;
use crate::new_look::shortcuts::{PADDING as DIALOG_PADDING, dialog as dialog_over};
use crate::new_look::theme::{
    HEADING, Icon, Look, MENU, MONO, PAGE_TITLE, SMALL, STRONG, TEXT, TextKind, layout,
};
use crate::new_look::window_chrome;
use eframe::egui::{
    self, Color32, CornerRadius, CursorIcon, Frame, Margin, Pos2, Rect, Response, Role, Sense,
    Stroke, StrokeKind, Ui, Vec2, WidgetInfo, pos2, vec2,
};
use std::sync::Arc;

const COLUMN_WIDTH: f32 = 720.0;
const NARROW_WIDTH: f32 = 700.0;
const SIDEBAR_WIDTH: f32 = 176.0;
const TOP_BAR_HEIGHT: f32 = 52.0;
const PAGE_ROW_HEIGHT: f32 = 34.0;
const SWITCH_GAP: f32 = 12.0;
const CHECK_SIZE: f32 = 18.0;
const CHECK_GAP: f32 = 8.0;
const PROJECTS_HELP: &str = "The folder that holds your projects. Antigravity and DeepSeek start outside your projects, so Agent Hub needs this to find them. You can leave it empty and add it later.";
const AGENT_HELP: &str =
    "Pick the agents you use. Agent Hub needs at least two so they can ask each other for help.";
const PAGES: [(Page, &str); 4] = [
    (Page::Overview, "Overview"),
    (Page::Agents, "Agents"),
    (Page::Maintenance, "Maintenance"),
    (Page::Settings, "Settings"),
];

pub(crate) fn show(ui: &mut egui::Ui, state: &mut ManagerState, look: &Look, now_ms: f64) {
    let blocked = state.dialog.is_some() || egui::Popup::is_any_open(ui.ctx());
    top_bar(ui, state, look, blocked);
    if let Some(progress) = state.progress_text(now_ms) {
        progress_panel(ui, look, &progress);
    }
    match state.phase.clone() {
        Phase::Starting => {
            starting_screen(ui, look);
        }
        Phase::Failed(message) => {
            centered(ui, look, |ui| {
                page::show_text(ui, &message, TEXT, look.fg);
                ui.add_space(12.0);
                if Button::main("Try again").show(ui, look).clicked() {
                    state.click(ButtonId::Retry, now_ms);
                }
            });
        }
        Phase::Ready if state.is_loading() => {
            starting_screen(ui, look);
        }
        Phase::Ready => {
            let narrow = ui.ctx().input(|input| input.viewport_rect().width()) < NARROW_WIDTH;
            if !narrow {
                egui::Panel::left("manager_pages")
                    .exact_size(SIDEBAR_WIDTH)
                    .resizable(false)
                    .show_separator_line(false)
                    .frame(Frame::new().fill(look.frame))
                    .show(ui, |ui| pages_sidebar(ui, state, look));
            }
            let central = egui::CentralPanel::default().frame(Frame::new().fill(look.frame));
            central.show(ui, |ui| {
                with_scroll(ui, |ui| {
                    if narrow {
                        pages_narrow(ui, state, look);
                        ui.add_space(12.0);
                    }
                    content(ui, state, look, now_ms);
                });
            });
            dialog_modal(ui.ctx(), state, look, now_ms);
        }
    }
    let blocked_after = state.dialog.is_some() || egui::Popup::is_any_open(ui.ctx());
    window_chrome::show_window_edges(ui.ctx(), look, blocked_after);
}

fn with_scroll<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    let id = egui::Id::unique("manager_page_scroll_state");
    let scroll = ui.data(|data| data.get_temp::<page::Scroll>(id));
    let mut scroll = scroll.unwrap_or_default();
    let shown = scroll.show(ui, "manager_page_scroll", COLUMN_WIDTH, |ui, _room| add(ui));
    ui.data_mut(|data| data.insert_temp(id, scroll));
    shown
}

fn paint_rule(painter: &egui::Painter, from: Pos2, to: Pos2, color: Color32) {
    painter.line_segment([from, to], Stroke::new(1.0, color));
}

fn top_bar(ui: &mut Ui, state: &ManagerState, look: &Look, blocked: bool) {
    let drag_rect = egui::Panel::top("manager_top")
        .exact_size(TOP_BAR_HEIGHT)
        .resizable(false)
        .show_separator_line(false)
        .frame(Frame::new().fill(look.frame))
        .show(ui, |ui| {
            let area = ui.max_rect();
            let split = window_chrome::caption_layout(area, window_chrome::is_enabled(ui.ctx()));
            let app = split.app;
            let middle = area.center().y.round();
            let left = app.left() + 16.0;
            let mut right_limit = (app.right() - 16.0).max(left);
            let show = |ui: &mut Ui, at: Pos2, words: Arc<egui::Galley>| {
                page::speak(ui, Rect::from_min_size(at, words.size()), words.text());
                paint_text(ui.painter(), at, words);
            };
            let update_words = state.update_available.then(|| {
                layout(
                    ui.painter(),
                    "Update available",
                    STRONG,
                    look.accent_line,
                    f32::INFINITY,
                    1,
                )
            });
            if let Some(words) = update_words
                && right_limit - left >= words.size().x + 80.0
            {
                let x = right_limit - words.size().x;
                let y = (middle - words.size().y / 2.0).round();
                show(ui, pos2(x.round(), y), words);
                right_limit = (x - 12.0).max(left);
            }
            let title_room = (right_limit - left).max(1.0);
            let title = layout(
                ui.painter(),
                "Agent Hub Manager",
                PAGE_TITLE,
                look.fg,
                title_room,
                1,
            );
            let title_width = title.size().x;
            let title_y = (middle - title.size().y / 2.0).round();
            if right_limit > left {
                show(ui, pos2(left, title_y), title);
            }
            if let Some(status) = state.status.as_ref()
                && !status.version.is_empty()
            {
                let text = format!("Version {}", status.version);
                let words = layout(ui.painter(), &text, SMALL, look.fg3, f32::INFINITY, 1);
                let x = left + title_width + 12.0;
                if x + words.size().x <= right_limit {
                    let y = (middle - words.size().y / 2.0).round();
                    show(ui, pos2(x.round(), y), words);
                }
            }
            if let Some(caption) = split.caption {
                window_chrome::show_caption_buttons(ui, look, caption);
            }
            paint_rule(
                ui.painter(),
                pos2(area.left(), area.bottom() - 0.5),
                pos2(area.right(), area.bottom() - 0.5),
                look.line,
            );
            app
        })
        .inner;
    window_chrome::handle_drag_regions(ui.ctx(), &[drag_rect], blocked);
}

fn progress_panel(ui: &mut Ui, look: &Look, progress: &str) {
    egui::Panel::bottom("manager_progress")
        .resizable(false)
        .show_separator_line(false)
        .frame(
            Frame::new()
                .fill(look.raised)
                .inner_margin(Margin::symmetric(12, 8)),
        )
        .show(ui, |ui| {
            let width = ui.available_width();
            let symbol = 18.0;
            let gap = 10.0;
            let first = layout(
                ui.painter(),
                progress,
                STRONG,
                look.fg,
                (width - symbol - gap).max(1.0),
                usize::MAX,
            );
            let second = layout(
                ui.painter(),
                "You can close this window; the action keeps running.",
                SMALL,
                look.fg3,
                width,
                usize::MAX,
            );
            let height = first.size().y + 2.0 + second.size().y;
            let first_height = first.size().y;
            let (area, response) = ui.allocate_exact_size(vec2(width, height), Sense::hover());
            let spoken = format!("{}. {}", first.text(), second.text());
            response.widget_info(|| WidgetInfo::labeled(Role::Label, true, &spoken));
            let center = pos2(area.left() + symbol / 2.0, area.top() + STRONG.line / 2.0);
            icon::WORKING.paint(ui.painter(), center.round(), symbol, look.working);
            paint_text(
                ui.painter(),
                pos2(area.left() + symbol + gap, area.top()).round(),
                first,
            );
            paint_text(
                ui.painter(),
                pos2(area.left(), area.top() + first_height + 2.0).round(),
                second,
            );
        });
}

fn centered(ui: &mut Ui, look: &Look, add: impl FnOnce(&mut Ui)) {
    egui::CentralPanel::default()
        .frame(Frame::new().fill(look.frame).inner_margin(Margin::same(24)))
        .show(ui, |ui| {
            let available = ui.available_size();
            ui.allocate_ui_with_layout(
                available,
                egui::Layout::top_down(egui::Align::Center),
                |ui| {
                    ui.add_space((available.y * 0.3).max(24.0));
                    add(ui);
                },
            );
        });
}

fn starting_screen(ui: &mut Ui, look: &Look) {
    centered(ui, look, |ui| {
        page::show_text(ui, "Starting…", HEADING, look.fg);
    });
}

fn single_entry(state: &ManagerState) -> Option<&'static str> {
    if state.show_setup {
        Some("Set up")
    } else if state.show_next_steps() {
        Some("Next steps")
    } else {
        None
    }
}

fn pages_sidebar(ui: &mut Ui, state: &mut ManagerState, look: &Look) {
    let area = ui.max_rect();
    let row_left = area.left() + 10.0;
    let row_width = (area.width() - 20.0).max(0.0);
    let top = area.top() + 10.0;
    if let Some(label) = single_entry(state) {
        let row = Rect::from_min_size(pos2(row_left, top), vec2(row_width, PAGE_ROW_HEIGHT));
        let _ = paint_page_row(ui, look, area, row, label, true, false);
    } else {
        for (index, (page, label)) in PAGES.into_iter().enumerate() {
            let row_top = top + index as f32 * PAGE_ROW_HEIGHT;
            let row =
                Rect::from_min_size(pos2(row_left, row_top), vec2(row_width, PAGE_ROW_HEIGHT));
            let chosen = state.page == page;
            if paint_page_row(ui, look, area, row, label, chosen, true) {
                state.page = page;
            }
        }
    }
    paint_rule(
        ui.painter(),
        pos2(area.right() - 0.5, area.top()),
        pos2(area.right() - 0.5, area.bottom()),
        look.line,
    );
}

fn paint_page_row(
    ui: &mut Ui,
    look: &Look,
    column: Rect,
    row: Rect,
    label: &str,
    chosen: bool,
    interactive: bool,
) -> bool {
    let response = interactive.then(|| {
        let id = ui.make_persistent_id(("manager_page", label));
        ui.interact(row, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand)
    });
    match &response {
        Some(response) => response
            .widget_info(|| WidgetInfo::selected(Role::Button, ui.is_enabled(), chosen, label)),
        None => page::speak(ui, row, label),
    }
    let hovered = response.as_ref().is_some_and(Response::hovered);
    let painter = ui.painter();
    if chosen || hovered {
        painter.rect_filled(row, CornerRadius::same(6), look.raised);
    }
    if chosen {
        page::paint_chosen_mark(painter, look, column.left(), 4.0, row);
    }
    if response.as_ref().is_some_and(Response::has_focus) {
        focus_ring(ui, look, row, 6);
    }
    let color = if chosen || hovered { look.fg } else { look.fg2 };
    let width = (row.width() - 24.0).max(1.0);
    let words = layout(ui.painter(), label, MENU, color, width, 1);
    let y = (row.center().y - words.size().y / 2.0).round();
    paint_text(ui.painter(), pos2(row.left() + 12.0, y), words);
    response.is_some_and(|response| response.clicked())
}

fn pages_narrow(ui: &mut Ui, state: &mut ManagerState, look: &Look) {
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
        if let Some(label) = single_entry(state) {
            let _ = quiet_page_button(ui, look, label, true);
            return;
        }
        for (page, label) in PAGES {
            let chosen = state.page == page;
            if quiet_page_button(ui, look, label, chosen).clicked() {
                state.page = page;
            }
        }
    });
}

fn quiet_page_button(ui: &mut Ui, look: &Look, label: &str, chosen: bool) -> Response {
    let button = if chosen {
        Button::quiet(label).on_raised()
    } else {
        Button::quiet(label)
    };
    let size = button.size(ui);
    let (rect, _) = ui.allocate_exact_size(size, Sense::hover());
    if chosen {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(6), look.raised);
    }
    let response = button.show_at(ui, look, rect.min);
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, chosen, label));
    response
}

fn content(ui: &mut Ui, state: &mut ManagerState, look: &Look, now_ms: f64) {
    if state.show_next_steps() {
        next_steps_page(ui, state, look, now_ms);
    } else if state.show_setup {
        setup_page(ui, state, look, now_ms, true);
    } else {
        match state.page {
            Page::Overview => overview_page(ui, state, look, now_ms),
            Page::Agents => setup_page(ui, state, look, now_ms, false),
            Page::Maintenance => maintenance_page(ui, state, look, now_ms),
            Page::Settings => settings_page(ui, state, look, now_ms),
        }
    }
}

fn page_heading(ui: &mut Ui, look: &Look, title: &str, sentence: &str) {
    page::show_text(ui, title, PAGE_TITLE, look.fg);
    ui.add_space(2.0);
    page::show_text(ui, sentence, TEXT, look.fg2);
    ui.add_space(14.0);
}

fn part(
    ui: &mut Ui,
    look: &Look,
    is_first: bool,
    heading: &str,
    sentence: &str,
    add: impl FnOnce(&mut Ui),
) {
    ui.add_space(18.0);
    if !is_first {
        let (line, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.0), Sense::hover());
        paint_rule(
            ui.painter(),
            pos2(line.left(), line.center().y),
            pos2(line.right(), line.center().y),
            look.line,
        );
        ui.add_space(18.0);
    }
    page::show_text_as(ui, heading, HEADING, look.fg, Role::Heading);
    ui.add_space(2.0);
    page::show_text(ui, sentence, TEXT, look.fg3);
    ui.add_space(10.0);
    add(ui);
}

/// What the last action said. It comes into view when the action ends, also after a button further down.
fn results(ui: &mut Ui, state: &ManagerState, look: &Look) {
    let shown = ui.scope(|ui| show_results(ui, state, look));
    let id = egui::Id::unique("manager_was_busy");
    let is_busy = state.is_busy();
    let was_busy = ui.data_mut(|data| std::mem::replace(data.get_temp_mut_or_default(id), is_busy));
    if was_busy && !is_busy {
        shown.response.scroll_to_me(None);
    }
}

fn show_results(ui: &mut Ui, state: &ManagerState, look: &Look) {
    let has_results = !state.results_title.is_empty() || !state.events.is_empty();
    if let Some(error) = &state.error {
        error_row(ui, look, error);
        if has_results {
            ui.add_space(8.0);
        }
    }
    if !has_results {
        return;
    }
    if !state.results_title.is_empty() {
        page::show_text(ui, &state.results_title, STRONG, look.fg);
        ui.add_space(4.0);
    }
    for event in state.ordered_events() {
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(8.0, 4.0);
            let color = event_color(look, &event.status);
            let _ = tag(
                ui,
                event_icon(&event.status),
                event_status_word(&event.status),
                color,
            );
            if !event.id.is_empty() {
                let _ = inline_text(ui, &event.id, MONO, look.fg3);
            }
        });
        ui.add_space(2.0);
        page::show_text(ui, &event.message, TEXT, look.fg);
        ui.add_space(6.0);
    }
}

fn error_row(ui: &mut Ui, look: &Look, message: &str) {
    let width = ui.available_width();
    let symbol = 16.0;
    let gap = 8.0;
    let words = layout(
        ui.painter(),
        message,
        TEXT,
        look.failed,
        (width - symbol - gap).max(1.0),
        usize::MAX,
    );
    let height = words.size().y.max(symbol);
    let (rect, response) = ui.allocate_exact_size(vec2(width, height), Sense::hover());
    response.widget_info(|| WidgetInfo::labeled(Role::Label, true, message));
    let center = pos2(rect.left() + symbol / 2.0, rect.top() + TEXT.line / 2.0);
    icon::FAILED.paint(ui.painter(), center.round(), symbol, look.failed);
    paint_text(
        ui.painter(),
        pos2(rect.left() + symbol + gap, rect.top()).round(),
        words,
    );
}

fn event_color(look: &Look, status: &str) -> Color32 {
    match status {
        "warning" | "planned" | "restart" => look.warn,
        "available" => look.done,
        _ => look.fg2,
    }
}

fn event_icon(status: &str) -> Icon {
    match status {
        "warning" => icon::FAILED,
        "planned" => icon::IDLE,
        "available" => icon::DONE,
        "restart" => icon::UPDATE,
        _ => icon::IDLE,
    }
}

fn tag(ui: &mut Ui, symbol: Icon, word: &str, color: Color32) -> Response {
    let words = layout(ui.painter(), word, STRONG, color, f32::INFINITY, 1);
    let icon_size = 15.0;
    let gap = 5.0;
    let size = vec2(
        icon_size + gap + words.size().x,
        words.size().y.max(icon_size),
    );
    let (rect, response) = ui.allocate_exact_size(size, Sense::hover());
    response.widget_info(|| WidgetInfo::labeled(Role::Label, true, word));
    let center_y = rect.center().y.round();
    symbol.paint(
        ui.painter(),
        pos2(rect.left() + icon_size / 2.0, center_y),
        icon_size,
        color,
    );
    let word_left = rect.left() + icon_size + gap;
    let word_y = (center_y - words.size().y / 2.0).round();
    paint_text(ui.painter(), pos2(word_left, word_y), words);
    response
}

fn inline_text(ui: &mut Ui, text: &str, kind: TextKind, color: Color32) -> Response {
    let words = layout(ui.painter(), text, kind, color, f32::INFINITY, 1);
    let (place, response) = ui.allocate_exact_size(words.size(), Sense::hover());
    response.widget_info(|| WidgetInfo::labeled(Role::Label, true, text));
    paint_text(ui.painter(), place.min.round(), words);
    response
}

fn button_row<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
        add(ui)
    })
    .inner
}

fn focus_ring(ui: &Ui, look: &Look, rect: Rect, radius: u8) {
    let stroke = Stroke::new(2.0, look.accent_line);
    ui.painter().rect_stroke(
        rect.expand(2.0),
        CornerRadius::same(radius.saturating_add(2)),
        stroke,
        StrokeKind::Outside,
    );
}

/// The room of a checkbox or radio button with its words beside it, which are painted here. Returns where its mark goes.
/// Without a `width`, it's as wide as its words.
fn choice_row(ui: &mut Ui, look: &Look, label: &str, width: Option<f32>) -> (Response, Rect) {
    let beside = CHECK_SIZE + CHECK_GAP;
    let room = width.map_or(f32::INFINITY, |width| (width - beside).max(1.0));
    let words = layout(ui.painter(), label, TEXT, look.fg, room, usize::MAX);
    let row_width = width.unwrap_or(beside + words.size().x);
    let height = words.size().y.max(CHECK_SIZE);
    let (row, response) = ui.allocate_exact_size(vec2(row_width, height), Sense::click());
    let mark = Rect::from_min_size(
        pos2(row.left(), row.top() + (height - CHECK_SIZE) / 2.0),
        Vec2::splat(CHECK_SIZE),
    );
    let text_y = (row.top() + (height - words.size().y) / 2.0).round();
    paint_text(ui.painter(), pos2(row.left() + beside, text_y), words);
    (response.on_hover_cursor(CursorIcon::PointingHand), mark)
}

fn checkbox_with(
    ui: &mut Ui,
    look: &Look,
    value: &mut bool,
    label: &str,
    width: Option<f32>,
) -> bool {
    let (response, mark) = choice_row(ui, look, label, width);
    let clicked = response.clicked();
    if clicked {
        *value = !*value;
    }
    response.widget_info(|| WidgetInfo::selected(Role::CheckBox, ui.is_enabled(), *value, label));
    paint_checkbox(ui.painter(), look, mark, *value, &response);
    if response.has_focus() {
        focus_ring(ui, look, mark, 4);
    }
    clicked
}

fn checkbox(ui: &mut Ui, look: &Look, value: &mut bool, label: &str) -> bool {
    let width = ui.available_width();
    checkbox_with(ui, look, value, label, Some(width))
}

fn checkbox_inline(ui: &mut Ui, look: &Look, value: &mut bool, label: &str) -> bool {
    checkbox_with(ui, look, value, label, None)
}

fn paint_checkbox(
    painter: &egui::Painter,
    look: &Look,
    rect: Rect,
    checked: bool,
    response: &Response,
) {
    let is_lit = response.hovered() && response.enabled();
    let (fill, border) = if checked {
        let fill = if is_lit {
            look.accent_hover
        } else {
            look.accent
        };
        (fill, Stroke::new(1.0, look.accent_line))
    } else {
        let border = if is_lit { look.fg3 } else { look.strong };
        (look.inset, Stroke::new(1.0, border))
    };
    painter.rect(
        rect,
        CornerRadius::same(4),
        fill,
        border,
        StrokeKind::Inside,
    );
    if checked {
        icon::CHECK.paint(painter, rect.center().round(), 12.0, look.on_accent);
    }
}

fn radio(ui: &mut Ui, look: &Look, selected: &mut String, option: &str, label: &str) -> bool {
    let width = ui.available_width();
    let (response, mark) = choice_row(ui, look, label, Some(width));
    let was_chosen = selected == option;
    let clicked = response.clicked();
    if clicked && !was_chosen {
        *selected = option.to_string();
    }
    let is_chosen = selected == option;
    response
        .widget_info(|| WidgetInfo::selected(Role::RadioButton, ui.is_enabled(), is_chosen, label));
    paint_radio(ui.painter(), look, mark, is_chosen, &response);
    if response.has_focus() {
        let stroke = Stroke::new(2.0, look.accent_line);
        ui.painter()
            .circle_stroke(mark.center(), CHECK_SIZE / 2.0 + 3.0, stroke);
    }
    clicked && !was_chosen
}

fn paint_radio(
    painter: &egui::Painter,
    look: &Look,
    rect: Rect,
    checked: bool,
    response: &Response,
) {
    let is_lit = response.hovered() && response.enabled();
    let center = rect.center();
    let radius = CHECK_SIZE / 2.0;
    if checked {
        let fill = if is_lit {
            look.accent_hover
        } else {
            look.accent
        };
        painter.circle_filled(center, radius, fill);
        painter.circle_stroke(center, radius - 0.5, Stroke::new(1.0, look.accent_line));
        painter.circle_filled(center, 3.0, look.on_accent);
    } else {
        painter.circle_filled(center, radius, look.inset);
        let color = if is_lit { look.fg3 } else { look.strong };
        painter.circle_stroke(center, radius - 0.5, Stroke::new(1.0, color));
    }
}

fn switch_row(ui: &mut Ui, look: &Look, enabled: bool, label: &str, is_on: bool) -> Option<bool> {
    let switch_size = vec2(38.0, 22.0);
    let width = ui.available_width();
    let text_width = (width - switch_size.x - SWITCH_GAP).max(1.0);
    let words = layout(ui.painter(), label, TEXT, look.fg, text_width, usize::MAX);
    let height = words.size().y.max(switch_size.y);
    let (row, response) = ui.allocate_exact_size(vec2(width, height), Sense::hover());
    response.widget_info(|| WidgetInfo::labeled(Role::Label, true, label));
    let text_y = (row.top() + (height - words.size().y) / 2.0).round();
    paint_text(ui.painter(), pos2(row.left(), text_y), words);
    let place = Rect::from_min_size(
        pos2(
            row.right() - switch_size.x,
            row.center().y - switch_size.y / 2.0,
        ),
        switch_size,
    );
    let mut child = page::child(ui, label, place);
    if !enabled {
        child.disable();
    }
    on_off(&mut child, look, label, is_on)
}

fn vendor_link(ui: &mut Ui, look: &Look, enabled: bool, docs: &str, label: &str) -> bool {
    if !enabled || !is_https_url(docs) {
        return false;
    }
    let words = layout(
        ui.painter(),
        label,
        SMALL,
        look.accent_line,
        f32::INFINITY,
        1,
    );
    let (rect, response) = ui.allocate_exact_size(words.size(), Sense::click());
    let response = response.on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| WidgetInfo::labeled(Role::Link, ui.is_enabled(), label));
    if response.has_focus() {
        focus_ring(ui, look, rect, 4);
    }
    if response.hovered() {
        paint_rule(
            ui.painter(),
            pos2(rect.left(), rect.bottom() - 1.0),
            pos2(rect.right(), rect.bottom() - 1.0),
            look.accent_line,
        );
    }
    paint_text(ui.painter(), rect.min.round(), words);
    let clicked = response.clicked();
    if clicked {
        ui.ctx().open_url(egui::OpenUrl::new_tab(docs));
    }
    clicked
}

fn agents_checklist(
    ui: &mut Ui,
    state: &ManagerState,
    clients: &[ClientInfo],
    look: &Look,
    enabled: bool,
) -> Vec<(String, bool)> {
    if clients.is_empty() {
        page::show_text(
            ui,
            "No agents were found on this computer.",
            SMALL,
            look.fg3,
        );
        return Vec::new();
    }
    let mut changes = Vec::new();
    for client in clients {
        let mut checked = client.installed || state.is_selected(&client.id);
        let can_tick = enabled && !client.installed && client.can_install;
        let changed = ui
            .horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(8.0, 6.0);
                let mut changed = false;
                ui.add_enabled_ui(can_tick, |ui| {
                    changed = checkbox_inline(ui, look, &mut checked, &client.title);
                });
                if client.installed {
                    let _ = tag(ui, icon::DONE, "Installed", look.done);
                } else {
                    let _ = tag(ui, icon::IDLE, "Not installed", look.fg3);
                }
                if !client.installed && !client.can_install && is_https_url(&client.docs) {
                    let _ = vendor_link(ui, look, enabled, &client.docs, "Install from vendor");
                }
                changed
            })
            .inner;
        if changed {
            changes.push((client.id.clone(), checked));
        }
        ui.add_space(4.0);
    }
    changes
}

fn vendor_terms(ui: &mut Ui, look: &Look, clients: &[ClientInfo], enabled: bool) {
    if clients.is_empty() {
        return;
    }
    ui.add_space(8.0);
    page::show_text(
        ui,
        "Installing an agent means you accept its vendor's terms:",
        SMALL,
        look.fg3,
    );
    ui.add_space(4.0);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(8.0, 4.0);
        for (index, client) in clients.iter().enumerate() {
            let suffix = if index + 1 == clients.len() { "." } else { "," };
            let label = format!("{}{suffix}", client.title);
            if is_https_url(&client.docs) {
                let _ = vendor_link(ui, look, enabled, &client.docs, &label);
            } else {
                let _ = inline_text(ui, &label, SMALL, look.fg3);
            }
        }
    });
}

fn folder_field(
    ui: &mut Ui,
    look: &Look,
    enabled: bool,
    label: &str,
    value: &mut String,
    help: &str,
) {
    page::show_text(ui, label, STRONG, look.fg);
    ui.add_space(6.0);
    ui.add_enabled_ui(enabled, |ui| {
        let _ = Field::new(label, value).show(ui, look);
    });
    ui.add_space(6.0);
    page::show_text(ui, help, SMALL, look.fg3);
}

fn agents_form(
    ui: &mut Ui,
    state: &mut ManagerState,
    look: &Look,
    enabled: bool,
    now_ms: f64,
    submit_label: &str,
) {
    let changes = {
        let clients = state
            .status
            .as_ref()
            .map(|s| s.clients.as_slice())
            .unwrap_or(&[]);
        let changes = agents_checklist(ui, state, clients, look, enabled);
        vendor_terms(ui, look, clients, enabled);
        changes
    };
    for (id, checked) in changes {
        state.set_selected(&id, checked);
    }
    ui.add_space(10.0);
    folder_field(
        ui,
        look,
        enabled,
        "Projects folder",
        &mut state.projects_input,
        PROJECTS_HELP,
    );
    ui.add_space(8.0);
    ui.add_enabled_ui(enabled, |ui| {
        let _ = checkbox(
            ui,
            look,
            &mut state.meaning_search,
            "Include meaning search (about 25 MB download)",
        );
    });
    ui.add_space(10.0);
    ui.add_enabled_ui(enabled, |ui| {
        if Button::main(submit_label).show(ui, look).clicked() {
            state.click(ButtonId::SetupSubmit, now_ms);
        }
    });
}

fn setup_page(ui: &mut Ui, state: &mut ManagerState, look: &Look, now_ms: f64, first_run: bool) {
    let (heading, sentence, part_title, submit_label) = if first_run {
        (
            "Set up Agent Hub",
            "Choose the agents and projects folder to prepare this computer.",
            "Choose agents and projects",
            "Set up Agent Hub",
        )
    } else {
        (
            "Agents",
            "Choose the agents to add and install their integrations.",
            "Agents",
            "Install selected agents",
        )
    };
    page_heading(ui, look, heading, sentence);
    results(ui, state, look);
    let enabled = state.controls_enabled();
    part(ui, look, true, part_title, AGENT_HELP, |ui| {
        agents_form(ui, state, look, enabled, now_ms, submit_label);
    });
}

fn overview_page(ui: &mut Ui, state: &mut ManagerState, look: &Look, now_ms: f64) {
    page_heading(
        ui,
        look,
        "Overview",
        "Review your installation, check for updates and see which agents are installed.",
    );
    results(ui, state, look);
    let enabled = state.controls_enabled();
    part(
        ui,
        look,
        true,
        "Installed agents",
        "Agents that are ready to use with Agent Hub.",
        |ui| {
            let clients = state
                .status
                .as_ref()
                .map(|s| s.clients.as_slice())
                .unwrap_or(&[]);
            let installed: Vec<&ClientInfo> = clients.iter().filter(|c| c.installed).collect();
            if installed.is_empty() {
                page::show_text(ui, "No agents are installed yet.", SMALL, look.fg3);
                return;
            }
            for client in installed {
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing = vec2(8.0, 4.0);
                    let _ = inline_text(ui, &client.title, STRONG, look.fg);
                    let _ = tag(ui, icon::DONE, "Installed", look.done);
                });
                ui.add_space(4.0);
            }
        },
    );
    part(
        ui,
        look,
        false,
        "Diagnostics and updates",
        "Check this installation for problems or look for a newer version of Agent Hub.",
        |ui| {
            ui.add_enabled_ui(enabled, |ui| {
                button_row(ui, |ui| {
                    if Button::main("Run diagnostics").show(ui, look).clicked() {
                        state.click(ButtonId::Doctor, now_ms);
                    }
                    if Button::plain("Check for updates").show(ui, look).clicked() {
                        state.click(ButtonId::CheckUpdate, now_ms);
                    }
                });
            });
        },
    );
}

fn maintenance_page(ui: &mut Ui, state: &mut ManagerState, look: &Look, now_ms: f64) {
    page_heading(
        ui,
        look,
        "Maintenance",
        "Update Agent Hub and keep your integrations in good shape.",
    );
    results(ui, state, look);
    let enabled = state.controls_enabled();
    part(
        ui,
        look,
        true,
        "Update",
        "Preview what an update would change or apply the latest version.",
        |ui| {
            ui.add_enabled_ui(enabled, |ui| {
                button_row(ui, |ui| {
                    if Button::plain("Preview update").show(ui, look).clicked() {
                        state.click(ButtonId::PreviewUpdate, now_ms);
                    }
                    if Button::main("Apply update").show(ui, look).clicked() {
                        state.click(ButtonId::Ask(ConfirmKind::Update), now_ms);
                    }
                });
            });
            ui.add_space(6.0);
            page::show_text(
                ui,
                "Updates preserve local changes. Restart clients listed in the results.",
                SMALL,
                look.fg3,
            );
            ui.add_space(8.0);
            ui.add_enabled_ui(enabled, |ui| {
                let _ = checkbox(ui, look, &mut state.keep_local, "Keep current source code");
                ui.add_space(6.0);
                let _ = checkbox(
                    ui,
                    look,
                    &mut state.include_embeddings,
                    "Include local embeddings",
                );
            });
        },
    );
    part(
        ui,
        look,
        false,
        "Integrations",
        "Install or repair the hooks and settings for your agent apps, roll back the last change, or remove Agent Hub from them.",
        |ui| {
            ui.add_enabled_ui(enabled, |ui| {
                button_row(ui, |ui| {
                    if Button::plain("Install integrations")
                        .show(ui, look)
                        .clicked()
                    {
                        state.click(ButtonId::Ask(ConfirmKind::Install), now_ms);
                    }
                    if Button::plain("Repair").show(ui, look).clicked() {
                        state.click(ButtonId::Ask(ConfirmKind::Repair), now_ms);
                    }
                    if Button::plain("Roll back last change")
                        .show(ui, look)
                        .clicked()
                    {
                        state.click(ButtonId::Ask(ConfirmKind::Rollback), now_ms);
                    }
                    if Button::plain("Uninstall integrations")
                        .show(ui, look)
                        .clicked()
                    {
                        state.click(ButtonId::Ask(ConfirmKind::Uninstall), now_ms);
                    }
                });
            });
            ui.add_space(6.0);
            page::show_text(
                ui,
                "Uninstall keeps your projects, models and source files.",
                SMALL,
                look.fg3,
            );
        },
    );
    part(
        ui,
        look,
        false,
        "Old files",
        "Review files that are no longer needed, then remove them if you want.",
        |ui| {
            ui.add_enabled_ui(enabled, |ui| {
                if Button::plain("Clean up old files").show(ui, look).clicked() {
                    state.click(ButtonId::Cleanup, now_ms);
                }
            });
        },
    );
    part(
        ui,
        look,
        false,
        "Reverse Engineer Anything (REA)",
        "Optional file analysis integration. Agent Hub can install a pinned REA release under its own local folder, keep the upstream license, and register it with DeepSeek Harness. Game-specific workflows stay in your projects.",
        |ui| {
            page::show_text(
                ui,
                "Reverse Engineer Anything (REA) by morluto and contributors · Copyright (c) 2026 morluto · MIT License",
                TEXT,
                look.fg2,
            );
            ui.add_space(4.0);
            button_row(ui, |ui| {
                let _ = vendor_link(
                    ui,
                    look,
                    true,
                    "https://github.com/morluto/rea",
                    "github.com/morluto/rea",
                );
                let _ = vendor_link(
                    ui,
                    look,
                    true,
                    "https://www.npmjs.com/package/rea-agents",
                    "npm: rea-agents",
                );
            });
            let (status_text, providers_text, previous) = {
                let rea = state.status.as_ref().and_then(|status| status.rea.as_ref());
                (
                    rea_status_text(rea),
                    rea_providers_text(rea),
                    rea.and_then(|rea| rea.previous_version.clone()),
                )
            };
            ui.add_space(8.0);
            page::show_text(ui, &status_text, TEXT, look.fg2);
            if !providers_text.is_empty() {
                ui.add_space(2.0);
                page::show_text(ui, &providers_text, SMALL, look.fg3);
            }
            ui.add_space(8.0);
            page::show_text(ui, "REA version", STRONG, look.fg);
            ui.add_space(6.0);
            ui.add_enabled_ui(enabled, |ui| {
                let response = Field::new("REA version", &mut state.rea_version)
                    .hint("7.2.0")
                    .show(ui, look);
                if response.changed() {
                    state.rea_version_touched = true;
                }
                let _ = checkbox(
                    ui,
                    look,
                    &mut state.rea_pin,
                    "Pin this version (no automatic updates)",
                );
            });
            ui.add_space(4.0);
            if let Some(value) = switch_row(
                ui,
                look,
                enabled,
                "Update REA automatically when Harness Hub opens",
                state.rea_auto_update,
            ) {
                state.click(ButtonId::ReaAutoUpdate(value), now_ms);
            }
            ui.add_space(4.0);
            page::show_text(
                ui,
                "Automatic updates check at most once a day, install into a new folder, verify REA's doctor check, MCP tools and a sample file, and keep the previous version for rollback.",
                SMALL,
                look.fg3,
            );
            ui.add_space(10.0);
            ui.add_enabled_ui(enabled, |ui| {
                button_row(ui, |ui| {
                    if Button::main("Install / Update").show(ui, look).clicked() {
                        state.click(ButtonId::ReaInstall, now_ms);
                    }
                    if Button::plain("Check updates").show(ui, look).clicked() {
                        state.click(ButtonId::ReaCheck, now_ms);
                    }
                    ui.add_enabled_ui(previous.is_some(), |ui| {
                        if Button::plain("Rollback").show(ui, look).clicked() {
                            state.click(ButtonId::ReaRollback, now_ms);
                        }
                    });
                    if Button::plain("Remove").show(ui, look).clicked() {
                        state.click(ButtonId::ReaRemove, now_ms);
                    }
                });
            });
        },
    );
}

fn rea_status_text(rea: Option<&ReaStatus>) -> String {
    let Some(rea) = rea else {
        return "Checking Reverse Engineer Anything (REA)…".to_owned();
    };
    let mut lines = Vec::new();
    if rea.enabled
        && let Some(active) = &rea.active_version
    {
        let owner = if rea.managed_by == "hub" {
            "managed by Agent Hub".to_owned()
        } else {
            format!("managed by {}", rea.managed_by)
        };
        let pinned = rea
            .pinned_version
            .as_ref()
            .map(|version| format!(" · pinned to {version}"))
            .unwrap_or_default();
        lines.push(format!("Installed: REA {active} ({owner}){pinned}."));
    } else {
        lines.push("Not installed (optional — run agent-hub rea install).".to_owned());
    }
    if !rea.node_message.is_empty() {
        lines.push(if rea.node_ok {
            rea.node_message.clone()
        } else {
            format!("Runtime: {}", rea.node_message)
        });
    }
    if let Some(staged) = &rea.pending_activation {
        lines.push(format!(
            "REA {staged} is staged and activates when sessions are idle."
        ));
    }
    if let Some(review) = &rea.pending_review {
        lines.push(format!(
            "REA {} needs review before installing ({}).",
            review.version, review.reason
        ));
    }
    if let Some(error) = &rea.last_error {
        lines.push(format!("Last error: {error}"));
    }
    lines.join(" ")
}

fn rea_providers_text(rea: Option<&ReaStatus>) -> String {
    let Some(rea) = rea else {
        return String::new();
    };
    if rea.providers.is_empty() {
        return "Providers: none detected yet. Native analysis tasks are unavailable.".to_owned();
    }
    let available: Vec<&str> = rea
        .providers
        .iter()
        .filter(|provider| provider.available)
        .map(|provider| provider.id.as_str())
        .collect();
    let missing: Vec<&str> = rea
        .providers
        .iter()
        .filter(|provider| !provider.available)
        .map(|provider| provider.id.as_str())
        .collect();
    let mut text = if available.is_empty() {
        "Providers: none available".to_owned()
    } else {
        format!("Providers: {} available", available.join(", "))
    };
    if !missing.is_empty() {
        text.push_str(&format!("; unavailable (optional): {}", missing.join(", ")));
    }
    text.push('.');
    text
}

fn settings_page(ui: &mut Ui, state: &mut ManagerState, look: &Look, now_ms: f64) {
    page_heading(
        ui,
        look,
        "Settings",
        "Choose how Agent Hub behaves and where it opens a terminal.",
    );
    results(ui, state, look);
    let enabled = state.controls_enabled();
    let (notifications, auto_launch, auto_update) = state
        .status
        .as_ref()
        .map(|s| (s.notifications, s.auto_launch, s.auto_update))
        .unwrap_or((false, false, false));
    part(
        ui,
        look,
        true,
        "Startup and updates",
        "Choose what Agent Hub does when it starts.",
        |ui| {
            if let Some(value) = switch_row(
                ui,
                look,
                enabled,
                "Check for updates daily when Agent Hub starts",
                notifications,
            ) {
                state.click(ButtonId::Notifications(value), now_ms);
            }
            ui.add_space(8.0);
            if let Some(value) = switch_row(
                ui,
                look,
                enabled,
                "Open this manager when an agent app starts",
                auto_launch,
            ) {
                state.click(ButtonId::AutoLaunch(value), now_ms);
            }
            ui.add_space(8.0);
            if let Some(value) = switch_row(
                ui,
                look,
                enabled,
                "Update the agent apps when Harness Hub opens",
                auto_update,
            ) {
                state.click(ButtonId::AutoUpdate(value), now_ms);
            }
        },
    );
    let runtime = state
        .status
        .as_ref()
        .and_then(|s| s.runtime.as_ref())
        .map(|runtime| {
            let current = format!(
                "Current requested variant: {}.",
                mode_name(&runtime.requested)
            );
            (
                current,
                runtime.effective.clone(),
                runtime.unavailable.clone(),
                normalize_mode(&runtime.requested).to_string(),
            )
        });
    let saved = runtime
        .as_ref()
        .map_or("auto", |(_, _, _, requested)| requested.as_str());
    let can_save = normalize_mode(&state.variant_choice) != saved;
    part(
        ui,
        look,
        false,
        "Runtime variant",
        "Choose how Agent Hub opens its window and searches project files. Auto uses the native Rust components when they are available and falls back to JavaScript and the browser otherwise.",
        |ui| {
            ui.add_enabled_ui(enabled, |ui| {
                radio(ui, look, &mut state.variant_choice, "auto", "Auto");
                ui.add_space(4.0);
                radio(
                    ui,
                    look,
                    &mut state.variant_choice,
                    "js",
                    "JavaScript (browser window, JavaScript search)",
                );
                ui.add_space(4.0);
                radio(
                    ui,
                    look,
                    &mut state.variant_choice,
                    "rust",
                    "Rust (native window, native search)",
                );
            });
            if let Some((current, effective, unavailable, _)) = &runtime {
                ui.add_space(8.0);
                page::show_text(ui, current, SMALL, look.fg3);
                ui.add_space(2.0);
                page::show_text(ui, effective, SMALL, look.fg3);
                if let Some(unavailable) = unavailable {
                    ui.add_space(2.0);
                    page::show_text(ui, unavailable, SMALL, look.warn);
                }
            }
            ui.add_space(6.0);
            page::show_text(
                ui,
                "Restart open agent apps and the Harness Hub window after changing the variant so they load the other window and search components.",
                SMALL,
                look.fg3,
            );
            ui.add_space(10.0);
            ui.add_enabled_ui(enabled, |ui| {
                let button = if can_save {
                    Button::main("Save runtime variant")
                } else {
                    Button::plain("Save runtime variant")
                };
                if button.show(ui, look).clicked() {
                    state.click(ButtonId::Variant, now_ms);
                }
            });
        },
    );
    part(
        ui,
        look,
        false,
        "Open terminal",
        "Open a terminal window in a project folder or in the Agent Hub app folder. Agent Hub only opens the terminal; it does not run commands for you.",
        |ui| {
            page::show_text(ui, "Terminal folder (optional)", STRONG, look.fg);
            ui.add_space(6.0);
            let mut changed = false;
            ui.add_enabled_ui(enabled, |ui| {
                let response = Field::new("Terminal folder (optional)", &mut state.terminal_input)
                    .hint("Leave empty for the Agent Hub app folder")
                    .show(ui, look);
                changed = response.changed();
            });
            if changed {
                state.terminal_touched = true;
            }
            ui.add_space(6.0);
            page::show_text(
                ui,
                "Enter an existing folder, or leave empty to open the folder where Agent Hub is installed.",
                SMALL,
                look.fg3,
            );
            if let Some(note) = &state.terminal_note {
                ui.add_space(4.0);
                page::show_text(ui, note, SMALL, look.fg3);
            }
            ui.add_space(10.0);
            ui.add_enabled_ui(enabled, |ui| {
                if Button::plain("Open terminal").show(ui, look).clicked() {
                    state.click(ButtonId::Terminal, now_ms);
                }
            });
        },
    );
    let app = state
        .status
        .as_ref()
        .filter(|s| s.app_supported)
        .map(|status| {
            let installed = status.app_installed;
            let (title, description, add_label, remove_label, pin) =
                match status.platform.as_str() {
                    "darwin" => (
                        "Applications folder",
                        "Add Harness Hub as its own app, so you can open it from the Applications folder. It has a button for this manager.",
                        "Add to Applications folder",
                        "Remove from Applications folder",
                        None,
                    ),
                    "linux" => (
                        "App menu entry",
                        "Add Harness Hub as its own app, so you can open it from the app menu. It has a button for this manager.",
                        "Add to app menu",
                        "Remove from app menu",
                        None,
                    ),
                    _ => (
                        "Start menu entry",
                        "Add Harness Hub as its own app, so you can open it from the Start menu. It has a button for this manager.",
                        "Add to Start menu",
                        "Remove from Start menu",
                        Some("To pin it: right-click its taskbar icon and choose Pin to taskbar."),
                    ),
                };
            (installed, title, description, add_label, remove_label, pin)
        });
    if let Some((installed, title, description, add_label, remove_label, pin)) = app {
        part(ui, look, false, title, description, |ui| {
            if let Some(pin) = pin {
                page::show_text(ui, pin, SMALL, look.fg3);
                ui.add_space(8.0);
            }
            let label = if installed { remove_label } else { add_label };
            ui.add_enabled_ui(enabled, |ui| {
                if Button::plain(label).show(ui, look).clicked() {
                    state.click(ButtonId::AppToggle, now_ms);
                }
            });
        });
    }
}

fn next_steps_page(ui: &mut Ui, state: &mut ManagerState, look: &Look, now_ms: f64) {
    page_heading(
        ui,
        look,
        "Agent Hub is installed",
        "Finish the steps below to start using it.",
    );
    results(ui, state, look);
    let steps = state.next_steps();
    let enabled = state.controls_enabled();
    part(
        ui,
        look,
        true,
        "Next steps",
        "Finish these steps to start using Agent Hub.",
        |ui| {
            for step in &steps {
                let color = if step.warning { look.warn } else { look.fg };
                page::show_text(ui, &format!("• {}", step.text), TEXT, color);
                if let Some(link) = &step.link {
                    let _ = vendor_link(ui, look, enabled, link, "Open vendor page");
                }
                ui.add_space(4.0);
            }
            ui.add_space(6.0);
            ui.add_enabled_ui(enabled, |ui| {
                if Button::main("Open manager").show(ui, look).clicked() {
                    state.click(ButtonId::OpenManager, now_ms);
                }
            });
        },
    );
}

fn dialog_modal(ctx: &egui::Context, state: &mut ManagerState, look: &Look, now_ms: f64) {
    let focus = state.take_dialog_focus();
    let Some(dialog) = state.dialog.as_ref() else {
        return;
    };
    let (id, wanted_width): (_, f32) = match dialog {
        Dialog::Confirm(_) => ("manager_confirm", 420.0),
        Dialog::Cleanup(_) => ("manager_cleanup", 460.0),
    };
    let room = ctx.content_rect().size() - Vec2::splat(2.0 * DIALOG_PADDING + 24.0);
    let width = wanted_width.min(room.x).max(0.0);
    let response = dialog_over(look, id)
        .show(ctx, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.set_width(width);
            match dialog {
                Dialog::Confirm(kind) => {
                    page::show_text(ui, &kind.question(), TEXT, look.fg);
                    ui.add_space(12.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
                        let cancel = Button::plain("Cancel").show(ui, look);
                        if focus {
                            cancel.request_focus();
                        }
                        let confirm = Button::main(kind.confirm_label()).show(ui, look);
                        if confirm.clicked() {
                            Some(ButtonId::Confirm)
                        } else if cancel.clicked() {
                            Some(ButtonId::Cancel)
                        } else {
                            None
                        }
                    })
                    .inner
                }
                Dialog::Cleanup(question) => {
                    page::show_text(ui, "Old files can be removed", HEADING, look.fg);
                    ui.add_space(6.0);
                    page::show_text(
                        ui,
                        "Remove the files listed below? Choose No to keep them. Removal cannot be undone.",
                        TEXT,
                        look.fg2,
                    );
                    ui.add_space(10.0);
                    egui::ScrollArea::vertical()
                        .id_salt("manager_cleanup_list")
                        .max_height(180.0)
                        .auto_shrink([false, true])
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            for item in &question.items {
                                page::show_text(
                                    ui,
                                    &format!("• {}", item.message),
                                    TEXT,
                                    look.fg,
                                );
                                ui.add_space(4.0);
                            }
                        });
                    ui.add_space(12.0);
                    ui.horizontal_wrapped(|ui| {
                        ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
                        let keep = Button::main("No, keep files").show(ui, look);
                        if focus {
                            keep.request_focus();
                        }
                        let remove = Button::plain("Yes, remove old files").show(ui, look);
                        if keep.clicked() {
                            Some(ButtonId::CleanupKeep)
                        } else if remove.clicked() {
                            Some(ButtonId::CleanupRemove)
                        } else {
                            None
                        }
                    })
                    .inner
                }
            }
        });
    let clicked = response.inner;
    let close = response.should_close();
    let confirm = matches!(state.dialog, Some(Dialog::Confirm(_)));
    let button = match (confirm, clicked, close) {
        (true, Some(ButtonId::Confirm), _) => Some(ButtonId::Confirm),
        (true, _, true) | (true, Some(ButtonId::Cancel), _) => Some(ButtonId::Cancel),
        (false, _, true) | (false, Some(ButtonId::CleanupKeep), _) => Some(ButtonId::CleanupKeep),
        (false, Some(ButtonId::CleanupRemove), _) => Some(ButtonId::CleanupRemove),
        _ => None,
    };
    if let Some(button) = button {
        state.click(button, now_ms);
    }
}
