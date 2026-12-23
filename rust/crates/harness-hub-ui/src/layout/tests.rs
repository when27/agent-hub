use super::*;
use serde::Deserialize;
use std::collections::HashMap;

const FIXTURE: &str = include_str!("../../../../fixtures/layout.json");

#[derive(Debug, Deserialize)]
struct IdValue<T> {
    id: String,
    value: T,
}

#[derive(Debug, Deserialize)]
struct Fixture {
    layouts: Vec<LayoutCase>,
    guides: Vec<GuideCase>,
    views: Vec<ViewCase>,
    covers: Vec<CoverCase>,
    rows: Vec<RowCase>,
    #[serde(rename = "processLanes", default)]
    process_lanes: Vec<ProcessLaneCase>,
    #[serde(rename = "processLayouts", default)]
    process_layouts: Vec<ProcessLayoutCase>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayoutCase {
    trees: Vec<LayoutTree>,
    placed: Vec<IdValue<Point>>,
    sizes: Vec<IdValue<Size>>,
    anchors: Vec<IdValue<Anchor>>,
    view: Option<Size>,
    expected: ExpectedLayout,
}

#[derive(Debug, Deserialize)]
struct ExpectedLayout {
    positions: Vec<IdValue<Rect>>,
    edges: Vec<ExpectedEdge>,
    bounds: Bounds,
    anchors: Vec<IdValue<Anchor>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedEdge {
    parent_id: String,
    child_id: String,
    d: String,
    arrow: String,
    running: bool,
    kind: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GuideCase {
    rect: Rect,
    positions: Vec<IdValue<Rect>>,
    options: GuideOptions,
    expected: Alignment,
}

#[derive(Debug, Deserialize)]
struct GuideOptions {
    threshold: f64,
    snap: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ViewCase {
    transform: Transform,
    rect: Rect,
    bounds: FitBounds,
    view_w: f64,
    view_h: f64,
    next_scale: f64,
    point: Point,
    fit: Transform,
    fit_min: Transform,
    reveal: Transform,
    zoom: Transform,
}

#[derive(Debug, Deserialize)]
struct FitBounds {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CoverCase {
    bounds: Bounds,
    nodes: Vec<Rect>,
    view_w: f64,
    view_h: f64,
    top: f64,
    covers: Vec<Rect>,
    expected: Transform,
}

#[derive(Debug, Deserialize)]
struct RowCase {
    count: usize,
    wanted: usize,
    expected: Vec<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProcessLaneOptions {
    x: Option<f64>,
    y: Option<f64>,
    max_width: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProcessLaneCase {
    nodes: Vec<LayoutNode>,
    placed: Vec<IdValue<Point>>,
    sizes: Vec<IdValue<Size>>,
    options: ProcessLaneOptions,
    expected: ExpectedProcessLane,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedProcessLane {
    positions: Vec<IdValue<Rect>>,
    rows: Vec<Vec<String>>,
    row_count: usize,
    bounds: Bounds,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProcessLayoutCase {
    tree: LayoutTree,
    lane: LayoutLane,
    view: Option<Size>,
    placed: Vec<IdValue<Point>>,
    sizes: Vec<IdValue<Size>>,
    anchors: Vec<IdValue<Anchor>>,
    expected: ExpectedProcessLayout,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedProcessLayout {
    positions: Vec<IdValue<Rect>>,
    edges: Vec<ExpectedEdge>,
    bounds: Bounds,
    anchors: Vec<IdValue<Anchor>>,
    lanes: HashMap<String, LaneLayout>,
    session_bounds: Bounds,
}

fn assert_f64_exact(kind: &str, case: usize, field: &str, actual: f64, expected: f64) {
    assert!(
        actual == expected,
        "{kind} case {case}: {field}: got {actual:?}, expected {expected:?}"
    );
}

fn assert_f64_close(case: usize, field: &str, actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() <= 1e-9,
        "view case {case}: {field}: got {actual:?}, expected {expected:?}"
    );
}

fn assert_rect_exact(case: usize, field: &str, actual: Rect, expected: Rect) {
    assert_f64_exact("layout", case, &format!("{field}.x"), actual.x, expected.x);
    assert_f64_exact("layout", case, &format!("{field}.y"), actual.y, expected.y);
    assert_f64_exact("layout", case, &format!("{field}.w"), actual.w, expected.w);
    assert_f64_exact("layout", case, &format!("{field}.h"), actual.h, expected.h);
}

fn assert_anchor_exact(case: usize, field: &str, actual: Option<&Anchor>, expected: &Anchor) {
    let Some(actual) = actual else {
        panic!("layout case {case}: {field}: missing (expected {expected:?})");
    };
    assert_eq!(
        actual.rows, expected.rows,
        "layout case {case}: {field}.rows: got {:?}, expected {:?}",
        actual.rows, expected.rows
    );
    assert_eq!(
        actual.shelf, expected.shelf,
        "layout case {case}: {field}.shelf: got {:?}, expected {:?}",
        actual.shelf, expected.shelf
    );
    match (actual.x, expected.x) {
        (Some(actual), Some(expected)) => {
            assert_f64_exact("layout", case, &format!("{field}.x"), actual, expected);
        }
        (actual, expected) => assert_eq!(
            actual.is_some(),
            expected.is_some(),
            "layout case {case}: {field}.x: got {actual:?}, expected {expected:?}"
        ),
    }
}

fn assert_bounds_exact(case: usize, actual: &Bounds, expected: &Bounds) {
    assert_f64_exact("layout", case, "bounds.x", actual.x, expected.x);
    assert_f64_exact("layout", case, "bounds.y", actual.y, expected.y);
    assert_f64_exact("layout", case, "bounds.w", actual.w, expected.w);
    assert_f64_exact("layout", case, "bounds.h", actual.h, expected.h);
    assert_f64_exact("layout", case, "bounds.minX", actual.min_x, expected.min_x);
    assert_f64_exact("layout", case, "bounds.minY", actual.min_y, expected.min_y);
    assert_f64_exact("layout", case, "bounds.maxX", actual.max_x, expected.max_x);
    assert_f64_exact("layout", case, "bounds.maxY", actual.max_y, expected.max_y);
}

fn assert_alignment_exact(kind: &str, case: usize, actual: &Alignment, expected: &Alignment) {
    assert_f64_exact(kind, case, "x", actual.x, expected.x);
    assert_f64_exact(kind, case, "y", actual.y, expected.y);
    assert_eq!(
        actual.snapped_x, expected.snapped_x,
        "{kind} case {case}: snappedX: got {}, expected {}",
        actual.snapped_x, expected.snapped_x
    );
    assert_eq!(
        actual.snapped_y, expected.snapped_y,
        "{kind} case {case}: snappedY: got {}, expected {}",
        actual.snapped_y, expected.snapped_y
    );
    assert_eq!(
        actual.guides.len(),
        expected.guides.len(),
        "{kind} case {case}: guides length: got {}, expected {}",
        actual.guides.len(),
        expected.guides.len()
    );
    for (index, (actual_guide, expected_guide)) in
        actual.guides.iter().zip(expected.guides.iter()).enumerate()
    {
        let field = format!("guides[{index}]");
        assert_eq!(
            actual_guide.orientation, expected_guide.orientation,
            "{kind} case {case}: {field}.orientation"
        );
        assert_f64_exact(
            kind,
            case,
            &format!("{field}.pos"),
            actual_guide.pos,
            expected_guide.pos,
        );
        assert_eq!(
            actual_guide.kind, expected_guide.kind,
            "{kind} case {case}: {field}.kind"
        );
        assert_f64_exact(
            kind,
            case,
            &format!("{field}.start"),
            actual_guide.start,
            expected_guide.start,
        );
        assert_f64_exact(
            kind,
            case,
            &format!("{field}.end"),
            actual_guide.end,
            expected_guide.end,
        );
        assert_eq!(
            actual_guide.marks.len(),
            expected_guide.marks.len(),
            "{kind} case {case}: {field}.marks length"
        );
        for (mark_index, (actual_mark, expected_mark)) in actual_guide
            .marks
            .iter()
            .zip(expected_guide.marks.iter())
            .enumerate()
        {
            assert_f64_exact(
                kind,
                case,
                &format!("{field}.marks[{mark_index}]"),
                *actual_mark,
                *expected_mark,
            );
        }
    }
}

fn edge_kind_name(kind: EdgeKind) -> &'static str {
    match kind {
        EdgeKind::Branch => "branch",
        EdgeKind::Free => "free",
        EdgeKind::Link => "link",
    }
}

#[test]
fn fixture_layouts_match() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("layout fixture");
    for (case_index, case) in fixture.layouts.iter().enumerate() {
        let placed: HashMap<String, Point> = case
            .placed
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let sizes: HashMap<String, Size> = case
            .sizes
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let anchors: HashMap<String, Anchor> = case
            .anchors
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let actual =
            compute_layout_with_lane(&case.trees, None, &placed, &sizes, &anchors, case.view);

        let actual_positions: Vec<(&str, Rect)> = actual.positions.iter().collect();
        let expected_positions: Vec<(&str, Rect)> = case
            .expected
            .positions
            .iter()
            .map(|entry| (entry.id.as_str(), entry.value))
            .collect();
        assert_eq!(
            actual_positions.len(),
            expected_positions.len(),
            "layout case {case_index}: positions length: got {}, expected {}",
            actual_positions.len(),
            expected_positions.len()
        );
        for (index, ((actual_id, actual_rect), (expected_id, expected_rect))) in actual_positions
            .iter()
            .zip(expected_positions.iter())
            .enumerate()
        {
            assert_eq!(
                *actual_id, *expected_id,
                "layout case {case_index}: positions[{index}].id: got {actual_id:?}, expected {expected_id:?}"
            );
            assert_rect_exact(
                case_index,
                &format!("positions[{index}]"),
                *actual_rect,
                *expected_rect,
            );
        }

        assert_eq!(
            actual.edges.len(),
            case.expected.edges.len(),
            "layout case {case_index}: edges length: got {}, expected {}",
            actual.edges.len(),
            case.expected.edges.len()
        );
        for (index, (edge, expected)) in actual
            .edges
            .iter()
            .zip(case.expected.edges.iter())
            .enumerate()
        {
            let field = format!("edges[{index}]");
            assert_eq!(
                edge.parent_id, expected.parent_id,
                "layout case {case_index}: {field}.parentId: got {:?}, expected {:?}",
                edge.parent_id, expected.parent_id
            );
            assert_eq!(
                edge.child_id, expected.child_id,
                "layout case {case_index}: {field}.childId: got {:?}, expected {:?}",
                edge.child_id, expected.child_id
            );
            let d = edge.svg_path();
            assert_eq!(
                d, expected.d,
                "layout case {case_index}: {field}.d: got {:?}, expected {:?}",
                d, expected.d
            );
            let arrow = edge.svg_arrow();
            assert_eq!(
                arrow, expected.arrow,
                "layout case {case_index}: {field}.arrow: got {:?}, expected {:?}",
                arrow, expected.arrow
            );
            assert_eq!(
                edge.running, expected.running,
                "layout case {case_index}: {field}.running: got {}, expected {}",
                edge.running, expected.running
            );
            assert_eq!(
                edge_kind_name(edge.kind),
                expected.kind.as_str(),
                "layout case {case_index}: {field}.kind: got {:?}, expected {:?}",
                edge_kind_name(edge.kind),
                expected.kind
            );
        }

        assert_bounds_exact(case_index, &actual.bounds, &case.expected.bounds);

        assert_eq!(
            actual.anchors.len(),
            case.expected.anchors.len(),
            "layout case {case_index}: anchors length: got {}, expected {}",
            actual.anchors.len(),
            case.expected.anchors.len()
        );
        for entry in &case.expected.anchors {
            let field = format!("anchors[{}]", entry.id);
            assert_anchor_exact(
                case_index,
                &field,
                actual.anchors.get(&entry.id),
                &entry.value,
            );
        }
    }
}

#[test]
fn fixture_guides_match() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("layout fixture");
    for (case_index, case) in fixture.guides.iter().enumerate() {
        let mut positions = Positions::default();
        for entry in &case.positions {
            positions.insert(entry.id.clone(), entry.value);
        }
        let actual = compute_alignment_guides(
            "moving",
            case.rect,
            &positions,
            case.options.threshold,
            case.options.snap,
        );
        assert_alignment_exact("guide", case_index, &actual, &case.expected);
    }
}

fn assert_transform_close(case: usize, label: &str, actual: &Transform, expected: &Transform) {
    assert_f64_close(case, &format!("{label}.x"), actual.x, expected.x);
    assert_f64_close(case, &format!("{label}.y"), actual.y, expected.y);
    assert_f64_close(
        case,
        &format!("{label}.scale"),
        actual.scale,
        expected.scale,
    );
}

#[test]
fn fixture_views_match() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("layout fixture");
    for (case_index, case) in fixture.views.iter().enumerate() {
        let bounds = Bounds {
            x: case.bounds.x,
            y: case.bounds.y,
            w: case.bounds.w,
            h: case.bounds.h,
            min_x: case.bounds.x,
            min_y: case.bounds.y,
            max_x: case.bounds.x + case.bounds.w,
            max_y: case.bounds.y + case.bounds.h,
        };
        let fit = compute_fit_transform(&bounds, case.view_w, case.view_h);
        assert_transform_close(case_index, "fit", &fit, &case.fit);
        let fit_min =
            compute_fit_transform_with_min_scale(&bounds, case.view_w, case.view_h, FIT_MIN_SCALE);
        assert_transform_close(case_index, "fitMin", &fit_min, &case.fit_min);
        let reveal = reveal_transform(case.transform, case.rect, case.view_w, case.view_h);
        assert_transform_close(case_index, "reveal", &reveal, &case.reveal);
        let zoom = zoom_at_point(case.transform, case.next_scale, case.point);
        assert_transform_close(case_index, "zoom", &zoom, &case.zoom);
    }
}

#[test]
fn fixture_covers_match() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("layout fixture");
    let mut moved = 0;
    for (case_index, case) in fixture.covers.iter().enumerate() {
        let actual = fit_around_covers(
            &case.bounds,
            &case.nodes,
            case.view_w,
            case.view_h,
            case.top,
            &case.covers,
        );
        assert_transform_close(case_index, "covers", &actual, &case.expected);
        let plain = fit_around_covers(
            &case.bounds,
            &case.nodes,
            case.view_w,
            case.view_h,
            case.top,
            &[],
        );
        moved += usize::from(plain != actual);
    }
    assert!(moved >= 5, "only {moved} cases had a node behind a box");
}

#[test]
fn fixture_rows_match() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("layout fixture");
    for (case_index, case) in fixture.rows.iter().enumerate() {
        let actual = split_rows(case.count, case.wanted);
        let expected = &case.expected;
        assert_eq!(
            &actual, expected,
            "row case {case_index}: rows for count {} in {}: got {:?}, expected {:?}",
            case.count, case.wanted, actual, expected
        );
    }
}

fn sample_tree() -> Vec<LayoutTree> {
    vec![LayoutTree {
        root_id: "session:s1".to_string(),
        nodes: vec![
            LayoutNode {
                id: "session:s1".to_string(),
                parent_id: None,
                running: true,
                links: vec![],
            },
            LayoutNode {
                id: "call:a".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: false,
                links: vec![],
            },
            LayoutNode {
                id: "call:b".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: true,
                links: vec![],
            },
            LayoutNode {
                id: "call:c".to_string(),
                parent_id: Some("call:b".to_string()),
                running: true,
                links: vec![],
            },
        ],
    }]
}

fn layout_simple(trees: &[LayoutTree]) -> Layout {
    let placed: HashMap<String, Point> = HashMap::new();
    let sizes: HashMap<String, Size> = HashMap::new();
    let anchors: HashMap<String, Anchor> = HashMap::new();
    compute_layout(trees, &placed, &sizes, &anchors)
}

fn layout_with_anchors(trees: &[LayoutTree], anchors: &HashMap<String, Anchor>) -> Layout {
    let placed: HashMap<String, Point> = HashMap::new();
    let sizes: HashMap<String, Size> = HashMap::new();
    compute_layout(trees, &placed, &sizes, anchors)
}

fn layout_with_view(
    trees: &[LayoutTree],
    anchors: &HashMap<String, Anchor>,
    view: Option<Size>,
) -> Layout {
    let placed: HashMap<String, Point> = HashMap::new();
    let sizes: HashMap<String, Size> = HashMap::new();
    compute_layout_with_lane(trees, None, &placed, &sizes, anchors, view)
}

fn wide_tree(count: usize, extra: Vec<LayoutNode>) -> LayoutTree {
    let mut nodes = Vec::with_capacity(count + extra.len() + 1);
    nodes.push(LayoutNode {
        id: "root".to_string(),
        parent_id: None,
        running: true,
        links: vec![],
    });
    for index in 0..count {
        nodes.push(LayoutNode {
            id: format!("h{index}"),
            parent_id: Some("root".to_string()),
            running: true,
            links: vec![],
        });
    }
    nodes.extend(extra);
    LayoutTree {
        root_id: "root".to_string(),
        nodes,
    }
}

fn wide(count: usize, extra: Vec<LayoutNode>) -> Vec<LayoutTree> {
    vec![wide_tree(count, extra)]
}

fn segments_of(d: &str) -> Vec<(Point, Point)> {
    let mut numbers: Vec<f64> = Vec::new();
    for token in d.split_whitespace() {
        if token == "M" || token == "L" || token == "Q" {
            continue;
        }
        if let Ok(value) = token.parse::<f64>() {
            numbers.push(value);
        }
    }
    let points: Vec<Point> = numbers
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| Point {
            x: pair[0],
            y: pair[1],
        })
        .collect();
    points
        .windows(2)
        .map(|window| (window[0], window[1]))
        .collect()
}

fn assert_clear(layout: &Layout) {
    for edge in &layout.edges {
        for (id, rect) in layout.positions.iter() {
            if id == edge.parent_id.as_str() || id == edge.child_id.as_str() {
                continue;
            }
            for (a, b) in segments_of(&edge.svg_path()) {
                assert!(
                    !segment_intersects_rect(a, b, rect, 1.0),
                    "{}->{} runs through {id}",
                    edge.parent_id,
                    edge.child_id
                );
            }
        }
    }
}

fn assert_apart(positions: &Positions) {
    let rects: Vec<(&str, Rect)> = positions.iter().collect();
    for &(id, a) in &rects {
        for &(other, b) in &rects {
            if id >= other {
                continue;
            }
            assert!(
                a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y,
                "{id} overlaps {other}"
            );
        }
    }
}

#[test]
fn places_root_above_children_and_nested_helpers_below_their_parent() {
    let trees = sample_tree();
    let layout = layout_simple(&trees);
    let root = layout.positions.get("session:s1").expect("root");
    let a = layout.positions.get("call:a").expect("call:a");
    let b = layout.positions.get("call:b").expect("call:b");
    let c = layout.positions.get("call:c").expect("call:c");

    assert!(a.y > root.y + root.h);
    assert!(b.y > root.y + root.h);
    assert_eq!(a.y, b.y);
    assert!(a.x + a.w < b.x);
    assert!(c.y > b.y + b.h);
    assert!(layout.bounds.w > NODE_W);
    assert!(layout.bounds.h > NODE_H * 2.0);

    let branches = layout
        .edges
        .iter()
        .filter(|edge| edge.kind == EdgeKind::Branch)
        .count();
    assert_eq!(branches, 3);
    let trunk = format!(
        "M {} {} L {} ",
        root.x + root.w / 2.0,
        root.y + root.h,
        root.x + root.w / 2.0
    );
    let trunk_edges = layout
        .edges
        .iter()
        .filter(|edge| edge.parent_id == "session:s1" && edge.svg_path().starts_with(&trunk))
        .count();
    assert_eq!(trunk_edges, 2);
    let bc = layout
        .edges
        .iter()
        .find(|edge| edge.parent_id == "call:b" && edge.child_id == "call:c")
        .expect("call:b->call:c");
    assert!(bc.running);
}

#[test]
fn uses_a_straight_line_for_a_single_aligned_child() {
    let trees = vec![LayoutTree {
        root_id: "session:s1".to_string(),
        nodes: vec![
            LayoutNode {
                id: "session:s1".to_string(),
                parent_id: None,
                running: true,
                links: vec![],
            },
            LayoutNode {
                id: "call:only".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: true,
                links: vec![],
            },
        ],
    }];
    let layout = layout_simple(&trees);
    assert_eq!(layout.edges.len(), 1);
    assert_eq!(layout.edges[0].kind, EdgeKind::Branch);
    assert!(!layout.edges[0].svg_path().contains("Q "));
}

#[test]
fn preserves_user_placed_nodes_when_the_tree_grows() {
    let mut trees = sample_tree();
    let mut placed: HashMap<String, Point> = HashMap::new();
    placed.insert("call:a".to_string(), Point { x: 900.0, y: 400.0 });
    let sizes: HashMap<String, Size> = HashMap::new();
    let anchors: HashMap<String, Anchor> = HashMap::new();
    let first = compute_layout(&trees, &placed, &sizes, &anchors);
    assert_eq!(
        first.positions.get("call:a").map(|rect| rect.x),
        Some(900.0)
    );
    assert_eq!(
        first.positions.get("call:a").map(|rect| rect.y),
        Some(400.0)
    );

    trees[0].nodes.push(LayoutNode {
        id: "call:d".to_string(),
        parent_id: Some("session:s1".to_string()),
        running: true,
        links: vec![],
    });
    let second = compute_layout(&trees, &placed, &sizes, &anchors);
    assert_eq!(
        second.positions.get("call:a").map(|rect| rect.x),
        Some(900.0)
    );
    assert_eq!(
        second.positions.get("call:a").map(|rect| rect.y),
        Some(400.0)
    );
}

#[test]
fn routes_edges_around_both_nodes_when_a_helper_is_dragged_beside_or_above() {
    let trees = vec![LayoutTree {
        root_id: "session:s1".to_string(),
        nodes: vec![
            LayoutNode {
                id: "session:s1".to_string(),
                parent_id: None,
                running: true,
                links: vec![],
            },
            LayoutNode {
                id: "call:side".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: true,
                links: vec![],
            },
        ],
    }];
    let mut positions = Positions::default();
    positions.insert(
        "session:s1",
        Rect {
            x: 200.0,
            y: 200.0,
            w: NODE_W,
            h: NODE_H,
        },
    );
    positions.insert(
        "call:side",
        Rect {
            x: 560.0,
            y: 120.0,
            w: NODE_W,
            h: NODE_H,
        },
    );
    let edges = compute_edges(&trees, None, &positions);
    assert_eq!(edges.len(), 1);
    assert_eq!(edges[0].kind, EdgeKind::Free);
    assert!(edges[0].svg_arrow().starts_with("M "));
    let segments = segments_of(&edges[0].svg_path());
    assert!(!segments.is_empty());
    for (id, rect) in positions.iter() {
        for (a, b) in &segments {
            assert!(
                !segment_intersects_rect(*a, *b, rect, 1.0),
                "the line runs through {id}"
            );
        }
    }
    let end = segments.last().expect("last segment").1;
    let child = positions.get("call:side").expect("child");
    let gap = (child.x - end.x)
        .max(end.x - child.x - child.w)
        .max(child.y - end.y)
        .max(end.y - child.y - child.h);
    assert!(
        gap.abs() <= 12.0,
        "the line ends at the helper, not {gap} away"
    );
}

#[test]
fn wraps_many_helpers_into_rows_that_keep_the_trunk_free() {
    assert_eq!(split_rows(0, 1), Vec::<usize>::new());
    assert_eq!(split_rows(6, 1), vec![6]);
    assert_eq!(split_rows(7, 2), vec![4, 3]);
    for count in [7usize, 8, 13, 30, 80] {
        for wanted in [1usize, 2, 3, count] {
            let rows = split_rows(count, wanted);
            assert_eq!(rows.iter().sum::<usize>(), count, "{count} in {wanted}");
            assert!(rows.iter().all(|&length| length > 0), "{count} in {wanted}");
            assert!(rows.len() <= wanted, "{count} in {wanted}");
            let (_, rest) = rows.split_last().expect("at least one row");
            assert!(
                rest.iter().all(|length| length % 2 == 0),
                "{count} in {wanted}"
            );
        }
        let extra = vec![
            LayoutNode {
                id: "n1".to_string(),
                parent_id: Some("h1".to_string()),
                running: true,
                links: vec![],
            },
            LayoutNode {
                id: "n2".to_string(),
                parent_id: Some("h1".to_string()),
                running: true,
                links: vec![],
            },
            LayoutNode {
                id: "n3".to_string(),
                parent_id: Some("h5".to_string()),
                running: true,
                links: vec![],
            },
        ];
        let laid = layout_simple(&wide(count, extra));
        assert_apart(&laid.positions);
        assert_clear(&laid);
    }
}

#[test]
fn leads_the_line_to_a_dragged_helper_around_the_nodes_in_between() {
    let trees = wide(3, Vec::new());
    let start = layout_simple(&trees);
    let above = start.positions.get("h0").expect("h0");
    let mut placed: HashMap<String, Point> = HashMap::new();
    placed.insert(
        "h1".to_string(),
        Point {
            x: above.x + 20.0,
            y: above.y + 400.0,
        },
    );
    let sizes: HashMap<String, Size> = HashMap::new();
    let anchors: HashMap<String, Anchor> = HashMap::new();
    let laid = compute_layout(&trees, &placed, &sizes, &anchors);
    assert_clear(&laid);
    assert_eq!(
        laid.positions.get("h2"),
        start.positions.get("h2"),
        "the others stay where they are"
    );
}

#[test]
fn keeps_the_architects_in_place_while_a_tree_grows() {
    let second = LayoutTree {
        root_id: "r2".to_string(),
        nodes: vec![LayoutNode {
            id: "r2".to_string(),
            parent_id: None,
            running: true,
            links: vec![],
        }],
    };
    let before = layout_simple(&[wide_tree(1, Vec::new()), second.clone()]);
    let after = layout_with_anchors(&[wide_tree(2, Vec::new()), second.clone()], &before.anchors);
    assert_eq!(
        after.positions.get("root").map(|rect| rect.x),
        before.positions.get("root").map(|rect| rect.x)
    );
    assert_apart(&after.positions);
    let wider = layout_with_anchors(&[wide_tree(5, Vec::new()), second.clone()], &after.anchors);
    assert_eq!(
        wider.positions.get("root").map(|rect| rect.x),
        before.positions.get("root").map(|rect| rect.x)
    );
    let before_r2 = before.positions.get("r2").expect("r2 before");
    let wider_r2 = wider.positions.get("r2").expect("r2 wider");
    assert!(wider_r2.x > before_r2.x, "a neighbour makes room");
    assert_apart(&wider.positions);
}

fn rows_of(layout: &Layout, count: usize) -> Vec<usize> {
    let tops: Vec<f64> = (0..count)
        .map(|index| {
            layout
                .positions
                .get(&format!("h{index}"))
                .expect("helper position")
                .y
        })
        .collect();
    let mut distinct: Vec<f64> = Vec::new();
    for &top in &tops {
        if !distinct.contains(&top) {
            distinct.push(top);
        }
    }
    distinct
        .iter()
        .map(|&top| tops.iter().filter(|&&y| y == top).count())
        .collect()
}

fn chats(sizes: &[usize]) -> Vec<LayoutTree> {
    sizes
        .iter()
        .enumerate()
        .map(|(tree_index, &helpers)| {
            let root_id = format!("t{tree_index}");
            let mut nodes = vec![LayoutNode {
                id: root_id.clone(),
                parent_id: None,
                running: true,
                links: vec![],
            }];
            for helper in 0..helpers {
                nodes.push(LayoutNode {
                    id: format!("t{tree_index}h{helper}"),
                    parent_id: Some(root_id.clone()),
                    running: true,
                    links: vec![],
                });
            }
            LayoutTree { root_id, nodes }
        })
        .collect()
}

fn shelves_of(layout: &Layout, trees: &[LayoutTree]) -> Vec<f64> {
    trees
        .iter()
        .map(|tree| {
            layout
                .positions
                .get(&tree.root_id)
                .expect("root position")
                .y
        })
        .collect()
}

fn distinct_count(values: &[f64]) -> usize {
    let mut distinct: Vec<f64> = Vec::new();
    for &value in values {
        if !distinct.contains(&value) {
            distinct.push(value);
        }
    }
    distinct.len()
}

fn anchor_shelves(layout: &Layout, ids: &[&str]) -> Vec<Option<usize>> {
    assert_eq!(
        layout.anchors.len(),
        ids.len(),
        "anchors for every chat only"
    );
    ids.iter()
        .map(|id| layout.anchors.get(*id).and_then(|anchor| anchor.shelf))
        .collect()
}

fn layout_in_view(trees: &[LayoutTree], view: Size) -> Layout {
    layout_with_view(trees, &HashMap::new(), Some(view))
}

#[test]
fn gives_helpers_as_many_rows_as_the_window_needs_to_show_them_largest() {
    let rows_in = |count: usize, w: f64, h: f64| {
        rows_of(
            &layout_in_view(&wide(count, Vec::new()), Size { w, h }),
            count,
        )
    };
    assert_eq!(rows_in(6, 1700.0, 900.0), vec![6], "one row when it fits");
    assert_eq!(
        rows_in(6, 820.0, 900.0),
        vec![2, 2, 2],
        "a narrow window gets narrow rows"
    );
    assert_eq!(
        rows_in(8, 2300.0, 500.0),
        vec![8],
        "a wide, low window keeps one row"
    );
    assert_eq!(rows_in(8, 1200.0, 900.0), vec![4, 4]);
    assert_eq!(
        rows_in(2, 300.0, 900.0),
        vec![2],
        "a pair is never split, so its trunk stays free"
    );
}

#[test]
fn puts_chats_on_shelves_when_one_row_of_them_would_be_too_wide_for_the_window() {
    let trees = chats(&[2, 0, 3, 1]);
    let wide_view = layout_in_view(
        &trees,
        Size {
            w: 5000.0,
            h: 900.0,
        },
    );
    assert_eq!(distinct_count(&shelves_of(&wide_view, &trees)), 1);
    let narrow = layout_in_view(
        &trees,
        Size {
            w: 1000.0,
            h: 1200.0,
        },
    );
    let tops = shelves_of(&narrow, &trees);
    assert!(distinct_count(&tops) > 1);
    let mut sorted = tops.clone();
    sorted.sort_by(f64::total_cmp);
    assert_eq!(tops, sorted, "chats keep their order");
    assert_apart(&narrow.positions);
    assert_clear(&narrow);
    assert!(narrow.bounds.w < wide_view.bounds.w);
}

#[test]
fn keeps_the_arrangement_while_the_window_or_a_chat_changes_a_little() {
    let trees = chats(&[1, 1, 1]);
    let first = layout_in_view(
        &trees,
        Size {
            w: 1010.0,
            h: 1200.0,
        },
    );
    assert_eq!(distinct_count(&shelves_of(&first, &trees)), 1);
    let nudged = layout_with_view(
        &trees,
        &first.anchors,
        Some(Size {
            w: 900.0,
            h: 1200.0,
        }),
    );
    assert_eq!(
        nudged.positions, first.positions,
        "a slightly narrower window moves nothing"
    );
    let fresh = layout_in_view(
        &trees,
        Size {
            w: 900.0,
            h: 1200.0,
        },
    );
    assert!(
        distinct_count(&shelves_of(&fresh, &trees)) > 1,
        "without a picture to keep it would use shelves"
    );
    let half = layout_with_view(
        &trees,
        &first.anchors,
        Some(Size {
            w: 560.0,
            h: 1200.0,
        }),
    );
    assert!(
        distinct_count(&shelves_of(&half, &trees)) > 1,
        "a much narrower one does"
    );
    assert_apart(&half.positions);

    let rows = layout_in_view(
        &wide(6, Vec::new()),
        Size {
            w: 1700.0,
            h: 900.0,
        },
    );
    let kept_rows = layout_with_view(
        &wide(6, Vec::new()),
        &rows.anchors,
        Some(Size {
            w: 1500.0,
            h: 900.0,
        }),
    );
    assert_eq!(rows_of(&kept_rows, 6), vec![6]);
    let narrow_rows = layout_with_view(
        &wide(6, Vec::new()),
        &rows.anchors,
        Some(Size { w: 800.0, h: 900.0 }),
    );
    assert_eq!(rows_of(&narrow_rows, 6), vec![2, 2, 2]);
}

#[test]
fn lets_a_new_chat_join_the_last_shelf_and_closes_the_gap_a_finished_shelf_leaves() {
    let view = Size {
        w: 700.0,
        h: 1200.0,
    };
    let trees = chats(&[1, 1, 1, 1]);
    let before = layout_in_view(&trees[..3], view);
    assert_eq!(
        anchor_shelves(&before, &["t0", "t1", "t2"]),
        vec![Some(0), Some(0), Some(1)]
    );
    let joined = layout_with_view(&trees, &before.anchors, Some(view));
    assert_eq!(
        anchor_shelves(&joined, &["t0", "t1", "t2", "t3"]),
        vec![Some(0), Some(0), Some(1), Some(1)]
    );
    for (id, rect) in before.positions.iter() {
        assert_eq!(joined.positions.get(id), Some(rect), "{id} stays");
    }
    let closed = layout_with_view(&trees[2..], &joined.anchors, Some(view));
    assert_eq!(
        anchor_shelves(&closed, &["t2", "t3"]),
        vec![Some(0), Some(0)]
    );
    assert_eq!(
        closed.positions.get("t2").map(|rect| rect.y),
        before.positions.get("t0").map(|rect| rect.y),
        "the rest moves up"
    );
}

#[test]
fn never_overlaps_crosses_a_node_or_shows_less_than_one_long_row() {
    let mut seed = 7.0f64;
    let mut random = || {
        seed = (seed * 1_103_515_245.0 + 12_345.0) % 2_147_483_648.0;
        seed / 2_147_483_648.0
    };
    let zoom = |layout: &Layout, view: Size| {
        js_max(
            js_max(layout.bounds.w / view.w, layout.bounds.h / view.h),
            1.0,
        )
    };
    for round in 0..60 {
        let chat_count = 1 + (random() * 6.0).floor() as usize;
        let sizes: Vec<usize> = (0..chat_count)
            .map(|_| (random() * 9.0).floor() as usize)
            .collect();
        let mut trees = chats(&sizes);
        for tree in &mut trees {
            let first_helper_id = tree.nodes.get(1).map(|node| node.id.clone());
            for node in tree.nodes.iter_mut().skip(2) {
                if random() < 0.3
                    && let Some(parent_id) = &first_helper_id
                {
                    node.parent_id = Some(parent_id.clone());
                }
            }
        }
        let view = Size {
            w: 300.0 + random() * 2500.0,
            h: 250.0 + random() * 1300.0,
        };
        let laid = layout_in_view(&trees, view);
        assert_apart(&laid.positions);
        assert_clear(&laid);
        let flat = layout_in_view(&trees, Size { w: 1e6, h: 250.0 });
        assert!(
            zoom(&laid, view) <= zoom(&flat, view) + 0.01,
            "round {round}"
        );
    }
}

#[test]
fn ignores_a_view_that_is_no_size() {
    let usual = layout_simple(&wide(9, Vec::new()));
    let cases = [
        None,
        Some(Size {
            w: f64::NAN,
            h: 500.0,
        }),
        Some(Size { w: 0.0, h: 500.0 }),
        Some(Size {
            w: 500.0,
            h: f64::INFINITY,
        }),
        Some(Size { w: -1.0, h: -1.0 }),
        Some(Size { w: 0.0, h: 0.0 }),
        Some(Size {
            w: f64::NAN,
            h: f64::NAN,
        }),
    ];
    for view in cases {
        let laid = layout_with_view(&wide(9, Vec::new()), &HashMap::new(), view);
        assert_eq!(laid.positions, usual.positions, "view {view:?}");
    }
}

#[test]
fn lays_out_multiple_trees_side_by_side_without_overlap() {
    let trees = vec![
        LayoutTree {
            root_id: "session:s1".to_string(),
            nodes: vec![LayoutNode {
                id: "session:s1".to_string(),
                parent_id: None,
                running: true,
                links: vec![],
            }],
        },
        LayoutTree {
            root_id: "session:s2".to_string(),
            nodes: vec![LayoutNode {
                id: "session:s2".to_string(),
                parent_id: None,
                running: false,
                links: vec![],
            }],
        },
    ];
    let layout = layout_simple(&trees);
    let r1 = layout.positions.get("session:s1").expect("r1");
    let r2 = layout.positions.get("session:s2").expect("r2");
    assert!(r2.x > r1.x + r1.w);
}

#[test]
fn handles_parent_cycles_safely_without_looping_forever() {
    let trees = vec![LayoutTree {
        root_id: "a".to_string(),
        nodes: vec![
            LayoutNode {
                id: "a".to_string(),
                parent_id: Some("b".to_string()),
                running: false,
                links: vec![],
            },
            LayoutNode {
                id: "b".to_string(),
                parent_id: Some("a".to_string()),
                running: false,
                links: vec![],
            },
        ],
    }];
    let result = layout_simple(&trees);
    assert!(result.positions.get("a").is_some());
    assert!(result.positions.get("b").is_some());
}

#[test]
fn moves_the_view_only_as_far_as_a_node_needs_to_be_seen_and_never_zooms() {
    let view = Transform {
        x: 0.0,
        y: 0.0,
        scale: 0.5,
    };
    assert_eq!(
        reveal_transform(
            view,
            Rect {
                x: 100.0,
                y: 100.0,
                w: 200.0,
                h: 100.0
            },
            600.0,
            400.0
        ),
        view,
        "already visible"
    );
    let right = reveal_transform(
        view,
        Rect {
            x: 1200.0,
            y: 100.0,
            w: 200.0,
            h: 100.0,
        },
        600.0,
        400.0,
    );
    assert_eq!(
        right,
        Transform {
            x: 600.0 - 24.0 - 700.0,
            y: 0.0,
            scale: 0.5
        }
    );
    let above = reveal_transform(
        view,
        Rect {
            x: 100.0,
            y: -300.0,
            w: 200.0,
            h: 100.0,
        },
        600.0,
        400.0,
    );
    assert_eq!(
        above,
        Transform {
            x: 0.0,
            y: 24.0 + 150.0,
            scale: 0.5
        }
    );
    let large = reveal_transform(
        Transform {
            x: 0.0,
            y: 0.0,
            scale: 2.0,
        },
        Rect {
            x: 0.0,
            y: 0.0,
            w: 900.0,
            h: 900.0,
        },
        600.0,
        400.0,
    );
    assert_eq!(
        large,
        Transform {
            x: 24.0,
            y: 24.0,
            scale: 2.0
        },
        "the top left of a node that does not fit"
    );
}

#[test]
fn computes_fit_transform_and_zoom_at_point_clamped_to_range() {
    let mut positions = Positions::default();
    positions.insert(
        "a",
        Rect {
            x: 100.0,
            y: 50.0,
            w: 200.0,
            h: 100.0,
        },
    );
    positions.insert(
        "b",
        Rect {
            x: 500.0,
            y: 250.0,
            w: 200.0,
            h: 100.0,
        },
    );
    let bounds = compute_bounds(&positions);
    let fit = compute_fit_transform(&bounds, 1000.0, 600.0);
    assert!(fit.scale > 0.25 && fit.scale <= 1.0);
    let center_screen_x = fit.x + (bounds.x + bounds.w / 2.0) * fit.scale;
    let center_screen_y = fit.y + (bounds.y + bounds.h / 2.0) * fit.scale;
    assert!((center_screen_x - 500.0).abs() < 1.0);
    assert!((center_screen_y - 300.0).abs() < 1.0);

    let z_in = zoom_at_point(
        Transform {
            x: 0.0,
            y: 0.0,
            scale: 1.0,
        },
        5.0,
        Point { x: 400.0, y: 300.0 },
    );
    assert_eq!(z_in.scale, 2.0);
    let z_out = zoom_at_point(
        Transform {
            x: 0.0,
            y: 0.0,
            scale: 1.0,
        },
        0.05,
        Point { x: 400.0, y: 300.0 },
    );
    assert_eq!(z_out.scale, 0.25);

    let start = Transform {
        x: 120.0,
        y: 80.0,
        scale: 1.0,
    };
    let world_x = (300.0 - start.x) / start.scale;
    let world_y = (200.0 - start.y) / start.scale;
    let zoomed = zoom_at_point(start, 1.5, Point { x: 300.0, y: 200.0 });
    let next_world_x = (300.0 - zoomed.x) / zoomed.scale;
    let next_world_y = (200.0 - zoomed.y) / zoomed.scale;
    assert!((next_world_x - world_x).abs() < 0.001);
    assert!((next_world_y - world_y).abs() < 0.001);
}

#[test]
fn detects_segment_rect_intersection_and_builds_rounded_paths() {
    let rect = Rect {
        x: 100.0,
        y: 100.0,
        w: 100.0,
        h: 100.0,
    };
    assert!(segment_intersects_rect(
        Point { x: 0.0, y: 150.0 },
        Point { x: 300.0, y: 150.0 },
        rect,
        1.0
    ));
    assert!(!segment_intersects_rect(
        Point { x: 0.0, y: 50.0 },
        Point { x: 300.0, y: 50.0 },
        rect,
        1.0
    ));
    let edge = Edge {
        parent_id: "p".to_string(),
        child_id: "c".to_string(),
        points: vec![
            Point { x: 0.0, y: 0.0 },
            Point { x: 100.0, y: 0.0 },
            Point { x: 100.0, y: 100.0 },
        ],
        running: false,
        kind: EdgeKind::Branch,
    };
    let d = edge.svg_path();
    assert!(d.contains("Q 100 0"), "d={d}");
}

#[test]
fn rounded_segments_drops_points_and_handles_small_radii() {
    let points = vec![
        Point { x: 0.0, y: 0.0 },
        Point { x: 100.0, y: 0.0 },
        Point { x: 100.0, y: 100.0 },
    ];
    let segments = rounded_segments(&points, 8.0);
    assert_eq!(
        segments,
        vec![
            PathSegment::Line {
                from: Point { x: 0.0, y: 0.0 },
                to: Point { x: 92.0, y: 0.0 },
            },
            PathSegment::Corner {
                from: Point { x: 92.0, y: 0.0 },
                control: Point { x: 100.0, y: 0.0 },
                to: Point { x: 100.0, y: 8.0 },
            },
            PathSegment::Line {
                from: Point { x: 100.0, y: 8.0 },
                to: Point { x: 100.0, y: 100.0 },
            },
        ]
    );
    let sharp = rounded_segments(&points, 0.1);
    assert_eq!(
        sharp,
        vec![
            PathSegment::Line {
                from: Point { x: 0.0, y: 0.0 },
                to: Point { x: 100.0, y: 0.0 },
            },
            PathSegment::Line {
                from: Point { x: 100.0, y: 0.0 },
                to: Point { x: 100.0, y: 100.0 },
            },
        ]
    );

    let messy = vec![
        Point { x: 0.0, y: 0.0 },
        Point { x: 0.05, y: 0.05 },
        Point { x: 50.0, y: 0.0 },
        Point { x: 100.0, y: 0.0 },
        Point { x: 100.0, y: 100.0 },
    ];
    let cleaned = rounded_segments(&messy, 0.1);
    assert_eq!(
        cleaned,
        vec![
            PathSegment::Line {
                from: Point { x: 0.0, y: 0.0 },
                to: Point { x: 100.0, y: 0.0 },
            },
            PathSegment::Line {
                from: Point { x: 100.0, y: 0.0 },
                to: Point { x: 100.0, y: 100.0 },
            },
        ]
    );
    assert!(rounded_segments(&[], 8.0).is_empty());
    assert!(rounded_segments(&[Point { x: 1.0, y: 2.0 }], 8.0).is_empty());
    assert!(
        rounded_segments(
            &[Point {
                x: f64::NAN,
                y: 0.0
            }],
            8.0
        )
        .is_empty()
    );
}

#[test]
fn arrow_points_and_svg_arrow_match_javascript() {
    assert!(arrow_points(&[]).is_none());
    assert!(arrow_points(&[Point { x: 1.0, y: 2.0 }]).is_none());
    let points = vec![Point { x: 0.0, y: 0.0 }, Point { x: 10.0, y: 0.0 }];
    assert_eq!(
        arrow_points(&points),
        Some([
            Point { x: 4.0, y: 4.0 },
            Point { x: 10.0, y: 0.0 },
            Point { x: 4.0, y: -4.0 },
        ])
    );
    let edge = Edge {
        parent_id: "p".to_string(),
        child_id: "c".to_string(),
        points,
        running: false,
        kind: EdgeKind::Branch,
    };
    assert_eq!(edge.svg_arrow(), "M 4 4 L 10 0 L 4 -4");
    assert!(
        Edge {
            parent_id: "p".to_string(),
            child_id: "c".to_string(),
            points: vec![Point { x: 0.0, y: 0.0 }],
            running: false,
            kind: EdgeKind::Branch,
        }
        .svg_arrow()
        .is_empty()
    );
}

#[test]
fn svg_numbers_round_like_javascript_and_never_print_negative_zero() {
    let edge = Edge {
        parent_id: "p".to_string(),
        child_id: "c".to_string(),
        points: vec![Point { x: -0.04, y: -0.04 }, Point { x: -1.25, y: -0.04 }],
        running: false,
        kind: EdgeKind::Branch,
    };
    assert_eq!(edge.svg_path(), "M 0 0 L -1.2 0");
    let single = Edge {
        parent_id: "p".to_string(),
        child_id: "c".to_string(),
        points: vec![Point {
            x: -0.04,
            y: 100.04,
        }],
        running: false,
        kind: EdgeKind::Branch,
    };
    assert_eq!(single.svg_path(), "M 0 100");

    let all_invalid = Edge {
        parent_id: "p".to_string(),
        child_id: "c".to_string(),
        points: vec![
            Point {
                x: f64::NAN,
                y: 0.0,
            },
            Point {
                x: f64::INFINITY,
                y: 1.0,
            },
        ],
        running: false,
        kind: EdgeKind::Branch,
    };
    assert_eq!(all_invalid.svg_path(), "");
}

fn positions_of(rects: &[Rect]) -> Positions {
    let mut positions = Positions::default();
    for (index, rect) in rects.iter().enumerate() {
        positions.insert(format!("n{index}"), *rect);
    }
    positions
}

fn guide(
    orientation: GuideOrientation,
    pos: f64,
    kind: GuideKind,
    start: f64,
    end: f64,
    marks: Vec<f64>,
) -> Guide {
    Guide {
        orientation,
        pos,
        kind,
        start,
        end,
        marks,
    }
}

fn alignment(x: f64, y: f64, snapped_x: bool, snapped_y: bool, guides: Vec<Guide>) -> Alignment {
    Alignment {
        x,
        y,
        snapped_x,
        snapped_y,
        guides,
    }
}

#[test]
fn alignment_snaps_left_right_and_center_edges_along_x() {
    let other = Rect {
        x: 100.0,
        y: 100.0,
        w: 100.0,
        h: 100.0,
    };
    let positions = positions_of(&[other]);

    let left = compute_alignment_guides(
        "moving",
        Rect {
            x: 104.0,
            y: 300.0,
            w: 60.0,
            h: 100.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(
        left,
        alignment(
            100.0,
            300.0,
            true,
            false,
            vec![guide(
                GuideOrientation::X,
                100.0,
                GuideKind::Edge,
                84.0,
                416.0,
                vec![350.0, 150.0]
            )]
        )
    );

    let center = compute_alignment_guides(
        "moving",
        Rect {
            x: 112.0,
            y: 300.0,
            w: 80.0,
            h: 100.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(
        center.x, 110.0,
        "centre aligns with the other node's centre"
    );
    assert!(center.snapped_x);
    assert_eq!(center.y, 300.0);
    assert_eq!(center.guides.len(), 1);
    assert_eq!(center.guides[0].orientation, GuideOrientation::X);
    assert_eq!(center.guides[0].pos, 150.0);
    assert_eq!(center.guides[0].kind, GuideKind::Center);

    let right_right = compute_alignment_guides(
        "moving",
        Rect {
            x: 136.0,
            y: 300.0,
            w: 60.0,
            h: 100.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(right_right.x, 140.0);
    assert!(right_right.snapped_x);
    assert_eq!(right_right.guides[0].pos, 200.0);

    let left_to_right = compute_alignment_guides(
        "moving",
        Rect {
            x: 204.0,
            y: 300.0,
            w: 60.0,
            h: 100.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(left_to_right.x, 200.0);
    assert!(left_to_right.snapped_x);
    assert_eq!(left_to_right.guides[0].pos, 200.0);

    let right_to_left = compute_alignment_guides(
        "moving",
        Rect {
            x: 36.0,
            y: 300.0,
            w: 60.0,
            h: 100.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(right_to_left.x, 40.0);
    assert!(right_to_left.snapped_x);
    assert_eq!(right_to_left.guides[0].pos, 100.0);
}

#[test]
fn alignment_snaps_top_middle_and_bottom_edges_along_y() {
    let other_y = Rect {
        x: 500.0,
        y: 100.0,
        w: 100.0,
        h: 100.0,
    };
    let positions = positions_of(&[other_y]);

    let top = compute_alignment_guides(
        "moving",
        Rect {
            x: 1000.0,
            y: 104.0,
            w: 100.0,
            h: 60.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(top.y, 100.0);
    assert_eq!(top.x, 1000.0);
    assert!(top.snapped_y);
    assert!(!top.snapped_x);
    assert_eq!(top.guides.len(), 1);
    assert_eq!(
        top.guides[0],
        guide(
            GuideOrientation::Y,
            100.0,
            GuideKind::Edge,
            484.0,
            1116.0,
            vec![1050.0, 550.0]
        )
    );

    let middle = compute_alignment_guides(
        "moving",
        Rect {
            x: 1000.0,
            y: 120.0,
            w: 100.0,
            h: 60.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(middle.y, 120.0);
    assert!(middle.snapped_y);
    assert_eq!(middle.guides[0].pos, 150.0);
    assert_eq!(middle.guides[0].kind, GuideKind::Center);

    let bottom = compute_alignment_guides(
        "moving",
        Rect {
            x: 1000.0,
            y: 136.0,
            w: 100.0,
            h: 60.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(bottom.y, 140.0);
    assert!(bottom.snapped_y);
    assert_eq!(bottom.guides[0].pos, 200.0);

    let top_to_bottom = compute_alignment_guides(
        "moving",
        Rect {
            x: 1000.0,
            y: 204.0,
            w: 100.0,
            h: 60.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(top_to_bottom.y, 200.0);
    assert!(top_to_bottom.snapped_y);
    assert_eq!(top_to_bottom.guides[0].pos, 200.0);

    let bottom_to_top = compute_alignment_guides(
        "moving",
        Rect {
            x: 1000.0,
            y: 36.0,
            w: 100.0,
            h: 60.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(bottom_to_top.y, 40.0);
    assert!(bottom_to_top.snapped_y);
    assert_eq!(bottom_to_top.guides[0].pos, 100.0);
}

#[test]
fn alignment_without_snap_far_or_tight_threshold() {
    let other = Rect {
        x: 100.0,
        y: 100.0,
        w: 100.0,
        h: 100.0,
    };
    let positions = positions_of(&[other]);
    let no_snap = compute_alignment_guides(
        "moving",
        Rect {
            x: 104.0,
            y: 300.0,
            w: 60.0,
            h: 100.0,
        },
        &positions,
        6.0,
        false,
    );
    assert_eq!(no_snap.x, 104.0);
    assert_eq!(no_snap.y, 300.0);
    assert!(!no_snap.snapped_x);
    assert!(!no_snap.snapped_y);
    assert_eq!(no_snap.guides.len(), 1);
    assert_eq!(no_snap.guides[0].orientation, GuideOrientation::X);
    assert_eq!(no_snap.guides[0].pos, 100.0);
    assert_eq!(no_snap.guides[0].kind, GuideKind::Edge);

    let far = compute_alignment_guides(
        "moving",
        Rect {
            x: 110.0,
            y: 300.0,
            w: 60.0,
            h: 100.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(far, alignment(110.0, 300.0, false, false, Vec::new()));

    let tight = compute_alignment_guides(
        "moving",
        Rect {
            x: 104.0,
            y: 300.0,
            w: 60.0,
            h: 100.0,
        },
        &positions,
        3.0,
        true,
    );
    assert_eq!(tight, alignment(104.0, 300.0, false, false, Vec::new()));
}

#[test]
fn alignment_merges_span_and_marks_of_several_nodes_on_the_same_guide() {
    let top = Rect {
        x: 100.0,
        y: 100.0,
        w: 100.0,
        h: 100.0,
    };
    let bottom = Rect {
        x: 100.0,
        y: 400.0,
        w: 100.0,
        h: 100.0,
    };
    let result = compute_alignment_guides(
        "moving",
        Rect {
            x: 104.0,
            y: 250.0,
            w: 60.0,
            h: 100.0,
        },
        &positions_of(&[top, bottom]),
        6.0,
        true,
    );
    assert_eq!(
        result,
        alignment(
            100.0,
            250.0,
            true,
            false,
            vec![guide(
                GuideOrientation::X,
                100.0,
                GuideKind::Edge,
                84.0,
                516.0,
                vec![300.0, 150.0, 450.0]
            )]
        )
    );
}

#[test]
fn alignment_ignores_the_moving_node_itself() {
    let mut positions = Positions::default();
    positions.insert(
        "moving",
        Rect {
            x: 100.0,
            y: 100.0,
            w: 100.0,
            h: 100.0,
        },
    );
    positions.insert(
        "far",
        Rect {
            x: 1000.0,
            y: 1000.0,
            w: 100.0,
            h: 100.0,
        },
    );
    let result = compute_alignment_guides(
        "moving",
        Rect {
            x: 100.0,
            y: 100.0,
            w: 100.0,
            h: 100.0,
        },
        &positions,
        6.0,
        true,
    );
    assert_eq!(result, alignment(100.0, 100.0, false, false, Vec::new()));

    let other = Rect {
        x: 100.0,
        y: 100.0,
        w: 100.0,
        h: 100.0,
    };
    let mut plain = Positions::default();
    plain.insert("target", other);
    plain.insert("moving", other);
    let snapped = compute_alignment_guides(
        "moving",
        Rect {
            x: 104.0,
            y: 300.0,
            w: 60.0,
            h: 100.0,
        },
        &plain,
        6.0,
        true,
    );
    assert_eq!(snapped.x, 100.0);
    assert!(snapped.snapped_x);
    assert_eq!(snapped.guides[0].pos, 100.0);
}

#[test]
fn alignment_handles_malformed_inputs_and_threshold_fallback() {
    let other = Rect {
        x: 100.0,
        y: 100.0,
        w: 100.0,
        h: 100.0,
    };
    let positions = positions_of(&[other]);
    assert_eq!(
        compute_alignment_guides(
            "moving",
            Rect {
                x: f64::NAN,
                y: 5.0,
                w: 10.0,
                h: 10.0
            },
            &positions,
            6.0,
            true,
        ),
        alignment(0.0, 5.0, false, false, Vec::new())
    );
    assert_eq!(
        compute_alignment_guides(
            "moving",
            Rect {
                x: 50.0,
                y: 60.0,
                w: 10.0,
                h: 10.0
            },
            &Positions::default(),
            6.0,
            true,
        ),
        alignment(50.0, 60.0, false, false, Vec::new())
    );
    assert_eq!(
        compute_alignment_guides(
            "moving",
            Rect {
                x: 50.0,
                y: 60.0,
                w: f64::NAN,
                h: f64::NAN
            },
            &positions,
            6.0,
            true,
        ),
        alignment(50.0, 60.0, false, false, Vec::new())
    );

    let mut bad_positions = Positions::default();
    bad_positions.insert(
        "nan",
        Rect {
            x: f64::NAN,
            y: 0.0,
            w: 10.0,
            h: 10.0,
        },
    );
    bad_positions.insert(
        "partial",
        Rect {
            x: 0.0,
            y: 0.0,
            w: f64::NAN,
            h: f64::NAN,
        },
    );
    bad_positions.insert(
        "infinite",
        Rect {
            x: f64::INFINITY,
            y: 0.0,
            w: 10.0,
            h: 10.0,
        },
    );
    bad_positions.insert(
        "moving",
        Rect {
            x: 0.0,
            y: 0.0,
            w: 10.0,
            h: 10.0,
        },
    );
    assert_eq!(
        compute_alignment_guides(
            "moving",
            Rect {
                x: 0.0,
                y: 0.0,
                w: 10.0,
                h: 10.0
            },
            &bad_positions,
            6.0,
            true,
        ),
        alignment(0.0, 0.0, false, false, Vec::new())
    );

    let left_draft = Rect {
        x: 104.0,
        y: 300.0,
        w: 60.0,
        h: 100.0,
    };
    let default_snap = compute_alignment_guides("moving", left_draft, &positions, 6.0, true);
    assert_eq!(default_snap.x, 100.0);
    assert!(default_snap.snapped_x);
    for threshold in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let fallback = compute_alignment_guides("moving", left_draft, &positions, threshold, true);
        assert_eq!(fallback.x, 100.0);
        assert!(fallback.snapped_x);
    }
    let zero_limit = compute_alignment_guides("moving", left_draft, &positions, -5.0, true);
    assert_eq!(zero_limit.x, 104.0);
    assert!(!zero_limit.snapped_x);
    assert!(zero_limit.guides.is_empty());
}

#[test]
fn deep_chain_of_5000_nodes_does_not_overflow_the_stack() {
    let count = 5000usize;
    let mut nodes = Vec::with_capacity(count);
    for index in 0..count {
        let parent_id = if index == 0 {
            None
        } else {
            Some(format!("n{}", index - 1))
        };
        nodes.push(LayoutNode {
            id: format!("n{index}"),
            parent_id,
            running: index % 2 == 0,
            links: vec![],
        });
    }
    let trees = vec![LayoutTree {
        root_id: "n0".to_string(),
        nodes,
    }];
    let laid = layout_simple(&trees);
    assert_eq!(laid.positions.len(), count);
    assert_eq!(laid.edges.len(), count - 1);
    let root = laid.positions.get("n0").expect("n0");
    let last = laid
        .positions
        .get(&format!("n{}", count - 1))
        .expect("last node");
    assert_eq!(root.x, 48.0);
    assert_eq!(root.y, 48.0);
    assert_eq!(last.x, 48.0);
    assert!(last.y > root.y);
    assert!(laid.bounds.h > NODE_H * (count as f64));
    assert_eq!(laid.edges[0].kind, EdgeKind::Branch);
    assert_eq!(laid.edges[0].svg_path(), "M 172 196 L 172 260");
}

#[test]
fn duplicate_node_ids_do_not_panic_or_loop() {
    let trees = vec![LayoutTree {
        root_id: "r".to_string(),
        nodes: vec![
            LayoutNode {
                id: "r".to_string(),
                parent_id: None,
                running: true,
                links: vec![],
            },
            LayoutNode {
                id: "a".to_string(),
                parent_id: Some("r".to_string()),
                running: false,
                links: vec![],
            },
            LayoutNode {
                id: "a".to_string(),
                parent_id: Some("r".to_string()),
                running: true,
                links: vec![],
            },
            LayoutNode {
                id: "b".to_string(),
                parent_id: Some("a".to_string()),
                running: true,
                links: vec![],
            },
        ],
    }];
    let laid = layout_simple(&trees);
    assert_eq!(laid.positions.len(), 3);
    for (_, rect) in laid.positions.iter() {
        assert_eq!(rect.x, PADDING, "each node has one place");
    }
    assert!(laid.positions.get("r").is_some());
    assert!(laid.positions.get("a").is_some());
    assert!(laid.positions.get("b").is_some());
    assert_eq!(laid.edges.len(), 3);
    for (_, rect) in laid.positions.iter() {
        assert!(rect.x.is_finite() && rect.y.is_finite());
    }
    for edge in &laid.edges {
        assert!(edge.svg_path().starts_with('M'));
        assert!(edge.svg_arrow().starts_with('M'));
    }
}

fn process_nodes(count: usize) -> Vec<LayoutNode> {
    (0..count)
        .map(|index| LayoutNode {
            id: format!("process:p{index:02}"),
            parent_id: None,
            running: false,
            links: vec![],
        })
        .collect()
}

fn lane_tree(count: usize, state: &str, _message: &str) -> LayoutLane {
    LayoutLane {
        key: "lane:processes".to_string(),
        state: state.to_string(),
        refreshing: state == "loading",
        nodes: process_nodes(count),
    }
}

#[test]
fn process_lane_constants_and_64_cards_wrap_into_16_rows() {
    assert_eq!(PROCESS_LANE_DEFAULT_WIDTH, 1088.0);
    assert_eq!(PROCESS_LANE_MAX_WIDTH, 1648.0);
    assert_eq!(PROCESS_LANE_STATE_W, 528.0);
    assert_eq!(PROCESS_LANE_STATE_H, 96.0);

    let nodes = process_nodes(64);
    let laid = layout_process_lane(
        &nodes,
        PADDING,
        PADDING,
        PROCESS_LANE_DEFAULT_WIDTH,
        None,
        None,
    );
    assert_eq!(laid.positions.len(), 64);
    assert_eq!(laid.row_count, 16);
    assert_eq!(laid.rows.len(), 16);
    for row in &laid.rows {
        assert_eq!(row.len(), 4);
    }
    assert_eq!(laid.bounds.w, PROCESS_LANE_DEFAULT_WIDTH);
    assert_eq!(
        laid.bounds.h,
        NODE_H * 16.0 + ROW_GAP * 15.0,
        "16 rows of 148px cards separated by 64px gaps"
    );
    assert_eq!(laid.bounds.x, PADDING);
    assert_eq!(laid.bounds.y, PADDING);
    assert_eq!(laid.bounds.max_x, PADDING + laid.bounds.w);
    assert_eq!(laid.bounds.max_y, PADDING + laid.bounds.h);
    for (index, node) in nodes.iter().enumerate() {
        let row = index / 4;
        let col = index % 4;
        let rect = laid.positions.get(&node.id).expect("process position");
        assert_eq!(rect.x, PADDING + col as f64 * (NODE_W + COL_GAP));
        assert_eq!(rect.y, PADDING + row as f64 * (NODE_H + ROW_GAP));
        assert_eq!(rect.w, NODE_W);
        assert_eq!(rect.h, NODE_H);
        assert!(rect.y + rect.h <= laid.bounds.max_y);
    }
}

#[test]
fn process_lane_max_width_caps_rows_at_six_cards_and_honors_narrow_viewports() {
    let nodes = process_nodes(64);
    let wide = layout_process_lane(&nodes, PADDING, PADDING, PROCESS_LANE_MAX_WIDTH, None, None);
    assert_eq!(wide.row_count, 11, "64 cards at 6 per row -> 11 rows");
    assert_eq!(wide.rows[0].len(), 6);
    assert_eq!(wide.rows[10].len(), 4);
    assert_eq!(wide.bounds.w, PROCESS_LANE_MAX_WIDTH);
    assert_eq!(wide.bounds.h, NODE_H * 11.0 + ROW_GAP * 10.0);

    let capped = compute_layout_with_lane(
        &[],
        Some(&lane_tree(64, "ready", "")),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        Some(Size {
            w: 5000.0,
            h: 1400.0,
        }),
    );
    let lane = capped.lanes.get(PROCESS_LANE).expect("process lane");
    assert_eq!(lane.w, PROCESS_LANE_MAX_WIDTH);
    assert_eq!(lane.rows, 11);
    assert_eq!(lane.count, 64);

    // 888 px fits three 248 px cards plus two 32 px gaps (808 px).
    let three = compute_layout_with_lane(
        &[],
        Some(&lane_tree(64, "ready", "")),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        Some(Size { w: 888.0, h: 600.0 }),
    );
    let lane = three.lanes.get(PROCESS_LANE).expect("process lane");
    assert_eq!(lane.w, NODE_W * 3.0 + COL_GAP * 2.0);
    assert_eq!(lane.rows, 22);
    assert_eq!(lane.x, PADDING);
    assert_eq!(lane.y, PADDING);
}

#[test]
fn process_lane_wraps_by_measured_card_size_and_skips_duplicates() {
    let nodes: Vec<LayoutNode> = ["m0", "m1", "m2", "m3", "m4"]
        .into_iter()
        .map(|id| LayoutNode {
            id: format!("process:{id}"),
            parent_id: None,
            running: false,
            links: vec![],
        })
        .collect();
    let mut sizes = HashMap::new();
    sizes.insert("process:m0".to_string(), Size { w: 300.0, h: 100.0 });
    sizes.insert("process:m1".to_string(), Size { w: 100.0, h: 80.0 });
    sizes.insert("process:m2".to_string(), Size { w: 100.0, h: 160.0 });
    sizes.insert("process:m3".to_string(), Size { w: 100.0, h: 80.0 });
    sizes.insert("process:m4".to_string(), Size { w: 100.0, h: 80.0 });
    let laid = layout_process_lane(&nodes, 10.0, 20.0, 464.0, None, Some(&sizes));
    assert_eq!(
        laid.rows,
        vec![
            vec!["process:m0".to_string(), "process:m1".to_string()],
            vec![
                "process:m2".to_string(),
                "process:m3".to_string(),
                "process:m4".to_string(),
            ],
        ]
    );
    assert_eq!(
        laid.positions.get("process:m0"),
        Some(Rect {
            x: 10.0,
            y: 20.0,
            w: 300.0,
            h: 100.0
        })
    );
    assert_eq!(
        laid.positions.get("process:m1"),
        Some(Rect {
            x: 10.0 + 300.0 + COL_GAP,
            y: 20.0,
            w: 100.0,
            h: 80.0
        })
    );
    assert_eq!(
        laid.positions.get("process:m2"),
        Some(Rect {
            x: 10.0,
            y: 20.0 + 100.0 + ROW_GAP,
            w: 100.0,
            h: 160.0
        })
    );
    assert_eq!(
        laid.positions.get("process:m3"),
        Some(Rect {
            x: 10.0 + 100.0 + COL_GAP,
            y: 20.0 + 100.0 + ROW_GAP,
            w: 100.0,
            h: 80.0
        })
    );
    assert_eq!(
        laid.positions.get("process:m4"),
        Some(Rect {
            x: 10.0 + (100.0 + COL_GAP) * 2.0,
            y: 20.0 + 100.0 + ROW_GAP,
            w: 100.0,
            h: 80.0,
        })
    );
    assert_eq!(laid.bounds.w, 432.0, "widest row is 300 + 32 + 100");
    assert_eq!(laid.bounds.h, 100.0 + ROW_GAP + 160.0);

    let malformed = vec![
        LayoutNode {
            id: String::new(),
            parent_id: None,
            running: false,
            links: vec![],
        },
        LayoutNode {
            id: "process:a".to_string(),
            parent_id: None,
            running: false,
            links: vec![],
        },
        LayoutNode {
            id: "process:a".to_string(),
            parent_id: None,
            running: false,
            links: vec![],
        },
    ];
    let deduped = layout_process_lane(
        &malformed,
        PADDING,
        PADDING,
        PROCESS_LANE_DEFAULT_WIDTH,
        None,
        None,
    );
    assert_eq!(deduped.rows, vec![vec!["process:a".to_string()]]);
}

#[test]
fn empty_process_lane_returns_state_card_dimensions() {
    let laid = layout_process_lane(
        &[],
        PADDING,
        PADDING,
        PROCESS_LANE_DEFAULT_WIDTH,
        None,
        None,
    );
    assert!(laid.positions.is_empty());
    assert!(laid.rows.is_empty());
    assert_eq!(laid.row_count, 0);
    assert_eq!(
        laid.bounds,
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
    let narrow = layout_process_lane(&[], 5.0, 6.0, 100.0, None, None);
    assert_eq!(narrow.bounds.x, 5.0);
    assert_eq!(narrow.bounds.y, 6.0);
    assert_eq!(narrow.bounds.w, 100.0);
    assert_eq!(narrow.bounds.h, PROCESS_LANE_STATE_H);
}

#[test]
fn process_lane_sits_below_sessions_without_changing_session_geometry_or_edges() {
    let session_tree = LayoutTree {
        root_id: "session:s1".to_string(),
        nodes: vec![
            LayoutNode {
                id: "session:s1".to_string(),
                parent_id: None,
                running: false,
                links: vec![],
            },
            LayoutNode {
                id: "call:a".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: false,
                links: vec![],
            },
            LayoutNode {
                id: "call:b".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: true,
                links: vec![],
            },
        ],
    };
    let trees = vec![session_tree];
    let baseline = compute_layout(&trees, &HashMap::new(), &HashMap::new(), &HashMap::new());
    let lane = lane_tree(64, "ready", "");
    let mixed = compute_layout_with_lane(
        &trees,
        Some(&lane),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        None,
    );
    for (id, rect) in baseline.positions.iter() {
        assert_eq!(mixed.positions.get(id), Some(rect), "session rect {id}");
    }
    assert_eq!(mixed.session_bounds, baseline.bounds);
    assert_eq!(mixed.anchors, baseline.anchors);
    assert_eq!(mixed.edges.len(), baseline.edges.len());
    for (index, (left, right)) in mixed.edges.iter().zip(baseline.edges.iter()).enumerate() {
        assert_eq!(left.parent_id, right.parent_id, "edge {index} parent");
        assert_eq!(left.child_id, right.child_id, "edge {index} child");
        assert_eq!(left.points, right.points, "edge {index} points");
        assert_eq!(left.kind, right.kind, "edge {index} kind");
        assert_eq!(left.svg_path(), right.svg_path(), "edge {index} path");
        assert!(!left.parent_id.starts_with("process:"));
        assert!(!left.child_id.starts_with("process:"));
    }
    let meta = mixed
        .lanes
        .get(PROCESS_LANE)
        .expect("process lane metadata");
    assert_eq!(meta.key, "lane:processes");
    assert_eq!(meta.lane, PROCESS_LANE);
    assert_eq!(meta.x, baseline.bounds.min_x);
    assert_eq!(meta.y, baseline.bounds.max_y + TREE_GAP);
    assert_eq!(meta.w, PROCESS_LANE_DEFAULT_WIDTH);
    assert_eq!(meta.rows, 16);
    assert_eq!(meta.count, 64);
    assert!(!meta.empty);
    assert_eq!(meta.state, "ready");
    let first = mixed.positions.get("process:p00").expect("first process");
    assert_eq!(first.x, meta.x);
    assert_eq!(first.y, meta.y);
    assert_eq!(mixed.bounds.max_y, meta.y + meta.h);
    assert_eq!(mixed.bounds.min_x, baseline.bounds.min_x);
    assert_eq!(mixed.bounds.min_y, baseline.bounds.min_y);
    let node_only_count = baseline.positions.len();
    assert_eq!(mixed.positions.len(), node_only_count + 64);
}

#[test]
fn process_lane_supports_process_only_and_empty_lane_metadata() {
    let laid = compute_layout_with_lane(
        &[],
        Some(&lane_tree(
            0,
            "unavailable",
            "AI process detection is unavailable right now.",
        )),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        None,
    );
    assert!(laid.positions.is_empty());
    assert_eq!(laid.bounds, Bounds::default());
    assert_eq!(laid.session_bounds, Bounds::default());
    assert_eq!(
        laid.lanes.get(PROCESS_LANE),
        Some(&LaneLayout {
            key: "lane:processes".to_string(),
            lane: PROCESS_LANE.to_string(),
            state: "unavailable".to_string(),
            refreshing: false,
            x: PADDING,
            y: PADDING,
            w: PROCESS_LANE_STATE_W,
            h: PROCESS_LANE_STATE_H,
            rows: 0,
            count: 0,
            empty: true,
        })
    );
    let process_only = compute_layout_with_lane(
        &[],
        Some(&lane_tree(2, "ready", "")),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        None,
    );
    let meta = process_only.lanes.get(PROCESS_LANE).expect("lane");
    assert_eq!(meta.x, PADDING);
    assert_eq!(meta.y, PADDING);
    assert_eq!(meta.rows, 1);
    assert_eq!(meta.count, 2);
    assert_eq!(
        process_only.positions.get("process:p00").map(|rect| rect.x),
        Some(PADDING)
    );
    assert!(process_only.edges.is_empty());
}

#[test]
fn manual_process_placement_stays_pinned_and_counts_toward_bounds() {
    let mut placed = HashMap::new();
    placed.insert("process:p02".to_string(), Point { x: 1200.0, y: 40.0 });
    let trees = vec![LayoutTree {
        root_id: "session:s1".to_string(),
        nodes: vec![LayoutNode {
            id: "session:s1".to_string(),
            parent_id: None,
            running: false,
            links: vec![],
        }],
    }];
    let baseline = compute_layout_with_lane(
        &trees,
        Some(&lane_tree(4, "ready", "")),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        None,
    );
    let laid = compute_layout_with_lane(
        &trees,
        Some(&lane_tree(4, "ready", "")),
        &placed,
        &HashMap::new(),
        &HashMap::new(),
        None,
    );
    assert_eq!(
        laid.positions.get("process:p02"),
        Some(Rect {
            x: 1200.0,
            y: 40.0,
            w: NODE_W,
            h: NODE_H
        })
    );
    assert_eq!(
        laid.positions.get("process:p00"),
        baseline.positions.get("process:p00")
    );
    assert_eq!(
        laid.positions.get("process:p03"),
        baseline.positions.get("process:p03")
    );
    let meta = laid.lanes.get(PROCESS_LANE).expect("lane");
    assert_eq!(meta.count, 4);
    assert_eq!(meta.rows, 1);
    assert_eq!(meta.w, NODE_W * 4.0 + COL_GAP * 3.0);
    assert!(laid.bounds.max_x >= 1200.0 + NODE_W);
    assert!(laid.bounds.min_y <= 40.0);
}

#[test]
fn fixture_process_lanes_match_javascript() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("layout fixture JSON");
    assert!(!fixture.process_lanes.is_empty());
    for (case_index, case) in fixture.process_lanes.iter().enumerate() {
        let placed: HashMap<String, Point> = case
            .placed
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let sizes: HashMap<String, Size> = case
            .sizes
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let actual = layout_process_lane(
            &case.nodes,
            case.options.x.unwrap_or(f64::NAN),
            case.options.y.unwrap_or(f64::NAN),
            case.options.max_width.unwrap_or(f64::NAN),
            Some(&placed),
            Some(&sizes),
        );
        assert_eq!(
            actual.rows, case.expected.rows,
            "process lane case {case_index}: rows"
        );
        assert_eq!(
            actual.row_count, case.expected.row_count,
            "process lane case {case_index}: rowCount"
        );
        assert_bounds_exact(case_index, &actual.bounds, &case.expected.bounds);
        let actual_positions: Vec<(&str, Rect)> = actual.positions.iter().collect();
        assert_eq!(
            actual_positions.len(),
            case.expected.positions.len(),
            "process lane case {case_index}: position count"
        );
        for (entry, expected) in actual_positions.iter().zip(case.expected.positions.iter()) {
            assert_eq!(
                entry.0, expected.id,
                "process lane case {case_index}: order"
            );
            assert_rect_exact(case_index, entry.0, entry.1, expected.value);
        }
    }
}

#[test]
fn fixture_process_layouts_match_javascript() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("layout fixture JSON");
    assert!(!fixture.process_layouts.is_empty());
    for (case_index, case) in fixture.process_layouts.iter().enumerate() {
        let placed: HashMap<String, Point> = case
            .placed
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let sizes: HashMap<String, Size> = case
            .sizes
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let anchors: HashMap<String, Anchor> = case
            .anchors
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let actual = compute_layout_with_lane(
            std::slice::from_ref(&case.tree),
            Some(&case.lane),
            &placed,
            &sizes,
            &anchors,
            case.view,
        );
        assert_bounds_exact(case_index, &actual.bounds, &case.expected.bounds);
        assert_bounds_exact(
            case_index,
            &actual.session_bounds,
            &case.expected.session_bounds,
        );
        assert_eq!(
            actual.lanes, case.expected.lanes,
            "process layout case {case_index}: lanes metadata"
        );
        let actual_positions: Vec<(&str, Rect)> = actual.positions.iter().collect();
        assert_eq!(
            actual_positions.len(),
            case.expected.positions.len(),
            "process layout case {case_index}: position count"
        );
        for (entry, expected) in actual_positions.iter().zip(case.expected.positions.iter()) {
            assert_eq!(
                entry.0, expected.id,
                "process layout case {case_index}: order"
            );
            assert_rect_exact(case_index, entry.0, entry.1, expected.value);
        }
        assert_eq!(
            actual.edges.len(),
            case.expected.edges.len(),
            "process layout case {case_index}: edge count"
        );
        for (edge_index, (edge, expected)) in actual
            .edges
            .iter()
            .zip(case.expected.edges.iter())
            .enumerate()
        {
            assert_eq!(edge.parent_id, expected.parent_id);
            assert_eq!(edge.child_id, expected.child_id);
            assert_eq!(
                edge.svg_path(),
                expected.d,
                "process layout case {case_index} edge {edge_index}"
            );
            assert_eq!(edge.svg_arrow(), expected.arrow);
            assert_eq!(edge.running, expected.running);
        }
        assert_eq!(
            actual.anchors.len(),
            case.expected.anchors.len(),
            "process layout case {case_index}: anchor count"
        );
        for entry in &case.expected.anchors {
            let field = format!("anchors[{}]", entry.id);
            assert_anchor_exact(
                case_index,
                &field,
                actual.anchors.get(&entry.id),
                &entry.value,
            );
        }
    }
}

#[test]
fn fit_min_scale_projects_the_whole_64_card_lane_on_800x600_while_manual_zoom_keeps_min_scale() {
    assert_eq!(FIT_MIN_SCALE, 0.04);
    assert_eq!(MIN_SCALE, 0.25);
    let nodes = process_nodes(64);
    let laid = layout_process_lane(
        &nodes,
        PADDING,
        PADDING,
        PROCESS_LANE_DEFAULT_WIDTH,
        None,
        None,
    );
    let bounds = laid.bounds;
    assert_eq!(bounds.w, PROCESS_LANE_DEFAULT_WIDTH);
    assert_eq!(bounds.h, NODE_H * 16.0 + ROW_GAP * 15.0);

    // Default computeFitTransform keeps its MIN_SCALE=.25 clamp.
    let default_fit = compute_fit_transform(&bounds, 800.0, 600.0);
    assert_eq!(default_fit.scale, MIN_SCALE);
    assert!(
        bounds.h * default_fit.scale > 600.0 - 96.0,
        "the old .25 clamp clips a 64-card lane on 800x600"
    );

    // Automatic fit passes minScale=FIT_MIN_SCALE so the whole projected lane fits.
    let fit = compute_fit_transform_with_min_scale(&bounds, 800.0, 600.0, FIT_MIN_SCALE);
    let expected_scale = (600.0 - 96.0) / bounds.h;
    assert!(approx_f64(fit.scale, expected_scale));
    assert!(fit.scale < MIN_SCALE && fit.scale > FIT_MIN_SCALE);
    let left = fit.x + bounds.min_x * fit.scale;
    let top = fit.y + bounds.min_y * fit.scale;
    let right = fit.x + bounds.max_x * fit.scale;
    let bottom = fit.y + bounds.max_y * fit.scale;
    assert!(approx_f64(top, 48.0), "top padding: {top}");
    assert!(approx_f64(bottom, 552.0), "bottom padding: {bottom}");
    assert!(
        left >= 48.0 && right <= 752.0,
        "horizontal fit: {left}..{right}"
    );
    assert!(approx_f64(right - left, bounds.w * fit.scale));
    assert!(approx_f64(bottom - top, bounds.h * fit.scale));

    // A narrow process-only canvas (704px lane width -> two cards per row -> 32 rows).
    let narrow = compute_layout_with_lane(
        &[],
        Some(&lane_tree(64, "ready", "")),
        &HashMap::new(),
        &HashMap::new(),
        &HashMap::new(),
        Some(Size { w: 704.0, h: 600.0 }),
    );
    let narrow_lane = narrow.lanes.get(PROCESS_LANE).expect("narrow lane");
    assert_eq!(narrow_lane.rows, 32);
    assert_eq!(narrow_lane.w, NODE_W * 2.0 + COL_GAP);
    let narrow_fit =
        compute_fit_transform_with_min_scale(&narrow.bounds, 800.0, 600.0, FIT_MIN_SCALE);
    let expected_narrow = (600.0 - 96.0) / narrow.bounds.h;
    assert!(approx_f64(narrow_fit.scale, expected_narrow));
    assert!(narrow_fit.scale < MIN_SCALE);
    let narrow_top = narrow_fit.y + narrow.bounds.min_y * narrow_fit.scale;
    let narrow_bottom = narrow_fit.y + narrow.bounds.max_y * narrow_fit.scale;
    assert!(approx_f64(narrow_top, 48.0));
    assert!(approx_f64(narrow_bottom, 552.0));

    // Manual zoom still clamps to MIN_SCALE=.25; the fit floor is not used by clampScale/zoomAtPoint.
    assert_eq!(clamp_scale(FIT_MIN_SCALE), MIN_SCALE);
    let zoomed = zoom_at_point(fit, 0.01, Point { x: 400.0, y: 300.0 });
    assert_eq!(zoomed.scale, MIN_SCALE);
    assert_eq!(
        zoom_at_point(fit, FIT_MIN_SCALE, Point { x: 400.0, y: 300.0 }).scale,
        MIN_SCALE
    );

    // minScale normalization matches layout.js: non-finite -> MIN_SCALE, lower bound >= .02,
    // upper bound never below the lower bound.
    let huge = Bounds {
        x: 0.0,
        y: 0.0,
        w: 100_000.0,
        h: 100_000.0,
        min_x: 0.0,
        min_y: 0.0,
        max_x: 100_000.0,
        max_y: 100_000.0,
    };
    assert_eq!(
        compute_fit_transform_with_min_scale(&huge, 800.0, 600.0, FIT_MIN_SCALE).scale,
        FIT_MIN_SCALE
    );
    assert_eq!(
        compute_fit_transform_with_min_scale(&huge, 800.0, 600.0, 0.001).scale,
        0.02
    );
    assert_eq!(
        compute_fit_transform_with_min_scale(&huge, 800.0, 600.0, f64::NAN).scale,
        MIN_SCALE
    );
    assert_eq!(
        compute_fit_transform_with_min_scale(&bounds, 800.0, 600.0, 5.0).scale,
        MAX_SCALE
    );
}

fn approx_f64(actual: f64, expected: f64) -> bool {
    (actual - expected).abs() <= 1e-9
}
