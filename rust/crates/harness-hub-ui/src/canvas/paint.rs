//! Canvas background, dot grid, alignment guides and the empty-state line.

use crate::layout::{Guide, GuideKind, GuideOrientation, Transform};
use eframe::egui::{self, Painter, Pos2, Rect, Shape, Stroke, pos2};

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

pub fn draw_guides(
    painter: &Painter,
    view_min: Pos2,
    transform: Transform,
    guides: &[Guide],
    accent: egui::Color32,
) {
    let scale = if transform.scale.is_finite() && transform.scale > 0.0 {
        transform.scale
    } else {
        1.0
    };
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
