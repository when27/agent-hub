//! Pure view, gesture and drag maths for the canvas. Nothing here touches `egui::Ui`.

use crate::layout::{
    Alignment, Bounds, FIT_MIN_SCALE, Point, Positions, Rect, Transform, clamp_scale,
    compute_alignment_guides, compute_fit_transform_with_min_scale, reveal_transform,
    zoom_at_point,
};

pub const DRAG_THRESHOLD_PX: f64 = 5.0;
pub const GRID_STEP: f64 = 20.0;
pub const GUIDE_HIDE_MS: f64 = 800.0;
pub const MIN_ZOOM_FACTOR: f64 = 0.85;
pub const MAX_ZOOM_FACTOR: f64 = 1.18;
pub const MIN_TEXT_SCALE: f64 = 0.4;
/// Matches `Math.exp(-deltaY * 0.002)` in `page/canvas.js`, in egui's content-movement direction.
pub const WHEEL_ZOOM_SPEED: f64 = 0.002;

/// `Math.round` of JavaScript, which differs from Rust for negative halves.
pub fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

pub fn hypot(dx: f64, dy: f64) -> f64 {
    (dx * dx + dy * dy).sqrt()
}

/// Whether pointer movement from `start` is at least the drag threshold.
pub fn threshold_reached(start: Point, pointer: Point) -> bool {
    hypot(pointer.x - start.x, pointer.y - start.y) >= DRAG_THRESHOLD_PX
}

/// The zoom factor of one wheel or pinch step, clamped the way the page clamps it.
pub fn clamped_zoom_factor(zoom_delta: f64) -> f64 {
    if !zoom_delta.is_finite() {
        return 1.0;
    }
    zoom_delta.clamp(MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR)
}

/// The page's factor for a Ctrl/Cmd wheel delta in pixels. Positive deltas move the content down,
/// which the page reports as a negative `deltaY`, so they zoom in.
pub fn wheel_zoom_factor(delta_y_pixels: f64) -> f64 {
    if !delta_y_pixels.is_finite() {
        return 1.0;
    }
    (delta_y_pixels * WHEEL_ZOOM_SPEED)
        .exp()
        .clamp(MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR)
}

/// Alignment guide threshold in world units: at least 4, and wider when zoomed out.
pub fn alignment_threshold(scale: f64) -> f64 {
    if !scale.is_finite() || scale <= 0.0 {
        return 4.0;
    }
    (7.0 / scale).max(4.0)
}

/// Alt and Shift both turn alignment snapping off; Shift snaps to the grid instead.
pub fn snap_enabled(alt: bool, shift: bool) -> bool {
    !alt && !shift
}

/// The draft rect while a node is dragged: JS rounding, optionally to the 20 px grid.
pub fn draft_drag_rect(
    origin: Rect,
    start: Point,
    pointer: Point,
    scale: f64,
    shift: bool,
) -> Rect {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let mut next_x = origin.x + (pointer.x - start.x) / scale;
    let mut next_y = origin.y + (pointer.y - start.y) / scale;
    if shift {
        next_x = js_round(next_x / GRID_STEP) * GRID_STEP;
        next_y = js_round(next_y / GRID_STEP) * GRID_STEP;
    } else {
        next_x = js_round(next_x);
        next_y = js_round(next_y);
    }
    Rect {
        x: next_x,
        y: next_y,
        w: origin.w,
        h: origin.h,
    }
}

/// The aligned position and guides of a dragged node.
pub fn dragged_alignment(
    node_id: &str,
    origin: Rect,
    start: Point,
    pointer: Point,
    scale: f64,
    shift: bool,
    alt: bool,
    positions: &Positions,
) -> Alignment {
    let draft = draft_drag_rect(origin, start, pointer, scale, shift);
    compute_alignment_guides(
        node_id,
        draft,
        positions,
        alignment_threshold(scale),
        snap_enabled(alt, shift),
    )
}

/// Arrow-key movement for the focused node: 10 world units, or 50 with Shift.
pub fn nudge_rect(rect: Rect, left: bool, right: bool, up: bool, down: bool, shift: bool) -> Rect {
    let step = if shift { 50.0 } else { 10.0 };
    let mut x = rect.x;
    let mut y = rect.y;
    if left {
        x -= step;
    }
    if right {
        x += step;
    }
    if up {
        y -= step;
    }
    if down {
        y += step;
    }
    Rect {
        x,
        y,
        w: rect.w,
        h: rect.h,
    }
}

/// Automatic fit/focus/center fit uses `FIT_MIN_SCALE` (0.04) so a large process lane fits whole;
/// manual zoom (`zoom_at_point` / `clamp_scale`) keeps its `MIN_SCALE` (0.25) bound.
pub fn fit_transform(bounds: &Bounds, view_w: f64, view_h: f64) -> Transform {
    compute_fit_transform_with_min_scale(bounds, view_w, view_h, FIT_MIN_SCALE)
}

pub fn reveal_for_rect(transform: Transform, rect: Rect, view_w: f64, view_h: f64) -> Transform {
    reveal_transform(transform, rect, view_w, view_h)
}

fn safe_view_size(value: f64, fallback: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        fallback
    }
}

/// Zoom around the centre of the view.
pub fn zoom_at_center(transform: Transform, factor: f64, view_w: f64, view_h: f64) -> Transform {
    if !factor.is_finite() || factor <= 0.0 {
        return transform;
    }
    let center = Point {
        x: safe_view_size(view_w, 800.0) / 2.0,
        y: safe_view_size(view_h, 600.0) / 2.0,
    };
    let next = clamp_scale(transform.scale * factor);
    zoom_at_point(transform, next, center)
}

/// Reset the zoom to 100% around the centre of the view.
pub fn reset_zoom_at_center(transform: Transform, view_w: f64, view_h: f64) -> Transform {
    let center = Point {
        x: safe_view_size(view_w, 800.0) / 2.0,
        y: safe_view_size(view_h, 600.0) / 2.0,
    };
    zoom_at_point(transform, 1.0, center)
}

/// Centre one node in the view without changing the zoom level (`focusNode`).
pub fn center_on_rect(transform: Transform, rect: Rect, view_w: f64, view_h: f64) -> Transform {
    let scale = if transform.scale.is_finite() && transform.scale > 0.0 {
        transform.scale
    } else {
        1.0
    };
    Transform {
        x: view_w / 2.0 - (rect.x + rect.w / 2.0) * scale,
        y: view_h / 2.0 - (rect.y + rect.h / 2.0) * scale,
        scale: transform.scale,
    }
}

/// `isBoundsOutsideViewport`: true once a tree pokes into the 16 px margin.
pub fn is_bounds_outside_viewport(
    bounds: &Bounds,
    transform: Transform,
    view_w: f64,
    view_h: f64,
) -> bool {
    if !(view_w.is_finite() && view_h.is_finite() && view_w > 0.0 && view_h > 0.0) {
        return false;
    }
    let safe_scale = if transform.scale.is_finite() && transform.scale > 0.0 {
        transform.scale
    } else {
        1.0
    };
    let x = if transform.x.is_finite() {
        transform.x
    } else {
        0.0
    };
    let y = if transform.y.is_finite() {
        transform.y
    } else {
        0.0
    };
    let margin = 16.0 / safe_scale;
    let left = -x / safe_scale;
    let top = -y / safe_scale;
    let right = left + view_w / safe_scale;
    let bottom = top + view_h / safe_scale;
    bounds.min_x < left + margin
        || bounds.min_y < top + margin
        || bounds.max_x > right - margin
        || bounds.max_y > bottom - margin
}

/// Whether the canvas should fit the trees again while following.
pub fn should_fit(
    has_nodes: bool,
    following: bool,
    selected: bool,
    node_dragging: bool,
    nodes_changed: bool,
    outside: bool,
    view_changed: bool,
) -> bool {
    has_nodes
        && following
        && !selected
        && !node_dragging
        && (nodes_changed || outside || view_changed)
}

#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    Fit,
    AutoArrange,
    ZoomBy(f64),
    ResetZoom,
    CenterOnTree(String),
    CenterOnNode(String),
    FocusProcessLane,
}

/// View state that outlives a frame, without any egui type.
pub struct ViewState {
    pub(super) transform: Transform,
    pub(super) following: bool,
    pub(super) view_w: f64,
    pub(super) view_h: f64,
    /// How much of the top of the view the filter bar covers.
    pub(super) covered_top: f64,
    pub(super) last_selected: Option<String>,
    last_view_w: f64,
    last_view_h: f64,
}

impl Default for ViewState {
    fn default() -> Self {
        Self {
            transform: Transform::default(),
            following: true,
            view_w: 0.0,
            view_h: 0.0,
            covered_top: 0.0,
            last_selected: None,
            last_view_w: -1.0,
            last_view_h: -1.0,
        }
    }
}

impl ViewState {
    pub fn is_valid(&self) -> bool {
        self.view_w.is_finite() && self.view_h.is_finite() && self.view_w > 0.0 && self.view_h > 0.0
    }

    /// Store the view size and report whether it changed since the last frame.
    pub fn set_size(&mut self, width: f64, height: f64) -> bool {
        let width = if width.is_finite() && width > 0.0 {
            width
        } else {
            0.0
        };
        let height = if height.is_finite() && height > 0.0 {
            height
        } else {
            0.0
        };
        let changed = width != self.last_view_w || height != self.last_view_h;
        self.view_w = width;
        self.view_h = height;
        self.last_view_w = width;
        self.last_view_h = height;
        changed
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PanButton {
    Primary,
    Middle,
}

/// The pointer gesture in progress, if any.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Gesture {
    #[default]
    None,
    Pan {
        button: PanButton,
        start: Point,
        origin: Transform,
        moved: bool,
    },
    Node {
        node_id: String,
        start: Point,
        origin: Rect,
        moved: bool,
        /// Last pointer position already applied, so a still pointer never moves the node.
        last: Point,
    },
    Collapse {
        node_id: String,
    },
    Minimap {
        /// Last pointer position already applied to the view, so a still pointer does not pan.
        last: Point,
    },
}

/// Plain per-frame pointer and modifier values, taken from egui in `mod.rs`.
#[derive(Debug, Clone, Copy, Default)]
pub struct PointerFrame {
    pub pos: Option<Point>,
    pub press_origin: Option<Point>,
    pub primary_pressed: bool,
    pub primary_released: bool,
    pub primary_down: bool,
    pub middle_pressed: bool,
    pub middle_released: bool,
    pub middle_down: bool,
    pub shift: bool,
    pub alt: bool,
    pub time_ms: f64,
}

/// Pan movement from a drag start, keeping the current zoom.
pub fn pan_transform(origin: Transform, start: Point, pointer: Point, scale: f64) -> Transform {
    Transform {
        x: origin.x + (pointer.x - start.x),
        y: origin.y + (pointer.y - start.y),
        scale,
    }
}

/// Grid tile size and offset in screen pixels.
pub fn grid_layout(transform: Transform) -> (f64, f64, f64) {
    let scale = if transform.scale.is_finite() && transform.scale > 0.0 {
        transform.scale
    } else {
        1.0
    };
    let step = (GRID_STEP * scale).max(8.0);
    let x = if transform.x.is_finite() {
        transform.x
    } else {
        0.0
    };
    let y = if transform.y.is_finite() {
        transform.y
    } else {
        0.0
    };
    let px = js_round(x);
    let py = js_round(y);
    let offset_x = ((px % step) + step) % step;
    let offset_y = ((py % step) + step) % step;
    (step, offset_x, offset_y)
}
