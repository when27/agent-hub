//! The bottom-left minimap: its pure maths mirror `renderMinimap` and `panFromMinimap`.

use crate::layout::{Bounds, Positions, Rect, Transform};
use crate::theme::Palette;
use eframe::egui::{self, Color32, Painter, Rect as EguiRect, Stroke, StrokeKind, pos2, vec2};
use std::collections::HashSet;

pub const MAP_W: f64 = 168.0;
pub const MAP_H: f64 = 112.0;
pub const MAP_PAD: f64 = 10.0;
pub const MAP_MARGIN: f32 = 14.0;

/// Where the minimap sits inside the view, in screen points.
pub fn minimap_rect(view_rect: EguiRect) -> EguiRect {
    EguiRect::from_min_size(
        pos2(
            view_rect.left() + MAP_MARGIN,
            view_rect.bottom() - MAP_MARGIN - MAP_H as f32,
        ),
        vec2(MAP_W as f32, MAP_H as f32),
    )
}

/// `minimap_rect` in a view of this size, measured from its top left corner.
pub fn minimap_box(view_w: f64, view_h: f64) -> Rect {
    let size = vec2(view_w as f32, view_h as f32);
    let rect = minimap_rect(EguiRect::from_min_size(pos2(0.0, 0.0), size));
    Rect {
        x: f64::from(rect.left()),
        y: f64::from(rect.top()),
        w: MAP_W,
        h: MAP_H,
    }
}

/// The world-to-minimap mapping of one frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MinimapMeta {
    pub min_x: f64,
    pub min_y: f64,
    pub map_scale: f64,
    pub offset_x: f64,
    pub offset_y: f64,
    pub v_left: f64,
    pub v_top: f64,
    pub v_right: f64,
    pub v_bottom: f64,
}

fn finite_or(value: f64, fallback: f64) -> f64 {
    if value.is_finite() { value } else { fallback }
}

pub fn minimap_meta(
    bounds: &Bounds,
    transform: Transform,
    view_w: f64,
    view_h: f64,
) -> MinimapMeta {
    let view_w = if view_w.is_finite() && view_w > 0.0 {
        view_w
    } else {
        800.0
    };
    let view_h = if view_h.is_finite() && view_h > 0.0 {
        view_h
    } else {
        600.0
    };
    let scale = finite_or(transform.scale, 1.0);
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let tx = finite_or(transform.x, 0.0);
    let ty = finite_or(transform.y, 0.0);
    let v_left = -tx / scale;
    let v_top = -ty / scale;
    let v_right = v_left + view_w / scale;
    let v_bottom = v_top + view_h / scale;

    let b_min_x = finite_or(bounds.min_x, 0.0);
    let b_min_y = finite_or(bounds.min_y, 0.0);
    let b_max_x = finite_or(bounds.max_x, 0.0);
    let b_max_y = finite_or(bounds.max_y, 0.0);

    let min_x = b_min_x.min(v_left) - 40.0;
    let min_y = b_min_y.min(v_top) - 40.0;
    let max_x = b_max_x.max(v_right) + 40.0;
    let max_y = b_max_y.max(v_bottom) + 40.0;
    let world_w = (max_x - min_x).max(1.0);
    let world_h = (max_y - min_y).max(1.0);
    let map_scale = ((MAP_W - MAP_PAD * 2.0) / world_w).min((MAP_H - MAP_PAD * 2.0) / world_h);
    let offset_x = (MAP_W - world_w * map_scale) / 2.0;
    let offset_y = (MAP_H - world_h * map_scale) / 2.0;
    MinimapMeta {
        min_x,
        min_y,
        map_scale,
        offset_x,
        offset_y,
        v_left,
        v_top,
        v_right,
        v_bottom,
    }
}

/// A world rect on the minimap in minimap-local units: `(x, y, width, height)`.
pub fn map_rect(meta: &MinimapMeta, rect: &Rect) -> (f64, f64, f64, f64) {
    let x = meta.offset_x + (rect.x - meta.min_x) * meta.map_scale;
    let y = meta.offset_y + (rect.y - meta.min_y) * meta.map_scale;
    let w = (rect.w * meta.map_scale).max(3.0);
    let h = (rect.h * meta.map_scale).max(2.0);
    (x, y, w, h)
}

/// The transform after clicking or dragging the minimap at minimap-local `(mx, my)`.
pub fn minimap_pan_transform(
    meta: &MinimapMeta,
    mx: f64,
    my: f64,
    view_w: f64,
    view_h: f64,
    scale: f64,
) -> Transform {
    let view_w = if view_w.is_finite() && view_w > 0.0 {
        view_w
    } else {
        800.0
    };
    let view_h = if view_h.is_finite() && view_h > 0.0 {
        view_h
    } else {
        600.0
    };
    let map_scale = if meta.map_scale.is_finite() && meta.map_scale > 0.0 {
        meta.map_scale
    } else {
        1.0
    };
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let world_x = (mx - meta.offset_x) / map_scale + meta.min_x;
    let world_y = (my - meta.offset_y) / map_scale + meta.min_y;
    Transform {
        x: view_w / 2.0 - world_x * safe_scale,
        y: view_h / 2.0 - world_y * safe_scale,
        scale: safe_scale,
    }
}

fn finite_egui_rect(rect: EguiRect) -> bool {
    rect.min.x.is_finite()
        && rect.min.y.is_finite()
        && rect.max.x.is_finite()
        && rect.max.y.is_finite()
}

/// How the small map looks.
pub struct MinimapStyle {
    pub ground: Color32,
    pub border: Color32,
    pub radius: u8,
    /// The fill and border of a card, and of one at work.
    pub card: (Color32, Color32),
    pub running: (Color32, Color32),
    /// The frame around what the canvas shows.
    pub view: Color32,
}

impl MinimapStyle {
    /// Today's look, like `.minimap` in `page/app.css`.
    pub fn today(palette: &Palette) -> Self {
        Self {
            ground: palette.surface,
            border: palette.border_strong,
            radius: 6,
            card: (palette.surface_active, palette.border_strong),
            running: (palette.accent_soft, palette.accent),
            view: palette.accent,
        }
    }
}

pub fn draw_minimap(
    painter: &Painter,
    rect: EguiRect,
    positions: &Positions,
    bounds: &Bounds,
    transform: Transform,
    view_w: f64,
    view_h: f64,
    style: &MinimapStyle,
    running_ids: &HashSet<String>,
) {
    if !rect.is_positive() || !finite_egui_rect(rect) {
        return;
    }
    if !rect.intersects(painter.clip_rect()) {
        return;
    }
    let radius = egui::CornerRadius::same(style.radius);
    painter.rect_filled(rect, radius, style.ground);
    let content = painter.with_clip_rect(rect.shrink(1.0));
    let meta = minimap_meta(bounds, transform, view_w, view_h);
    if meta.map_scale.is_finite() && meta.map_scale > 0.0 {
        let origin = rect.min;
        for (id, world_rect) in positions.iter() {
            let (mx, my, mw, mh) = map_rect(&meta, &world_rect);
            let node_rect = EguiRect::from_min_size(
                pos2(origin.x + mx as f32, origin.y + my as f32),
                vec2(mw as f32, mh as f32),
            );
            if !node_rect.is_positive() || !finite_egui_rect(node_rect) {
                continue;
            }
            let (fill, stroke_color) = if running_ids.contains(id) {
                style.running
            } else {
                style.card
            };
            content.rect(
                node_rect,
                2.0,
                fill,
                Stroke::new(1.0, stroke_color),
                StrokeKind::Middle,
            );
        }
        let vx = origin.x + (meta.offset_x + (meta.v_left - meta.min_x) * meta.map_scale) as f32;
        let vy = origin.y + (meta.offset_y + (meta.v_top - meta.min_y) * meta.map_scale) as f32;
        let vw = ((meta.v_right - meta.v_left) * meta.map_scale).max(6.0) as f32;
        let vh = ((meta.v_bottom - meta.v_top) * meta.map_scale).max(6.0) as f32;
        let viewport_rect = EguiRect::from_min_size(pos2(vx, vy), vec2(vw, vh));
        if finite_egui_rect(viewport_rect) {
            content.rect(
                viewport_rect,
                2.0,
                Color32::TRANSPARENT,
                Stroke::new(1.5, style.view),
                StrokeKind::Middle,
            );
        }
    }
    painter.rect_stroke(
        rect,
        radius,
        Stroke::new(1.0, style.border),
        StrokeKind::Inside,
    );
}
