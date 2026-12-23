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
/// A process line leaves and enters near the left corner, clear of the lines between helpers.
const LINK_INSET: f64 = 24.0;
const LINK_BAR: f64 = 14.0;
/// Between the bars of process lines side by side.
const LINK_STEP: f64 = 8.0;
/// The view to arrange chats and helpers for while the real one is unknown.
const DEFAULT_VIEW: Size = Size {
    w: PROCESS_LANE_MAX_WIDTH,
    h: 960.0,
};
/// An arrangement stays until another one shows everything this much larger, so growing chats do not jump around.
const REARRANGE_GAIN: f64 = 1.2;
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

/// A saved place of one node from the last layout: its helper rows, and for a root its centre x and shelf.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct Anchor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shelf: Option<usize>,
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
    /// On a process card: the chats and helpers it runs.
    #[serde(default)]
    pub links: Vec<String>,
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
    /// From a chat or helper to the process that runs it.
    Link,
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
        match self.kind {
            EdgeKind::Link => String::new(),
            EdgeKind::Branch | EdgeKind::Free => arrow_svg(&self.points),
        }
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
    /// Node id to its saved rows, and for a root its centre x and shelf; pass it to the next call.
    pub anchors: HashMap<String, Anchor>,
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

/// The lines from chats and helpers to the processes that run them.
fn compute_links(
    processes: &[LayoutNode],
    positions: &Positions,
    obstacles: &[(&str, Rect)],
) -> Vec<Edge> {
    let mut links: Vec<Edge> = Vec::new();
    for process in processes {
        let Some(process_rect) = positions.get(&process.id) else {
            continue;
        };
        for node_id in &process.links {
            let Some(node_rect) = positions.get(node_id) else {
                continue;
            };
            links.push(Edge {
                parent_id: node_id.clone(),
                child_id: process.id.clone(),
                points: route_link(
                    node_rect,
                    process_rect,
                    links.len(),
                    obstacles,
                    node_id,
                    &process.id,
                ),
                running: false,
                kind: EdgeKind::Link,
            });
        }
    }
    links
}

pub fn compute_edges(
    trees: &[LayoutTree],
    lane: Option<&LayoutLane>,
    positions: &Positions,
) -> Vec<Edge> {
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
    if let Some(lane) = lane {
        edges.extend(compute_links(&lane.nodes, positions, &obstacles));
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
pub fn split_rows(count: usize, wanted: usize) -> Vec<usize> {
    if count == 0 {
        return Vec::new();
    }
    let total = count as f64;
    let per_row = if wanted > 1 {
        2.0 * ((total / wanted as f64) / 2.0).ceil()
    } else {
        total
    };
    let mut rows = Vec::new();
    let mut at = 0.0;
    while at < total {
        rows.push(js_min(per_row, total - at) as usize);
        at += per_row;
    }
    rows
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
        let own = sizes.map_or(
            Size {
                w: NODE_W,
                h: NODE_H,
            },
            |map| get_size(map, id),
        );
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

/// Layout multiple trees on shelves that suit `view`, keeping user-placed nodes where the user put them.
/// `anchors` comes from the last layout and keeps the picture calm: a node with helpers keeps its number of
/// rows, and a root its shelf and the x of its centre while its tree grows. A tree only moves right when its
/// neighbour needs the room.
pub fn compute_layout(
    trees: &[LayoutTree],
    placed: &HashMap<String, Point>,
    sizes: &HashMap<String, Size>,
    anchors: &HashMap<String, Anchor>,
) -> Layout {
    compute_layout_with_lane(trees, None, placed, sizes, anchors, None)
}

/// `computeLayout` with the optional dedicated process lane and view. Session-tree geometry, edges and
/// anchors are computed exactly as without a lane; the lane starts below the session bounds.
pub fn compute_layout_with_lane(
    trees: &[LayoutTree],
    lane: Option<&LayoutLane>,
    placed: &HashMap<String, Point>,
    sizes: &HashMap<String, Size>,
    anchors: &HashMap<String, Anchor>,
    view: Option<Size>,
) -> Layout {
    let mut positions = Positions::default();
    let mut next_anchors: HashMap<String, Anchor> = HashMap::new();
    let has_view = view.is_some_and(|size| {
        size.w > 0.0 && size.h > 0.0 && size.w.is_finite() && size.h.is_finite()
    });
    let view = match view {
        Some(size) if has_view => size,
        _ => DEFAULT_VIEW,
    };
    let mut blocks: Vec<Block> = Vec::new();

    for tree in trees {
        let nodes = &tree.nodes;
        if nodes.is_empty() {
            continue;
        }
        let maps = build_children_map(nodes);

        // Roots: the explicit root id first, then nodes with no valid parent inside this tree, then what only a cycle
        // holds.
        let is_root = |node: &&LayoutNode| match node.parent_id.as_deref() {
            Some(parent_id) if !parent_id.is_empty() => {
                !maps.by_id.contains_key(parent_id) || parent_id == node.id.as_str()
            }
            _ => true,
        };
        let explicit = Some(&tree.root_id).filter(|id| maps.by_id.contains_key(*id));
        let candidates = explicit.into_iter().chain(
            nodes
                .iter()
                .filter(is_root)
                .chain(nodes)
                .map(|node| &node.id),
        );
        let mut roots: Vec<String> = Vec::new();
        let mut spaces: HashMap<String, Space> = HashMap::new();
        let mut claimed: HashSet<String> = HashSet::new();
        for id in candidates {
            if !claimed.insert(id.clone()) {
                continue;
            }
            roots.push(id.clone());
            measure_space(
                id,
                &maps.children,
                sizes,
                anchors,
                view,
                &mut spaces,
                &mut claimed,
                &mut next_anchors,
            );
        }
        let w =
            roots.iter().fold(
                COL_GAP * (roots.len() as f64 - 1.0),
                |sum, id| match spaces.get(id) {
                    Some(space) => sum + space.left + space.right,
                    None => sum,
                },
            );
        let mut h = f64::NEG_INFINITY;
        for id in &roots {
            let space_h = match spaces.get(id) {
                Some(space) => space.h,
                None => get_size(sizes, id).h,
            };
            h = js_max(h, space_h);
        }
        blocks.push(Block {
            roots,
            spaces,
            w,
            h,
        });
    }

    let saved_shelves: Vec<Option<usize>> = blocks
        .iter()
        .map(|block| {
            block
                .roots
                .first()
                .and_then(|id| anchors.get(id))
                .and_then(|anchor| anchor.shelf)
        })
        .collect();
    let current = current_shelves(&saved_shelves);
    let (shelves, centers) = if blocks.is_empty() {
        (Vec::new(), Vec::new())
    } else {
        let saved_x = |id: &str| anchors.get(id).and_then(|anchor| anchor.x);
        let arranged = arrange_shelves(&blocks, view, current, saved_x);
        (arranged.shelves, arranged.centers)
    };

    let mut shelf_top = PADDING;
    let mut shelf_height = 0.0f64;
    for (index, block) in blocks.iter().enumerate() {
        if index > 0 && shelves[index] != shelves[index - 1] {
            shelf_top += shelf_height + TREE_GAP;
            shelf_height = 0.0;
        }
        shelf_height = js_max(shelf_height, block.h);
        for (id, x) in block.roots.iter().zip(&centers[index]) {
            let anchor = next_anchors.entry(id.clone()).or_default();
            anchor.x = Some(*x);
            anchor.shelf = Some(shelves[index]);
            assign_tree(
                id,
                *x,
                shelf_top,
                sizes,
                placed,
                &block.spaces,
                &mut positions,
            );
        }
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
        let lane_max_width = js_min(
            if has_view {
                view.w
            } else {
                PROCESS_LANE_DEFAULT_WIDTH
            },
            PROCESS_LANE_MAX_WIDTH,
        );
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

    let edges = compute_edges(trees, lane, &positions);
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

/// Room between a node and a box in a corner of the canvas.
const COVER_GAP: f64 = 12.0;
/// A fit never gets smaller than this share of the plain one to keep a node clear of such a box.
const COVER_MIN_SHARE: f64 = 0.5;

fn overlaps(a: Rect, b: Rect) -> bool {
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/// `fitAroundCovers`: the automatic fit below a filter bar of `top` points, with its nodes clear of `covers`, the
/// boxes in the lower corners of the view such as the minimap. Room is taken only when a node would be behind a box,
/// and on the sides that keep the nodes largest.
pub fn fit_around_covers(
    bounds: &Bounds,
    nodes: &[Rect],
    view_w: f64,
    view_h: f64,
    top: f64,
    covers: &[Rect],
) -> Transform {
    let fit = |left: f64, right: f64, bottom: f64| {
        let fitted = compute_fit_transform_with_min_scale(
            bounds,
            view_w - left - right,
            view_h - top - bottom,
            FIT_MIN_SCALE,
        );
        Transform {
            x: fitted.x + left,
            y: fitted.y + top,
            scale: fitted.scale,
        }
    };
    let plain = fit(0.0, 0.0, 0.0);
    let area = Rect {
        x: bounds.x,
        y: bounds.y,
        w: bounds.w,
        h: bounds.h,
    };
    let is_free = |transform: Transform| {
        let Transform { x, y, scale } = transform;
        !nodes
            .iter()
            .filter(|node| overlaps(**node, area))
            .any(|node| {
                let on_screen = Rect {
                    x: node.x * scale + x,
                    y: node.y * scale + y,
                    w: node.w * scale,
                    h: node.h * scale,
                };
                covers.iter().any(|cover| overlaps(on_screen, *cover))
            })
    };

    // The padding of the fit already keeps a part of this room free.
    let room = |size: f64| js_max(0.0, size + COVER_GAP - PADDING);
    let (mut left, mut right) = (0.0, 0.0);
    let mut bottoms = vec![0.0];
    for cover in covers {
        if cover.x + cover.w / 2.0 < view_w / 2.0 {
            left = js_max(left, room(cover.x + cover.w));
        } else {
            right = js_max(right, room(view_w - cover.x));
        }
        bottoms.push(room(view_h - cover.y));
    }
    let mut best = plain;
    let mut best_scale = plain.scale * COVER_MIN_SHARE;
    for bottom in bottoms {
        for (from_left, from_right) in [(0.0, 0.0), (left, 0.0), (0.0, right), (left, right)] {
            let candidate = fit(from_left, from_right, bottom);
            if candidate.scale > best_scale && is_free(candidate) {
                best = candidate;
                best_scale = candidate.scale;
            }
        }
    }
    best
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
    zoom: f64,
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

/// How far the view must zoom out to show this area; 1 when it fits.
fn zoom_out(w: f64, h: f64, view: Size) -> f64 {
    js_max(js_max(w / view.w, h / view.h), 1.0)
}

/// Of arrangements in order of preference, the first that shows everything largest. The one that is on the
/// screen now, if any, wins over a slightly larger one.
fn pick_arrangement<T>(
    options: &[T],
    zoom_of: impl Fn(&T) -> f64,
    current: Option<usize>,
) -> usize {
    let mut best = 0usize;
    let mut best_zoom = zoom_of(&options[0]);
    for (index, option) in options.iter().enumerate().skip(1) {
        let zoom = zoom_of(option);
        if zoom < best_zoom {
            best = index;
            best_zoom = zoom;
        }
    }
    match current {
        Some(index) if zoom_of(&options[index]) <= best_zoom * REARRANGE_GAIN => index,
        _ => best,
    }
}

/// The space a node needs with its helpers below it in rows that suit the view. `spaces` holds the helpers' own.
fn arrange_helpers(
    own: Size,
    kids: &[String],
    spaces: &HashMap<String, Space>,
    sizes: &HashMap<String, Size>,
    view: Size,
    current_rows: Option<usize>,
) -> Space {
    let max_count = kids.len().div_ceil(2).max(1);
    let mut options: Vec<Space> = Vec::new();
    let mut fits = false;
    for count in 1..=max_count {
        let row_lengths = split_rows(kids.len(), count);
        if count > 1 && row_lengths.len() != count {
            continue; // the same rows as a smaller count
        }
        let mut space = Space {
            left: own.w / 2.0,
            right: own.w / 2.0,
            h: own.h,
            rows: Vec::new(),
            zoom: 0.0,
        };
        let mut offset = 0usize;
        let row_count = row_lengths.len();
        for (index, row_len) in row_lengths.into_iter().enumerate() {
            let ids: Vec<String> = match kids.get(offset..offset.saturating_add(row_len)) {
                Some(slice) => slice.to_vec(),
                None => kids
                    .get(offset..)
                    .map(|slice| slice.to_vec())
                    .unwrap_or_default(),
            };
            offset = offset.saturating_add(row_len);
            let is_last = index + 1 == row_count;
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
                    Some(kid_space) => kid_space.h,
                    None => get_size(sizes, kid).h,
                };
                h = js_max(h, kid_h);
            }
            space.rows.push(SpaceRow { ids, left, h });
            space.left = js_max(space.left, left);
            space.right = js_max(space.right, right);
            space.h += ROW_GAP + h;
        }
        space.zoom = zoom_out(space.left + space.right, space.h, view);
        fits = fits || space.zoom == 1.0;
        options.push(space);
        if fits && count >= current_rows.unwrap_or(1) {
            break; // more rows cannot show it larger
        }
    }
    let current = options
        .iter()
        .position(|option| current_rows == Some(option.rows.len()));
    let picked = pick_arrangement(&options, |option| option.zoom, current);
    options.swap_remove(picked)
}

/// The shelves the chats are on now, from the saved number of each, or `None` when there are none or chats
/// changed their order. A new chat joins the one before it, and a shelf whose chats all closed is left out.
fn current_shelves(saved: &[Option<usize>]) -> Option<Vec<usize>> {
    let first = saved.iter().copied().flatten().next()?;
    let mut shelves = Vec::with_capacity(saved.len());
    let mut previous = first;
    for value in saved {
        let shelf = value.unwrap_or(previous);
        if shelf < previous {
            return None;
        }
        let next = match shelves.last() {
            Some(last) => *last + if shelf > previous { 1 } else { 0 },
            None => 0,
        };
        shelves.push(next);
        previous = shelf;
    }
    Some(shelves)
}

struct Block {
    roots: Vec<String>,
    spaces: HashMap<String, Space>,
    w: f64,
    h: f64,
}

/// Chats on their shelves: the shelf of each chat, the centre of each of its roots, and the zoom that shows them all.
struct Shelves {
    shelves: Vec<usize>,
    centers: Vec<Vec<f64>>,
    zoom: f64,
}

struct ShelfRow {
    from: f64,
    to: f64,
    next: Option<f64>,
    h: f64,
}

/// Places every chat on these shelves, which are numbered from 0 without gaps. With `saved_x`, a root stays where it
/// was unless the chat to its left needs the room.
fn place_chats(
    blocks: &[Block],
    shelves: Vec<usize>,
    view: Size,
    saved_x: impl Fn(&str) -> Option<f64>,
) -> Shelves {
    let mut rows: Vec<ShelfRow> = Vec::new();
    let mut centers = Vec::with_capacity(blocks.len());
    for (block, shelf) in blocks.iter().zip(&shelves) {
        if *shelf >= rows.len() {
            rows.push(ShelfRow {
                from: f64::INFINITY,
                to: f64::NEG_INFINITY,
                next: None,
                h: 0.0,
            });
        }
        let Some(row) = rows.last_mut() else { break };
        let mut xs = Vec::with_capacity(block.roots.len());
        for id in &block.roots {
            let (left, right) = block
                .spaces
                .get(id)
                .map_or((0.0, 0.0), |space| (space.left, space.right));
            let mut x = row.next.unwrap_or(PADDING) + left;
            if let Some(saved) = saved_x(id).filter(|saved| saved.is_finite()) {
                x = match row.next {
                    Some(_) => js_max(saved, x),
                    None => saved,
                };
            }
            row.from = js_min(row.from, x - left);
            row.to = js_max(row.to, x + right);
            row.next = Some(x + right + COL_GAP);
            xs.push(x);
        }
        row.next = row.next.map(|next| next + (TREE_GAP - COL_GAP));
        row.h = js_max(row.h, block.h);
        centers.push(xs);
    }
    let from = rows
        .iter()
        .fold(f64::INFINITY, |least, row| js_min(least, row.from));
    let to = rows
        .iter()
        .fold(f64::NEG_INFINITY, |most, row| js_max(most, row.to));
    let h = rows
        .iter()
        .fold(TREE_GAP * (rows.len() as f64 - 1.0), |sum, row| sum + row.h);
    Shelves {
        shelves,
        centers,
        zoom: zoom_out(to - from, h, view),
    }
}

/// Which shelf each chat goes on and where. A shelf is a row of chats side by side.
fn arrange_shelves(
    blocks: &[Block],
    view: Size,
    current: Option<Vec<usize>>,
    saved_x: impl Fn(&str) -> Option<f64>,
) -> Shelves {
    let fill = |limit: f64| -> Vec<usize> {
        let mut shelf = 0usize;
        let mut used = 0.0f64;
        let mut out = Vec::with_capacity(blocks.len());
        for (index, block) in blocks.iter().enumerate() {
            if index > 0 && used + TREE_GAP + block.w > limit {
                shelf += 1;
                used = 0.0;
            }
            used += (if used > 0.0 { TREE_GAP } else { 0.0 }) + block.w;
            out.push(shelf);
        }
        out
    };
    // As wide as all chats, then as all but the last, and so on: the widest arrangement that fits comes first.
    let mut limit = blocks
        .iter()
        .fold(-TREE_GAP, |sum, block| sum + TREE_GAP + block.w);
    let mut options: Vec<Shelves> = Vec::with_capacity(blocks.len() + 1);
    for block in blocks.iter().rev() {
        options.push(place_chats(blocks, fill(limit), view, |_| None));
        limit -= TREE_GAP + block.w;
    }
    let current = current.map(|shelves| {
        options.push(place_chats(blocks, shelves, view, saved_x));
        options.len() - 1
    });
    let picked = pick_arrangement(&options, |option| option.zoom, current);
    options.swap_remove(picked)
}

struct MeasureFrame {
    id: String,
    kids: Vec<String>,
    next_kid: usize,
}

/// The helpers of a node that have no place yet, claimed for it: every node has one place, also in a cycle.
fn start_measure_frame(
    id: &str,
    children: &HashMap<String, Vec<String>>,
    claimed: &mut HashSet<String>,
) -> MeasureFrame {
    let kids = children.get(id).into_iter().flatten();
    MeasureFrame {
        id: id.to_owned(),
        kids: kids
            .filter(|kid| claimed.insert((*kid).clone()))
            .cloned()
            .collect(),
        next_kid: 0,
    }
}

fn finalize_measure(
    frame: MeasureFrame,
    sizes: &HashMap<String, Size>,
    anchors: &HashMap<String, Anchor>,
    view: Size,
    spaces: &mut HashMap<String, Space>,
    next_anchors: &mut HashMap<String, Anchor>,
) {
    let own = get_size(sizes, &frame.id);
    let current_rows = anchors.get(&frame.id).and_then(|anchor| anchor.rows);
    let space = arrange_helpers(own, &frame.kids, spaces, sizes, view, current_rows);
    if !space.rows.is_empty() {
        next_anchors.insert(
            frame.id.clone(),
            Anchor {
                rows: Some(space.rows.len()),
                x: None,
                shelf: None,
            },
        );
    }
    spaces.insert(frame.id, space);
}

/// Measures one subtree with an explicit stack, so deep helper chains cannot overflow the call stack.
fn measure_space(
    start_id: &str,
    children: &HashMap<String, Vec<String>>,
    sizes: &HashMap<String, Size>,
    anchors: &HashMap<String, Anchor>,
    view: Size,
    spaces: &mut HashMap<String, Space>,
    claimed: &mut HashSet<String>,
    next_anchors: &mut HashMap<String, Anchor>,
) {
    let mut stack: Vec<MeasureFrame> = vec![start_measure_frame(start_id, children, claimed)];
    while let Some(top) = stack.last_mut() {
        if let Some(kid) = top.kids.get(top.next_kid).cloned() {
            top.next_kid += 1;
            stack.push(start_measure_frame(&kid, children, claimed));
            continue;
        }
        let Some(frame) = stack.pop() else { break };
        finalize_measure(frame, sizes, anchors, view, spaces, next_anchors);
    }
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
    positions: &mut Positions,
) {
    let mut stack = vec![AssignTask {
        id: start_id.to_string(),
        center_x,
        top_y,
    }];
    while let Some(task) = stack.pop() {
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

/// Routes to a child below its parent. Siblings share the trunk and the bar.
fn route_down(
    parent_rect: Rect,
    child_rect: Rect,
    obstacles: &[(&str, Rect)],
    parent_id: &str,
    child_id: &str,
) -> Vec<Point> {
    let start = Point {
        x: parent_rect.x + parent_rect.w / 2.0,
        y: parent_rect.y + parent_rect.h,
    };
    let end = Point {
        x: child_rect.x + child_rect.w / 2.0,
        y: child_rect.y,
    };
    route_between(
        start,
        end,
        (BAR_OFFSET, BAR_DROP),
        obstacles,
        parent_id,
        child_id,
    )
}

/// Routes from a chat or helper to the process that runs it. `index` keeps the bars of several lines apart.
fn route_link(
    node_rect: Rect,
    process_rect: Rect,
    index: usize,
    obstacles: &[(&str, Rect)],
    node_id: &str,
    process_id: &str,
) -> Vec<Point> {
    if process_rect.y < node_rect.y + node_rect.h + 16.0 {
        return route_free_edge(node_rect, process_rect, obstacles, node_id, process_id);
    }
    let start = Point {
        x: node_rect.x + LINK_INSET,
        y: node_rect.y + node_rect.h,
    };
    let end = Point {
        x: process_rect.x + LINK_INSET,
        y: process_rect.y,
    };
    let low_bar = LINK_BAR + (index % 5) as f64 * LINK_STEP;
    route_between(
        start,
        end,
        (LINK_BAR, low_bar),
        obstacles,
        node_id,
        process_id,
    )
}

/// Down from the start, along a bar, down to the end. `bars` are the distances of the high bar from the start and of
/// the low bar from the end. When another node is in the way, a free gap beside one of the nodes is tried instead.
fn route_between(
    start: Point,
    end: Point,
    bars: (f64, f64),
    obstacles: &[(&str, Rect)],
    parent_id: &str,
    child_id: &str,
) -> Vec<Point> {
    let Point { x: px, y: py } = start;
    let Point { x: cx, y: cy } = end;
    let half = (cy - py) / 2.0;
    let high_bar = py + js_min(bars.0, half);
    let low_bar = cy - js_min(bars.1, half);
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
