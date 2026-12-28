//! The parts that several places of the new look share: role badges, state symbols, the crew strip and step marks.

use super::paint_text;
use super::theme::{Icon, Look, SMALL, STRONG, TextKind, layout, role_icon, status_icon};
use crate::state::{Node, NodeRole, NodeStatus};
use eframe::egui::{self, Color32, Pos2, Rect, Shape, Stroke, StrokeKind, Ui, Vec2, pos2, vec2};
use egui::{CornerRadius, Galley, Painter, Sense};
use std::sync::Arc;

/// The part of a badge's height that its cut corner takes.
const CUT: f32 = 0.3;
/// The part of a badge that its symbol takes.
const SYMBOL: f32 = 0.58;
/// Beside the number in [`several`].
const COUNT_GAP: f32 = 7.0;
const AFTER_COUNT: f32 = 11.0;
pub const CREW_BADGE: f32 = 22.0;
/// A crew badge with the room its state symbol needs below it.
pub const CREW_HEIGHT: f32 = 26.0;

/// How the three corners of a badge that are not cut are rounded.
#[derive(Debug, Clone, Copy)]
pub enum Corners {
    /// Stands alone: all three.
    All(f32),
    /// Sits in the top left corner of a card: only that one.
    TopLeft(f32),
}

/// A square with its bottom right corner cut off. `symbol` is a filled icon.
pub fn plate(
    painter: &Painter,
    rect: Rect,
    corners: Corners,
    fill: Color32,
    symbol: Icon,
    symbol_color: Color32,
) {
    let ground = Shape::convex_polygon(shape(rect, corners), fill, Stroke::NONE);
    painter.add(ground);
    let size = (rect.width() * SYMBOL).round();
    symbol.paint(painter, rect.center(), size, symbol_color);
}

/// The width of [`several`] for this number.
pub fn several_width(height: f32, count: &Galley) -> f32 {
    height + COUNT_GAP + count.size().x + AFTER_COUNT
}

/// Several of a role: the badge is the left end of an outline with the number in it, which has the cut corner.
pub fn several(
    painter: &Painter,
    rect: Rect,
    radius: f32,
    fill: Color32,
    symbol: Icon,
    symbol_color: Color32,
    count: Arc<Galley>,
) {
    let edge = Stroke::new(2.0, fill);
    let outline = shape(rect.shrink(1.0), Corners::All(radius - 1.0));
    painter.add(Shape::closed_line(outline, edge));
    let badge = Rect::from_min_size(rect.min, Vec2::splat(rect.height()));
    let corners = CornerRadius {
        nw: radius as u8,
        sw: radius as u8,
        ..CornerRadius::ZERO
    };
    painter.rect_filled(badge, corners, fill);
    symbol.paint(
        painter,
        badge.center(),
        (badge.width() * SYMBOL).round(),
        symbol_color,
    );
    let at = badge.right_center() + vec2(COUNT_GAP, -count.size().y / 2.0);
    paint_text(painter, at.round(), count);
}

/// A badge that nobody has yet.
pub fn empty_badge(painter: &Painter, rect: Rect, corners: Corners, look: &Look) {
    let edge = Stroke::new(2.0, look.strong);
    painter.add(Shape::closed_line(shape(rect.shrink(1.0), corners), edge));
}

fn shape(rect: Rect, corners: Corners) -> Vec<Pos2> {
    let (top_left, others) = match corners {
        Corners::All(radius) => (radius, radius),
        Corners::TopLeft(radius) => (radius, 0.0),
    };
    let cut = rect.height() * CUT;
    let mut points = Vec::new();
    add_corner(&mut points, rect.left_top(), top_left, 180.0);
    add_corner(&mut points, rect.right_top(), others, 270.0);
    points.push(rect.right_bottom() - vec2(0.0, cut));
    points.push(rect.right_bottom() - vec2(cut, 0.0));
    add_corner(&mut points, rect.left_bottom(), others, 90.0);
    points
}

/// Adds the points of one rounded corner, clockwise from `start_degrees` (0 is right, 90 is down).
fn add_corner(points: &mut Vec<Pos2>, corner: Pos2, radius: f32, start_degrees: f32) {
    if radius <= 0.0 {
        points.push(corner);
        return;
    }
    let inward = match start_degrees as i32 {
        180 => vec2(radius, radius),
        270 => vec2(-radius, radius),
        _ => vec2(radius, -radius),
    };
    let center = corner + inward;
    points.extend((0..=5).map(|step| {
        let angle = (start_degrees + step as f32 * 18.0).to_radians();
        center + radius * vec2(angle.cos(), angle.sin())
    }));
}

pub fn role_badge(painter: &Painter, rect: Rect, corners: Corners, look: &Look, role: NodeRole) {
    let (fill, symbol) = look.badge(role);
    plate(painter, rect, corners, fill, role_icon(role), symbol);
}

/// The symbol of a state, centred at `center`.
pub fn status_symbol(painter: &Painter, center: Pos2, size: f32, look: &Look, status: NodeStatus) {
    status_icon(status).paint(painter, center, size, look.status(status));
}

/// The state as a word with a capital letter, such as "Working".
pub fn state_word(node: &Node) -> String {
    start_case(&node.status_text)
}

pub fn start_case(words: &str) -> String {
    let mut letters = words.chars();
    match letters.next() {
        Some(first) => first.to_uppercase().chain(letters).collect(),
        None => String::new(),
    }
}

/// Paints the symbol of `status` and its `word` so that they end at `right_top`. Returns where they begin.
pub fn state_tag(
    painter: &Painter,
    right_top: Pos2,
    look: &Look,
    status: NodeStatus,
    word: &str,
    kind: TextKind,
) -> f32 {
    let color = look.status(status);
    state_tag_in(painter, right_top, color, Some(status), word, kind)
}

/// [`state_tag`] in a colour of its own, and without a symbol when there is no `status`.
pub fn state_tag_in(
    painter: &Painter,
    right_top: Pos2,
    color: Color32,
    status: Option<NodeStatus>,
    word: &str,
    kind: TextKind,
) -> f32 {
    let word = layout(painter, word, kind, color, f32::INFINITY, 1);
    let word_left = (right_top.x - word.size().x).round();
    paint_text(painter, pos2(word_left, right_top.y), word);
    let Some(status) = status else {
        return word_left;
    };
    let symbol_size = kind.size * 15.0 / STRONG.size;
    let gap = kind.size * 5.0 / STRONG.size;
    let symbol = pos2(
        (word_left - gap - symbol_size / 2.0).round(),
        right_top.y + kind.line / 2.0,
    );
    status_icon(status).paint(painter, symbol, symbol_size, color);
    word_left - gap - symbol_size
}

/// Model, effort and access of a card in one line, without the empty ones.
pub fn model_line(node: &Node) -> String {
    joined(&[&node.model, &node.effort, &node.access])
}

/// The parts that are not empty, with a dot between them.
pub fn joined(parts: &[&str]) -> String {
    let parts: Vec<&str> = parts
        .iter()
        .copied()
        .filter(|part| !part.is_empty())
        .collect();
    parts.join(" · ")
}

/// The words a screen reader gets for a helper, such as "Reader done: Find the payment code".
pub fn spoken(node: &Node) -> String {
    let status = node.status_text.to_lowercase();
    format!("{} {status}: {}", node.role.label(), node.title)
}

/// A small badge with the symbol of its state in the corner. All of it grows with `rect`.
pub fn crew_badge(
    painter: &Painter,
    rect: Rect,
    look: &Look,
    role: NodeRole,
    status: NodeStatus,
    behind: Color32,
    is_picked: bool,
) {
    picked_badge(painter, rect, look, role, is_picked);
    state_mark(painter, rect, look, status, behind, 1.0);
}

/// A small badge without its state, with an outline when it is picked.
pub fn picked_badge(painter: &Painter, rect: Rect, look: &Look, role: NodeRole, is_picked: bool) {
    let scale = rect.width() / CREW_BADGE;
    role_badge(painter, rect, Corners::All(4.0 * scale), look, role);
    if is_picked {
        painter.rect_stroke(
            rect.expand(scale),
            CornerRadius::from(5.0 * scale),
            Stroke::new(2.0 * scale, look.accent_line),
            StrokeKind::Outside,
        );
    }
}

/// The state in the corner of the small badge in `rect`, on top of its outline, which would hide half of it. `part` is
/// how much of its size it has.
pub fn state_mark(
    painter: &Painter,
    rect: Rect,
    look: &Look,
    status: NodeStatus,
    behind: Color32,
    part: f32,
) {
    let scale = rect.width() / CREW_BADGE;
    let mark = rect.right_bottom() + scale * vec2(-2.0, -1.0);
    if part * scale * 12.0 >= 1.0 {
        painter.circle_filled(mark, 7.0 * scale * part, behind);
        status_symbol(painter, mark, 12.0 * scale * part, look, status);
    }
}

/// The helpers that a strip with room for `most` shows, in their own order. The selected one gets a place first, then
/// failed ones, then those at work, then the newest.
pub fn crew_shown<'a>(crew: &[&'a Node], most: usize, selected: Option<&str>) -> Vec<&'a Node> {
    let mut places: Vec<usize> = (0..crew.len()).collect();
    places.sort_by_key(|&place| {
        let node = crew[place];
        let is_selected = selected == Some(node.id.as_str());
        let has_failed = matches!(node.status, NodeStatus::Failed | NodeStatus::Timeout);
        std::cmp::Reverse((is_selected, has_failed, node.running, place))
    });
    places.truncate(most);
    places.sort_unstable();
    places.into_iter().map(|place| crew[place]).collect()
}

/// Whether this helper has only just started, so that its line and badge may come in. An older one was merely out of
/// sight.
pub fn has_just_joined(node: &Node, now_ms: f64) -> bool {
    node.role != NodeRole::Architect && now_ms - node.started_at < 5000.0
}

/// Whether everybody is done: the chat rests, and each helper since your last prompt finished without a failure. A
/// chat's node starts with that prompt. Without a prompt, its steps are 0: then nobody knows whether the chat still
/// works.
pub fn is_team_done(chat: &Node, crew: &[&Node]) -> bool {
    let mut team = crew
        .iter()
        .filter(|helper| helper.started_at >= chat.started_at)
        .peekable();
    chat.status == NodeStatus::Idle
        && chat.steps > 0.0
        && team.peek().is_some()
        && team.all(|helper| helper.status == NodeStatus::Done)
}

/// One small badge per helper, each with its state, at most `most` and then how many more there are. Returns the id of
/// the one that was clicked. `behind` is the colour of the card below, `id_salt` keeps two strips with the same helpers
/// apart.
pub fn crew_strip(
    ui: &mut Ui,
    look: &Look,
    at: Pos2,
    gap: f32,
    crew: &[&Node],
    most: usize,
    selected: Option<&str>,
    behind: Color32,
    id_salt: &str,
) -> Option<String> {
    let mut clicked = None;
    let shown = crew_shown(crew, most, selected);
    for (index, node) in shown.iter().enumerate() {
        let left = at.x + index as f32 * (CREW_BADGE + gap);
        let rect = Rect::from_min_size(pos2(left, at.y), vec2(CREW_BADGE, CREW_BADGE));
        let id = ui.scope_id().with((id_salt, "crew", &node.id));
        // The state symbol reaches below the badge and belongs to it.
        let button = Rect::from_min_max(
            rect.min - vec2(gap / 2.0, gap / 2.0),
            rect.max + vec2(gap / 2.0, CREW_HEIGHT - CREW_BADGE + 2.0),
        );
        let response = ui
            .interact(button, id, Sense::click())
            .on_hover_cursor(egui::CursorIcon::PointingHand)
            .on_hover_text(spoken(node));
        response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, true, spoken(node)));
        let painter = ui.painter();
        let is_picked = selected == Some(node.id.as_str()) || response.has_focus();
        crew_badge(
            painter,
            rect,
            look,
            node.role,
            node.status,
            behind,
            is_picked,
        );
        if response.clicked() {
            clicked = Some(node.id.clone());
        }
    }
    let hidden = crew.len() - shown.len();
    if hidden > 0 {
        let left = at.x + shown.len() as f32 * (CREW_BADGE + gap);
        let color = look.fg2;
        let more = layout(
            ui.painter(),
            &format!("+{hidden}"),
            SMALL,
            color,
            f32::INFINITY,
            1,
        );
        let top = at.y + (CREW_BADGE - more.size().y) / 2.0;
        let place = Rect::from_min_size(pos2(left, top).round(), more.size());
        paint_text(ui.painter(), place.min, more);
        let spoken = match hidden {
            1 => "1 more helper".to_owned(),
            _ => format!("{hidden} more helpers"),
        };
        let id = ui.scope_id().with((id_salt, "more"));
        ui.interact(place, id, Sense::hover())
            .widget_info(|| egui::WidgetInfo::labeled(egui::Role::Label, true, &spoken));
    }
    clicked
}

/// One slanted mark per step, at most the six newest, the current one longer and blue.
/// `left` is the middle of the left edge. Returns where the marks end, with the gap behind them.
pub fn step_marks(
    painter: &Painter,
    left: Pos2,
    look: &Look,
    steps: usize,
    is_running: bool,
    scale: f32,
) -> f32 {
    let (height, slant) = (5.0 * scale, 0.9 * scale);
    let count = steps.min(6);
    let mut x = left.x;
    for index in 0..count {
        let is_current = is_running && index + 1 == count;
        let (width, color) = if is_current {
            (20.0 * scale, look.working)
        } else {
            (12.0 * scale, look.fg3)
        };
        let (top, bottom) = (left.y - height / 2.0, left.y + height / 2.0);
        painter.add(Shape::convex_polygon(
            vec![
                pos2(x + slant, top),
                pos2(x + width + slant, top),
                pos2(x + width - slant, bottom),
                pos2(x - slant, bottom),
            ],
            color,
            Stroke::NONE,
        ));
        x += width + 3.0 * scale;
    }
    x
}
