use super::super::icon;
use super::super::tests::{click, context, key, made_up_state};
use super::super::theme::Look;
use super::filter::choices;
use super::*;
use crate::canvas::filter::FilterPill;
use crate::shell::app::OFFLINE_NOTE;
use crate::state::{CanvasStats, Node, NodeKind, NodeRole, NodeStatus, Tree};
use crate::test_support::{role_of, status_of};
use eframe::egui::{self, Event, Key, Pos2, RawInput, Rect, Shape, Ui, UiBuilder, vec2};
use hub_protocol::{PresetId, ShowMode};

const NOW: f64 = 1_800_000_000_000.0;
const SCREEN_HEIGHT: f32 = 400.0;

struct Painted {
    texts: Vec<(String, Rect)>,
    nodes: Vec<(egui::Role, String)>,
}

impl Painted {
    fn rects(&self, text: &str) -> Vec<Rect> {
        self.texts
            .iter()
            .filter(|(painted, rect)| painted == text && rect.is_positive())
            .map(|(_, rect)| *rect)
            .collect()
    }

    fn find(&self, text: &str) -> Rect {
        *self
            .rects(text)
            .first()
            .unwrap_or_else(|| panic!("{text:?} is not visibly painted"))
    }

    fn place(&self, text: &str) -> Pos2 {
        self.find(text).center()
    }

    fn shows(&self, text: &str) -> bool {
        !self.rects(text).is_empty()
    }

    fn visible(&self) -> Vec<(&str, Rect)> {
        self.texts
            .iter()
            .filter(|(_, rect)| rect.is_positive())
            .map(|(text, rect)| (text.as_str(), *rect))
            .collect()
    }
}

fn run_ui<R>(
    ctx: &egui::Context,
    width: f32,
    height: f32,
    events: Vec<Event>,
    mut add_contents: impl FnMut(&mut Ui) -> R,
) -> (R, Painted) {
    let screen = vec2(width.max(1.0), SCREEN_HEIGHT);
    let input = RawInput {
        screen_rect: Some(Rect::from_min_size(Pos2::ZERO, screen)),
        events,
        ..Default::default()
    };
    let bar = Rect::from_min_size(Pos2::ZERO, vec2(width.max(0.0), height));
    let mut result = None;
    let output = ctx.run_ui(input, |ui| {
        let mut child = ui.new_child(UiBuilder::new().id_salt("test_bar").max_rect(bar));
        result = Some(add_contents(&mut child));
    });
    let nodes: Vec<(egui::Role, String)> = output
        .platform_output
        .accesskit_update
        .as_ref()
        .map(|update| {
            update
                .nodes
                .iter()
                .filter_map(|(_, node)| {
                    Some((node.role(), node.label().or(node.value())?.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default();
    let texts = output
        .shapes
        .iter()
        .filter_map(|clipped| match &clipped.shape {
            Shape::Text(text) => {
                let rect = text.galley.rect.translate(text.pos.to_vec2());
                Some((
                    text.galley.job.text.clone(),
                    rect.intersect(clipped.clip_rect),
                ))
            }
            _ => None,
        })
        .collect();
    output.drop_without_applying_deltas();
    (
        result.expect("egui ran the ui closure"),
        Painted { texts, nodes },
    )
}

fn demo_trees() -> Vec<Tree> {
    made_up_state().canvas_trees(ShowMode::All, NOW)
}

#[derive(Clone, Copy)]
struct TopSpec {
    title: &'static str,
    is_canvas: bool,
    has_sidebar_button: bool,
    preset: Option<PresetId>,
    show: ShowMode,
    zoom_percent: i32,
    note: Option<&'static str>,
}

impl TopSpec {
    fn canvas() -> Self {
        Self {
            title: "Harness Hub",
            is_canvas: true,
            has_sidebar_button: false,
            preset: Some(PresetId::Medium),
            show: ShowMode::All,
            zoom_percent: 92,
            note: None,
        }
    }
}

fn render_top(
    ctx: &egui::Context,
    width: f32,
    window_width: f32,
    spec: TopSpec,
    events: Vec<Event>,
) -> (Option<Action>, Painted) {
    run_ui(ctx, width, TOP_HEIGHT, events, |ui| {
        let look = Look::of(ui.ctx().theme());
        TopBar {
            title: spec.title,
            is_canvas: spec.is_canvas,
            can_refresh: true,
            has_sidebar_button: spec.has_sidebar_button,
            preset: spec.preset,
            templates: None,
            show: spec.show,
            zoom_percent: spec.zoom_percent,
            note: spec.note,
            window_width,
        }
        .show(ui, look)
    })
}

fn render_filter(
    ctx: &egui::Context,
    width: f32,
    window_width: f32,
    trees: &[Tree],
    query: &mut String,
    chosen: FilterPill,
    events: Vec<Event>,
) -> (Option<Action>, Painted) {
    run_ui(ctx, width, FILTER_HEIGHT, events, |ui| {
        let look = Look::of(ui.ctx().theme());
        FilterBar {
            trees,
            query: &mut *query,
            chosen,
            focus_search: false,
            window_width,
        }
        .show(ui, look)
        .0
    })
}

const STATS: CanvasStats = CanvasStats {
    total: 5,
    running: 3,
    done: 1,
    failed: 1,
};

fn render_status(
    ctx: &egui::Context,
    width: f32,
    stats: CanvasStats,
    is_following: bool,
    events: Vec<Event>,
) -> (Option<Action>, Painted) {
    run_ui(ctx, width, STATUS_HEIGHT, events, |ui| {
        let look = Look::of(ui.ctx().theme());
        StatusBar {
            stats,
            is_following,
        }
        .show(ui, look)
    })
}

fn assert_inside_bar(painted: &Painted, width: f32, height: f32) {
    for (text, rect) in painted.visible() {
        assert!(
            rect.left() >= -0.01
                && rect.right() <= width + 0.01
                && rect.top() >= -0.01
                && rect.bottom() <= height + 0.01,
            "{text:?} at {rect:?} leaves the bar {width}x{height}"
        );
    }
}

fn assert_inside_with_padding(painted: &Painted, width: f32, height: f32, pad: f32) {
    assert_inside_bar(painted, width, height);
    for (text, rect) in painted.visible() {
        assert!(
            rect.left() >= pad - 0.01 && rect.right() <= width - pad + 0.01,
            "{text:?} at {rect:?} enters the padding of a bar {width} wide with pad {pad}"
        );
    }
}

#[test]
fn top_bar_texts_never_overlap_and_the_preset_changes_at_every_width() {
    let ctx = context(egui::Theme::Dark);
    let spec = TopSpec {
        title: "Harness Hub: a long page title that has to be cut with an ellipsis",
        note: Some("Lost the connection to the hub. Trying to reach it again."),
        ..TopSpec::canvas()
    };
    let window_width = 1200.0;
    for width in (256..=1400).step_by(4) {
        let w = width as f32;
        let (_, texts) = render_top(&ctx, w, window_width, spec, vec![]);
        let visible = texts.visible();
        for (index, (one, a)) in visible.iter().enumerate() {
            for (other, b) in &visible[index + 1..] {
                let overlap = a.intersect(*b);
                assert!(
                    !overlap.is_positive(),
                    "{one:?} at {a:?} overlaps {other:?} at {b:?} at width {w}"
                );
            }
        }
        let pad = if w < 620.0 { 10.0 } else { 14.0 };
        assert_inside_with_padding(&texts, w, TOP_HEIGHT, pad);
        assert!(texts.shows("Medium"), "the preset is shown at width {w}");
        if texts.shows("Low") && texts.shows("High") {
            let (action, _) = render_top(&ctx, w, window_width, spec, click(texts.place("Low")));
            assert_eq!(
                action,
                Some(Action::Preset(Some(PresetId::Low))),
                "preset switch at width {w}"
            );
        } else {
            let (action, _) = render_top(&ctx, w, window_width, spec, click(texts.place("Medium")));
            assert_eq!(action, None, "opening the preset list at width {w}");
            let (_, open) = render_top(&ctx, w, window_width, spec, vec![]);
            assert!(
                open.shows("Low"),
                "the preset list shows its choices at width {w}"
            );
            let (action, _) = render_top(&ctx, w, window_width, spec, click(open.place("Low")));
            assert_eq!(
                action,
                Some(Action::Preset(Some(PresetId::Low))),
                "choosing from the preset list at width {w}"
            );
        }
    }
}

#[test]
fn top_bar_words_disappear_at_the_limits() {
    let ctx = context(egui::Theme::Dark);
    let spec = TopSpec::canvas();

    let (_, wide) = render_top(&ctx, 1060.0, 1200.0, spec, vec![]);
    assert!(wide.shows("Clear finished"));
    assert!(wide.shows("Arrange"));
    assert!(wide.shows("Fit"));
    let (_, narrow) = render_top(&ctx, 1059.0, 1200.0, spec, vec![]);
    assert!(!narrow.shows("Clear finished"));
    assert!(!narrow.shows("Arrange"));
    assert!(!narrow.shows("Fit"));
    assert!(narrow.shows(icon::CLEAR.glyph));
    assert!(narrow.shows(icon::ARRANGE.glyph));
    assert!(narrow.shows(icon::FIT.glyph));

    let (_, preset_switch) = render_top(&ctx, 860.0, 960.0, spec, vec![]);
    assert!(preset_switch.shows("Low") && preset_switch.shows("High"));
    let (_, preset_list) = render_top(&ctx, 859.0, 960.0, spec, vec![]);
    assert!(preset_list.shows("Medium"));
    assert!(!preset_list.shows("Low") && !preset_list.shows("High"));
    let (_, preset_window) = render_top(&ctx, 860.0, 959.0, spec, vec![]);
    assert!(preset_window.shows("Medium"));
    assert!(!preset_window.shows("Low") && !preset_window.shows("High"));

    let mut page = spec;
    page.is_canvas = false;
    let (_, page_switch) = render_top(&ctx, 560.0, 960.0, page, vec![]);
    assert!(page_switch.shows("Low") && page_switch.shows("High"));
    let (_, page_window) = render_top(&ctx, 560.0, 959.0, page, vec![]);
    assert!(!page_window.shows("Low"));

    let (_, show_switch) = render_top(&ctx, 720.0, 1200.0, spec, vec![]);
    assert!(show_switch.shows("Current task") && show_switch.shows("Running"));
    let (_, show_list) = render_top(&ctx, 719.0, 1200.0, spec, vec![]);
    assert!(!show_list.shows("Current task"));
    assert!(!show_list.shows("Running"));
    assert!(show_list.shows("All"));

    let (_, title_on) = render_top(&ctx, 620.0, 1200.0, spec, vec![]);
    assert!(title_on.shows("Harness Hub"));
    let (_, title_off) = render_top(&ctx, 619.0, 1200.0, spec, vec![]);
    assert!(!title_off.shows("Harness Hub"));
    let (_, page_small) = render_top(&ctx, 256.0, 480.0, page, vec![]);
    assert!(page_small.shows("Harness Hub"));

    let (_, zoom_on) = render_top(&ctx, 540.0, 1200.0, spec, vec![]);
    assert!(zoom_on.shows("92%"));
    let (_, zoom_off) = render_top(&ctx, 539.0, 1200.0, spec, vec![]);
    assert!(!zoom_off.shows("92%"));

    let (_, buttons_on) = render_top(&ctx, 400.0, 1200.0, spec, vec![]);
    assert!(buttons_on.shows(icon::CLEAR.glyph));
    let (_, buttons_off) = render_top(&ctx, 399.0, 1200.0, spec, vec![]);
    assert!(!buttons_off.shows(icon::CLEAR.glyph));

    let (_, no_sidebar) = render_top(&ctx, 900.0, 1200.0, spec, vec![]);
    assert!(!no_sidebar.shows(icon::SIDEBAR.glyph));
    let mut sidebar = spec;
    sidebar.has_sidebar_button = true;
    let (_, with_sidebar) = render_top(&ctx, 900.0, 1200.0, sidebar, vec![]);
    assert!(with_sidebar.shows(icon::SIDEBAR.glyph));
}

#[test]
fn hidden_sidebar_button_stays_visible_at_532_with_custom_chrome() {
    let ctx = context(egui::Theme::Dark);
    ctx.enable_accesskit();
    // A 532px window with 132px captions leaves a 400px top bar.
    let mut spec = TopSpec::canvas();
    spec.has_sidebar_button = true;
    let (_, texts) = render_top(&ctx, 400.0, 532.0, spec, vec![]);
    assert!(
        texts.shows(icon::SIDEBAR.glyph),
        "Show sidebar was displaced: {:?}",
        texts.visible()
    );
    assert!(
        texts
            .nodes
            .iter()
            .any(|(role, label)| *role == egui::Role::Button && label == "Show sidebar"),
        "missing the accessible Show sidebar button: {:?}",
        texts.nodes
    );
    let (action, _) = render_top(
        &ctx,
        400.0,
        532.0,
        spec,
        click(texts.place(icon::SIDEBAR.glyph)),
    );
    assert_eq!(action, Some(Action::ShowSidebar));
}

#[test]
fn offline_warning_stays_visible_in_an_ultra_narrow_canvas_bar() {
    let ctx = context(egui::Theme::Dark);
    let mut spec = TopSpec::canvas();
    spec.note = Some(OFFLINE_NOTE);
    // A 480px window with the expanded sidebar and 132px captions leaves a 124px top bar.
    let (_, texts) = render_top(&ctx, 124.0, 480.0, spec, vec![]);
    let visible = texts.visible();
    for (index, (one, a)) in visible.iter().enumerate() {
        for (other, b) in &visible[index + 1..] {
            let overlap = a.intersect(*b);
            assert!(
                !overlap.is_positive(),
                "{one:?} at {a:?} overlaps {other:?} at {b:?}"
            );
        }
    }
    assert_inside_with_padding(&texts, 124.0, TOP_HEIGHT, 10.0);
    assert!(
        texts.shows("Medium"),
        "the preset is missing: {:?}",
        texts.visible()
    );
    assert!(
        texts.shows(icon::REFRESH.glyph),
        "the offline warning icon is missing: {:?}",
        texts.visible()
    );
}

#[test]
fn a_click_on_each_top_bar_button_returns_its_action() {
    let ctx = context(egui::Theme::Dark);
    let mut spec = TopSpec::canvas();
    spec.has_sidebar_button = true;
    let (_, texts) = render_top(&ctx, 1400.0, 1400.0, spec, vec![]);

    let (action, _) = render_top(
        &ctx,
        1400.0,
        1400.0,
        spec,
        click(texts.place(icon::SIDEBAR.glyph)),
    );
    assert_eq!(action, Some(Action::ShowSidebar));

    let (action, _) = render_top(
        &ctx,
        1400.0,
        1400.0,
        spec,
        click(texts.place("Clear finished")),
    );
    assert_eq!(action, Some(Action::ClearFinished));
    let (action, _) = render_top(&ctx, 1400.0, 1400.0, spec, click(texts.place("Arrange")));
    assert_eq!(action, Some(Action::Arrange));
    let (action, _) = render_top(&ctx, 1400.0, 1400.0, spec, click(texts.place("Fit")));
    assert_eq!(action, Some(Action::Fit));

    let (action, _) = render_top(&ctx, 1400.0, 1400.0, spec, click(texts.place("High")));
    assert_eq!(action, Some(Action::Preset(Some(PresetId::High))));
    let (action, _) = render_top(&ctx, 1400.0, 1400.0, spec, click(texts.place("Running")));
    assert_eq!(action, Some(Action::Show(ShowMode::Active)));

    let (action, _) = render_top(
        &ctx,
        1400.0,
        1400.0,
        spec,
        click(texts.place(icon::MINUS.glyph)),
    );
    assert_eq!(action, Some(Action::ZoomOut));
    let (action, _) = render_top(&ctx, 1400.0, 1400.0, spec, click(texts.place("92%")));
    assert_eq!(action, Some(Action::ResetZoom));
    let (action, _) = render_top(
        &ctx,
        1400.0,
        1400.0,
        spec,
        click(texts.place(icon::PLUS.glyph)),
    );
    assert_eq!(action, Some(Action::ZoomIn));
}

#[test]
fn the_note_keeps_the_icon_until_there_is_room_for_its_text() {
    let ctx = context(egui::Theme::Dark);
    let note = OFFLINE_NOTE;
    let mut spec = TopSpec::canvas();
    spec.note = Some(note);

    let (_, none) = render_top(&ctx, 256.0, 1200.0, spec, vec![]);
    assert!(
        !none.shows(icon::REFRESH.glyph),
        "no room for the note at all"
    );
    let (_, almost) = render_top(&ctx, 271.0, 1200.0, spec, vec![]);
    assert!(
        !almost.shows(icon::REFRESH.glyph),
        "the note is left out below 16 points of room"
    );
    let (_, icon) = render_top(&ctx, 272.0, 1200.0, spec, vec![]);
    assert!(icon.shows(icon::REFRESH.glyph), "the note keeps its icon");
    assert!(
        !icon.shows(note),
        "the word is left out with 16 points of room"
    );
    let (_, icon_only) = render_top(&ctx, 315.0, 1200.0, spec, vec![]);
    assert!(icon_only.shows(icon::REFRESH.glyph));
    assert!(
        !icon_only.shows(note),
        "the word is still left out below 60 points of room"
    );
    let (_, full) = render_top(&ctx, 316.0, 1200.0, spec, vec![]);
    assert!(full.shows(icon::REFRESH.glyph));
    assert!(
        full.shows(note),
        "the note has its word from 60 points of room"
    );
}

#[test]
fn only_the_offline_note_has_the_refresh_icon() {
    let ctx = context(egui::Theme::Dark);
    let mut spec = TopSpec::canvas();
    for (note, has_note_icon) in [("Copied.", false), (OFFLINE_NOTE, true)] {
        spec.note = Some(note);
        let (_, drawn) = render_top(&ctx, 600.0, 1200.0, spec, vec![]);
        assert!(drawn.shows(note));
        let count = drawn.rects(icon::REFRESH.glyph).len();
        let expected = 1 + usize::from(has_note_icon); // the page's refresh button, and the note's icon
        assert_eq!(count, expected, "{note}");
    }
}

#[test]
fn choices_lists_only_present_filters_in_order_and_keeps_the_chosen_one() {
    let trees = demo_trees();
    assert_eq!(
        choices(&trees, FilterPill::All),
        vec![
            (FilterPill::All, 6),
            (FilterPill::Reader, 1),
            (FilterPill::Planner, 1),
            (FilterPill::Implementor, 1),
            (FilterPill::TestWriter, 1),
            (FilterPill::Failed, 1),
        ]
    );
    assert_eq!(
        choices(&trees, FilterPill::Debloater),
        vec![
            (FilterPill::All, 6),
            (FilterPill::Reader, 1),
            (FilterPill::Planner, 1),
            (FilterPill::Implementor, 1),
            (FilterPill::TestWriter, 1),
            (FilterPill::Debloater, 0),
            (FilterPill::Failed, 1),
        ]
    );

    let mut extended = trees.clone();
    let base = extended
        .iter()
        .flat_map(|tree| &tree.nodes)
        .find(|node| node.role == NodeRole::Reader)
        .cloned()
        .expect("a reader in the demo data");
    let mut timeout = base.clone();
    timeout.id = "call:timeout".to_owned();
    timeout.role = NodeRole::Auditor;
    timeout.status = NodeStatus::Timeout;
    timeout.status_text = "timeout".to_owned();
    timeout.subtitle = "panel".to_owned();
    extended[0].nodes.push(timeout);
    assert_eq!(
        choices(&extended, FilterPill::Failed),
        vec![
            (FilterPill::All, 7),
            (FilterPill::Reader, 1),
            (FilterPill::Planner, 1),
            (FilterPill::Implementor, 1),
            (FilterPill::Auditor, 1),
            (FilterPill::TestWriter, 1),
            (FilterPill::Panel, 1),
            (FilterPill::Failed, 2),
        ]
    );

    let mut merger = base;
    merger.id = "call:merger".to_owned();
    merger.role = NodeRole::Merger;
    merger.status = NodeStatus::Done;
    merger.subtitle = String::new();
    extended[0].nodes.push(merger);
    assert_eq!(
        choices(&extended, FilterPill::All),
        vec![
            (FilterPill::All, 8),
            (FilterPill::Reader, 1),
            (FilterPill::Planner, 1),
            (FilterPill::Implementor, 1),
            (FilterPill::Auditor, 1),
            (FilterPill::TestWriter, 1),
            (FilterPill::Merger, 1),
            (FilterPill::Panel, 1),
            (FilterPill::Failed, 2),
        ]
    );
}

#[test]
fn filters_become_a_list_below_820_and_with_all_roles_at_900() {
    let ctx = context(egui::Theme::Dark);
    let trees = demo_trees();
    let mut query = String::new();

    let (_, wide) = render_filter(
        &ctx,
        900.0,
        820.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    assert!(
        wide.shows("Reader 1"),
        "the filters fit at 900 with a wide window"
    );
    assert!(wide.shows("Failed 1"));

    let (_, small_window) = render_filter(
        &ctx,
        900.0,
        819.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    assert!(
        !small_window.shows("Reader 1"),
        "a window below 820 uses the list"
    );
    assert!(small_window.shows("All 6"));
    let (action, _) = render_filter(
        &ctx,
        900.0,
        819.0,
        &trees,
        &mut query,
        FilterPill::All,
        click(small_window.place("All 6")),
    );
    assert_eq!(action, None);
    let (_, open) = render_filter(
        &ctx,
        900.0,
        819.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    assert!(open.shows("Reader 1"), "the list opens all filters");
    let (action, _) = render_filter(
        &ctx,
        900.0,
        819.0,
        &trees,
        &mut query,
        FilterPill::All,
        click(open.place("Reader 1")),
    );
    assert_eq!(action, Some(Action::Filter(FilterPill::Reader)));

    let mut all_roles = trees.clone();
    let base = all_roles
        .iter()
        .flat_map(|tree| &tree.nodes)
        .find(|node| node.role == NodeRole::Reader)
        .cloned()
        .expect("a reader in the demo data");
    for (index, role) in [NodeRole::Auditor, NodeRole::Merger, NodeRole::Debloater]
        .into_iter()
        .enumerate()
    {
        let mut node = base.clone();
        node.id = format!("call:extra{index}");
        node.role = role;
        node.status = NodeStatus::Done;
        node.subtitle = String::new();
        all_roles[0].nodes.push(node);
    }
    let (_, crowded) = render_filter(
        &ctx,
        900.0,
        900.0,
        &all_roles,
        &mut query,
        FilterPill::All,
        vec![],
    );
    assert!(
        !crowded.shows("Reader 1"),
        "with all roles the filters do not fit at 900, so the list is shown"
    );
    assert!(crowded.shows("All 9"));
    let (action, _) = render_filter(
        &ctx,
        900.0,
        900.0,
        &all_roles,
        &mut query,
        FilterPill::All,
        click(crowded.place("All 9")),
    );
    assert_eq!(action, None);
    let (_, open) = render_filter(
        &ctx,
        900.0,
        900.0,
        &all_roles,
        &mut query,
        FilterPill::All,
        vec![],
    );
    assert!(open.shows("Debloater 1"), "the list holds every role");
    let (action, _) = render_filter(
        &ctx,
        900.0,
        900.0,
        &all_roles,
        &mut query,
        FilterPill::All,
        click(open.place("Debloater 1")),
    );
    assert_eq!(action, Some(Action::Filter(FilterPill::Debloater)));
}

#[test]
fn a_click_on_each_filter_returns_the_right_action_and_arrows_go_round() {
    let ctx = context(egui::Theme::Dark);
    let trees = demo_trees();
    let mut query = String::new();
    let (_, texts) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    for (label, pill) in [
        ("Reader 1", FilterPill::Reader),
        ("Planner 1", FilterPill::Planner),
        ("Implementor 1", FilterPill::Implementor),
        ("Test Writer 1", FilterPill::TestWriter),
        ("Failed 1", FilterPill::Failed),
    ] {
        let (action, _) = render_filter(
            &ctx,
            1240.0,
            1240.0,
            &trees,
            &mut query,
            FilterPill::All,
            click(texts.place(label)),
        );
        assert_eq!(action, Some(Action::Filter(pill)), "clicking {label}");
    }
    let (action, _) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        click(texts.place("All 6")),
    );
    assert_eq!(action, None, "clicking the chosen filter changes nothing");
    let (action, _) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::Reader,
        click(texts.place("All 6")),
    );
    assert_eq!(action, Some(Action::Filter(FilterPill::All)));

    render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        key(Key::Tab),
    );
    let (_, _) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        key(Key::Tab),
    );
    let focus = ctx
        .memory(|memory| memory.focused())
        .expect("the filter group takes the keyboard");
    let (action, _) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        key(Key::ArrowRight),
    );
    assert_eq!(action, Some(Action::Filter(FilterPill::Reader)));
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(focus));
    let (action, _) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        key(Key::ArrowLeft),
    );
    assert_eq!(action, Some(Action::Filter(FilterPill::Failed)));
    assert_eq!(ctx.memory(|memory| memory.focused()), Some(focus));
}

#[test]
fn the_search_field_focuses_takes_typing_and_enter_opens_the_first_match() {
    let ctx = context(egui::Theme::Dark);
    let trees = demo_trees();
    let mut query = String::new();
    let (_, texts) = render_filter(
        &ctx,
        900.0,
        900.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    assert!(texts.shows("Find a card (/)"));
    let hint_at = texts.place("Find a card (/)");
    let (_, _) = render_filter(
        &ctx,
        900.0,
        900.0,
        &trees,
        &mut query,
        FilterPill::All,
        click(hint_at),
    );
    assert!(ctx.text_edit_focused());
    let (_, _) = render_filter(
        &ctx,
        900.0,
        900.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![Event::Text("abc".to_owned())],
    );
    assert_eq!(query, "abc");
    let (action, _) = render_filter(
        &ctx,
        900.0,
        900.0,
        &trees,
        &mut query,
        FilterPill::All,
        key(Key::Enter),
    );
    assert_eq!(action, Some(Action::OpenFirstMatch));

    let ctx = context(egui::Theme::Light);
    let mut query = "checkout".to_owned();
    let (_, _) = run_ui(&ctx, 900.0, FILTER_HEIGHT, vec![], |ui| {
        let look = Look::of(ui.ctx().theme());
        FilterBar {
            trees: &trees,
            query: &mut query,
            chosen: FilterPill::All,
            focus_search: true,
            window_width: 900.0,
        }
        .show(ui, look)
    });
    assert!(
        ctx.text_edit_focused(),
        "focus_search puts the keyboard into the search field"
    );
    let (_, _) = run_ui(
        &ctx,
        900.0,
        FILTER_HEIGHT,
        vec![Event::Text("x".to_owned())],
        |ui| {
            let look = Look::of(ui.ctx().theme());
            FilterBar {
                trees: &trees,
                query: &mut query,
                chosen: FilterPill::All,
                focus_search: false,
                window_width: 900.0,
            }
            .show(ui, look)
        },
    );
    assert!(
        query.contains('x') && query.len() > 1,
        "typing reached the focused field: {query:?}"
    );
}

#[test]
fn the_counter_shows_the_matches_and_hides_without_room() {
    let ctx = context(egui::Theme::Dark);
    let trees = demo_trees();
    let mut query = String::new();
    let (_, texts) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::Implementor,
        vec![],
    );
    let counter = texts.find("1 of 6 cards");
    assert!(counter.right() <= 1240.0 - 14.0 + 0.01);
    assert!(counter.right() >= 1240.0 - 14.0 - 80.0);
    assert!(counter.left() > texts.find("Implementor 1").right());

    query = "checkout".to_owned();
    let (_, filtered) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    let result = crate::canvas::filter::evaluate(&trees, &query, FilterPill::All);
    assert!(!result.ids.is_empty() && result.ids.len() < result.total);
    let expected = format!("{} of {} cards", result.ids.len(), result.total);
    assert!(filtered.shows(&expected), "the counter says {expected:?}");

    query = "checkout".to_owned();
    let (_, none) = render_filter(
        &ctx,
        260.0,
        260.0,
        &trees,
        &mut query,
        FilterPill::Implementor,
        vec![],
    );
    assert!(
        !none.shows("1 of 6 cards"),
        "the counter hides without room"
    );
}

#[test]
fn the_counter_is_spoken_and_uses_the_singular_for_one_card() {
    let ctx = context(egui::Theme::Dark);
    ctx.enable_accesskit();
    let mut query = "checkout".to_owned();
    let mut one = demo_trees();
    one.truncate(1);
    one[0].nodes.truncate(1);
    let (_, single) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &one,
        &mut query,
        FilterPill::All,
        vec![],
    );
    assert!(
        single
            .nodes
            .iter()
            .any(|(role, label)| *role == egui::Role::Label && label == "1 of 1 card"),
        "missing \"1 of 1 card\" in {:?}",
        single.nodes
    );

    let trees = demo_trees();
    let (_, many) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    assert!(
        many.nodes
            .iter()
            .any(|(role, label)| *role == egui::Role::Label && label == "2 of 6 cards"),
        "missing \"2 of 6 cards\" in {:?}",
        many.nodes
    );
}

#[test]
fn a_click_on_the_status_buttons_returns_the_right_action() {
    let ctx = context(egui::Theme::Dark);
    let (_, on_texts) = render_status(&ctx, 900.0, STATS, true, vec![]);
    let (action, _) = render_status(
        &ctx,
        900.0,
        STATS,
        true,
        click(on_texts.place("Auto-fit on")),
    );
    assert_eq!(action, Some(Action::AutoFit(false)));
    let (_, off_texts) = render_status(&ctx, 900.0, STATS, false, vec![]);
    let (action, _) = render_status(
        &ctx,
        900.0,
        STATS,
        false,
        click(off_texts.place("Auto-fit off")),
    );
    assert_eq!(action, Some(Action::AutoFit(true)));
    let (action, _) = render_status(&ctx, 900.0, STATS, true, click(on_texts.place("Shortcuts")));
    assert_eq!(action, Some(Action::Shortcuts));
    let on_shortcuts = on_texts.place("Shortcuts").x;
    let off_shortcuts = off_texts.place("Shortcuts").x;
    assert!(
        (on_shortcuts - off_shortcuts).abs() <= 0.01,
        "the Auto-fit button keeps its width for on and off: {on_shortcuts} vs {off_shortcuts}"
    );

    let (_, icon_texts) = render_status(&ctx, 600.0, STATS, true, vec![]);
    assert!(!icon_texts.shows("Shortcuts"));
    assert!(!icon_texts.shows("Auto-fit on"));
    let (action, _) = render_status(
        &ctx,
        600.0,
        STATS,
        true,
        click(icon_texts.place(icon::FIT.glyph)),
    );
    assert_eq!(action, Some(Action::AutoFit(false)));
    let (action, _) = render_status(
        &ctx,
        600.0,
        STATS,
        true,
        click(icon_texts.place(icon::KEYBOARD.glyph)),
    );
    assert_eq!(action, Some(Action::Shortcuts));
}

#[test]
fn status_words_disappear_at_their_limits() {
    let ctx = context(egui::Theme::Dark);
    let stats = CanvasStats {
        done: 0,
        failed: 0,
        ..STATS
    };
    let (_, wide) = render_status(&ctx, 620.0, stats, false, vec![]);
    assert!(wide.shows("Shortcuts"));
    assert!(wide.shows("Auto-fit off"));
    let (_, narrow) = render_status(&ctx, 619.0, stats, false, vec![]);
    assert!(!narrow.shows("Shortcuts"));
    assert!(!narrow.shows("Auto-fit off"));
    assert!(narrow.shows(icon::KEYBOARD.glyph));
    assert!(narrow.shows(icon::FIT.glyph));

    for (width, has_words, has_cards) in [
        (480.0, true, true),
        (479.0, false, true),
        (400.0, false, true),
        (399.0, false, false),
    ] {
        let (_, bar) = render_status(&ctx, width, stats, false, vec![]);
        assert_eq!(bar.shows("5 cards"), has_cards, "at {width}");
        assert_eq!(bar.shows("3 working"), has_words, "at {width}");
        assert_eq!(bar.shows("3"), !has_words, "at {width}");
        assert!(bar.shows(icon::WORKING.glyph), "at {width}");
    }
}

#[test]
fn the_numbers_never_reach_the_buttons_of_the_status_bar() {
    let ctx = context(egui::Theme::Dark);
    let stats = CanvasStats {
        total: 8888,
        running: 2888,
        done: 3888,
        failed: 2112,
    };
    for width in (256..=1000).step_by(3) {
        let (_, bar) = render_status(&ctx, width as f32, stats, true, vec![]);
        let mut parts = bar.visible();
        parts.sort_by(|(_, a), (_, b)| a.left().total_cmp(&b.left()));
        for pair in parts.windows(2) {
            assert!(
                pair[0].1.right() <= pair[1].1.left(),
                "{:?} and {:?} overlap at {width}",
                pair[0],
                pair[1]
            );
        }
    }
}

#[test]
fn bars_never_panic_at_tiny_widths_and_keep_text_in_the_bar() {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        let ctx = context(theme);
        let trees = demo_trees();
        let mut query = String::from("checkout");
        for width in (0..=60).step_by(4) {
            let w = width as f32;
            let events = vec![
                Vec::new(),
                key(Key::Tab),
                key(Key::ArrowRight),
                key(Key::ArrowLeft),
            ];
            for events in events {
                let spec = TopSpec::canvas();
                let (_, top) = render_top(&ctx, w, 60.0, spec, events.clone());
                assert_inside_bar(&top, w, TOP_HEIGHT);
                let mut page = spec;
                page.is_canvas = false;
                page.has_sidebar_button = true;
                let (_, page_bar) = render_top(&ctx, w, 60.0, page, events.clone());
                assert_inside_bar(&page_bar, w, TOP_HEIGHT);
                let (_, filter) = render_filter(
                    &ctx,
                    w,
                    w,
                    &trees,
                    &mut query,
                    FilterPill::Failed,
                    events.clone(),
                );
                assert_inside_bar(&filter, w, FILTER_HEIGHT);
                let (_, status) = render_status(&ctx, w, STATS, false, events);
                assert_inside_bar(&status, w, STATUS_HEIGHT);
            }
        }
    }
}

#[test]
fn screen_readers_hear_the_heading_the_filters_and_the_status() {
    let ctx = context(egui::Theme::Dark);
    ctx.enable_accesskit();
    let (_, top) = render_top(&ctx, 1240.0, 1240.0, TopSpec::canvas(), vec![]);
    assert!(
        top.nodes
            .iter()
            .any(|(role, label)| *role == egui::Role::Heading && label == "Harness Hub"),
        "the title is a heading: {:?}",
        top.nodes
    );
    assert!(
        top.nodes
            .iter()
            .any(|(_, label)| label == "Which helpers to show"),
        "the show switch has the name of the page: {:?}",
        top.nodes
    );
    let (_, show_list) = render_top(&ctx, 719.0, 1200.0, TopSpec::canvas(), vec![]);
    assert!(
        show_list
            .nodes
            .iter()
            .any(|(_, label)| label == "Which helpers to show"),
        "the show list has the name of the page: {:?}",
        show_list.nodes
    );

    let trees = demo_trees();
    let mut query = String::new();
    let (_, filter) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    for label in [
        "Which cards to show",
        "All, 6 cards",
        "Reader, 1 card",
        "Planner, 1 card",
        "Implementor, 1 card",
        "Test Writer, 1 card",
        "Failed, 1 card",
    ] {
        assert!(
            filter.nodes.iter().any(|(_, text)| text == label),
            "missing {label:?} in {:?}",
            filter.nodes
        );
    }

    let (_, status) = render_status(&ctx, 900.0, STATS, true, vec![]);
    assert!(
        status
            .nodes
            .iter()
            .any(|(role, label)| *role == egui::Role::Label
                && label == "5 cards, 3 working, 1 done, 1 failed"),
        "the status is one label: {:?}",
        status.nodes
    );
    let (_, narrow) = render_status(&ctx, 399.0, STATS, true, vec![]);
    assert!(
        narrow
            .nodes
            .iter()
            .any(|(_, label)| label == "5 cards, 3 working, 1 done, 1 failed"),
        "the status keeps its full label when the words are hidden: {:?}",
        narrow.nodes
    );
}

#[test]
fn the_bars_centre_their_controls_vertically() {
    let ctx = context(egui::Theme::Dark);
    let middle = |texts: &Painted, expected: f32, names: &[&str]| {
        for name in names {
            let y = texts.place(name).y;
            assert!(
                (y - expected).abs() <= 1.5,
                "{name:?} is centred at {y}, not {expected}"
            );
        }
    };
    let (_, top) = render_top(&ctx, 1400.0, 1400.0, TopSpec::canvas(), vec![]);
    middle(
        &top,
        TOP_HEIGHT / 2.0,
        &["Harness Hub", "Medium", "Running", "Clear finished", "92%"],
    );

    let mut query = String::new();
    let trees = demo_trees();
    let (_, filter) = render_filter(
        &ctx,
        1240.0,
        1240.0,
        &trees,
        &mut query,
        FilterPill::All,
        vec![],
    );
    middle(
        &filter,
        FILTER_HEIGHT / 2.0,
        &["All 6", "Reader 1", "Implementor 1"],
    );

    let (_, status) = render_status(&ctx, 900.0, STATS, true, vec![]);
    middle(
        &status,
        STATUS_HEIGHT / 2.0,
        &["5 cards", "3 working", "Auto-fit on", "Shortcuts"],
    );
}

const FRAME: &str = include_str!("../../../../../fixtures/frame.json");

#[test]
fn filter_choices_match_the_page() {
    #[derive(serde::Deserialize)]
    struct ExpectedChoice {
        label: String,
        count: usize,
    }
    #[derive(serde::Deserialize)]
    struct FixtureNode {
        role: String,
        status: String,
        kind: String,
        #[serde(default)]
        subtitle: String,
    }
    #[derive(serde::Deserialize)]
    struct FilterCase {
        nodes: Vec<FixtureNode>,
        chosen: String,
        expected: Vec<ExpectedChoice>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Frame {
        filter_choices: Vec<FilterCase>,
    }
    let frame: Frame = serde_json::from_str(FRAME).expect("the fixture is readable");
    assert!(frame.filter_choices.len() >= 40);
    let pill_of = |name: &str| match name {
        "all" => FilterPill::All,
        "reader" => FilterPill::Reader,
        "planner" => FilterPill::Planner,
        "implementor" => FilterPill::Implementor,
        "auditor" => FilterPill::Auditor,
        "test-writer" => FilterPill::TestWriter,
        "merger" => FilterPill::Merger,
        "debloater" => FilterPill::Debloater,
        "panel" => FilterPill::Panel,
        "failed" => FilterPill::Failed,
        other => panic!("unknown filter {other}"),
    };
    for case in &frame.filter_choices {
        let nodes: Vec<Node> = case
            .nodes
            .iter()
            .enumerate()
            .map(|(index, node)| Node {
                id: format!("n{index}"),
                kind: if node.kind == "session" {
                    NodeKind::Session
                } else {
                    NodeKind::Call
                },
                role: role_of(&node.role),
                status: status_of(&node.status),
                subtitle: node.subtitle.clone(),
                ..crate::state::plain_node()
            })
            .collect();
        let trees = [Tree {
            key: "s1".to_owned(),
            root_id: None,
            nodes,
        }];
        let got: Vec<(&str, usize)> = choices(&trees, pill_of(&case.chosen))
            .into_iter()
            .map(|(pill, count)| (pill.label(), count))
            .collect();
        let want: Vec<(&str, usize)> = case
            .expected
            .iter()
            .map(|choice| (choice.label.as_str(), choice.count))
            .collect();
        assert_eq!(got, want, "chosen {:?}", case.chosen);
    }
}
