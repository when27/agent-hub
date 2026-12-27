//! A card that is too small to read: first only its badge, title and state, then only the badge.

use super::super::badge::{Corners, state_tag, state_word, status_symbol};
use super::super::theme::{Face, TextKind, kind};
use super::{BADGE_RADIUS, Moves, PAD_X, STATE_RIGHT, Sheet, near, title_color};
use crate::canvas::node::NodePaintFlags;
use crate::state::{Node, NodeRole};
use eframe::egui::{Color32, CornerRadius, Rect, Vec2};

const BADGE_SIZE: f32 = 60.0;
const TITLE_Y: f32 = 66.0;
const BELOW_TITLE: f32 = 4.0;

const STATE: TextKind = kind(Face::Strong, 24.0, 30.0);
const TITLE: TextKind = kind(Face::Title, 26.0, 30.0);
const LEAD: TextKind = kind(Face::Title, 30.0, 34.0);

/// The state symbol of a lone badge, as parts of the badge's side.
const SYMBOL_CENTER: f32 = 0.86;
const SYMBOL_GROUND: f32 = 0.44;
const SYMBOL_SIZE: f32 = 0.36;
const ALONE_RADIUS: f32 = 0.12;

pub fn paint_middle(
    sheet: &Sheet<'_>,
    size: Vec2,
    node: &Node,
    flags: NodePaintFlags,
    moves: Moves,
) -> (Rect, Color32) {
    let (look, scale) = (sheet.look, sheet.scale);
    let ground = near::paint_shell(sheet, size, node, flags, moves);
    let badge = sheet.rect(0.0, 0.0, BADGE_SIZE, BADGE_SIZE);
    let corners = Corners::TopLeft(BADGE_RADIUS * scale);
    sheet.badge(badge, corners, node.role, moves);
    let state_y = (BADGE_SIZE - STATE.line) / 2.0;
    let state_at = sheet.pos(size.x - STATE_RIGHT, state_y);
    state_tag(
        sheet.painter,
        state_at,
        look,
        node.status,
        &state_word(node),
        STATE.zoomed(scale),
    );

    let kind = match node.role {
        NodeRole::Architect => LEAD,
        _ => TITLE,
    };
    let rows = ((size.y - TITLE_Y - BELOW_TITLE) / kind.line).max(1.0) as usize;
    let color = title_color(look, node);
    let width = size.x - 2.0 * PAD_X;
    sheet.text((PAD_X, TITLE_Y), &node.title, kind, color, width, rows);
    (badge, ground)
}

pub fn paint_badge(
    sheet: &Sheet<'_>,
    size: Vec2,
    node: &Node,
    flags: NodePaintFlags,
    moves: Moves,
) -> (Rect, Color32) {
    let (look, scale) = (sheet.look, sheet.scale);
    let side = size.x.min(size.y);
    let badge = sheet.rect((size.x - side) / 2.0, 0.0, side, side);
    let radius = side * ALONE_RADIUS;
    if let Some(color) = flags.highlight {
        let ground = badge.expand(10.0 * scale);
        let radius = CornerRadius::from((radius + 10.0) * scale);
        sheet.painter.rect_filled(ground, radius, look.mark(color));
    }
    let corners = Corners::All(radius * scale);
    sheet.badge(badge, corners, node.role, moves);
    let center = badge.min + SYMBOL_CENTER * badge.size();
    let ground = SYMBOL_GROUND * badge.width() / 2.0;
    sheet.painter.circle_filled(center, ground, look.canvas);
    let symbol = SYMBOL_SIZE * badge.width();
    status_symbol(sheet.painter, center, symbol, look, node.status);
    if flags.selected {
        sheet.outline(badge, radius, moves.outline_gap(4.0, 10.0), 8.0);
    } else if flags.keyboard_focused {
        sheet.outline(badge, radius, 8.0, 5.0);
    }
    (badge, look.canvas)
}
