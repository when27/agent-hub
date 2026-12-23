use super::{Canvas, CanvasAction, CanvasInput};
use crate::layout::{
    Bounds, FIT_MIN_SCALE, MIN_SCALE, NODE_H, NODE_W, PADDING, PROCESS_LANE,
    PROCESS_LANE_DEFAULT_WIDTH, PROCESS_LANE_STATE_H, PROCESS_LANE_STATE_W, Point, Positions,
    ROW_GAP, Rect, Transform, compute_fit_transform_with_min_scale, fit_around_covers,
};
use crate::state::{HubState, Node, NodeKind, NodeRole, NodeStatus, ProcessSummary, Tree};
use crate::theme::{LIGHT, Palette};
use eframe::egui;
use hub_protocol::{
    CanvasSources, ProcessRecord, ProcessSource, ProcessState, ProcessStatus, ShowMode,
    StreamMessage,
};
use std::collections::HashMap;

const VIEW: egui::Vec2 = egui::vec2(800.0, 600.0);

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
        model: String::new(),
        effort: String::new(),
        access: String::new(),
        folder: String::new(),
        folder_full: String::new(),
        doing: String::new(),
        prompt: String::new(),
        steps: 0.0,
        steps_label: "1 step".to_string(),
        review_label: None,
        started_at: 0.0,
        ended_at: None,
        status: NodeStatus::Idle,
        status_text: "Idle".to_string(),
        running,
        order: 0.0,
        process_id: None,
        provenance: String::new(),
        source: None,
        harness: String::new(),
        process_name: String::new(),
        description: String::new(),
        pid: None,
        last_seen_at: None,
        refreshing: false,
        program: String::new(),
        links: vec![],
        link_text: String::new(),
        process: None,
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
        lane: None,
        state: None,
        refreshing: false,
        filtered: false,
        message: String::new(),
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
        lane: None,
        state: None,
        refreshing: false,
        filtered: false,
        message: String::new(),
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
        lane: None,
        state: None,
        refreshing: false,
        filtered: false,
        message: String::new(),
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
    run_frame_with_sources(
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
        CanvasSources::ALL,
        ProcessSummary::default(),
    )
}

fn run_frame_with_sources(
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
    canvas_sources: CanvasSources,
    process_summary: ProcessSummary,
) -> Vec<CanvasAction> {
    let input = CanvasInput {
        trees,
        hidden_counts: hidden,
        selected,
        palette,
        show_minimap,
        now_ms,
        canvas_sources,
        process_summary,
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
    output.drop_without_applying_deltas();
    actions
}

fn pointer_button_with_modifiers(
    pos: egui::Pos2,
    pressed: bool,
    modifiers: egui::Modifiers,
) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers,
    }
}

fn click_source_control(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    palette: &Palette,
    sources: CanvasSources,
    summary: ProcessSummary,
    rect: egui::Rect,
    modifiers: egui::Modifiers,
    time: &mut f64,
) -> Vec<CanvasAction> {
    let center = rect.center();
    let steps = [
        (
            vec![egui::Event::ModifiersChanged(modifiers), move_to(center)],
            false,
        ),
        (
            vec![pointer_button_with_modifiers(center, true, modifiers)],
            false,
        ),
        (
            vec![pointer_button_with_modifiers(center, false, modifiers)],
            true,
        ),
    ];
    let mut actions = Vec::new();
    for (events, release) in steps {
        let frame_actions = run_frame_with_sources(
            ctx, canvas, trees, hidden, None, palette, true, *time, VIEW, events, sources, summary,
        );
        *time += 16.0;
        if release {
            actions = frame_actions;
        }
    }
    actions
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
    let input = CanvasInput {
        trees,
        hidden_counts: hidden,
        selected: None,
        palette,
        show_minimap: true,
        now_ms,
        canvas_sources: CanvasSources::ALL,
        process_summary: ProcessSummary::default(),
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

fn collect_texts_and_accent_rects(
    shape: &egui::Shape,
    palette: &Palette,
    texts: &mut Vec<(String, f32)>,
    accent_rects: &mut Vec<egui::Rect>,
) {
    match shape {
        egui::Shape::Text(text) => {
            texts.push((text.galley.text().to_owned(), text.galley.size().x));
        }
        egui::Shape::Rect(rect) if rect.fill == palette.accent_soft => {
            accent_rects.push(rect.rect);
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_texts_and_accent_rects(shape, palette, texts, accent_rects);
            }
        }
        _ => {}
    }
}

#[test]
fn js_round_matches_javascript() {
    assert_eq!(super::view::js_round(2.5), 3.0);
    assert_eq!(super::view::js_round(-2.5), -2.0);
    assert_eq!(super::view::js_round(-0.5), 0.0);
    assert_eq!(super::view::js_round(1.4), 1.0);
}

#[test]
fn grid_layout_moves_with_view_and_has_minimum_step() {
    let (step, offset_x, offset_y) = super::view::grid_layout(Transform {
        x: 100.0,
        y: 50.0,
        scale: 1.0,
    });
    assert!(approx(step, 20.0));
    assert!(approx(offset_x, 0.0));
    assert!(approx(offset_y, 10.0));

    let (step, offset_x, offset_y) = super::view::grid_layout(Transform {
        x: -5.0,
        y: -5.0,
        scale: 0.25,
    });
    assert!(approx(step, 8.0));
    assert!(approx(offset_x, 3.0));
    assert!(approx(offset_y, 3.0));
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

/// The transform that fits these bounds below the filter bar as it was drawn.
fn fit_below_filter_bar(canvas: &Canvas, bounds: &Bounds) -> Transform {
    let (view_w, view_h) = (canvas.view.view_w, canvas.view.view_h);
    let bar = canvas.overlay_hits.filter_bar.expect("filter bar");
    let top = f64::from(bar.bottom()).min(view_h / 2.0);
    let fitted = compute_fit_transform_with_min_scale(bounds, view_w, view_h - top, FIT_MIN_SCALE);
    Transform {
        y: fitted.y + top,
        ..fitted
    }
}

/// The minimap and the status bar, which lie on the lower corners of the canvas.
fn boxes_in_corners(canvas: &Canvas, view: egui::Vec2) -> [egui::Rect; 2] {
    let view_rect = egui::Rect::from_min_size(egui::Pos2::ZERO, view);
    [
        super::minimap::minimap_rect(view_rect),
        canvas.overlay_hits.hud.expect("status bar"),
    ]
}

/// The middle of the part of the view that the filter bar leaves free, where a fit centres the trees.
fn middle_below_filter_bar(canvas: &Canvas) -> egui::Pos2 {
    let bar = canvas.overlay_hits.filter_bar.expect("filter bar");
    egui::pos2(VIEW.x / 2.0, (VIEW.y + bar.bottom()) / 2.0)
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
    let fitted = fit_around_covers(&bounds, &[], 800.0, 600.0, 0.0, &[]);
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

    assert!(super::view::should_fit(
        true, true, false, false, true, false, false
    ));
    assert!(!super::view::should_fit(
        true, true, true, false, true, false, false
    ));
    assert!(!super::view::should_fit(
        true, true, false, true, true, false, false
    ));
    assert!(!super::view::should_fit(
        true, false, false, false, true, false, false
    ));
    assert!(!super::view::should_fit(
        false, true, false, false, true, false, false
    ));
    assert!(super::view::should_fit(
        true, true, false, false, false, false, true
    ));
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
) -> (Rect, Option<Point>, Vec<crate::layout::Guide>) {
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
        world_rect(&canvas, "call:c1"),
        canvas.placed.get("call:c1").copied(),
        canvas.guides.clone(),
    )
}

#[test]
fn shift_and_alt_while_dragging() {
    let (plain_rect, plain_placed, _) = drag_child(None);
    assert_eq!(plain_rect.x, 48.0);
    assert_eq!(plain_rect.y, 270.0);
    assert_eq!(plain_placed, Some(Point { x: 48.0, y: 270.0 }));

    let (alt_rect, alt_placed, alt_guides) = drag_child(Some(egui::Modifiers::ALT));
    assert_eq!(alt_rect.x, 60.0);
    assert_eq!(alt_rect.y, 270.0);
    assert_eq!(alt_placed, Some(Point { x: 60.0, y: 270.0 }));
    assert!(!alt_guides.is_empty());

    let (shift_rect, shift_placed, shift_guides) = drag_child(Some(egui::Modifiers::SHIFT));
    assert_eq!(shift_rect.x, 60.0);
    assert_eq!(shift_rect.y, 280.0);
    assert_eq!(shift_placed, Some(Point { x: 60.0, y: 280.0 }));
    assert!(!shift_guides.is_empty());
}

#[test]
fn click_selects_node_and_never_stores_position() {
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
    let ctx = egui::Context::default();
    let full = vec![tree_two()];
    let root_only = vec![tree_root_only()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
    let ctx = egui::Context::default();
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
    let palette = &LIGHT;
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
    let held = start + egui::vec2(137.0, 60.0);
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
    assert_eq!(dragged.x, 185.0);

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
    let palette = &LIGHT;

    let ctx = egui::Context::default();
    let mut canvas = Canvas::default();
    assert_eq!(canvas.zoom_percent(), 100);
    assert!(canvas.is_following());
    canvas.zoom_by(1.15);
    assert!(!canvas.is_following());
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    assert_eq!(canvas.zoom_percent(), 115);
    assert!(!canvas.is_following());

    let ctx = egui::Context::default();
    let mut canvas = Canvas::default();
    canvas.fit();
    assert!(canvas.is_following());
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let expected_fit = fit_below_filter_bar(&canvas, &canvas.bounds);
    assert_eq!(canvas.view.transform, expected_fit);
    assert!(canvas.is_following());

    let ctx = egui::Context::default();
    let mut canvas = Canvas::default();
    canvas.zoom_by(1.15);
    canvas.reset_zoom();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    assert_eq!(canvas.zoom_percent(), 100);
    assert!(approx(canvas.view.transform.x, 0.0));
    assert!(approx(canvas.view.transform.y, 0.0));

    let ctx = egui::Context::default();
    let two_trees = vec![tree_two(), tree_second()];
    let mut canvas = Canvas::default();
    canvas.auto_arrange();
    canvas.center_on_tree("s2");
    assert!(canvas.is_following());
    let _ = idle(&ctx, &mut canvas, &two_trees, &hidden, palette, VIEW, 0.0);
    assert!(!canvas.is_following());
    let mut subset = Positions::default();
    for node in &two_trees[1].nodes {
        if let Some(rect) = canvas.positions.get(&node.id) {
            subset.insert(node.id.clone(), rect);
        }
    }
    let subset_bounds = crate::layout::compute_bounds(&subset);
    let expected_center = fit_below_filter_bar(&canvas, &subset_bounds);
    assert_eq!(canvas.view.transform, expected_center);

    let ctx = egui::Context::default();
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
    let ctx = egui::Context::default();
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let actions = idle(&ctx, &mut canvas, &[], &hidden, palette, VIEW, 0.0);
    assert!(actions.is_empty());
    assert!(canvas.positions.is_empty());
    let actions = idle(&ctx, &mut canvas, &[], &hidden, palette, VIEW, 1000.0);
    assert!(actions.is_empty());
}

#[test]
fn wheel_pans_and_pinch_zoom_clamps_around_pointer() {
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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

    let ctx = egui::Context::default();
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

    let ctx = egui::Context::default();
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
    let palette = &LIGHT;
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
        let ctx = egui::Context::default();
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
fn background_press_pans_canvas() {
    for which in [egui::PointerButton::Primary, egui::PointerButton::Middle] {
        let ctx = egui::Context::default();
        let trees = vec![tree_two()];
        let hidden = HashMap::new();
        let palette = &LIGHT;
        let mut canvas = Canvas::default();
        let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
        let fitted = canvas.view.transform;
        // The gap between the root and its helper is empty background.
        let start = middle_below_filter_bar(&canvas);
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
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
    assert_eq!(
        canvas.view.transform,
        fit_below_filter_bar(&canvas, &canvas.bounds)
    );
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
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
    let ctx = egui::Context::default();
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
        lane: None,
        state: None,
        refreshing: false,
        filtered: false,
        message: String::new(),
    }];
    let mut canvas = Canvas::default();
    let actions = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    assert!(actions.is_empty());
    assert_eq!(canvas.positions.len(), 200);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 100.0);
}

#[test]
fn very_small_view_does_not_panic() {
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);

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
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let before = world_rect(&canvas, "call:c1");

    let input = CanvasInput {
        trees: &trees,
        hidden_counts: &hidden,
        selected: None,
        palette,
        show_minimap: true,
        now_ms: 100.0,
        canvas_sources: CanvasSources::ALL,
        process_summary: ProcessSummary::default(),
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
    let ctx = egui::Context::default();
    let trees = vec![tree_root_only(), tree_second()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    canvas.view.transform = Transform {
        x: 5000.0,
        y: 5000.0,
        scale: 1.0,
    };
    let input = CanvasInput {
        trees: &trees,
        hidden_counts: &hidden,
        selected: None,
        palette,
        show_minimap: true,
        now_ms: 100.0,
        canvas_sources: CanvasSources::ALL,
        process_summary: ProcessSummary::default(),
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
    let ctx = egui::Context::default();
    let full = vec![tree_two()];
    let root_only = vec![tree_root_only()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
    let reference_ctx = egui::Context::default();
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
    assert_eq!(world_rect(&canvas, "session:s1"), root_original);

    canvas.fit();
    let _ = idle(&ctx, &mut canvas, &root_only, &hidden, palette, VIEW, 164.0);
    assert_eq!(
        canvas.view.transform,
        fit_below_filter_bar(&canvas, &canvas.bounds)
    );

    let _ = idle(&ctx, &mut canvas, &full, &hidden, palette, VIEW, 180.0);
    assert_eq!(world_rect(&canvas, "call:c1"), dragged);
    assert_eq!(world_rect(&canvas, "session:s1"), root_original);

    canvas.auto_arrange();
    assert!(canvas.placed.is_empty());
    let _ = idle(&ctx, &mut canvas, &full, &hidden, palette, VIEW, 196.0);
    assert!(canvas.placed.is_empty());
    assert_eq!(world_rect(&canvas, "call:c1"), original);
}

#[test]
fn minimap_press_does_not_drift_while_pointer_stays_still() {
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let fitted = canvas.view.transform;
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
    assert!(!canvas.is_following());
    let after_first = canvas.view.transform;
    assert_ne!(after_first, fitted);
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
    let ctx = egui::Context::default();
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
    let expected_edges = crate::layout::compute_edges(
        &canvas.layout_trees,
        canvas.layout_lane.as_ref(),
        &canvas.positions,
    );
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
    let ctx = egui::Context::default();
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
                lane: None,
                state: None,
                refreshing: false,
                filtered: false,
                message: String::new(),
            }
        })
        .collect();
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
        let input = CanvasInput {
            trees: &trees,
            hidden_counts: &hidden,
            selected: None,
            palette,
            show_minimap: true,
            now_ms,
            canvas_sources: CanvasSources::ALL,
            process_summary: ProcessSummary::default(),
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
fn middle_press_on_minimap_does_not_pan_but_background_does() {
    let trees = vec![tree_two()];
    let hidden = HashMap::new();
    let palette = &LIGHT;

    let ctx = egui::Context::default();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let fitted = canvas.view.transform;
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
    assert!(canvas.is_following());
    assert_eq!(canvas.view.transform, fitted);
    assert!(matches!(canvas.gesture, super::view::Gesture::None));

    let ctx = egui::Context::default();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let fitted = canvas.view.transform;
    let start = middle_below_filter_bar(&canvas);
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
            move_to(start),
            pointer_button(start, egui::PointerButton::Middle, true),
        ],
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
        vec![pointer_button(next, egui::PointerButton::Middle, false)],
    );
    assert!(!canvas.is_following());
    assert!(approx(canvas.view.transform.x, fitted.x + 40.0));
    assert!(approx(canvas.view.transform.y, fitted.y + 30.0));
    assert!(canvas.placed.is_empty());
}

#[test]
fn panel_badge_is_lowercase_measured_and_painted() {
    let ctx = egui::Context::default();
    ctx.set_theme(egui::ThemePreference::Light);
    let palette = &LIGHT;
    let mut panel = make_node(
        "call:panel",
        Some("session:s1"),
        NodeKind::Call,
        NodeRole::Reader,
        false,
    );
    panel.subtitle = "panel".to_string();
    let trees = vec![Tree {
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
            panel,
        ],
        lane: None,
        state: None,
        refreshing: false,
        filtered: false,
        message: String::new(),
    }];
    let hidden = HashMap::new();
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let input = CanvasInput {
        trees: &trees,
        hidden_counts: &hidden,
        selected: None,
        palette,
        show_minimap: true,
        now_ms: 16.0,
        canvas_sources: CanvasSources::ALL,
        process_summary: ProcessSummary::default(),
    };
    let raw = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
        time: Some(0.016),
        ..Default::default()
    };
    let output = ctx.run_ui(raw, |ui| {
        canvas.show(ui, &input);
    });
    let mut texts = Vec::new();
    let mut accent_rects = Vec::new();
    for clipped in &output.shapes {
        collect_texts_and_accent_rects(&clipped.shape, palette, &mut texts, &mut accent_rects);
    }
    output.drop_without_applying_deltas();

    assert!(
        !texts.iter().any(|(text, _)| text == "PANEL"),
        "panel badge must match the lowercase canvas.js text: {texts:?}"
    );
    let badge_text = texts
        .iter()
        .find(|(text, _)| text == "panel")
        .unwrap_or_else(|| panic!("panel badge text did not paint: {texts:?}"));
    assert!(
        texts.iter().any(|(text, _)| text == "«Reader»"),
        "panel stereotype did not paint: {texts:?}"
    );

    let scale = canvas.view.transform.scale as f32;
    let expected_width = badge_text.1 + 14.0 * scale;
    let badge_rect = accent_rects
        .iter()
        .find(|rect| (rect.width() - expected_width).abs() < 0.5)
        .unwrap_or_else(|| {
            panic!(
                "panel badge background did not paint: {accent_rects:?}, expected width {expected_width}"
            )
        });
    assert!(badge_rect.height() > 0.0 && badge_rect.height() <= 13.0 * scale + 0.5);
}

fn process_record(
    id: &str,
    pid: Option<u64>,
    harness: &str,
    name: &str,
    source: ProcessSource,
    status: ProcessStatus,
    description: &str,
) -> ProcessRecord {
    ProcessRecord {
        id: id.to_string(),
        pid,
        harness: harness.to_string(),
        name: name.to_string(),
        source,
        status,
        description: description.to_string(),
        last_seen_at: Some(1_700_000_000_000.0),
        chats: vec![],
        calls: vec![],
    }
}

fn process_trees(processes: Vec<ProcessRecord>, state: ProcessState) -> Vec<Tree> {
    let mut hub = HubState::default();
    hub.apply(StreamMessage::Processes { state, processes }, 0.0);
    hub.canvas_trees(ShowMode::All, 0.0)
}

fn canvas_process(id: &str, description: &str) -> ProcessRecord {
    process_record(
        id,
        Some(4200),
        "claude",
        "Claude Code",
        ProcessSource::Mcp,
        ProcessStatus::Working,
        description,
    )
}

#[test]
fn process_card_click_selects_and_drag_pins_placement() {
    let ctx = egui::Context::default();
    let trees = process_trees(
        vec![canvas_process("mcp:4200", "Building the canvas UI")],
        ProcessState::Ready,
    );
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let before = canvas
        .position_of("process:mcp:4200")
        .expect("process card position");
    assert_eq!(
        before,
        Rect {
            x: PADDING,
            y: PADDING,
            w: NODE_W,
            h: NODE_H,
        }
    );
    let lane = canvas
        .lane_layout(PROCESS_LANE)
        .expect("process lane")
        .clone();
    assert_eq!(lane.count, 1);
    assert_eq!(lane.rows, 1);
    assert!(!lane.empty);
    assert_eq!(lane.state, "ready");
    assert_eq!(lane.x, PADDING);
    assert_eq!(lane.y, PADDING);
    assert_eq!(lane.w, NODE_W);
    assert_eq!(lane.h, NODE_H);
    assert!(canvas.edges.is_empty(), "processes add no tree edges");
    assert!(!canvas.lane_state_visible());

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
    assert_eq!(
        actions,
        vec![CanvasAction::Select("process:mcp:4200".to_string())]
    );
    assert!(canvas.placed.is_empty());

    // Drag with Alt so alignment snapping is off and the offset is exact.
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        200.0,
        VIEW,
        vec![move_to(center), press(center)],
    );
    let next = center + egui::vec2(60.0, 40.0);
    let scale = canvas.view.transform.scale;
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        216.0,
        VIEW,
        vec![
            egui::Event::ModifiersChanged(egui::Modifiers::ALT),
            move_to(next),
        ],
    );
    let moved = canvas
        .position_of("process:mcp:4200")
        .expect("moved process");
    assert_eq!(moved.x, before.x + (60.0 / scale));
    assert_eq!(moved.y, before.y + (40.0 / scale));
    assert_eq!(
        canvas.placed_at("process:mcp:4200"),
        Some(Point {
            x: moved.x,
            y: moved.y
        })
    );
    assert!(matches!(
        &canvas.gesture,
        super::view::Gesture::Node { node_id, moved: true, .. } if node_id == "process:mcp:4200"
    ));
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        232.0,
        VIEW,
        vec![
            egui::Event::ModifiersChanged(egui::Modifiers::NONE),
            release(next),
        ],
    );
    assert!(matches!(&canvas.gesture, super::view::Gesture::None));
    assert_eq!(canvas.position_of("process:mcp:4200"), Some(moved));
}

#[test]
fn process_activity_refresh_preserves_selection_placement_and_drag() {
    let ctx = egui::Context::default();
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let first = process_trees(
        vec![canvas_process("mcp:4200", "Planning")],
        ProcessState::Ready,
    );
    let _ = idle(&ctx, &mut canvas, &first, &hidden, palette, VIEW, 0.0);
    let before = canvas
        .position_of("process:mcp:4200")
        .expect("process card");
    let center = screen_rect_of(&canvas, before).center();
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &first,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(center), press(center)],
    );
    let next = center + egui::vec2(22.0, 12.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &first,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        116.0,
        VIEW,
        vec![move_to(next)],
    );
    let dragged = canvas
        .position_of("process:mcp:4200")
        .expect("dragged process");
    assert!(canvas.placed_at("process:mcp:4200").is_some());

    // Activity-only refresh: same id, state, and running flag, new description.
    let refreshed = process_trees(
        vec![canvas_process("mcp:4200", "Building the canvas UI")],
        ProcessState::Ready,
    );
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &refreshed,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        132.0,
        VIEW,
        vec![move_to(next)],
    );
    assert_eq!(
        canvas.position_of("process:mcp:4200"),
        Some(dragged),
        "activity refresh must not move a pinned process"
    );
    assert_eq!(
        canvas.placed_at("process:mcp:4200"),
        Some(Point {
            x: dragged.x,
            y: dragged.y
        })
    );
    assert!(
        matches!(&canvas.gesture, super::view::Gesture::Node { node_id, .. } if node_id == "process:mcp:4200"),
        "activity refresh must not interrupt an active drag"
    );
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &refreshed,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        148.0,
        VIEW,
        vec![release(next)],
    );
    assert_eq!(canvas.position_of("process:mcp:4200"), Some(dragged));
}

#[test]
fn vanished_process_clears_selection_drag_and_placement() {
    let ctx = egui::Context::default();
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let first = process_trees(
        vec![canvas_process("mcp:4200", "Planning")],
        ProcessState::Ready,
    );
    let _ = idle(&ctx, &mut canvas, &first, &hidden, palette, VIEW, 0.0);
    let before = canvas
        .position_of("process:mcp:4200")
        .expect("process card");
    let center = screen_rect_of(&canvas, before).center();
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &first,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        100.0,
        VIEW,
        vec![move_to(center), press(center)],
    );
    let next = center + egui::vec2(40.0, 20.0);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &first,
        &hidden,
        Some("process:mcp:4200"),
        palette,
        true,
        116.0,
        VIEW,
        vec![move_to(next)],
    );
    assert!(canvas.placed_at("process:mcp:4200").is_some());

    // The process disappears mid-drag: gesture and stale manual placement both go.
    let gone = process_trees(vec![], ProcessState::Ready);
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &gone,
        &hidden,
        None,
        palette,
        true,
        132.0,
        VIEW,
        vec![move_to(next)],
    );
    assert!(matches!(&canvas.gesture, super::view::Gesture::None));
    assert_eq!(canvas.placed_at("process:mcp:4200"), None);
    assert_eq!(canvas.position_of("process:mcp:4200"), None);
    let lane = canvas
        .lane_layout(PROCESS_LANE)
        .expect("empty lane")
        .clone();
    assert!(lane.empty);
    assert_eq!(lane.state, "empty");
    assert!(
        !canvas.lane_state_visible(),
        "with nothing left the start panel shows"
    );
    assert_eq!(
        canvas.get_fit_bounds(),
        Bounds {
            x: PADDING,
            y: PADDING,
            w: PROCESS_LANE_STATE_W,
            h: PROCESS_LANE_STATE_H,
            min_x: PADDING,
            min_y: PADDING,
            max_x: PADDING + PROCESS_LANE_STATE_W,
            max_y: PADDING + PROCESS_LANE_STATE_H,
        }
    );
}

#[test]
fn sixty_four_processes_wrap_into_rows_and_focus_fits_the_lane() {
    let ctx = egui::Context::default();
    let records: Vec<ProcessRecord> = (0..64)
        .map(|index| {
            process_record(
                &format!("mcp:{index:04}"),
                Some(4000 + index as u64),
                "claude",
                "Claude Code",
                ProcessSource::Mcp,
                ProcessStatus::Idle,
                "Waiting for work",
            )
        })
        .collect();
    let trees = process_trees(records, ProcessState::Ready);
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let wide = egui::vec2(1400.0, 900.0);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, wide, 0.0);
    let lane = canvas
        .lane_layout(PROCESS_LANE)
        .expect("process lane")
        .clone();
    assert_eq!(lane.count, 64);
    assert_eq!(lane.rows, 16, "64 cards wrap to 4 per row at default width");
    assert_eq!(lane.w, PROCESS_LANE_DEFAULT_WIDTH);
    assert_eq!(lane.h, NODE_H * 16.0 + ROW_GAP * 15.0);
    for index in 0..64 {
        let rect = canvas
            .position_of(&format!("process:mcp:{index:04}"))
            .unwrap_or_else(|| panic!("missing process {index}"));
        assert!(rect.x >= lane.x && rect.x + rect.w <= lane.x + lane.w);
        assert!(rect.y >= lane.y && rect.y + rect.h <= lane.y + lane.h);
        assert_eq!(rect.h, NODE_H);
    }
    let bounds = Bounds {
        x: lane.x,
        y: lane.y,
        w: lane.w,
        h: lane.h,
        min_x: lane.x,
        min_y: lane.y,
        max_x: lane.x + lane.w,
        max_y: lane.y + lane.h,
    };
    assert!(canvas.focus_process_lane());
    assert!(!canvas.is_following());
    let expected = fit_below_filter_bar(&canvas, &bounds);
    assert_eq!(canvas.view.transform, expected);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, wide, 16.0);
    assert_eq!(
        canvas.view.transform, expected,
        "focus persists across frames"
    );
}

#[test]
fn empty_lane_states_fit_the_state_card_and_expose_expected_copy() {
    use crate::canvas::paint::lane_state_text;
    let hidden = HashMap::new();
    let palette = &LIGHT;
    for (state, expected_state, expected_message, refreshing) in [
        (
            ProcessState::Loading,
            "loading",
            "Looking for AI processes…",
            true,
        ),
        (
            ProcessState::Unavailable,
            "unavailable",
            "AI process detection is unavailable right now.",
            false,
        ),
        (
            ProcessState::Empty,
            "empty",
            "No AI processes detected.",
            false,
        ),
    ] {
        let ctx = egui::Context::default();
        let trees = process_trees(vec![], state);
        let mut canvas = Canvas::default();
        let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
        assert!(canvas.positions.is_empty());
        let lane = canvas
            .lane_layout(PROCESS_LANE)
            .expect("empty lane")
            .clone();
        assert!(lane.empty);
        assert_eq!(lane.state, expected_state);
        assert_eq!(lane.refreshing, refreshing);
        assert!(!canvas.lane_state_visible());
        let fit_bounds = canvas.get_fit_bounds();
        assert_eq!(
            fit_bounds,
            Bounds {
                x: PADDING,
                y: PADDING,
                w: PROCESS_LANE_STATE_W,
                h: PROCESS_LANE_STATE_H,
                min_x: PADDING,
                min_y: PADDING,
                max_x: PADDING + PROCESS_LANE_STATE_W,
                max_y: PADDING + PROCESS_LANE_STATE_H,
            }
        );
        assert_eq!(
            canvas.view.transform,
            fit_below_filter_bar(&canvas, &fit_bounds),
            "initial fit shows the lane state card for {expected_state}"
        );
        assert!(canvas.focus_process_lane());
        let expected_transform = fit_below_filter_bar(&canvas, &fit_bounds);
        assert_eq!(canvas.view.transform, expected_transform);
        let copy = lane_state_text(expected_state, &trees.last().expect("lane").message, false);
        assert_eq!(copy.message, expected_message);
        assert!(!copy.hint.is_empty());
        if expected_state == "loading" {
            assert_eq!(copy.title, "AI Processes · refreshing…");
        } else {
            assert_eq!(copy.title, "AI Processes");
        }
        let with_sessions =
            lane_state_text(expected_state, &trees.last().expect("lane").message, true);
        assert_eq!(with_sessions.hint, "");
    }
    // Loading with restored rows shows cards and the refreshing flag instead of the state card.
    let ctx = egui::Context::default();
    let trees = process_trees(
        vec![process_record(
            "session:claude:s1",
            None,
            "claude",
            "Claude Code",
            ProcessSource::Mcp,
            ProcessStatus::Idle,
            "Idle · connected to Hub",
        )],
        ProcessState::Loading,
    );
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let lane = canvas
        .lane_layout(PROCESS_LANE)
        .expect("loading lane")
        .clone();
    assert_eq!(lane.count, 1);
    assert!(!lane.empty);
    assert!(lane.refreshing);
    assert!(!canvas.lane_state_visible());
    assert_eq!(
        canvas
            .position_of("process:session:claude:s1")
            .map(|rect| rect.h),
        Some(NODE_H)
    );
}

#[test]
fn process_lane_sits_below_session_trees_and_is_nudged_and_auto_arranged() {
    let ctx = egui::Context::default();
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut hub = HubState::default();
    hub.apply(
        StreamMessage::Session(Box::new(hub_protocol::SessionRecord {
            key: "claude:s1".to_string(),
            harness: "claude".to_string(),
            title: "Claude Code".to_string(),
            model: None,
            effort: None,
            folder: String::new(),
            status: hub_protocol::SessionStatus::Idle,
            turn: 0.0,
            turn_at: None,
            prompt: None,
            started_at: 1000.0,
            updated_at: 1000.0,
            implicit: false,
            review: None,
        })),
        0.0,
    );
    hub.apply(
        StreamMessage::Processes {
            state: ProcessState::Ready,
            processes: vec![canvas_process("mcp:4200", "Building the canvas UI")],
        },
        0.0,
    );
    let trees = hub.canvas_trees(ShowMode::All, 0.0);
    let session_only = hub.visible_trees(ShowMode::All, 0.0);
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let session_rect = canvas
        .position_of("session:claude:s1")
        .expect("session rect");
    assert_eq!(session_rect.x, PADDING);
    assert_eq!(session_rect.y, PADDING);
    assert_eq!(session_rect.w, NODE_W);
    assert!(session_rect.h >= NODE_H);
    let process_rect = canvas
        .position_of("process:mcp:4200")
        .expect("process rect");
    assert_eq!(process_rect.x, session_rect.x);
    assert_eq!(
        process_rect.y,
        session_rect.y + session_rect.h + crate::layout::TREE_GAP
    );
    let lane = canvas.lane_layout(PROCESS_LANE).expect("lane").clone();
    assert_eq!(lane.y, process_rect.y);
    assert_eq!(lane.x, session_rect.x);
    assert_eq!(canvas.get_fit_bounds().max_y, lane.y + lane.h);
    assert!(canvas.edges.is_empty());
    assert_eq!(
        hub.stats(&trees),
        hub.stats(&session_only),
        "processes never enter HUD stats"
    );

    // Arrow nudge moves a focused process card and pins it.
    let input = CanvasInput {
        trees: &trees,
        hidden_counts: &hidden,
        selected: Some("process:mcp:4200"),
        palette,
        show_minimap: true,
        now_ms: 100.0,
        canvas_sources: CanvasSources::ALL,
        process_summary: ProcessSummary::default(),
    };
    let raw = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
        time: Some(0.1),
        events: vec![key_event(egui::Key::ArrowRight)],
        ..Default::default()
    };
    let output = ctx.run_ui(raw, |ui| {
        let focus_id = ui.make_persistent_id(("canvas-node", "process:mcp:4200"));
        ui.ctx().memory_mut(|memory| memory.request_focus(focus_id));
        let _ = canvas.show(ui, &input);
    });
    output.drop_without_applying_deltas();
    let nudged = canvas
        .position_of("process:mcp:4200")
        .expect("nudged process");
    assert_eq!(nudged.x, process_rect.x + 10.0);
    assert_eq!(nudged.y, process_rect.y);
    assert_eq!(
        canvas.placed_at("process:mcp:4200"),
        Some(Point {
            x: nudged.x,
            y: nudged.y
        })
    );

    // Auto arrange clears manual placements and puts the process back on the lane grid.
    canvas.auto_arrange();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 116.0);
    assert_eq!(canvas.position_of("process:mcp:4200"), Some(process_rect));
    assert_eq!(canvas.placed_at("process:mcp:4200"), None);
}

fn painted_texts(
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    palette: &Palette,
) -> Vec<String> {
    let ctx = egui::Context::default();
    ctx.set_theme(egui::ThemePreference::Light);
    let _ = idle(&ctx, canvas, trees, hidden, palette, VIEW, 0.0);
    let input = CanvasInput {
        trees,
        hidden_counts: hidden,
        selected: None,
        palette,
        show_minimap: false,
        now_ms: 16.0,
        canvas_sources: CanvasSources::ALL,
        process_summary: ProcessSummary::default(),
    };
    let raw = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
        time: Some(0.016),
        ..Default::default()
    };
    let output = ctx.run_ui(raw, |ui| {
        canvas.show(ui, &input);
    });
    let mut texts = Vec::new();
    for clipped in &output.shapes {
        collect_shape_texts(&clipped.shape, &mut texts);
    }
    output.drop_without_applying_deltas();
    texts
}

fn collect_shape_texts(shape: &egui::Shape, texts: &mut Vec<String>) {
    match shape {
        egui::Shape::Text(text) => texts.push(text.galley.text().to_owned()),
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_shape_texts(shape, texts);
            }
        }
        _ => {}
    }
}

#[test]
fn process_card_paints_identity_provenance_description_and_refresh_indicator() {
    let palette = &LIGHT;
    let hidden = HashMap::new();
    let mut canvas = Canvas::default();
    let ready = process_trees(
        vec![canvas_process("mcp:4200", "Building the canvas UI")],
        ProcessState::Ready,
    );
    let texts = painted_texts(&mut canvas, &ready, &hidden, palette);
    for needle in [
        "«AI Process»",
        "Claude Code",
        "PID 4200",
        "MCP native",
        "Building the canvas UI",
        "working",
    ] {
        assert!(
            texts.iter().any(|text| text.contains(needle)),
            "expected {needle:?} painted on the process card: {texts:?}"
        );
    }
    assert!(
        !texts.iter().any(|text| text.contains("Refreshing…")),
        "ready cards are not refreshing: {texts:?}"
    );

    // Loading with restored rows keeps the card and paints the Refreshing indicator.
    let loading = process_trees(
        vec![canvas_process("mcp:4200", "Building the canvas UI")],
        ProcessState::Loading,
    );
    let texts = painted_texts(&mut canvas, &loading, &hidden, palette);
    assert!(
        texts.iter().any(|text| text.contains("Refreshing…")),
        "loading-with-rows cards show Refreshing…: {texts:?}"
    );
    assert!(
        !texts
            .iter()
            .any(|text| text.contains("Looking for AI processes…")),
        "state card is hidden while rows exist: {texts:?}"
    );
}

#[test]
fn process_cards_participate_in_alignment_guides() {
    let ctx = egui::Context::default();
    let trees = process_trees(
        vec![
            canvas_process("mcp:4200", "Planning"),
            process_record(
                "mcp:4201",
                Some(4201),
                "claude",
                "Claude Code",
                ProcessSource::Mcp,
                ProcessStatus::Idle,
                "Waiting",
            ),
        ],
        ProcessState::Ready,
    );
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    canvas.view.transform = Transform {
        x: 0.0,
        y: 0.0,
        scale: 1.0,
    };
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    let first = canvas
        .position_of("process:mcp:4200")
        .expect("first process");
    let second = canvas
        .position_of("process:mcp:4201")
        .expect("second process");
    assert_eq!(first.y, second.y);
    let start = screen_rect_of(&canvas, first).center();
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
    let next = start + egui::vec2(4.0, 6.0);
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
    let moved = canvas
        .position_of("process:mcp:4200")
        .expect("moved process");
    assert_eq!(
        moved.y, second.y,
        "alignment snaps to the other process card"
    );
    assert_eq!(moved.x, first.x + 4.0);
    assert_eq!(
        canvas.placed_at("process:mcp:4200"),
        Some(Point {
            x: moved.x,
            y: moved.y
        })
    );
    assert!(
        !canvas.guides.is_empty(),
        "alignment guides use process card positions"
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
        vec![release(next)],
    );
}

#[test]
fn sixty_four_processes_auto_fit_on_800x600_uses_fit_min_scale_and_manual_zoom_keeps_min_scale() {
    let ctx = egui::Context::default();
    let records: Vec<ProcessRecord> = (0..64)
        .map(|index| {
            process_record(
                &format!("mcp:{index:04}"),
                Some(4000 + index as u64),
                "claude",
                "Claude Code",
                ProcessSource::Mcp,
                ProcessStatus::Idle,
                "Waiting for work",
            )
        })
        .collect();
    let trees = process_trees(records, ProcessState::Ready);
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let lane = canvas
        .lane_layout(PROCESS_LANE)
        .expect("process lane")
        .clone();
    assert_eq!(lane.count, 64);
    assert_eq!(lane.rows, 32, "704px lane width wraps 64 cards two per row");
    assert_eq!(lane.w, NODE_W * 2.0 + 32.0);
    assert_eq!(lane.h, NODE_H * 32.0 + ROW_GAP * 31.0);

    let bounds = canvas.get_fit_bounds();
    let expected = fit_below_filter_bar(&canvas, &bounds);
    let bar = canvas.overlay_hits.filter_bar.expect("filter bar");
    let expected_scale = (600.0 - f64::from(bar.bottom()) - 96.0) / bounds.h;
    assert!(approx(canvas.view.transform.scale, expected_scale));
    assert!(
        canvas.view.transform.scale < MIN_SCALE && canvas.view.transform.scale > FIT_MIN_SCALE,
        "fit uses the lower automatic-fit bound: {}",
        canvas.view.transform.scale
    );
    assert_eq!(canvas.view.transform, expected);
    // Project the whole wrapped lane into the 800x600 viewport: it fits below the filter bar inside
    // the 48px padding.
    let projected = screen_rect_of(
        &canvas,
        Rect {
            x: bounds.x,
            y: bounds.y,
            w: bounds.w,
            h: bounds.h,
        },
    );
    assert!(approx(
        f64::from(projected.top()),
        f64::from(bar.bottom()) + 48.0
    ));
    assert!(approx(f64::from(projected.bottom()), 552.0));
    assert!(projected.left() >= 48.0 && projected.right() <= 752.0);
    let first = canvas
        .position_of("process:mcp:0000")
        .expect("first process");
    let last = canvas
        .position_of("process:mcp:0063")
        .expect("last process");
    assert!(
        screen_rect_of(&canvas, first)
            .intersects(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW))
    );
    assert!(
        screen_rect_of(&canvas, last).intersects(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW))
    );

    // Focus uses the same FIT_MIN_SCALE path and keeps the whole lane visible.
    assert!(canvas.focus_process_lane());
    let expected_focus = fit_below_filter_bar(&canvas, &bounds);
    assert_eq!(canvas.view.transform, expected_focus);
    assert!(!canvas.is_following());
    assert!(approx(canvas.view.transform.scale, expected_scale));

    // Manual zoom still clamps to MIN_SCALE=.25, never to FIT_MIN_SCALE.
    canvas.zoom_by(0.5);
    assert_eq!(canvas.view.transform.scale, MIN_SCALE);
    canvas.fit();
    assert!(approx(canvas.view.transform.scale, expected_scale));
    canvas.zoom_by(0.01);
    assert_eq!(canvas.view.transform.scale, MIN_SCALE);
    assert_eq!(
        crate::layout::zoom_at_point(expected_focus, FIT_MIN_SCALE, Point { x: 400.0, y: 300.0 })
            .scale,
        MIN_SCALE
    );
}

#[test]
fn center_on_tree_uses_fit_min_scale_for_a_large_session_tree() {
    let ctx = egui::Context::default();
    let mut nodes = vec![make_node(
        "session:s1",
        None,
        NodeKind::Session,
        NodeRole::Architect,
        false,
    )];
    for index in 0..200 {
        nodes.push(make_node(
            &format!("call:c{index}"),
            Some("session:s1"),
            NodeKind::Call,
            NodeRole::Reader,
            false,
        ));
    }
    let trees = vec![Tree {
        key: "s1".to_string(),
        root_id: Some("session:s1".to_string()),
        nodes,
        lane: None,
        state: None,
        refreshing: false,
        filtered: false,
        message: String::new(),
    }];
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let mut subset = Positions::default();
    for node in &trees[0].nodes {
        if let Some(rect) = canvas.positions.get(&node.id) {
            subset.insert(node.id.clone(), rect);
        }
    }
    let subset_bounds = crate::layout::compute_bounds(&subset);
    let nodes: Vec<Rect> = subset.iter().map(|(_, rect)| rect).collect();
    let top = f64::from(canvas.overlay_hits.filter_bar.expect("filter bar").bottom());
    let boxes = boxes_in_corners(&canvas, VIEW).map(|covered| Rect {
        x: f64::from(covered.left()),
        y: f64::from(covered.top()),
        w: f64::from(covered.width()),
        h: f64::from(covered.height()),
    });
    let expected = fit_around_covers(&subset_bounds, &nodes, 800.0, 600.0, top, &boxes);
    assert!(expected.scale < MIN_SCALE);
    canvas.center_on_tree("s1");
    assert_eq!(canvas.view.transform, expected);
    assert!(!canvas.is_following());
}

#[test]
fn empty_lane_state_card_paints_loading_unavailable_and_empty_copy() {
    let palette = &LIGHT;
    let hidden = HashMap::new();
    for (state, title, message) in [
        (
            ProcessState::Loading,
            "AI Processes · refreshing…",
            "Looking for AI processes…",
        ),
        (
            ProcessState::Unavailable,
            "AI Processes",
            "AI process detection is unavailable right now.",
        ),
        (
            ProcessState::Empty,
            "AI Processes",
            "No AI processes detected.",
        ),
    ] {
        // Below a session the lane explains itself.
        let trees = session_and_process_trees(state);
        let texts = painted_texts(&mut Canvas::default(), &trees, &hidden, palette);
        for needle in [title, message] {
            assert!(
                texts.iter().any(|text| text.contains(needle)),
                "expected {needle:?} in state card for {state:?}: {texts:?}"
            );
        }
        assert!(!texts.iter().any(|text| text == "Waiting for a harness"));
        // With nothing at all the start panel with its quick presets shows, as in the browser.
        let trees = process_trees(vec![], state);
        let texts = painted_texts(&mut Canvas::default(), &trees, &hidden, palette);
        for needle in ["Waiting for a harness", "Low (up to 2 workers)"] {
            assert!(
                texts.iter().any(|text| text.contains(needle)),
                "expected {needle:?} in the start panel for {state:?}: {texts:?}"
            );
        }
        assert!(!texts.iter().any(|text| text.contains(message)));
    }
}

fn session_and_process_trees(state: ProcessState) -> Vec<Tree> {
    let mut hub = HubState::default();
    hub.apply(
        StreamMessage::Session(Box::new(hub_protocol::SessionRecord {
            key: "claude:s1".to_string(),
            harness: "claude".to_string(),
            title: "Claude Code".to_string(),
            model: None,
            effort: None,
            folder: String::new(),
            status: hub_protocol::SessionStatus::Idle,
            turn: 0.0,
            turn_at: None,
            prompt: None,
            started_at: 1000.0,
            updated_at: 1000.0,
            implicit: false,
            review: None,
        })),
        0.0,
    );
    hub.apply(
        StreamMessage::Processes {
            state,
            processes: vec![],
        },
        0.0,
    );
    hub.canvas_trees(ShowMode::All, 0.0)
}

#[test]
fn empty_lane_below_sessions_keeps_session_trees_visible_and_fits_both() {
    let ctx = egui::Context::default();
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let trees = session_and_process_trees(ProcessState::Unavailable);
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let session = canvas
        .position_of("session:claude:s1")
        .expect("session tree stays laid out");
    let lane = canvas
        .lane_layout(PROCESS_LANE)
        .expect("empty lane")
        .clone();
    assert!(lane.empty);
    assert_eq!(lane.state, "unavailable");
    assert!(canvas.lane_state_visible());
    let fit_bounds = canvas.get_fit_bounds();
    assert_eq!(fit_bounds.min_x, session.x);
    assert_eq!(fit_bounds.min_y, session.y);
    assert_eq!(fit_bounds.max_y, lane.y + lane.h);
    let texts = painted_texts(&mut canvas, &trees, &hidden, palette);
    assert!(texts.iter().any(|text| text.contains("The Architect")));
    assert!(texts.iter().any(|text| text.contains("«Architect»")));
    assert!(
        texts
            .iter()
            .any(|text| text.contains("AI process detection is unavailable right now."))
    );
    assert!(
        !texts.iter().any(|text| text == "Waiting for a harness"),
        "hint only shows while no session trees exist"
    );
}

#[test]
fn processes_filter_pill_matches_and_helper_pills_dim_process_cards() {
    use crate::canvas::filter::FilterPill;
    let ctx = egui::Context::default();
    let trees = process_trees(
        vec![canvas_process("mcp:4200", "Building the canvas UI")],
        ProcessState::Ready,
    );
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let processes_rect = canvas
        .overlay_hits
        .filter_pills
        .iter()
        .find(|(pill, _)| *pill == FilterPill::Processes)
        .map(|(_, rect)| *rect)
        .expect("Processes filter pill");
    let center = processes_rect.center();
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
        vec![move_to(center)],
    );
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
        vec![press(center)],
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
        vec![release(center)],
    );
    assert_eq!(canvas.filter_pill, FilterPill::Processes);
    assert!(canvas.filter_result.active);
    assert!(canvas.filter_result.matches.contains("process:mcp:4200"));
    assert_eq!(canvas.filter_result.total, 1);
    assert_eq!(canvas.filter_result.ids.len(), 1);

    let reader_rect = canvas
        .overlay_hits
        .filter_pills
        .iter()
        .find(|(pill, _)| *pill == FilterPill::Reader)
        .map(|(_, rect)| *rect)
        .expect("Reader filter pill");
    let center = reader_rect.center();
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        148.0,
        VIEW,
        vec![move_to(center)],
    );
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        164.0,
        VIEW,
        vec![press(center)],
    );
    let _ = run_frame(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        180.0,
        VIEW,
        vec![release(center)],
    );
    assert_eq!(canvas.filter_pill, FilterPill::Reader);
    assert!(canvas.filter_result.active);
    assert!(
        !canvas.filter_result.matches.contains("process:mcp:4200"),
        "helper role pills dim process cards"
    );
    assert!(canvas.filter_result.ids.is_empty());
}

fn source_summary() -> ProcessSummary {
    ProcessSummary {
        total: 9,
        mcp: 3,
        foreign: 5,
        unknown: 1,
        show_count: true,
        show_legend: true,
        note: "",
    }
}

fn frame_texts_with_sources(
    ctx: &egui::Context,
    canvas: &mut Canvas,
    trees: &[Tree],
    hidden: &HashMap<String, usize>,
    palette: &Palette,
    sources: CanvasSources,
    summary: ProcessSummary,
    time: f64,
) -> Vec<String> {
    let input = CanvasInput {
        trees,
        hidden_counts: hidden,
        selected: None,
        palette,
        show_minimap: true,
        now_ms: time,
        canvas_sources: sources,
        process_summary: summary,
    };
    let mut texts = Vec::new();
    for frame in 0..2 {
        let raw = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW)),
            time: Some((time + f64::from(frame) * 16.0) / 1000.0),
            ..Default::default()
        };
        let output = ctx.run_ui(raw, |ui| {
            canvas.show(ui, &input);
        });
        if frame == 1 {
            for clipped in &output.shapes {
                collect_shape_texts(&clipped.shape, &mut texts);
            }
        }
        output.drop_without_applying_deltas();
    }
    texts
}

fn source_rect(canvas: &Canvas, source: Option<ProcessSource>) -> egui::Rect {
    canvas
        .overlay_hits
        .source_tabs
        .iter()
        .find(|(value, _)| *value == source)
        .map(|(_, rect)| *rect)
        .unwrap_or_else(|| panic!("missing source tab {source:?}"))
}

fn source_check_rect(canvas: &Canvas, source: ProcessSource) -> egui::Rect {
    canvas
        .overlay_hits
        .source_checks
        .iter()
        .find(|(value, _)| *value == source)
        .map(|(_, rect)| *rect)
        .unwrap_or_else(|| panic!("missing source check {source:?}"))
}

#[test]
fn source_tabs_share_the_search_row_without_overlap_on_800x600() {
    let hidden = HashMap::new();
    let trees = vec![tree_two()];
    let summary = source_summary();
    for palette in [&LIGHT, &crate::theme::DARK] {
        let ctx = egui::Context::default();
        let mut canvas = Canvas::default();
        let texts = frame_texts_with_sources(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            CanvasSources::ALL,
            summary,
            0.0,
        );
        for needle in ["All", "MCP native", "3", "Foreign AI", "5", "Unknown", "1"] {
            assert!(
                texts.iter().any(|text| text == needle),
                "expected {needle:?} in source tabs: {texts:?}"
            );
        }
        let card = canvas.overlay_hits.filter_bar.expect("filter bar");
        let view = egui::Rect::from_min_size(egui::Pos2::ZERO, VIEW);
        assert!(
            card.is_positive() && view.contains(card.min) && view.contains(card.max),
            "card {card:?}"
        );
        let sources = [
            None,
            Some(ProcessSource::Mcp),
            Some(ProcessSource::Foreign),
            Some(ProcessSource::Unknown),
        ];
        let tabs: Vec<egui::Rect> = sources
            .into_iter()
            .map(|source| source_rect(&canvas, source))
            .collect();
        for (index, tab) in tabs.iter().enumerate() {
            assert!(
                card.contains(tab.min) && card.contains(tab.max),
                "tab {index} outside card: {tab:?}"
            );
            for other in &tabs[index + 1..] {
                assert!(
                    !tab.intersects(*other),
                    "source tabs overlap: {tab:?} vs {other:?}"
                );
            }
            if let Some(source) = sources[index] {
                let checkbox = source_check_rect(&canvas, source);
                assert!(checkbox.right() <= tab.left() + 0.01);
                assert!(!checkbox.intersects(*tab));
                assert!(card.contains(checkbox.min) && card.contains(checkbox.max));
            }
        }
        let search = canvas.overlay_hits.search.expect("search");
        assert!(card.contains(search.min) && card.contains(search.max));
        for tab in &tabs {
            assert!(
                (tab.center().y - search.center().y).abs() < 1.0 && tab.right() < search.left(),
                "source tabs sit left of the search box on its row, like the page: {tabs:?} vs {search:?}"
            );
        }
        for (_, pill) in &canvas.overlay_hits.filter_pills {
            assert!(card.contains(pill.min) && card.contains(pill.max));
            assert!(!search.intersects(*pill));
            for tab in &tabs {
                assert!(
                    !tab.intersects(*pill),
                    "source tab {tab:?} overlaps pill {pill:?}"
                );
            }
        }
    }
}

#[test]
fn source_tabs_emit_next_sources_for_label_checkbox_and_modifier_clicks() {
    let hidden = HashMap::new();
    let trees = vec![tree_two()];
    let summary = source_summary();
    let palette = &LIGHT;
    let ctx = egui::Context::default();
    let mut canvas = Canvas::default();
    let mut time = 0.0;
    let _ = run_frame_with_sources(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        None,
        palette,
        true,
        time,
        VIEW,
        Vec::new(),
        CanvasSources::ALL,
        summary,
    );
    time += 16.0;
    let all = source_rect(&canvas, None);
    let foreign = source_rect(&canvas, Some(ProcessSource::Foreign));
    let mcp_check = source_check_rect(&canvas, ProcessSource::Mcp);
    let foreign_check = source_check_rect(&canvas, ProcessSource::Foreign);

    let all_sources = CanvasSources::ALL;
    let foreign_only = CanvasSources::from_id("foreign").unwrap();
    let mcp_only = CanvasSources::from_id("mcp").unwrap();
    let foreign_unknown = CanvasSources::from_id("foreign+unknown").unwrap();
    let mcp_foreign = CanvasSources::from_id("mcp+foreign").unwrap();

    // Plain click on a label selects only that kind.
    let actions = click_source_control(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        all_sources,
        summary,
        foreign,
        egui::Modifiers::NONE,
        &mut time,
    );
    assert_eq!(actions, vec![CanvasAction::SetCanvasSources(foreign_only)]);

    // Clicking that same selected label again returns to All.
    let actions = click_source_control(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        foreign_only,
        summary,
        foreign,
        egui::Modifiers::NONE,
        &mut time,
    );
    assert_eq!(actions, vec![CanvasAction::SetCanvasSources(all_sources)]);

    // Checkbox click adds/removes while keeping the others.
    let actions = click_source_control(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        all_sources,
        summary,
        mcp_check,
        egui::Modifiers::NONE,
        &mut time,
    );
    assert_eq!(
        actions,
        vec![CanvasAction::SetCanvasSources(foreign_unknown)]
    );

    // The last remaining source cannot be switched off by its checkbox.
    let actions = click_source_control(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        foreign_only,
        summary,
        foreign_check,
        egui::Modifiers::NONE,
        &mut time,
    );
    assert!(actions.is_empty());

    // Ctrl/Cmd/Shift + label click combines kinds.
    for modifiers in [
        egui::Modifiers::CTRL,
        egui::Modifiers::COMMAND,
        egui::Modifiers::SHIFT,
    ] {
        let actions = click_source_control(
            &ctx,
            &mut canvas,
            &trees,
            &hidden,
            palette,
            mcp_only,
            summary,
            foreign,
            modifiers,
            &mut time,
        );
        assert_eq!(
            actions,
            vec![CanvasAction::SetCanvasSources(mcp_foreign)],
            "modifiers {modifiers:?}"
        );
    }

    // Ctrl+click on an active label removes it when other sources remain.
    let actions = click_source_control(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        all_sources,
        summary,
        foreign,
        egui::Modifiers::CTRL,
        &mut time,
    );
    assert_eq!(
        actions,
        vec![CanvasAction::SetCanvasSources(
            CanvasSources::from_id("mcp+unknown").unwrap()
        )]
    );

    // The All tab always selects everything.
    let actions = click_source_control(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        foreign_only,
        summary,
        all,
        egui::Modifiers::NONE,
        &mut time,
    );
    assert_eq!(actions, vec![CanvasAction::SetCanvasSources(all_sources)]);
    let actions = click_source_control(
        &ctx,
        &mut canvas,
        &trees,
        &hidden,
        palette,
        all_sources,
        summary,
        all,
        egui::Modifiers::NONE,
        &mut time,
    );
    assert!(actions.is_empty());
}

#[test]
fn filtered_lane_without_nodes_shows_state_card_not_start_panel() {
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut hub = HubState::default();
    hub.apply(
        StreamMessage::Processes {
            state: ProcessState::Ready,
            processes: vec![canvas_process("mcp:4200", "Planning")],
        },
        0.0,
    );
    let all = hub.canvas_trees(ShowMode::All, 0.0);
    let filtered = crate::state::filter_trees_by_source(
        all.clone(),
        CanvasSources::from_id("foreign").unwrap(),
    );
    let lane = filtered.last().expect("filtered lane");
    assert!(lane.filtered);
    assert_eq!(lane.state, Some(ProcessState::Empty));
    assert_eq!(lane.message, "No Foreign AI processes detected.");
    let mut canvas = Canvas::default();
    let texts = painted_texts(&mut canvas, &filtered, &hidden, palette);
    assert!(
        texts
            .iter()
            .any(|text| text.contains("No Foreign AI processes detected."))
    );
    assert!(texts.iter().any(|text| text.contains("AI Processes")));
    assert!(!texts.iter().any(|text| text == "Waiting for a harness"));
    assert!(
        !texts
            .iter()
            .any(|text| text.contains("Low (up to 2 workers)"))
    );
    assert!(canvas.lane_state_visible());
}

#[test]
fn source_tabs_share_the_search_row_when_they_fit_on_one_line() {
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let trees = process_trees(
        vec![canvas_process("mcp:4200", "Planning")],
        ProcessState::Ready,
    );
    for (width, inline) in [(1200.0, true), (360.0, false)] {
        let ctx = egui::Context::default();
        let mut canvas = Canvas::default();
        let view = egui::vec2(width, 700.0);
        let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, view, 0.0);
        let search = canvas.overlay_hits.search.expect("search box");
        let bar = canvas.overlay_hits.filter_bar.expect("filter bar");
        let tabs = &canvas.overlay_hits.source_tabs;
        assert_eq!(tabs.len(), 4, "All and three kinds at {width}");
        for (source, rect) in tabs {
            assert!(
                bar.contains_rect(*rect),
                "{source:?} inside the bar at {width}"
            );
            assert!(
                !rect.intersects(search),
                "{source:?} clear of the search box at {width}"
            );
            if inline {
                assert!(
                    (rect.center().y - search.center().y).abs() < 1.0
                        && rect.right() < search.left(),
                    "{source:?} left of the search box on its row: {rect:?} {search:?}"
                );
            } else {
                assert!(
                    rect.bottom() <= search.top(),
                    "{source:?} above the search box"
                );
            }
        }
    }
}

#[test]
fn a_filter_bar_that_changes_height_fits_again_only_while_following() {
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let ctx = egui::Context::default();
    let trees = process_trees(
        vec![canvas_process("mcp:4200", "Planning")],
        ProcessState::Ready,
    );
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 0.0);
    let below_bar = canvas.view.transform;
    assert_eq!(
        below_bar,
        fit_below_filter_bar(&canvas, &canvas.get_fit_bounds())
    );

    // As if the bar had been one row lower when the canvas last fitted.
    canvas.view.covered_top += 30.0;
    canvas.apply_fit_now();
    assert_ne!(canvas.view.transform, below_bar);
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 16.0);
    assert_eq!(canvas.view.transform, below_bar, "the measured bar wins");
    assert!(canvas.is_following());

    // After the user moved the view the canvas stays where it is.
    canvas.view.covered_top += 30.0;
    canvas.view.following = false;
    let moved = canvas.view.transform;
    let _ = idle(&ctx, &mut canvas, &trees, &hidden, palette, VIEW, 32.0);
    assert_eq!(canvas.view.transform, moved);
}

#[test]
fn an_automatic_fit_keeps_helpers_clear_of_the_minimap_and_the_status_bar() {
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let mut moved = 0;
    for helpers in 1..=9 {
        let mut trees = [tree_root_only()];
        let root = trees[0].nodes[0].id.clone();
        trees[0].nodes.extend((0..helpers).map(|index| {
            let id = format!("call:{index}");
            make_node(
                &id,
                Some(&root),
                NodeKind::Call,
                NodeRole::Implementor,
                false,
            )
        }));
        for size in [
            [880.0, 712.0],
            [1000.0, 640.0],
            [700.0, 900.0],
            [1400.0, 800.0],
        ] {
            let view = egui::Vec2::from(size);
            let ctx = egui::Context::default();
            let mut canvas = Canvas::default();
            for frame in 0..3 {
                let _ = idle(
                    &ctx,
                    &mut canvas,
                    &trees,
                    &hidden,
                    palette,
                    view,
                    f64::from(frame) * 16.0,
                );
            }
            let boxes = boxes_in_corners(&canvas, view);
            let is_covered = |canvas: &Canvas| {
                canvas.positions.iter().any(|(_, rect)| {
                    let shown = screen_rect_of(canvas, rect);
                    boxes.iter().any(|covered| covered.intersects(shown))
                })
            };
            assert!(
                !is_covered(&canvas),
                "{helpers} helpers in {size:?}: one is behind a box"
            );

            let fitted = canvas.view.transform;
            canvas.view.transform = fit_below_filter_bar(&canvas, &canvas.get_fit_bounds());
            if is_covered(&canvas) {
                moved += 1;
            } else {
                assert_eq!(
                    canvas.view.transform, fitted,
                    "{helpers} helpers in {size:?}: no box was in the way"
                );
            }
        }
    }
    assert!(
        moved >= 3,
        "only {moved} windows had a helper behind a box before"
    );
}

#[test]
fn switching_the_minimap_on_makes_room_only_while_following() {
    let hidden = HashMap::new();
    let ctx = egui::Context::default();
    // Seven programs below each other reach the lower left corner.
    let trees = process_trees(
        (0..7)
            .map(|index| canvas_process(&format!("mcp:{index}"), "Planning"))
            .collect(),
        ProcessState::Ready,
    );
    let view = egui::vec2(700.0, 900.0);
    let show = |canvas: &mut Canvas, minimap: bool, now_ms: f64| {
        let _ = run_frame(
            &ctx,
            canvas,
            &trees,
            &hidden,
            None,
            &LIGHT,
            minimap,
            now_ms,
            view,
            Vec::new(),
        );
        canvas.view.transform
    };
    let mut canvas = Canvas::default();
    show(&mut canvas, false, 0.0);
    let without = show(&mut canvas, false, 16.0);
    let with = show(&mut canvas, true, 32.0);
    assert_ne!(with, without, "the minimap takes room");
    assert_eq!(show(&mut canvas, false, 48.0), without, "and gives it back");

    canvas.view.following = false;
    assert_eq!(
        show(&mut canvas, true, 64.0),
        without,
        "the user's own view stays"
    );
}

#[test]
fn fit_after_source_change_uses_new_layout_and_follows_it() {
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let ctx = egui::Context::default();
    let all = process_trees(
        vec![
            canvas_process("mcp:4200", "Planning"),
            process_record(
                "foreign:5100",
                Some(5100),
                "codex",
                "codex",
                ProcessSource::Foreign,
                ProcessStatus::Idle,
                "External",
            ),
        ],
        ProcessState::Ready,
    );
    let foreign = CanvasSources::from_id("foreign").unwrap();
    let filtered = crate::state::filter_trees_by_source(all.clone(), foreign);
    let mut canvas = Canvas::default();
    let _ = run_frame_with_sources(
        &ctx,
        &mut canvas,
        &all,
        &hidden,
        None,
        palette,
        true,
        0.0,
        VIEW,
        Vec::new(),
        foreign,
        ProcessSummary::default(),
    );
    canvas.fit_after_change();
    let _ = run_frame_with_sources(
        &ctx,
        &mut canvas,
        &filtered,
        &hidden,
        None,
        palette,
        true,
        16.0,
        VIEW,
        Vec::new(),
        foreign,
        ProcessSummary::default(),
    );
    let bounds = canvas.get_fit_bounds();
    assert_eq!(
        canvas.view.transform,
        fit_below_filter_bar(&canvas, &bounds)
    );
    assert!(canvas.is_following());
    assert!(canvas.position_of("process:mcp:4200").is_none());
    assert!(canvas.position_of("process:foreign:5100").is_some());
}

#[test]
fn filtered_lane_keeps_process_placement_until_the_process_really_disappears() {
    let hidden = HashMap::new();
    let palette = &LIGHT;
    let ctx = egui::Context::default();
    let all = process_trees(
        vec![canvas_process("mcp:4200", "Planning")],
        ProcessState::Ready,
    );
    let mut canvas = Canvas::default();
    let _ = idle(&ctx, &mut canvas, &all, &hidden, palette, VIEW, 0.0);
    let placed = Point { x: 300.0, y: 200.0 };
    canvas.placed.insert("process:mcp:4200".to_string(), placed);
    canvas.layout_dirty = true;
    let _ = idle(&ctx, &mut canvas, &all, &hidden, palette, VIEW, 16.0);
    assert_eq!(canvas.placed_at("process:mcp:4200"), Some(placed));

    let filtered = crate::state::filter_trees_by_source(
        all.clone(),
        CanvasSources::from_id("foreign").unwrap(),
    );
    let _ = idle(&ctx, &mut canvas, &filtered, &hidden, palette, VIEW, 32.0);
    assert!(canvas.position_of("process:mcp:4200").is_none());
    assert_eq!(
        canvas.placed_at("process:mcp:4200"),
        Some(placed),
        "a source-filtered lane keeps manual placement for when the card returns"
    );

    let gone = process_trees(vec![], ProcessState::Empty);
    let _ = idle(&ctx, &mut canvas, &gone, &hidden, palette, VIEW, 48.0);
    assert_eq!(canvas.placed_at("process:mcp:4200"), None);
}

#[test]
fn a_much_narrower_window_lays_out_chats_again_once_without_a_process_lane() {
    let ctx = egui::Context::default();
    let hidden = HashMap::new();
    let palette = &LIGHT;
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
                lane: None,
                state: None,
                refreshing: false,
                filtered: false,
                message: String::new(),
            }
        })
        .collect();
    let wide = egui::vec2(1400.0, 800.0);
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
fn review_reaches_the_card_label_and_warns_for_open_steps() {
    let mut node = make_node("a", None, NodeKind::Session, NodeRole::Architect, false);
    let plain = super::node::accessible_label(&node);
    node.review_label = Some("Audit done · debloat skipped".to_string());
    assert_eq!(
        super::node::accessible_label(&node),
        format!("{plain}, Audit done · debloat skipped")
    );
    let color = |text| super::node::review_color(text, &LIGHT);
    assert_eq!(color("Audit done · debloat skipped"), LIGHT.status_warn);
    assert_eq!(color("Audit missing"), LIGHT.status_warn);
    assert_eq!(color("Audit done · debloat done"), LIGHT.fg_muted);
}

#[test]
fn process_accessible_label_contains_the_link_text_and_skips_empty_parts() {
    let mut node = make_node("p", None, NodeKind::Process, NodeRole::Process, false);
    node.title = "Claude Code".to_owned();
    node.provenance = "MCP native".to_owned();
    node.subtitle = "PID 4200".to_owned();
    node.link_text = "Runs Fix bug".to_owned();
    node.status_text = "working".to_owned();
    assert_eq!(
        super::node::accessible_process_label(&node),
        "AI Process Claude Code, MCP native, PID 4200, Runs Fix bug, working"
    );
    node.provenance.clear();
    node.status_text.clear();
    assert_eq!(
        super::node::accessible_process_label(&node),
        "AI Process Claude Code, PID 4200, Runs Fix bug"
    );
}

#[test]
fn a_line_to_a_process_keeps_its_thickness_when_zoomed_out_and_grows_when_zoomed_in() {
    let stroke = super::edges::link_stroke;
    assert_eq!(stroke(1.0, false), (1.5, 3.5, 3.5));
    assert_eq!(stroke(0.05, false), stroke(1.0, false));
    assert_eq!(stroke(2.0, false), (3.0, 7.0, 7.0));
    assert_eq!(stroke(0.36, true), (2.25, 4.25, 2.75));
}
