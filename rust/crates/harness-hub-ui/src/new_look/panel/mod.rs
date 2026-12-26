//! The details panel: everything about the selected card.

use super::Team;
use super::badge::{Corners, model_line, role_badge, state_tag, status_symbol};
use super::controls::Button;
use super::theme::{HEADING, Look, MEDIUM, MONO, PANEL_TITLE, SMALL, STRONG, TEXT, format, layout};
use super::{icon, paint_text};
use crate::state::{Call, Item, Node, NodeStatus, format_elapsed};
use eframe::egui::text::{LayoutJob, TextWrapping};
use eframe::egui::{
    Align, Color32, CornerRadius, Key, Label, Layout, Margin, Painter, Pos2, Rect, ScrollArea,
    Sense, Ui, UiBuilder, Vec2, pos2, vec2,
};
use hub_protocol::ItemState;

const EDGE_WIDTH: f32 = 1.0;
const HEAD_HEIGHT: f32 = 52.0;
const HEAD_BAR_HEIGHT: f32 = 3.0;
const HEAD_TEXT_X: f32 = 62.0;
const ROLE_Y: f32 = 9.0;
const META_Y: f32 = 26.0;
const BADGE_SIZE: f32 = 52.0;
const CLOSE_MARGIN: f32 = 10.0;
const CLOSE_GAP: f32 = 12.0;
const SIDE_MARGIN: i8 = 16;
const TOP_MARGIN: i8 = 14;
const BOTTOM_MARGIN: i8 = 16;
const BELOW_TITLE: f32 = 10.0;
const FACTS_GAP: f32 = 16.0;
const FACTS_ROW_GAP: f32 = 9.0;
const SECTION_GAP: f32 = 18.0;
const HEADING_GAP: f32 = 10.0;
const COUNT_GAP: f32 = 6.0;
/// The room beside the word of a small button.
const COPY_SIDE: f32 = 8.0;
const BOX_GAP: f32 = 4.0;
const RADIUS: u8 = 6;
const BOX_PAD_X: f32 = 11.0;
const BOX_PAD_Y: f32 = 9.0;
const STEP_HEIGHT: f32 = 34.0;
const STEP_SYMBOL_SIZE: f32 = 16.0;
const STEP_GAP: f32 = 9.0;
const STEP_LINE_GAP: f32 = 3.0;
const STEP_BG_INSET: f32 = 8.0;
const STEP_DOT_RADIUS: f32 = 3.0;

/// `call` is `None` for the architect. Returns true when the panel was closed.
pub fn show(
    ui: &mut Ui,
    look: &Look,
    node: &Node,
    call: Option<&Call>,
    team: &Team<'_>,
    now_ms: f64,
) -> bool {
    let escape = ui.input(|input| input.key_pressed(Key::Escape));
    ui.spacing_mut().item_spacing = Vec2::ZERO;
    let area = ui.max_rect();
    let head_rect = Rect::from_min_size(area.min, vec2(area.width().max(0.0), HEAD_HEIGHT));
    let head = ui.allocate_rect(head_rect, Sense::hover()).rect;
    let closed = paint_head(ui, look, node, head);
    ScrollArea::vertical()
        .auto_shrink(false)
        .id_salt(("new_look_details_scroll", node.id.as_str()))
        .content_margin(Margin {
            left: SIDE_MARGIN,
            right: SIDE_MARGIN,
            top: TOP_MARGIN,
            bottom: BOTTOM_MARGIN,
        })
        .show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            paint_details(ui, look, node, call, team, now_ms);
        });
    let edge = Rect::from_min_size(area.min, vec2(EDGE_WIDTH, area.height().max(0.0)));
    ui.painter()
        .rect_filled(edge, CornerRadius::ZERO, look.line);
    closed || escape
}

fn paint_details(
    ui: &mut Ui,
    look: &Look,
    node: &Node,
    call: Option<&Call>,
    team: &Team<'_>,
    now_ms: f64,
) {
    let width = ui.available_width().max(0.0);
    paint_title(ui, look, node, width);
    ui.add_space(BELOW_TITLE);
    let facts = facts_for(node, call, team, now_ms);
    paint_facts(ui, look, width, &facts);

    let prompt = call.map_or(&node.prompt, |call| &call.info.prompt);
    if !prompt.is_empty() {
        text_section(ui, look, width, "Prompt", prompt, look.fg);
    }
    if let Some(call) = call
        && !call.items.is_empty()
    {
        steps_section(ui, look, width, &call.items);
    }
    if let Some(end) = call.and_then(|call| call.end.as_ref()) {
        if !end.answer.is_empty() {
            text_section(ui, look, width, "Answer", &end.answer, look.fg);
        } else if !end.error.is_empty() {
            text_section(ui, look, width, "Error", &end.error, look.failed);
        }
    }
}

fn paint_head(ui: &mut Ui, look: &Look, node: &Node, head: Rect) -> bool {
    let painter = ui.painter().with_clip_rect(head);
    painter.rect_filled(head, CornerRadius::ZERO, look.raised);
    let bar = Rect::from_min_size(head.min, vec2(head.width().max(0.0), HEAD_BAR_HEIGHT));
    painter.rect_filled(bar, CornerRadius::ZERO, look.accent_line);
    let badge = Rect::from_min_size(head.min, vec2(BADGE_SIZE, BADGE_SIZE));
    role_badge(&painter, badge, Corners::TopLeft(0.0), look, node.role);

    let close = Button::icon(icon::CLOSE, "Close details")
        .small()
        .on_raised();
    let close_size = close.size(ui);
    let close_at = head.right_center() - vec2(CLOSE_MARGIN + close_size.x, close_size.y / 2.0);
    let state_right = close_at.x - CLOSE_GAP;
    let text = head.left_top() + vec2(HEAD_TEXT_X, ROLE_Y);
    let state_left = state_tag(&painter, pos2(state_right, text.y), look, node);
    let width = state_left - text.x;
    let role = layout(&painter, node.role.label(), STRONG, look.fg, width, 1);
    paint_text(&painter, text, role);
    let model = layout(&painter, &model_line(node), SMALL, look.fg3, width, 1);
    paint_text(&painter, pos2(text.x, head.top() + META_Y), model);
    close.show_at(ui, look, close_at).clicked()
}

fn paint_title(ui: &mut Ui, look: &Look, node: &Node, width: f32) {
    let title = layout(
        ui.painter(),
        &node.title,
        PANEL_TITLE,
        look.fg,
        width,
        usize::MAX,
    );
    let (row, _) = ui.allocate_exact_size(vec2(width, title.size().y.max(0.0)), Sense::hover());
    paint_text(ui.painter(), row.left_top(), title);
}

fn facts_for(
    node: &Node,
    call: Option<&Call>,
    team: &Team<'_>,
    now_ms: f64,
) -> Vec<(&'static str, String)> {
    let mut facts = Vec::new();
    let is_helper = call.is_some();
    if is_helper {
        push_fact(&mut facts, "Asked by", &team.chat.harness_name);
    } else {
        push_fact(&mut facts, "App", &team.chat.harness_name);
    }
    let elapsed = format_elapsed(node.started_at, node.ended_at, now_ms);
    push_fact(
        &mut facts,
        if node.running { "Running for" } else { "Took" },
        &elapsed,
    );
    push_fact(&mut facts, "Folder", &node.folder);
    if is_helper {
        let program = node.runs_in.as_ref().map_or("", |runs| runs.text.as_str());
        push_fact(&mut facts, "Program", program);
    } else {
        let helpers = team.crew.len().to_string();
        push_fact(&mut facts, "Helpers", &helpers);
    }
    facts
}

fn push_fact(facts: &mut Vec<(&'static str, String)>, label: &'static str, value: &str) {
    if !value.is_empty() {
        facts.push((label, value.to_owned()));
    }
}

fn paint_facts(ui: &mut Ui, look: &Look, width: f32, facts: &[(&str, String)]) {
    let column_width = ((width - FACTS_GAP) / 2.0).max(0.0);
    let row_height = SMALL.line + MEDIUM.line;
    for (row_index, pair) in facts.chunks(2).enumerate() {
        if row_index > 0 {
            ui.add_space(FACTS_ROW_GAP);
        }
        let (row, _) = ui.allocate_exact_size(vec2(width, row_height), Sense::hover());
        for (column_index, (label, value)) in pair.iter().enumerate() {
            let label = *label;
            let value = value.as_str();
            let left = row.left() + column_index as f32 * (column_width + FACTS_GAP);
            let label_galley = layout(ui.painter(), label, SMALL, look.fg3, column_width, 1);
            let value_galley = layout(ui.painter(), value, MEDIUM, look.fg, column_width, 1);
            paint_text(ui.painter(), pos2(left, row.top()), label_galley);
            let value_y = row.top() + SMALL.line;
            paint_text(ui.painter(), pos2(left, value_y), value_galley);
            let value_rect =
                Rect::from_min_size(pos2(left, value_y), vec2(column_width, MEDIUM.line));
            let id = ui.make_persistent_id(("fact-value", row_index, column_index));
            let response = ui.interact(value_rect, id, Sense::hover());
            let _ = response.on_hover_text(value);
        }
    }
}

fn text_section(ui: &mut Ui, look: &Look, width: f32, title: &str, text: &str, color: Color32) {
    ui.add_space(SECTION_GAP);
    copy_heading(ui, look, width, title, None, || text.to_owned());
    ui.add_space(BOX_GAP);
    text_box(ui, look, width, text, color);
}

/// A section's name, with a number behind it where there is one, and its Copy button at the right.
fn copy_heading(
    ui: &mut Ui,
    look: &Look,
    width: f32,
    title: &str,
    count: Option<usize>,
    text: impl FnOnce() -> String,
) {
    let (row, _) = ui.allocate_exact_size(vec2(width, HEADING.line), Sense::hover());
    let name = format!("Copy {}", title.to_lowercase());
    let copy = Button::quiet("Copy")
        .with_icon(icon::COPY)
        .small()
        .named(&name);
    let copy_size = copy.size(ui);
    // Its word ends where the text below does.
    let copy_at = pos2(
        row.right() + COPY_SIDE - copy_size.x,
        row.center().y - copy_size.y / 2.0,
    );
    let title_width = (copy_at.x - HEADING_GAP - row.left()).max(1.0);
    let title_galley = layout(ui.painter(), title, HEADING, look.fg2, title_width, 1);
    let count_left = (row.left() + title_galley.size().x + COUNT_GAP).round();
    paint_text(ui.painter(), row.left_top(), title_galley);
    if let Some(count) = count {
        let count = layout(
            ui.painter(),
            &count.to_string(),
            HEADING,
            look.fg3,
            title_width,
            1,
        );
        paint_text(ui.painter(), pos2(count_left, row.top()), count);
    }
    if copy.show_at(ui, look, copy_at).clicked() {
        ui.ctx().copy_text(text());
    }
}

fn text_box(ui: &mut Ui, look: &Look, width: f32, text: &str, color: Color32) {
    let inner_width = (width - 2.0 * BOX_PAD_X).max(0.0);
    let mut job = LayoutJob::single_section(text.to_owned(), format(TEXT, color));
    job.wrap = TextWrapping {
        max_width: inner_width.max(1.0),
        ..Default::default()
    };
    let galley = ui.painter().layout_job(job);
    let height = galley.size().y.max(0.0) + 2.0 * BOX_PAD_Y;
    let (box_rect, _) = ui.allocate_exact_size(vec2(width, height), Sense::hover());
    ui.painter()
        .rect_filled(box_rect, CornerRadius::same(RADIUS), look.inset);
    if inner_width > 0.0 {
        let text_rect = Rect::from_min_size(
            box_rect.min + vec2(BOX_PAD_X, BOX_PAD_Y),
            vec2(inner_width, galley.size().y.max(0.0)),
        );
        let mut text_ui = ui.new_child(
            UiBuilder::new()
                .max_rect(text_rect)
                .layout(Layout::top_down(Align::LEFT)),
        );
        text_ui.shrink_clip_rect(text_rect);
        text_ui.add(Label::new(galley).selectable(true));
    }
}

fn steps_section(ui: &mut Ui, look: &Look, width: f32, items: &[Item]) {
    ui.add_space(SECTION_GAP);
    copy_heading(ui, look, width, "Steps", Some(items.len()), || {
        let texts: Vec<_> = items.iter().map(|item| item.text.as_str()).collect();
        texts.join("\n")
    });
    for (index, item) in items.iter().enumerate() {
        step_row(ui, look, width, index, item);
    }
}

fn step_row(ui: &mut Ui, look: &Look, width: f32, index: usize, item: &Item) {
    let (row, _) = ui.allocate_exact_size(vec2(width, STEP_HEIGHT), Sense::hover());
    let painter = ui.painter();
    let (status, word) = step_state(item.state);
    if item.state == Some(ItemState::Running) {
        paint_running_row(painter, look, row);
    }
    let symbol_center = pos2(
        (row.left() + STEP_SYMBOL_SIZE / 2.0).round(),
        row.center().y.round(),
    );
    if index > 0 {
        paint_step_line(painter, look, symbol_center);
    }
    let row_painter = painter.with_clip_rect(row);
    paint_step_mark(&row_painter, look, status, symbol_center);

    let word_galley =
        word.map(|word| layout(&row_painter, word, SMALL, look.fg3, f32::INFINITY, 1));
    let word_left = word_galley
        .as_ref()
        .map(|galley| (row.right() - galley.size().x).round());
    let text_left = row.left() + STEP_SYMBOL_SIZE + STEP_GAP;
    let text_right = word_left.map_or(row.right(), |left| left - STEP_GAP);
    let text_width = (text_right - text_left).max(1.0);
    let text_galley = layout(&row_painter, &item.text, MONO, look.fg, text_width, 1);
    let text_rect = Rect::from_min_size(
        pos2(text_left, row.top()),
        vec2((text_right - text_left).max(0.0), STEP_HEIGHT),
    );
    let text_painter = painter.with_clip_rect(text_rect);
    let text_y = (row.center().y - text_galley.size().y / 2.0).round();
    paint_text(&text_painter, pos2(text_left, text_y), text_galley);
    if let (Some(galley), Some(left)) = (word_galley, word_left) {
        let word_y = (row.center().y - galley.size().y / 2.0).round();
        paint_text(&row_painter, pos2(left, word_y), galley);
    }
    if !item.text.is_empty() {
        let id = ui.make_persistent_id(("step-text", index));
        let response = ui.interact(text_rect, id, Sense::hover());
        let _ = response.on_hover_text(item.text.as_str());
    }
}

fn paint_running_row(painter: &Painter, look: &Look, row: Rect) {
    let background = Rect::from_min_max(
        pos2(row.left() - STEP_BG_INSET, row.top()),
        pos2(row.right() + STEP_BG_INSET, row.bottom()),
    );
    painter.rect_filled(
        background,
        CornerRadius::same(RADIUS),
        look.working.gamma_multiply(0.12),
    );
}

fn paint_step_line(painter: &Painter, look: &Look, symbol_center: Pos2) {
    // Drawn with the lower row so it lies over a running background of either row.
    let previous_center_y = symbol_center.y - STEP_HEIGHT;
    let top = previous_center_y + STEP_SYMBOL_SIZE / 2.0 + STEP_LINE_GAP;
    let bottom = symbol_center.y - STEP_SYMBOL_SIZE / 2.0 - STEP_LINE_GAP;
    let line = Rect::from_min_max(
        pos2(symbol_center.x - 0.5, top),
        pos2(symbol_center.x + 0.5, bottom),
    );
    painter.rect_filled(line, CornerRadius::ZERO, look.line);
}

fn paint_step_mark(painter: &Painter, look: &Look, status: Option<NodeStatus>, center: Pos2) {
    match status {
        Some(status) => status_symbol(painter, center, STEP_SYMBOL_SIZE, look, status),
        None => {
            painter.circle_filled(center, STEP_DOT_RADIUS, look.fg3);
        }
    }
}

/// The state whose symbol a step gets, and the word at its end.
fn step_state(state: Option<ItemState>) -> (Option<NodeStatus>, Option<&'static str>) {
    match state {
        Some(ItemState::Running) => (Some(NodeStatus::Working), Some("Now")),
        Some(ItemState::Done) => (Some(NodeStatus::Done), Some("Done")),
        Some(ItemState::Failed) => (Some(NodeStatus::Failed), Some("Failed")),
        None => (None, None),
    }
}
