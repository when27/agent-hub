//! The pan and zoom canvas with the agent trees: a port of `page/canvas.js`.

mod edges;
mod filter;
mod minimap;
mod node;
mod overlays;
mod paint;
#[cfg(test)]
mod tests;
mod view;

use crate::layout::{
    Anchor, Bounds, Edge, Guide, LaneLayout, LayoutLane, LayoutNode, LayoutTree, NODE_H, NODE_W,
    PADDING, PROCESS_LANE, Point, Positions, Rect, Size, compute_alignment_guides, compute_bounds,
    compute_edges, compute_layout_with_lane, fit_around_covers, zoom_at_point,
};
use crate::state::{CanvasStats, Node, ProcessSummary, Tree};
use crate::theme::Palette;
use eframe::egui;
use hub_protocol::CanvasSources;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

/// What the rest of the window passes in for one frame.
pub struct CanvasInput<'a> {
    /// Already without the descendants of collapsed nodes.
    pub trees: &'a [Tree],
    /// How many nodes each collapsed node hides.
    pub hidden_counts: &'a HashMap<String, usize>,
    pub selected: Option<&'a str>,
    pub palette: &'a Palette,
    pub show_minimap: bool,
    pub now_ms: f64,
    pub canvas_sources: CanvasSources,
    pub process_summary: ProcessSummary,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanvasAction {
    Select(String),
    ToggleCollapse(String),
    ClearSelection,
    SetCanvasSources(CanvasSources),
}

struct NodeInfo<'a> {
    node: &'a Node,
    screen_rect: egui::Rect,
    collapse: Option<node::CollapseButton>,
}

/// A node that touches the view, with the widgets egui hit-tests for this frame.
struct VisibleNode<'a> {
    info: NodeInfo<'a>,
    node_response: egui::Response,
    collapse_response: Option<egui::Response>,
}

struct ClickRecord {
    node_id: String,
    time_ms: f64,
    x: f64,
    y: f64,
}

/// What `sync_trees` saw change this frame.
#[derive(Debug, Clone, Copy, Default)]
struct TreeChanges {
    /// Any layout input changed: tree keys, nodes, parents or running state.
    trees_changed: bool,
    /// The set of node ids changed, so nodes appeared or disappeared.
    node_ids_changed: bool,
}

struct FrameSnapshot {
    pointer_pos: Option<egui::Pos2>,
    press_origin: Option<egui::Pos2>,
    primary_pressed: bool,
    primary_released: bool,
    primary_down: bool,
    middle_pressed: bool,
    middle_released: bool,
    middle_down: bool,
    shift: bool,
    alt: bool,
    zoom_factor: f64,
    scroll_delta: egui::Vec2,
    is_scrolling: bool,
    window_focused: bool,
    left: bool,
    right: bool,
    up: bool,
    down: bool,
    enter: bool,
    space: bool,
}

const DOUBLE_CLICK_MS: f64 = 400.0;
const DOUBLE_CLICK_DIST: f64 = 6.0;
const REPAINT_TIMER_MS: u64 = 1000;
const MIN_REPAINT_MS: f64 = 5.0;
const FALLBACK_LINE_SCROLL_SPEED: f64 = 100.0;
const FALLBACK_PAGE_HEIGHT: f64 = 600.0;

/// The page's Ctrl/Cmd + wheel zoom, applied per raw event like the browser instead of egui's
/// smoothed `zoom_delta()` exponential. Pinch events are handled separately.
fn raw_wheel_zoom(input: &egui::InputState, line_scroll_speed: f32) -> f64 {
    let line_speed = f64::from(line_scroll_speed);
    let line_speed = if line_speed.is_finite() && line_speed > 0.0 {
        line_speed
    } else {
        FALLBACK_LINE_SCROLL_SPEED
    };
    let page_height = f64::from(input.viewport_rect().height());
    let page_height = if page_height.is_finite() && page_height > 0.0 {
        page_height
    } else {
        FALLBACK_PAGE_HEIGHT
    };
    input.events.iter().fold(1.0, |factor, event| {
        let egui::Event::MouseWheel {
            unit,
            delta,
            modifiers,
            ..
        } = event
        else {
            return factor;
        };
        if !(modifiers.command || modifiers.ctrl) || delta.y == 0.0 || !delta.y.is_finite() {
            return factor;
        }
        let pixels = match unit {
            egui::MouseWheelUnit::Point => f64::from(delta.y),
            egui::MouseWheelUnit::Line => f64::from(delta.y) * line_speed,
            egui::MouseWheelUnit::Page => f64::from(delta.y) * page_height,
        };
        factor * view::wheel_zoom_factor(pixels)
    })
}

/// View and drag state that outlives a frame.
#[derive(Default)]
pub struct Canvas {
    view: view::ViewState,
    layout_trees: Vec<LayoutTree>,
    layout_lane: Option<LayoutLane>,
    last_lane_filtered: bool,
    sizes: HashMap<String, Size>,
    tree_keys: Vec<(String, Vec<String>)>,
    child_counts: HashMap<String, usize>,
    running_ids: HashSet<String>,
    process_ids: HashSet<String>,
    placed: HashMap<String, Point>,
    anchors: HashMap<String, Anchor>,
    positions: Positions,
    edges: Vec<Edge>,
    bounds: Bounds,
    session_bounds: Bounds,
    lanes: HashMap<String, LaneLayout>,
    last_view: Option<Size>,
    has_selection: bool,
    laid_out: bool,
    layout_dirty: bool,
    /// Test-only count of full layout runs, so drag tests can prove only edges move.
    #[cfg(test)]
    layout_recomputes: usize,
    last_node_sig: String,
    guides: Vec<Guide>,
    guides_hide_at_ms: Option<f64>,
    gesture: view::Gesture,
    last_click: Option<ClickRecord>,
    requests: Vec<view::Request>,
    pending_focus: Option<String>,
    nudge_guide: Option<(String, Rect)>,
    search_query: String,
    filter_pill: filter::FilterPill,
    filter_result: filter::FilterResult,
    status: overlays::StatusInfo,
    canvas_stats: Option<CanvasStats>,
    overlay_hits: overlays::OverlayHits,
    pending_focus_search: bool,
    pending_preset: Option<String>,
    pending_shortcuts: bool,
    pending_open_presets: bool,
    pending_search_enter: bool,
    keys_suppressed: bool,
}

impl Canvas {
    /// Draw into all the space left in `ui` and return what the user did.
    pub fn show(&mut self, ui: &mut egui::Ui, input: &CanvasInput<'_>) -> Vec<CanvasAction> {
        let mut actions: Vec<CanvasAction> = Vec::new();
        let now_ms = if input.now_ms.is_finite() {
            input.now_ms
        } else {
            0.0
        };

        let avail = ui.available_size();
        let avail = egui::vec2(safe_extent(avail.x), safe_extent(avail.y));
        let (view_rect, _) = ui.allocate_exact_size(avail, egui::Sense::hover());
        let view_min = view_rect.min;
        let view_w = view_rect.width() as f64;
        let view_h = view_rect.height() as f64;
        let view_valid = view_w > 0.0 && view_h > 0.0;

        let line_scroll_speed = ui
            .ctx()
            .options(|options| options.input_options.line_scroll_speed);
        let keys = !self.keys_suppressed;
        let snapshot = ui.ctx().input(|i| {
            let wheel_factor = raw_wheel_zoom(i, line_scroll_speed);
            let pinch_factor = view::clamped_zoom_factor(f64::from(i.zoom_delta()));
            let zoom_factor = wheel_factor * pinch_factor;
            FrameSnapshot {
                pointer_pos: i
                    .pointer
                    .latest_pos()
                    .filter(|p| p.x.is_finite() && p.y.is_finite()),
                press_origin: i
                    .pointer
                    .press_origin()
                    .filter(|p| p.x.is_finite() && p.y.is_finite()),
                primary_pressed: i.pointer.button_pressed(egui::PointerButton::Primary),
                primary_released: i.pointer.button_released(egui::PointerButton::Primary),
                primary_down: i.pointer.button_down(egui::PointerButton::Primary),
                middle_pressed: i.pointer.button_pressed(egui::PointerButton::Middle),
                middle_released: i.pointer.button_released(egui::PointerButton::Middle),
                middle_down: i.pointer.button_down(egui::PointerButton::Middle),
                shift: i.modifiers.shift,
                alt: i.modifiers.alt,
                zoom_factor,
                scroll_delta: i.smooth_scroll_delta(),
                is_scrolling: i.is_scrolling(),
                window_focused: i.focused,
                left: keys && i.key_pressed(egui::Key::ArrowLeft),
                right: keys && i.key_pressed(egui::Key::ArrowRight),
                up: keys && i.key_pressed(egui::Key::ArrowUp),
                down: keys && i.key_pressed(egui::Key::ArrowDown),
                enter: keys && i.key_pressed(egui::Key::Enter),
                space: keys && i.key_pressed(egui::Key::Space),
            }
        });

        self.has_selection = input.selected.is_some();
        let tree_changes = self.sync_trees(input);
        let view_changed = self.view.set_size(view_w, view_h);
        if view_changed {
            self.view.covered_top = self.filter_bar_bottom(ui.ctx(), view_rect, input);
        }
        let node_dragging = matches!(&self.gesture, view::Gesture::Node { .. });
        if view_changed && !node_dragging && self.laid_out && self.current_view() != self.last_view
        {
            self.layout_dirty = true;
        }
        let layout_pending = self.layout_dirty;
        if self.layout_dirty {
            self.recompute_layout();
        }
        if let Some(hide_at) = self.guides_hide_at_ms
            && now_ms >= hide_at
        {
            self.clear_guides();
        }

        let has_minimap = input.show_minimap && !self.positions.is_empty();
        let minimap_changed = has_minimap != self.view.has_minimap;
        self.view.has_minimap = has_minimap;

        if self.can_apply_requests() {
            let requests = std::mem::take(&mut self.requests);
            for request in requests {
                self.try_apply_request(request);
            }
        }

        if self.can_apply_requests() {
            let selected_id = input.selected.filter(|id| self.positions.get(id).is_some());
            let selected_changed = self.view.last_selected.as_deref() != selected_id;
            let selected_rect = selected_id.and_then(|id| self.positions.get(id));
            let node_dragging = matches!(&self.gesture, view::Gesture::Node { .. });
            if (selected_changed || (view_changed && !node_dragging))
                && let Some(rect) = selected_rect
            {
                self.view.transform = view::reveal_for_rect(
                    self.view.transform,
                    rect,
                    self.view.view_w,
                    self.view.view_h,
                );
            }
            if selected_changed {
                self.view.last_selected = selected_id.map(str::to_owned);
            }
            let has_content = !self.positions.is_empty() || self.lanes.contains_key(PROCESS_LANE);
            // Like the page, only inspect the bounds when trees, layout or view size changed;
            // a pure redraw must not undo a Tab reveal.
            let layout_changed = tree_changes.trees_changed || layout_pending || view_changed;
            let fit_bounds = self.get_fit_bounds();
            let outside = has_content
                && layout_changed
                && fit_bounds.w > 0.0
                && fit_bounds.h > 0.0
                && view::is_bounds_outside_viewport(
                    &fit_bounds,
                    self.view.transform,
                    self.view.view_w,
                    self.view.view_h,
                );
            if view::should_fit(
                has_content,
                self.view.following,
                selected_id.is_some(),
                node_dragging,
                tree_changes.node_ids_changed,
                outside,
                view_changed || minimap_changed,
            ) {
                self.apply_fit_now();
            }
        }

        let painter = ui.painter().with_clip_rect(view_rect);

        let mut drew_running = false;
        let mut running_time_visible = false;
        let mut used_wheel = false;
        let mut wheel_can_use = false;
        let mut focus_requested = false;

        if view_valid {
            // Hit-test ownership: egui stores widgets in painting order per layer and, on ties,
            // hit_test.rs picks the last (top-most) one. A resizable Panel::right registers its
            // resize handle on the shared background layer before the central panel, with a rect
            // expanded by `resize_grab_radius_side` into the canvas (panel.rs lines 1138-1144).
            // A full-view canvas drag widget registered later would therefore outrank that handle
            // in the overlap, and a click-only node under the strip would still lose its drag to
            // the panel. We shrink every canvas interaction rect by that grab radius so the strip
            // stays with the panel, and keep the canvas background non-focusable so Tab only
            // visits the nodes and their collapse buttons.
            let grab = if ui.style().interaction.resize_grab_radius_side.is_finite() {
                ui.style().interaction.resize_grab_radius_side.max(0.0)
            } else {
                0.0
            };
            let interaction_rect = view_rect.shrink(grab);
            let background_id = ui.make_persistent_id("canvas-background");
            let background_response = ui.interact(
                interaction_rect,
                background_id,
                egui::Sense::CLICK | egui::Sense::DRAG,
            );
            // Response flags come from egui's hit test on the previous pass's widget rects:
            // `is_pointer_button_down_on` (plus `clicked` for a same-pass press+release) decides
            // which widget owns a press, and `contains_pointer` drives hover and wheel. Higher
            // area layers (tooltips, menus, popups) are rejected separately by
            // `rect_contains_pointer` and `covered_by_area_above`, because non-interactable
            // tooltips are skipped by egui's own layer lookup.
            let canvas_layer_ok = snapshot.pointer_pos.is_some_and(|pointer_pos| {
                ui.rect_contains_pointer(view_rect)
                    && !covered_by_area_above(ui, pointer_pos)
                    && !self.pointer_over_overlay(pointer_pos)
            });
            let minimap_rect_opt = if input.show_minimap && !self.positions.is_empty() {
                Some(minimap::minimap_rect(view_rect))
            } else {
                None
            };
            let over_minimap = snapshot.pointer_pos.is_some_and(|p| {
                minimap_rect_opt.is_some_and(|minimap_rect| minimap_rect.contains(p))
            });
            let wheel_over_canvas =
                canvas_layer_ok && background_response.contains_pointer() && !over_minimap;
            wheel_can_use = wheel_over_canvas
                && !self.positions.is_empty()
                && !matches!(&self.gesture, view::Gesture::Node { .. });

            // Wheel pans; Ctrl/Cmd + wheel and pinch zoom around the pointer.
            // Sign rule: WheelEvent.deltaY is positive when scrolling down and the page subtracts
            // it, while egui's smooth_scroll_delta is positive when the content should move down
            // (and positive X moves right), so the port adds egui's delta.
            if wheel_can_use {
                let zoom_factor = snapshot.zoom_factor;
                if zoom_factor.is_finite() && zoom_factor > 0.0 && (zoom_factor - 1.0).abs() > 1e-6
                {
                    if let Some(p) = snapshot.pointer_pos {
                        self.view.following = false;
                        let local = Point {
                            x: (p.x - view_min.x) as f64,
                            y: (p.y - view_min.y) as f64,
                        };
                        let next_scale = self.view.transform.scale * zoom_factor;
                        self.view.transform = zoom_at_point(self.view.transform, next_scale, local);
                        used_wheel = true;
                    }
                } else if snapshot.scroll_delta.x != 0.0 || snapshot.scroll_delta.y != 0.0 {
                    self.view.following = false;
                    self.view.transform.x += snapshot.scroll_delta.x as f64;
                    self.view.transform.y += snapshot.scroll_delta.y as f64;
                    used_wheel = true;
                }
            }

            let scale_f = self.view.transform.scale as f32;
            let scale_ok = self.view.transform.scale.is_finite()
                && self.view.transform.scale > 0.0
                && scale_f.is_finite()
                && scale_f > 0.0;
            let mut visible_nodes: Vec<VisibleNode<'_>> = Vec::new();
            let mut all_responses: Vec<(String, egui::Response, Option<egui::Response>)> =
                Vec::new();
            if scale_ok {
                for tree in input.trees {
                    for node in &tree.nodes {
                        let Some(world_rect) = self.positions.get(&node.id) else {
                            continue;
                        };
                        let Some(screen_rect) =
                            paint::rect_to_screen(view_min, self.view.transform, world_rect)
                        else {
                            continue;
                        };
                        if !screen_rect.is_finite() {
                            continue;
                        }
                        let visible = screen_rect.intersects(view_rect);
                        let node_egui_id = ui.make_persistent_id(("canvas-node", node.id.as_str()));
                        let node_interact = if visible {
                            screen_rect.intersect(interaction_rect)
                        } else {
                            screen_rect
                        };
                        let node_response =
                            ui.interact(node_interact, node_egui_id, egui::Sense::click_and_drag());
                        let label = if node.kind == crate::state::NodeKind::Process {
                            format!(
                                "{} {}, {}, {}, {}",
                                node::role_name(node.role),
                                node.title,
                                node.provenance,
                                node.subtitle,
                                node.status_text
                            )
                        } else {
                            format!(
                                "{} {}, {}",
                                node::role_name(node.role),
                                node.title,
                                node.status_text
                            )
                        };
                        node_response.widget_info(|| {
                            egui::WidgetInfo::labeled(egui::Role::Button, true, label.clone())
                        });
                        let mut collapse: Option<node::CollapseButton> = None;
                        let mut collapse_response: Option<egui::Response> = None;
                        if visible {
                            let collapsed = input.hidden_counts.contains_key(&node.id);
                            let hidden = input.hidden_counts.get(&node.id).copied().unwrap_or(0);
                            let child_count = self.child_counts.get(&node.id).copied().unwrap_or(0);
                            collapse = node::build_collapse_button(
                                &painter,
                                screen_rect,
                                scale_f,
                                collapsed,
                                hidden,
                                child_count,
                                input.palette,
                            );
                            if let Some(button) = &collapse {
                                let button_id =
                                    ui.make_persistent_id(("canvas-collapse", node.id.as_str()));
                                let button_interact = button.hit_rect.intersect(interaction_rect);
                                let response =
                                    ui.interact(button_interact, button_id, egui::Sense::click());
                                let title = button.title.clone();
                                response.widget_info(|| {
                                    egui::WidgetInfo::labeled(
                                        egui::Role::Button,
                                        true,
                                        title.clone(),
                                    )
                                });
                                collapse_response = Some(response);
                            }
                        }
                        all_responses.push((
                            node.id.clone(),
                            node_response.clone(),
                            collapse_response.clone(),
                        ));
                        if visible {
                            visible_nodes.push(VisibleNode {
                                info: NodeInfo {
                                    node,
                                    screen_rect,
                                    collapse,
                                },
                                node_response,
                                collapse_response,
                            });
                        }
                    }
                }
            }

            // Keyboard focus and Tab reveal for each node, including off-screen ones.
            for (node_id, response, collapse_response) in &all_responses {
                if response.gained_focus()
                    && matches!(
                        response.focused_via(),
                        Some(egui::FocusDirection::Next | egui::FocusDirection::Previous)
                    )
                    && let Some(rect) = self.positions.get(node_id)
                {
                    self.view.transform = view::reveal_for_rect(
                        self.view.transform,
                        rect,
                        self.view.view_w,
                        self.view.view_h,
                    );
                }
                if response.has_focus() {
                    let node_egui_id = ui.make_persistent_id(("canvas-node", node_id.as_str()));
                    let arrows = snapshot.left || snapshot.right || snapshot.up || snapshot.down;
                    ui.ctx().memory_mut(|memory| {
                        memory.set_focus_lock_filter(
                            node_egui_id,
                            egui::EventFilter {
                                tab: false,
                                horizontal_arrows: true,
                                vertical_arrows: true,
                                escape: false,
                            },
                        );
                        if arrows {
                            memory.move_focus(egui::FocusDirection::None);
                        }
                    });
                    if arrows && let Some(rect) = self.positions.get(node_id) {
                        self.view.following = false;
                        let next = view::nudge_rect(
                            rect,
                            snapshot.left,
                            snapshot.right,
                            snapshot.up,
                            snapshot.down,
                            snapshot.shift,
                        );
                        self.placed.insert(
                            node_id.to_string(),
                            Point {
                                x: next.x,
                                y: next.y,
                            },
                        );
                        self.layout_dirty = true;
                        self.guides.clear();
                        self.guides_hide_at_ms = None;
                        self.nudge_guide = Some((node_id.to_string(), next));
                    }
                    if snapshot.enter || snapshot.space {
                        actions.push(CanvasAction::Select(node_id.to_string()));
                        if input.selected != Some(node_id.as_str())
                            && let Some(rect) = self.positions.get(node_id)
                        {
                            self.view.transform = view::reveal_for_rect(
                                self.view.transform,
                                rect,
                                self.view.view_w,
                                self.view.view_h,
                            );
                        }
                    }
                }
                if let Some(collapse) = collapse_response
                    && collapse.has_focus()
                    && (snapshot.enter || snapshot.space)
                {
                    actions.push(CanvasAction::ToggleCollapse(node_id.to_string()));
                }
            }

            if self.layout_dirty {
                self.recompute_layout();
            }
            if let Some((node_id, fallback)) = self.nudge_guide.take() {
                let rect = self.positions.get(&node_id).unwrap_or(fallback);
                let aligned =
                    compute_alignment_guides(node_id.as_str(), rect, &self.positions, 2.0, false);
                self.guides = aligned.guides;
                self.guides_hide_at_ms = Some(now_ms + view::GUIDE_HIDE_MS);
            }

            self.overlay_hits = overlays::OverlayHits::default();
            let stats = self
                .canvas_stats
                .unwrap_or_else(|| overlays::collect_canvas_stats(input.trees));
            let empty = self.positions.is_empty() && !self.lane_state_visible();
            if empty {
                self.show_empty(ui.ctx(), view_rect, input.palette);
            }
            let (escape_clear_selection, next_sources) = self.show_filter_bar(
                ui.ctx(),
                view_rect,
                input.palette,
                input.trees,
                input.canvas_sources,
                &input.process_summary,
            );
            if escape_clear_selection {
                actions.push(CanvasAction::ClearSelection);
            }
            if let Some(next) = next_sources {
                actions.push(CanvasAction::SetCanvasSources(next));
            }
            self.show_hud(ui.ctx(), view_rect, input.palette, &stats);
            if self.pending_search_enter {
                self.pending_search_enter = false;
                if let Some(first) = self.filter_result.ids.first().cloned() {
                    self.locate(&first);
                    actions.push(CanvasAction::Select(first));
                }
            }
            self.capture_shortcuts(ui.ctx());

            let canvas_layer_ok = snapshot.pointer_pos.is_some_and(|pointer_pos| {
                ui.rect_contains_pointer(view_rect)
                    && !covered_by_area_above(ui, pointer_pos)
                    && !self.pointer_over_overlay(pointer_pos)
            });
            // Hover follows the same egui hit test as presses. The minimap keeps its own pointer
            // priority, and higher area layers were already rejected by canvas_layer_ok.
            let hover_layer_ok = canvas_layer_ok && !over_minimap;
            let mut hover_flags: HashMap<String, (bool, bool)> = HashMap::new();
            if hover_layer_ok {
                for visible in &visible_nodes {
                    let hovered = visible.node_response.contains_pointer();
                    let collapse_hovered = visible
                        .collapse_response
                        .as_ref()
                        .is_some_and(|response| response.contains_pointer());
                    hover_flags.insert(visible.info.node.id.clone(), (hovered, collapse_hovered));
                }
            }

            let pointer_frame = view::PointerFrame {
                pos: snapshot.pointer_pos.map(point_from_pos2),
                press_origin: snapshot.press_origin.map(point_from_pos2),
                primary_pressed: snapshot.primary_pressed,
                primary_released: snapshot.primary_released,
                primary_down: snapshot.primary_down,
                middle_pressed: snapshot.middle_pressed,
                middle_released: snapshot.middle_released,
                middle_down: snapshot.middle_down,
                shift: snapshot.shift,
                alt: snapshot.alt,
                time_ms: now_ms,
            };
            self.handle_pointer(
                &pointer_frame,
                &visible_nodes,
                minimap_rect_opt,
                canvas_layer_ok,
                &background_response,
                &mut actions,
            );
            if self.layout_dirty {
                self.recompute_layout();
            }
            if let Some(id) = self.pending_focus.take() {
                let egui_id = ui.make_persistent_id(("canvas-node", id.as_str()));
                ui.ctx().memory_mut(|memory| memory.request_focus(egui_id));
                focus_requested = true;
            }

            painter.rect_filled(view_rect, 0.0, input.palette.bg_canvas);
            paint::draw_grid(
                &painter,
                view_rect,
                view_min,
                self.view.transform,
                input.palette,
            );
            if self.lane_state_visible()
                && let Some(lane) = self.lanes.get(PROCESS_LANE).cloned()
            {
                let lane_tree = input
                    .trees
                    .iter()
                    .find(|tree| tree.lane.as_deref() == Some(PROCESS_LANE));
                let has_sessions = input.trees.iter().any(|tree| {
                    tree.lane.as_deref() != Some(PROCESS_LANE) && !tree.nodes.is_empty()
                });
                let message = lane_tree.map(|tree| tree.message.as_str()).unwrap_or("");
                paint::draw_process_lane_state(
                    &painter,
                    view_rect,
                    view_min,
                    self.view.transform,
                    Rect {
                        x: lane.x,
                        y: lane.y,
                        w: lane.w,
                        h: lane.h,
                    },
                    &lane.state,
                    message,
                    has_sessions,
                    input.palette,
                );
            }

            let draw_infos = self.build_visible_infos(
                input.trees,
                input.hidden_counts,
                input.palette,
                &painter,
                view_min,
                view_rect,
            );
            if !self.positions.is_empty() {
                drew_running = edges::draw_edges(
                    &painter,
                    view_rect,
                    view_min,
                    self.view.transform,
                    &self.edges,
                    input.palette,
                    now_ms,
                );
            }

            let dragged_id: Option<String> = match &self.gesture {
                view::Gesture::Node {
                    node_id,
                    moved: true,
                    ..
                } => Some(node_id.clone()),
                _ => None,
            };
            let mut draw_order: Vec<usize> = (0..draw_infos.len()).collect();
            if let Some(dragged) = dragged_id.as_deref()
                && let Some(position) = draw_infos.iter().position(|info| info.node.id == dragged)
            {
                draw_order.retain(|&index| index != position);
                draw_order.push(position);
            }
            for &index in &draw_order {
                let Some(info) = draw_infos.get(index) else {
                    continue;
                };
                if !info.screen_rect.intersects(view_rect) {
                    continue;
                }
                let node_egui_id = ui.make_persistent_id(("canvas-node", info.node.id.as_str()));
                let focused = snapshot.window_focused
                    && ui.ctx().memory(|memory| memory.has_focus(node_egui_id));
                let keyboard_focused = focused
                    && ui.ctx().memory(|memory| {
                        matches!(
                            memory.focused_via(),
                            Some(
                                egui::FocusDirection::Next
                                    | egui::FocusDirection::Previous
                                    | egui::FocusDirection::Up
                                    | egui::FocusDirection::Down
                                    | egui::FocusDirection::Left
                                    | egui::FocusDirection::Right
                            )
                        )
                    });
                let collapse_focused = if info.collapse.is_some() {
                    let collapse_id =
                        ui.make_persistent_id(("canvas-collapse", info.node.id.as_str()));
                    snapshot.window_focused
                        && ui.ctx().memory(|memory| memory.has_focus(collapse_id))
                } else {
                    false
                };
                let (hovered, collapse_hovered) = hover_flags
                    .get(info.node.id.as_str())
                    .copied()
                    .unwrap_or((false, false));
                let matched = self.filter_result.active
                    && self.filter_result.matches.contains(info.node.id.as_str());
                let dimmed = self.filter_result.active && !matched;
                let flags = node::NodePaintFlags {
                    selected: input.selected == Some(info.node.id.as_str()),
                    hovered,
                    keyboard_focused,
                    collapse_hovered,
                    collapse_focused,
                    dimmed,
                    matched,
                };
                node::draw_node(
                    &painter,
                    view_rect,
                    info.screen_rect,
                    self.view.transform.scale as f32,
                    info.node,
                    input.palette,
                    now_ms,
                    info.collapse.as_ref(),
                    flags,
                );
            }

            paint::draw_guides(
                &painter,
                view_min,
                self.view.transform,
                &self.guides,
                input.palette,
            );

            if let Some(minimap_rect) = minimap_rect_opt {
                let fit_bounds = self.get_fit_bounds();
                minimap::draw_minimap(
                    &painter,
                    minimap_rect,
                    &self.positions,
                    &fit_bounds,
                    self.view.transform,
                    self.view.view_w,
                    self.view.view_h,
                    input.palette,
                    &self.running_ids,
                    &self.process_ids,
                );
            }

            let compact = self.view.transform.scale < view::MIN_TEXT_SCALE;
            if !compact {
                'nodes: for tree in input.trees {
                    for node_data in &tree.nodes {
                        if node_data.running
                            && node_data.started_at != 0.0
                            && node_data.started_at.is_finite()
                            && let Some(world_rect) = self.positions.get(&node_data.id)
                            && let Some(screen_rect) =
                                paint::rect_to_screen(view_min, self.view.transform, world_rect)
                            && screen_rect.intersects(view_rect)
                        {
                            running_time_visible = true;
                            break 'nodes;
                        }
                    }
                }
            }
        }

        let ctx = ui.ctx();
        if drew_running {
            let wait_ms = dash_repaint_wait_ms(now_ms);
            ctx.request_repaint_after(Duration::from_secs_f64(wait_ms / 1000.0));
        } else if running_time_visible {
            ctx.request_repaint_after(Duration::from_millis(REPAINT_TIMER_MS));
        }
        if used_wheel || (snapshot.is_scrolling && wheel_can_use) {
            ctx.request_repaint();
        }
        if let Some(hide_at) = self.guides_hide_at_ms {
            let remaining = hide_at - now_ms;
            if remaining.is_finite() && remaining > 0.0 {
                let seconds = (remaining / 1000.0).min(3600.0);
                ctx.request_repaint_after(Duration::from_secs_f64(seconds));
            }
        }
        if focus_requested {
            ctx.request_repaint();
        }

        actions
    }

    /// Fit all trees and follow them from now on.
    pub fn fit(&mut self) {
        self.view.following = true;
        self.try_apply_request(view::Request::Fit);
    }

    /// Fit once after the next tree layout, for a source tab change.
    pub fn fit_after_change(&mut self) {
        self.view.following = true;
        self.requests
            .retain(|request| *request != view::Request::Fit);
        self.requests.insert(0, view::Request::Fit);
    }

    /// Forget dragged positions, lay out again and fit.
    pub fn auto_arrange(&mut self) {
        self.placed.clear();
        self.anchors.clear();
        self.clear_guides();
        self.layout_dirty = true;
        self.view.following = true;
        self.try_apply_request(view::Request::AutoArrange);
    }

    /// Zoom around the centre of the view. The buttons use 1.15 and 1 / 1.15.
    pub fn zoom_by(&mut self, factor: f64) {
        if !factor.is_finite() || factor <= 0.0 {
            return;
        }
        self.view.following = false;
        self.try_apply_request(view::Request::ZoomBy(factor));
    }

    pub fn reset_zoom(&mut self) {
        self.view.following = false;
        self.try_apply_request(view::Request::ResetZoom);
    }

    pub fn center_on_tree(&mut self, session_key: &str) {
        self.try_apply_request(view::Request::CenterOnTree(session_key.to_string()));
    }

    /// Fit the whole process lane, including its empty-state card when no processes exist.
    /// Returns false when there is no process lane to focus.
    pub fn focus_process_lane(&mut self) -> bool {
        if !self.laid_out || !self.view.is_valid() {
            if self.layout_lane.is_some() || !self.laid_out {
                self.requests.push(view::Request::FocusProcessLane);
                return true;
            }
            return false;
        }
        self.apply_focus_process_lane_now()
    }

    /// The zoom level for the toolbar, e.g. 100.
    pub fn zoom_percent(&self) -> i32 {
        let scale = self.view.transform.scale;
        let scale = if scale.is_finite() { scale } else { 1.0 };
        view::js_round(scale * 100.0) as i32
    }

    #[cfg(test)]
    pub fn position_of(&self, id: &str) -> Option<Rect> {
        self.positions.get(id)
    }

    #[cfg(test)]
    pub fn lane_layout(&self, lane: &str) -> Option<&LaneLayout> {
        self.lanes.get(lane)
    }

    #[cfg(test)]
    pub fn placed_at(&self, id: &str) -> Option<Point> {
        self.placed.get(id).copied()
    }

    /// Node bounds plus the empty lane state card, so fit and the minimap show loading/empty lanes.
    pub fn get_fit_bounds(&self) -> Bounds {
        let node_bounds = self.bounds;
        let Some(lane) = self.lanes.get(PROCESS_LANE) else {
            return node_bounds;
        };
        let lane_valid = lane.w.is_finite() && lane.w > 0.0 && lane.h.is_finite() && lane.h > 0.0;
        if !lane.empty || !lane_valid {
            return node_bounds;
        }
        let node_valid = node_bounds.w.is_finite()
            && node_bounds.w > 0.0
            && node_bounds.h.is_finite()
            && node_bounds.h > 0.0;
        if !node_valid {
            return Bounds {
                x: lane.x,
                y: lane.y,
                w: lane.w,
                h: lane.h,
                min_x: lane.x,
                min_y: lane.y,
                max_x: lane.x + lane.w,
                max_y: lane.y + lane.h,
            };
        }
        let min_x = node_bounds.min_x.min(lane.x);
        let min_y = node_bounds.min_y.min(lane.y);
        let max_x = node_bounds.max_x.max(lane.x + lane.w);
        let max_y = node_bounds.max_y.max(lane.y + lane.h);
        Bounds {
            x: min_x,
            y: min_y,
            w: max_x - min_x,
            h: max_y - min_y,
            min_x,
            min_y,
            max_x,
            max_y,
        }
    }

    /// The state card of an empty lane. Without any session the start panel shows instead, unless the
    /// source tabs emptied the lane.
    fn lane_state_visible(&self) -> bool {
        let has_sessions = self.layout_trees.iter().any(|tree| !tree.nodes.is_empty());
        (has_sessions || self.last_lane_filtered)
            && self.lanes.get(PROCESS_LANE).is_some_and(|lane| lane.empty)
    }

    /// Whether the view moves by itself to keep every tree visible.
    pub fn is_following(&self) -> bool {
        self.view.following
    }

    /// Update the active preset pill. An empty or `none` preset shows `No preset`; `low`,
    /// `medium` and `high` are shown with their page labels. The chat and running counts are
    /// kept for shell compatibility; the HUD shows visible node stats instead.
    pub fn set_status(&mut self, stats: CanvasStats, preset: &str) {
        if self.status.preset != preset {
            preset.clone_into(&mut self.status.preset);
        }
        self.canvas_stats = Some(stats);
    }

    /// While the shortcuts dialog is open, keys must not move or select nodes or press overlays.
    pub fn set_keys_suppressed(&mut self, suppressed: bool) {
        self.keys_suppressed = suppressed;
    }

    /// Focus the filter search box on the next frame and select its current text, like `/`.
    pub fn focus_search(&mut self) {
        self.pending_focus_search = true;
    }

    /// Clear the search text. Returns whether there was anything to clear.
    pub fn clear_search(&mut self) -> bool {
        let had_text = !self.search_query.is_empty();
        self.search_query.clear();
        had_text
    }

    /// Take the preset id chosen on the empty canvas (`low`, `medium` or `high`).
    pub fn take_preset(&mut self) -> Option<String> {
        self.pending_preset.take()
    }

    /// Take whether the `?` HUD button or the `?` key asked for the shortcuts dialog.
    pub fn take_shortcuts(&mut self) -> bool {
        std::mem::take(&mut self.pending_shortcuts)
    }

    /// Take whether the HUD preset pill asked to open the Presets & Pipeline page.
    pub fn take_open_presets(&mut self) -> bool {
        std::mem::take(&mut self.pending_open_presets)
    }

    /// Centre the view on one node without changing the zoom, like the inspector's Locate.
    pub fn locate(&mut self, id: &str) {
        if !self.laid_out || !self.view.is_valid() {
            if self.positions.get(id).is_some() || !self.laid_out {
                self.requests
                    .push(view::Request::CenterOnNode(id.to_string()));
            }
            return;
        }
        self.apply_locate_now(id);
    }

    /// Forget a node's dragged position and put it back where the layout wants it.
    pub fn reset_position(&mut self, id: &str) {
        self.clear_guides();
        self.placed.remove(id);
        if let view::Gesture::Node { node_id, .. } = &self.gesture
            && node_id == id
        {
            self.gesture = view::Gesture::None;
        }
        self.layout_dirty = true;
        if self.laid_out {
            self.recompute_layout();
        }
    }

    fn can_apply_requests(&self) -> bool {
        self.view.is_valid() && self.laid_out
    }

    fn clear_guides(&mut self) {
        self.guides.clear();
        self.guides_hide_at_ms = None;
    }

    fn recompute_layout(&mut self) {
        #[cfg(test)]
        {
            self.layout_recomputes += 1;
        }
        let view = self.current_view();
        self.last_view = view;
        let layout = compute_layout_with_lane(
            &self.layout_trees,
            self.layout_lane.as_ref(),
            &self.placed,
            &self.sizes,
            &self.anchors,
            view,
        );
        self.positions = layout.positions;
        self.edges = layout.edges;
        self.bounds = layout.bounds;
        self.anchors = layout.anchors;
        self.lanes = layout.lanes;
        self.session_bounds = layout.session_bounds;
        self.laid_out = true;
        self.layout_dirty = false;
    }

    /// The room for nodes at normal size, or `None` while the canvas is hidden. The inspector next to a selected
    /// node does not count, so that a click on a node never rearranges the chats.
    fn current_view(&self) -> Option<Size> {
        if self.has_selection && self.last_view.is_some() {
            return self.last_view;
        }
        if !self.view.is_valid() {
            return None;
        }
        Some(Size {
            w: (self.view.view_w - PADDING * 2.0).max(NODE_W),
            h: (self.view.view_h - PADDING * 2.0).max(NODE_H),
        })
    }

    fn layout_node_of(node: &Node) -> LayoutNode {
        LayoutNode {
            id: node.id.clone(),
            parent_id: node.parent_id.clone(),
            running: node.running,
        }
    }

    fn sync_trees(&mut self, input: &CanvasInput<'_>) -> TreeChanges {
        let next_sizes: HashMap<String, Size> = input
            .trees
            .iter()
            .flat_map(|tree| tree.nodes.iter())
            .map(|node| (node.id.clone(), node::measure_size(node)))
            .collect();
        let session_trees: Vec<&Tree> = input
            .trees
            .iter()
            .filter(|tree| tree.lane.as_deref() != Some(PROCESS_LANE))
            .collect();
        let lane_tree = input
            .trees
            .iter()
            .find(|tree| tree.lane.as_deref() == Some(PROCESS_LANE));
        let next_lane = lane_tree.map(|tree| LayoutLane {
            key: tree.key.clone(),
            state: tree
                .state
                .map(|state| state.id().to_owned())
                .unwrap_or_default(),
            refreshing: tree.refreshing,
            nodes: tree.nodes.iter().map(Self::layout_node_of).collect(),
        });
        let next_lane_filtered = lane_tree.is_some_and(|tree| tree.filtered);
        let changed = !self.laid_out
            || !trees_match(&session_trees, &self.layout_trees, &self.tree_keys)
            || next_lane != self.layout_lane
            || next_lane_filtered != self.last_lane_filtered
            || next_sizes != self.sizes;
        if !changed {
            return TreeChanges::default();
        }
        self.sizes = next_sizes;
        self.layout_lane = next_lane;
        self.last_lane_filtered = next_lane_filtered;
        self.tree_keys = session_trees
            .iter()
            .map(|tree| {
                (
                    tree.key.clone(),
                    tree.nodes.iter().map(|node| node.id.clone()).collect(),
                )
            })
            .collect();
        let next_trees: Vec<LayoutTree> = session_trees
            .iter()
            .map(|tree| LayoutTree {
                root_id: tree.root_id.clone().unwrap_or_default(),
                nodes: tree.nodes.iter().map(Self::layout_node_of).collect(),
            })
            .collect();
        self.layout_trees = next_trees;

        let mut session_ids: HashSet<String> = HashSet::new();
        for tree in &self.layout_trees {
            for node in &tree.nodes {
                session_ids.insert(node.id.clone());
            }
        }
        let mut ids = session_ids.clone();
        if let Some(lane) = &self.layout_lane {
            for node in &lane.nodes {
                ids.insert(node.id.clone());
            }
        }
        // Like the page's `nextNodes`, keep anchors only for nodes that still exist.
        self.anchors.retain(|id, _| ids.contains(id));
        // A vanished process must not leave a stale manual placement behind.
        let stale_processes: Vec<String> = self
            .placed
            .keys()
            .filter(|id| id.starts_with("process:") && !ids.contains(*id) && !next_lane_filtered)
            .cloned()
            .collect();
        for id in stale_processes {
            self.placed.remove(&id);
        }
        // Keep `placed` for missing nodes: collapsed or hidden helpers can come back, and
        // only Auto arrange forgets a dragged position.
        let click_gone = match &self.last_click {
            Some(click) => !ids.contains(&click.node_id),
            None => false,
        };
        if click_gone {
            self.last_click = None;
        }
        let gesture_node_gone = match &self.gesture {
            view::Gesture::Node { node_id, .. } | view::Gesture::Collapse { node_id } => {
                !ids.contains(node_id)
            }
            _ => false,
        };
        if gesture_node_gone {
            self.gesture = view::Gesture::None;
            self.nudge_guide = None;
            self.clear_guides();
        }
        // A drag keeps its live spot while trees stream in, like update() in the page.
        if !gesture_node_gone
            && let view::Gesture::Node {
                node_id,
                moved: true,
                ..
            } = &self.gesture
            && let Some(rect) = self.positions.get(node_id)
        {
            let node_id = node_id.clone();
            self.placed.insert(
                node_id,
                Point {
                    x: rect.x,
                    y: rect.y,
                },
            );
        }

        let mut child_counts: HashMap<String, usize> = HashMap::new();
        let mut running_ids: HashSet<String> = HashSet::new();
        let mut process_ids: HashSet<String> = HashSet::new();
        for tree in &self.layout_trees {
            for node in &tree.nodes {
                if node.running {
                    running_ids.insert(node.id.clone());
                }
                if let Some(parent_id) = &node.parent_id
                    && parent_id != &node.id
                    && ids.contains(parent_id)
                {
                    *child_counts.entry(parent_id.to_string()).or_insert(0) += 1;
                }
            }
        }
        if let Some(lane) = &self.layout_lane {
            for node in &lane.nodes {
                process_ids.insert(node.id.clone());
                if node.running {
                    running_ids.insert(node.id.clone());
                }
            }
        }
        self.child_counts = child_counts;
        self.running_ids = running_ids;
        self.process_ids = process_ids;

        let mut keys: Vec<&str> = ids.iter().map(|id| id.as_str()).collect();
        keys.sort_unstable();
        let mut signature = keys.join(",");
        if ids.is_empty()
            && let Some(lane) = lane_tree
        {
            let state = lane.state.map(|state| state.id()).unwrap_or("empty");
            signature.push_str(&format!("|lane:{state}"));
        }
        let node_ids_changed = signature != self.last_node_sig;
        self.last_node_sig = signature;
        self.layout_dirty = true;
        TreeChanges {
            trees_changed: true,
            node_ids_changed,
        }
    }

    fn try_apply_request(&mut self, request: view::Request) -> bool {
        if !self.can_apply_requests() {
            self.requests.push(request);
            return false;
        }
        match request {
            view::Request::Fit => self.apply_fit_now(),
            view::Request::AutoArrange => self.apply_auto_arrange_now(),
            view::Request::ZoomBy(factor) => self.apply_zoom_by_now(factor),
            view::Request::ResetZoom => self.apply_reset_zoom_now(),
            view::Request::CenterOnTree(key) => self.apply_center_on_tree_now(&key),
            view::Request::CenterOnNode(id) => {
                self.apply_locate_now(&id);
            }
            view::Request::FocusProcessLane => {
                self.apply_focus_process_lane_now();
            }
        }
        true
    }

    fn apply_locate_now(&mut self, id: &str) -> bool {
        let Some(rect) = self.positions.get(id) else {
            return false;
        };
        if !self.view.is_valid() {
            return false;
        }
        self.view.following = false;
        self.view.transform = view::center_on_rect(
            self.view.transform,
            rect,
            self.view.view_w,
            self.view.view_h,
        );
        self.pending_focus = Some(id.to_string());
        true
    }

    fn pointer_over_overlay(&self, pos: egui::Pos2) -> bool {
        let inside = |rect: &Option<egui::Rect>| rect.is_some_and(|rect| rect.contains(pos));
        inside(&self.overlay_hits.filter_bar)
            || inside(&self.overlay_hits.hud)
            || inside(&self.overlay_hits.empty_presets)
    }

    /// Plain `/` focuses the search, and plain `?` (Shift allowed) asks for the shortcuts dialog.
    fn capture_shortcuts(&mut self, ctx: &egui::Context) {
        if self.keys_suppressed || ctx.text_edit_focused() {
            return;
        }
        let question = ctx.input_mut(consume_question_mark);
        if question {
            self.pending_shortcuts = true;
        }
        let slash = ctx.input_mut(|input| consume_plain_key(input, egui::Key::Slash));
        if slash {
            self.pending_focus_search = true;
        }
    }

    fn apply_fit_now(&mut self) {
        self.view.following = true;
        if !self.can_apply_requests() {
            return;
        }
        self.fit_to(&self.get_fit_bounds());
    }

    /// Show these bounds in the part of the view that the filter bar, the minimap and the status bar leave free.
    fn fit_to(&mut self, bounds: &Bounds) {
        let (view_w, view_h) = (self.view.view_w, self.view.view_h);
        let top = self.view.covered_top.min(view_h / 2.0);
        let mut nodes: Vec<Rect> = self.positions.iter().map(|(_, rect)| rect).collect();
        if let Some(lane) = self.lanes.get(PROCESS_LANE).filter(|lane| lane.empty) {
            nodes.push(Rect {
                x: lane.x,
                y: lane.y,
                w: lane.w,
                h: lane.h,
            });
        }
        let minimap = self
            .view
            .has_minimap
            .then(|| minimap::minimap_box(view_w, view_h));
        let hud = self.view.hud.map(|hud| Rect {
            x: view_w + hud.x,
            y: view_h + hud.y,
            ..hud
        });
        let covers: Vec<Rect> = [minimap, hud].into_iter().flatten().collect();
        self.view.transform = fit_around_covers(bounds, &nodes, view_w, view_h, top, &covers);
    }

    fn apply_focus_process_lane_now(&mut self) -> bool {
        if !self.view.is_valid() {
            return false;
        }
        let Some(lane) = self.lanes.get(PROCESS_LANE).cloned() else {
            return false;
        };
        let mut subset = Positions::default();
        if let Some(layout_lane) = &self.layout_lane {
            for node in &layout_lane.nodes {
                if let Some(rect) = self.positions.get(&node.id) {
                    subset.insert(node.id.clone(), rect);
                }
            }
        }
        let lane_bounds = if !subset.is_empty() {
            compute_bounds(&subset)
        } else if lane.w > 0.0 && lane.h > 0.0 {
            Bounds {
                x: lane.x,
                y: lane.y,
                w: lane.w,
                h: lane.h,
                min_x: lane.x,
                min_y: lane.y,
                max_x: lane.x + lane.w,
                max_y: lane.y + lane.h,
            }
        } else {
            return false;
        };
        self.view.following = false;
        self.fit_to(&lane_bounds);
        true
    }

    fn apply_auto_arrange_now(&mut self) {
        self.placed.clear();
        self.anchors.clear();
        self.clear_guides();
        self.layout_dirty = true;
        self.recompute_layout();
        self.apply_fit_now();
    }

    fn apply_zoom_by_now(&mut self, factor: f64) {
        if !factor.is_finite() || factor <= 0.0 || !self.view.is_valid() {
            return;
        }
        self.view.following = false;
        self.view.transform = view::zoom_at_center(
            self.view.transform,
            factor,
            self.view.view_w,
            self.view.view_h,
        );
    }

    fn apply_reset_zoom_now(&mut self) {
        if !self.view.is_valid() {
            return;
        }
        self.view.following = false;
        self.view.transform =
            view::reset_zoom_at_center(self.view.transform, self.view.view_w, self.view.view_h);
    }

    fn apply_center_on_tree_now(&mut self, session_key: &str) {
        if !self.view.is_valid() {
            return;
        }
        let mut found = false;
        let mut node_ids: Vec<String> = Vec::new();
        for (key, ids) in &self.tree_keys {
            if key == session_key {
                found = true;
                node_ids = ids.clone();
                break;
            }
        }
        if !found {
            return;
        }
        let mut subset = Positions::default();
        for id in &node_ids {
            if let Some(rect) = self.positions.get(id) {
                subset.insert(id.clone(), rect);
            }
        }
        if subset.is_empty() {
            return;
        }
        self.view.following = false;
        self.fit_to(&compute_bounds(&subset));
    }

    /// Layout data for the nodes that touch the view; off-screen nodes only get their focusable
    /// widgets registered above so Tab can still reach and reveal them.
    fn build_visible_infos<'a>(
        &self,
        trees: &'a [Tree],
        hidden_counts: &HashMap<String, usize>,
        palette: &Palette,
        painter: &egui::Painter,
        view_min: egui::Pos2,
        view_rect: egui::Rect,
    ) -> Vec<NodeInfo<'a>> {
        let transform = self.view.transform;
        let scale = transform.scale as f32;
        if !transform.scale.is_finite()
            || transform.scale <= 0.0
            || !scale.is_finite()
            || scale <= 0.0
        {
            return Vec::new();
        }
        let mut infos: Vec<NodeInfo<'a>> = Vec::new();
        for tree in trees {
            for node in &tree.nodes {
                let Some(world_rect) = self.positions.get(&node.id) else {
                    continue;
                };
                let Some(screen_rect) = paint::rect_to_screen(view_min, transform, world_rect)
                else {
                    continue;
                };
                if !screen_rect.is_finite() || !screen_rect.intersects(view_rect) {
                    continue;
                }
                let collapsed = hidden_counts.contains_key(&node.id);
                let hidden = hidden_counts.get(&node.id).copied().unwrap_or(0);
                let child_count = self.child_counts.get(&node.id).copied().unwrap_or(0);
                let collapse = node::build_collapse_button(
                    painter,
                    screen_rect,
                    scale,
                    collapsed,
                    hidden,
                    child_count,
                    palette,
                );
                infos.push(NodeInfo {
                    node,
                    screen_rect,
                    collapse,
                });
            }
        }
        infos
    }

    fn pan_from_minimap_at(&mut self, pointer: Point, minimap_rect: egui::Rect) {
        if self.view.view_w <= 0.0 || self.view.view_h <= 0.0 {
            return;
        }
        let meta = minimap::minimap_meta(
            &self.get_fit_bounds(),
            self.view.transform,
            self.view.view_w,
            self.view.view_h,
        );
        if !meta.map_scale.is_finite() || meta.map_scale <= 0.0 {
            return;
        }
        let mx = pointer.x - minimap_rect.left() as f64;
        let my = pointer.y - minimap_rect.top() as f64;
        self.view.following = false;
        self.view.transform = minimap::minimap_pan_transform(
            &meta,
            mx,
            my,
            self.view.view_w,
            self.view.view_h,
            self.view.transform.scale,
        );
    }

    fn register_click(&mut self, node_id: &str, pos: Point, time_ms: f64) {
        let is_double = match &self.last_click {
            Some(last) => {
                last.node_id.as_str() == node_id
                    && time_ms >= last.time_ms
                    && time_ms - last.time_ms <= DOUBLE_CLICK_MS
                    && view::hypot(pos.x - last.x, pos.y - last.y) <= DOUBLE_CLICK_DIST
            }
            None => false,
        };
        if is_double {
            self.last_click = None;
            if self.view.is_valid()
                && let Some(rect) = self.positions.get(node_id)
            {
                self.view.following = false;
                self.view.transform = view::center_on_rect(
                    self.view.transform,
                    rect,
                    self.view.view_w,
                    self.view.view_h,
                );
                self.pending_focus = Some(node_id.to_string());
            }
        } else {
            self.last_click = Some(ClickRecord {
                node_id: node_id.to_string(),
                time_ms,
                x: pos.x,
                y: pos.y,
            });
        }
    }

    fn handle_pointer(
        &mut self,
        frame: &view::PointerFrame,
        visible: &[VisibleNode<'_>],
        minimap_rect: Option<egui::Rect>,
        canvas_layer_ok: bool,
        background_response: &egui::Response,
        actions: &mut Vec<CanvasAction>,
    ) {
        if matches!(&self.gesture, view::Gesture::None)
            && self.view.is_valid()
            && canvas_layer_ok
            && (frame.primary_pressed || frame.middle_pressed)
            && let Some(pos) = frame.pos
        {
            let screen_pos = pos2_from_point(pos);
            if screen_pos.x.is_finite() && screen_pos.y.is_finite() {
                let start = frame.press_origin.unwrap_or(pos);
                let bg_owns = owns_press(background_response);
                let visible_owns_any = visible.iter().any(|node| {
                    owns_press(&node.node_response)
                        || node.collapse_response.as_ref().is_some_and(owns_press)
                });
                if frame.primary_pressed {
                    let on_minimap = minimap_rect.is_some_and(|rect| rect.contains(screen_pos));
                    if on_minimap && (bg_owns || visible_owns_any) {
                        if let Some(minimap_rect) = minimap_rect {
                            self.gesture = view::Gesture::Minimap { last: pos };
                            self.pan_from_minimap_at(pos, minimap_rect);
                        }
                    } else if let Some(node_id) = visible.iter().find_map(|node| {
                        node.collapse_response
                            .as_ref()
                            .filter(|response| owns_press(response))
                            .map(|_| node.info.node.id.clone())
                    }) {
                        self.gesture = view::Gesture::Collapse { node_id };
                    } else if let Some(node_id) = visible
                        .iter()
                        .find(|node| owns_press(&node.node_response))
                        .map(|node| node.info.node.id.clone())
                    {
                        if let Some(rect) = self.positions.get(&node_id) {
                            self.gesture = view::Gesture::Node {
                                node_id,
                                start,
                                origin: rect,
                                moved: false,
                                last: start,
                            };
                        }
                    } else if bg_owns && !self.positions.is_empty() {
                        self.gesture = view::Gesture::Pan {
                            button: view::PanButton::Primary,
                            start,
                            origin: self.view.transform,
                            moved: false,
                        };
                    }
                } else if frame.middle_pressed
                    && !visible_owns_any
                    && !minimap_rect.is_some_and(|rect| rect.contains(pos2_from_point(start)))
                    && bg_owns
                    && !self.positions.is_empty()
                {
                    self.gesture = view::Gesture::Pan {
                        button: view::PanButton::Middle,
                        start,
                        origin: self.view.transform,
                        moved: false,
                    };
                }
            }
        }

        let mut gesture = std::mem::take(&mut self.gesture);
        match &mut gesture {
            view::Gesture::None => {}
            view::Gesture::Pan {
                button,
                start,
                origin,
                moved,
            } => {
                let (down, released) = match *button {
                    view::PanButton::Primary => (frame.primary_down, frame.primary_released),
                    view::PanButton::Middle => (frame.middle_down, frame.middle_released),
                };
                if let Some(pos) = frame.pos {
                    if !*moved && view::threshold_reached(*start, pos) {
                        *moved = true;
                        self.view.following = false;
                    }
                    if *moved {
                        self.view.transform =
                            view::pan_transform(*origin, *start, pos, self.view.transform.scale);
                    }
                }
                if released || !down {
                    gesture = view::Gesture::None;
                }
            }
            view::Gesture::Node {
                node_id,
                start,
                origin,
                moved,
                last,
            } => {
                let id = node_id.as_str();
                let mut end = false;
                let mut click = false;
                if let Some(pos) = frame.pos {
                    if !*moved && view::threshold_reached(*start, pos) {
                        *moved = true;
                        self.view.following = false;
                    }
                    // Like the page, snap only when the pointer moves: a helper that appears next to
                    // a node held still must not pull it away.
                    if *moved && *last != pos {
                        *last = pos;
                        if let Some(current) = self.positions.get(id) {
                            let origin_rect = Rect {
                                x: origin.x,
                                y: origin.y,
                                w: current.w,
                                h: current.h,
                            };
                            let aligned = view::dragged_alignment(
                                id,
                                origin_rect,
                                *start,
                                pos,
                                self.view.transform.scale,
                                frame.shift,
                                frame.alt,
                                &self.positions,
                            );
                            if aligned.x != current.x || aligned.y != current.y {
                                self.positions.insert(
                                    id.to_string(),
                                    Rect {
                                        x: aligned.x,
                                        y: aligned.y,
                                        w: current.w,
                                        h: current.h,
                                    },
                                );
                                self.placed.insert(
                                    id.to_string(),
                                    Point {
                                        x: aligned.x,
                                        y: aligned.y,
                                    },
                                );
                                let edges = compute_edges(&self.layout_trees, &self.positions);
                                let bounds = compute_bounds(&self.positions);
                                self.edges = edges;
                                self.bounds = bounds;
                            }
                            self.guides = aligned.guides;
                            self.guides_hide_at_ms = None;
                        } else {
                            end = true;
                        }
                    }
                }
                if frame.primary_released || !frame.primary_down {
                    if frame.primary_released && !*moved {
                        click = true;
                    } else if *moved {
                        let bounds = compute_bounds(&self.positions);
                        self.bounds = bounds;
                        self.clear_guides();
                    }
                    end = true;
                }
                if click {
                    let id = id.to_string();
                    let click_pos = frame.pos.unwrap_or(*start);
                    actions.push(CanvasAction::Select(id.clone()));
                    self.pending_focus = Some(id.clone());
                    self.register_click(&id, click_pos, frame.time_ms);
                }
                if end {
                    gesture = view::Gesture::None;
                }
            }
            view::Gesture::Collapse { node_id } => {
                if frame.primary_released {
                    if let Some(pos) = frame.pos {
                        let screen_pos = pos2_from_point(pos);
                        let id = node_id.as_str();
                        if let Some(node) =
                            visible.iter().find(|node| node.info.node.id.as_str() == id)
                            && let Some(button) = &node.info.collapse
                            && button.hit_rect.contains(screen_pos)
                        {
                            actions.push(CanvasAction::ToggleCollapse(id.to_string()));
                        }
                    }
                    gesture = view::Gesture::None;
                } else if !frame.primary_down {
                    gesture = view::Gesture::None;
                }
            }
            view::Gesture::Minimap { last } => {
                if let Some(minimap_rect) = minimap_rect
                    && let Some(pos) = frame.pos
                    && frame.primary_down
                    && *last != pos
                {
                    self.pan_from_minimap_at(pos, minimap_rect);
                    *last = pos;
                }
                if frame.primary_released || !frame.primary_down {
                    gesture = view::Gesture::None;
                }
            }
        }
        self.gesture = gesture;
    }
}

fn safe_extent(value: f32) -> f32 {
    if value.is_finite() && value > 0.0 {
        value.min(100_000.0)
    } else {
        0.0
    }
}

fn point_from_pos2(p: egui::Pos2) -> Point {
    Point {
        x: p.x as f64,
        y: p.y as f64,
    }
}

fn pos2_from_point(p: Point) -> egui::Pos2 {
    egui::pos2(p.x as f32, p.y as f32)
}

/// Consume a plain key press (no Ctrl/Cmd, Alt or Shift) like the page's shortcut guard.
fn consume_plain_key(input: &mut egui::InputState, key: egui::Key) -> bool {
    consume_key_with(input, key, false)
}

/// `?` needs Shift on most layouts; only Ctrl/Cmd and Alt turn it off, like `app.js`.
fn consume_question_mark(input: &mut egui::InputState) -> bool {
    consume_key_with(input, egui::Key::Questionmark, true)
}

fn consume_key_with(input: &mut egui::InputState, key: egui::Key, allow_shift: bool) -> bool {
    let mut found = false;
    input.events.retain(|event| {
        let matched = matches!(
            event,
            egui::Event::Key {
                key: event_key,
                pressed: true,
                modifiers,
                ..
            } if *event_key == key
                && !modifiers.alt
                && !modifiers.ctrl
                && !modifiers.command
                && (allow_shift || !modifiers.shift)
        );
        found |= matched;
        !matched
    });
    found
}

/// Whether the response owns the press. A press and release in one pass is reported through
/// `clicked` because egui clears its potential click/drag ids on the release.
fn owns_press(response: &egui::Response) -> bool {
    response.is_pointer_button_down_on() || response.clicked()
}

/// True when a visible egui area (window, menu, popup, or even a non-interactive tooltip) above
/// the background layer covers `pos`. `Memory::layer_id_at` skips non-interactable tooltips, so
/// the area rectangles are checked directly as well.
fn covered_by_area_above(ui: &egui::Ui, pos: egui::Pos2) -> bool {
    let own_layer = ui.layer_id();
    ui.ctx().memory(|memory| {
        let areas = memory.areas();
        let mut above_own = false;
        for layer in memory.layer_ids() {
            if layer == own_layer {
                above_own = true;
                continue;
            }
            if !above_own || !areas.is_visible(&layer) {
                continue;
            }
            if let Some(rect) = memory.area_rect(layer.id)
                && rect.contains(pos)
            {
                return true;
            }
        }
        false
    })
}

/// Compare the trees with the stored layout input without cloning anything first.
fn trees_match(
    trees: &[&Tree],
    layout_trees: &[LayoutTree],
    tree_keys: &[(String, Vec<String>)],
) -> bool {
    if trees.len() != layout_trees.len() || trees.len() != tree_keys.len() {
        return false;
    }
    trees
        .iter()
        .zip(layout_trees.iter())
        .zip(tree_keys.iter())
        .all(|((tree, layout), (key, _))| {
            tree.key.as_str() == key.as_str()
                && tree.root_id.as_deref().unwrap_or("") == layout.root_id.as_str()
                && tree.nodes.len() == layout.nodes.len()
                && tree
                    .nodes
                    .iter()
                    .zip(layout.nodes.iter())
                    .all(|(node, layout_node)| {
                        node.id.as_str() == layout_node.id.as_str()
                            && node.parent_id.as_deref() == layout_node.parent_id.as_deref()
                            && node.running == layout_node.running
                    })
        })
}

/// Wait until the next dash step boundary, with a small minimum so a wake-up never lands in
/// the same instant and spins.
fn dash_repaint_wait_ms(now_ms: f64) -> f64 {
    let phase = if now_ms.is_finite() {
        now_ms.rem_euclid(edges::DASH_STEP_MS)
    } else {
        0.0
    };
    (edges::DASH_STEP_MS - phase).max(MIN_REPAINT_MS)
}
