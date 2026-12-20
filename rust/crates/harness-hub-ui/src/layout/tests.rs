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
    rows: Vec<RowCase>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayoutCase {
    trees: Vec<LayoutTree>,
    placed: Vec<IdValue<Point>>,
    sizes: Vec<IdValue<Size>>,
    anchors: Vec<IdValue<f64>>,
    expected: ExpectedLayout,
}

#[derive(Debug, Deserialize)]
struct ExpectedLayout {
    positions: Vec<IdValue<Rect>>,
    edges: Vec<ExpectedEdge>,
    bounds: Bounds,
    anchors: Vec<IdValue<f64>>,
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
struct RowCase {
    count: usize,
    expected: Vec<usize>,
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
        let anchors: HashMap<String, f64> = case
            .anchors
            .iter()
            .map(|entry| (entry.id.clone(), entry.value))
            .collect();
        let actual = compute_layout(&case.trees, &placed, &sizes, &anchors);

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
            match actual.anchors.get(&entry.id) {
                Some(value) => assert_f64_exact("layout", case_index, &field, *value, entry.value),
                None => panic!(
                    "layout case {case_index}: {field}: missing (expected {})",
                    entry.value
                ),
            }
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
        let reveal = reveal_transform(case.transform, case.rect, case.view_w, case.view_h);
        assert_transform_close(case_index, "reveal", &reveal, &case.reveal);
        let zoom = zoom_at_point(case.transform, case.next_scale, case.point);
        assert_transform_close(case_index, "zoom", &zoom, &case.zoom);
    }
}

#[test]
fn fixture_rows_match() {
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("layout fixture");
    for (case_index, case) in fixture.rows.iter().enumerate() {
        let actual = split_rows(case.count);
        let expected = &case.expected;
        assert_eq!(
            &actual, expected,
            "row case {case_index}: rows for count {}: got {:?}, expected {:?}",
            case.count, actual, expected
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
            },
            LayoutNode {
                id: "call:a".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: false,
            },
            LayoutNode {
                id: "call:b".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: true,
            },
            LayoutNode {
                id: "call:c".to_string(),
                parent_id: Some("call:b".to_string()),
                running: true,
            },
        ],
    }]
}

fn layout_simple(trees: &[LayoutTree]) -> Layout {
    let placed: HashMap<String, Point> = HashMap::new();
    let sizes: HashMap<String, Size> = HashMap::new();
    let anchors: HashMap<String, f64> = HashMap::new();
    compute_layout(trees, &placed, &sizes, &anchors)
}

fn layout_with_anchors(trees: &[LayoutTree], anchors: &HashMap<String, f64>) -> Layout {
    let placed: HashMap<String, Point> = HashMap::new();
    let sizes: HashMap<String, Size> = HashMap::new();
    compute_layout(trees, &placed, &sizes, anchors)
}

fn wide_tree(count: usize, extra: Vec<LayoutNode>) -> LayoutTree {
    let mut nodes = Vec::with_capacity(count + extra.len() + 1);
    nodes.push(LayoutNode {
        id: "root".to_string(),
        parent_id: None,
        running: true,
    });
    for index in 0..count {
        nodes.push(LayoutNode {
            id: format!("h{index}"),
            parent_id: Some("root".to_string()),
            running: true,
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
            },
            LayoutNode {
                id: "call:only".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: true,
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
    let anchors: HashMap<String, f64> = HashMap::new();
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
            },
            LayoutNode {
                id: "call:side".to_string(),
                parent_id: Some("session:s1".to_string()),
                running: true,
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
    let edges = compute_edges(&trees, &positions);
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
    assert_eq!(split_rows(0), Vec::<usize>::new());
    assert_eq!(split_rows(6), vec![6]);
    assert_eq!(split_rows(7), vec![4, 3]);
    for count in [7usize, 8, 13, 30, 80] {
        let rows = split_rows(count);
        assert_eq!(rows.iter().sum::<usize>(), count);
        let (_, rest) = rows.split_last().expect("at least one row");
        assert!(rest.iter().all(|length| length % 2 == 0), "{count}");
        let extra = vec![
            LayoutNode {
                id: "n1".to_string(),
                parent_id: Some("h1".to_string()),
                running: true,
            },
            LayoutNode {
                id: "n2".to_string(),
                parent_id: Some("h1".to_string()),
                running: true,
            },
            LayoutNode {
                id: "n3".to_string(),
                parent_id: Some("h5".to_string()),
                running: true,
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
    let anchors: HashMap<String, f64> = HashMap::new();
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

#[test]
fn lays_out_multiple_trees_side_by_side_without_overlap() {
    let trees = vec![
        LayoutTree {
            root_id: "session:s1".to_string(),
            nodes: vec![LayoutNode {
                id: "session:s1".to_string(),
                parent_id: None,
                running: true,
            }],
        },
        LayoutTree {
            root_id: "session:s2".to_string(),
            nodes: vec![LayoutNode {
                id: "session:s2".to_string(),
                parent_id: None,
                running: false,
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
            },
            LayoutNode {
                id: "b".to_string(),
                parent_id: Some("a".to_string()),
                running: false,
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
            },
            LayoutNode {
                id: "a".to_string(),
                parent_id: Some("r".to_string()),
                running: false,
            },
            LayoutNode {
                id: "a".to_string(),
                parent_id: Some("r".to_string()),
                running: true,
            },
            LayoutNode {
                id: "b".to_string(),
                parent_id: Some("a".to_string()),
                running: true,
            },
        ],
    }];
    let laid = layout_simple(&trees);
    assert_eq!(laid.positions.len(), 3);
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
