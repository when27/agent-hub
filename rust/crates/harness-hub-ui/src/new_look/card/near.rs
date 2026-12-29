//! The whole card, from 70% up.

use super::super::badge::{
    self, CREW_BADGE, Corners, joined, picked_badge, state_mark, state_tag, state_word,
};
use super::super::provider_icons::{node_provider, paint_provider_icon};
use super::super::theme::{MONO, SMALL, STRONG, TEXT, TextKind};
use super::super::{icon, motion};
use super::{
    CHECK_MS, CORNER_RADIUS, CREW_GAP, CREW_MOST, Card, LAST_CHECK_MS, Moves, PAD_X, PROGRAM_ROW,
    Places, Rows, SHADOW_OFFSET, STATE_RIGHT, Sheet, TITLE_Y, folder_of, has_failed, review_of,
    title_color, title_kind,
};
use crate::canvas::node::NodePaintFlags;
use crate::state::{Node, NodeStatus, format_elapsed};
use eframe::egui::{Color32, CornerRadius, Id, Rect, Stroke, StrokeKind, Vec2, vec2};

const BADGE_SIZE: f32 = 46.0;
const HEAD_TEXT_X: f32 = 56.0;
const ROLE_Y: f32 = 6.0;
const META_Y: f32 = 23.0;
const META_ICON: f32 = 14.0;
const META_GAP: f32 = 4.0;
const PIN_SIZE: f32 = 13.0;
const SMALL_ICON: f32 = 13.0;
const ICON_GAP: f32 = 5.0;
const STEPS_GAP: f32 = 6.0;
pub const COLLAPSE_TEXT: TextKind = MONO;

/// Returns the place of the badge and the colour behind it, like the other two sizes of a card.
pub fn paint(
    sheet: &Sheet<'_>,
    size: Vec2,
    card: &Card<'_>,
    flags: NodePaintFlags,
    moves: Moves,
    now_ms: f64,
) -> (Rect, Color32) {
    let (look, node) = (sheet.look, card.node);
    let places = Places::of(sheet.painter, node, Rows::of(node, !card.crew.is_empty()));
    let ground = paint_shell(sheet, size, node, flags, moves);
    let badge = sheet.rect(0.0, 0.0, BADGE_SIZE, BADGE_SIZE);
    let corners = Corners::TopLeft(super::BADGE_RADIUS * sheet.scale);
    sheet.badge(badge, corners, node.role, moves);
    paint_head(sheet, size.x, node, flags.pinned, ground);

    let width = size.x - 2.0 * PAD_X;
    let (kind, rows) = title_kind(node);
    let color = title_color(look, node);
    sheet.text((PAD_X, TITLE_Y), &node.title, kind, color, width, rows);
    if let Some(y) = places.folder {
        let symbol = icon::FOLDER;
        paint_small_row(sheet, y, symbol, folder_of(node), width, look.fg3);
    }
    if let Some(y) = places.crew {
        paint_crew(sheet, y, card, ground, moves.done_ms);
    }
    if let Some(y) = places.doing {
        let color = if has_failed(node) {
            look.failed
        } else {
            look.fg2
        };
        sheet.text((PAD_X, y), &node.doing, TEXT, color, width, 1);
    }
    if let Some(y) = places.review {
        let review = review_of(node);
        let is_warning = review.contains("missing") || review.contains("skipped");
        let color = if is_warning { look.warn } else { look.fg3 };
        paint_small_row(sheet, y, icon::CHECKLIST, review, width, color);
    }
    paint_steps(sheet, places.steps, size.x, node, now_ms);
    if let Some(y) = places.program {
        paint_program(sheet, y, size.x, node);
    }
    (badge, ground)
}

/// The ground of a card with its shadow, border and outline. Returns the colour of the ground.
pub fn paint_shell(
    sheet: &Sheet<'_>,
    size: Vec2,
    node: &Node,
    flags: NodePaintFlags,
    moves: Moves,
) -> Color32 {
    let (look, painter, scale) = (sheet.look, sheet.painter, sheet.scale);
    let rect = sheet.rect(0.0, 0.0, size.x, size.y);
    let radius = CornerRadius::from(CORNER_RADIUS * scale);
    let is_settled = matches!(
        node.status,
        NodeStatus::Done | NodeStatus::Idle | NodeStatus::Closed
    );
    if !is_settled {
        let below = rect.translate(vec2(0.0, SHADOW_OFFSET * scale));
        painter.rect_filled(below, radius, look.shadow);
    }
    let plain = if flags.selected {
        look.raised
    } else {
        look.card
    };
    let id = Id::unique(("card", node.id.as_str()));
    let plain = motion::tone(painter.ctx(), id, flags.hovered, plain, look.raised);
    let ground = flags
        .highlight
        .map_or(plain, |color| look.tinted(plain, color));
    painter.rect_filled(rect, radius, ground);
    let border = match (has_failed(node), flags.highlight) {
        (true, _) => look.failed,
        (false, Some(color)) => look.mark(color),
        (false, None) if flags.matched => look.strong,
        (false, None) => look.line,
    };
    let border = Stroke::new(scale, border);
    painter.rect_stroke(rect, radius, border, StrokeKind::Inside);
    if flags.selected {
        sheet.outline(rect, CORNER_RADIUS, moves.outline_gap(1.0, 3.0), 3.0);
    } else if flags.keyboard_focused {
        sheet.outline(rect, CORNER_RADIUS, 3.0, 1.5);
    }
    ground
}

fn paint_head(sheet: &Sheet<'_>, width: f32, node: &Node, is_pinned: bool, ground: Color32) {
    let (look, scale) = (sheet.look, sheet.scale);
    let right = sheet.pos(width - STATE_RIGHT, ROLE_Y);
    let state_left = state_tag(
        sheet.painter,
        right,
        look,
        node.status,
        &state_word(node),
        STRONG.zoomed(scale),
    );
    let pin_room = if is_pinned { ICON_GAP + PIN_SIZE } else { 0.0 };
    let room = (state_left - sheet.at.x) / scale - HEAD_TEXT_X - ICON_GAP - pin_room;
    let role = node.role.label();
    let role_width = sheet.text((HEAD_TEXT_X, ROLE_Y), role, STRONG, look.fg, room, 1);
    if is_pinned {
        let x = HEAD_TEXT_X + role_width + ICON_GAP + PIN_SIZE / 2.0;
        let center = (x, ROLE_Y + STRONG.line / 2.0);
        sheet.icon(icon::PINNED, center, PIN_SIZE, look.fg3);
    }
    let panel = if node.is_panel_member() { "panel" } else { "" };
    let facts = joined(&[&node.model, &node.effort, &node.access, panel]);
    let mut text_left = HEAD_TEXT_X;
    let mut room = width - PAD_X - HEAD_TEXT_X;
    if let Some(provider) = node_provider(node) {
        let icon_rect = sheet.rect(
            HEAD_TEXT_X,
            META_Y + (SMALL.line - META_ICON) / 2.0,
            META_ICON,
            META_ICON,
        );
        paint_provider_icon(sheet.painter, icon_rect, provider, ground, look.fg);
        text_left += META_ICON + META_GAP;
        room -= META_ICON + META_GAP;
    }
    sheet.text((text_left, META_Y), &facts, SMALL, look.fg3, room, 1);
}

fn paint_small_row(
    sheet: &Sheet<'_>,
    y: f32,
    symbol: super::Icon,
    text: &str,
    width: f32,
    color: Color32,
) {
    let center = (PAD_X + SMALL_ICON / 2.0, y + SMALL.line / 2.0);
    sheet.icon(symbol, center, SMALL_ICON, color);
    let indent = SMALL_ICON + ICON_GAP;
    let at = (PAD_X + indent, y);
    sheet.text(at, text, SMALL, color, width - indent, 1);
}

fn paint_crew(sheet: &Sheet<'_>, y: f32, card: &Card<'_>, ground: Color32, done_ms: f32) {
    let look = sheet.look;
    let shown = badge::crew_shown(card.crew, CREW_MOST, card.selected);
    let left = |index: usize| PAD_X + index as f32 * (CREW_BADGE + CREW_GAP);
    let is_done = |node: &Node| node.status == NodeStatus::Done;
    let checks = shown.iter().filter(|node| is_done(node)).count();
    let mut turn = 0;
    for (index, node) in shown.iter().enumerate() {
        let rect = sheet.rect(left(index), y, CREW_BADGE, CREW_BADGE);
        let id = Some(node.id.as_str());
        let is_picked = id == card.selected || id == card.focused_crew;
        picked_badge(sheet.painter, rect, look, node.role, is_picked);
        let mut part = 1.0;
        if is_done(node) {
            part = motion::pop(
                done_ms,
                motion::turn_ms(turn, checks, LAST_CHECK_MS),
                CHECK_MS,
            );
            turn += 1;
        }
        state_mark(sheet.painter, rect, look, node.status, ground, part);
    }
    let hidden = card.crew.len() - shown.len();
    if hidden > 0 {
        let at = (left(shown.len()), y + (CREW_BADGE - SMALL.line) / 2.0);
        let more = format!("+{hidden}");
        sheet.text(at, &more, SMALL, look.fg2, f32::INFINITY, 1);
    }
}

fn paint_steps(sheet: &Sheet<'_>, y: f32, width: f32, node: &Node, now_ms: f64) {
    let look = sheet.look;
    let time = format_elapsed(node.started_at, node.ended_at, now_ms);
    let time_left = sheet.text_before(width - PAD_X, y, &time, MONO, look.fg3);
    let room = time_left - STEPS_GAP - PAD_X;
    let label = &node.steps_label;
    sheet.text((PAD_X, y), label, SMALL, look.fg3, room, 1);
}

fn paint_program(sheet: &Sheet<'_>, y: f32, width: f32, node: &Node) {
    let Some(program) = &node.runs_in else {
        return;
    };
    let look = sheet.look;
    // Not over the border, which can have a colour of its own.
    let ends = [sheet.pos(1.0, y), sheet.pos(width - 1.0, y)];
    let line = Stroke::new(sheet.scale, look.line);
    sheet.painter.line_segment(ends, line);
    let y = y + 1.0 + (PROGRAM_ROW - 1.0 - SMALL.line) / 2.0;
    let mut right = width - PAD_X;
    let mut name = program.text.as_str();
    if let Some(pid) = program.pid {
        right = sheet.text_before(right, y, &pid.to_string(), MONO, look.fg3) - ICON_GAP;
        let without_pid = name.strip_suffix(&format!(" · {pid}"));
        name = without_pid
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(name);
    }
    let name = joined(&[name, &program.shared]);
    let at = (PAD_X, y);
    sheet.text(at, &name, SMALL, look.fg3, right - PAD_X, 1);
}
