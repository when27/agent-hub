use super::{Canvas, CanvasAction, CanvasInput};
use crate::layout::{
    Bounds, FIT_MIN_SCALE, Point, Rect, Transform, compute_fit_transform_with_min_scale,
};
use crate::state::cards::{CanvasChoice, CardChoice, CardColor, CardMarks};
use crate::state::{Node, NodeKind, NodeRole, NodeStatus, RunsIn, Tree};
use crate::test_support::context;
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::Color32;
use std::collections::{BTreeSet, HashMap};
use std::time::Duration;

const VIEW: egui::Vec2 = egui::vec2(800.0, 600.0);
/// Beside the cards of [`tree_two`] when they are fitted into [`VIEW`].
const EMPTY_SPOT: egui::Pos2 = egui::pos2(60.0, 300.0);

fn light() -> Palette {
    crate::new_look::theme::Look::of(egui::Theme::Light).palette()
}

fn make_node(
    id: &str,
    parent_id: Option<&str>,
    kind: NodeKind,
    role: NodeRole,
    running: bool,
) -> Node {
    Node {
        id: id.to_string(),
        kind,
        call_id: if kind == NodeKind::Call {
            Some(id.to_string())
        } else {
            None
        },
        session_key: "s1".to_string(),
        parent_id: parent_id.map(str::to_string),
        role,
        title: format!("Title {id}"),
        subtitle: if kind == NodeKind::Session {
            "Chat".to_string()
        } else {
            String::new()
        },
        steps_label: "1 step".to_string(),
        status_text: "Idle".to_string(),
        running,
        harness: match kind {
            NodeKind::Session => "claude".to_owned(),
            NodeKind::Call => "deepseek".to_owned(),
        },
        ..crate::state::plain_node()
    }
}

fn tree_two() -> Tree {
    Tree {
        key: "s1".to_string(),
        root_id: Some("session:s1".to_string()),
        nodes: vec![
            make_node(
                "session:s1",
                None,
                NodeKind::Session,
                NodeRole::Architect,
                false,
            ),
            make_node(
                "call:c1",
                Some("session:s1"),
                NodeKind::Call,
                NodeRole::Implementor,
                false,
            ),
        ],
    }
}

fn tree_root_only() -> Tree {
    Tree {
        key: "s1".to_string(),
        root_id: Some("session:s1".to_string()),
        nodes: vec![make_node(
            "session:s1",
            None,
            NodeKind::Session,
            NodeRole::Architect,
            false,
        )],
    }
}

fn tree_second() -> Tree {
    Tree {
        key: "s2".to_string(),
        root_id: Some("session:s2".to_string()),
        nodes: vec![make_node(
            "session:s2",
            None,
            NodeKind::Session,
            NodeRole::Reader,
            false,
        )],
    }
}

fn run_frame(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    selected: Option<&str>,
    palette: &Palette,
    show_minimap: bool,
    now_ms: f64,
    screen: egui::Vec2,
    events: Vec<egui::Event>,
) -> Vec<CanvasAction> {
    frame_output(
        ctx,
        canvas,
        trees,
        hidden,
        selected,
        palette,
        show_minimap,
        now_ms,
        screen,
        events,
    )
    .0
}

fn frame_output(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    selected: Option<&str>,
    palette: &Palette,
    show_minimap: bool,
    now_ms: f64,
    screen: egui::Vec2,
    events: Vec<egui::Event>,
) -> (Vec<CanvasAction>, Duration) {
    let marks = CardMarks::default();
    let input = CanvasInput {
        trees,
        hidden_counts: hidden,
        selected,
        palette,
        show_minimap,
        now_ms,
        marks: &marks,
        canvas_menu_options: &|| crate::state::cards::canvas_menu_options(trees, &marks),
    };
    let raw = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, screen)),
        time: Some(now_ms / 1000.0),
        events,
        ..Default::default()
    };
    let mut actions = Vec::new();
    let output = ctx.run_ui(raw, |ui| {
        actions = canvas.show(ui, &input);
    });
    let delay = output.viewport_output[&egui::ViewportId::ROOT].repaint_delay;
    output.drop_without_applying_deltas();
    (actions, delay)
}

fn idle(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    palette: &Palette,
    screen: egui::Vec2,
    now_ms: f64,
) -> Vec<CanvasAction> {
    run_frame(
        ctx,
        canvas,
        trees,
        hidden,
        None,
        palette,
        true,
        now_ms,
        screen,
        Vec::new(),
    )
}

fn run_with_inspector(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    palette: &Palette,
    now_ms: f64,
    events: Vec<egui::Event>,
    panel_left: &mut f32,
) -> Vec<CanvasAction> {
    let marks = CardMarks::default();
    let input = CanvasInput {
        trees,
        hidden_counts: hidden,
        selected: None,
        palette,
        show_minimap: true,
        now_ms,
        marks: &marks,
        canvas_menu_options: &|| crate::state::cards::canvas_menu_options(trees, &marks),
    };
    let raw = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
        time: Some(now_ms / 1000.0),
        events,
        ..Default::default()
    };
    let mut actions = Vec::new();
    let output = ctx.run_ui(raw, |ui| {
        let response = egui::Panel::right("test-inspector")
            .resizable(true)
            .default_size(200.0)
            .show(ui, |ui| {
                ui.label("Inspector");
            });
        *panel_left = response.response.rect.left();
        egui::CentralPanel::default()
            .frame(egui::Frame::new().inner_margin(egui::Margin::ZERO))
            .show(ui, |ui| {
                actions = canvas.show(ui, &input);
            });
    });
    output.drop_without_applying_deltas();
    actions
}

/// egui gives a new panel its final width on its second frame, and the canvas then fits again. So tests
/// compare against the picture after that.
fn settle_with_inspector(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    palette: &Palette,
) -> f32 {
    let mut widths = Vec::new();
    for frame in 0..3 {
        let mut panel_left = 0.0f32;
        let now_ms = f64::from(frame) * 16.0;
        let _ = run_with_inspector(
            ctx,
            canvas,
            trees,
            hidden,
            palette,
            now_ms,
            Vec::new(),
            &mut panel_left,
        );
        widths.push(panel_left);
    }
    assert!(widths[2] > 0.0);
    assert_eq!(
        widths[1], widths[2],
        "the panel must be settled: {widths:?}"
    );
    widths[2]
}

/// Moves the view until the minimap shows: without auto-fit and with a part of the cards outside.
fn bring_up_minimap(canvas: &mut Canvas) {
    canvas.view.following = false;
    canvas.view.transform = Transform {
        x: -200.0,
        y: 82.0,
        scale: 1.0,
    };
}

fn approx(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-6
}

fn world_rect(canvas: &Canvas, id: &str) -> Rect {
    canvas.positions.get(id).expect("node should be laid out")
}

fn screen_rect_of(canvas: &Canvas, world: Rect) -> egui::Rect {
    let transform = canvas.view.transform;
    let x = (world.x * transform.scale + transform.x) as f32;
    let y = (world.y * transform.scale + transform.y) as f32;
    let w = (world.w * transform.scale) as f32;
    let h = (world.h * transform.scale) as f32;
    egui::Rect::from_min_size(egui::pos2(x, y), egui::vec2(w, h))
}

fn move_to(pos: egui::Pos2) -> egui::Event {
    egui::Event::PointerMoved(pos)
}

fn press(pos: egui::Pos2) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed: true,
        modifiers: egui::Modifiers::NONE,
    }
}

fn release(pos: egui::Pos2) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed: false,
        modifiers: egui::Modifiers::NONE,
    }
}

fn pointer_button(pos: egui::Pos2, button: egui::PointerButton, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

fn key_event(key: egui::Key) -> egui::Event {
    egui::Event::Key {
        key,
        physical_key: Some(key),
        pressed: true,
        repeat: false,
        modifiers: egui::Modifiers::NONE,
    }
}

#[test]
fn js_round_matches_javascript() {
    let rounded = [2.5, -2.5, -0.5, -0.6, 1.4].map(crate::layout::js_round);
    assert_eq!(rounded, [3.0, -2.0, 0.0, -1.0, 1.0]);
    assert!(rounded[2].is_sign_positive(), "not -0");
}

#[test]
fn drag_math_rounding_thresholds_and_modifiers() {
    assert!(!super::view::threshold_reached(
        Point { x: 100.0, y: 100.0 },
        Point { x: 103.0, y: 103.0 }
    ));
    assert!(super::view::threshold_reached(
        Point { x: 100.0, y: 100.0 },
        Point { x: 105.0, y: 100.0 }
    ));

    let origin = Rect {
        x: 48.0,
        y: 48.0,
        w: 248.0,
        h: 148.0,
    };
    let start = Point { x: 100.0, y: 100.0 };
    let plain =
        super::view::draft_drag_rect(origin, start, Point { x: 110.0, y: 104.0 }, 1.0, false);
    assert_eq!(plain.x, 58.0);
    assert_eq!(plain.y, 52.0);

    let shifted =
        super::view::draft_drag_rect(origin, start, Point { x: 110.0, y: 104.0 }, 1.0, true);
    assert_eq!(shifted.x, 60.0);
    assert_eq!(shifted.y, 60.0);

    assert_eq!(super::view::alignment_threshold(1.0), 7.0);
    assert_eq!(super::view::alignment_threshold(0.5), 14.0);
    assert_eq!(super::view::alignment_threshold(2.0), 4.0);
    assert!(super::view::snap_enabled(false, false));
    assert!(!super::view::snap_enabled(true, false));
    assert!(!super::view::snap_enabled(false, true));

    assert!(approx(super::view::clamped_zoom_factor(1.5), 1.18));
    assert!(approx(super::view::clamped_zoom_factor(0.5), 0.85));
    assert!(approx(super::view::clamped_zoom_factor(1.05), 1.05));
    assert!(approx(super::view::clamped_zoom_factor(f64::NAN), 1.0));

    assert!(approx(super::view::wheel_zoom_factor(-100.0), 0.85));
    assert!(approx(super::view::wheel_zoom_factor(100.0), 1.18));
    assert!(approx(super::view::wheel_zoom_factor(0.0), 1.0));
    for delta in [-7.5, 3.0, 12.0] {
        assert!(approx(
            super::view::wheel_zoom_factor(delta),
            (delta * 0.002).exp()
        ));
    }
    assert!(approx(super::view::wheel_zoom_factor(f64::NAN), 1.0));

    let nudged = super::view::nudge_rect(
        Rect {
            x: 10.0,
            y: 20.0,
            w: 248.0,
            h: 148.0,
        },
        true,
        false,
        true,
        false,
        false,
    );
    assert_eq!(nudged.x, 0.0);
    assert_eq!(nudged.y, 10.0);
    let nudged_far = super::view::nudge_rect(nudged, false, true, false, true, true);
    assert_eq!(nudged_far.x, 50.0);
    assert_eq!(nudged_far.y, 60.0);
}

/// The transform that fits these bounds to the view as it was drawn.
fn fit_in_view(canvas: &Canvas, bounds: &Bounds) -> Transform {
    let (view_w, view_h) = (canvas.view.view_w, canvas.view.view_h);
    compute_fit_transform_with_min_scale(bounds, view_w, view_h, FIT_MIN_SCALE)
}

#[test]
fn fit_reveal_zoom_and_outside_view() {
    let bounds = Bounds {
        x: 48.0,
        y: 48.0,
        w: 248.0,
        h: 148.0,
        min_x: 48.0,
        min_y: 48.0,
        max_x: 296.0,
        max_y: 196.0,
    };
    let fitted = compute_fit_transform_with_min_scale(&bounds, 800.0, 600.0, FIT_MIN_SCALE);
    assert_eq!(
        fitted,
        Transform {
            x: 228.0,
            y: 178.0,
            scale: 1.0
        }
    );

    let revealed = super::view::reveal_for_rect(
        Transform::default(),
        Rect {
            x: 900.0,
            y: 50.0,
            w: 248.0,
            h: 148.0,
        },
        800.0,
        600.0,
    );
    assert_eq!(
        revealed,
        Transform {
            x: -372.0,
            y: 0.0,
            scale: 1.0
        }
    );

    let zoomed = super::view::zoom_at_center(Transform::default(), 1.15, 800.0, 600.0);
    assert!(approx(zoomed.scale, 1.15));
    assert!(approx(zoomed.x, -60.0));
    assert!(approx(zoomed.y, -45.0));
    let reset = super::view::reset_zoom_at_center(zoomed, 800.0, 600.0);
    assert!(approx(reset.scale, 1.0));
    assert!(approx(reset.x, 0.0));
    assert!(approx(reset.y, 0.0));

    let centered = super::view::center_on_rect(
        Transform {
            x: 0.0,
            y: 0.0,
            scale: 1.5,
        },
        Rect {
            x: 48.0,
            y: 48.0,
            w: 248.0,
            h: 148.0,
        },
        800.0,
        600.0,
    );
    assert!(approx(centered.x, 142.0));
    assert!(approx(centered.y, 117.0));
    assert!(approx(centered.scale, 1.5));

    assert!(!super::view::is_bounds_outside_viewport(
        &bounds, fitted, 800.0, 600.0
    ));
    assert!(super::view::is_bounds_outside_viewport(
        &bounds,
        Transform {
            x: 10_000.0,
            y: 0.0,
            scale: 1.0
        },
        800.0,
        600.0
    ));
    assert!(!super::view::is_bounds_outside_viewport(
        &bounds, fitted, 0.0, 0.0
    ));

    let should_fit = super::view::should_fit;
    assert!(should_fit(true, true, false, true, false), "other cards");
    assert!(should_fit(true, true, false, false, true), "a card outside");
    assert!(!should_fit(true, true, false, false, false));
    assert!(!should_fit(true, true, true, true, true), "during a drag");
    assert!(!should_fit(true, false, false, true, true), "auto-fit off");
    assert!(!should_fit(false, true, false, true, true), "no cards");
}

#[test]
fn minimap_maths_matches_render_minimap() {
    let view_rect = egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW);
    let rect = super::minimap::minimap_rect(view_rect);
    assert!(approx(rect.left() as f64, 14.0));
    assert!(approx(rect.top() as f64, 474.0));
    assert!(approx(rect.width() as f64, 168.0));
    assert!(approx(rect.height() as f64, 112.0));

    let bounds = Bounds {
        x: 48.0,
        y: 48.0,
        w: 248.0,
        h: 148.0,
        min_x: 48.0,
        min_y: 48.0,
        max_x: 296.0,
        max_y: 196.0,
    };
    let meta = super::minimap::minimap_meta(&bounds, Transform::default(), 800.0, 600.0);
    let expected_scale = 92.0 / 680.0;
    assert!(approx(meta.min_x, -40.0));
    assert!(approx(meta.min_y, -40.0));
    assert!(approx(meta.map_scale, expected_scale));
    assert!(approx(
        meta.offset_x,
        (168.0 - 880.0 * expected_scale) / 2.0
    ));
    assert!(approx(meta.offset_y, 10.0));

    let panned = super::minimap::minimap_pan_transform(&meta, 84.0, 56.0, 800.0, 600.0, 1.0);
    assert!(approx(panned.x, 0.0));
    assert!(approx(panned.y, 0.0));
    assert!(approx(panned.scale, 1.0));

    let (_, _, small_w, small_h) = super::minimap::map_rect(
        &meta,
        &Rect {
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 1.0,
        },
    );
    assert_eq!(small_w, 3.0);
    assert_eq!(small_h, 2.0);
}

fn drag_child(
    modifiers: Option<egui::Modifiers>,
) -> (Rect, Rect, Option<Point>, Vec<crate::layout::Guide>) {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    canvas.view.transform = Transform {
        x: 0.0,
        y: 0.0,
        scale: 0.5,
    };
    // Let egui hit-test against widgets registered with the new transform.
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    let before = world_rect(&canvas, "call:c1");
    let start = screen_rect_of(&canvas, before).center();
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(start), press(start)],
    );
    let next = start + egui::vec2(6.0, 5.0);
    let mut events = Vec::new();
    if let Some(modifiers) = modifiers {
        events.push(egui::Event::ModifiersChanged(modifiers));
    }
    events.push(move_to(next));
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        116.0,
        VIEW,
        events,
    );
    (
        before,
        world_rect(&canvas, "call:c1"),
        canvas.placed.get("call:c1").copied(),
        canvas.guides.clone(),
    )
}

#[test]
fn shift_and_alt_while_dragging() {
    // The pointer moves the helper by 12 and 10 on a canvas at 50%.
    let (before, plain, placed, _) = drag_child(None);
    let chat = Rect {
        x: 48.0,
        y: 48.0,
        w: 300.0,
        h: 0.0,
    };
    assert_eq!(
        plain.x + plain.w,
        chat.x + chat.w,
        "it snaps to the right edge of the chat"
    );
    assert_eq!(plain.y, before.y + 10.0);
    assert_eq!(
        placed,
        Some(Point {
            x: plain.x,
            y: plain.y
        })
    );

    let (before, alt, placed, guides) = drag_child(Some(egui::Modifiers::ALT));
    assert_eq!(
        (alt.x, alt.y),
        (before.x + 12.0, before.y + 10.0),
        "Alt snaps to nothing"
    );
    assert_eq!(placed, Some(Point { x: alt.x, y: alt.y }));
    assert!(!guides.is_empty());

    let (before, shift, placed, guides) = drag_child(Some(egui::Modifiers::SHIFT));
    let on_grid = |value: f64| (value / 20.0).round() * 20.0;
    assert_eq!(
        (shift.x, shift.y),
        (on_grid(before.x + 12.0), on_grid(before.y + 10.0))
    );
    assert_eq!(
        placed,
        Some(Point {
            x: shift.x,
            y: shift.y
        })
    );
    assert!(!guides.is_empty());
}

#[test]
fn click_selects_node_and_never_stores_position() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);

    let before = world_rect(&canvas, "call:c1");
    let center = screen_rect_of(&canvas, before).center();
    let actions = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(center), press(center), release(center)],
    );
    assert_eq!(actions, vec![CanvasAction::Select("call:c1".to_string())]);
    assert!(canvas.placed.is_empty());
    assert_eq!(world_rect(&canvas, "call:c1"), before);
}

#[test]
fn small_jitter_selects_instead_of_dragging() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);

    let before = world_rect(&canvas, "call:c1");
    let center = screen_rect_of(&canvas, before).center();
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(center), press(center)],
    );
    let jitter = center + egui::vec2(3.0, 0.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        116.0,
        VIEW,
        vec![move_to(jitter)],
    );
    assert!(canvas.placed.is_empty());
    let actions = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        132.0,
        VIEW,
        vec![release(jitter)],
    );
    assert_eq!(actions, vec![CanvasAction::Select("call:c1".to_string())]);
    assert!(canvas.placed.is_empty());
    assert_eq!(world_rect(&canvas, "call:c1"), before);
}

#[test]
fn node_vanishing_during_drag_cancels_drag_state() {
    let ctx = context();
    let full = vec![tree_two()];
    let root_only = vec![tree_root_only()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &full, &hidden, palette, VIEW, 0.0);

    let before = world_rect(&canvas, "call:c1");
    let start = screen_rect_of(&canvas, before).center();
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &full,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(start), press(start)],
    );
    let moved = start + egui::vec2(6.0, 5.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &full,
        &hidden,
        None,
        palette,
        true,
        116.0,
        VIEW,
        vec![move_to(moved)],
    );
    let dragged = world_rect(&canvas, "call:c1");
    assert!(canvas.placed.contains_key("call:c1"));
    assert!(matches!(&canvas.gesture, super::view::Gesture::Node { .. }));

    let actions = run_frame(
        &ctx,
        &mut canvas,
        &root_only,
        &hidden,
        None,
        palette,
        true,
        132.0,
        VIEW,
        Vec::new(),
    );
    assert!(actions.is_empty());
    assert!(matches!(&canvas.gesture, super::view::Gesture::None));
    assert!(canvas.guides.is_empty());
    assert_eq!(
        canvas.placed.get("call:c1"),
        Some(&Point {
            x: dragged.x,
            y: dragged.y
        })
    );
    assert!(canvas.positions.get("call:c1").is_none());
    assert_eq!(canvas.positions.len(), 1);

    let actions = run_frame(
        &ctx,
        &mut canvas,
        &root_only,
        &hidden,
        None,
        palette,
        true,
        148.0,
        VIEW,
        vec![release(moved)],
    );
    assert!(actions.is_empty());
}

#[test]
fn a_new_helper_does_not_pull_a_node_that_is_held_still() {
    let ctx = context();
    let before = vec![tree_two()];
    let mut grown = tree_two();
    grown.nodes.push(make_node(
        "call:c2",
        Some("session:s1"),
        NodeKind::Call,
        NodeRole::Reader,
        false,
    ));
    let after = vec![grown];
    let hidden = HashMap::new();
    let palette = &light();
    let mut later = Canvas::default();
    let _ = idle(&context(), &mut later, &after, &hidden, palette, VIEW, 0.0);
    // The chat stays where it is when the helper comes, so only the way from it counts.
    let from_chat = world_rect(&later, "call:c2").x - world_rect(&later, "session:s1").x;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &before, &hidden, palette, VIEW, 0.0);
    canvas.view.following = false;
    canvas.view.transform = Transform {
        x: 0.0,
        y: 0.0,
        scale: 1.0,
    };
    let _ = idle(&ctx, &mut canvas, &before, &hidden, palette, VIEW, 16.0);
    let start = screen_rect_of(&canvas, world_rect(&canvas, "call:c1")).center();
    // Almost below where the new helper will be.
    let goal = world_rect(&canvas, "session:s1").x + from_chat;
    let travel = goal - 4.0 - world_rect(&canvas, "call:c1").x;
    let held = start + egui::vec2(travel as f32, 60.0);
    let mut now = 100.0;
    let mut frame = |canvas: &mut Canvas, trees: &[Tree], events: Vec<egui::Event>| {
        now += 16.0;
        let _ = run_frame(
            &ctx, canvas, trees, &hidden, None, palette, false, now, VIEW, events,
        );
    };
    frame(&mut canvas, &before, vec![move_to(start), press(start)]);
    frame(&mut canvas, &before, vec![move_to(held)]);
    let dragged = world_rect(&canvas, "call:c1");
    assert_eq!(dragged.x, goal - 4.0);

    frame(&mut canvas, &after, Vec::new());
    frame(&mut canvas, &after, Vec::new());
    let sibling = world_rect(&canvas, "call:c2");
    let distance = (sibling.x - dragged.x).abs();
    assert!(
        distance > 0.0 && distance <= 7.0,
        "the new helper must be near enough to snap to: {distance}"
    );
    assert_eq!(world_rect(&canvas, "call:c1"), dragged);

    // Moving the pointer again snaps as usual.
    frame(
        &mut canvas,
        &after,
        vec![move_to(held + egui::vec2(1.0, 0.0))],
    );
    assert_eq!(world_rect(&canvas, "call:c1").x, sibling.x);
}

#[test]
fn methods_before_first_frame_are_applied_next_frame() {
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();

    let ctx = context();
    let mut canvas = Canvas::default();
    assert_eq!(canvas.zoom_percent(), 100);
    assert!(canvas.is_following());
    canvas.zoom_by(1.15);
    assert!(!canvas.is_following());
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    assert_eq!(canvas.zoom_percent(), 115);
    assert!(!canvas.is_following());

    let ctx = context();
    let mut canvas = Canvas::default();
    canvas.fit();
    assert!(canvas.is_following());
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let expected_fit = fit_in_view(&canvas, &canvas.bounds);
    assert_eq!(canvas.view.transform, expected_fit);
    assert!(canvas.is_following());

    let ctx = context();
    let mut canvas = Canvas::default();
    canvas.zoom_by(1.15);
    canvas.reset_zoom();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    assert_eq!(canvas.zoom_percent(), 100);
    assert!(approx(canvas.view.transform.x, 0.0));
    assert!(approx(canvas.view.transform.y, 0.0));

    let ctx = context();
    let mut canvas = Canvas::default();
    let _ = idle(
        &ctx,
        &mut canvas,
        &[],
        &hidden,
        palette,
        egui::vec2(0.0, 0.0),
        0.0,
    );
    canvas.zoom_by(1.15);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    assert_eq!(canvas.zoom_percent(), 115);
}

#[test]
fn empty_trees_do_not_panic() {
    let ctx = context();
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let actions = idle(&ctx, &mut canvas, &[], &hidden, palette, VIEW, 0.0);
    assert!(actions.is_empty());
    assert!(canvas.positions.is_empty());
    let actions = idle(&ctx, &mut canvas, &[], &hidden, palette, VIEW, 1000.0);
    assert!(actions.is_empty());
}

#[test]
fn wheel_pans_and_pinch_zoom_clamps_around_pointer() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let fitted = canvas.view.transform;
    let center = egui::pos2(400.0, 300.0);
    let wheel = |delta: egui::Vec2| egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta,
        phase: egui::TouchPhase::Move,
        source: egui::MouseWheelSource::Unknown,
        modifiers: egui::Modifiers::NONE,
    };
    // egui's positive Y moves content down, so a wheel delta of -4 moves the view up by 4.
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(center), wheel(egui::vec2(0.0, -4.0))],
    );
    assert!(!canvas.is_following());
    assert!(approx(canvas.view.transform.x, fitted.x));
    assert!(approx(canvas.view.transform.y, fitted.y - 4.0));

    let ctx = context();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let fitted = canvas.view.transform;
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(center), wheel(egui::vec2(-4.0, 0.0))],
    );
    assert!(!canvas.is_following());
    assert!(approx(canvas.view.transform.x, fitted.x - 4.0));
    assert!(approx(canvas.view.transform.y, fitted.y));

    let ctx = context();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let fitted = canvas.view.transform;
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(center), egui::Event::Zoom(1.5)],
    );
    assert!(!canvas.is_following());
    assert_eq!(canvas.zoom_percent(), 118);
    let expected = crate::layout::zoom_at_point(fitted, 1.18, Point { x: 400.0, y: 300.0 });
    assert!(approx(canvas.view.transform.x, expected.x));
    assert!(approx(canvas.view.transform.y, expected.y));
    assert!(approx(canvas.view.transform.scale, 1.18));
}

#[test]
fn ctrl_wheel_zoom_in_canvas_matches_the_page() {
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let center = egui::pos2(400.0, 300.0);
    let wheel = |unit, delta_y, modifiers| egui::Event::MouseWheel {
        unit,
        delta: egui::vec2(0.0, delta_y),
        phase: egui::TouchPhase::Move,
        source: egui::MouseWheelSource::Unknown,
        modifiers,
    };
    for (unit, delta_y, expected) in [
        (egui::MouseWheelUnit::Line, -1.0, 0.85),
        (egui::MouseWheelUnit::Line, 1.0, 1.18),
        (egui::MouseWheelUnit::Point, 10.0, (10.0_f64 * 0.002).exp()),
    ] {
        let ctx = context();
        ctx.options_mut(|options| {
            options.input_options.line_scroll_speed = 100.0;
            options.input_options.scroll_zoom_speed = 0.0;
        });
        let mut canvas = Canvas::default();
        let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
        let fitted = canvas.view.transform.scale;
        let _ = run_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            true,
            100.0,
            VIEW,
            vec![move_to(center), wheel(unit, delta_y, egui::Modifiers::CTRL)],
        );
        let ratio = canvas.view.transform.scale / fitted;
        assert!(
            approx(ratio, expected),
            "{unit:?} delta {delta_y} should zoom by {expected}, got {ratio}"
        );
        let after = canvas.view.transform;
        let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 116.0);
        assert_eq!(
            canvas.view.transform, after,
            "one wheel event must not keep zooming on later frames"
        );
    }
}

#[test]
fn wheel_over_the_minimap_pans_and_zooms_the_canvas() {
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let view_rect = egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW);
    let over_minimap = super::minimap::minimap_rect(view_rect).center();
    let wheel = |delta_y: f32, modifiers| egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, delta_y),
        phase: egui::TouchPhase::Move,
        source: egui::MouseWheelSource::Unknown,
        modifiers,
    };

    let ctx = context();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    bring_up_minimap(&mut canvas);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    let before = canvas.view.transform;
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(over_minimap), wheel(6.0, egui::Modifiers::NONE)],
    );
    assert!(!canvas.is_following());
    assert!(approx(canvas.view.transform.x, before.x));
    assert!(approx(canvas.view.transform.y, before.y + 6.0));

    let ctx = context();
    ctx.options_mut(|options| options.input_options.scroll_zoom_speed = 0.0);
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    bring_up_minimap(&mut canvas);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    let before = canvas.view.transform;
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(over_minimap), wheel(10.0, egui::Modifiers::CTRL)],
    );
    let expected = before.scale * (10.0_f64 * 0.002).exp();
    assert!(approx(canvas.view.transform.scale, expected));
}

#[test]
fn running_time_repaints_each_second_only_where_it_is_drawn() {
    let ctx = context();
    crate::new_look::motion::set_reduced(&ctx, true);
    let hidden = HashMap::new();
    let palette = &light();
    let mut root = make_node(
        "session:s1",
        None,
        NodeKind::Session,
        NodeRole::Architect,
        false,
    );
    root.started_at = 1000.0;
    let mut helper = make_node(
        "call:c1",
        Some("session:s1"),
        NodeKind::Call,
        NodeRole::Implementor,
        true,
    );
    helper.started_at = 1000.0;
    let trees = vec![Tree {
        key: "s1".to_string(),
        root_id: Some("session:s1".to_string()),
        nodes: vec![root, helper],
    }];
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 10_000.0);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 10_016.0);
    let (_, near_delay) = frame_output(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        10_032.0,
        VIEW,
        Vec::new(),
    );
    assert_eq!(near_delay, Duration::from_millis(super::REPAINT_TIMER_MS));
    canvas.zoom_by(0.5);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 10_048.0);
    let (_, middle_delay) = frame_output(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        10_064.0,
        VIEW,
        Vec::new(),
    );
    assert!(approx(canvas.view.transform.scale, 0.5));
    assert!(
        middle_delay > Duration::from_millis(super::REPAINT_TIMER_MS),
        "the hidden running time must not wake the window: {middle_delay:?}"
    );
}

#[test]
fn background_press_pans_canvas() {
    for which in [egui::PointerButton::Primary, egui::PointerButton::Middle] {
        let ctx = context();
        let trees = vec![tree_two()];
        let hidden = HashMap::new();
        let palette = &light();
        let mut canvas = Canvas::default();
        let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
        let fitted = canvas.view.transform;
        let start = EMPTY_SPOT;
        let _ = run_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            true,
            100.0,
            VIEW,
            vec![move_to(start), pointer_button(start, which, true)],
        );
        let next = start + egui::vec2(40.0, 30.0);
        let _ = run_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            true,
            116.0,
            VIEW,
            vec![move_to(next)],
        );
        let _ = run_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            true,
            132.0,
            VIEW,
            vec![pointer_button(next, which, false)],
        );
        assert!(!canvas.is_following());
        assert!(approx(canvas.view.transform.x, fitted.x + 40.0));
        assert!(approx(canvas.view.transform.y, fitted.y + 30.0));
        assert!(canvas.placed.is_empty());
    }
}

#[test]
fn inspector_resize_grab_does_not_pan_or_drag_canvas() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let mut panel_left = settle_with_inspector(&ctx, &mut canvas, &trees, &hidden, palette);
    let fitted = canvas.view.transform;
    let placed_before = canvas.placed.clone();
    let settled_left = panel_left;
    // A point 2 px inside the canvas, in the panel's 3 px resize grab strip.
    let press_pos = egui::pos2(panel_left - 2.0, 300.0);
    let _ = run_with_inspector(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        100.0,
        vec![move_to(press_pos), press(press_pos)],
        &mut panel_left,
    );
    let moved = egui::pos2(press_pos.x, press_pos.y + 60.0);
    let _ = run_with_inspector(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        116.0,
        vec![move_to(moved)],
        &mut panel_left,
    );
    let _ = run_with_inspector(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        132.0,
        vec![release(moved)],
        &mut panel_left,
    );
    // egui snaps the panel's edge to the pointer, so the view may change by those 2 points and the canvas fits
    // again. A pan would stop it from following and move it by 60 points.
    assert!(canvas.is_following());
    assert_eq!(canvas.view.transform, fit_in_view(&canvas, &canvas.bounds));
    assert!(approx(canvas.view.transform.y, fitted.y));
    assert_eq!(canvas.placed, placed_before);

    // The same press moved sideways must resize the panel, or this test would prove nothing.
    for (time, events) in [
        (200.0, vec![move_to(press_pos), press(press_pos)]),
        (216.0, vec![move_to(press_pos - egui::vec2(40.0, 0.0))]),
        (232.0, vec![release(press_pos - egui::vec2(40.0, 0.0))]),
    ] {
        let _ = run_with_inspector(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            time,
            events,
            &mut panel_left,
        );
    }
    assert!(
        panel_left < settled_left - 20.0,
        "the panel did not get the drag: {panel_left}"
    );
    assert_eq!(canvas.placed, placed_before);
}

#[test]
fn wheel_over_inspector_does_not_move_canvas() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let mut panel_left = settle_with_inspector(&ctx, &mut canvas, &trees, &hidden, palette);
    let fitted = canvas.view.transform;
    let over_panel = egui::pos2(panel_left + 20.0, 300.0);
    let wheel = egui::Event::MouseWheel {
        unit: egui::MouseWheelUnit::Point,
        delta: egui::vec2(0.0, -4.0),
        phase: egui::TouchPhase::Move,
        source: egui::MouseWheelSource::Unknown,
        modifiers: egui::Modifiers::NONE,
    };
    let _ = run_with_inspector(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        100.0,
        vec![move_to(over_panel), wheel],
        &mut panel_left,
    );
    assert!(approx(canvas.view.transform.x, fitted.x));
    assert!(approx(canvas.view.transform.y, fitted.y));
    assert!(approx(canvas.view.transform.scale, fitted.scale));
    assert!(canvas.is_following());
}

#[test]
fn dash_repaint_waits_for_next_step() {
    assert!(approx(super::dash_repaint_wait_ms(0.0), 200.0));
    assert!(approx(super::dash_repaint_wait_ms(1000.0), 200.0));
    assert!(approx(super::dash_repaint_wait_ms(1050.0), 150.0));
    assert!(approx(super::dash_repaint_wait_ms(1199.0), 5.0));
    assert!(approx(super::dash_repaint_wait_ms(f64::NAN), 200.0));
}

#[test]
fn two_hundred_nodes_do_not_panic() {
    let ctx = context();
    let hidden = HashMap::new();
    let palette = &light();
    let mut nodes = vec![make_node(
        "session:s1",
        None,
        NodeKind::Session,
        NodeRole::Architect,
        false,
    )];
    for index in 0..199 {
        nodes.push(make_node(
            &format!("call:{index}"),
            Some("session:s1"),
            NodeKind::Call,
            NodeRole::Implementor,
            false,
        ));
    }
    let trees = vec![Tree {
        key: "s1".to_string(),
        root_id: Some("session:s1".to_string()),
        nodes,
    }];
    let mut canvas = Canvas::default();
    let actions = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    assert!(actions.is_empty());
    assert_eq!(canvas.positions.len(), 200);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 100.0);
}

#[test]
fn very_small_view_does_not_panic() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    for screen in [
        egui::vec2(1.0, 1.0),
        egui::vec2(10.0, 10.0),
        egui::vec2(0.0, 0.0),
        VIEW,
    ] {
        let actions = run_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            Some("call:c1"),
            palette,
            true,
            0.0,
            screen,
            Vec::new(),
        );
        assert!(actions.is_empty());
    }
}

#[test]
fn selection_change_reveals_node_in_view() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);

    // With auto-fit on, all cards stay in view anyway.
    canvas.view.following = false;
    let rect = world_rect(&canvas, "call:c1");
    canvas.view.transform = Transform {
        x: -2000.0,
        y: -2000.0,
        scale: 1.0,
    };
    let before = canvas.view.transform;
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        Some("call:c1"),
        palette,
        true,
        100.0,
        VIEW,
        Vec::new(),
    );
    let expected = crate::layout::reveal_transform(before, rect, 800.0, 600.0);
    assert_eq!(canvas.view.transform, expected);

    let before_resize = Transform {
        x: 480.0,
        y: 150.0,
        scale: 1.0,
    };
    canvas.view.transform = before_resize;
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        Some("call:c1"),
        palette,
        true,
        116.0,
        egui::vec2(500.0, 400.0),
        Vec::new(),
    );
    let expected_resize = crate::layout::reveal_transform(before_resize, rect, 500.0, 400.0);
    assert_ne!(expected_resize, before_resize);
    assert_eq!(canvas.view.transform, expected_resize);
}

#[test]
fn focused_node_moves_with_arrows_and_selects_with_space() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let before = world_rect(&canvas, "call:c1");

    let marks = CardMarks::default();
    let input = CanvasInput {
        trees: &trees,
        hidden_counts: &hidden,
        selected: None,
        palette,
        show_minimap: true,
        now_ms: 100.0,
        marks: &marks,
        canvas_menu_options: &|| crate::state::cards::canvas_menu_options(&trees, &marks),
    };
    let raw = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
        time: Some(0.1),
        events: vec![key_event(egui::Key::ArrowRight)],
        ..Default::default()
    };
    let mut actions = Vec::new();
    let output = ctx.run_ui(raw, |ui| {
        let focus_id = ui.make_persistent_id(("canvas-node", "call:c1"));
        ui.ctx().memory_mut(|memory| memory.request_focus(focus_id));
        actions = canvas.show(ui, &input);
    });
    output.drop_without_applying_deltas();
    assert!(actions.is_empty());
    let moved = world_rect(&canvas, "call:c1");
    assert_eq!(moved.x, before.x + 10.0);
    assert_eq!(moved.y, before.y);
    assert_eq!(
        canvas.placed.get("call:c1"),
        Some(&Point {
            x: moved.x,
            y: moved.y
        })
    );

    let raw = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
        time: Some(0.2),
        events: vec![key_event(egui::Key::Space)],
        ..Default::default()
    };
    let mut actions = Vec::new();
    let output = ctx.run_ui(raw, |ui| {
        actions = canvas.show(ui, &input);
    });
    output.drop_without_applying_deltas();
    assert_eq!(actions, vec![CanvasAction::Select("call:c1".to_string())]);
}

#[test]
fn tab_visits_offscreen_node_and_reveals_it() {
    let ctx = context();
    let trees = vec![tree_root_only(), tree_second()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    canvas.view.transform = Transform {
        x: 5000.0,
        y: 5000.0,
        scale: 1.0,
    };
    let marks = CardMarks::default();
    let input = CanvasInput {
        trees: &trees,
        hidden_counts: &hidden,
        selected: None,
        palette,
        show_minimap: true,
        now_ms: 100.0,
        marks: &marks,
        canvas_menu_options: &|| crate::state::cards::canvas_menu_options(&trees, &marks),
    };
    let mut actions = Vec::new();
    let mut focused_second = None;
    for step in 0..2 {
        let raw = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
            time: Some(0.1 + step as f64 * 0.1),
            events: vec![key_event(egui::Key::Tab)],
            ..Default::default()
        };
        let output = ctx.run_ui(raw, |ui| {
            focused_second = Some(ui.make_persistent_id(("canvas-node", "session:s2")));
            actions = canvas.show(ui, &input);
        });
        output.drop_without_applying_deltas();
    }
    assert!(actions.is_empty());
    assert_eq!(ctx.memory(|memory| memory.focused()), focused_second);
    let rect = world_rect(&canvas, "session:s2");
    let screen = screen_rect_of(&canvas, rect);
    let view = egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW);
    assert!(screen.intersects(view));
}

#[test]
fn dragged_position_survives_missing_node_until_auto_arrange() {
    let ctx = context();
    let full = vec![tree_two()];
    let root_only = vec![tree_root_only()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &full, &hidden, palette, VIEW, 0.0);
    let original = world_rect(&canvas, "call:c1");
    let root_original = world_rect(&canvas, "session:s1");

    let start = screen_rect_of(&canvas, original).center();
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &full,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(start), press(start)],
    );
    let moved_to = start + egui::vec2(60.0, 40.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &full,
        &hidden,
        None,
        palette,
        true,
        116.0,
        VIEW,
        vec![move_to(moved_to)],
    );
    let dragged = world_rect(&canvas, "call:c1");
    assert_ne!(dragged, original);
    assert_eq!(
        canvas.placed.get("call:c1"),
        Some(&Point {
            x: dragged.x,
            y: dragged.y
        })
    );
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &full,
        &hidden,
        None,
        palette,
        true,
        132.0,
        VIEW,
        vec![release(moved_to)],
    );

    let _ = idle(&ctx, &mut canvas, &root_only, &hidden, palette, VIEW, 148.0);
    assert_eq!(canvas.positions.len(), 1);
    assert!(canvas.positions.get("call:c1").is_none());
    assert_eq!(
        canvas.placed.get("call:c1"),
        Some(&Point {
            x: dragged.x,
            y: dragged.y
        })
    );
    let reference_ctx = context();
    let mut reference = Canvas::default();
    let _ = idle(
        &reference_ctx,
        &mut reference,
        &root_only,
        &hidden,
        palette,
        VIEW,
        0.0,
    );
    assert_eq!(canvas.positions, reference.positions);
    assert_eq!(canvas.bounds, reference.bounds);
    assert_eq!(canvas.edges, reference.edges);
    // Without a helper the card is lower, because it has no strip of badges.
    let root = world_rect(&canvas, "session:s1");
    assert_eq!((root.x, root.y), (root_original.x, root_original.y));

    canvas.fit();
    let _ = idle(&ctx, &mut canvas, &root_only, &hidden, palette, VIEW, 164.0);
    assert_eq!(canvas.view.transform, fit_in_view(&canvas, &canvas.bounds));

    let _ = idle(&ctx, &mut canvas, &full, &hidden, palette, VIEW, 180.0);
    assert_eq!(world_rect(&canvas, "call:c1"), dragged);
    assert_eq!(world_rect(&canvas, "session:s1"), root_original);

    canvas.auto_arrange(&BTreeSet::new());
    assert!(canvas.placed.is_empty());
    let _ = idle(&ctx, &mut canvas, &full, &hidden, palette, VIEW, 196.0);
    assert!(canvas.placed.is_empty());
    assert_eq!(world_rect(&canvas, "call:c1"), original);
}

#[test]
fn minimap_press_does_not_drift_while_pointer_stays_still() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    bring_up_minimap(&mut canvas);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    let before = canvas.view.transform;
    let press_pos = egui::pos2(160.0, 480.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(press_pos), press(press_pos)],
    );
    let after_first = canvas.view.transform;
    assert_ne!(after_first, before);
    for step in 0..20 {
        let _ = idle(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            VIEW,
            116.0 + step as f64 * 16.0,
        );
        assert_eq!(
            canvas.view.transform, after_first,
            "a still pointer moved the view on frame {step}"
        );
    }
    let moved_pos = press_pos + egui::vec2(20.0, 10.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        500.0,
        VIEW,
        vec![move_to(moved_pos)],
    );
    assert_ne!(canvas.view.transform, after_first);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        516.0,
        VIEW,
        vec![release(moved_pos)],
    );
}

#[test]
fn dragging_moves_only_the_node_and_hold_still_does_nothing() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let root_before = world_rect(&canvas, "session:s1");
    let child_before = world_rect(&canvas, "call:c1");
    let edge_before = canvas
        .edges
        .iter()
        .find(|edge| edge.child_id == "call:c1")
        .expect("the dragged node should have an edge")
        .points
        .clone();
    let start = screen_rect_of(&canvas, child_before).center();
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(start), press(start)],
    );
    let recomputes_before_move = canvas.layout_recomputes;
    let moved_to = start + egui::vec2(60.0, 40.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        116.0,
        VIEW,
        vec![move_to(moved_to)],
    );
    let dragged = world_rect(&canvas, "call:c1");
    assert_ne!(dragged, child_before);
    assert_eq!(
        canvas.layout_recomputes, recomputes_before_move,
        "dragging must not lay out every tree again"
    );
    assert_eq!(world_rect(&canvas, "session:s1"), root_before);
    assert_eq!(canvas.positions.len(), 2);
    let expected_edges = crate::layout::compute_edges(&canvas.layout_trees, &canvas.positions);
    assert_eq!(canvas.edges, expected_edges);
    let edge_after = canvas
        .edges
        .iter()
        .find(|edge| edge.child_id == "call:c1")
        .expect("the dragged node should keep its edge")
        .points
        .clone();
    assert_ne!(edge_after, edge_before);
    assert_eq!(
        canvas.bounds,
        crate::layout::compute_bounds(&canvas.positions)
    );

    let recomputes_while_still = canvas.layout_recomputes;
    let positions_before = canvas.positions.clone();
    let edges_before = canvas.edges.clone();
    let bounds_before = canvas.bounds;
    let placed_before = canvas.placed.clone();
    let guides_before = canvas.guides.clone();
    for step in 0..5 {
        let _ = idle(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            VIEW,
            132.0 + step as f64 * 16.0,
        );
        assert_eq!(canvas.positions, positions_before);
        assert_eq!(canvas.edges, edges_before);
        assert_eq!(canvas.bounds, bounds_before);
        assert_eq!(canvas.placed, placed_before);
        assert_eq!(canvas.guides, guides_before);
        assert_eq!(
            canvas.layout_recomputes, recomputes_while_still,
            "holding still scheduled another layout on frame {step}"
        );
    }
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        300.0,
        VIEW,
        vec![release(moved_to)],
    );
    assert!(matches!(canvas.gesture, super::view::Gesture::None));
    assert_eq!(world_rect(&canvas, "call:c1"), dragged);
}

#[test]
fn tab_revealed_node_stays_visible_at_minimum_zoom() {
    let ctx = context();
    let tree_count: usize = 80;
    let trees: Vec<Tree> = (0..tree_count)
        .map(|index| {
            let key = format!("s{index}");
            let id = format!("session:{key}");
            Tree {
                key: key.clone(),
                root_id: Some(id.clone()),
                nodes: vec![make_node(
                    &id,
                    None,
                    NodeKind::Session,
                    NodeRole::Reader,
                    false,
                )],
            }
        })
        .collect();
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    // The last tree was dragged so far away that automatic fit hits the FIT_MIN_SCALE=0.04 floor on 800x600.
    let far_away = Point {
        x: 40_000.0,
        y: 48.0,
    };
    canvas.placed.insert("session:s79".to_string(), far_away);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    assert!(approx(canvas.view.transform.scale, FIT_MIN_SCALE));
    let view = egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW);
    let last_id = "session:s79";
    assert!(
        !screen_rect_of(&canvas, world_rect(&canvas, last_id)).intersects(view),
        "the last tree must start outside the fitted view"
    );
    let mut target_id = None;
    for step in 0..tree_count {
        let now_ms = 100.0 + step as f64 * 16.0;
        let marks = CardMarks::default();
        let input = CanvasInput {
            trees: &trees,
            hidden_counts: &hidden,
            selected: None,
            palette,
            show_minimap: true,
            now_ms,
            marks: &marks,
            canvas_menu_options: &|| crate::state::cards::canvas_menu_options(&trees, &marks),
        };
        let raw = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
            time: Some(now_ms / 1000.0),
            events: vec![key_event(egui::Key::Tab)],
            ..Default::default()
        };
        let mut actions = Vec::new();
        let output = ctx.run_ui(raw, |ui| {
            target_id = Some(ui.make_persistent_id(("canvas-node", last_id)));
            actions = canvas.show(ui, &input);
        });
        output.drop_without_applying_deltas();
        assert!(actions.is_empty());
    }
    assert_eq!(ctx.memory(|memory| memory.focused()), target_id);
    let revealed_transform = canvas.view.transform;
    assert!(screen_rect_of(&canvas, world_rect(&canvas, last_id)).intersects(view));
    for step in 0..5 {
        let _ = idle(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            VIEW,
            400.0 + step as f64 * 16.0,
        );
        assert!(
            screen_rect_of(&canvas, world_rect(&canvas, last_id)).intersects(view),
            "frame {step} fitted the revealed node away"
        );
    }
    assert_eq!(canvas.view.transform, revealed_transform);
}

#[test]
fn middle_press_on_minimap_does_not_pan() {
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();

    let ctx = context();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    bring_up_minimap(&mut canvas);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    let before = canvas.view.transform;
    let minimap_press = egui::pos2(90.0, 530.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        100.0,
        VIEW,
        vec![
            move_to(minimap_press),
            pointer_button(minimap_press, egui::PointerButton::Middle, true),
        ],
    );
    let moved_to = minimap_press + egui::vec2(30.0, 10.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        116.0,
        VIEW,
        vec![move_to(moved_to)],
    );
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        132.0,
        VIEW,
        vec![pointer_button(moved_to, egui::PointerButton::Middle, false)],
    );
    assert_eq!(canvas.view.transform, before);
    assert!(matches!(canvas.gesture, super::view::Gesture::None));
}

#[test]
fn a_much_narrower_window_lays_out_chats_again_once() {
    let ctx = context();
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let trees: Vec<Tree> = (0..4)
        .map(|index| {
            let id = format!("session:s{index}");
            Tree {
                key: format!("s{index}"),
                root_id: Some(id.clone()),
                nodes: vec![make_node(
                    &id,
                    None,
                    NodeKind::Session,
                    NodeRole::Reader,
                    false,
                )],
            }
        })
        .collect();
    let wide = egui::vec2(2400.0, 800.0);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, wide, 0.0);
    let wide_tops: Vec<f64> = (0..trees.len())
        .map(|index| world_rect(&canvas, &format!("session:s{index}")).y)
        .collect();
    assert!(
        wide_tops.windows(2).all(|pair| pair[0] == pair[1]),
        "the wide window puts all chats on one shelf: {wide_tops:?}"
    );
    let recomputes_before = canvas.layout_recomputes;
    let narrow = egui::vec2(600.0, 800.0);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, narrow, 16.0);
    let narrow_tops: Vec<f64> = (0..trees.len())
        .map(|index| world_rect(&canvas, &format!("session:s{index}")).y)
        .collect();
    let mut distinct = narrow_tops.clone();
    distinct.sort_by(f64::total_cmp);
    distinct.dedup();
    assert!(
        distinct.len() > 1,
        "the narrower window puts the chats on more shelves: {narrow_tops:?}"
    );
    assert_eq!(
        canvas.layout_recomputes,
        recomputes_before + 1,
        "one resize lays out exactly once"
    );
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, narrow, 32.0);
    assert_eq!(
        canvas.layout_recomputes,
        recomputes_before + 1,
        "staying at that size does not lay out again"
    );

    // The inspector of a selected node takes room, but must not move the chats, and neither must closing it.
    let mut select = |selected: Option<&str>, size: egui::Vec2, now_ms: f64| {
        let _ = run_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            selected,
            palette,
            true,
            now_ms,
            size,
            vec![],
        );
        let tops: Vec<f64> = (0..trees.len())
            .map(|index| world_rect(&canvas, &format!("session:s{index}")).y)
            .collect();
        (canvas.layout_recomputes, tops)
    };
    let before = select(None, wide, 48.0);
    assert_eq!(select(Some("session:s1"), narrow, 64.0), before);
    assert_eq!(select(None, wide, 80.0), before);
    assert_eq!(
        select(None, narrow, 96.0).0,
        before.0 + 1,
        "without a selection it lays out again"
    );
}

#[test]
fn review_reaches_the_card_label() {
    let mut node = make_node("a", None, NodeKind::Session, NodeRole::Architect, false);
    let plain = super::node::accessible_label(&node);
    node.review_label = Some("Audit done · debloat skipped".to_string());
    assert_eq!(
        super::node::accessible_label(&node),
        format!("{plain}, Audit done · debloat skipped")
    );
}

// ---------------------------------------------------------------------------
// Card marks and the right-click menu

fn key_event_with(key: egui::Key, modifiers: egui::Modifiers) -> egui::Event {
    egui::Event::Key {
        key,
        physical_key: Some(key),
        pressed: true,
        repeat: false,
        modifiers,
    }
}

fn collect_menu_text(shape: &egui::Shape, out: &mut Vec<(String, egui::Rect)>) {
    match shape {
        egui::Shape::Text(text) => out.push((
            text.galley.text().to_owned(),
            text.galley.rect.translate(text.pos.to_vec2()),
        )),
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_menu_text(shape, out);
            }
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn menu_raw(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    selected: Option<&str>,
    palette: &Palette,
    now_ms: f64,
    screen: egui::Vec2,
    events: Vec<egui::Event>,
    marks: &CardMarks,
) -> (Vec<CanvasAction>, egui::FullOutput) {
    let input = CanvasInput {
        trees,
        hidden_counts: hidden,
        selected,
        palette,
        show_minimap: true,
        now_ms,
        marks,
        canvas_menu_options: &|| crate::state::cards::canvas_menu_options(trees, marks),
    };
    let raw = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, screen)),
        time: Some(now_ms / 1000.0),
        events,
        ..Default::default()
    };
    let mut actions = Vec::new();
    let output = ctx.run_ui(raw, |ui| {
        actions = canvas.show(ui, &input);
    });
    (actions, output)
}

#[allow(clippy::too_many_arguments)]
fn menu_frame(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    selected: Option<&str>,
    palette: &Palette,
    now_ms: f64,
    screen: egui::Vec2,
    events: Vec<egui::Event>,
    marks: &CardMarks,
) -> (Vec<CanvasAction>, Vec<(String, egui::Rect)>) {
    let (actions, output) = menu_raw(
        ctx, canvas, trees, hidden, selected, palette, now_ms, screen, events, marks,
    );
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_menu_text(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    (actions, texts)
}

fn menu_text_center(texts: &[(String, egui::Rect)], needle: &str) -> egui::Pos2 {
    texts
        .iter()
        .find(|(text, _)| text == needle)
        .map(|(_, rect)| rect.center())
        .unwrap_or_else(|| {
            panic!(
                "missing {needle:?}; rendered: {:?}",
                texts
                    .iter()
                    .map(|(text, _)| text.as_str())
                    .collect::<Vec<_>>()
            )
        })
}

#[allow(clippy::too_many_arguments)]
fn right_click_canvas(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    selected: Option<&str>,
    palette: &Palette,
    time: &mut f64,
    marks: &CardMarks,
    pos: egui::Pos2,
) {
    let mut frame = |events: Vec<egui::Event>| {
        menu_frame(
            ctx, canvas, trees, hidden, selected, palette, *time, VIEW, events, marks,
        );
        *time += 16.0;
    };
    frame(vec![move_to(pos)]);
    frame(vec![pointer_button(
        pos,
        egui::PointerButton::Secondary,
        true,
    )]);
    frame(vec![pointer_button(
        pos,
        egui::PointerButton::Secondary,
        false,
    )]);
    frame(Vec::new());
}

#[allow(clippy::too_many_arguments)]
fn click_menu_at(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    selected: Option<&str>,
    palette: &Palette,
    time: &mut f64,
    marks: &CardMarks,
    pos: egui::Pos2,
) -> Vec<CanvasAction> {
    menu_frame(
        ctx,
        canvas,
        trees,
        hidden,
        selected,
        palette,
        *time,
        VIEW,
        vec![move_to(pos)],
        marks,
    );
    *time += 16.0;
    menu_frame(
        ctx,
        canvas,
        trees,
        hidden,
        selected,
        palette,
        *time,
        VIEW,
        vec![press(pos)],
        marks,
    );
    *time += 16.0;
    let (actions, _) = menu_frame(
        ctx,
        canvas,
        trees,
        hidden,
        selected,
        palette,
        *time,
        VIEW,
        vec![release(pos)],
        marks,
    );
    *time += 16.0;
    actions
}

fn settle_marks(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    palette: &Palette,
    time: &mut f64,
    marks: &CardMarks,
) {
    for _ in 0..3 {
        menu_frame(
            ctx,
            canvas,
            trees,
            hidden,
            None,
            palette,
            *time,
            VIEW,
            Vec::new(),
            marks,
        );
        *time += 16.0;
    }
}

fn collect_swatches(shape: &egui::Shape, fill: Color32, out: &mut Vec<egui::Pos2>) {
    match shape {
        egui::Shape::Rect(rect) if rect.fill == fill && rect.rect.width() == 18.0 => {
            out.push(rect.rect.center());
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_swatches(shape, fill, out);
            }
        }
        _ => {}
    }
}

#[test]
fn right_click_opens_card_and_canvas_menus_and_closes_them() {
    let ctx = context();
    let mut canvas = Canvas::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let marks = CardMarks::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &marks,
    );

    let node_pos = screen_rect_of(&canvas, world_rect(&canvas, "call:c1")).center();
    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        node_pos,
    );
    let (_, texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    time += 16.0;
    for needle in [
        "Open details",
        "Pin here",
        "Highlight",
        "Copy summary",
        "Update DeepSeek Harness",
        "Close card",
        "Hides this helper",
    ] {
        assert!(
            texts.iter().any(|(text, _)| text.contains(needle)),
            "missing {needle:?} in {:?}",
            texts
                .iter()
                .map(|(text, _)| text.as_str())
                .collect::<Vec<_>>()
        );
    }
    let pin_pos = menu_text_center(&texts, "Pin here");
    let actions = click_menu_at(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        pin_pos,
    );
    assert_eq!(
        actions,
        vec![CanvasAction::CardMenu {
            node_id: "call:c1".to_owned(),
            choice: CardChoice::Pin,
        }]
    );

    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        egui::pos2(30.0, 300.0),
    );
    let (_, texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    time += 16.0;
    for needle in ["Auto-arrange", "Fit to view", "Clear finished helpers"] {
        assert!(
            texts.iter().any(|(text, _)| text == needle),
            "missing {needle:?}"
        );
    }
    let fit_pos = menu_text_center(&texts, "Fit to view");
    let actions = click_menu_at(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        fit_pos,
    );
    assert_eq!(actions, vec![CanvasAction::CanvasMenu(CanvasChoice::Fit)]);

    // Shift+F10 and the Menu key open the card menu for the selected card.
    for key in [
        key_event_with(egui::Key::F10, egui::Modifiers::SHIFT),
        key_event(egui::Key::Menu),
    ] {
        menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            Some("call:c1"),
            palette,
            time,
            VIEW,
            vec![key],
            &marks,
        );
        time += 16.0;
        assert!(canvas.menu_open(), "menu should open on Shift+F10 or Menu");
        let (_, texts) = menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            Some("call:c1"),
            palette,
            time,
            VIEW,
            Vec::new(),
            &marks,
        );
        time += 16.0;
        assert!(texts.iter().any(|(text, _)| text == "Open details"));
        assert!(canvas.menu_open());
        menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            Some("call:c1"),
            palette,
            time,
            VIEW,
            vec![key_event(egui::Key::Escape)],
            &marks,
        );
        time += 16.0;
        assert!(!canvas.menu_open());
        let (_, texts) = menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            Some("call:c1"),
            palette,
            time,
            VIEW,
            Vec::new(),
            &marks,
        );
        time += 16.0;
        assert!(!texts.iter().any(|(text, _)| text == "Open details"));
    }

    // A click outside closes the menu.
    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        Some("call:c1"),
        palette,
        &mut time,
        &marks,
        node_pos,
    );
    assert!(canvas.menu_open());
    click_menu_at(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        Some("call:c1"),
        palette,
        &mut time,
        &marks,
        egui::pos2(30.0, 300.0),
    );
    assert!(!canvas.menu_open());
}

#[test]
fn canvas_menu_role_chat_and_close_all_items_return_their_choices() {
    let ctx = context();
    let mut session = make_node(
        "session:s1",
        None,
        NodeKind::Session,
        NodeRole::Architect,
        false,
    );
    session.status = NodeStatus::Closed;
    let reader = make_node(
        "call:reader",
        Some("session:s1"),
        NodeKind::Call,
        NodeRole::Reader,
        false,
    );
    let trees = vec![Tree {
        key: "s1".to_owned(),
        root_id: Some("session:s1".to_owned()),
        nodes: vec![session, reader],
    }];
    let hidden = HashMap::new();
    let palette = &light();
    let marks = CardMarks::default();
    let mut canvas = Canvas::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &marks,
    );

    for (label, choice) in [
        (
            "Clear finished readers",
            CanvasChoice::ClearRole(NodeRole::Reader),
        ),
        ("Clear closed chats", CanvasChoice::ClearChats),
        ("Close all cards", CanvasChoice::CloseAll),
    ] {
        right_click_canvas(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            &mut time,
            &marks,
            egui::pos2(30.0, 300.0),
        );
        let (_, texts) = menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            time,
            VIEW,
            Vec::new(),
            &marks,
        );
        time += 16.0;
        let item_pos = menu_text_center(&texts, label);
        let actions = click_menu_at(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            &mut time,
            &marks,
            item_pos,
        );
        assert_eq!(
            actions,
            vec![CanvasAction::CanvasMenu(choice)],
            "clicking {label}"
        );
    }
}

#[test]
fn right_click_during_a_drag_does_not_open_a_menu() {
    let ctx = context();
    let mut canvas = Canvas::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let marks = CardMarks::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &marks,
    );
    let node_pos = screen_rect_of(&canvas, world_rect(&canvas, "call:c1")).center();
    let moved = node_pos + egui::vec2(24.0, 18.0);
    menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        vec![move_to(node_pos)],
        &marks,
    );
    time += 16.0;
    // Hold the primary button and drag the card past the threshold.
    menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        vec![press(node_pos)],
        &marks,
    );
    time += 16.0;
    menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        vec![move_to(moved)],
        &marks,
    );
    time += 16.0;
    // A secondary click while the card is being dragged stays quiet.
    menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        vec![pointer_button(moved, egui::PointerButton::Secondary, true)],
        &marks,
    );
    time += 16.0;
    menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        vec![pointer_button(moved, egui::PointerButton::Secondary, false)],
        &marks,
    );
    time += 16.0;
    let (_, texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    time += 16.0;
    assert!(!texts.iter().any(|(text, _)| text == "Open details"));
    menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        vec![release(moved)],
        &marks,
    );
    time += 16.0;
    // A right click after the drag opens the menu again.
    let now_pos = screen_rect_of(&canvas, world_rect(&canvas, "call:c1")).center();
    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        now_pos,
    );
    let (_, texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    assert!(texts.iter().any(|(text, _)| text == "Open details"));
}

#[test]
fn highlight_colour_row_emits_the_toggle_and_keeps_accessible_names() {
    assert_eq!(
        super::menu_popup::color_title(CardColor::Yellow, false),
        "Highlight yellow"
    );
    assert_eq!(
        super::menu_popup::color_title(CardColor::Yellow, true),
        "Remove highlight"
    );
    let ctx = context();
    let mut canvas = Canvas::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut marks = CardMarks::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &marks,
    );
    let node_pos = screen_rect_of(&canvas, world_rect(&canvas, "call:c1")).center();

    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        node_pos,
    );
    for _ in 0..20 {
        menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            time,
            VIEW,
            Vec::new(),
            &marks,
        );
        time += 16.0;
    }
    let (_, output) = menu_raw(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    time += 16.0;
    let mut centers = Vec::new();
    for clipped in &output.shapes {
        collect_swatches(&clipped.shape, palette.mark_yellow, &mut centers);
    }
    output.drop_without_applying_deltas();
    assert_eq!(centers.len(), 1, "{centers:?}");
    let actions = click_menu_at(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        centers[0],
    );
    assert_eq!(
        actions,
        vec![CanvasAction::CardMenu {
            node_id: "call:c1".to_owned(),
            choice: CardChoice::Highlight(Some(CardColor::Yellow)),
        }]
    );

    marks.colors.insert("call:c1".to_owned(), CardColor::Yellow);
    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        node_pos,
    );
    for _ in 0..20 {
        menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            time,
            VIEW,
            Vec::new(),
            &marks,
        );
        time += 16.0;
    }
    let (_, output) = menu_raw(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    time += 16.0;
    let mut centers = Vec::new();
    for clipped in &output.shapes {
        collect_swatches(&clipped.shape, palette.mark_yellow, &mut centers);
    }
    output.drop_without_applying_deltas();
    assert_eq!(centers.len(), 1, "{centers:?}");
    let actions = click_menu_at(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        centers[0],
    );
    assert_eq!(
        actions,
        vec![CanvasAction::CardMenu {
            node_id: "call:c1".to_owned(),
            choice: CardChoice::Highlight(None),
        }]
    );
}

#[test]
fn arranging_keeps_a_pinned_card_in_place() {
    let ctx = context();
    let mut canvas = Canvas::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut time = 0.0;
    let empty = CardMarks::default();
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &empty,
    );

    let mut marks = CardMarks::default();
    marks.pinned.insert("call:c1".to_owned());
    canvas.hold_node("call:c1");
    let rect = canvas.position_of("call:c1").expect("call laid out");
    assert_eq!(
        canvas.placed_at("call:c1"),
        Some(Point {
            x: rect.x,
            y: rect.y
        })
    );
    canvas
        .placed
        .insert("session:s1".to_owned(), Point { x: 10.0, y: 10.0 });
    canvas.auto_arrange(&marks.pinned);
    assert!(canvas.placed_at("call:c1").is_some());
    assert!(canvas.placed_at("session:s1").is_none());
}

#[test]
fn context_menu_stays_inside_the_window() {
    let ctx = context();
    let mut canvas = Canvas::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let marks = CardMarks::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &marks,
    );
    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        egui::pos2(795.0, 300.0),
    );
    let (_, texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    let menu_items: Vec<&(String, egui::Rect)> = texts
        .iter()
        .filter(|(text, _)| text == "Auto-arrange" || text == "Clear finished helpers")
        .collect();
    assert!(!menu_items.is_empty(), "canvas menu did not open");
    for (text, rect) in menu_items {
        assert!(rect.left() >= 0.0, "{text} left {}", rect.left());
        assert!(rect.right() <= VIEW.x, "{text} right {}", rect.right());
        assert!(rect.top() >= 0.0, "{text} top {}", rect.top());
        assert!(rect.bottom() <= VIEW.y, "{text} bottom {}", rect.bottom());
    }
}

#[test]
fn right_click_on_the_minimap_opens_no_menu_even_over_a_card() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let marks = CardMarks::default();
    let mut canvas = Canvas::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &marks,
    );
    let view_rect = egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW);
    let minimap = super::minimap::minimap_rect(view_rect);
    bring_up_minimap(&mut canvas);
    let transform = canvas.view.transform;
    let target = egui::pos2(80.0, 500.0);
    canvas.placed.insert(
        "call:c1".to_owned(),
        Point {
            x: (30.0 - transform.x) / transform.scale,
            y: (450.0 - transform.y) / transform.scale,
        },
    );
    canvas.layout_dirty = true;
    let _ = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    time += 16.0;
    let behind = screen_rect_of(&canvas, world_rect(&canvas, "call:c1"));
    assert!(
        behind.contains(target) && minimap.contains(target),
        "card {behind:?} and minimap {minimap:?} must both cover {target:?}"
    );

    let mut actions = Vec::new();
    let mut texts = Vec::new();
    for events in [
        vec![move_to(target)],
        vec![pointer_button(target, egui::PointerButton::Secondary, true)],
        vec![pointer_button(
            target,
            egui::PointerButton::Secondary,
            false,
        )],
        Vec::new(),
    ] {
        let (frame_actions, frame_texts) = menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            time,
            VIEW,
            events,
            &marks,
        );
        actions.extend(frame_actions);
        texts = frame_texts;
        time += 16.0;
    }
    assert!(!canvas.menu_open());
    assert!(
        actions.iter().all(|action| !matches!(
            action,
            CanvasAction::CardMenu { .. } | CanvasAction::CanvasMenu(_)
        )),
        "no menu action may come from the minimap: {actions:?}"
    );
    assert!(
        texts
            .iter()
            .all(|(text, _)| text != "Open details" && text != "Auto-arrange"),
        "no menu was drawn: {texts:?}"
    );
}

#[test]
fn an_open_menu_closes_when_the_canvas_moves_resizes_or_loses_focus() {
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let marks = CardMarks::default();

    // A wheel outside the menu moves the canvas and closes the menu.
    {
        let ctx = context();
        let mut canvas = Canvas::default();
        let mut time = 0.0;
        settle_marks(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            &mut time,
            &marks,
        );
        right_click_canvas(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            &mut time,
            &marks,
            egui::pos2(30.0, 300.0),
        );
        assert!(canvas.menu_open());
        let wheel = egui::Event::MouseWheel {
            unit: egui::MouseWheelUnit::Point,
            delta: egui::vec2(0.0, -4.0),
            phase: egui::TouchPhase::Move,
            source: egui::MouseWheelSource::Unknown,
            modifiers: egui::Modifiers::NONE,
        };
        let _ = menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            time,
            VIEW,
            vec![move_to(egui::pos2(600.0, 300.0)), wheel],
            &marks,
        );
        assert!(!canvas.menu_open());
    }

    // Resizing the window closes the menu.
    {
        let ctx = context();
        let mut canvas = Canvas::default();
        let mut time = 0.0;
        settle_marks(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            &mut time,
            &marks,
        );
        right_click_canvas(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            &mut time,
            &marks,
            egui::pos2(30.0, 300.0),
        );
        assert!(canvas.menu_open());
        let _ = menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            time,
            VIEW + egui::vec2(40.0, 40.0),
            Vec::new(),
            &marks,
        );
        assert!(!canvas.menu_open());
    }

    // Losing window focus closes the menu.
    {
        let ctx = context();
        let mut canvas = Canvas::default();
        let mut time = 0.0;
        settle_marks(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            &mut time,
            &marks,
        );
        right_click_canvas(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            &mut time,
            &marks,
            egui::pos2(30.0, 300.0),
        );
        assert!(canvas.menu_open());
        let _ = menu_frame(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            None,
            palette,
            time,
            VIEW,
            vec![egui::Event::WindowFocused(false)],
            &marks,
        );
        assert!(!canvas.menu_open());
    }
}

#[test]
fn a_click_between_two_menu_items_leaves_the_menu_open() {
    let ctx = context();
    let mut canvas = Canvas::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let marks = CardMarks::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        &light(),
        &mut time,
        &marks,
    );
    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        &light(),
        &mut time,
        &marks,
        egui::pos2(30.0, 300.0),
    );
    let (_, texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        &light(),
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    let above = menu_text_center(&texts, "Fit to view");
    let below = menu_text_center(&texts, "Clear finished helpers");
    let line = egui::pos2(above.x, (above.y + below.y) / 2.0);
    let actions = click_menu_at(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        &light(),
        &mut time,
        &marks,
        line,
    );
    assert!(actions.is_empty(), "{actions:?}");
    assert!(canvas.menu_open());
}

#[test]
fn a_vanished_menu_item_does_not_hand_its_click_to_the_next_one() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut marks = CardMarks::default();
    marks.closed.insert("call:gone".to_owned(), 0.0);
    let mut canvas = Canvas::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &marks,
    );
    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        egui::pos2(30.0, 300.0),
    );
    assert!(canvas.menu_open());
    let (_, texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    time += 16.0;
    let reopen_pos = menu_text_center(&texts, "Show the closed card");
    let _ = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        vec![press(reopen_pos)],
        &marks,
    );
    time += 16.0;
    let empty = CardMarks::default();
    let (actions, release_texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        vec![release(reopen_pos)],
        &empty,
    );
    assert!(
        release_texts.iter().any(|(text, _)| text == "Auto-arrange"),
        "the menu re-rendered without the closed-card item"
    );
    assert!(
        actions
            .iter()
            .all(|action| !matches!(action, CanvasAction::CanvasMenu(_))),
        "the click must not fall through to another item: {actions:?}"
    );
}

fn program_info(text: &str, hint: &str, shared: &str, pid: Option<u64>) -> RunsIn {
    RunsIn {
        text: text.to_string(),
        hint: hint.to_string(),
        shared: shared.to_string(),
        pid,
    }
}

#[test]
fn accessible_label_includes_program_and_shared_text() {
    let mut node = make_node(
        "call:c1",
        Some("session:s1"),
        NodeKind::Call,
        NodeRole::Implementor,
        true,
    );
    node.runs_in = Some(program_info(
        "Claude Code · 5204",
        "MCP native · PID 5204",
        "+2 chats",
        Some(5204),
    ));
    assert_eq!(
        super::node::accessible_label(&node),
        "Implementor Title call:c1, Idle, runs in Claude Code · 5204, +2 chats"
    );
}

#[test]
fn selecting_a_process_id_neither_rearranges_nor_refits() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let positions = canvas.positions.clone();
    let bounds = canvas.bounds;
    let transform = canvas.view.transform;
    let recomputes = canvas.layout_recomputes;

    let actions = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        100.0,
        VIEW,
        Vec::new(),
    );
    assert!(actions.is_empty());
    assert!(canvas.has_selection);
    assert_eq!(
        canvas.view.last_selected.as_deref(),
        Some("process:mcp:4200")
    );
    assert_eq!(canvas.positions, positions);
    assert_eq!(canvas.bounds, bounds);
    assert_eq!(canvas.view.transform, transform);
    assert_eq!(canvas.layout_recomputes, recomputes);
}

#[test]
fn menu_copies_the_pid() {
    let ctx = context();
    let mut trees = vec![tree_two()];
    trees[0].nodes[1].runs_in = Some(program_info(
        "Claude Code · 5204",
        "MCP native · PID 5204",
        "",
        Some(5204),
    ));
    let hidden = HashMap::new();
    let palette = &light();
    let marks = CardMarks::default();
    let mut canvas = Canvas::default();
    let mut time = 0.0;
    settle_marks(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        &mut time,
        &marks,
    );
    let node_pos = screen_rect_of(&canvas, world_rect(&canvas, "call:c1")).center();
    right_click_canvas(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        node_pos,
    );
    let (_, texts) = menu_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        time,
        VIEW,
        Vec::new(),
        &marks,
    );
    time += 16.0;
    let copy_pos = menu_text_center(&texts, "Copy process ID");
    let actions = click_menu_at(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        &mut time,
        &marks,
        copy_pos,
    );
    assert_eq!(
        actions,
        vec![CanvasAction::CardMenu {
            node_id: "call:c1".to_owned(),
            choice: CardChoice::CopyText("5204".to_owned()),
        }]
    );
}

#[test]
fn layout_does_not_change_while_zooming() {
    let ctx = context();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &light();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let positions = canvas.positions.clone();
    let sizes = canvas.sizes.clone();
    let edges = canvas.edges.clone();
    let bounds = canvas.bounds;
    let recomputes = canvas.layout_recomputes;

    canvas.zoom_by(0.5);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    assert!(approx(canvas.view.transform.scale, 0.5));
    assert_eq!(canvas.positions, positions);
    assert_eq!(canvas.sizes, sizes);
    assert_eq!(canvas.edges, edges);
    assert_eq!(canvas.bounds, bounds);
    assert_eq!(canvas.layout_recomputes, recomputes);
}
