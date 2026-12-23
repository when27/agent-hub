//! Canvas background, dot grid, alignment guides and the empty-state line.

use super::node;
use crate::canvas::view;
use crate::layout::{Guide, GuideKind, GuideOrientation, Transform};
use crate::theme::Palette;
use eframe::egui::{self, CornerRadius, Painter, Pos2, Rect, Shape, Stroke, pos2};
use std::sync::Arc as StdArc;

/// World to screen point, including the view's top-left corner. `None` for non-finite input.
pub fn world_to_screen(view_min: Pos2, transform: Transform, x: f64, y: f64) -> Option<Pos2> {
    if !x.is_finite()
        || !y.is_finite()
        || !transform.scale.is_finite()
        || !transform.x.is_finite()
        || !transform.y.is_finite()
    {
        return None;
    }
    let sx = x * transform.scale + transform.x + view_min.x as f64;
    let sy = y * transform.scale + transform.y + view_min.y as f64;
    if !sx.is_finite() || !sy.is_finite() {
        return None;
    }
    let p = pos2(sx as f32, sy as f32);
    if p.x.is_finite() && p.y.is_finite() {
        Some(p)
    } else {
        None
    }
}

/// A layout rect in screen space. `None` when any coordinate is not finite.
pub fn rect_to_screen(
    view_min: Pos2,
    transform: Transform,
    rect: crate::layout::Rect,
) -> Option<Rect> {
    let a = world_to_screen(view_min, transform, rect.x, rect.y)?;
    let b = world_to_screen(view_min, transform, rect.x + rect.w, rect.y + rect.h)?;
    let out = Rect::from_min_max(a, b);
    if out.is_finite() { Some(out) } else { None }
}

pub fn draw_grid(
    painter: &Painter,
    view_rect: Rect,
    view_min: Pos2,
    transform: Transform,
    palette: &Palette,
) {
    if !view_rect.is_positive() {
        return;
    }
    let (step, offset_x, offset_y) = view::grid_layout(transform);
    if !step.is_finite() || step <= 0.0 {
        return;
    }
    let left = view_min.x as f64;
    let top = view_min.y as f64;
    let right = left + view_rect.width() as f64;
    let bottom = top + view_rect.height() as f64;
    let start_x = left + offset_x + 1.5;
    let start_y = top + offset_y + 1.5;
    if !(start_x.is_finite() && start_y.is_finite()) {
        return;
    }
    let cols = ((right - start_x) / step).ceil().max(0.0) + 1.0;
    let rows = ((bottom - start_y) / step).ceil().max(0.0) + 1.0;
    if !(cols.is_finite() && rows.is_finite()) || cols * rows > 250_000.0 {
        // A huge virtual area should not spend all memory on dots that are mostly outside a real window.
        return;
    }
    // Tens of thousands of dots in a large window, on every frame: growing the lists step by step takes most of it.
    let dots = (cols * rows) as usize;
    let mut mesh = egui::Mesh::default();
    mesh.reserve_vertices(dots * 4);
    mesh.reserve_triangles(dots * 2);
    let mut y = start_y;
    while y < bottom + 0.5 {
        let mut x = start_x;
        while x < right + 0.5 {
            let dot = Rect::from_min_max(
                pos2((x - 0.5) as f32, (y - 0.5) as f32),
                pos2((x + 0.5) as f32, (y + 0.5) as f32),
            );
            mesh.add_colored_rect(dot, palette.dot);
            x += step;
        }
        y += step;
    }
    if !mesh.vertices.is_empty() {
        painter.add(Shape::mesh(StdArc::new(mesh)));
    }
}

pub fn draw_guides(
    painter: &Painter,
    view_min: Pos2,
    transform: Transform,
    guides: &[Guide],
    palette: &Palette,
) {
    let scale = if transform.scale.is_finite() && transform.scale > 0.0 {
        transform.scale
    } else {
        1.0
    };
    let accent = palette.accent;
    for guide in guides {
        let vertical = guide.orientation == GuideOrientation::X;
        let (ax, ay, bx, by) = if vertical {
            (guide.pos, guide.start, guide.pos, guide.end)
        } else {
            (guide.start, guide.pos, guide.end, guide.pos)
        };
        let a = world_to_screen(view_min, transform, ax, ay);
        let b = world_to_screen(view_min, transform, bx, by);
        if let (Some(a), Some(b)) = (a, b) {
            let center = guide.kind == GuideKind::Center;
            let color = if center {
                accent.gamma_multiply(0.95)
            } else {
                accent.gamma_multiply(0.85)
            };
            let stroke = Stroke::new(1.0, color);
            if center {
                painter.line_segment([a, b], stroke);
            } else {
                painter.extend(Shape::dashed_line(&[a, b], stroke, 4.0, 3.0));
            }
        }
        for &mark in &guide.marks {
            if !guide.pos.is_finite() || !mark.is_finite() {
                continue;
            }
            let (cx, cy) = if vertical {
                (guide.pos, mark)
            } else {
                (mark, guide.pos)
            };
            if let Some(c) = world_to_screen(view_min, transform, cx, cy) {
                let r = 3.5 * scale as f32;
                let mark_stroke = Stroke::new(1.25, accent);
                painter.line_segment(
                    [pos2(c.x - r, c.y - r), pos2(c.x + r, c.y + r)],
                    mark_stroke,
                );
                painter.line_segment(
                    [pos2(c.x + r, c.y - r), pos2(c.x - r, c.y + r)],
                    mark_stroke,
                );
            }
        }
    }
}

/// The 36px empty-state icon, drawn in the 16x16 grid of `createIcon("empty")`.
pub fn draw_empty_icon(painter: &Painter, rect: Rect, color: egui::Color32) {
    if !rect.is_finite() || !rect.is_positive() {
        return;
    }
    let unit = rect.width() / 16.0;
    let p = |x: f32, y: f32| pos2(rect.left() + x * unit, rect.top() + y * unit);
    let stroke = Stroke::new((1.5 * unit / 1.5).max(1.0), color);
    let corner = (0.8 * unit).round().clamp(0.0, 255.0) as u8;
    for (x, y, w, h) in [
        (4.0, 2.0, 8.0, 3.5),
        (1.5, 10.5, 5.5, 3.5),
        (9.0, 10.5, 5.5, 3.5),
    ] {
        painter.rect_stroke(
            Rect::from_min_max(p(x, y), p(x + w, y + h)),
            egui::CornerRadius::same(corner),
            stroke,
            egui::StrokeKind::Middle,
        );
    }
    painter.line_segment([p(8.0, 5.5), p(8.0, 8.0)], stroke);
    painter.line_segment([p(4.25, 10.5), p(4.25, 8.0)], stroke);
    painter.line_segment([p(4.25, 8.0), p(11.75, 8.0)], stroke);
    painter.line_segment([p(11.75, 8.0), p(11.75, 10.5)], stroke);
}

/// Copy shown by the process lane's empty/loading/unavailable state card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaneStateText {
    pub title: String,
    pub message: String,
    pub hint: String,
}

pub fn lane_state_text(state: &str, tree_message: &str, has_sessions: bool) -> LaneStateText {
    let fallback_message = match state {
        "loading" => "Looking for AI processes…",
        "unavailable" => "AI process detection is unavailable right now.",
        _ => "No AI processes detected.",
    };
    let title = if state == "loading" {
        "AI Processes · refreshing…".to_owned()
    } else {
        "AI Processes".to_owned()
    };
    let message = if tree_message.is_empty() {
        fallback_message.to_owned()
    } else {
        tree_message.to_owned()
    };
    let hint = if has_sessions {
        String::new()
    } else {
        "Waiting for a harness — prompt Claude Code, OpenAI Codex, Google Antigravity, or DeepSeek Harness."
            .to_owned()
    };
    LaneStateText {
        title,
        message,
        hint,
    }
}

/// Draw the visible loading/empty/unavailable state card for an empty process lane.
#[allow(clippy::too_many_arguments)]
pub fn draw_process_lane_state(
    painter: &Painter,
    view_rect: Rect,
    view_min: Pos2,
    transform: Transform,
    world: crate::layout::Rect,
    state: &str,
    tree_message: &str,
    has_sessions: bool,
    palette: &Palette,
) {
    let Some(screen) = rect_to_screen(view_min, transform, world) else {
        return;
    };
    if !screen.is_finite() || !screen.is_positive() {
        return;
    }
    let scale_f = transform.scale as f32;
    if !scale_f.is_finite() || scale_f <= 0.0 {
        return;
    }
    let clip = screen.intersect(view_rect);
    if !clip.is_positive() {
        return;
    }
    let scale = scale_f;
    let radius_f = 6.0 * scale;
    let radius = radius_f.round().clamp(0.0, 255.0) as u8;
    painter.rect_filled(screen, CornerRadius::same(radius), palette.surface);
    let dash = (4.0 * scale).max(1.0);
    let gap = (3.0 * scale).max(1.0);
    let border = Stroke::new((1.0 * scale).max(0.01), palette.border_strong);
    let left = screen.left();
    let top = screen.top();
    let right = screen.right();
    let bottom = screen.bottom();
    painter.extend(Shape::dashed_line(
        &[pos2(left, top), pos2(right, top)],
        border,
        dash,
        gap,
    ));
    painter.extend(Shape::dashed_line(
        &[pos2(right, top), pos2(right, bottom)],
        border,
        dash,
        gap,
    ));
    painter.extend(Shape::dashed_line(
        &[pos2(right, bottom), pos2(left, bottom)],
        border,
        dash,
        gap,
    ));
    painter.extend(Shape::dashed_line(
        &[pos2(left, bottom), pos2(left, top)],
        border,
        dash,
        gap,
    ));
    let accent_color = if state == "unavailable" {
        palette.status_warn
    } else {
        palette.role_process
    };
    let bar_w = (3.0 * scale).max(1.0);
    painter.rect_filled(
        Rect::from_min_max(pos2(left, top), pos2(left + bar_w, bottom)),
        CornerRadius {
            nw: radius,
            sw: radius,
            ne: 0,
            se: 0,
        },
        accent_color,
    );

    let text = lane_state_text(state, tree_message, has_sessions);
    let content = painter.with_clip_rect(clip);
    let pad_x = 14.0 * scale;
    let inner_left = left + pad_x;
    let inner_right = right - pad_x;
    let inner_width = (inner_right - inner_left).max(0.0);
    if inner_width <= 1.0 {
        return;
    }
    let title_color = if state == "loading" {
        palette.accent
    } else {
        palette.fg_faint
    };
    let message_color = if state == "unavailable" {
        palette.status_warn
    } else {
        palette.fg_muted
    };
    let title = node::text_galley(
        &content,
        &text.title,
        egui::FontId::monospace(10.0 * scale),
        title_color,
        inner_width,
    );
    let message = Some(content.layout(
        text.message.clone(),
        egui::FontId::proportional(12.0 * scale),
        message_color,
        inner_width,
    ));
    let hint = if text.hint.is_empty() {
        None
    } else {
        Some(content.layout(
            text.hint.clone(),
            egui::FontId::proportional(11.0 * scale),
            palette.fg_faint,
            inner_width,
        ))
    };
    let gap_y = 3.0 * scale;
    let title_h = title.as_ref().map_or(0.0, |g| g.size().y);
    let message_h = message.as_ref().map_or(0.0, |g| g.size().y);
    let hint_h = hint.as_ref().map_or(0.0, |g| g.size().y);
    let total_h = title_h
        + if message_h > 0.0 {
            gap_y + message_h
        } else {
            0.0
        }
        + if hint_h > 0.0 { gap_y + hint_h } else { 0.0 };
    let mut y = screen.center().y - total_h / 2.0;
    if let Some(galley) = title {
        content.galley(pos2(inner_left, y), galley, title_color);
        y += title_h + gap_y;
    }
    if let Some(galley) = message {
        content.galley(pos2(inner_left, y), galley, message_color);
        y += message_h + gap_y;
    }
    if let Some(galley) = hint {
        content.galley(pos2(inner_left, y), galley, palette.fg_faint);
    }
}
