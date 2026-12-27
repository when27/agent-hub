//! What moves in the window, looked at in single frames.

use super::tests::context;
use super::theme::{Icon, Look};
use super::{Page, Window, icon, motion};
use eframe::egui::epaint::{ClippedShape, ColorMode};
use eframe::egui::{self, Color32, RawInput, Rect, Shape, vec2};
use hub_protocol::StreamMessage;
use serde_json::{Value, json};

const NOW: f64 = 1_800_000_000_000.0;
const CHAT_TITLE: &str = "Add a checkout page with saved cards";
const PROMPT_TITLE: &str = "Add a checkout page";

struct Stage {
    window: Window,
    ctx: egui::Context,
    ms: f64,
    size: egui::Vec2,
}

/// One frame.
struct Shot {
    shapes: Vec<ClippedShape>,
    /// Nothing moves: the next frame may wait for the next step of the dashes, or longer.
    is_resting: bool,
}

impl Stage {
    fn new() -> Self {
        Self::with_size(vec2(1240.0, 740.0))
    }

    fn with_size(size: egui::Vec2) -> Self {
        let mut window = Window::trial(NOW);
        window.app.view.clear_selection();
        let mut stage = Self {
            window,
            ctx: context(egui::Theme::Dark),
            ms: 0.0,
            size,
        };
        stage.settle();
        stage
    }

    /// Until everything has its place and nothing moves.
    fn settle(&mut self) {
        for _ in 0..20 {
            if self.after(300.0).is_resting {
                return;
            }
        }
        panic!("the window never rests");
    }

    /// The frame that comes `ms` after the last one.
    fn after(&mut self, ms: f64) -> Shot {
        self.ms += ms;
        let input = RawInput {
            screen_rect: Some(Rect::from_min_size(egui::Pos2::ZERO, self.size)),
            time: Some(self.ms / 1000.0),
            ..RawInput::default()
        };
        let now_ms = NOW + self.ms;
        let output = self.ctx.run_ui(input, |ui| {
            self.window.tick(ui.ctx(), now_ms);
            self.window.show(ui, now_ms);
        });
        let root = &output.viewport_output[&egui::ViewportId::ROOT];
        let is_resting = root.repaint_delay.as_millis() > 0;
        let shapes = output.shapes.clone();
        output.drop_without_applying_deltas();
        Shot { shapes, is_resting }
    }

    /// Whether nothing moves any more. egui adds a frame of its own to the last one that was asked for.
    fn has_arrived(&mut self) -> bool {
        self.after(1.0);
        self.after(1.0).is_resting
    }

    fn hear(&mut self, message: Value) {
        let now_ms = NOW + self.ms;
        let message = StreamMessage::from_value(&message, now_ms).expect("a message of the hub");
        self.window.hear(vec![message], now_ms);
    }

    /// A helper of the first chat that starts now. The made-up data has no other merger.
    fn add_merger(&mut self) {
        let started = NOW + self.ms;
        self.hear(json!({ "type": "change", "change": { "id": "merger",
            "info": { "caller": "claude", "session": "claude:shop", "agent": "deepseek", "role": "merger",
                "started": started, "title": "Join the parts" },
            "doing": "Reading" }}));
    }

    fn end(&mut self, id: &str, status: &str) {
        let at = NOW + self.ms;
        self.hear(json!({ "type": "change", "change": { "id": id, "end": { "status": status, "at": at } } }));
    }

    fn set_show(&mut self, show: &str) {
        self.hear(json!({ "type": "settings", "settings": { "show": show } }));
    }

    /// A helper of the first chat that failed before its current prompt.
    fn add_failed_helper_from_earlier_prompt(&mut self, id: &str, title: &str) {
        let started = NOW + self.ms - 500_000.0;
        self.hear(json!({ "type": "change", "change": { "id": id,
            "info": { "caller": "claude", "session": "claude:shop", "agent": "deepseek", "role": "reader",
                "started": started, "title": title },
            "end": { "status": "failed", "at": started + 1000.0 } }}));
    }

    /// The first chat gets a prompt `ago_ms` ago, and works or rests now.
    fn chat(&mut self, status: &str, ago_ms: f64) {
        self.session(status, 1, ago_ms);
    }

    /// The first chat has `turn` tasks, got its prompt `ago_ms` ago, and works or rests now.
    fn session(&mut self, status: &str, turn: u32, ago_ms: f64) {
        let turn_at = NOW + self.ms - ago_ms;
        self.hear(json!({ "type": "session", "session": {
            "key": "claude:shop", "harness": "claude", "status": status, "turn": turn, "turnAt": turn_at,
            "startedAt": NOW - 435_000.0, "updatedAt": NOW + self.ms, "prompt": "Add a checkout page" }}));
    }
}

impl Shot {
    /// Every text of this frame with its place and size. An icon is a text, too.
    fn texts(&self) -> impl Iterator<Item = (&str, Rect, f32)> {
        self.shapes
            .iter()
            .filter_map(|clipped| match &clipped.shape {
                Shape::Text(text) => {
                    let job = &text.galley.job;
                    let place = text.galley.rect.translate(text.pos.to_vec2());
                    let size = job.sections.first()?.format.font_id.size;
                    Some((job.text.as_str(), place, size))
                }
                _ => None,
            })
    }

    /// The size of the largest `icon` in this frame, or 0.
    fn size_of(&self, icon: Icon) -> f32 {
        let sizes = self.texts().filter(|(text, ..)| *text == icon.glyph);
        sizes.map(|(.., size)| size).fold(0.0, f32::max)
    }

    /// The sizes of the state marks `icon` in the crew strip of the card with this title.
    fn crew_sizes_of(&self, icon: Icon, title: &str) -> Vec<f32> {
        let is_title = |text: &str, place: Rect| {
            place.left() > super::sidebar::WIDTH && text.split_whitespace().eq(title.split(' '))
        };
        let (_, title, _) = self
            .texts()
            .find(|(text, place, _)| is_title(text, *place))
            .unwrap_or_else(|| panic!("there is no card {title:?}"));
        let strip = Rect::from_min_max(
            title.left_bottom() - vec2(20.0, 0.0),
            title.right_bottom() + vec2(20.0, 70.0),
        );
        self.texts()
            .filter(|(text, place, _)| *text == icon.glyph && strip.contains(place.center()))
            .map(|(.., size)| size)
            .collect()
    }

    /// How long the unbroken lines of this colour are together.
    fn line_length(&self, color: Color32) -> f32 {
        let lines = self
            .shapes
            .iter()
            .filter_map(|clipped| match &clipped.shape {
                Shape::Path(path)
                    if !path.closed && path.stroke.color == ColorMode::Solid(color) =>
                {
                    Some(path.points.windows(2).map(|ends| ends[0].distance(ends[1])))
                }
                _ => None,
            });
        lines.flatten().sum()
    }

    /// Where the broken lines of this colour begin.
    fn dashes(&self, color: Color32) -> Vec<egui::Pos2> {
        let dash = |clipped: &ClippedShape| match &clipped.shape {
            Shape::LineSegment { points, stroke } if stroke.color == color => Some(points[0]),
            _ => None,
        };
        self.shapes.iter().filter_map(dash).collect()
    }

    /// The outline around the chosen preset.
    fn outline(&self) -> Rect {
        let color = Look::of(egui::Theme::Dark).accent_line;
        let outlines = self
            .shapes
            .iter()
            .filter_map(|clipped| match &clipped.shape {
                Shape::Rect(rect) if rect.stroke.color == color && rect.stroke.width == 3.0 => {
                    Some(rect.rect)
                }
                _ => None,
            });
        let outlines: Vec<Rect> = outlines.collect();
        assert_eq!(outlines.len(), 1, "{outlines:?}");
        outlines[0]
    }
}

#[test]
fn a_new_helper_gets_its_line_and_then_its_badge() {
    let mut stage = Stage::new();
    let working = Look::of(egui::Theme::Dark).working;
    assert_eq!(stage.after(10.0).size_of(icon::MERGE), 0.0);
    stage.add_merger();

    let start = stage.after(10.0);
    let in_the_strip = start.size_of(icon::MERGE);
    assert!(in_the_strip > 0.0, "the crew strip shows it at once");
    let (early, late) = (stage.after(20.0), stage.after(60.0));
    assert!(!start.is_resting && !early.is_resting && !late.is_resting);
    assert_eq!(
        late.size_of(icon::MERGE),
        in_the_strip,
        "its line comes first"
    );
    let lengths = [&start, &early, &late].map(|shot| shot.line_length(working));
    assert!(
        lengths[0] < 0.1 && lengths[1] > 1.0 && lengths[2] > lengths[1],
        "{lengths:?}"
    );

    let joining = stage.after(60.0);
    assert_eq!(
        joining.line_length(working),
        0.0,
        "a complete line has dashes"
    );
    let joined = stage.after(60.0);
    assert!(!joining.is_resting && stage.has_arrived());
    assert!(joining.size_of(icon::MERGE) > in_the_strip);
    let settled = stage.after(1000.0);
    assert_eq!(joined.size_of(icon::MERGE), settled.size_of(icon::MERGE));
}

#[test]
fn a_helper_that_comes_back_into_view_does_not_move() {
    let mut stage = Stage::new();
    stage.add_merger();
    stage.after(10.0);
    stage.after(6000.0);
    for _ in 0..2 {
        stage.window.app.view.toggle_collapse("session:claude:shop");
        stage.settle();
    }
    stage.window.app.view.toggle_collapse("session:claude:shop");
    stage.settle();
    let before = stage.after(10.0).size_of(icon::MERGE);
    stage.window.app.view.toggle_collapse("session:claude:shop");
    let shot = stage.after(10.0);
    assert!(
        shot.size_of(icon::MERGE) > before,
        "{before} is the strip's"
    );
    assert_eq!(shot.line_length(Look::of(egui::Theme::Dark).working), 0.0);
}

#[test]
fn the_crown_gets_a_spark_when_everybody_is_done_and_keeps_it_until_the_next_prompt() {
    let mut stage = Stage::new();
    assert_eq!(stage.after(10.0).size_of(icon::SPARK), 0.0);
    stage.end("form", "done");
    stage.settle();
    assert_eq!(
        stage.after(10.0).size_of(icon::SPARK),
        0.0,
        "the chat still works"
    );

    stage.chat("idle", 435_000.0);
    let start = stage.after(10.0);
    let checks = stage.after(140.0);
    let spark = stage.after(60.0);
    assert!(!start.is_resting && !checks.is_resting && !spark.is_resting);
    assert_eq!(checks.size_of(icon::SPARK), 0.0, "the checks come first");
    assert!(spark.size_of(icon::SPARK) > 0.0);
    let size = stage.after(60.0).size_of(icon::SPARK);
    assert!(stage.has_arrived());
    assert_eq!(stage.after(60_000.0).size_of(icon::SPARK), size, "it stays");

    stage.chat("working", 0.0);
    assert_eq!(stage.after(10.0).size_of(icon::SPARK), 0.0);
    stage.chat("idle", 1000.0);
    assert_eq!(
        stage.after(300.0).size_of(icon::SPARK),
        0.0,
        "nobody helped this time"
    );
}

#[test]
fn a_failed_helper_takes_the_spark_away() {
    let mut stage = Stage::new();
    stage.end("form", "failed");
    stage.chat("idle", 435_000.0);
    stage.settle();
    assert_eq!(stage.after(300.0).size_of(icon::SPARK), 0.0);
}

#[test]
fn the_outline_moves_to_the_chosen_preset() {
    let mut stage = Stage::new();
    let choose = |stage: &mut Stage, preset: &str| {
        stage.hear(json!({ "type": "settings", "settings": { "preset": preset } }));
    };
    choose(&mut stage, "low");
    stage.window.app.navigate(Page::Presets);
    assert!(stage.after(10.0).outline().is_finite());
    stage.settle();
    let low = stage.after(10.0).outline();

    choose(&mut stage, "high");
    let start = stage.after(10.0);
    let between = stage.after(50.0);
    assert!(!start.is_resting && !between.is_resting);
    assert_eq!(start.outline(), low);
    stage.after(160.0);
    stage.settle();
    let high = stage.after(10.0).outline();
    assert!(low.left() < between.outline().left() && between.outline().left() < high.left());

    stage.window.app.navigate(Page::Canvas);
    stage.settle();
    choose(&mut stage, "low");
    stage.settle();
    stage.window.app.navigate(Page::Presets);
    assert_eq!(stage.after(10.0).outline(), low, "it changed out of sight");
}

#[test]
fn with_less_motion_everything_is_there_at_once_and_the_dashes_stand_still() {
    let mut stage = Stage::new();
    let working = Look::of(egui::Theme::Dark).working;
    let moving = [10.0, 200.0].map(|ms| stage.after(ms).dashes(working));
    assert!(
        !moving[0].is_empty() && moving[0] != moving[1],
        "they move otherwise"
    );

    motion::set_reduced(&stage.ctx, true);
    stage.add_merger();
    let shot = stage.after(10.0);
    assert_eq!(shot.line_length(working), 0.0);
    assert!(stage.has_arrived());
    let later = stage.after(500.0);
    assert_eq!(shot.size_of(icon::MERGE), later.size_of(icon::MERGE));
    assert_eq!(shot.dashes(working), later.dashes(working));
}

#[test]
fn the_next_prompt_after_a_done_team_keeps_the_crew_marks_and_rests() {
    let mut stage = Stage::new();
    // Without every helper shown, the old helpers leave the crew strip with the new prompt.
    stage.set_show("all");
    stage.end("form", "done");
    stage.chat("idle", 435_000.0);
    stage.settle();
    let full = stage.after(10.0).crew_sizes_of(icon::DONE, PROMPT_TITLE);
    assert_eq!(full.len(), 2);
    assert!(full[0] > 0.0);

    stage.chat("working", 0.0);
    let next = stage.after(10.0);
    assert_eq!(
        next.crew_sizes_of(icon::DONE, PROMPT_TITLE),
        full,
        "the marks keep their full size in the very next frame"
    );
    assert!(stage.has_arrived(), "the window rests");
}

#[test]
fn a_done_helper_replaced_by_a_failure_keeps_the_crew_marks_and_rests() {
    let mut stage = Stage::new();
    stage.end("form", "done");
    stage.chat("idle", 435_000.0);
    stage.settle();
    let full = stage.after(10.0).crew_sizes_of(icon::DONE, PROMPT_TITLE);
    assert_eq!(full.len(), 2);
    assert_eq!(full[0], full[1]);

    stage.end("reader", "failed");
    let next = stage.after(10.0);
    assert_eq!(
        next.crew_sizes_of(icon::DONE, PROMPT_TITLE),
        vec![full[0]],
        "the remaining check mark keeps its full size in the very next frame"
    );
    assert_eq!(
        next.crew_sizes_of(icon::FAILED, PROMPT_TITLE),
        vec![full[0]],
        "the failed mark has its full size at once"
    );
    assert!(stage.has_arrived(), "the window rests");
}

#[test]
fn selecting_a_card_moves_for_120_ms_and_clearing_it_moves_nothing() {
    let mut stage = Stage::new();
    stage.window.app.view.select("call:reader");
    assert!(!stage.after(10.0).is_resting, "selecting moves");
    assert!(!stage.after(60.0).is_resting, "it moves at 60 ms");
    assert!(!stage.has_arrived(), "it still moves after 60 ms");
    stage.after(60.0);
    assert!(stage.has_arrived(), "the move is over after 120 ms");

    stage.window.app.view.clear_selection();
    stage.after(10.0);
    assert!(
        stage.has_arrived(),
        "taking the selection away moves nothing"
    );
}

#[test]
fn when_everybody_is_done_the_checks_come_one_after_another() {
    // The crew strip is only painted at the near level; this window keeps the canvas at 100%.
    let mut stage = Stage::with_size(vec2(1900.0, 1100.0));
    stage.end("form", "done");
    stage.settle();
    let full = stage.after(10.0).crew_sizes_of(icon::DONE, CHAT_TITLE);
    assert_eq!(full, vec![12.0, 12.0]);

    stage.chat("idle", 435_000.0);
    stage.after(10.0);
    let partway = stage.after(90.0);
    let checks = partway.crew_sizes_of(icon::DONE, PROMPT_TITLE);
    assert_eq!(checks.len(), 2, "both checks are painted on the way");
    assert_eq!(checks[0], full[0], "the first check is already full");
    assert!(
        checks[1] > 0.0 && checks[1] < checks[0],
        "the later check follows the first: {checks:?}"
    );

    let late = stage.after(200.0);
    assert_eq!(late.crew_sizes_of(icon::DONE, PROMPT_TITLE), full);
    assert!(stage.has_arrived());
}

#[test]
fn a_failed_helper_from_an_earlier_prompt_keeps_its_full_crew_mark() {
    // The extra earlier helper drops 1240x740 to the middle level, where a card draws no crew strip;
    // this window keeps the canvas at 100%.
    let mut stage = Stage::with_size(vec2(1900.0, 1100.0));
    stage.set_show("all");
    stage.add_failed_helper_from_earlier_prompt("old", "Old helper");
    stage.end("form", "done");
    stage.settle();
    let before = stage.after(10.0);
    let full = before.crew_sizes_of(icon::DONE, CHAT_TITLE);
    let failed = before.crew_sizes_of(icon::FAILED, CHAT_TITLE);
    assert_eq!(full, vec![12.0, 12.0]);
    assert_eq!(failed, vec![12.0]);

    stage.chat("idle", 435_000.0);
    let start = stage.after(10.0);
    let partway = stage.after(90.0);
    let late = stage.after(200.0);
    for shot in [&start, &partway, &late] {
        assert_eq!(
            shot.crew_sizes_of(icon::FAILED, PROMPT_TITLE),
            failed,
            "the failed mark keeps its full size all the time"
        );
    }
    let checks = partway.crew_sizes_of(icon::DONE, PROMPT_TITLE);
    assert_eq!(checks.len(), 2);
    assert!(
        checks[1] < checks[0],
        "the done checks move while it stays full: {checks:?}"
    );
    assert!(stage.has_arrived());
}

#[test]
fn a_closed_chat_has_no_spark_and_neither_has_one_without_a_known_prompt() {
    for (status, tasks) in [("closed", 1), ("idle", 0)] {
        let mut stage = Stage::new();
        stage.set_show("all");
        stage.end("form", "done");
        stage.session(status, tasks, 435_000.0);
        stage.settle();
        let shot = stage.after(10.0);
        assert_eq!(shot.size_of(icon::SPARK), 0.0, "{status}");
        let checks = shot.crew_sizes_of(icon::DONE, PROMPT_TITLE);
        assert_eq!(checks.len(), 2, "its helpers are done: {status}");
    }
}
