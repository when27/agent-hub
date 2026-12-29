use super::super::tests::context;
use super::map::Map;
use super::model::*;
use super::{Loaded, Page, map, show_below};
use eframe::egui::{
    self, Event, Key, Modifiers, MouseWheelUnit, PointerButton, Pos2, RawInput, Rect, TouchPhase,
    UiBuilder, Vec2, pos2, vec2,
};
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../../../fixtures/indexes.json");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).unwrap()
}

fn close(actual: f64, expected: f64) -> bool {
    let size = actual.abs().max(expected.abs()).max(1e-12);
    (actual - expected).abs() <= 0.01 * size
}

fn assert_close(actual: f64, expected: f64, what: &str) {
    assert!(close(actual, expected), "{what}: {actual} != {expected}");
}

#[test]
fn the_indexes_rules_are_the_same_as_in_the_browser() {
    let fixture = fixture();
    let now = fixture["now"].as_f64().unwrap();
    let indexes = Indexes::parse(json!({
        "indexes": fixture["indexes"].clone(),
        "readAt": fixture["now"].clone(),
    }))
    .unwrap();
    for case in fixture["numbers"].as_array().unwrap() {
        assert_eq!(
            number_text(case["number"].as_u64().unwrap()),
            case["text"],
            "{case}"
        );
    }
    for case in fixture["sizes"].as_array().unwrap() {
        assert_eq!(
            disk_text(case["bytes"].as_u64().unwrap()),
            case["text"],
            "{case}"
        );
    }
    for case in fixture["opening"].as_array().unwrap() {
        assert_close(
            opening_turn(case["ms"].as_f64().unwrap()),
            case["turn"].as_f64().unwrap(),
            "opening",
        );
    }
    for case in fixture["lists"].as_array().unwrap() {
        let query = case["query"].as_str().unwrap();
        let folders = indexes.folders(query);
        assert_eq!(
            super::super::skills::tests::folders_json(&folders),
            case["folders"],
            "{query}"
        );
    }
    for case in fixture["overviews"].as_array().unwrap() {
        let data = Indexes::parse(json!({ "indexes": case["indexes"].clone() })).unwrap();
        let overview = data.overview(now);
        let expected = &case["overview"];
        assert_eq!(overview.lead, expected["lead"], "{case}");
        let rows = expected["rows"].as_array().unwrap();
        assert_eq!(overview.rows.len(), rows.len());
        for (row, wanted) in overview.rows.iter().zip(rows) {
            assert_eq!(row.key, wanted["key"]);
            assert_eq!(row.name, wanted["name"]);
            assert_eq!(row.count, wanted["count"]);
            assert_eq!(row.details, wanted["details"]);
            assert_close(
                f64::from(row.share),
                wanted["share"].as_f64().unwrap(),
                "share",
            );
        }
    }
    for (index, case) in fixture["indexes"]
        .as_array()
        .unwrap()
        .iter()
        .zip(fixture["facts"].as_array().unwrap())
    {
        let index: Index = serde_json::from_value(index.clone()).unwrap();
        assert_eq!(json!(index.facts(now)), case["facts"], "{case}");
        assert_eq!(index.notice(), case["notice"], "{case}");
        assert_eq!(index.no_map_text(), case["noMap"], "{case}");
    }
    let base_map = fixture["map"].clone();
    let map = IndexMap::parse(base_map.clone()).unwrap();
    assert_eq!(HINT, fixture["hint"]);
    for case in fixture["leads"].as_array().unwrap() {
        let mut value = base_map.clone();
        value["total"] = case["total"].clone();
        let other = IndexMap::parse(value).unwrap();
        assert_eq!(other.lead(), case["lead"], "{}", case["total"]);
    }
    for (piece, case) in fixture["pieces"].as_array().unwrap().iter().enumerate() {
        let PieceFacts { place, name, group } = map.piece_facts(piece);
        let facts = json!({ "place": place, "name": name, "group": group });
        assert_eq!(facts, case["facts"], "{piece}");
        assert_eq!(json!(map.closest_pieces(piece)), case["closest"], "{piece}");
        let middle = map.middle_of(piece);
        let wanted = case["middle"].as_array().unwrap();
        for (axis, wanted_axis) in middle.iter().zip(wanted) {
            assert_close(*axis, wanted_axis.as_f64().unwrap(), "middle");
        }
    }
    for case in fixture["views"].as_array().unwrap() {
        let view: View = serde_json::from_value(case["view"].clone()).unwrap();
        let width = case["width"].as_f64().unwrap() as f32;
        let height = case["height"].as_f64().unwrap() as f32;
        let points = project_points(&map.places, &view, width, height);
        let wanted_points = case["points"].as_array().unwrap();
        assert_eq!(points.len(), wanted_points.len());
        for (index, (point, wanted)) in points.iter().zip(wanted_points).enumerate() {
            assert_close(
                f64::from(*point),
                wanted.as_f64().unwrap(),
                &format!("point {index}"),
            );
        }
        let x = case["x"].as_f64().unwrap();
        let y = case["y"].as_f64().unwrap();
        let nearest = case["nearest"].as_array().unwrap();
        for (reach, expected) in [2.0, 6.0, 5000.0].into_iter().zip(nearest) {
            assert_eq!(
                i64::from(nearest_point(&points, x, y, reach)),
                expected.as_i64().unwrap()
            );
        }
    }
    let stack: Vec<f32> = serde_json::from_value(fixture["stack"].clone()).unwrap();
    assert_eq!(
        nearest_point(&stack, 10.0, 11.0, 4.0),
        fixture["stackNearest"].as_i64().unwrap() as i32
    );
}

#[test]
fn an_answer_with_a_broken_map_is_refused() {
    let base = fixture()["map"].clone();
    let wrong_cases = [
        json!({ "file": [0, 0, 0] }),
        json!({ "file": [0, 0, 0, 99] }),
        json!({ "files": [
            { "path": "src/cart.js", "group": 0 },
            { "path": "docs/a b.md", "group": 99 },
        ] }),
        json!({ "near": [99, 2, 2, 0, 1, 0, 0, 1] }),
        json!({ "places": [0, 0, 0, 1, 2] }),
    ];
    for change in wrong_cases {
        let mut value = base.clone();
        for (key, item) in change.as_object().unwrap() {
            value[key.as_str()] = item.clone();
        }
        assert!(IndexMap::parse(value).is_err(), "{change}");
    }
    let err = IndexMap::parse(json!({})).unwrap_err();
    assert_eq!(err, "Harness Hub sent a list that this window can't read.");
    assert!(Indexes::parse(json!({})).is_err());
}

#[test]
fn picking_prefers_the_front_and_views_stay_in_their_limits() {
    let points = [
        10.0_f32, 10.0, 1.0, 0.2, 10.0, 10.0, 1.0, 0.8, 10.0, 10.0, 0.0, 1.0, 10.0, 10.0, 1.0, 0.5,
    ];
    assert_eq!(nearest_point(&points, 10.0, 11.0, 4.0), 1);
    assert_eq!(nearest_point(&points, 10.0, 10.0, 0.0), 1);
    assert_eq!(nearest_point(&points, 0.0, 0.0, 1.0), -1);

    let view = start_view();
    assert_eq!(turn_view(view, 0.0, 1_000_000.0).tilt, 1.5);
    assert_eq!(turn_view(view, 0.0, -1_000_000.0).tilt, -1.5);
    assert_eq!(zoom_view(view, 1e9).zoom, 24.0);
    assert_eq!(zoom_view(view, 0.0).zoom, 0.5);
    let from = [1.0, 0.0, 0.0];
    let goal = [0.0, 2.0, 0.0];
    assert_eq!(glide_view(view, from, goal, 0.0).middle, from);
    assert_eq!(glide_view(view, from, goal, 1.0).middle, goal);
    assert_eq!(opening_turn(-10.0), 0.0);
    assert_close(opening_turn(OPENING_MS), std::f64::consts::TAU, "turn");
}

struct Trial {
    ctx: egui::Context,
    map: Map,
    data: IndexMap,
    revision: u64,
    time: f64,
    /// What screen readers hear, and where it is.
    spoken: Vec<(String, Rect)>,
}

const MAP_SIZE: Vec2 = vec2(800.0, 400.0);

impl Trial {
    /// The map of the fixture, after its first frame.
    fn new(is_reduced: bool) -> Self {
        let ctx = context(egui::Theme::Dark);
        super::super::motion::set_reduced(&ctx, is_reduced);
        let data = IndexMap::parse(fixture()["map"].clone()).unwrap();
        ctx.enable_accesskit();
        let (map, time) = (Map::default(), 0.0);
        let mut trial = Self {
            ctx,
            map,
            data,
            revision: 1,
            time,
            spoken: Vec::new(),
        };
        trial.frame(Vec::new());
        trial
    }

    fn frame(&mut self, events: Vec<Event>) {
        self.time += 0.1;
        let below = Rect::from_min_size(pos2(0.0, MAP_SIZE.y), vec2(MAP_SIZE.x, 300.0));
        let input = RawInput {
            screen_rect: Some(Rect::from_min_max(Pos2::ZERO, below.max)),
            time: Some(self.time),
            events,
            ..Default::default()
        };
        let output = self.ctx.run_ui(input, |ui| {
            let look = super::super::theme::Look::of(ui.ctx().theme());
            let rect = Rect::from_min_size(Pos2::ZERO, MAP_SIZE);
            self.map
                .show(ui, look, "shop", &self.data, self.revision, rect);
            ui.scope_builder(UiBuilder::new().max_rect(below), |ui| {
                show_below(ui, look, &self.data, &mut self.map);
            });
        });
        let update = output.platform_output.accesskit_update.as_ref();
        let nodes = update.expect("the tree for screen readers").nodes.iter();
        self.spoken = nodes
            .filter_map(|(_, node)| {
                let (label, at) = (node.label().or(node.value())?, node.bounds()?);
                let corners = [at.x0, at.y0, at.x1, at.y1].map(|value| value as f32);
                let [left, top, right, bottom] = corners;
                let place = Rect::from_min_max(pos2(left, top), pos2(right, bottom));
                Some((label.to_owned(), place))
            })
            .collect();
        output.drop_without_applying_deltas();
    }

    fn key(&mut self, key: Key) {
        for pressed in [true, false] {
            self.frame(vec![Event::Key {
                key,
                physical_key: None,
                pressed,
                repeat: false,
                modifiers: Modifiers::NONE,
            }]);
        }
    }

    fn button(&mut self, pos: Pos2, pressed: bool) {
        self.frame(vec![
            Event::PointerMoved(pos),
            Event::PointerButton {
                pos,
                button: PointerButton::Primary,
                pressed,
                modifiers: Modifiers::NONE,
            },
        ]);
    }

    fn click(&mut self, pos: Pos2) {
        self.button(pos, true);
        self.button(pos, false);
    }

    fn click_spoken(&mut self, label: &str) {
        let found = self.spoken.iter().find(|(spoken, _)| spoken == label);
        let (_, place) = found.unwrap_or_else(|| panic!("no {label:?} in {:?}", self.spoken));
        self.click(place.center());
        self.frame(Vec::new());
    }

    /// Where a piece is on the screen now.
    fn place_of(&self, piece: usize) -> Pos2 {
        let points = project_points(&self.data.places, &self.map.view, MAP_SIZE.x, MAP_SIZE.y);
        pos2(points[piece * 4], points[piece * 4 + 1])
    }
}

#[test]
fn a_click_brings_a_piece_to_the_middle_and_one_beside_all_clears_it() {
    let mut trial = Trial::new(true);
    trial.click(trial.place_of(1));
    assert_eq!(trial.map.chosen, Some(1));
    assert_eq!(trial.map.view.middle, trial.data.middle_of(1));
    trial.click(pos2(3.0, 397.0));
    assert_eq!(trial.map.chosen, None);
    assert_eq!(trial.map.view.middle, [0.0; 3]);
}

#[test]
fn a_drag_turns_the_map_and_chooses_nothing() {
    let mut trial = Trial::new(true);
    let from = trial.place_of(1);
    trial.button(from, true);
    trial.frame(vec![Event::PointerMoved(from + vec2(60.0, 0.0))]);
    trial.button(from + vec2(60.0, 0.0), false);
    assert_close(
        trial.map.view.turn,
        turn_view(start_view(), 60.0, 0.0).turn,
        "turn",
    );
    assert_eq!(trial.map.chosen, None);
}

#[test]
fn the_wheel_zooms_in_when_it_turns_away_from_you() {
    let mut trial = Trial::new(true);
    trial.frame(vec![Event::PointerMoved(pos2(300.0, 200.0))]);
    let wheel = |y| Event::MouseWheel {
        unit: MouseWheelUnit::Line,
        source: egui::MouseWheelSource::Wheel,
        delta: vec2(0.0, y),
        phase: TouchPhase::Move,
        modifiers: Modifiers::NONE,
    };
    let zoom_after = |trial: &mut Trial, y| {
        trial.frame(vec![wheel(y)]);
        for _ in 0..10 {
            trial.frame(Vec::new()); // egui spreads a step over some frames
        }
        trial.map.view.zoom
    };
    let near = zoom_after(&mut trial, 1.0);
    assert!(near > 1.0, "{near}");
    assert!(zoom_after(&mut trial, -1.0) < near);
}

#[test]
fn the_keys_move_the_map_and_escape_clears_the_choice_first() {
    let mut trial = Trial::new(true);
    trial.click(trial.place_of(1));
    let before = trial.map.view;
    trial.key(Key::ArrowRight);
    trial.key(Key::ArrowUp);
    trial.key(Key::Plus);
    let expected = zoom_view(turn_view(before, 24.0, -24.0), 1.25);
    assert_close(trial.map.view.turn, expected.turn, "turn");
    assert_close(trial.map.view.tilt, expected.tilt, "tilt");
    assert_close(trial.map.view.zoom, expected.zoom, "zoom");
    trial.key(Key::Enter);
    assert_eq!(trial.map.chosen, Some(1), "the one in the middle");
    trial.key(Key::Escape);
    assert_eq!(trial.map.chosen, None);
    trial.key(Key::Minus); // the map still has the keyboard
    assert_close(trial.map.view.zoom, 1.0, "zoom");
    trial.key(Key::Num0);
    assert_eq!(trial.map.view, start_view());
}

#[test]
fn the_map_turns_when_it_opens_until_somebody_touches_it() {
    let mut trial = Trial::new(false);
    for _ in 0..30 {
        trial.frame(Vec::new());
    }
    let turned = trial.map.view.turn;
    assert!(turned > start_view().turn + 0.1, "{turned}");
    trial.button(pos2(3.0, 397.0), true);
    let stopped = trial.map.view.turn;
    trial.button(pos2(3.0, 397.0), false);
    trial.frame(Vec::new());
    assert_eq!(trial.map.view.turn, stopped);

    let mut still = Trial::new(true);
    still.frame(Vec::new());
    assert_eq!(still.map.view, start_view());
}

/// The button that was clicked goes away, and the keyboard must not go with it.
#[test]
fn the_buttons_below_choose_and_give_the_map_the_keyboard() {
    let mut trial = Trial::new(true);
    trial.click(trial.place_of(1));
    trial.frame(Vec::new());
    let lead = trial.data.lead();
    for (button, chosen, spoken) in [
        (
            "src/cart.js:80-120 Cart.add",
            Some(2),
            "src/cart.js:80-120 Cart.add",
        ),
        ("Clear the choice", None, &lead),
    ] {
        trial
            .ctx
            .memory_mut(|memory| memory.surrender_focus(map::id()));
        trial.click_spoken(button);
        assert_eq!(trial.map.chosen, chosen);
        assert_eq!(trial.ctx.memory(|memory| memory.focused()), Some(map::id()));
        let is_heard = trial.spoken.iter().any(|(label, _)| label == spoken);
        assert!(is_heard, "{spoken:?} in {:?}", trial.spoken);
    }
}

#[test]
fn a_choice_ends_when_the_index_was_read_again() {
    let mut trial = Trial::new(true);
    trial.click(trial.place_of(1));
    trial.revision += 1;
    trial.frame(Vec::new());
    assert_eq!(trial.map.chosen, None);
}

/// The points on the screen still belong to the larger map when the button comes up.
#[test]
fn a_click_that_ends_on_a_smaller_map_chooses_nothing_that_is_gone() {
    let mut trial = Trial::new(true);
    let at = trial.place_of(1);
    trial.button(at, true);
    let mut smaller = fixture()["map"].clone();
    for (list, length) in [
        ("file", 1),
        ("first", 1),
        ("last", 1),
        ("name", 1),
        ("places", 3),
        ("near", 0),
    ] {
        smaller[list].as_array_mut().unwrap().truncate(length);
    }
    smaller["nearCount"] = json!(0);
    trial.data = IndexMap::parse(smaller).unwrap();
    trial.revision += 1;
    trial.map.pressed = Some(3);
    trial.button(at, false);
    assert_eq!(trial.map.chosen, None);
    assert_eq!(trial.map.pressed, None);
}

#[test]
fn a_map_is_asked_for_once_and_again_when_the_index_changed() {
    let indexes = fixture()["indexes"].clone();
    let list = Indexes::parse(json!({ "indexes": indexes, "readAt": 0 })).unwrap();
    let mut index = list
        .indexes
        .iter()
        .find(|index| index.has_map())
        .unwrap()
        .clone();
    let mut page = Page::default();
    let mut map = Loaded::<IndexMap>::default();
    assert!(page.must_ask(&index, 1, None));
    map.is_loading = true;
    index.size_bytes += 1;
    assert!(!page.must_ask(&index, 2, Some(&map)), "one is on its way");
    map.finish(IndexMap::parse(fixture()["map"].clone()));
    assert!(page.must_ask(&index, 2, Some(&map)), "that one was older");
    assert!(!page.must_ask(&index, 3, Some(&map)), "nothing changed");
    map.finish(Err("busy".to_owned()));
    assert!(!page.must_ask(&index, 3, Some(&map)), "not in every frame");
    assert!(
        page.must_ask(&index, 4, Some(&map)),
        "the list was read again"
    );
}
