//! One card of the canvas: who works on what, how it goes, and which program runs it.
//!
//! All measures are in the card's own units, which are points at 100%. The page draws the same card with
//! `page/new-look/team-canvas.js` and `canvas.css`.

mod far;
mod near;

use super::badge::{self, CREW_BADGE, CREW_HEIGHT};
use super::theme::{CARD_TITLE, Icon, LEAD_TITLE, Look, TextKind, layout, layout_zoomed};
use super::{icon, paint_text};
use crate::canvas::node::{CollapseButton, NodePaintFlags, collapse_title};
use crate::state::{Node, NodeRole, NodeStatus};
use eframe::egui::{
    Color32, CornerRadius, Painter, Pos2, Rect, Stroke, StrokeKind, Vec2, pos2, vec2,
};

const WIDTH_ARCHITECT: f32 = 300.0;
const WIDTH_HELPER: f32 = 264.0;
const CORNER_RADIUS: f32 = 8.0;
const BADGE_RADIUS: f32 = 7.0;
const PAD_X: f32 = 12.0;
const TITLE_Y: f32 = 55.0;
const STATE_RIGHT: f32 = 11.0;
const LINE_GAP: f32 = 3.0;
const SMALL_ROW: f32 = 16.0;
const DOING_ROW: f32 = 18.0;
const CREW_GAP: f32 = 9.0;
const CREW_MOST: usize = 8;
const STEPS_GAP: f32 = 8.0;
const BELOW_STEPS: f32 = 10.0;
/// The line above the program and the program itself.
pub const PROGRAM_ROW: f32 = 27.0;
const SHADOW_OFFSET: f32 = 3.0;
const COLLAPSE_HEIGHT: f32 = 20.0;
const COLLAPSE_MIN_WIDTH: f32 = 24.0;
/// How much of a card shows through while the filter looks for others.
const DIMMED: f32 = 0.35;

/// How much of a card can still be read at a zoom.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Detail {
    Near,
    /// Badge, title and state.
    Middle,
    /// Only the badge with its state.
    Far,
}

impl Detail {
    pub fn at(scale: f32) -> Self {
        match scale {
            _ if scale >= 0.7 => Self::Near,
            _ if scale >= 0.4 => Self::Middle,
            _ => Self::Far,
        }
    }
}

pub struct Card<'a> {
    pub node: &'a Node,
    /// The helpers of an architect, else empty.
    pub crew: &'a [&'a Node],
    /// The id of the card that is selected anywhere in the window.
    pub selected: Option<&'a str>,
    /// The helper whose badge in the crew strip has the keyboard.
    pub focused_crew: Option<&'a str>,
}

/// What decides how tall a card is, besides its title.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rows {
    folder: bool,
    crew: bool,
    doing: bool,
    review: bool,
    program: bool,
}

impl Rows {
    pub fn of(node: &Node, has_crew: bool) -> Self {
        Self {
            folder: !folder_of(node).is_empty(),
            crew: has_crew,
            // Without a step, the state gives its own word as the step. The head of the card says that already.
            doing: !node.doing.trim().is_empty() && node.doing != node.status_text,
            review: !review_of(node).is_empty(),
            program: node
                .runs_in
                .as_ref()
                .is_some_and(|program| !program.text.trim().is_empty()),
        }
    }
}

/// Where a chat works, or a helper that works elsewhere than its chat.
fn folder_of(node: &Node) -> &str {
    match node.role {
        NodeRole::Architect => node.subtitle.trim(),
        _ => node.own_folder.trim(),
    }
}

fn review_of(node: &Node) -> &str {
    node.review_label.as_deref().unwrap_or("").trim()
}

fn width_of(node: &Node) -> f32 {
    match node.role {
        NodeRole::Architect => WIDTH_ARCHITECT,
        _ => WIDTH_HELPER,
    }
}

/// The text of the title and how many lines of it are shown.
fn title_kind(node: &Node) -> (TextKind, usize) {
    match node.role {
        NodeRole::Architect => (LEAD_TITLE, 3),
        _ => (CARD_TITLE, 2),
    }
}

fn title_color(look: &Look, node: &Node) -> Color32 {
    match node.status {
        NodeStatus::Idle | NodeStatus::Closed => look.fg2,
        _ => look.fg,
    }
}

fn has_failed(node: &Node) -> bool {
    matches!(node.status, NodeStatus::Failed | NodeStatus::Timeout)
}

/// Where each row of a card starts.
#[derive(Debug, Default, PartialEq)]
struct Places {
    folder: Option<f32>,
    crew: Option<f32>,
    doing: Option<f32>,
    review: Option<f32>,
    steps: f32,
    program: Option<f32>,
    height: f32,
}

impl Places {
    fn of(painter: &Painter, node: &Node, rows: Rows) -> Self {
        let (kind, most) = title_kind(node);
        let width = width_of(node) - 2.0 * PAD_X;
        let title = layout(painter, &node.title, kind, Color32::WHITE, width, most);
        // Not the height of the laid-out text, which is rounded to pixels.
        let mut y = TITLE_Y + title.rows.len().max(1) as f32 * kind.line;
        let mut row = |is_there: bool, gap: f32, height: f32| {
            is_there.then(|| {
                let top = y + gap;
                y = top + height;
                top
            })
        };
        let folder = row(rows.folder, LINE_GAP, SMALL_ROW);
        let crew = row(rows.crew, CREW_GAP, CREW_HEIGHT);
        let doing = row(rows.doing, LINE_GAP, DOING_ROW);
        let review = row(rows.review, LINE_GAP, SMALL_ROW);
        let steps = y + STEPS_GAP;
        let bottom = steps + SMALL_ROW + BELOW_STEPS;
        Self {
            folder,
            crew,
            doing,
            review,
            steps,
            program: rows.program.then_some(bottom),
            height: bottom + if rows.program { PROGRAM_ROW } else { 0.0 },
        }
    }
}

/// How much room a card needs at 100%.
pub fn size(painter: &Painter, node: &Node, rows: Rows) -> Vec2 {
    vec2(
        width_of(node),
        Places::of(painter, node, rows).height.ceil(),
    )
}

/// The canvas that a card is painted on, with the card's own units: `at` is its top left corner.
struct Sheet<'a> {
    painter: &'a Painter,
    look: &'a Look,
    at: Pos2,
    scale: f32,
}

impl Sheet<'_> {
    fn pos(&self, x: f32, y: f32) -> Pos2 {
        self.at + self.scale * vec2(x, y)
    }

    fn rect(&self, x: f32, y: f32, width: f32, height: f32) -> Rect {
        Rect::from_min_size(self.pos(x, y), self.scale * vec2(width, height))
    }

    fn icon(&self, icon: Icon, center: (f32, f32), size: f32, color: Color32) {
        let center = self.pos(center.0, center.1);
        icon.paint(self.painter, center, size * self.scale, color);
    }

    /// Paints text in at most `rows` lines of `width`. Returns how wide it got.
    fn text(
        &self,
        at: (f32, f32),
        text: &str,
        kind: TextKind,
        color: Color32,
        width: f32,
        rows: usize,
    ) -> f32 {
        let painter = self.painter;
        let galley = layout_zoomed(painter, text, kind, color, width, rows, self.scale);
        let painted = galley.size().x / self.scale;
        paint_text(painter, self.pos(at.0, at.1), galley);
        painted
    }

    /// Paints one line of text that ends at `right`. Returns where it begins.
    fn text_before(&self, right: f32, y: f32, text: &str, kind: TextKind, color: Color32) -> f32 {
        let painter = self.painter;
        let galley = layout_zoomed(painter, text, kind, color, f32::INFINITY, 1, self.scale);
        let left = right - galley.size().x / self.scale;
        paint_text(painter, self.pos(left, y), galley);
        left
    }

    /// An outline of `width` that leaves `gap` around `rect`, and stays visible however small the card is.
    fn outline(&self, rect: Rect, radius: f32, gap: f32, width: f32) {
        self.painter.rect_stroke(
            rect.expand(gap * self.scale),
            CornerRadius::from((radius + gap) * self.scale),
            Stroke::new((width * self.scale).max(1.25), self.look.accent_line),
            StrokeKind::Outside,
        );
    }
}

/// Paints a card into `rect`, which is its place on the screen at `scale`.
pub fn paint(
    painter: &Painter,
    look: &Look,
    rect: Rect,
    scale: f32,
    card: &Card<'_>,
    flags: NodePaintFlags,
    now_ms: f64,
) {
    let mut painter = painter.clone();
    if flags.dimmed && !flags.selected {
        painter.multiply_opacity(DIMMED);
    }
    let sheet = Sheet {
        painter: &painter,
        look,
        at: rect.min,
        scale,
    };
    let size = rect.size() / scale;
    match Detail::at(scale) {
        Detail::Near => near::paint(&sheet, size, card, flags, now_ms),
        Detail::Middle => far::paint_middle(&sheet, size, card.node, flags),
        Detail::Far => far::paint_badge(&sheet, size, card.node, flags),
    }
}

/// The badges of the crew strip, each with the area that takes the pointer. Empty when the card is too small for them.
pub fn crew_buttons<'a>(
    painter: &Painter,
    rect: Rect,
    scale: f32,
    card: &Card<'a>,
) -> Vec<(&'a Node, Rect)> {
    if Detail::at(scale) != Detail::Near || card.crew.is_empty() {
        return Vec::new();
    }
    let rows = Rows::of(card.node, true);
    let Some(top) = Places::of(painter, card.node, rows).crew else {
        return Vec::new();
    };
    let place = |index: usize| {
        let left = PAD_X + index as f32 * (CREW_BADGE + CREW_GAP) - CREW_GAP / 2.0;
        // The state symbol reaches below the badge and belongs to it.
        let size = vec2(CREW_BADGE + CREW_GAP, CREW_HEIGHT + CREW_GAP / 2.0);
        Rect::from_min_size(
            rect.min + scale * vec2(left, top - CREW_GAP / 2.0),
            scale * size,
        )
    };
    let shown = badge::crew_shown(card.crew, CREW_MOST, card.selected);
    let numbered = shown.into_iter().enumerate();
    numbered.map(|(index, node)| (node, place(index))).collect()
}

/// The button that hides or shows the helpers below a card. It sits on the card's lower edge, where the lines leave.
pub fn collapse_button(
    painter: &Painter,
    rect: Rect,
    scale: f32,
    is_collapsed: bool,
    hidden: usize,
    children: usize,
) -> Option<CollapseButton> {
    if (!is_collapsed && children == 0) || Detail::at(scale) == Detail::Far {
        return None;
    }
    let label = if is_collapsed {
        format!("+{hidden}")
    } else {
        String::new()
    };
    let text = layout(
        painter,
        &label,
        near::COLLAPSE_TEXT,
        Color32::WHITE,
        f32::INFINITY,
        1,
    );
    let width = (text.size().x + 14.0).max(COLLAPSE_MIN_WIDTH);
    let draw_rect = Rect::from_center_size(
        pos2(rect.center().x, rect.bottom()),
        scale * vec2(width, COLLAPSE_HEIGHT),
    );
    let hit_size = draw_rect.size().max(vec2(20.0, 20.0));
    Some(CollapseButton {
        label,
        title: collapse_title(is_collapsed, hidden, children),
        draw_rect,
        hit_rect: Rect::from_center_size(draw_rect.center(), hit_size),
    })
}

pub fn paint_collapse_button(
    painter: &Painter,
    look: &Look,
    scale: f32,
    button: &CollapseButton,
    flags: NodePaintFlags,
) {
    let mut painter = painter.clone();
    if flags.dimmed && !flags.selected {
        painter.multiply_opacity(DIMMED);
    }
    let rect = button.draw_rect;
    let radius = CornerRadius::from(rect.height() / 2.0);
    let (ground, color) = match flags.collapse_hovered {
        true => (look.inset, look.fg),
        false => (look.raised, look.fg2),
    };
    let border = Stroke::new(scale, look.strong);
    painter.rect(rect, radius, ground, border, StrokeKind::Inside);
    if button.label.is_empty() {
        icon::MINUS.paint(&painter, rect.center(), 11.0 * scale, color);
    } else {
        let kind = near::COLLAPSE_TEXT.zoomed(scale);
        let text = layout(&painter, &button.label, kind, color, f32::INFINITY, 1);
        paint_text(&painter, rect.center() - text.size() / 2.0, text);
    }
    if flags.collapse_focused {
        let ring = Stroke::new((1.5 * scale).max(1.25), look.accent_line);
        let radius = CornerRadius::from(rect.height() / 2.0 + 2.0 * scale);
        painter.rect_stroke(rect.expand(2.0 * scale), radius, ring, StrokeKind::Outside);
    }
}
