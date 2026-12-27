//! The pan and zoom canvas with the agent trees: a port of `page/canvas.js`.

pub(crate) mod edges;
pub(crate) mod filter;
pub(crate) mod menu_popup;
pub(crate) mod minimap;
pub(crate) mod node;
mod overlays;
mod paint;
#[cfg(test)]
mod tests;
mod view;

use crate::layout::{
    Anchor, Bounds, Edge, Guide, LayoutNode, LayoutTree, NODE_H, NODE_W, PADDING, Point, Positions,
    Rect, Size, compute_alignment_guides, compute_bounds, compute_edges, compute_layout,
    fit_around_covers, zoom_at_point,
};
use crate::new_look::theme::Look;
use crate::new_look::{badge::has_just_joined, card, motion};
use crate::state::cards::{
    self, CanvasChoice, CanvasMenuOptions, CardChoice, CardMarks, CardMenuState, MenuId, MenuItem,
};
use crate::state::{CanvasStats, Node, NodeRole, Tree};
use crate::theme::Palette;
use eframe::egui;
use menu_popup::{MenuOutcome, MenuPopup, MenuStyle};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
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
    pub marks: &'a CardMarks,
    /// Asked only while the menu of the empty canvas is open.
    pub canvas_menu_options: &'a dyn Fn() -> CanvasMenuOptions,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanvasAction {
    Select(String),
    ToggleCollapse(String),
    ClearSelection,
    CardMenu { node_id: String, choice: CardChoice },
    CanvasMenu(CanvasChoice),
}

/// What a chosen menu item does: to the card `card_id`, or to the canvas without one.
fn action_for_item(item: &MenuItem, card_id: Option<String>) -> Option<CanvasAction> {
    let Some(node_id) = card_id else {
        return Some(CanvasAction::CanvasMenu(match item.id {
            MenuId::Reopen => CanvasChoice::Reopen,
            MenuId::Arrange => CanvasChoice::Arrange,
            MenuId::Fit => CanvasChoice::Fit,
            MenuId::Clear => CanvasChoice::Clear,
            MenuId::ClearRole => {
                CanvasChoice::ClearRole(item.value.as_deref().and_then(cards::helper_role)?)
            }
            MenuId::ClearChats => CanvasChoice::ClearChats,
            MenuId::CloseAll => CanvasChoice::CloseAll,
            _ => return None,
        }));
    };
    let choice = match item.id {
        MenuId::Open => CardChoice::Open,
        MenuId::Collapse => CardChoice::Collapse,
        MenuId::Pin => CardChoice::Pin,
        MenuId::Reset => CardChoice::ResetPosition,
        MenuId::Highlight => CardChoice::Highlight(item.color.flatten()),
        MenuId::Copy => CardChoice::CopySummary,
        MenuId::CopyText => CardChoice::CopyText(item.value.clone().unwrap_or_default()),
        MenuId::Update => CardChoice::Update(item.value.as_deref().and_then(cards::known_harness)?),
        MenuId::Close => CardChoice::Close,
        MenuId::Reopen
        | MenuId::Arrange
        | MenuId::Fit
        | MenuId::Clear
        | MenuId::ClearRole
        | MenuId::ClearChats
        | MenuId::CloseAll => return None,
    };
    Some(CanvasAction::CardMenu { node_id, choice })
}

/// Who draws the cards and what lies around them. Everything else about the canvas is the same in both.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Skin {
    /// Today's look, with the filter bar and the status line on the canvas.
    #[default]
    Today,
    /// The new look, whose bars are beside the canvas.
    New,
}

/// What a card's size depends on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CardRows {
    Today(node::CardRows),
    New(card::Rows),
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
    crew: Vec<CrewBadge>,
}

/// A badge in the crew strip of a chat's card: a button that leads to its helper.
struct CrewBadge {
    helper_id: String,
    name: String,
    response: egui::Response,
}

struct ClickRecord {
    node_id: String,
    time_ms: f64,
    x: f64,
    y: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MenuTarget {
    Card(String),
    Canvas,
}

#[derive(Debug, Clone)]
struct OpenMenu {
    target: MenuTarget,
    pos: egui::Pos2,
    generation: u64,
    needs_focus: bool,
    /// The card that had the keyboard before the menu took it.
    return_focus: Option<String>,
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
    window_blurred: bool,
    left: bool,
    right: bool,
    up: bool,
    down: bool,
    enter: bool,
    space: bool,
    menu_key: bool,
}

const DOUBLE_CLICK_MS: f64 = 400.0;
const DOUBLE_CLICK_DIST: f64 = 6.0;
const REPAINT_TIMER_MS: u64 = 1000;
const MIN_REPAINT_MS: f64 = 5.0;
const FALLBACK_LINE_SCROLL_SPEED: f64 = 100.0;
const FALLBACK_PAGE_HEIGHT: f64 = 600.0;

/// The bottom line of a card with its separator.
const RUNS_IN_BAND_H: f32 = node::RUNS_IN_H + node::SEPARATOR;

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
    skin: Skin,
    unfolded: Rc<Vec<Tree>>,
    /// The helpers whose line and badge are coming in, each with the time of egui's clock when they joined.
    joined: HashMap<String, f64>,
    /// The cards have to be fitted again, but not while a second click may follow the first.
    refit_pending: bool,
    view: view::ViewState,
    layout_trees: Vec<LayoutTree>,
    sizes: HashMap<String, Size>,
    /// Title and rows of each card when it was measured.
    measured: HashMap<String, (String, CardRows)>,
    last_style: Option<Arc<egui::Style>>,
    last_pixels_per_point: Option<f32>,
    tree_keys: Vec<(String, Vec<String>)>,
    child_counts: HashMap<String, usize>,
    running_ids: HashSet<String>,
    placed: HashMap<String, Point>,
    anchors: HashMap<String, Anchor>,
    positions: Positions,
    edges: Vec<Edge>,
    bounds: Bounds,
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
    menu: Option<OpenMenu>,
    menu_generation: u64,
    window_size: egui::Vec2,
}

impl Canvas {
    /// The same canvas in the new look. Its search, filter and status bars are the window's.
    pub fn in_new_look() -> Self {
        Self {
            skin: Skin::New,
            ..Default::default()
        }
    }

    /// Draw into all the space left in `ui` and return what the user did.
    pub fn show(&mut self, ui: &mut egui::Ui, input: &CanvasInput<'_>) -> Vec<CanvasAction> {
        let mut actions: Vec<CanvasAction> = Vec::new();
        let unfolded = Rc::clone(&self.unfolded);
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
        let keys = !self.keys_suppressed && self.menu.is_none();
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
                window_blurred: i.events.contains(&egui::Event::WindowFocused(false)),
                left: keys && i.key_pressed(egui::Key::ArrowLeft),
                right: keys && i.key_pressed(egui::Key::ArrowRight),
                up: keys && i.key_pressed(egui::Key::ArrowUp),
                down: keys && i.key_pressed(egui::Key::ArrowDown),
                enter: keys && i.key_pressed(egui::Key::Enter),
                space: keys && i.key_pressed(egui::Key::Space),
                menu_key: keys && menu_popup::menu_key(i),
            }
        });

        let is_new = self.skin == Skin::New;
        let look = Look::of(ui.ctx().theme());
        self.has_selection = input.selected.is_some();
        let measure_painter = ui.painter().clone();
        let tree_changes = self.sync_trees(input, ui.ctx(), &measure_painter, now_ms);
        let has_motion = is_new && !motion::is_reduced(ui.ctx());
        let time = ui.input(|input| input.time);
        let joined_ms = |since: f64| ((time - since) * 1000.0) as f32;
        self.joined
            .retain(|_, since| has_motion && joined_ms(*since) < motion::JOIN_MS);
        if !self.joined.is_empty() {
            ui.ctx().request_repaint();
        }
        let view_changed = self.view.set_size(view_w, view_h);
        if view_changed && !is_new {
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

        // The new look only shows the map while cards are out of view, so it never covers fitted ones.
        let has_minimap = !is_new && input.show_minimap && !self.positions.is_empty();
        let minimap_changed = has_minimap != self.view.has_minimap;
        self.view.has_minimap = has_minimap;

        if self.can_apply_requests() {
            let requests = std::mem::take(&mut self.requests);
            for request in requests {
                self.try_apply_request(request);
            }
        }

        if self.can_apply_requests() {
            let selected_rect = input
                .selected
                .filter(|id| self.positions.get(id).is_some())
                .and_then(|id| self.positions.get(id));
            let selected_changed = self.view.last_selected.as_deref() != input.selected;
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
                self.view.last_selected = input.selected.and_then(|id| {
                    (id.starts_with("process:") || self.positions.get(id).is_some())
                        .then(|| id.to_owned())
                });
            }
            let has_content = !self.positions.is_empty();
            // Like the page, only inspect the bounds when trees, layout or view size changed;
            // a pure redraw must not undo a Tab reveal.
            let layout_changed = tree_changes.trees_changed || layout_pending || view_changed;
            let fit_bounds = self.bounds;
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
            let is_revealed = selected_changed && selected_rect.is_some();
            if is_new && self.view.following && (is_revealed || view_changed) {
                // The details opened or closed beside the canvas, and all cards also fit there.
                self.refit_pending = has_content;
            }
            if view::should_fit(
                has_content,
                self.view.following,
                input.selected.is_some() && !is_new,
                node_dragging,
                tree_changes.node_ids_changed,
                outside,
                (view_changed && !is_new) || minimap_changed,
            ) && !self.refit_pending
            {
                self.apply_fit_now();
            }
        }
        self.refit_when_settled(ui.ctx(), now_ms);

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
            // area layers (menus, popups) are rejected separately by `rect_contains_pointer` and
            // `covered_by_area_above`, because egui's own layer lookup skips non-interactable ones.
            let canvas_layer_ok = snapshot.pointer_pos.is_some_and(|pointer_pos| {
                ui.rect_contains_pointer(view_rect)
                    && !covered_by_area_above(ui, pointer_pos)
                    && !self.pointer_over_overlay(pointer_pos)
            });
            let minimap_rect_opt = if self.shows_minimap(input) {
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
            let crews: HashMap<&str, Vec<&Node>> = input
                .trees
                .iter()
                .map(|tree| (tree.key.as_str(), crew_of(self.skin, &unfolded, tree)))
                .collect();
            let crew_of_card = |node: &Node| match node.role {
                NodeRole::Architect => crews.get(node.session_key.as_str()),
                _ => None,
            };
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
                        let label = node::accessible_label(node);
                        node_response.widget_info(|| {
                            egui::WidgetInfo::labeled(egui::Role::Button, true, label.clone())
                        });
                        let mut collapse: Option<node::CollapseButton> = None;
                        let mut collapse_response: Option<egui::Response> = None;
                        let mut crew_badges = Vec::new();
                        if visible {
                            let collapsed = input.hidden_counts.contains_key(&node.id);
                            let hidden = input.hidden_counts.get(&node.id).copied().unwrap_or(0);
                            let child_count = self.child_counts.get(&node.id).copied().unwrap_or(0);
                            collapse = self.collapse_button(
                                &painter,
                                screen_rect,
                                scale_f,
                                collapsed,
                                hidden,
                                child_count,
                                input.palette,
                            );
                            if node.role == NodeRole::Architect {
                                let card = card::Card {
                                    node,
                                    crew: crew_of_card(node).map_or(&[], Vec::as_slice),
                                    selected: input.selected,
                                    focused_crew: None,
                                    joined_ms: f32::INFINITY,
                                };
                                let place = CrewPlace {
                                    painter: &painter,
                                    card: screen_rect,
                                    scale: scale_f,
                                    within: interaction_rect,
                                };
                                crew_badges = interact_crew(ui, &place, &card);
                            }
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
                                crew: crew_badges,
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

            for badge in visible_nodes.iter().flat_map(|node| &node.crew) {
                // By a key or a screen reader; `handle_pointer` follows the pointer.
                let is_pointer = badge.response.clicked_by(egui::PointerButton::Primary);
                if badge.response.clicked() && !is_pointer {
                    self.open_from_crew(&badge.helper_id, &mut actions);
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
            let empty_text = if self.positions.is_empty() && !is_new {
                let has_closed_cards = !input.marks.closed.is_empty();
                self.show_empty(ui.ctx(), view_rect, input.palette, has_closed_cards)
            } else {
                None
            };
            if !is_new {
                let escape_clear_selection =
                    self.show_filter_bar(ui.ctx(), view_rect, input.palette, input.trees);
                if escape_clear_selection {
                    actions.push(CanvasAction::ClearSelection);
                }
                let stats = self
                    .canvas_stats
                    .unwrap_or_else(|| overlays::collect_canvas_stats(input.trees));
                self.show_hud(ui.ctx(), view_rect, input.palette, &stats);
                if self.pending_search_enter {
                    self.pending_search_enter = false;
                    if let Some(first) = self.filter_result.ids.first().cloned() {
                        self.locate(&first);
                        actions.push(CanvasAction::Select(first));
                    }
                }
                self.capture_shortcuts(ui.ctx());
            }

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
                    for badge in &visible.crew {
                        let _ = badge.response.clone().on_hover_text(&badge.name);
                    }
                    if hovered && is_new && card::Detail::at(scale_f) != card::Detail::Near {
                        let node = visible.info.node;
                        let role = node.role.label();
                        let state = crate::new_look::badge::state_word(node);
                        let text = format!("{}\n{role}, {state}", node.title);
                        let _ = visible.node_response.clone().on_hover_text_at_pointer(text);
                    } else if hovered
                        && let Some(pointer) = snapshot.pointer_pos
                        && let Some(program) = &visible.info.node.runs_in
                        && !program.hint.is_empty()
                    {
                        let band = match self.skin {
                            Skin::Today => RUNS_IN_BAND_H,
                            Skin::New => card::PROGRAM_ROW,
                        } * scale_f;
                        let top = (visible.info.screen_rect.bottom() - band)
                            .max(visible.info.screen_rect.top());
                        let runs_in_rect = egui::Rect::from_min_max(
                            egui::pos2(visible.info.screen_rect.left(), top),
                            visible.info.screen_rect.max,
                        );
                        if runs_in_rect.contains(pointer) {
                            let _ = visible
                                .node_response
                                .clone()
                                .on_hover_text_at_pointer(program.hint.clone());
                        }
                    }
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
            let focused_card = all_responses
                .iter()
                .find(|(_, response, collapse)| {
                    response.has_focus()
                        || collapse
                            .as_ref()
                            .is_some_and(|response| response.has_focus())
                })
                .map(|(id, _, _)| id.clone())
                .or_else(|| {
                    let has_focus = |badge: &CrewBadge| badge.response.has_focus();
                    let node = visible_nodes
                        .iter()
                        .find(|node| node.crew.iter().any(has_focus))?;
                    Some(node.info.node.id.clone())
                });
            let focused_crew = visible_nodes
                .iter()
                .flat_map(|node| &node.crew)
                .find(|badge| badge.response.has_focus())
                .map(|badge| badge.helper_id.clone());
            let after_drag = matches!(
                self.gesture,
                view::Gesture::Node { moved: true, .. } | view::Gesture::Pan { moved: true, .. }
            );
            if !after_drag {
                if let Some(pos) = snapshot.pointer_pos.filter(|_| hover_layer_ok) {
                    let clicked_node = visible_nodes.iter().find(|node| {
                        node.node_response.secondary_clicked()
                            || node
                                .collapse_response
                                .as_ref()
                                .is_some_and(|response| response.secondary_clicked())
                            || node
                                .crew
                                .iter()
                                .any(|badge| badge.response.secondary_clicked())
                    });
                    if let Some(node) = clicked_node {
                        let click_pos = node
                            .node_response
                            .interact_pointer_pos()
                            .or_else(|| {
                                node.collapse_response
                                    .as_ref()
                                    .and_then(|response| response.interact_pointer_pos())
                            })
                            .unwrap_or(pos);
                        let target = MenuTarget::Card(node.info.node.id.clone());
                        self.open_menu(ui.ctx(), target, click_pos, focused_card.clone(), false);
                    } else if background_response.secondary_clicked() {
                        self.open_menu(
                            ui.ctx(),
                            MenuTarget::Canvas,
                            pos,
                            focused_card.clone(),
                            false,
                        );
                    }
                }
                // The search box, the filter buttons and the panels beside the canvas keep their keys.
                let focus_elsewhere = focused_card.is_none()
                    && !background_response.has_focus()
                    && ui.ctx().memory(|memory| memory.focused()).is_some();
                if !focus_elsewhere && snapshot.menu_key {
                    let target = focused_card
                        .or_else(|| input.selected.map(str::to_owned))
                        .filter(|id| {
                            input
                                .trees
                                .iter()
                                .any(|tree| tree.nodes.iter().any(|node| node.id == *id))
                        });
                    if let Some(id) = target {
                        let pos = visible_nodes
                            .iter()
                            .find(|node| node.info.node.id == id)
                            .map(|node| node.info.screen_rect.left_top() + egui::vec2(24.0, 24.0))
                            .or_else(|| {
                                self.positions.get(&id).and_then(|rect| {
                                    paint::rect_to_screen(view_min, self.view.transform, rect)
                                        .map(|screen| screen.left_top() + egui::vec2(24.0, 24.0))
                                })
                            })
                            .unwrap_or(view_rect.left_top() + egui::vec2(24.0, 24.0));
                        self.open_menu(ui.ctx(), MenuTarget::Card(id.clone()), pos, Some(id), true);
                    } else {
                        self.open_menu(
                            ui.ctx(),
                            MenuTarget::Canvas,
                            view_rect.left_top() + egui::vec2(24.0, 24.0),
                            None,
                            true,
                        );
                    }
                }
            }

            painter.rect_filled(view_rect, 0.0, input.palette.bg_canvas);
            match self.skin {
                Skin::Today => paint::draw_grid(
                    &painter,
                    view_rect,
                    view_min,
                    self.view.transform,
                    input.palette,
                ),
                Skin::New => crate::new_look::canvas::paint_light(&painter, view_rect, look),
            }
            if let Some(text) = empty_text {
                text.draw(&painter, input.palette);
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
                let style = match self.skin {
                    Skin::Today => edges::EdgeStyle::today(input.palette),
                    Skin::New => crate::new_look::canvas::line_style(look),
                };
                drew_running = edges::draw_edges(
                    &painter,
                    view_rect,
                    view_min,
                    self.view.transform,
                    &self.edges,
                    &style,
                    if is_new && !has_motion { 0.0 } else { now_ms },
                    |edge| {
                        self.joined.get(&edge.child_id).map_or(1.0, |since| {
                            motion::part(joined_ms(*since), 0.0, motion::JOIN_LINE_MS)
                        })
                    },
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
                    pinned: input.marks.pinned.contains(info.node.id.as_str()),
                    highlight: input.marks.colors.get(info.node.id.as_str()).copied(),
                };
                let scale = self.view.transform.scale as f32;
                if is_new {
                    let card = card::Card {
                        node: info.node,
                        crew: crew_of_card(info.node).map_or(&[], Vec::as_slice),
                        selected: input.selected,
                        focused_crew: focused_crew.as_deref(),
                        joined_ms: self
                            .joined
                            .get(&info.node.id)
                            .map_or(f32::INFINITY, |since| joined_ms(*since)),
                    };
                    card::paint(
                        &painter,
                        look,
                        info.screen_rect,
                        scale,
                        &card,
                        flags,
                        now_ms,
                    );
                    if let Some(button) = &info.collapse {
                        card::paint_collapse_button(
                            &painter, look, scale, info.node, button, flags,
                        );
                    }
                    continue;
                }
                node::draw_node(
                    &painter,
                    view_rect,
                    info.screen_rect,
                    scale,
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
                input.palette.accent,
            );

            if let Some(minimap_rect) = minimap_rect_opt {
                let style = match self.skin {
                    Skin::Today => minimap::MinimapStyle::today(input.palette),
                    Skin::New => crate::new_look::canvas::minimap_style(look),
                };
                minimap::draw_minimap(
                    &painter,
                    minimap_rect,
                    &self.positions,
                    &self.bounds,
                    self.view.transform,
                    self.view.view_w,
                    self.view.view_h,
                    &style,
                    &self.running_ids,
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

        let window_size = ui.ctx().content_rect().size();
        let window_resized = std::mem::replace(&mut self.window_size, window_size) != window_size;
        if used_wheel || window_resized || snapshot.window_blurred {
            // The card it belongs to has moved, or the user went to another window.
            self.close_menu(false);
        }
        self.show_context_menu(ui, input, &mut actions);

        let ctx = ui.ctx();
        if drew_running && (has_motion || !is_new) {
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

    /// Whether the small map is on the canvas now.
    fn shows_minimap(&self, input: &CanvasInput<'_>) -> bool {
        if !input.show_minimap || self.positions.is_empty() {
            return false;
        }
        self.skin == Skin::Today
            || (!self.view.following
                && view::is_bounds_outside_viewport(
                    &self.bounds,
                    self.view.transform,
                    self.view.view_w,
                    self.view.view_h,
                ))
    }

    /// Fits the cards after the details opened or closed, but only once a second click can no longer come: a
    /// double-click must find its card where it was.
    fn refit_when_settled(&mut self, ctx: &egui::Context, now_ms: f64) {
        if !self.refit_pending || !matches!(self.gesture, view::Gesture::None) {
            return;
        }
        let waited = self
            .last_click
            .as_ref()
            .map_or(f64::INFINITY, |click| now_ms - click.time_ms);
        if (0.0..DOUBLE_CLICK_MS).contains(&waited) {
            let seconds = (DOUBLE_CLICK_MS - waited) / 1000.0;
            ctx.request_repaint_after(Duration::from_secs_f64(seconds));
            return;
        }
        self.refit_pending = false;
        if self.view.following && self.can_apply_requests() {
            self.apply_fit_now();
        }
    }

    fn collapse_button(
        &self,
        painter: &egui::Painter,
        card: egui::Rect,
        scale: f32,
        is_collapsed: bool,
        hidden: usize,
        children: usize,
        palette: &Palette,
    ) -> Option<node::CollapseButton> {
        match self.skin {
            Skin::Today => node::build_collapse_button(
                painter,
                card,
                scale,
                is_collapsed,
                hidden,
                children,
                palette,
            ),
            Skin::New => {
                card::collapse_button(painter, card, scale, is_collapsed, hidden, children)
            }
        }
    }

    /// The trees with the helpers that folded cards hide, for the crew strips. Empty while no card is folded.
    pub fn set_unfolded(&mut self, unfolded: Rc<Vec<Tree>>) {
        self.unfolded = unfolded;
    }

    /// Which cards the search and filter of the window's own bars leave in.
    pub fn set_filter_result(&mut self, result: filter::FilterResult) {
        self.filter_result = result;
    }

    /// Whether the view moves by itself to keep every tree visible.
    pub fn is_following(&self) -> bool {
        self.view.following
    }

    /// Switching it on fits at once.
    pub fn set_following(&mut self, is_on: bool) {
        if is_on {
            self.fit();
        } else {
            self.view.following = false;
        }
    }

    /// Fit all trees and follow them from now on.
    pub fn fit(&mut self) {
        self.view.following = true;
        self.try_apply_request(view::Request::Fit);
    }

    /// Forget dragged positions of unpinned cards, lay out again and fit.
    pub fn auto_arrange(&mut self, pinned: &BTreeSet<String>) {
        self.placed.retain(|id, _| pinned.contains(id));
        self.anchors.clear();
        self.clear_guides();
        self.layout_dirty = true;
        self.view.following = true;
        self.try_apply_request(view::Request::AutoArrange);
    }

    /// Holds a node where it is now, as if the user had dragged it there.
    pub fn hold_node(&mut self, id: &str) {
        if let Some(rect) = self.positions.get(id) {
            self.placed.insert(
                id.to_owned(),
                Point {
                    x: rect.x,
                    y: rect.y,
                },
            );
        }
    }

    pub fn menu_open(&self) -> bool {
        self.menu.is_some()
    }

    /// Close the menu, and give the keyboard back to the card that had it when `returns_focus`.
    pub fn close_menu(&mut self, returns_focus: bool) {
        if let Some(menu) = self.menu.take()
            && returns_focus
            && menu.return_focus.is_some()
        {
            self.pending_focus = menu.return_focus;
        }
    }

    fn open_menu(
        &mut self,
        ctx: &egui::Context,
        target: MenuTarget,
        pos: egui::Pos2,
        return_focus: Option<String>,
        by_keyboard: bool,
    ) {
        if !by_keyboard {
            ctx.memory_mut(|memory| {
                if let Some(focused) = memory.focused() {
                    memory.surrender_focus(focused);
                }
            });
        }
        self.menu_generation = self.menu_generation.wrapping_add(1);
        self.menu = Some(OpenMenu {
            target,
            pos,
            generation: self.menu_generation,
            needs_focus: by_keyboard,
            return_focus,
        });
    }

    fn show_context_menu(
        &mut self,
        ui: &egui::Ui,
        input: &CanvasInput<'_>,
        actions: &mut Vec<CanvasAction>,
    ) {
        let Some(open_menu) = self.menu.clone() else {
            return;
        };
        let (groups, accessible, card_id) = match &open_menu.target {
            MenuTarget::Card(node_id) => {
                let Some(node) = input
                    .trees
                    .iter()
                    .flat_map(|tree| tree.nodes.iter())
                    .find(|node| node.id == *node_id)
                else {
                    self.menu = None;
                    return;
                };
                let state = CardMenuState {
                    color: input.marks.colors.get(node_id).copied(),
                    is_pinned: input.marks.pinned.contains(node_id),
                    is_moved: self.placed.contains_key(node_id),
                    is_collapsed: input.hidden_counts.contains_key(node_id),
                    has_children: self.child_counts.get(node_id).copied().unwrap_or(0) > 0,
                };
                (
                    cards::node_menu(node, &state),
                    format!("{} menu", node.title),
                    Some(node_id.clone()),
                )
            }
            MenuTarget::Canvas => (
                cards::canvas_menu(&(input.canvas_menu_options)()),
                "Canvas menu".to_owned(),
                None,
            ),
        };
        let has_hint = groups.iter().flatten().any(|item| item.hint.is_some());
        let popup = MenuPopup {
            id: egui::Id::unique(("canvas-context-menu", open_menu.generation)),
            pos: open_menu.pos,
            width: match (self.skin, has_hint) {
                (Skin::Today, true) => 272.0,
                (Skin::Today, false) => 196.0,
                (Skin::New, true) => 300.0,
                (Skin::New, false) => 240.0,
            },
            label: accessible,
            groups: &groups,
            needs_focus: open_menu.needs_focus,
        };
        let style = match self.skin {
            Skin::Today => MenuStyle::today(input.palette),
            Skin::New => {
                crate::new_look::canvas::menu_style(Look::of(ui.ctx().theme()), input.palette)
            }
        };
        match menu_popup::show(ui, &style, &popup) {
            MenuOutcome::Open => {
                if let Some(menu) = &mut self.menu {
                    menu.needs_focus = false;
                }
            }
            MenuOutcome::Closed => self.close_menu(false),
            MenuOutcome::Picked(item) => {
                actions.extend(action_for_item(&item, card_id));
                self.close_menu(true);
                ui.ctx().request_repaint();
            }
        }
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

    /// Where the user put a card.
    pub fn placed_at(&self, id: &str) -> Option<Point> {
        self.placed.get(id).copied()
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

    /// Brings the selected node into view in the next frame, also when it was selected before.
    pub fn reveal_selected(&mut self) {
        self.view.last_selected = None;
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
        let layout = compute_layout(
            &self.layout_trees,
            &self.placed,
            &self.sizes,
            &self.anchors,
            view,
        );
        self.positions = layout.positions;
        self.edges = layout.edges;
        self.bounds = layout.bounds;
        self.anchors = layout.anchors;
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

    fn sync_trees(
        &mut self,
        input: &CanvasInput<'_>,
        ctx: &egui::Context,
        painter: &egui::Painter,
        now_ms: f64,
    ) -> TreeChanges {
        let style = ctx.global_style();
        let pixels_per_point = ctx.pixels_per_point();
        let remeasure_all = self.last_pixels_per_point != Some(pixels_per_point)
            || !self
                .last_style
                .as_ref()
                .is_some_and(|last| Arc::ptr_eq(last, &style));
        let mut next_sizes: HashMap<String, Size> = HashMap::new();
        let mut live_ids: HashSet<String> = HashSet::new();
        for tree in input.trees {
            let has_crew = !crew_of(self.skin, &self.unfolded, tree).is_empty();
            for node in &tree.nodes {
                live_ids.insert(node.id.clone());
                let rows = match self.skin {
                    Skin::Today => CardRows::Today(node::CardRows::of(node)),
                    Skin::New => {
                        let has_crew = has_crew && node.role == NodeRole::Architect;
                        CardRows::New(card::Rows::of(node, has_crew))
                    }
                };
                let unchanged = !remeasure_all
                    && self
                        .measured
                        .get(&node.id)
                        .is_some_and(|(title, last)| *title == node.title && *last == rows);
                let known = self.sizes.get(&node.id).copied().filter(|_| unchanged);
                let size = known.unwrap_or_else(|| {
                    self.measured
                        .insert(node.id.clone(), (node.title.clone(), rows));
                    match rows {
                        CardRows::Today(_) => node::measure_size(painter, node),
                        CardRows::New(rows) => {
                            let size = card::size(painter, node, rows);
                            Size {
                                w: f64::from(size.x),
                                h: f64::from(size.y),
                            }
                        }
                    }
                });
                next_sizes.insert(node.id.clone(), size);
            }
        }
        self.measured.retain(|id, _| live_ids.contains(id));
        if remeasure_all {
            self.last_style = Some(style);
            self.last_pixels_per_point = Some(pixels_per_point);
        }
        let changed = !self.laid_out
            || !trees_match(input.trees, &self.layout_trees, &self.tree_keys)
            || next_sizes != self.sizes;
        if !changed {
            return TreeChanges::default();
        }
        if self.skin == Skin::New && !self.sizes.is_empty() {
            let time = ctx.input(|input| input.time);
            let nodes = input.trees.iter().flat_map(|tree| &tree.nodes);
            let joined = nodes
                .filter(|node| !self.sizes.contains_key(&node.id) && has_just_joined(node, now_ms));
            self.joined
                .extend(joined.map(|node| (node.id.clone(), time)));
        }
        self.sizes = next_sizes;
        self.tree_keys = input
            .trees
            .iter()
            .map(|tree| {
                (
                    tree.key.clone(),
                    tree.nodes.iter().map(|node| node.id.clone()).collect(),
                )
            })
            .collect();
        let next_trees: Vec<LayoutTree> = input
            .trees
            .iter()
            .map(|tree| LayoutTree {
                root_id: tree.root_id.clone().unwrap_or_default(),
                nodes: tree.nodes.iter().map(Self::layout_node_of).collect(),
            })
            .collect();
        self.layout_trees = next_trees;

        let mut ids: HashSet<String> = HashSet::new();
        for tree in &self.layout_trees {
            for node in &tree.nodes {
                ids.insert(node.id.clone());
            }
        }
        // Like the page's `nextNodes`, keep anchors only for nodes that still exist.
        self.anchors.retain(|id, _| ids.contains(id));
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
        self.child_counts = child_counts;
        self.running_ids = running_ids;

        let mut keys: Vec<&str> = ids.iter().map(|id| id.as_str()).collect();
        keys.sort_unstable();
        let signature = keys.join(",");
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
        if self.keys_suppressed || self.menu.is_some() || ctx.text_edit_focused() {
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
        let bounds = self.bounds;
        self.fit_to(&bounds);
    }

    /// Show these bounds in the part of the view that the filter bar, the minimap and the status bar leave free.
    fn fit_to(&mut self, bounds: &Bounds) {
        let (view_w, view_h) = (self.view.view_w, self.view.view_h);
        let top = self.view.covered_top.min(view_h / 2.0);
        let nodes: Vec<Rect> = self.positions.iter().map(|(_, rect)| rect).collect();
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

    fn apply_auto_arrange_now(&mut self) {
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
                let collapse = self.collapse_button(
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
            &self.bounds,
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

    /// Selects the helper of a crew badge and shows its card, also when it is selected already.
    fn open_from_crew(&mut self, helper_id: &str, actions: &mut Vec<CanvasAction>) {
        actions.push(CanvasAction::Select(helper_id.to_owned()));
        self.reveal_selected();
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
                    } else if let Some(badge) = visible
                        .iter()
                        .flat_map(|node| &node.crew)
                        .find(|badge| owns_press(&badge.response))
                    {
                        // egui also gives this press to the card below, which can be dragged.
                        self.gesture = view::Gesture::Crew {
                            node_id: badge.helper_id.clone(),
                        };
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
                        // The other cards make room for it now that the drag is over.
                        self.layout_dirty = true;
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
            view::Gesture::Crew { node_id } => {
                if frame.primary_released
                    && let Some(pos) = frame.pos.map(pos2_from_point)
                    && visible
                        .iter()
                        .flat_map(|node| &node.crew)
                        .any(|it| it.helper_id == *node_id && it.response.rect.contains(pos))
                {
                    let helper_id = std::mem::take(node_id);
                    self.open_from_crew(&helper_id, actions);
                }
                if frame.primary_released || !frame.primary_down {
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

/// The helpers that the new look shows on the card of their chat, also while they are folded away.
fn crew_of<'a>(skin: Skin, unfolded: &'a [Tree], tree: &'a Tree) -> Vec<&'a Node> {
    if skin == Skin::Today {
        return Vec::new();
    }
    let whole = unfolded.iter().find(|whole| whole.key == tree.key);
    let is_helper = |node: &&Node| node.role != NodeRole::Architect;
    let nodes = &whole.unwrap_or(tree).nodes;
    nodes.iter().filter(is_helper).collect()
}

/// Where the crew strip of a chat's card is.
struct CrewPlace<'a> {
    painter: &'a egui::Painter,
    card: egui::Rect,
    scale: f32,
    /// The part of the canvas that takes the pointer.
    within: egui::Rect,
}

fn interact_crew(ui: &egui::Ui, place: &CrewPlace<'_>, card: &card::Card<'_>) -> Vec<CrewBadge> {
    let mut badges = Vec::new();
    for (node, rect) in card::crew_buttons(place.painter, place.card, place.scale, card) {
        let rect = rect.intersect(place.within);
        if !rect.is_positive() {
            continue;
        }
        let id = ui.make_persistent_id(("canvas-crew", node.id.as_str()));
        let name = crate::new_look::badge::spoken(node);
        let response = ui.interact(rect, id, egui::Sense::click());
        response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, true, name.as_str()));
        badges.push(CrewBadge {
            helper_id: node.id.clone(),
            name,
            response,
        });
    }
    badges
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

/// True when a visible egui area (window, menu or popup, interactive or not) above the background
/// layer covers `pos`. A tooltip doesn't count: a card's own may lie on the pointer, and would
/// take the hover from the card that shows it, frame by frame.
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
            if !above_own || layer.order == egui::Order::Tooltip || !areas.is_visible(&layer) {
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
    trees: &[Tree],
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
