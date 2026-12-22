//! Tree layout, edge routing, alignment guides and zoom maths: a port of `page/layout.js`.
//!
//! Pure functions without any egui type, so they run in plain unit tests. All numbers are `f64`, as in
//! JavaScript, because `rust/fixtures/layout.json` is compared exactly.

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

pub const NODE_W: f64 = 248.0;
pub const NODE_H: f64 = 148.0;
pub const COL_GAP: f64 = 32.0;
pub const ROW_GAP: f64 = 64.0;
pub const TREE_GAP: f64 = 84.0;
pub const PADDING: f64 = 48.0;
pub const MIN_SCALE: f64 = 0.25;
/// Lower bound used by automatic fit/focus so a large wrapped process lane can be shown whole.
pub const FIT_MIN_SCALE: f64 = 0.04;
pub const MAX_SCALE: f64 = 2.0;
pub const PROCESS_LANE: &str = "processes";
pub const PROCESS_LANE_DEFAULT_WIDTH: f64 = NODE_W * 4.0 + COL_GAP * 3.0;
pub const PROCESS_LANE_MAX_WIDTH: f64 = NODE_W * 6.0 + COL_GAP * 5.0;
pub const PROCESS_LANE_STATE_W: f64 = NODE_W * 2.0 + COL_GAP;
pub const PROCESS_LANE_STATE_H: f64 = 96.0;

const CORNER_R: f64 = 8.0;
const BAR_OFFSET: f64 = 28.0;
const BAR_DROP: f64 = ROW_GAP - BAR_OFFSET;
const ROUTE_CLEAR: f64 = COL_GAP / 2.0;
const ROW_MAX: usize = 6;
const GUIDE_SPAN_PAD: f64 = 16.0;
const GUIDE_MATCH_EPS: f64 = 0.5;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Size {
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// What the layout needs to know about a node. `T` in `LayoutTree` may carry more.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutNode {
    pub id: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub running: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutTree {
    pub root_id: String,
    pub nodes: Vec<LayoutNode>,
}

/// Layout input for the flat AI process lane (`lane: "processes"`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutLane {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub refreshing: bool,
    #[serde(default)]
    pub nodes: Vec<LayoutNode>,
}

/// Metadata of the laid-out process lane (`lanes.processes` in `page/layout.js`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaneLayout {
    pub key: String,
    pub lane: String,
    pub state: String,
    pub refreshing: bool,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub rows: usize,
    pub count: usize,
    pub empty: bool,
}

/// Result of `layoutProcessLane`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProcessLaneLayout {
    pub positions: Positions,
    pub rows: Vec<Vec<String>>,
    pub row_count: usize,
    pub bounds: Bounds,
}

/// Node boxes by id. `order` is the order the JavaScript `Map` has: obstacles are tried in that order.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Positions {
    order: Vec<String>,
    rects: HashMap<String, Rect>,
}

impl Positions {
    /// Replacing an existing node keeps its place in the order.
    pub fn insert(&mut self, id: impl Into<String>, rect: Rect) {
        let id = id.into();
        if self.rects.insert(id.clone(), rect).is_none() {
            self.order.push(id);
        }
    }

    pub fn get(&self, id: &str) -> Option<Rect> {
        self.rects.get(id).copied()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, Rect)> {
        self.order
            .iter()
            .filter_map(move |id| self.rects.get(id).map(|rect| (id.as_str(), *rect)))
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EdgeKind {
    Branch,
    Free,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Edge {
    pub parent_id: String,
    pub child_id: String,
    /// The corners of the route, from the parent to the child, before rounding.
    pub points: Vec<Point>,
    pub running: bool,
    pub kind: EdgeKind,
}

impl Edge {
    /// The `d` attribute of the JavaScript edge. Tests compare it with the fixtures.
    pub fn svg_path(&self) -> String {
        rounded_orth_path(&self.points, CORNER_R)
    }

    /// The `arrow` attribute of the JavaScript edge.
    pub fn svg_arrow(&self) -> String {
        arrow_svg(&self.points)
    }
}

/// One piece of a route with rounded corners, ready to draw. Coordinates are not rounded to 0.1 here.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PathSegment {
    Line {
        from: Point,
        to: Point,
    },
    Corner {
        from: Point,
        control: Point,
        to: Point,
    },
}

/// `roundedOrthPath` as segments. Use radius 8 for edges.
pub fn rounded_segments(points: &[Point], radius: f64) -> Vec<PathSegment> {
    let clean = clean_path_points(points);
    let mut segments = Vec::new();
    let first = match clean.first() {
        Some(point) => *point,
        None => return segments,
    };
    if clean.len() < 2 {
        return segments;
    }
    let last = match clean.last() {
        Some(point) => *point,
        None => first,
    };
    if clean.len() == 2 {
        segments.push(PathSegment::Line {
            from: first,
            to: last,
        });
        return segments;
    }
    let mut current = first;
    for window in clean.windows(3) {
        if let [prev, curr, next] = window {
            let prev = *prev;
            let curr = *curr;
            let next = *next;
            let d1 = (curr.x - prev.x).hypot(curr.y - prev.y);
            let d2 = (next.x - curr.x).hypot(next.y - curr.y);
            let rad = js_min(js_min(radius, d1 / 2.0), d2 / 2.0);
            if rad < 0.5 {
                segments.push(PathSegment::Line {
                    from: current,
                    to: curr,
                });
                current = curr;
                continue;
            }
            let p1x = curr.x - ((curr.x - prev.x) / d1) * rad;
            let p1y = curr.y - ((curr.y - prev.y) / d1) * rad;
            let p2x = curr.x + ((next.x - curr.x) / d2) * rad;
            let p2y = curr.y + ((next.y - curr.y) / d2) * rad;
            let p1 = Point { x: p1x, y: p1y };
            let p2 = Point { x: p2x, y: p2y };
            segments.push(PathSegment::Line {
                from: current,
                to: p1,
            });
            segments.push(PathSegment::Corner {
                from: p1,
                control: curr,
                to: p2,
            });
            current = p2;
        }
    }
    segments.push(PathSegment::Line {
        from: current,
        to: last,
    });
    segments
}

/// `arrowFromPoints`: the two outer points and the tip, as `[side, tip, side]`.
pub fn arrow_points(points: &[Point]) -> Option<[Point; 3]> {
    if points.len() < 2 {
        return None;
    }
    let end = *points.last()?;
    let prev = *points.get(points.len() - 2)?;
    let dx = end.x - prev.x;
    let dy = end.y - prev.y;
    let raw_len = dx.hypot(dy);
    let len = if raw_len == 0.0 || raw_len.is_nan() {
        1.0
    } else {
        raw_len
    };
    let ux = dx / len;
    let uy = dy / len;
    let size = 6.0;
    let half = 4.0;
    let bx = end.x - ux * size;
    let by = end.y - uy * size;
    let px = -uy * half;
    let py = ux * half;
    Some([
        Point {
            x: bx + px,
            y: by + py,
        },
        Point { x: end.x, y: end.y },
        Point {
            x: bx - px,
            y: by - py,
        },
    ])
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Layout {
    pub positions: Positions,
    pub edges: Vec<Edge>,
    pub bounds: Bounds,
    /// Root id to the x of its centre; pass it to the next call.
    pub anchors: HashMap<String, f64>,
    /// Laid-out synthetic lanes keyed by lane id (`processes`).
    pub lanes: HashMap<String, LaneLayout>,
    /// Bounds of the session nodes only, before the process lane is placed.
    pub session_bounds: Bounds,
}

pub fn segment_intersects_rect(p1: Point, p2: Point, rect: Rect, margin: f64) -> bool {
    let left = rect.x + margin;
    let right = rect.x + rect.w - margin;
    let top = rect.y + margin;
    let bottom = rect.y + rect.h - margin;
    if left >= right || top >= bottom {
        return false;
    }

    let min_x = js_min(p1.x, p2.x);
    let max_x = js_max(p1.x, p2.x);
    let min_y = js_min(p1.y, p2.y);
    let max_y = js_max(p1.y, p2.y);

    if (p1.y - p2.y).abs() < 0.1 {
        return p1.y > top && p1.y < bottom && max_x > left && min_x < right;
    }
    if (p1.x - p2.x).abs() < 0.1 {
        return p1.x > left && p1.x < right && max_y > top && min_y < bottom;
    }
    max_x > left && min_x < right && max_y > top && min_y < bottom
}

pub fn compute_edges(trees: &[LayoutTree], positions: &Positions) -> Vec<Edge> {
    let mut edges = Vec::new();
    let obstacles: Vec<(&str, Rect)> = positions.iter().collect();
    for tree in trees {
        let maps = build_children_map(&tree.nodes);
        for parent_id in &maps.order {
            let parent_rect = match positions.get(parent_id) {
                Some(rect) => rect,
                None => continue,
            };
            let child_ids = match maps.children.get(parent_id) {
                Some(ids) => ids,
                None => continue,
            };
            for child_id in child_ids {
                let child_rect = match positions.get(child_id) {
                    Some(rect) => rect,
                    None => continue,
                };
                let is_below = child_rect.y >= parent_rect.y + parent_rect.h + 16.0;
                let points = if is_below {
                    route_down(parent_rect, child_rect, &obstacles, parent_id, child_id)
                } else {
                    route_free_edge(parent_rect, child_rect, &obstacles, parent_id, child_id)
                };
                let running = maps.by_id.get(child_id).copied().unwrap_or(false);
                edges.push(Edge {
                    parent_id: parent_id.clone(),
                    child_id: child_id.clone(),
                    points,
                    running,
                    kind: if is_below {
                        EdgeKind::Branch
                    } else {
                        EdgeKind::Free
                    },
                });
            }
        }
    }
    edges
}

pub fn compute_bounds(positions: &Positions) -> Bounds {
    if positions.is_empty() {
        return Bounds::default();
    }
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for (_, rect) in positions.iter() {
        if rect.x < min_x {
            min_x = rect.x;
        }
        if rect.y < min_y {
            min_y = rect.y;
        }
        if rect.x + rect.w > max_x {
            max_x = rect.x + rect.w;
        }
        if rect.y + rect.h > max_y {
            max_y = rect.y + rect.h;
        }
    }
    Bounds {
        x: min_x,
        y: min_y,
        w: js_max(0.0, max_x - min_x),
        h: js_max(0.0, max_y - min_y),
        min_x,
        min_y,
        max_x,
        max_y,
    }
}

/// `splitRows`, as the length of each row.
pub fn split_rows(count: usize) -> Vec<usize> {
    if count == 0 {
        return Vec::new();
    }
    if count <= ROW_MAX {
        return vec![count];
    }
    let total = count as f64;
    let per_row = js_max(ROW_MAX as f64, js_round(total.sqrt()));
    let row_count = (total / per_row).ceil();
    let even = 2.0 * ((total / row_count / 2.0).ceil());
    let mut rows = Vec::new();
    let mut at = 0.0;
    while at < total {
        let row_len = js_min(even, total - at);
        rows.push(row_len as usize);
        at += even;
    }
    rows
}

fn layout_size(sizes: Option<&HashMap<String, Size>>, id: &str) -> Size {
    let size = sizes.and_then(|map| map.get(id)).copied();
    let w = match size {
        Some(size) if size.w.is_finite() && size.w > 0.0 => size.w,
        _ => NODE_W,
    };
    let h = match size {
        Some(size) if size.h.is_finite() && size.h > 0.0 => size.h,
        _ => NODE_H,
    };
    Size { w, h }
}

/// `layoutProcessLane`: wrap flat process cards into rows under the session trees.
/// Manually placed cards stay pinned at their position; an empty lane returns the state-card rect.
pub fn layout_process_lane(
    nodes: &[LayoutNode],
    x: f64,
    y: f64,
    max_width: f64,
    placed: Option<&HashMap<String, Point>>,
    sizes: Option<&HashMap<String, Size>>,
) -> ProcessLaneLayout {
    let base_x = if x.is_finite() { x } else { PADDING };
    let base_y = if y.is_finite() { y } else { PADDING };
    let limit = if max_width.is_finite() && max_width > 0.0 {
        max_width
    } else {
        PROCESS_LANE_DEFAULT_WIDTH
    };
    let mut positions = Positions::default();
    let mut valid: Vec<&str> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for node in nodes {
        let id = node.id.as_str();
        if id.is_empty() || !seen.insert(id) {
            continue;
        }
        valid.push(id);
    }
    if valid.is_empty() {
        let w = js_min(limit, PROCESS_LANE_STATE_W);
        let h = PROCESS_LANE_STATE_H;
        return ProcessLaneLayout {
            positions,
            rows: Vec::new(),
            row_count: 0,
            bounds: Bounds {
                x: base_x,
                y: base_y,
                w,
                h,
                min_x: base_x,
                min_y: base_y,
                max_x: base_x + w,
                max_y: base_y + h,
            },
        };
    }

    let mut wrapped: Vec<Vec<(String, Size)>> = Vec::new();
    let mut current: Vec<(String, Size)> = Vec::new();
    let mut current_width = 0.0f64;
    for id in valid {
        let own = layout_size(sizes, id);
        if !current.is_empty() && current_width + COL_GAP + own.w > limit {
            wrapped.push(std::mem::take(&mut current));
            current_width = 0.0;
        }
        current.push((id.to_owned(), own));
        current_width += if current.len() > 1 { COL_GAP } else { 0.0 } + own.w;
    }
    if !current.is_empty() {
        wrapped.push(current);
    }

    let mut rows: Vec<Vec<String>> = Vec::with_capacity(wrapped.len());
    let mut row_top = base_y;
    let mut max_right = base_x;
    for items in &wrapped {
        let mut col_x = base_x;
        let mut row_height = 0.0f64;
        let mut row_ids: Vec<String> = Vec::with_capacity(items.len());
        for (id, own) in items {
            let user_pos = placed.and_then(|map| map.get(id)).copied();
            let is_placed =
                user_pos.is_some_and(|point| point.x.is_finite() && point.y.is_finite());
            let (px, py) = match user_pos {
                Some(point) if is_placed => (point.x, point.y),
                _ => (js_round(col_x), js_round(row_top)),
            };
            positions.insert(
                id.clone(),
                Rect {
                    x: px,
                    y: py,
                    w: own.w,
                    h: own.h,
                },
            );
            row_ids.push(id.clone());
            col_x += own.w + COL_GAP;
            if own.h > row_height {
                row_height = own.h;
            }
        }
        max_right = js_max(max_right, col_x - COL_GAP);
        rows.push(row_ids);
        row_top += row_height + ROW_GAP;
    }
    let w = js_max(0.0, max_right - base_x);
    let h = js_max(0.0, row_top - ROW_GAP - base_y);
    ProcessLaneLayout {
        positions,
        rows,
        row_count: wrapped.len(),
        bounds: Bounds {
            x: base_x,
            y: base_y,
            w,
            h,
            min_x: base_x,
            min_y: base_y,
            max_x: base_x + w,
            max_y: base_y + h,
        },
    }
}

/// Layout multiple trees side by side, keeping user-placed nodes where the user put them.
/// `anchors` (root id to the x of its centre, from the last layout) keeps every architect in place
/// while its tree grows; a tree only moves right when its neighbour needs the room.
pub fn compute_layout(
    trees: &[LayoutTree],
    placed: &HashMap<String, Point>,
    sizes: &HashMap<String, Size>,
    anchors: &HashMap<String, f64>,
) -> Layout {
    compute_layout_with_lane(trees, None, placed, sizes, anchors, None)
}

/// `computeLayout` with the optional dedicated process lane. Session-tree geometry, edges and
/// anchors are computed exactly as without a lane; the lane starts below the session bounds.
pub fn compute_layout_with_lane(
    trees: &[LayoutTree],
    lane: Option<&LayoutLane>,
    placed: &HashMap<String, Point>,
    sizes: &HashMap<String, Size>,
    anchors: &HashMap<String, f64>,
    lane_width: Option<f64>,
) -> Layout {
    let mut positions = Positions::default();
    let mut next_anchors: HashMap<String, f64> = HashMap::new();
    let mut cursor_x: Option<f64> = None;

    for tree in trees {
        let nodes = &tree.nodes;
        if nodes.is_empty() {
            continue;
        }
        let maps = build_children_map(nodes);

        let mut roots: Vec<String> = Vec::new();
        if !tree.root_id.is_empty() && maps.by_id.contains_key(&tree.root_id) {
            roots.push(tree.root_id.clone());
        }
        for node in nodes {
            if node.id == tree.root_id {
                continue;
            }
            let is_root = match node.parent_id.as_deref() {
                Some(parent_id) if !parent_id.is_empty() => {
                    !maps.by_id.contains_key(parent_id) || parent_id == node.id.as_str()
                }
                _ => true,
            };
            if is_root {
                roots.push(node.id.clone());
            }
        }

        let mut spaces: HashMap<String, Space> = HashMap::new();
        let mut visiting: HashSet<String> = HashSet::new();
        let mut assigned: HashSet<String> = HashSet::new();

        for id in &roots {
            place_node(
                id,
                &maps.children,
                sizes,
                placed,
                anchors,
                &mut spaces,
                &mut visiting,
                &mut assigned,
                &mut positions,
                &mut next_anchors,
                &mut cursor_x,
            );
        }
        for node in nodes {
            if !assigned.contains(&node.id) {
                place_node(
                    &node.id,
                    &maps.children,
                    sizes,
                    placed,
                    anchors,
                    &mut spaces,
                    &mut visiting,
                    &mut assigned,
                    &mut positions,
                    &mut next_anchors,
                    &mut cursor_x,
                );
            }
        }

        let cursor = cursor_x.unwrap_or(0.0);
        cursor_x = Some(cursor + (TREE_GAP - COL_GAP));
    }

    let session_bounds = compute_bounds(&positions);
    let has_session_nodes = !positions.is_empty();
    let mut lanes: HashMap<String, LaneLayout> = HashMap::new();
    if let Some(lane) = lane {
        let lane_top = if has_session_nodes {
            session_bounds.max_y + TREE_GAP
        } else {
            PADDING
        };
        let lane_left = if has_session_nodes {
            session_bounds.min_x
        } else {
            PADDING
        };
        let requested_lane_width = match lane_width {
            Some(width) if width.is_finite() && width > 0.0 => width,
            _ => PROCESS_LANE_DEFAULT_WIDTH,
        };
        let lane_max_width = js_min(requested_lane_width, PROCESS_LANE_MAX_WIDTH);
        let laid = layout_process_lane(
            &lane.nodes,
            lane_left,
            lane_top,
            lane_max_width,
            Some(placed),
            Some(sizes),
        );
        for (id, rect) in laid.positions.iter() {
            positions.insert(id.to_owned(), rect);
        }
        let empty = laid.positions.is_empty();
        let state = if !lane.state.is_empty() {
            lane.state.clone()
        } else if empty {
            "empty".to_owned()
        } else {
            "ready".to_owned()
        };
        let key = if !lane.key.is_empty() {
            lane.key.clone()
        } else {
            "lane:processes".to_owned()
        };
        lanes.insert(
            PROCESS_LANE.to_owned(),
            LaneLayout {
                key,
                lane: PROCESS_LANE.to_owned(),
                state,
                refreshing: lane.refreshing,
                x: laid.bounds.x,
                y: laid.bounds.y,
                w: laid.bounds.w,
                h: laid.bounds.h,
                rows: laid.row_count,
                count: laid.positions.len(),
                empty,
            },
        );
    }

    let edges = compute_edges(trees, &positions);
    let bounds = compute_bounds(&positions);
    Layout {
        positions,
        edges,
        bounds,
        anchors: next_anchors,
        lanes,
        session_bounds,
    }
}

/// World to screen: `screen = world * scale + (x, y)`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Transform {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            scale: 1.0,
        }
    }
}

pub fn clamp_scale(scale: f64) -> f64 {
    if !scale.is_finite() {
        return 1.0;
    }
    js_min(MAX_SCALE, js_max(MIN_SCALE, scale))
}

/// `computeFitTransform` with its default padding of 48, largest scale of 1 and `minScale`
/// option. Manual zoom keeps using `clamp_scale` (`MIN_SCALE`), not this lower bound.
pub fn compute_fit_transform_with_min_scale(
    bounds: &Bounds,
    view_w: f64,
    view_h: f64,
    min_scale: f64,
) -> Transform {
    let safe_w = js_max(1.0, if view_w.is_finite() { view_w } else { 800.0 });
    let safe_h = js_max(1.0, if view_h.is_finite() { view_h } else { 600.0 });
    if bounds.w <= 0.0 || bounds.h <= 0.0 {
        return Transform {
            x: js_round(safe_w / 2.0),
            y: js_round(safe_h / 2.0),
            scale: 1.0,
        };
    }
    let padding = 48.0;
    let max_scale = 1.0;
    let avail_w = js_max(1.0, safe_w - padding * 2.0);
    let avail_h = js_max(1.0, safe_h - padding * 2.0);
    let raw_scale = js_min(js_min(avail_w / bounds.w, avail_h / bounds.h), max_scale);
    let lower = if min_scale.is_finite() {
        js_min(MAX_SCALE, js_max(0.02, min_scale))
    } else {
        MIN_SCALE
    };
    let upper = js_min(MAX_SCALE, js_max(lower, max_scale));
    let scale = js_min(upper, js_max(lower, raw_scale));
    let x = (safe_w - bounds.w * scale) / 2.0 - bounds.x * scale;
    let y = (safe_h - bounds.h * scale) / 2.0 - bounds.y * scale;
    Transform { x, y, scale }
}

/// `computeFitTransform` with its default padding of 48, largest scale of 1 and default
/// `minScale = MIN_SCALE`.
pub fn compute_fit_transform(bounds: &Bounds, view_w: f64, view_h: f64) -> Transform {
    compute_fit_transform_with_min_scale(bounds, view_w, view_h, MIN_SCALE)
}

/// `revealTransform` with its default margin of 24.
pub fn reveal_transform(transform: Transform, rect: Rect, view_w: f64, view_h: f64) -> Transform {
    let margin = 24.0;
    let shift = |mut start: f64, size: f64, view: f64| -> f64 {
        if start + size > view - margin {
            start = view - margin - size;
        }
        js_max(start, margin)
    };
    let left = rect.x * transform.scale + transform.x;
    let top = rect.y * transform.scale + transform.y;
    Transform {
        x: transform.x + shift(left, rect.w * transform.scale, view_w) - left,
        y: transform.y + shift(top, rect.h * transform.scale, view_h) - top,
        scale: transform.scale,
    }
}

pub fn zoom_at_point(transform: Transform, next_scale: f64, point: Point) -> Transform {
    let scale = clamp_scale(next_scale);
    let old_scale = clamp_scale(transform.scale);
    let old_x = if transform.x.is_finite() {
        transform.x
    } else {
        0.0
    };
    let old_y = if transform.y.is_finite() {
        transform.y
    } else {
        0.0
    };
    let world_x = (point.x - old_x) / old_scale;
    let world_y = (point.y - old_y) / old_scale;
    Transform {
        x: point.x - world_x * scale,
        y: point.y - world_y * scale,
        scale,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GuideOrientation {
    X,
    Y,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GuideKind {
    Edge,
    Center,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Guide {
    pub orientation: GuideOrientation,
    pub pos: f64,
    pub kind: GuideKind,
    pub start: f64,
    pub end: f64,
    pub marks: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alignment {
    pub x: f64,
    pub y: f64,
    pub snapped_x: bool,
    pub snapped_y: bool,
    pub guides: Vec<Guide>,
}

/// `computeAlignmentGuides` for moving `moving_id` to `draft`.
pub fn compute_alignment_guides(
    moving_id: &str,
    draft: Rect,
    positions: &Positions,
    threshold: f64,
    snap: bool,
) -> Alignment {
    let fallback_x = if draft.x.is_finite() { draft.x } else { 0.0 };
    let fallback_y = if draft.y.is_finite() { draft.y } else { 0.0 };
    if !draft.x.is_finite() || !draft.y.is_finite() {
        return empty_alignment(fallback_x, fallback_y);
    }
    if !draft.w.is_finite() || !draft.h.is_finite() {
        return empty_alignment(fallback_x, fallback_y);
    }
    let others = collect_other_rects(moving_id, positions);
    if others.is_empty() {
        return empty_alignment(fallback_x, fallback_y);
    }

    let limit = if threshold.is_finite() {
        js_max(0.0, threshold)
    } else {
        6.0
    };
    let should_snap = snap;
    let rect = draft;
    let best_x = pick_best_candidates(&others, rect, true, limit);
    let best_y = pick_best_candidates(&others, rect, false, limit);
    let next_x = if should_snap {
        match best_x {
            Some(candidate) => js_round(rect.x + candidate.delta),
            None => rect.x,
        }
    } else {
        rect.x
    };
    let next_y = if should_snap {
        match best_y {
            Some(candidate) => js_round(rect.y + candidate.delta),
            None => rect.y,
        }
    } else {
        rect.y
    };
    let final_rect = Rect {
        x: next_x,
        y: next_y,
        w: rect.w,
        h: rect.h,
    };
    let match_eps = if should_snap { GUIDE_MATCH_EPS } else { limit };
    let mut guides = build_alignment_guides(GuideOrientation::X, final_rect, &others, match_eps);
    guides.extend(build_alignment_guides(
        GuideOrientation::Y,
        final_rect,
        &others,
        match_eps,
    ));
    Alignment {
        x: next_x,
        y: next_y,
        snapped_x: should_snap && best_x.is_some(),
        snapped_y: should_snap && best_y.is_some(),
        guides,
    }
}

/// JavaScript rounds halves towards positive infinity, unlike Rust's `f64::round`.
fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// `Math.min`, including NaN propagation and signed-zero handling.
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else if b < a {
        b
    } else if a == 0.0 && (a.is_sign_negative() || b.is_sign_negative()) {
        -0.0
    } else {
        a
    }
}

/// `Math.max`, including NaN propagation and signed-zero handling.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b {
        a
    } else if b > a {
        b
    } else if a == 0.0 {
        if a.is_sign_negative() && b.is_sign_negative() {
            -0.0
        } else {
            0.0
        }
    } else {
        a
    }
}

fn same_value_zero(a: f64, b: f64) -> bool {
    a == b || (a.is_nan() && b.is_nan())
}

/// Formats a number the way JavaScript's string interpolation does for rounded SVG values.
fn format_svg_number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value == f64::INFINITY {
        return "Infinity".to_string();
    }
    if value == f64::NEG_INFINITY {
        return "-Infinity".to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    if value.abs() >= 1e21 {
        let text = format!("{:e}", value);
        if let Some((mantissa, exponent)) = text.split_once('e') {
            if exponent.starts_with('-') {
                return format!("{mantissa}e{exponent}");
            }
            return format!("{mantissa}e+{exponent}");
        }
        return text;
    }
    format!("{}", value)
}

fn r(value: f64) -> f64 {
    js_round(value * 10.0) / 10.0
}

fn fmt_r(value: f64) -> String {
    format_svg_number(r(value))
}

/// Drops non-finite points, consecutive duplicates and collinear middle points, as `roundedOrthPath` does.
fn clean_path_points(points: &[Point]) -> Vec<Point> {
    let mut pts: Vec<Point> = Vec::new();
    for point in points {
        if !point.x.is_finite() || !point.y.is_finite() {
            continue;
        }
        if let Some(prev) = pts.last()
            && (prev.x - point.x).abs() < 0.1
            && (prev.y - point.y).abs() < 0.1
        {
            continue;
        }
        pts.push(Point {
            x: point.x,
            y: point.y,
        });
    }
    if pts.len() <= 2 {
        return pts;
    }
    let mut clean: Vec<Point> = Vec::with_capacity(pts.len());
    if let Some(first) = pts.first() {
        clean.push(*first);
    }
    for index in 1..pts.len().saturating_sub(1) {
        let a = match clean.last() {
            Some(point) => *point,
            None => continue,
        };
        let b = match pts.get(index) {
            Some(point) => *point,
            None => continue,
        };
        let c = match pts.get(index + 1) {
            Some(point) => *point,
            None => continue,
        };
        let same_x = (a.x - b.x).abs() < 0.1 && (b.x - c.x).abs() < 0.1;
        let same_y = (a.y - b.y).abs() < 0.1 && (b.y - c.y).abs() < 0.1;
        if !same_x && !same_y {
            clean.push(b);
        }
    }
    if let Some(last) = pts.last() {
        clean.push(*last);
    }
    clean
}

fn rounded_orth_path(points: &[Point], radius: f64) -> String {
    let clean = clean_path_points(points);
    if clean.is_empty() {
        return String::new();
    }
    let first = match clean.first() {
        Some(point) => *point,
        None => return String::new(),
    };
    if clean.len() == 1 {
        return format!("M {} {}", fmt_r(first.x), fmt_r(first.y));
    }
    let last = match clean.last() {
        Some(point) => *point,
        None => first,
    };
    if clean.len() == 2 {
        return format!(
            "M {} {} L {} {}",
            fmt_r(first.x),
            fmt_r(first.y),
            fmt_r(last.x),
            fmt_r(last.y)
        );
    }

    let mut d = format!("M {} {}", fmt_r(first.x), fmt_r(first.y));
    for window in clean.windows(3) {
        if let [prev, curr, next] = window {
            let prev = *prev;
            let curr = *curr;
            let next = *next;
            let d1 = (curr.x - prev.x).hypot(curr.y - prev.y);
            let d2 = (next.x - curr.x).hypot(next.y - curr.y);
            let rad = js_min(js_min(radius, d1 / 2.0), d2 / 2.0);
            if rad < 0.5 {
                d.push_str(&format!(" L {} {}", fmt_r(curr.x), fmt_r(curr.y)));
                continue;
            }
            let p1x = curr.x - ((curr.x - prev.x) / d1) * rad;
            let p1y = curr.y - ((curr.y - prev.y) / d1) * rad;
            let p2x = curr.x + ((next.x - curr.x) / d2) * rad;
            let p2y = curr.y + ((next.y - curr.y) / d2) * rad;
            d.push_str(&format!(
                " L {} {} Q {} {} {} {}",
                fmt_r(p1x),
                fmt_r(p1y),
                fmt_r(curr.x),
                fmt_r(curr.y),
                fmt_r(p2x),
                fmt_r(p2y)
            ));
        }
    }
    d.push_str(&format!(" L {} {}", fmt_r(last.x), fmt_r(last.y)));
    d
}

fn arrow_svg(points: &[Point]) -> String {
    match arrow_points(points) {
        Some([side_a, tip, side_b]) => format!(
            "M {} {} L {} {} L {} {}",
            fmt_r(side_a.x),
            fmt_r(side_a.y),
            fmt_r(tip.x),
            fmt_r(tip.y),
            fmt_r(side_b.x),
            fmt_r(side_b.y)
        ),
        None => String::new(),
    }
}

fn get_size(sizes: &HashMap<String, Size>, id: &str) -> Size {
    match sizes.get(id) {
        Some(size) => Size {
            w: if size.w.is_finite() && size.w > 0.0 {
                size.w
            } else {
                NODE_W
            },
            h: if size.h.is_finite() && size.h > 0.0 {
                size.h
            } else {
                NODE_H
            },
        },
        None => Size {
            w: NODE_W,
            h: NODE_H,
        },
    }
}

struct ChildrenMap {
    /// Last node seen with each id, kept for its `running` flag as the JavaScript `byId` Map does.
    by_id: HashMap<String, bool>,
    order: Vec<String>,
    children: HashMap<String, Vec<String>>,
}

/// Builds the JavaScript `byId` and `children` Maps, keeping first-seen id order for edge output.
fn build_children_map(nodes: &[LayoutNode]) -> ChildrenMap {
    let mut by_id = HashMap::new();
    let mut children: HashMap<String, Vec<String>> = HashMap::new();
    let mut order = Vec::new();
    for node in nodes {
        by_id.insert(node.id.clone(), node.running);
        if !children.contains_key(&node.id) {
            children.insert(node.id.clone(), Vec::new());
            order.push(node.id.clone());
        }
    }
    for node in nodes {
        if let Some(parent_id) = node.parent_id.as_deref()
            && !parent_id.is_empty()
            && by_id.contains_key(parent_id)
            && parent_id != node.id.as_str()
            && let Some(list) = children.get_mut(parent_id)
        {
            list.push(node.id.clone());
        }
    }
    ChildrenMap {
        by_id,
        order,
        children,
    }
}

#[derive(Clone)]
struct SpaceRow {
    ids: Vec<String>,
    left: f64,
    h: f64,
}

#[derive(Clone)]
struct Space {
    left: f64,
    right: f64,
    h: f64,
    rows: Vec<SpaceRow>,
}

fn initial_space(own: Size) -> Space {
    Space {
        left: own.w / 2.0,
        right: own.w / 2.0,
        h: own.h,
        rows: Vec::new(),
    }
}

/// Falls back to a node's own width when a cycle kept its measured space out of the map.
fn width_of(ids: &[String], spaces: &HashMap<String, Space>, sizes: &HashMap<String, Size>) -> f64 {
    let mut sum = 0.0;
    for id in ids {
        let (left, right) = match spaces.get(id) {
            Some(space) => (space.left, space.right),
            None => {
                let own = get_size(sizes, id);
                (own.w / 2.0, own.w / 2.0)
            }
        };
        sum = sum + left + right;
    }
    let count = ids.len() as f64;
    sum + COL_GAP * js_max(0.0, count - 1.0)
}

struct MeasureFrame {
    id: String,
    space: Space,
    kids: Vec<String>,
    next_kid: usize,
}

/// Mirrors the recursive entry checks, so a node met again in a cycle is not stored.
fn start_measure(
    id: &str,
    children: &HashMap<String, Vec<String>>,
    sizes: &HashMap<String, Size>,
    spaces: &HashMap<String, Space>,
    visiting: &mut HashSet<String>,
) -> Option<MeasureFrame> {
    if spaces.contains_key(id) {
        return None;
    }
    let own = get_size(sizes, id);
    let space = initial_space(own);
    if visiting.contains(id) {
        return None;
    }
    visiting.insert(id.to_string());
    let kids: Vec<String> = match children.get(id) {
        Some(list) => list
            .iter()
            .filter(|kid| !visiting.contains((*kid).as_str()))
            .cloned()
            .collect(),
        None => Vec::new(),
    };
    Some(MeasureFrame {
        id: id.to_string(),
        space,
        kids,
        next_kid: 0,
    })
}

fn finalize_measure(
    frame: MeasureFrame,
    sizes: &HashMap<String, Size>,
    spaces: &mut HashMap<String, Space>,
    visiting: &mut HashSet<String>,
) -> Space {
    let row_lengths = split_rows(frame.kids.len());
    let rows_len = row_lengths.len();
    let mut offset = 0usize;
    let mut new_rows: Vec<SpaceRow> = Vec::new();
    let mut space_left = frame.space.left;
    let mut space_right = frame.space.right;
    let mut space_h = frame.space.h;
    for (index, row_len) in row_lengths.iter().copied().enumerate() {
        let ids: Vec<String> = match frame.kids.get(offset..offset.saturating_add(row_len)) {
            Some(slice) => slice.to_vec(),
            None => frame
                .kids
                .get(offset..)
                .map(|slice| slice.to_vec())
                .unwrap_or_default(),
        };
        offset = offset.saturating_add(row_len);
        let is_last = index + 1 == rows_len;
        let middle = ids.len() / 2;
        let left = if is_last {
            width_of(&ids, spaces, sizes) / 2.0
        } else {
            let first = ids.get(..middle).unwrap_or(&[]);
            width_of(first, spaces, sizes) + COL_GAP / 2.0
        };
        let right = if is_last {
            left
        } else {
            let second = ids.get(middle..).unwrap_or(&[]);
            width_of(second, spaces, sizes) + COL_GAP / 2.0
        };
        let mut h = f64::NEG_INFINITY;
        for kid in &ids {
            let kid_h = match spaces.get(kid) {
                Some(space) => space.h,
                None => get_size(sizes, kid).h,
            };
            h = js_max(h, kid_h);
        }
        new_rows.push(SpaceRow { ids, left, h });
        space_left = js_max(space_left, left);
        space_right = js_max(space_right, right);
        space_h += ROW_GAP + h;
    }
    visiting.remove(&frame.id);
    let space = Space {
        left: space_left,
        right: space_right,
        h: space_h,
        rows: new_rows,
    };
    spaces.insert(frame.id, space.clone());
    space
}

/// Measures one subtree with an explicit stack, so deep helper chains cannot overflow the call stack.
fn measure_space(
    start_id: &str,
    children: &HashMap<String, Vec<String>>,
    sizes: &HashMap<String, Size>,
    spaces: &mut HashMap<String, Space>,
    visiting: &mut HashSet<String>,
) -> Option<Space> {
    if let Some(existing) = spaces.get(start_id) {
        return Some(existing.clone());
    }
    let mut stack: Vec<MeasureFrame> = Vec::new();
    match start_measure(start_id, children, sizes, spaces, visiting) {
        Some(frame) => stack.push(frame),
        None => return spaces.get(start_id).cloned(),
    }
    let mut result = None;
    while let Some(top) = stack.last_mut() {
        if let Some(kid) = top.kids.get(top.next_kid).cloned() {
            top.next_kid += 1;
            if let Some(frame) = start_measure(&kid, children, sizes, spaces, visiting) {
                stack.push(frame);
            }
            continue;
        }
        let Some(frame) = stack.pop() else { break };
        let space = finalize_measure(frame, sizes, spaces, visiting);
        if stack.is_empty() {
            result = Some(space);
        }
    }
    result
}

struct AssignTask {
    id: String,
    center_x: f64,
    top_y: f64,
}

/// Assigns positions preorder with an explicit stack, matching the recursive JavaScript `assign`.
fn assign_tree(
    start_id: &str,
    center_x: f64,
    top_y: f64,
    sizes: &HashMap<String, Size>,
    placed: &HashMap<String, Point>,
    spaces: &HashMap<String, Space>,
    assigned: &mut HashSet<String>,
    positions: &mut Positions,
) {
    let mut stack = vec![AssignTask {
        id: start_id.to_string(),
        center_x,
        top_y,
    }];
    while let Some(task) = stack.pop() {
        if assigned.contains(&task.id) {
            continue;
        }
        assigned.insert(task.id.clone());
        let own = get_size(sizes, &task.id);
        let user_pos = placed.get(&task.id).copied();
        let is_placed = match user_pos {
            Some(point) => point.x.is_finite() && point.y.is_finite(),
            None => false,
        };
        let (x, y) = match (is_placed, user_pos) {
            (true, Some(point)) => (point.x, point.y),
            _ => (js_round(task.center_x - own.w / 2.0), js_round(task.top_y)),
        };
        positions.insert(
            task.id.clone(),
            Rect {
                x,
                y,
                w: own.w,
                h: own.h,
            },
        );
        let mut row_y = task.top_y + own.h + ROW_GAP;
        let mut child_tasks: Vec<AssignTask> = Vec::new();
        if let Some(space) = spaces.get(&task.id) {
            for row in &space.rows {
                let mut x = task.center_x - row.left;
                for kid in &row.ids {
                    let (kid_left, kid_right) = match spaces.get(kid) {
                        Some(kid_space) => (kid_space.left, kid_space.right),
                        None => {
                            let kid_size = get_size(sizes, kid);
                            (kid_size.w / 2.0, kid_size.w / 2.0)
                        }
                    };
                    child_tasks.push(AssignTask {
                        id: kid.clone(),
                        center_x: x + kid_left,
                        top_y: row_y,
                    });
                    x += (kid_left + kid_right) + COL_GAP;
                }
                row_y += row.h + ROW_GAP;
            }
        }
        while let Some(child) = child_tasks.pop() {
            stack.push(child);
        }
    }
}

fn place_node(
    id: &str,
    children: &HashMap<String, Vec<String>>,
    sizes: &HashMap<String, Size>,
    placed: &HashMap<String, Point>,
    anchors: &HashMap<String, f64>,
    spaces: &mut HashMap<String, Space>,
    visiting: &mut HashSet<String>,
    assigned: &mut HashSet<String>,
    positions: &mut Positions,
    next_anchors: &mut HashMap<String, f64>,
    cursor_x: &mut Option<f64>,
) {
    let measured = measure_space(id, children, sizes, spaces, visiting);
    let space = match measured {
        Some(space) => space,
        None => initial_space(get_size(sizes, id)),
    };
    let anchor = anchors.get(id).copied();
    let mut center_x = match *cursor_x {
        None => PADDING + space.left,
        Some(cursor) => cursor + space.left,
    };
    if let Some(anchor_value) = anchor
        && anchor_value.is_finite()
    {
        center_x = match *cursor_x {
            None => anchor_value,
            Some(_) => js_max(anchor_value, center_x),
        };
    }
    next_anchors.insert(id.to_string(), center_x);
    assign_tree(
        id, center_x, PADDING, sizes, placed, spaces, assigned, positions,
    );
    *cursor_x = Some(center_x + space.right + COL_GAP);
}

fn path_hits_rect(points: &[Point], rect: Rect) -> bool {
    for pair in points.windows(2) {
        if let [a, b] = pair
            && segment_intersects_rect(*a, *b, rect, 1.0)
        {
            return true;
        }
    }
    false
}

fn path_bbox(points: &[Point]) -> Option<(f64, f64, f64, f64)> {
    let first = points.first()?;
    let mut min_x = first.x;
    let mut max_x = first.x;
    let mut min_y = first.y;
    let mut max_y = first.y;
    for point in points.iter().skip(1) {
        min_x = js_min(min_x, point.x);
        max_x = js_max(max_x, point.x);
        min_y = js_min(min_y, point.y);
        max_y = js_max(max_y, point.y);
    }
    if min_x.is_finite() && max_x.is_finite() && min_y.is_finite() && max_y.is_finite() {
        Some((min_x, max_x, min_y, max_y))
    } else {
        None
    }
}

/// Necessary condition for a segment inside the route's bounding box to hit the rect interior.
fn rect_may_hit_bbox(rect: Rect, min_x: f64, max_x: f64, min_y: f64, max_y: f64) -> bool {
    let top = rect.y + 1.0;
    let bottom = rect.y + rect.h - 1.0;
    if top >= bottom || !(max_y > top && min_y < bottom) {
        return false;
    }
    let left = rect.x + 1.0;
    let right = rect.x + rect.w - 1.0;
    if left >= right {
        return false;
    }
    max_x > left && min_x < right
}

/// Tests the route against all obstacles except its own endpoints, in Positions order.
fn hits_any_obstacles(
    points: &[Point],
    obstacles: &[(&str, Rect)],
    skip_a: &str,
    skip_b: &str,
) -> bool {
    let bbox = path_bbox(points);
    for &(id, rect) in obstacles {
        if id == skip_a || id == skip_b {
            continue;
        }
        if let Some((min_x, max_x, min_y, max_y)) = bbox
            && !rect_may_hit_bbox(rect, min_x, max_x, min_y, max_y)
        {
            continue;
        }
        if path_hits_rect(points, rect) {
            return true;
        }
    }
    false
}

/// Routes below a parent through a bar, trying a detour gap on each side of an obstacle when blocked.
fn route_down(
    parent_rect: Rect,
    child_rect: Rect,
    obstacles: &[(&str, Rect)],
    parent_id: &str,
    child_id: &str,
) -> Vec<Point> {
    let px = parent_rect.x + parent_rect.w / 2.0;
    let py = parent_rect.y + parent_rect.h;
    let cx = child_rect.x + child_rect.w / 2.0;
    let cy = child_rect.y;
    let half = (cy - py) / 2.0;
    let high_bar = py + js_min(BAR_OFFSET, half);
    let low_bar = cy - js_min(BAR_DROP, half);
    let via = |bar_y: f64| {
        vec![
            Point { x: px, y: py },
            Point { x: px, y: bar_y },
            Point { x: cx, y: bar_y },
            Point { x: cx, y: cy },
        ]
    };

    let direct = via(low_bar);
    if !hits_any_obstacles(&direct, obstacles, parent_id, child_id) {
        return direct;
    }
    let early = via(high_bar);
    if !hits_any_obstacles(&early, obstacles, parent_id, child_id) {
        return early;
    }

    let mut gaps: Vec<f64> = Vec::new();
    for &(id, rect) in obstacles {
        if id == parent_id || id == child_id {
            continue;
        }
        gaps.push(rect.x - ROUTE_CLEAR);
        gaps.push(rect.x + rect.w + ROUTE_CLEAR);
    }
    let detour = |x: f64| (x - px).abs() + (x - cx).abs();
    gaps.sort_by(|a, b| {
        let diff = detour(*a) - detour(*b);
        diff.partial_cmp(&0.0).unwrap_or(Ordering::Equal)
    });
    for x in gaps {
        let points = vec![
            Point { x: px, y: py },
            Point { x: px, y: high_bar },
            Point { x, y: high_bar },
            Point { x, y: low_bar },
            Point { x: cx, y: low_bar },
            Point { x: cx, y: cy },
        ];
        if !hits_any_obstacles(&points, obstacles, parent_id, child_id) {
            return points;
        }
    }
    direct
}

/// Routes a moved child beside or above its parent, trying paths that clear both boxes first.
fn route_free_edge(
    parent_rect: Rect,
    child_rect: Rect,
    obstacles: &[(&str, Rect)],
    parent_id: &str,
    child_id: &str,
) -> Vec<Point> {
    let pcx = parent_rect.x + parent_rect.w / 2.0;
    let pcy = parent_rect.y + parent_rect.h / 2.0;
    let ccx = child_rect.x + child_rect.w / 2.0;
    let ccy = child_rect.y + child_rect.h / 2.0;

    let child_left_of_parent = child_rect.x + child_rect.w <= parent_rect.x - 16.0;
    let child_right_of_parent = child_rect.x >= parent_rect.x + parent_rect.w + 16.0;
    let child_above_parent = child_rect.y + child_rect.h <= parent_rect.y - 16.0;
    let child_below_parent = child_rect.y >= parent_rect.y + parent_rect.h + 16.0;

    let mut candidates: Vec<Vec<Point>> = Vec::new();
    if child_right_of_parent {
        let sx = parent_rect.x + parent_rect.w;
        let sy = pcy;
        let tx = child_rect.x;
        let ty = ccy;
        let mid_x = (sx + tx) / 2.0;
        candidates.push(vec![
            Point { x: sx, y: sy },
            Point { x: mid_x, y: sy },
            Point { x: mid_x, y: ty },
            Point { x: tx, y: ty },
        ]);
    }
    if child_left_of_parent {
        let sx = parent_rect.x;
        let sy = pcy;
        let tx = child_rect.x + child_rect.w;
        let ty = ccy;
        let mid_x = (sx + tx) / 2.0;
        candidates.push(vec![
            Point { x: sx, y: sy },
            Point { x: mid_x, y: sy },
            Point { x: mid_x, y: ty },
            Point { x: tx, y: ty },
        ]);
    }
    if child_above_parent {
        let sx = pcx;
        let sy = parent_rect.y;
        let tx = ccx;
        let ty = child_rect.y + child_rect.h;
        let mid_y = (sy + ty) / 2.0;
        candidates.push(vec![
            Point { x: sx, y: sy },
            Point { x: sx, y: mid_y },
            Point { x: tx, y: mid_y },
            Point { x: tx, y: ty },
        ]);
    }
    if child_below_parent {
        let sx = pcx;
        let sy = parent_rect.y + parent_rect.h;
        let tx = ccx;
        let ty = child_rect.y;
        let mid_y = (sy + ty) / 2.0;
        candidates.push(vec![
            Point { x: sx, y: sy },
            Point { x: sx, y: mid_y },
            Point { x: tx, y: mid_y },
            Point { x: tx, y: ty },
        ]);
    }

    let go_right = ccx >= pcx;
    let side_x = if go_right {
        js_max(parent_rect.x + parent_rect.w, child_rect.x + child_rect.w) + ROUTE_CLEAR
    } else {
        js_min(parent_rect.x, child_rect.x) - ROUTE_CLEAR
    };
    let p_exit_x = if go_right {
        parent_rect.x + parent_rect.w
    } else {
        parent_rect.x
    };
    let c_enter_x = if go_right {
        child_rect.x + child_rect.w
    } else {
        child_rect.x
    };
    candidates.push(vec![
        Point {
            x: p_exit_x,
            y: pcy,
        },
        Point { x: side_x, y: pcy },
        Point { x: side_x, y: ccy },
        Point {
            x: c_enter_x,
            y: ccy,
        },
    ]);

    let top_y = js_min(parent_rect.y, child_rect.y) - ROUTE_CLEAR;
    candidates.push(vec![
        Point {
            x: p_exit_x,
            y: pcy,
        },
        Point { x: side_x, y: pcy },
        Point {
            x: side_x,
            y: top_y,
        },
        Point { x: ccx, y: top_y },
        Point {
            x: ccx,
            y: child_rect.y,
        },
    ]);

    let bottom_y = js_max(parent_rect.y + parent_rect.h, child_rect.y + child_rect.h) + ROUTE_CLEAR;
    let c_detour_x = c_enter_x + (if go_right { ROUTE_CLEAR } else { -ROUTE_CLEAR });
    candidates.push(vec![
        Point {
            x: pcx,
            y: parent_rect.y + parent_rect.h,
        },
        Point {
            x: pcx,
            y: bottom_y,
        },
        Point {
            x: c_detour_x,
            y: bottom_y,
        },
        Point {
            x: c_detour_x,
            y: ccy,
        },
        Point {
            x: c_enter_x,
            y: ccy,
        },
    ]);

    let mut usable: Vec<usize> = Vec::new();
    for (index, points) in candidates.iter().enumerate() {
        if !path_hits_rect(points, parent_rect) && !path_hits_rect(points, child_rect) {
            usable.push(index);
        }
    }
    for &index in &usable {
        if let Some(points) = candidates.get(index)
            && !hits_any_obstacles(points, obstacles, parent_id, child_id)
        {
            return points.clone();
        }
    }
    if let Some(&index) = usable.first()
        && let Some(points) = candidates.get(index)
    {
        return points.clone();
    }
    candidates.last().cloned().unwrap_or_default()
}

#[derive(Clone, Copy)]
struct Candidate {
    delta: f64,
    pos: f64,
    kind: GuideKind,
}

fn x_candidates(rect: Rect, other: Rect) -> [Candidate; 5] {
    let other_center = other.x + other.w / 2.0;
    let rect_center = rect.x + rect.w / 2.0;
    let other_right = other.x + other.w;
    let rect_right = rect.x + rect.w;
    [
        Candidate {
            delta: other.x - rect.x,
            pos: other.x,
            kind: GuideKind::Edge,
        },
        Candidate {
            delta: other_center - rect_center,
            pos: other_center,
            kind: GuideKind::Center,
        },
        Candidate {
            delta: other_right - rect_right,
            pos: other_right,
            kind: GuideKind::Edge,
        },
        Candidate {
            delta: other_right - rect.x,
            pos: other_right,
            kind: GuideKind::Edge,
        },
        Candidate {
            delta: other.x - rect_right,
            pos: other.x,
            kind: GuideKind::Edge,
        },
    ]
}

fn y_candidates(rect: Rect, other: Rect) -> [Candidate; 5] {
    let other_center = other.y + other.h / 2.0;
    let rect_center = rect.y + rect.h / 2.0;
    let other_bottom = other.y + other.h;
    let rect_bottom = rect.y + rect.h;
    [
        Candidate {
            delta: other.y - rect.y,
            pos: other.y,
            kind: GuideKind::Edge,
        },
        Candidate {
            delta: other_center - rect_center,
            pos: other_center,
            kind: GuideKind::Center,
        },
        Candidate {
            delta: other_bottom - rect_bottom,
            pos: other_bottom,
            kind: GuideKind::Edge,
        },
        Candidate {
            delta: other_bottom - rect.y,
            pos: other_bottom,
            kind: GuideKind::Edge,
        },
        Candidate {
            delta: other.y - rect_bottom,
            pos: other.y,
            kind: GuideKind::Edge,
        },
    ]
}

/// Considers one candidate in JavaScript candidate order, preferring a centre alignment on ties.
fn consider_candidate(
    best: Option<Candidate>,
    candidate: Candidate,
    threshold: f64,
) -> Option<Candidate> {
    let distance = candidate.delta.abs();
    if distance > threshold {
        return best;
    }
    match best {
        None => Some(candidate),
        Some(current) => {
            let best_distance = current.delta.abs();
            if distance < best_distance
                || (distance == best_distance
                    && candidate.kind == GuideKind::Center
                    && current.kind != GuideKind::Center)
            {
                Some(candidate)
            } else {
                Some(current)
            }
        }
    }
}

fn pick_best_candidates(
    others: &[Rect],
    rect: Rect,
    use_x_axis: bool,
    threshold: f64,
) -> Option<Candidate> {
    let mut best = None;
    for &other in others {
        let candidates = if use_x_axis {
            x_candidates(rect, other)
        } else {
            y_candidates(rect, other)
        };
        for candidate in candidates {
            best = consider_candidate(best, candidate, threshold);
        }
    }
    best
}

/// Collects finite rects of the other nodes in Positions order, skipping the moving node itself.
fn collect_other_rects(moving_id: &str, positions: &Positions) -> Vec<Rect> {
    let mut others = Vec::new();
    for (id, rect) in positions.iter() {
        if id == moving_id {
            continue;
        }
        if !rect.x.is_finite() || !rect.y.is_finite() || !rect.w.is_finite() || !rect.h.is_finite()
        {
            continue;
        }
        others.push(rect);
    }
    others
}

fn unique_numbers(values: &[f64]) -> Vec<f64> {
    let mut seen: Vec<f64> = Vec::new();
    let mut out = Vec::new();
    for &value in values {
        let key = js_round(value * 100.0);
        if seen.iter().any(|&existing| same_value_zero(existing, key)) {
            continue;
        }
        seen.push(key);
        out.push(value);
    }
    out
}

fn span_start(vertical: bool, final_rect: Rect, other: Rect) -> f64 {
    let base = if vertical {
        js_min(final_rect.y, other.y)
    } else {
        js_min(final_rect.x, other.x)
    };
    base - GUIDE_SPAN_PAD
}

fn span_end(vertical: bool, final_rect: Rect, other: Rect) -> f64 {
    let base = if vertical {
        js_max(final_rect.y + final_rect.h, other.y + other.h)
    } else {
        js_max(final_rect.x + final_rect.w, other.x + other.w)
    };
    base + GUIDE_SPAN_PAD
}

fn mid_of(rect: Rect, vertical: bool) -> f64 {
    if vertical {
        rect.y + rect.h / 2.0
    } else {
        rect.x + rect.w / 2.0
    }
}

struct GuideWork {
    orientation: GuideOrientation,
    key: f64,
    pos: f64,
    kind: GuideKind,
    start: f64,
    end: f64,
    matched: Vec<usize>,
}

fn build_alignment_guides(
    orientation: GuideOrientation,
    final_rect: Rect,
    others: &[Rect],
    match_eps: f64,
) -> Vec<Guide> {
    let vertical = orientation == GuideOrientation::X;
    let mut work: Vec<GuideWork> = Vec::new();
    for (index, &other) in others.iter().enumerate() {
        let candidates = if vertical {
            x_candidates(final_rect, other)
        } else {
            y_candidates(final_rect, other)
        };
        for candidate in candidates {
            if candidate.delta.abs() > match_eps {
                continue;
            }
            let key = js_round(candidate.pos * 2.0);
            let existing_index = work
                .iter()
                .position(|guide| same_value_zero(guide.key, key));
            match existing_index {
                Some(guide_index) => {
                    if let Some(guide) = work.get_mut(guide_index) {
                        guide.start = js_min(guide.start, span_start(vertical, final_rect, other));
                        guide.end = js_max(guide.end, span_end(vertical, final_rect, other));
                        if candidate.kind == GuideKind::Center {
                            guide.kind = GuideKind::Center;
                        }
                        if !guide.matched.contains(&index) {
                            guide.matched.push(index);
                        }
                    }
                }
                None => {
                    work.push(GuideWork {
                        orientation,
                        key,
                        pos: candidate.pos,
                        kind: candidate.kind,
                        start: span_start(vertical, final_rect, other),
                        end: span_end(vertical, final_rect, other),
                        matched: vec![index],
                    });
                }
            }
        }
    }
    let mut guides = Vec::with_capacity(work.len());
    for item in work {
        let mut values: Vec<f64> = Vec::new();
        values.push(mid_of(final_rect, vertical));
        for &index in &item.matched {
            if let Some(other) = others.get(index) {
                values.push(mid_of(*other, vertical));
            }
        }
        guides.push(Guide {
            orientation: item.orientation,
            pos: item.pos,
            kind: item.kind,
            start: item.start,
            end: item.end,
            marks: unique_numbers(&values),
        });
    }
    guides
}

fn empty_alignment(x: f64, y: f64) -> Alignment {
    Alignment {
        x,
        y,
        snapped_x: false,
        snapped_y: false,
        guides: Vec::new(),
    }
}

#[cfg(test)]
mod tests;
