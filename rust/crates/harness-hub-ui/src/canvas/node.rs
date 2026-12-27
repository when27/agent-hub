//! One UML node box, drawn in screen space with text laid out at the zoomed font size.

use crate::layout::{NODE_W, Size};
use crate::state::cards::CardColor;
use crate::state::{Node, NodeKind, NodeRole, NodeStatus};
use crate::theme::Palette;
use eframe::egui::text::LayoutJob;
use eframe::egui::{
    Color32, CornerRadius, FontId, Galley, Painter, Pos2, Rect, Stroke, StrokeKind, pos2, vec2,
};
use hub_protocol::ProcessSource;
use std::sync::Arc;

pub const MIN_TEXT_SCALE: f32 = 0.4;

const PAD_X: f32 = 10.0;
const TOP_BORDER: f32 = 3.0;
const SIDE_BORDER: f32 = 1.0;
/// Vertical padding of every `.uml-section` (`7px 10px`).
const SECTION_PAD_Y: f32 = 7.0;
pub(super) const SEPARATOR: f32 = 1.0;
const NAME_GAP: f32 = 2.0;
/// `.uml-name-top` has `min-height: 16px`.
const TOP_ROW_H: f32 = 16.0;
const TITLE_FONT: f32 = 13.0;
/// `line-height: 1.3`
const TITLE_LINE_H: f32 = 17.0;
const TITLE_MAX_LINES: usize = 2;
const SUBTITLE_H: f32 = 15.0;
const ATTR_ROW_H: f32 = 15.0;
const ATTR_ROW_GAP: f32 = 2.0;
const DOING_H: f32 = 17.0;
const ACTIVITY_GAP: f32 = 4.0;
const FOOT_H: f32 = 15.0;
/// `.uml-runs-in` with its padding of 5px.
pub(super) const RUNS_IN_H: f32 = 26.0;

/// The collapse button of a node: where it is drawn and the larger area that takes the pointer.
#[derive(Debug, Clone)]
pub struct CollapseButton {
    pub label: String,
    pub title: String,
    pub draw_rect: Rect,
    pub hit_rect: Rect,
}

pub fn role_name(role: NodeRole) -> &'static str {
    role.label()
}

pub fn role_color(role: NodeRole, palette: &Palette) -> Color32 {
    match role {
        NodeRole::Architect => palette.role_architect,
        NodeRole::Reader => palette.role_reader,
        NodeRole::Planner => palette.role_planner,
        NodeRole::Implementor => palette.role_implementor,
        NodeRole::Auditor => palette.role_auditor,
        NodeRole::TestWriter => palette.role_test_writer,
        NodeRole::Merger => palette.role_merger,
        NodeRole::Debloater => palette.role_debloater,
    }
}

fn status_color(status: NodeStatus, palette: &Palette) -> Color32 {
    match status {
        NodeStatus::Working => palette.status_working,
        NodeStatus::Done => palette.status_done,
        NodeStatus::Failed | NodeStatus::Timeout => palette.status_failed,
        NodeStatus::Idle | NodeStatus::Closed | NodeStatus::Cancelled | NodeStatus::Stopped => {
            palette.status_idle
        }
        NodeStatus::Unknown => palette.fg_muted,
    }
}

fn helper_word(count: usize) -> &'static str {
    if count == 1 { "helper" } else { "helpers" }
}

fn has_subtitle(node: &Node) -> bool {
    !node.is_panel_member() && !node.subtitle.trim().is_empty()
}

fn has_doing(node: &Node) -> bool {
    !node.doing.trim().is_empty()
}

fn review_text(node: &Node) -> &str {
    node.review_label.as_deref().unwrap_or("")
}

/// Screen reader text of a chat or helper card.
pub(super) fn accessible_label(node: &Node) -> String {
    let mut label = format!(
        "{} {}, {}",
        role_name(node.role),
        node.title,
        node.status_text
    );
    if !review_text(node).is_empty() {
        label.push_str(", ");
        label.push_str(review_text(node));
    }
    if let Some(program) = &node.runs_in {
        label.push_str(", runs in ");
        label.push_str(&program.text);
        if !program.shared.is_empty() {
            label.push_str(", ");
            label.push_str(&program.shared);
        }
    }
    label
}

/// A missing or skipped step is drawn in the warning colour.
pub(super) fn review_color(review: &str, palette: &Palette) -> Color32 {
    if review.contains("missing") || review.contains("skipped") {
        palette.status_warn
    } else {
        palette.fg_muted
    }
}

/// Where the sections of a card are, in points at 100% zoom from its top. Measuring and drawing share it.
struct CardLayout {
    title: Vec<String>,
    /// Model, effort and access.
    facts: String,
    second_row_top: f32,
    name_bottom: f32,
    /// The same as `name_bottom` on a card without facts and folder.
    attrs_bottom: f32,
    activity_bottom: f32,
    height: f32,
}

/// The title as it breaks at 100% zoom, so that zooming never moves a word to the other line.
fn title_lines(painter: &Painter, title: &str) -> Vec<String> {
    let text: String = single_line(title).chars().take(400).collect();
    let width = NODE_W as f32 - (SIDE_BORDER + PAD_X) * 2.0;
    let font = FontId::proportional(TITLE_FONT);
    let mut job = LayoutJob::simple(text, font, Color32::WHITE, width);
    job.wrap.max_rows = TITLE_MAX_LINES;
    let galley = painter.layout_job(job);
    let lines = galley.rows.iter().map(|row| row.text().trim().to_owned());
    lines.filter(|line| !line.is_empty()).collect()
}

/// The rows that a card has. Together with its title they decide its height.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CardRows {
    second: bool,
    facts: bool,
    own_folder: bool,
    doing: bool,
    runs_in: bool,
}

impl CardRows {
    pub fn of(node: &Node) -> Self {
        Self {
            second: has_subtitle(node) || !review_text(node).is_empty(),
            facts: facts_of(node).next().is_some(),
            own_folder: !node.own_folder.is_empty(),
            doing: has_doing(node),
            runs_in: node.runs_in.is_some(),
        }
    }
}

fn facts_of(node: &Node) -> impl Iterator<Item = &str> {
    [&node.model, &node.effort, &node.access]
        .into_iter()
        .map(|fact| fact.trim())
        .filter(|fact| !fact.is_empty())
}

fn card_layout(painter: &Painter, node: &Node) -> CardLayout {
    let title = title_lines(painter, &node.title);
    let card = CardRows::of(node);
    let title_bottom = TOP_BORDER
        + SECTION_PAD_Y
        + TOP_ROW_H
        + NAME_GAP
        + title.len().max(1) as f32 * TITLE_LINE_H;
    let second_row = if card.second {
        NAME_GAP + SUBTITLE_H
    } else {
        0.0
    };
    let name_bottom = title_bottom + second_row + SECTION_PAD_Y;
    let attrs = match usize::from(card.facts) + usize::from(card.own_folder) {
        0 => 0.0,
        rows => {
            SEPARATOR
                + SECTION_PAD_Y * 2.0
                + rows as f32 * ATTR_ROW_H
                + (rows as f32 - 1.0) * ATTR_ROW_GAP
        }
    };
    let attrs_bottom = name_bottom + attrs;
    let doing = if card.doing {
        DOING_H + ACTIVITY_GAP
    } else {
        0.0
    };
    let activity_bottom = attrs_bottom + SEPARATOR + SECTION_PAD_Y * 2.0 + doing + FOOT_H;
    let runs_in = if card.runs_in {
        SEPARATOR + RUNS_IN_H
    } else {
        0.0
    };
    CardLayout {
        title,
        facts: facts_of(node).collect::<Vec<_>>().join(" · "),
        second_row_top: title_bottom + NAME_GAP,
        name_bottom,
        attrs_bottom,
        activity_bottom,
        height: activity_bottom + runs_in + SIDE_BORDER,
    }
}

/// The size the layout must reserve for one node, like `offsetWidth`/`offsetHeight` in the page.
pub fn measure_size(painter: &Painter, node: &Node) -> Size {
    Size {
        w: NODE_W,
        h: f64::from(card_layout(painter, node).height),
    }
}

/// How the hub knows a program: filled for connected and known ones, a ring for the rest.
pub(crate) fn draw_source_dot(
    painter: &Painter,
    center: Pos2,
    scale: f32,
    source: Option<ProcessSource>,
    palette: &Palette,
) {
    let radius = 3.5 * scale;
    match source {
        Some(ProcessSource::Mcp) => painter.circle_filled(center, radius, palette.accent),
        Some(ProcessSource::Foreign) => painter.circle_filled(center, radius, palette.status_warn),
        Some(ProcessSource::Unknown) | None => painter.circle(
            center,
            radius - 0.5 * scale,
            palette.surface,
            Stroke::new((1.0 * scale).max(0.01), palette.border_strong),
        ),
    };
}

/// Visual opacity of a node while a filter is active.
pub fn node_opacity(flags: NodePaintFlags) -> f32 {
    if !flags.dimmed {
        1.0
    } else if flags.selected {
        0.85
    } else if flags.hovered {
        0.7
    } else {
        0.28
    }
}

/// What the collapse button of a node does, for its tooltip and for screen readers.
pub fn collapse_title(collapsed: bool, hidden: usize, child_count: usize) -> String {
    if collapsed {
        format!("Expand {hidden} hidden {}", helper_word(hidden))
    } else {
        format!("Collapse {child_count} {}", helper_word(child_count))
    }
}

/// Measure and place the collapse button of a node in screen space.
pub fn build_collapse_button(
    painter: &Painter,
    node_screen: Rect,
    scale: f32,
    collapsed: bool,
    hidden: usize,
    child_count: usize,
    palette: &Palette,
) -> Option<CollapseButton> {
    if !collapsed && child_count == 0 {
        return None;
    }
    if !node_screen.is_finite() || !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let label = if collapsed {
        format!("▸ +{}", hidden)
    } else {
        "▾".to_string()
    };
    let title = collapse_title(collapsed, hidden, child_count);
    let font = FontId::monospace(10.0 * scale);
    let galley = painter.layout_no_wrap(label.clone(), font, palette.fg_muted);
    let width = galley.size().x + 14.0 * scale;
    let height = 14.0 * scale;
    let right = node_screen.right() - PAD_X * scale;
    let top_row_top = node_screen.top() + (TOP_BORDER + SECTION_PAD_Y) * scale;
    let top = top_row_top + ((TOP_ROW_H * scale - height).max(0.0)) / 2.0;
    let draw_rect = Rect::from_min_max(pos2(right - width, top), pos2(right, top + height));
    if !draw_rect.is_finite() || !draw_rect.is_positive() {
        return None;
    }
    let hit_size = vec2(draw_rect.width().max(12.0), draw_rect.height().max(12.0));
    let hit_rect = Rect::from_center_size(draw_rect.center(), hit_size);
    Some(CollapseButton {
        label,
        title,
        draw_rect,
        hit_rect,
    })
}

/// Visual state of one node that comes from the canvas instead of the node data.
#[derive(Debug, Clone, Copy, Default)]
pub struct NodePaintFlags {
    pub selected: bool,
    pub hovered: bool,
    pub keyboard_focused: bool,
    pub collapse_hovered: bool,
    pub collapse_focused: bool,
    /// A filter is active and this node does not match it.
    pub dimmed: bool,
    /// A filter is active and this node matches it.
    pub matched: bool,
    pub pinned: bool,
    pub highlight: Option<CardColor>,
}

/// The pin sign at the left of the stereotype line. Returns the width it takes.
fn draw_pin(painter: &Painter, left: f32, center_y: f32, scale: f32, color: Color32) -> f32 {
    let size = 12.0 * scale;
    if !size.is_finite() || size <= 0.0 {
        return 0.0;
    }
    let origin = pos2(left, center_y - size / 2.0);
    let unit = size / 16.0;
    let stroke = Stroke::new((1.5 * unit).max(0.5), color);
    let p = |x: f32, y: f32| pos2(origin.x + x * unit, origin.y + y * unit);
    painter.line_segment([p(6.0, 2.5), p(10.0, 2.5)], stroke);
    painter.line_segment([p(6.8, 2.5), p(6.8, 6.5)], stroke);
    painter.line_segment([p(6.8, 6.5), p(5.0, 8.8)], stroke);
    painter.line_segment([p(5.0, 8.8), p(11.0, 8.8)], stroke);
    painter.line_segment([p(11.0, 8.8), p(9.2, 6.5)], stroke);
    painter.line_segment([p(9.2, 6.5), p(9.2, 2.5)], stroke);
    painter.line_segment([p(8.0, 8.8), p(8.0, 13.5)], stroke);
    size + 6.0 * scale
}

fn single_line(text: &str) -> String {
    let mut out = String::new();
    for word in text.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

/// Lay out text on one line at the zoomed font size, adding an ellipsis when it is too wide.
pub(super) fn text_galley(
    painter: &Painter,
    text: &str,
    font: FontId,
    color: Color32,
    max_width: f32,
) -> Option<Arc<Galley>> {
    if !max_width.is_finite() || max_width < 2.0 {
        return None;
    }
    let single = single_line(text);
    if single.is_empty() {
        return None;
    }
    let mut chars: Vec<char> = single.chars().take(1025).collect();
    let too_long = chars.len() > 1024;
    if too_long {
        chars.truncate(1024);
    }
    let limited: String = chars.iter().copied().collect();
    let full = painter.layout_no_wrap(limited, font.clone(), color);
    if !too_long && full.size().x <= max_width {
        return Some(full);
    }
    let mut lo = 0usize;
    let mut hi = chars.len();
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let mut candidate: String = chars.iter().take(mid).copied().collect();
        candidate.push('…');
        let galley = painter.layout_no_wrap(candidate, font.clone(), color);
        if galley.size().x <= max_width {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let mut candidate: String = chars.iter().take(lo).copied().collect();
    candidate.push('…');
    let galley = painter.layout_no_wrap(candidate, font, color);
    if galley.size().x.is_finite() {
        Some(galley)
    } else {
        None
    }
}

fn status_icon(
    painter: &Painter,
    origin: eframe::egui::Pos2,
    size: f32,
    status: NodeStatus,
    color: Color32,
) {
    if !size.is_finite() || size <= 0.0 || !origin.x.is_finite() || !origin.y.is_finite() {
        return;
    }
    let unit = size / 16.0;
    let stroke = Stroke::new((1.5 * unit).max(0.5), color);
    let p = |x: f32, y: f32| pos2(origin.x + x * unit, origin.y + y * unit);
    match status {
        NodeStatus::Working => {
            painter.circle_filled(p(8.0, 8.0), 4.0 * unit, color);
        }
        NodeStatus::Done => {
            painter.add(eframe::egui::Shape::line(
                vec![p(3.5, 8.5), p(6.5, 11.5), p(12.5, 5.0)],
                stroke,
            ));
        }
        NodeStatus::Failed | NodeStatus::Timeout => {
            painter.line_segment([p(4.0, 4.0), p(12.0, 12.0)], stroke);
            painter.line_segment([p(12.0, 4.0), p(4.0, 12.0)], stroke);
        }
        NodeStatus::Idle => {
            painter.circle_stroke(p(8.0, 8.0), 3.5 * unit, stroke);
        }
        NodeStatus::Stopped | NodeStatus::Cancelled | NodeStatus::Closed => {
            let rect = Rect::from_min_max(p(4.5, 4.5), p(11.5, 11.5));
            let corner = (1.0 * unit).round().clamp(0.0, 255.0) as u8;
            painter.rect_stroke(rect, CornerRadius::same(corner), stroke, StrokeKind::Middle);
        }
        NodeStatus::Unknown => {
            // Dashed circle, like `stroke-dasharray: 1.8 1.8`.
            let radius = 3.5 * unit;
            let center = p(8.0, 8.0);
            for index in 0..8 {
                let angle = index as f32 * std::f32::consts::TAU / 8.0;
                let mid = angle + 0.16;
                let a = pos2(center.x + radius * mid.cos(), center.y + radius * mid.sin());
                let b = pos2(
                    center.x + radius * (mid + 0.24).cos(),
                    center.y + radius * (mid + 0.24).sin(),
                );
                painter.line_segment([a, b], stroke);
            }
        }
    }
}

/// Draw a node whose world rect maps to `screen` with the given zoom.
pub fn draw_node(
    painter: &Painter,
    view_rect: Rect,
    screen: Rect,
    scale: f32,
    node: &Node,
    palette: &Palette,
    now_ms: f64,
    collapse: Option<&CollapseButton>,
    flags: NodePaintFlags,
) {
    if !screen.is_finite()
        || !screen.is_positive()
        || !view_rect.is_finite()
        || !scale.is_finite()
        || scale <= 0.0
    {
        return;
    }
    let base_painter = painter;
    let opacity = node_opacity(flags);
    let mut faded_painter = painter.clone();
    if opacity < 1.0 {
        faded_painter.multiply_opacity(opacity);
    }
    let painter = &faded_painter;
    let compact = scale < MIN_TEXT_SCALE;
    let role_color = role_color(node.role, palette);
    let failed = node.status == NodeStatus::Failed;
    let timeout = node.status == NodeStatus::Timeout;
    let finished = !node.running && node.kind == NodeKind::Call;
    let highlight = flags.highlight.map(|color| palette.mark_color(color));

    let border_color = if flags.matched || flags.selected {
        palette.accent
    } else if let Some(mark) = highlight {
        mark
    } else if failed {
        palette.status_failed_border
    } else if timeout {
        palette.status_warn_border
    } else if finished {
        palette.border
    } else if flags.hovered {
        palette.fg_faint
    } else {
        palette.border_strong
    };
    let top_color = if flags.matched {
        palette.accent
    } else if flags.selected {
        role_color
    } else if failed {
        palette.status_failed
    } else if timeout {
        palette.status_warn
    } else {
        role_color
    };
    let name_bg = if failed {
        palette.status_failed_bg
    } else if timeout {
        palette.status_warn_bg
    } else {
        flags
            .highlight
            .map_or(palette.surface, |color| palette.mark_tint(color))
    };

    let x0 = screen.left();
    let y0 = screen.top();
    let right = screen.right();
    let bottom = screen.bottom();
    let radius_f = 6.0 * scale;
    let radius = radius_f.round().clamp(0.0, 255.0) as u8;

    if flags.matched {
        let ring_radius = ((6.0 + 2.0) * scale).round().clamp(0.0, 255.0) as u8;
        if flags.selected {
            painter.rect_filled(
                screen.expand(2.0 * scale),
                CornerRadius::same(ring_radius),
                palette.accent,
            );
        } else {
            painter.rect_filled(
                screen.expand(2.0 * scale),
                CornerRadius::same(ring_radius),
                palette.accent_soft,
            );
            let ring_radius = ((6.0 + 1.0) * scale).round().clamp(0.0, 255.0) as u8;
            painter.rect_filled(
                screen.expand(1.0 * scale),
                CornerRadius::same(ring_radius),
                palette.accent,
            );
        }
    } else if let Some(ring) = flags.selected.then_some(palette.accent).or(highlight) {
        let ring_radius = ((6.0 + 1.0) * scale).round().clamp(0.0, 255.0) as u8;
        painter.rect_filled(
            screen.expand(1.0 * scale),
            CornerRadius::same(ring_radius),
            ring,
        );
    }
    painter.rect_filled(screen, CornerRadius::same(radius), border_color);
    let top_h = (TOP_BORDER * scale).min(screen.height());
    painter.rect_filled(
        Rect::from_min_max(pos2(x0, y0), pos2(right, y0 + top_h)),
        CornerRadius {
            nw: radius,
            ne: radius,
            sw: 0,
            se: 0,
        },
        top_color,
    );

    let side_border = 1.0 * scale;
    let inner = Rect::from_min_max(
        pos2(x0 + side_border, y0 + top_h),
        pos2(right - side_border, bottom - side_border),
    );
    if !inner.is_positive() {
        return;
    }
    let r_top = (radius_f - 3.0 * scale).max(0.0).round().clamp(0.0, 255.0) as u8;
    let r_bot = (radius_f - 1.0 * scale).max(0.0).round().clamp(0.0, 255.0) as u8;
    painter.rect_filled(
        inner,
        CornerRadius {
            nw: r_top,
            ne: r_top,
            sw: r_bot,
            se: r_bot,
        },
        palette.surface,
    );

    let is_panel = node.is_panel_member();
    let card = card_layout(painter, node);
    let CardLayout {
        name_bottom,
        attrs_bottom,
        activity_bottom,
        ..
    } = card;
    let top_row_y = TOP_BORDER + SECTION_PAD_Y;
    let title_y = top_row_y + TOP_ROW_H + NAME_GAP;
    let doing_y = attrs_bottom + SEPARATOR + SECTION_PAD_Y;
    let foot_y = activity_bottom - SECTION_PAD_Y - FOOT_H;

    let name_bottom_y = (y0 + name_bottom * scale).min(inner.bottom());
    let attrs_bottom_y = (y0 + attrs_bottom * scale).min(inner.bottom());

    if name_bg != palette.surface && name_bottom_y > inner.top() {
        painter.rect_filled(
            Rect::from_min_max(
                pos2(inner.left(), inner.top()),
                pos2(inner.right(), name_bottom_y),
            ),
            CornerRadius {
                nw: r_top,
                ne: r_top,
                sw: 0,
                se: 0,
            },
            name_bg,
        );
    }
    if attrs_bottom_y > name_bottom_y {
        painter.rect_filled(
            Rect::from_min_max(
                pos2(inner.left(), name_bottom_y),
                pos2(inner.right(), attrs_bottom_y),
            ),
            0.0,
            palette.surface_subtle,
        );
    }
    let separator = Stroke::new((1.0 * scale).max(0.01), palette.border);
    if name_bottom_y > inner.top() && name_bottom_y < inner.bottom() {
        painter.line_segment(
            [
                pos2(inner.left(), name_bottom_y),
                pos2(inner.right(), name_bottom_y),
            ],
            separator,
        );
    }
    let mut lines_y = vec![attrs_bottom_y];
    if node.runs_in.is_some() {
        lines_y.push(y0 + activity_bottom * scale);
    }
    for y in lines_y {
        if y > name_bottom_y && y < inner.bottom() {
            painter.line_segment([pos2(inner.left(), y), pos2(inner.right(), y)], separator);
        }
    }

    let content = painter.with_clip_rect(inner.intersect(view_rect));
    let content_left = inner.left() + PAD_X * scale;
    let content_right = inner.right() - PAD_X * scale;
    let content_width = (content_right - content_left).max(0.0);

    let collapse_reserved = collapse.map_or(0.0, |c| {
        (content_right - c.draw_rect.left()).max(0.0) + 6.0 * scale
    });

    if content_width > 1.0 {
        let top_row_top = y0 + top_row_y * scale;
        let top_row_center = top_row_top + (TOP_ROW_H * scale) / 2.0;

        let badge_font = FontId::monospace(9.5 * scale);
        let badge_galley = if is_panel && !compact {
            Some(content.layout_no_wrap("panel".to_string(), badge_font, palette.accent))
        } else {
            None
        };
        let badge_w = badge_galley
            .as_ref()
            .map_or(0.0, |g| g.size().x + 14.0 * scale);
        let badge_reserved = if badge_galley.is_some() {
            badge_w + 6.0 * scale
        } else {
            0.0
        };
        let pin_w = if flags.pinned {
            draw_pin(
                &content,
                content_left,
                top_row_center,
                scale,
                palette.fg_muted,
            )
        } else {
            0.0
        };

        if !compact {
            let role_text = format!("«{}»", role_name(node.role));
            let role_font = FontId::monospace(10.5 * scale);
            let role_max = (content_width - pin_w - collapse_reserved - badge_reserved).max(0.0);
            let role_galley = text_galley(&content, &role_text, role_font, role_color, role_max);
            let role_w = role_galley.as_ref().map_or(0.0, |galley| galley.size().x);
            if let Some(galley) = role_galley {
                let role_h = galley.size().y;
                content.galley(
                    pos2(content_left + pin_w, top_row_center - role_h / 2.0),
                    galley,
                    role_color,
                );
            }
            if let Some(badge) = badge_galley {
                let gap = if role_w > 0.0 { 6.0 * scale } else { 0.0 };
                let bx = content_left + pin_w + role_w + gap;
                let bh = (13.0 * scale).min(TOP_ROW_H * scale);
                let by = top_row_center - bh / 2.0;
                let brect = Rect::from_min_max(pos2(bx, by), pos2(bx + badge_w, by + bh));
                if brect.is_positive() && brect.right() <= content_right - collapse_reserved + 0.5 {
                    let badge_radius = (bh / 2.0).round().clamp(0.0, 255.0) as u8;
                    content.rect(
                        brect,
                        CornerRadius::same(badge_radius),
                        palette.accent_soft,
                        Stroke::new((1.0 * scale).max(0.01), palette.border),
                        StrokeKind::Inside,
                    );
                    let badge_y = top_row_center - badge.size().y / 2.0;
                    content.galley(pos2(bx + 7.0 * scale, badge_y), badge, palette.accent);
                }
            }
        }

        for (index, text) in card.title.iter().enumerate() {
            let center = y0 + (title_y + (index as f32 + 0.5) * TITLE_LINE_H) * scale;
            // Text is a little wider at some zooms, and the padding has room for that.
            if let Some(galley) = text_galley(
                &content,
                text,
                FontId::proportional(TITLE_FONT * scale),
                palette.fg,
                content_width + PAD_X * scale * 0.7,
            ) {
                let top = center - galley.size().y / 2.0;
                content.galley(pos2(content_left, top), galley, palette.fg);
            }
        }
        let second_row_center = y0 + (card.second_row_top + SUBTITLE_H / 2.0) * scale;
        // The review sits at the right end; the folder keeps at least 4em.
        let mut subtitle_width = content_width;
        let review = review_text(node);
        if !review.is_empty() {
            let color = review_color(review, palette);
            if let Some(galley) = text_galley(
                &content,
                review,
                FontId::proportional(11.0 * scale),
                color,
                (content_width - 50.0 * scale).max(0.0),
            ) {
                let size = galley.size();
                let left = content_right - size.x;
                content.galley(pos2(left, second_row_center - size.y / 2.0), galley, color);
                subtitle_width = (content_width - size.x - 6.0 * scale).max(0.0);
            }
        }
        let line =
            |text: &str, font: FontId, color: Color32, left: f32, center: f32, width: f32| {
                if let Some(galley) = text_galley(&content, text, font, color, width) {
                    let top = center - galley.size().y / 2.0;
                    content.galley(pos2(left, top), galley, color);
                }
            };
        if has_subtitle(node) {
            let font = FontId::proportional(11.0 * scale);
            line(
                &node.subtitle,
                font,
                palette.fg_muted,
                content_left,
                second_row_center,
                subtitle_width,
            );
        }

        if !compact {
            let rows = [&card.facts, &node.own_folder];
            let rows = rows.into_iter().filter(|row| !row.is_empty());
            for (index, row) in rows.enumerate() {
                let row_y = name_bottom
                    + SEPARATOR
                    + SECTION_PAD_Y
                    + index as f32 * (ATTR_ROW_H + ATTR_ROW_GAP)
                    + ATTR_ROW_H / 2.0;
                line(
                    row,
                    FontId::monospace(11.0 * scale),
                    palette.fg,
                    content_left,
                    y0 + row_y * scale,
                    content_width,
                );
            }
        }

        if !compact && let Some(program) = &node.runs_in {
            let center = y0 + (activity_bottom + SEPARATOR + RUNS_IN_H / 2.0) * scale;
            let dot = pos2(content_left + 3.5 * scale, center);
            draw_source_dot(&content, dot, scale, program.source, palette);
            let mut right = content_right;
            let font = FontId::proportional(11.0 * scale);
            if let Some(galley) = text_galley(
                &content,
                &program.shared,
                font.clone(),
                palette.fg_faint,
                content_width / 2.0,
            ) {
                let size = galley.size();
                right -= size.x;
                let at = pos2(right, center - size.y / 2.0);
                content.galley(at, galley, palette.fg_faint);
                right -= 7.0 * scale;
            }
            let left = content_left + 14.0 * scale;
            line(
                &program.text,
                font,
                palette.fg_muted,
                left,
                center,
                right - left,
            );
        }

        if !compact && has_doing(node) {
            let doing_top = y0 + doing_y * scale;
            if let Some(galley) = text_galley(
                &content,
                &node.doing,
                FontId::proportional(11.5 * scale),
                palette.fg_muted,
                content_width,
            ) {
                let ty = doing_top + ((DOING_H * scale - galley.size().y).max(0.0)) / 2.0;
                content.galley(pos2(content_left, ty), galley, palette.fg_muted);
            }
        }

        let foot_center = y0 + (foot_y + FOOT_H / 2.0) * scale;
        let icon_size = 11.0 * scale;
        let icon_color = status_color(node.status, palette);
        if compact {
            let ix = content_right - icon_size;
            status_icon(
                &content,
                pos2(ix, foot_center - icon_size / 2.0),
                icon_size,
                node.status,
                icon_color,
            );
        } else {
            let status_galley = text_galley(
                &content,
                &node.status_text,
                FontId::proportional(11.0 * scale),
                icon_color,
                (content_width * 0.6).max(0.0),
            );
            let status_text_w = status_galley.as_ref().map_or(0.0, |g| g.size().x);
            let gap = 4.0 * scale;
            let status_group_w = icon_size
                + if status_text_w > 0.0 {
                    gap + status_text_w
                } else {
                    0.0
                };
            let status_left = (content_right - status_group_w).max(content_left);

            let elapsed = if node.started_at != 0.0 && node.started_at.is_finite() {
                crate::state::format_elapsed(node.started_at, node.ended_at, now_ms)
            } else {
                String::new()
            };
            let metric_text = if elapsed.is_empty() {
                node.steps_label.clone()
            } else {
                format!("{} · {}", node.steps_label, elapsed)
            };
            let metrics_max = (status_left - 8.0 * scale - content_left).max(0.0);
            if let Some(galley) = text_galley(
                &content,
                &metric_text,
                FontId::proportional(11.0 * scale),
                palette.fg_faint,
                metrics_max,
            ) {
                content.galley(
                    pos2(content_left, foot_center - galley.size().y / 2.0),
                    galley,
                    palette.fg_faint,
                );
            }
            status_icon(
                &content,
                pos2(status_left, foot_center - icon_size / 2.0),
                icon_size,
                node.status,
                icon_color,
            );
            if let Some(galley) = status_galley {
                let ty = foot_center - galley.size().y / 2.0;
                content.galley(pos2(status_left + icon_size + gap, ty), galley, icon_color);
            }
        }
    }

    if let Some(button) = collapse {
        let c = button.draw_rect;
        if c.is_finite() && c.is_positive() {
            let corner = (c.height() / 2.0).round().clamp(0.0, 255.0) as u8;
            let (fill, border_col, text_col) = if flags.collapse_hovered {
                (palette.surface_hover, palette.border_strong, palette.fg)
            } else {
                (
                    palette.surface_subtle,
                    if flags.collapse_focused {
                        palette.accent
                    } else {
                        palette.border
                    },
                    palette.fg_muted,
                )
            };
            let button_painter = painter.with_clip_rect(inner.intersect(view_rect));
            button_painter.rect(
                c,
                CornerRadius::same(corner),
                fill,
                Stroke::new((1.0 * scale).max(0.01), border_col),
                StrokeKind::Inside,
            );
            if let Some(galley) = text_galley(
                &button_painter,
                &button.label,
                FontId::monospace(10.0 * scale),
                text_col,
                (c.width() - 8.0 * scale).max(0.0),
            ) {
                let tx = c.center().x - galley.size().x / 2.0;
                let ty = c.center().y - galley.size().y / 2.0;
                button_painter.galley(pos2(tx, ty), galley, text_col);
            }
        }
    }

    if flags.keyboard_focused {
        let offset = 2.0 * scale;
        let width = (2.0 * scale).max(0.01);
        let outline_rect = screen.expand(offset);
        let outline_radius = (radius_f + offset).max(0.0).round().clamp(0.0, 255.0) as u8;
        base_painter.rect_stroke(
            outline_rect,
            CornerRadius::same(outline_radius),
            Stroke::new(width, palette.accent),
            StrokeKind::Outside,
        );
    }
}
