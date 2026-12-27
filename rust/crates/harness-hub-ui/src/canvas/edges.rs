//! Edge drawing: finished edges first, then the animated running edges on top.

use crate::canvas::paint::world_to_screen;
use crate::layout::{Edge, PathSegment, Transform, arrow_points, rounded_segments};
use crate::theme::Palette;
use eframe::egui::{Color32, Painter, Pos2, Rect, Shape, Stroke, pos2};

const CORNER_R: f64 = 8.0;
const BEZIER_STEPS: usize = 8;
/// One step of the CSS dash flow, in which the dashes move by 2 px; shared with the repaint scheduler.
pub const DASH_STEP_MS: f64 = 200.0;

/// How the lines look, in points at 100%.
pub struct EdgeStyle {
    pub color: Color32,
    /// The dashes to a helper at work.
    pub active: Color32,
    pub width: f64,
    pub active_width: f64,
    /// Whole numbers, so that the flow of the dashes has no jump where it starts again.
    pub dash: f64,
    pub gap: f64,
    pub has_arrows: bool,
}

impl EdgeStyle {
    /// Today's look, like `.edge-path` in `page/app.css`.
    pub fn today(palette: &Palette) -> Self {
        Self {
            color: palette.edge,
            active: palette.edge_active,
            width: 1.5,
            active_width: 1.75,
            dash: 6.0,
            gap: 5.0,
            has_arrows: true,
        }
    }
}

fn push_point(points: &mut Vec<Pos2>, p: Pos2) {
    if !(p.x.is_finite() && p.y.is_finite()) {
        return;
    }
    if let Some(last) = points.last()
        && (last.x - p.x).abs() < 0.01
        && (last.y - p.y).abs() < 0.01
    {
        return;
    }
    points.push(p);
}

fn polyline_for_edge(edge: &Edge, view_min: Pos2, transform: Transform) -> Vec<Pos2> {
    let mut points: Vec<Pos2> = Vec::new();
    let segments = rounded_segments(&edge.points, CORNER_R);
    if segments.is_empty() {
        for p in &edge.points {
            if let Some(sp) = world_to_screen(view_min, transform, p.x, p.y) {
                push_point(&mut points, sp);
            }
        }
        return points;
    }
    for segment in segments {
        match segment {
            PathSegment::Line { from, to } => {
                if let Some(p) = world_to_screen(view_min, transform, from.x, from.y) {
                    push_point(&mut points, p);
                }
                if let Some(p) = world_to_screen(view_min, transform, to.x, to.y) {
                    push_point(&mut points, p);
                }
            }
            PathSegment::Corner { from, control, to } => {
                if let Some(p) = world_to_screen(view_min, transform, from.x, from.y) {
                    push_point(&mut points, p);
                }
                for step in 1..=BEZIER_STEPS {
                    let t = step as f64 / BEZIER_STEPS as f64;
                    let mt = 1.0 - t;
                    let x = mt * mt * from.x + 2.0 * mt * t * control.x + t * t * to.x;
                    let y = mt * mt * from.y + 2.0 * mt * t * control.y + t * t * to.y;
                    if let Some(p) = world_to_screen(view_min, transform, x, y) {
                        push_point(&mut points, p);
                    }
                }
            }
        }
    }
    points
}

/// Leaves the first `part` of a line.
fn cut(points: &mut Vec<Pos2>, part: f32) {
    let length: f32 = points
        .windows(2)
        .map(|ends| ends[0].distance(ends[1]))
        .sum();
    let mut rest = part * length;
    for end in 1..points.len() {
        let (from, to) = (points[end - 1], points[end]);
        let piece = from.distance(to);
        if piece >= rest {
            points[end] = from + (to - from) * (rest / piece.max(f32::EPSILON));
            points.truncate(end + 1);
            return;
        }
        rest -= piece;
    }
}

fn edge_visible(
    edge: &Edge,
    view_min: Pos2,
    transform: Transform,
    view_rect: Rect,
    stroke_width: f32,
) -> bool {
    if edge.points.is_empty() {
        return false;
    }
    let scale = if transform.scale.is_finite() && transform.scale > 0.0 {
        transform.scale
    } else {
        1.0
    };
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for p in &edge.points {
        if let Some(sp) = world_to_screen(view_min, transform, p.x, p.y) {
            min_x = min_x.min(sp.x as f64);
            min_y = min_y.min(sp.y as f64);
            max_x = max_x.max(sp.x as f64);
            max_y = max_y.max(sp.y as f64);
        }
    }
    if !min_x.is_finite() || !min_y.is_finite() || !max_x.is_finite() || !max_y.is_finite() {
        return false;
    }
    let bbox = Rect::from_min_max(
        pos2(min_x as f32, min_y as f32),
        pos2(max_x as f32, max_y as f32),
    );
    let pad = stroke_width * 2.0 + (8.0 * scale) as f32;
    bbox.expand(pad).intersects(view_rect)
}

fn draw_arrow(
    painter: &Painter,
    edge: &Edge,
    view_min: Pos2,
    transform: Transform,
    stroke: Stroke,
) {
    let Some([side_a, tip, side_b]) = arrow_points(&edge.points) else {
        return;
    };
    let Some(a) = world_to_screen(view_min, transform, side_a.x, side_a.y) else {
        return;
    };
    let Some(t) = world_to_screen(view_min, transform, tip.x, tip.y) else {
        return;
    };
    let Some(b) = world_to_screen(view_min, transform, side_b.x, side_b.y) else {
        return;
    };
    painter.line_segment([a, t], stroke);
    painter.line_segment([t, b], stroke);
}

/// Draw all edges and report whether a running edge was visible (so the window keeps animating). `drawn` says how much of
/// an edge is there already, from 0 to 1; it has no dashes before it is complete.
pub fn draw_edges(
    painter: &Painter,
    view_rect: Rect,
    view_min: Pos2,
    transform: Transform,
    edges: &[Edge],
    style: &EdgeStyle,
    now_ms: f64,
    drawn: impl Fn(&Edge) -> f32,
) -> bool {
    let scale = if transform.scale.is_finite() && transform.scale > 0.0 {
        transform.scale
    } else {
        return false;
    };
    let mut drew_running = false;
    for running_pass in [false, true] {
        for edge in edges {
            if edge.running != running_pass {
                continue;
            }
            let (width, color) = if edge.running {
                (style.active_width * scale, style.active)
            } else {
                (style.width * scale, style.color)
            };
            if !edge_visible(edge, view_min, transform, view_rect, width as f32) {
                continue;
            }
            let mut polyline = polyline_for_edge(edge, view_min, transform);
            if polyline.len() < 2 {
                continue;
            }
            let stroke = Stroke::new(width as f32, color);
            let part = drawn(edge);
            if part < 1.0 {
                cut(&mut polyline, part);
            }
            drew_running |= edge.running;
            if edge.running && part >= 1.0 {
                let dash = (style.dash * scale).max(0.05) as f32;
                let gap = (style.gap * scale).max(0.05) as f32;
                // Matches the CSS `steps()` flow: a 2 px world jump every DASH_STEP_MS.
                let period = style.dash + style.gap;
                let phase_ms = if now_ms.is_finite() {
                    now_ms.max(0.0)
                } else {
                    0.0
                };
                let step = (phase_ms / DASH_STEP_MS).floor().rem_euclid(period);
                let offset = (2.0 * step % period * scale) as f32;
                let shapes =
                    Shape::dashed_line_with_offset(&polyline, stroke, &[dash], &[gap], offset);
                painter.extend(shapes);
            } else {
                painter.add(Shape::line(polyline, stroke));
            }
            if style.has_arrows {
                let stroke = Stroke::new((style.width * scale) as f32, color);
                draw_arrow(painter, edge, view_min, transform, stroke);
            }
        }
    }
    drew_running
}
