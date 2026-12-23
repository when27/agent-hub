//! Edge drawing: the dotted lines to processes first, then finished edges, then the animated running edges on top.

use crate::canvas::paint::world_to_screen;
use crate::layout::{Edge, EdgeKind, PathSegment, Transform, arrow_points, rounded_segments};
use crate::theme::Palette;
use eframe::egui::{Painter, Pos2, Rect, Shape, Stroke, pos2};

const CORNER_R: f64 = 8.0;
const BEZIER_STEPS: usize = 8;
/// One step of the CSS `steps(11)` dash flow over 2.2 s; shared with the repaint scheduler.
pub const DASH_STEP_MS: f64 = 200.0;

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

/// Width, dash and gap on screen of a line to a process. Zoomed out it stays as thick as at 100%, or it would vanish
/// among the dots of the background. The page draws `stroke-dasharray: 2 5` with round caps, which make a dash longer
/// by the width of the line and the gap shorter.
pub(super) fn link_stroke(scale: f32, is_selected: bool) -> (f32, f32, f32) {
    let width = if is_selected { 2.25 } else { 1.5 };
    let zoom = scale.max(1.0);
    (width * zoom, (2.0 + width) * zoom, (5.0 - width) * zoom)
}

/// The lines from chats and helpers to the processes that run them. Those of the selected card stand out.
fn draw_links(
    painter: &Painter,
    view_rect: Rect,
    view_min: Pos2,
    transform: Transform,
    edges: &[Edge],
    selected: Option<&str>,
    palette: &Palette,
) {
    let scale = transform.scale as f32;
    for edge in edges.iter().filter(|edge| edge.kind == EdgeKind::Link) {
        let is_selected = selected.is_some_and(|id| id == edge.parent_id || id == edge.child_id);
        let (width, dash, gap) = link_stroke(scale, is_selected);
        let opacity = if is_selected { 1.0 } else { 0.7 };
        let stroke = Stroke::new(width, palette.role_process.gamma_multiply(opacity));
        if !edge_visible(edge, view_min, transform, view_rect, stroke.width) {
            continue;
        }
        let polyline = polyline_for_edge(edge, view_min, transform);
        if polyline.len() < 2 {
            continue;
        }
        painter.extend(Shape::dashed_line(&polyline, stroke, dash, gap));
    }
}

/// Draw all edges and report whether a running edge was visible (so the window keeps animating).
#[allow(clippy::too_many_arguments)]
pub fn draw_edges(
    painter: &Painter,
    view_rect: Rect,
    view_min: Pos2,
    transform: Transform,
    edges: &[Edge],
    selected: Option<&str>,
    palette: &Palette,
    now_ms: f64,
) -> bool {
    let scale = if transform.scale.is_finite() && transform.scale > 0.0 {
        transform.scale
    } else {
        return false;
    };
    draw_links(
        painter, view_rect, view_min, transform, edges, selected, palette,
    );
    let mut drew_running = false;
    for running_pass in [false, true] {
        for edge in edges {
            if edge.running != running_pass || edge.kind == EdgeKind::Link {
                continue;
            }
            let width = if edge.running { 1.75 } else { 1.5 } * scale;
            if !edge_visible(edge, view_min, transform, view_rect, width as f32) {
                continue;
            }
            let polyline = polyline_for_edge(edge, view_min, transform);
            if polyline.len() < 2 {
                continue;
            }
            let arrow_stroke = Stroke::new(
                1.5 * scale as f32,
                if edge.running {
                    palette.edge_active
                } else {
                    palette.edge
                },
            );
            if edge.running {
                drew_running = true;
                let dash = (6.0 * scale).max(0.05) as f32;
                let gap = (5.0 * scale).max(0.05) as f32;
                // Matches the CSS 2.2 s `steps(11)` flow: a 2 px world jump every DASH_STEP_MS.
                let phase_ms = if now_ms.is_finite() {
                    now_ms.max(0.0)
                } else {
                    0.0
                };
                let step = (phase_ms / DASH_STEP_MS).floor().rem_euclid(11.0);
                let offset = (2.0 * step % 11.0 * scale) as f32;
                let shapes = Shape::dashed_line_with_offset(
                    &polyline,
                    Stroke::new(1.75 * scale as f32, palette.edge_active),
                    &[dash],
                    &[gap],
                    offset,
                );
                painter.extend(shapes);
            } else {
                painter.add(Shape::line(
                    polyline,
                    Stroke::new(1.5 * scale as f32, palette.edge),
                ));
            }
            draw_arrow(painter, edge, view_min, transform, arrow_stroke);
        }
    }
    drew_running
}
