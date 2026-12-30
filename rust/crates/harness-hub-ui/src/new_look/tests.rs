use super::*;
use crate::manager::{self, choose_mode};
use crate::state::HubState;
use crate::state::cards::{CanvasChoice, MenuId, MenuItem};
use crate::state::{NodeRole, NodeStatus};
use egui::{Rect, Shape, pos2};
use hub_protocol::StreamMessage;
use std::ffi::OsString;
use std::path::Path;

const NOW: f64 = 1_800_000_000_000.0;
const SIDEBAR_WIDTH: f32 = sidebar::WIDTH;
const BARS_BOTTOM: f32 = bars::TOP_HEIGHT + bars::FILTER_HEIGHT;

#[test]
fn only_its_own_argument_opens_the_made_up_chats() {
    let mode = |args: &[&str], exe: &str| {
        let args: Vec<OsString> = args.iter().map(OsString::from).collect();
        choose_mode(&args, Path::new(exe))
    };
    for exe in ["harness-hub-ui.exe", "Harness Hub.exe"] {
        assert_eq!(mode(&["--demo"], exe), manager::Mode::Demo);
        assert_eq!(mode(&["--window"], exe), manager::Mode::HarnessHub);
        assert_eq!(mode(&["--demo", "extra"], exe), manager::Mode::HarnessHub);
        // An older hub that still asks for the new look by name gets the same window.
        let by_name = mode(&["--window", "--new-look"], exe);
        assert_eq!(by_name, manager::Mode::HarnessHub);
    }
    assert_eq!(mode(&[], "harness-hub-ui.exe"), manager::Mode::HarnessHub);
}

pub(super) fn made_up_state() -> HubState {
    Window::trial(NOW).app.state.visible().clone()
}

#[test]
fn the_made_up_data_gives_three_cards_and_two_chats() {
    let state = made_up_state();
    let (chats, trees) = (state.chats(NOW), state.canvas_trees(ShowMode::All, NOW));
    let teams = teams(&chats, &trees);
    let titles: Vec<_> = teams.iter().map(|team| team.lead.title.as_str()).collect();
    assert_eq!(
        titles,
        [
            "Add a checkout page with saved cards",
            "Tidy the release notes"
        ]
    );
    let crew: Vec<_> = teams[0]
        .crew
        .iter()
        .map(|node| (node.role.label(), node.status))
        .collect();
    assert_eq!(
        crew,
        [
            ("Reader", NodeStatus::Done),
            ("Implementor", NodeStatus::Working)
        ]
    );
    assert_eq!(teams[0].crew[1].id, demo::FIRST_SELECTED);
    assert_eq!(state.other_programs().len(), 1);
}

pub(super) use crate::test_support::themed_context as context;
use crate::test_support::{role_of, status_of};

struct Painted {
    texts: Vec<(String, Rect)>,
    copied: Vec<String>,
    /// Every rectangle shape's own rect, fill, stroke and corner radius.
    rects: Vec<(Rect, egui::Color32, egui::Stroke, egui::CornerRadius)>,
    /// The canvas, and everything that is drawn on it.
    canvas: Option<(Rect, Rect)>,
    /// Whether the minimap was drawn.
    minimap: bool,
}

fn collect_rect_shapes(
    shape: &Shape,
    out: &mut Vec<(Rect, egui::Color32, egui::Stroke, egui::CornerRadius)>,
) {
    match shape {
        Shape::Rect(rect) => out.push((rect.rect, rect.fill, rect.stroke, rect.corner_radius)),
        Shape::Vec(shapes) => {
            for shape in shapes {
                collect_rect_shapes(shape, out);
            }
        }
        _ => {}
    }
}

/// Runs one frame, returning every text with the part of it that is visible, and any copied text.
fn painted(
    trial: &mut Window,
    ctx: &egui::Context,
    size: egui::Vec2,
    events: Vec<egui::Event>,
    native_scale: Option<f32>,
) -> Painted {
    painted_at(trial, ctx, size, events, native_scale, NOW)
}

fn painted_at(
    trial: &mut Window,
    ctx: &egui::Context,
    size: egui::Vec2,
    events: Vec<egui::Event>,
    native_scale: Option<f32>,
    now_ms: f64,
) -> Painted {
    let mut input = egui::RawInput {
        screen_rect: Some(Rect::from_min_size(Pos2::ZERO, size)),
        events,
        ..Default::default()
    };
    if let Some(scale) = native_scale {
        input
            .viewports
            .get_mut(&egui::ViewportId::ROOT)
            .expect("the default input has the root viewport")
            .native_pixels_per_point = Some(scale);
    }
    let output = ctx.run_ui(input, |ui| {
        trial.tick(ui.ctx(), now_ms);
        trial.show(ui, now_ms);
    });
    let minimap = output.shapes.iter().any(|clipped| {
        matches!(
            &clipped.shape,
            Shape::Rect(rect)
                if (rect.rect.width() - crate::canvas::minimap::MAP_W as f32).abs() < 0.01
                    && (rect.rect.height() - crate::canvas::minimap::MAP_H as f32).abs() < 0.01
        )
    });
    let copied = output
        .platform_output
        .commands
        .iter()
        .filter_map(|command| match command {
            egui::OutputCommand::CopyText(text) => Some(text.clone()),
            _ => None,
        })
        .collect();
    let light = output
        .shapes
        .iter()
        .find(|clipped| matches!(&clipped.shape, Shape::Mesh(mesh) if mesh.vertices.len() > 60));
    let canvas = light.map(|light| {
        let area = light.clip_rect;
        let on_it = output.shapes.iter().filter(|clipped| {
            clipped.clip_rect == area && !matches!(clipped.shape, Shape::Mesh(_) | Shape::Noop)
        });
        let drawn = on_it.fold(Rect::NOTHING, |all, clipped| {
            all.union(clipped.shape.visual_bounding_rect())
        });
        (area, drawn)
    });
    let texts = output
        .shapes
        .iter()
        .filter_map(|clipped| match &clipped.shape {
            Shape::Text(text) => {
                let rect = text.galley.rect.translate(text.pos.to_vec2());
                // A zoomed card draws each line of its title where the line was at 100%.
                let words: Vec<_> = text.galley.job.text.split_whitespace().collect();
                Some((words.join(" "), rect.intersect(clipped.clip_rect)))
            }
            _ => None,
        })
        .collect();
    let mut rects = Vec::new();
    for clipped in &output.shapes {
        collect_rect_shapes(&clipped.shape, &mut rects);
    }
    output.drop_without_applying_deltas();
    Painted {
        texts,
        copied,
        rects,
        canvas,
        minimap,
    }
}

/// Runs one frame and returns every text it painted, with the part of it that is visible.
fn frame(
    trial: &mut Window,
    ctx: &egui::Context,
    size: egui::Vec2,
    events: Vec<egui::Event>,
) -> Vec<(String, Rect)> {
    painted(trial, ctx, size, events, None).texts
}

/// Runs one frame at a chosen time, so a test can let the double-click wait pass.
fn frame_at(
    trial: &mut Window,
    ctx: &egui::Context,
    size: egui::Vec2,
    events: Vec<egui::Event>,
    now_ms: f64,
) -> Vec<(String, Rect)> {
    painted_at(trial, ctx, size, events, None, now_ms).texts
}

pub(super) fn key(key: egui::Key) -> Vec<egui::Event> {
    key_with(key, egui::Modifiers::NONE)
}

fn key_with(key: egui::Key, modifiers: egui::Modifiers) -> Vec<egui::Event> {
    let event = |pressed| egui::Event::Key {
        key,
        physical_key: None,
        pressed,
        repeat: false,
        modifiers,
    };
    vec![
        egui::Event::ModifiersChanged(modifiers),
        event(true),
        event(false),
        egui::Event::ModifiersChanged(egui::Modifiers::NONE),
    ]
}

pub(super) fn click(at: Pos2) -> Vec<egui::Event> {
    let button = |pressed| egui::Event::PointerButton {
        pos: at,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    };
    vec![egui::Event::PointerMoved(at), button(true), button(false)]
}

fn press(at: Pos2, button: egui::PointerButton, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos: at,
        button,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

/// A click like a person's, which goes down in one frame and up in a later one: only then does egui also offer the
/// press to whatever can be dragged below. Returns what the last frame painted.
fn click_at(
    trial: &mut Window,
    ctx: &egui::Context,
    size: egui::Vec2,
    at: Pos2,
) -> Vec<(String, Rect)> {
    let button = egui::PointerButton::Primary;
    let down = vec![egui::Event::PointerMoved(at), press(at, button, true)];
    frame(trial, ctx, size, down);
    frame(trial, ctx, size, vec![press(at, button, false)])
}

/// Drags the canvas background, which ends auto-fit and moves the view by the pointer's travel.
fn drag_canvas(trial: &mut Window, ctx: &egui::Context, size: egui::Vec2, from: Pos2, to: Pos2) {
    let button = egui::PointerButton::Primary;
    frame(
        trial,
        ctx,
        size,
        vec![egui::Event::PointerMoved(from), press(from, button, true)],
    );
    frame(trial, ctx, size, vec![egui::Event::PointerMoved(to)]);
    frame(trial, ctx, size, vec![press(to, button, false)]);
}

/// The visible part of the first `wanted` text left (`true`) or right of the sidebar's edge.
fn find(texts: &[(String, Rect)], wanted: &str, in_sidebar: bool) -> Rect {
    texts
        .iter()
        .find(|(text, rect)| {
            text == wanted && rect.is_positive() && (rect.left() < SIDEBAR_WIDTH) == in_sidebar
        })
        .map(|(_, rect)| *rect)
        .unwrap_or_else(|| panic!("{wanted:?} is not visibly painted"))
}

/// So large that the cards show everything, also their crew strips.
const ROOMY: egui::Vec2 = egui::Vec2::new(1900.0, 1100.0);

/// The middle of a badge in the crew strip of the first chat's card.
fn crew_badge(texts: &[(String, Rect)], icon: theme::Icon) -> Pos2 {
    let title = find(texts, "Add a checkout page with saved cards", false);
    let is_in_strip = |rect: &Rect| {
        title.x_range().expand(20.0).contains(rect.center().x)
            && (title.bottom()..title.bottom() + 70.0).contains(&rect.center().y)
    };
    texts
        .iter()
        .find(|(text, rect)| text == icon.glyph && is_in_strip(rect))
        .expect("the badge is in the strip")
        .1
        .center()
}

/// Where a visible text is.
fn place(texts: &[(String, Rect)], wanted: &str, in_sidebar: bool) -> Pos2 {
    find(texts, wanted, in_sidebar).center()
}

fn shows(texts: &[(String, Rect)], wanted: &str, within: impl Fn(&Rect) -> bool) -> bool {
    texts
        .iter()
        .any(|(text, rect)| text == wanted && rect.is_positive() && within(rect))
}

/// Whether a visible text lies on the canvas, not in the sidebar or the details panel beside it.
fn shows_on_canvas(texts: &[(String, Rect)], wanted: &str, size: egui::Vec2) -> bool {
    shows(texts, wanted, |rect| {
        rect.left() >= SIDEBAR_WIDTH && rect.right() <= panel_left(size)
    })
}

/// Where the details panel starts: beside the canvas, and in its place in a narrow window.
fn panel_left(size: egui::Vec2) -> f32 {
    let sidebar_width = if size.x < FOLD_BELOW {
        sidebar::FOLDED_WIDTH
    } else {
        SIDEBAR_WIDTH
    };
    if size.x < COVER_BELOW {
        return sidebar_width;
    }
    let most = size.x - sidebar_width - CANVAS_MIN_WIDTH;
    size.x - PANEL_WIDTH.min(most.max(PANEL_MIN_WIDTH))
}

const WIDE: egui::Vec2 = egui::Vec2::new(1240.0, 740.0);

const CARD_TITLES: [(&str, &str); 6] = [
    (
        "session:claude:shop",
        "Add a checkout page with saved cards",
    ),
    ("call:reader", "Find the payment code"),
    ("call:form", "Build the checkout form"),
    ("session:codex:docs", "Tidy the release notes"),
    ("call:plan", "Sort the notes by topic"),
    ("call:check", "Check the code examples"),
];

const CHAT_TITLES: [&str; 2] = [
    "Add a checkout page with saved cards",
    "Tidy the release notes",
];

fn available_update() -> hub_protocol::UpdateStatus {
    hub_protocol::UpdateStatus {
        available: true,
        current_version: "0.9.0".to_owned(),
        latest_version: Some("0.10.0".to_owned()),
        latest_tag: None,
        release_url: None,
        packaged: true,
        checked_at: Some(NOW),
        message: String::new(),
        warning: None,
    }
}

fn update_progress_card(
    rects: &[(Rect, egui::Color32, egui::Stroke, egui::CornerRadius)],
    sidebar_width: f32,
) -> Option<Rect> {
    let look = Look::of(egui::Theme::Dark);
    rects.iter().find_map(|(rect, fill, stroke, radius)| {
        (*fill == look.card
            && stroke.width == 1.0
            && stroke.color == look.line
            && *radius == egui::CornerRadius::same(6)
            && rect.left() >= 0.0
            && rect.right() <= sidebar_width + 0.5
            && rect.height() >= 28.0)
            .then_some(*rect)
    })
}

/// The page's stylesheets, whose values the native window repeats.
const BASE_CSS: &str = include_str!("../../../../../src/harness-hub/page/new-look/base.css");
const ICONS_CSS: &str = include_str!("../../../../../src/harness-hub/page/new-look/icons.css");

/// The custom properties of the page whose value starts with `start`, each with the rest of its value.
fn css_values<'a>(start: &str) -> Vec<(&'a str, &'a str)> {
    BASE_CSS
        .lines()
        .filter_map(|line| line.trim().strip_prefix("--")?.split_once(": "))
        .filter_map(|(name, value)| Some((name, value.strip_prefix(start)?.strip_suffix(';')?)))
        .collect()
}

fn css_color(text: &str) -> egui::Color32 {
    egui::Color32::from_hex(text).unwrap_or_else(|_| panic!("{text:?} is not a colour"))
}

#[test]
fn page_and_window_have_the_same_colours() {
    let written = css_values("light-dark(");
    for (theme, place) in [(egui::Theme::Light, 0), (egui::Theme::Dark, 1)] {
        let look = Look::of(theme);
        let architect_symbol = look.badge(NodeRole::Architect).1;
        let symbols = theme::ROLES[1..].iter().map(|&role| look.badge(role).1);
        let symbol = look.badge(NodeRole::Reader).1;
        assert!(symbols.into_iter().all(|it| it == symbol));
        let mut expected: Vec<_> = look.tokens().map(|(name, it)| (name.to_owned(), it)).into();
        expected
            .extend(theme::ROLES.map(|role| (format!("role-{}", role.id()), look.badge(role).0)));
        expected.push(("on-badge".to_owned(), symbol));
        expected.push(("on-architect".to_owned(), architect_symbol));
        let page: Vec<_> = written
            .iter()
            .map(|(name, values)| {
                let values: Vec<_> = values.trim_end_matches(')').split(", ").collect();
                ((*name).to_owned(), css_color(values[place]))
            })
            .collect();
        assert_eq!(page, expected, "the colours of {theme:?}");
    }
    let hexes = BASE_CSS.matches('#').count();
    assert_eq!(
        hexes,
        2 * written.len(),
        "a colour is written outside the list"
    );
}

#[test]
fn page_and_window_have_the_same_text_sizes() {
    let page = css_values("");
    let types: Vec<_> = page
        .iter()
        .filter_map(|(name, value)| Some((name.strip_prefix("type-")?, (*value).to_owned())))
        .collect();
    let window = theme::TYPE.map(|(name, kind)| {
        let (weight, font) = match kind.face {
            theme::Face::Title => (600, "title"),
            theme::Face::Text => (400, "text"),
            theme::Face::Medium => (500, "text"),
            theme::Face::Strong => (600, "text"),
            theme::Face::Mono => (400, "mono"),
            theme::Face::IconFill | theme::Face::IconBold => panic!("{name} is an icon font"),
        };
        let (size, line) = (kind.size, kind.line);
        (
            name,
            format!("{weight} {size}px/{line}px var(--font-{font})"),
        )
    });
    assert_eq!(types, window);
}

#[test]
fn page_and_window_have_the_same_icons_and_the_fonts_hold_them() {
    let ctx = context(egui::Theme::Dark);
    frame(&mut Window::trial(NOW), &ctx, WIDE, Vec::new());
    let (filled, rules) = ICONS_CSS
        .split_once('}')
        .expect("the list of filled icons comes first");
    let mut lines = rules.lines().filter(|line| !line.is_empty());
    for (name, icon) in icon::ALL {
        let code = u32::from(icon.glyph.chars().next().expect("an icon has a glyph"));
        let rule = format!(".icon-{name}::before {{ content: \"\\{code:x}\"; }}");
        assert_eq!(lines.next(), Some(rule.as_str()));
        let is_filled = filled
            .lines()
            .any(|line| line.trim_end_matches([',', ' ', '{']) == format!(".icon-{name}"));
        assert_eq!(is_filled, icon.face == theme::Face::IconFill, "{name}");
        let has_it = ctx.fonts_mut(|fonts| fonts.has_glyphs(&icon.face.at(16.0), icon.glyph));
        assert!(has_it, "{name} is missing in {:?}", icon.face);
    }
    assert_eq!(lines.next(), None);
    // The two that belong to a control.
    for (rule, icon) in [
        (".on-off:checked::before {", icon::CHECK),
        (".list::after {", icon::CARET_DOWN),
    ] {
        let (_, rest) = BASE_CSS.split_once(rule).expect("a rule of the page");
        let code = u32::from(icon.glyph.chars().next().expect("an icon has a glyph"));
        let content = format!("content: \"\\{code:x}\" / \"\";");
        assert!(rest.trim_start().starts_with(&content), "{rule}");
    }
}

#[test]
fn page_and_window_list_the_same_shortcuts() {
    const PAGE: &str = include_str!("../../../../../src/harness-hub/page/index.html");
    let rows: Vec<_> = PAGE
        .lines()
        .filter_map(|line| {
            line.trim()
                .strip_prefix("<div><dt>")?
                .split_once("</dt><dd>")
        })
        .map(|(what, keys)| {
            let keys = keys.split("<kbd>").skip(1);
            let keys = keys.filter_map(|key| Some(key.split_once("</kbd>")?.0));
            (what.replace("&amp;", "&"), keys.collect::<Vec<_>>())
        })
        .collect();
    let here = shortcuts::ROWS.map(|(what, keys)| (what.to_owned(), keys.to_vec()));
    assert_eq!(rows, here);
    let ctx = context(egui::Theme::Dark);
    frame(&mut Window::trial(NOW), &ctx, WIDE, Vec::new());
    let face = theme::Face::Mono.at(theme::MONO.size);
    for key in here.iter().flat_map(|(_, keys)| keys) {
        assert!(ctx.fonts_mut(|fonts| fonts.has_glyphs(&face, key)), "{key}");
    }
}

/// How well `text` can be read on `ground`, by the WCAG formula. 21 is black on white.
fn contrast(text: egui::Color32, ground: egui::Color32) -> f32 {
    let light = |color: egui::Color32| {
        let [r, g, b, _] = egui::Rgba::from(color).to_array();
        0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
    };
    let (one, other) = (light(text), light(ground));
    one.max(other) / one.min(other)
}

#[test]
fn text_can_be_read_on_every_ground() {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        let look = Look::of(theme);
        let grounds = [
            look.frame,
            look.canvas,
            look.lit,
            look.card,
            look.raised,
            look.inset,
        ];
        for (name, color) in look.tokens() {
            let least = match name {
                "fg" | "fg2" | "fg3" | "accent-line" | "working" | "done" | "failed" | "warn"
                | "idle" => 4.5,
                "strong" => 3.0,
                _ => continue,
            };
            let worst = grounds
                .map(|ground| contrast(color, ground))
                .into_iter()
                .fold(21.0, f32::min);
            assert!(worst >= least, "{name} has only {worst:.2} in {theme:?}");
        }
        for role in theme::ROLES {
            let (fill, symbol) = look.badge(role);
            assert!(
                contrast(symbol, fill) >= 4.5,
                "the badge of {role:?} in {theme:?}"
            );
        }
        assert!(contrast(look.on_accent, look.accent) >= 4.5);
        assert!(contrast(look.on_accent, look.accent_hover) >= 4.5);
    }
}

#[test]
fn a_click_on_a_card_a_chat_or_a_crew_badge_opens_its_details() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());

    let card = place(&texts, "Find the payment code", false);
    click_at(&mut trial, &ctx, WIDE, card);
    assert_eq!(trial.app.view.selected(), Some("call:reader"));

    let crew_badge = place(&texts, icon::HAMMER.glyph, true);
    click_at(&mut trial, &ctx, WIDE, crew_badge);
    assert_eq!(trial.app.view.selected(), Some("call:form"));

    let chat = place(&texts, "Tidy the release notes", true);
    click_at(&mut trial, &ctx, WIDE, chat);
    assert_eq!(trial.app.view.selected(), Some("session:codex:docs"));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Check the code examples", false);
}

#[test]
fn escape_closes_the_details_and_keeps_the_chat() {
    let ctx = context(egui::Theme::Light);
    let mut trial = Window::trial(NOW);
    trial.app.view.select("call:plan");
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(texts.iter().any(|(text, _)| text == "Asked by"));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    assert_eq!(trial.app.view.selected(), None);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!texts.iter().any(|(text, _)| text == "Asked by"));
    place(&texts, "Sort the notes by topic", false);
}

#[test]
fn every_card_draws_without_panic_in_a_tiny_window() {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        let ctx = context(theme);
        let mut trial = Window::trial(NOW);
        for (id, _) in CARD_TITLES {
            trial.app.view.select(id);
            frame(&mut trial, &ctx, egui::vec2(60.0, 40.0), Vec::new());
        }
    }
}

#[test]
fn the_title_of_every_card_is_visible_from_480_points_width() {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        for size in [
            egui::vec2(480.0, 320.0),
            egui::vec2(720.0, 480.0),
            egui::vec2(900.0, 650.0),
            egui::vec2(1240.0, 740.0),
            egui::vec2(1920.0, 1080.0),
        ] {
            let ctx = context(theme);
            let mut trial = Window::trial(NOW);
            for (id, title) in CARD_TITLES {
                trial.app.view.select(id);
                let texts = frame(&mut trial, &ctx, size, Vec::new());
                let edge = panel_left(size);
                assert!(
                    shows(&texts, title, |rect| rect.left() >= edge),
                    "{title:?} is not in the details panel at {size:?} in {theme:?}"
                );
                // In a narrower window the details cover the canvas.
                if size.x >= COVER_BELOW {
                    assert!(
                        shows(&texts, title, |rect| {
                            rect.right() <= edge && rect.top() > BARS_BOTTOM
                        }),
                        "{title:?} is not on the canvas at {size:?} in {theme:?}"
                    );
                }
            }
        }
    }
}

#[test]
fn a_low_window_keeps_the_menu_free() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let texts = frame(&mut trial, &ctx, egui::vec2(1000.0, 320.0), Vec::new());
    place(&texts, "Manage Agent Hub", true);
    assert!(!texts.iter().any(|(text, _)| text == "Other AI programs"));
}

#[test]
fn scrolled_steps_stay_below_the_head_of_the_details() {
    const HEAD_BOTTOM: f32 = BARS_BOTTOM + 52.0;
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    // So low that the first steps scroll out at the top.
    let size = egui::vec2(1240.0, BARS_BOTTOM + 160.0 + bars::STATUS_HEIGHT);
    let over_panel = pos2(size.x - PANEL_WIDTH / 2.0, BARS_BOTTOM + 110.0);
    let step = |texts: &[(String, Rect)], wanted: &str| {
        let found = texts.iter().find(|(text, _)| text == wanted);
        found.expect("the step is laid out").1
    };
    let mut texts = frame(&mut trial, &ctx, size, Vec::new());
    for _ in 0..60 {
        let wheel = egui::Event::MouseWheel {
            unit: egui::MouseWheelUnit::Point,
            delta: egui::vec2(0.0, -40.0),
            phase: egui::TouchPhase::Move,
            source: egui::MouseWheelSource::Unknown,
            modifiers: egui::Modifiers::NONE,
        };
        let events = vec![egui::Event::PointerMoved(over_panel), wheel];
        texts = frame(&mut trial, &ctx, size, events);
    }
    let last = step(&texts, "edit src/checkout/form.css");
    assert!(
        last.is_positive() && last.bottom() <= size.y - bars::STATUS_HEIGHT,
        "scrolled to the end: {last:?}"
    );
    let second = step(&texts, "write src/checkout/form.js");
    assert!(
        !second.is_positive() || second.top() >= HEAD_BOTTOM,
        "painted over the head at {second:?}"
    );
}

#[test]
fn t_toggles_between_dark_and_light() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(ctx.theme(), egui::Theme::Dark);

    // The theme comes back as the hub's answer in the next frame.
    frame(&mut trial, &ctx, WIDE, key(egui::Key::T));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(ctx.theme(), egui::Theme::Light);
    place(&texts, "Find the payment code", false);

    frame(&mut trial, &ctx, WIDE, key(egui::Key::T));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(ctx.theme(), egui::Theme::Dark);
    place(&texts, "Find the payment code", false);
}

#[test]
fn s_shows_the_samples_and_letters_typed_there_stay_letters() {
    let ctx = context(egui::Theme::Dark);
    let size = egui::vec2(1240.0, 1420.0);
    let mut trial = Window::trial(NOW);
    let sheet = frame(&mut trial, &ctx, size, key(egui::Key::S));
    assert!(!shows(&sheet, "Chats", |_| true));
    let field = find(&sheet, "checkout", false).center();
    click_at(&mut trial, &ctx, size, field);
    let mut typed = key(egui::Key::T);
    typed.push(egui::Event::Text("t".to_owned()));
    typed.extend(key(egui::Key::S));
    typed.push(egui::Event::Text("s".to_owned()));
    let sheet = frame(&mut trial, &ctx, size, typed);
    assert!(sheet.iter().any(|(text, _)| text.contains("ts")));
    assert_eq!(ctx.theme(), egui::Theme::Dark);
    click_at(&mut trial, &ctx, size, Pos2::new(5.0, 5.0));
    let canvas = frame(&mut trial, &ctx, size, key(egui::Key::S));
    assert!(shows(&canvas, "Chats", |_| true));
}

#[test]
fn ctrl_and_a_digit_set_the_scale_on_the_following_frames() {
    for native_scale in [None, Some(1.25)] {
        let ctx = context(egui::Theme::Dark);
        let mut trial = Window::trial(NOW);
        let texts = painted(&mut trial, &ctx, WIDE, Vec::new(), native_scale).texts;
        place(&texts, "Find the payment code", false);
        for (digit, expected) in [
            (egui::Key::Num1, 1.0),
            (egui::Key::Num2, 1.25),
            (egui::Key::Num3, 1.5),
        ] {
            let keys = key_with(digit, egui::Modifiers::COMMAND);
            painted(&mut trial, &ctx, WIDE, keys, native_scale);
            let texts = painted(&mut trial, &ctx, WIDE, Vec::new(), native_scale).texts;
            assert_eq!(
                ctx.pixels_per_point(),
                expected,
                "native scale {native_scale:?}"
            );
            // Not the title of a card: a larger scale leaves less room, and small cards have none.
            place(&texts, "Canvas", false);
        }
    }
}

#[test]
fn a_click_on_the_architects_crew_badge_shows_its_helper() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    let hammer = crew_badge(&texts, icon::HAMMER);

    click_at(&mut trial, &ctx, ROOMY, hammer);
    assert_eq!(trial.app.view.selected(), Some("call:form"));

    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    let edge = panel_left(ROOMY);
    assert!(
        shows(&texts, "Asked by", |rect| rect.left() >= edge),
        "the details panel does not show the helper content"
    );
}

#[test]
fn a_press_on_a_crew_badge_never_drags_its_card() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    let hammer = crew_badge(&texts, icon::HAMMER);
    let button = egui::PointerButton::Primary;
    let away = hammer + egui::vec2(60.0, 90.0);

    frame(
        &mut trial,
        &ctx,
        ROOMY,
        vec![
            egui::Event::PointerMoved(hammer),
            press(hammer, button, true),
        ],
    );
    frame(
        &mut trial,
        &ctx,
        ROOMY,
        vec![egui::Event::PointerMoved(away)],
    );
    let texts = frame(&mut trial, &ctx, ROOMY, vec![press(away, button, false)]);
    assert_eq!(crew_badge(&texts, icon::HAMMER), hammer);
    assert_eq!(trial.app.view.selected(), None);
}

#[test]
fn a_right_click_on_a_crew_badge_opens_the_menu_of_its_card() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    let hammer = crew_badge(&texts, icon::HAMMER);
    let button = egui::PointerButton::Secondary;

    frame(
        &mut trial,
        &ctx,
        ROOMY,
        vec![
            egui::Event::PointerMoved(hammer),
            press(hammer, button, true),
        ],
    );
    frame(&mut trial, &ctx, ROOMY, vec![press(hammer, button, false)]);
    assert!(trial.app.canvas.menu_open());
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    place(&texts, "Hide helpers", false);
}

#[test]
fn escape_and_tab_close_a_cards_menu_and_give_the_card_the_keyboard_back() {
    for closing in [
        key(egui::Key::Escape),
        key(egui::Key::Tab),
        key_with(egui::Key::Tab, egui::Modifiers::SHIFT),
    ] {
        let ctx = context(egui::Theme::Dark);
        let mut trial = Window::trial(NOW);
        let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
        click_at(
            &mut trial,
            &ctx,
            WIDE,
            place(&texts, "Find the payment code", false),
        );
        frame(&mut trial, &ctx, WIDE, Vec::new());
        let card = ctx.memory(|memory| memory.focused());
        assert!(card.is_some(), "a clicked card has the keyboard");
        frame(
            &mut trial,
            &ctx,
            WIDE,
            key_with(egui::Key::F10, egui::Modifiers::SHIFT),
        );
        frame(&mut trial, &ctx, WIDE, Vec::new());
        assert!(trial.app.canvas.menu_open());
        assert_ne!(ctx.memory(|memory| memory.focused()), card);

        frame(&mut trial, &ctx, WIDE, closing.clone());
        frame(&mut trial, &ctx, WIDE, Vec::new());
        assert!(!trial.app.canvas.menu_open(), "{closing:?}");
        assert_eq!(ctx.memory(|memory| memory.focused()), card, "{closing:?}");
        assert_eq!(
            trial.app.view.selected(),
            Some("call:reader"),
            "{closing:?}"
        );
    }
}

#[test]
fn a_menu_does_not_outlive_the_canvas_when_the_details_cover_it() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    click_at(
        &mut trial,
        &ctx,
        WIDE,
        place(&texts, "Find the payment code", false),
    );
    frame(
        &mut trial,
        &ctx,
        WIDE,
        key_with(egui::Key::F10, egui::Modifiers::SHIFT),
    );
    assert!(trial.app.canvas.menu_open());

    frame(
        &mut trial,
        &ctx,
        egui::vec2(COVER_BELOW - 1.0, 600.0),
        Vec::new(),
    );
    assert!(!trial.app.canvas.menu_open());
}

#[test]
fn the_top_bar_says_the_newest_thing_and_at_last_that_the_connection_is_lost() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let failed = |message: &str| crate::client::ClientEvent::Response {
        request: crate::client::Request::Manager,
        result: Err(message.to_owned()),
    };
    trial
        .app
        .handle_event(failed("The manager did not start."), NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "The manager did not start.", false);

    trial.app.show_note("Copied.", false, NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Copied.", false);

    let lost = crate::client::ClientEvent::Disconnected { retry_in_ms: 1000 };
    trial.app.handle_event(lost, NOW);
    trial.app.follow_hub(&ctx, NOW + 60_000.0);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Connection lost. Trying again…", false);
}

#[test]
fn a_click_below_a_sidebar_badge_still_selects_the_helper() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.select("call:reader");
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let hammer = find(&texts, icon::HAMMER.glyph, true);
    let badge_top = hammer.center().y - badge::CREW_BADGE / 2.0;
    let at = pos2(
        hammer.center().x + badge::CREW_BADGE / 2.0 - 2.0,
        badge_top + 25.0,
    );

    click_at(&mut trial, &ctx, WIDE, at);
    assert_eq!(trial.app.view.selected(), Some("call:form"));
    assert_ne!(trial.app.view.selected(), Some("session:claude:shop"));
}

#[test]
fn the_close_button_closes_the_details_and_a_card_click_opens_it_again() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let close = place(&texts, icon::CLOSE.glyph, false);
    click_at(&mut trial, &ctx, WIDE, close);
    assert_eq!(trial.app.view.selected(), None);

    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let card = place(&texts, "Find the payment code", false);
    click_at(&mut trial, &ctx, WIDE, card);
    assert_eq!(trial.app.view.selected(), Some("call:reader"));

    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let edge = panel_left(WIDE);
    assert!(
        shows(&texts, "Asked by", |rect| rect.left() >= edge),
        "the details panel did not open again"
    );
}

#[test]
fn the_sidebar_chat_titles_stay_visible_from_480_to_740() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let mut missing = Vec::new();
    for height in (480..=740).step_by(20) {
        let size = egui::vec2(WIDE.x, height as f32);
        let texts = frame(&mut trial, &ctx, size, Vec::new());
        for title in CHAT_TITLES {
            if !shows(&texts, title, |rect| rect.left() < SIDEBAR_WIDTH) {
                missing.push(format!("{title:?} at height {height}"));
            }
        }
        if height == 740
            && !shows(&texts, "Other AI programs", |rect| {
                rect.left() < SIDEBAR_WIDTH
            })
        {
            missing.push("Other AI programs at height 740".to_owned());
        }
    }
    assert!(
        missing.is_empty(),
        "not visible in the sidebar: {}",
        missing.join(", ")
    );
}

fn copy_button_at(texts: &[(String, Rect)], heading: &str, size: egui::Vec2) -> Pos2 {
    let edge = panel_left(size);
    let heading_rect = texts
        .iter()
        .find(|(text, rect)| text == heading && rect.is_positive() && rect.left() >= edge)
        .map(|(_, rect)| *rect)
        .unwrap_or_else(|| panic!("{heading:?} is not visible in the details panel"));
    texts
        .iter()
        .filter(|(text, rect)| text == "Copy" && rect.is_positive() && rect.left() >= edge)
        .map(|(_, rect)| rect.center())
        .find(|center| (center.y - heading_rect.center().y).abs() <= 2.0)
        .unwrap_or_else(|| panic!("no Copy button beside {heading:?}"))
}

#[test]
fn the_copy_buttons_put_their_section_on_the_clipboard() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let state = trial.app.state.visible();
    let call = state.call("form").expect("the form call exists");
    let lines = call
        .items
        .iter()
        .flat_map(|item| [&item.text, &item.detail]);
    let lines: Vec<&str> = lines
        .map(String::as_str)
        .filter(|line| !line.is_empty())
        .collect();
    let expected_steps = lines.join("\n");
    let expected_prompt = call.info.prompt.clone();
    assert!(expected_steps.lines().count() > 1);

    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let at = copy_button_at(&texts, "Steps", WIDE);
    let copied = painted(&mut trial, &ctx, WIDE, click(at), None).copied;
    assert_eq!(copied, vec![expected_steps]);

    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let at = copy_button_at(&texts, "Prompt", WIDE);
    let copied = painted(&mut trial, &ctx, WIDE, click(at), None).copied;
    assert_eq!(copied, vec![expected_prompt]);
}

fn add_helpers(trial: &mut Window) {
    let more = demo::more_helpers(trial.app.state.visible(), NOW);
    trial.hear(more, NOW);
}

const SIZES: [egui::Vec2; 12] = [
    egui::vec2(480.0, 320.0),
    egui::vec2(560.0, 420.0),
    egui::vec2(720.0, 480.0),
    egui::vec2(819.0, 600.0),
    egui::vec2(820.0, 600.0),
    egui::vec2(900.0, 650.0),
    egui::vec2(959.0, 700.0),
    egui::vec2(960.0, 700.0),
    egui::vec2(1040.0, 700.0),
    egui::vec2(1180.0, 760.0),
    egui::vec2(1920.0, 1080.0),
    egui::vec2(2560.0, 1300.0),
];

#[test]
fn no_bar_covers_a_card_at_any_size_with_the_details_open_or_closed() {
    for more in [0, 6] {
        for size in SIZES {
            for mode in [Mode::Expanded, Mode::Icons, Mode::Hidden] {
                for selected in [None, Some(demo::FIRST_SELECTED)] {
                    let ctx = context(egui::Theme::Dark);
                    let mut trial = Window::trial(NOW);
                    for _ in 0..more {
                        add_helpers(&mut trial);
                    }
                    match selected {
                        Some(id) => trial.app.view.select(id),
                        None => trial.app.view.clear_selection(),
                    }
                    trial.was_narrow = size.x < FOLD_BELOW;
                    trial.app.sidebar = mode;
                    let case = format!("{size:?}, {mode:?}, {selected:?}, {more} times more");
                    painted(&mut trial, &ctx, size, Vec::new(), None);
                    let canvas = painted(&mut trial, &ctx, size, Vec::new(), None).canvas;
                    if selected.is_some() && size.x < COVER_BELOW {
                        assert_eq!(canvas, None, "the canvas is behind the details at {case}");
                        continue;
                    }
                    let (canvas, cards) = canvas.expect("the canvas is there");
                    let left = match mode {
                        Mode::Expanded => sidebar::WIDTH,
                        Mode::Icons => sidebar::FOLDED_WIDTH,
                        Mode::Hidden => 0.0,
                    };
                    assert_eq!(canvas.left_top(), pos2(left, BARS_BOTTOM), "{case}");
                    assert_eq!(canvas.bottom(), size.y - bars::STATUS_HEIGHT, "{case}");
                    let is_beside = canvas.right() <= size.x - PANEL_MIN_WIDTH;
                    assert_eq!(is_beside, selected.is_some(), "{canvas:?} at {case}");
                    assert!(canvas.width() >= 236.0, "{canvas:?} at {case}");
                    assert!(cards.is_positive(), "there are no cards at {case}");
                    assert!(
                        canvas.contains_rect(cards),
                        "the cards at {cards:?} reach out of {canvas:?} at {case}"
                    );
                }
            }
        }
    }
}

#[test]
fn a_narrow_window_folds_the_sidebar_once_and_a_wide_one_opens_it_again() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let mode_at = |trial: &mut Window, width: f32| {
        frame(trial, &ctx, egui::vec2(width, 700.0), Vec::new());
        trial.app.sidebar
    };
    assert_eq!(mode_at(&mut trial, 960.0), Mode::Expanded);
    assert_eq!(mode_at(&mut trial, 959.0), Mode::Icons);
    trial.app.sidebar = Mode::Expanded;
    assert_eq!(mode_at(&mut trial, 900.0), Mode::Expanded, "folded twice");
    assert_eq!(mode_at(&mut trial, 1000.0), Mode::Expanded);
    assert_eq!(mode_at(&mut trial, 500.0), Mode::Icons);
    assert_eq!(mode_at(&mut trial, 1000.0), Mode::Expanded);
    trial.app.sidebar = Mode::Hidden;
    assert_eq!(mode_at(&mut trial, 500.0), Mode::Hidden);
    assert_eq!(mode_at(&mut trial, 1000.0), Mode::Hidden);
}

#[test]
fn buttons_and_ctrl_b_lead_through_all_three_sidebars() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let fold = place(&texts, icon::SIDEBAR.glyph, true);
    click_at(&mut trial, &ctx, WIDE, fold);
    assert_eq!(trial.app.sidebar, Mode::Icons);
    let mut folded = Window::trial(NOW);
    folded.app.sidebar = Mode::Icons;
    let texts = frame(&mut folded, &ctx, WIDE, Vec::new());
    let open = place(&texts, icon::SIDEBAR.glyph, true);
    click_at(&mut folded, &ctx, WIDE, open);
    assert_eq!(
        folded.app.sidebar,
        Mode::Expanded,
        "not hidden, its next state"
    );
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let hide = place(&texts, icon::CARET_LEFT.glyph, true);
    click_at(&mut trial, &ctx, WIDE, hide);
    assert_eq!(trial.app.sidebar, Mode::Hidden);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let show = place(&texts, icon::SIDEBAR.glyph, true);
    click_at(&mut trial, &ctx, WIDE, show);
    assert_eq!(trial.app.sidebar, Mode::Expanded);
    for expected in [Mode::Icons, Mode::Hidden, Mode::Expanded] {
        let keys = key_with(egui::Key::B, egui::Modifiers::COMMAND);
        frame(&mut trial, &ctx, WIDE, keys);
        assert_eq!(trial.app.sidebar, expected);
    }
}

#[test]
fn the_folded_sidebar_still_opens_pages_and_chats() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let size = egui::vec2(900.0, 650.0);
    let texts = frame(&mut trial, &ctx, size, Vec::new());
    assert!(!shows(&texts, "Chats", |_| true));
    let crowns: Vec<_> = texts
        .iter()
        .filter(|(text, rect)| {
            text == icon::CROWN.glyph && rect.right() < sidebar::FOLDED_WIDTH && rect.is_positive()
        })
        .collect();
    assert_eq!(crowns.len(), 2, "one badge for each chat");
    click_at(&mut trial, &ctx, size, crowns[1].1.center());
    assert_eq!(trial.app.view.selected(), Some("session:codex:docs"));

    let settings = place(&texts, icon::GEAR.glyph, true);
    click_at(&mut trial, &ctx, size, settings);
    assert!(trial.app.page == Page::Settings);
    let texts = frame(&mut trial, &ctx, size, Vec::new());
    assert!(shows(&texts, "Open the window", |_| { true }));
    let has_canvas_parts = texts.iter().any(|(text, _)| {
        text == "Find a card (/)" || text == "Auto-fit on" || text == "Find the payment code"
    });
    assert!(!has_canvas_parts);
}

#[test]
fn a_slash_starts_a_search_and_escape_ends_it_before_the_details() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let mut slash = key(egui::Key::Slash);
    slash.insert(1, egui::Event::Text("/".to_owned()));
    frame(&mut trial, &ctx, WIDE, slash);
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let typed = vec![egui::Event::Text("payment".to_owned())];
    frame(&mut trial, &ctx, WIDE, typed);
    assert_eq!(trial.query, "payment");
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(
        shows(&texts, "2 of 6 cards", |_| true),
        "the count of matches"
    );

    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    assert_eq!(trial.query, "");
    assert_eq!(trial.app.view.selected(), Some(demo::FIRST_SELECTED));
    // Another page has nothing selected that Escape could clear.
    trial.app.page = Page::Tools;
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    trial.app.page = Page::Canvas;
    assert_eq!(trial.app.view.selected(), Some(demo::FIRST_SELECTED));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    assert_eq!(trial.app.view.selected(), None);
}

#[test]
fn enter_in_the_search_opens_the_first_card_that_fits() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.focus_search = true;
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let typed = vec![egui::Event::Text("payment code".to_owned())];
    frame(&mut trial, &ctx, WIDE, typed);
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Enter));
    assert_eq!(trial.app.view.selected(), Some("call:reader"));
}

#[test]
fn zooming_ends_auto_fit_and_fitting_starts_it_again() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let fitted = trial.app.canvas.zoom_percent();
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Minus));
    assert!(!trial.app.canvas.is_following());
    let smaller = trial.app.canvas.zoom_percent();
    let expected = f64::from(fitted) / ZOOM_STEP;
    assert!((f64::from(smaller) - expected).abs() <= 1.0, "{smaller}%");
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let percent = format!("{smaller}%");
    assert!(shows(&texts, &percent, |rect| rect.bottom() < bars::TOP_HEIGHT));
    assert!(shows(&texts, "Auto-fit off", |_| true));
    frame(&mut trial, &ctx, egui::vec2(700.0, 500.0), Vec::new());
    assert_eq!(
        trial.app.canvas.zoom_percent(),
        smaller,
        "a smaller window must not zoom"
    );
    frame(&mut trial, &ctx, WIDE, key(egui::Key::F));
    assert!(trial.app.canvas.is_following());
    assert_eq!(trial.app.canvas.zoom_percent(), fitted);
}

#[test]
fn what_is_shown_changes_the_canvas_but_not_the_chats() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Num2));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!shows(&texts, "Find the payment code", |_| true));
    assert!(shows(&texts, "Build the checkout form", |_| true));
    for title in CHAT_TITLES {
        assert!(shows(&texts, title, |rect| rect.left() < SIDEBAR_WIDTH));
    }
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Num3));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(shows(&texts, "Find the payment code", |_| true));

    let clear = place(&texts, icon::CLEAR.glyph, false);
    click_at(&mut trial, &ctx, WIDE, clear);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!shows(&texts, "Find the payment code", |_| true));
    assert!(shows(&texts, "Build the checkout form", |_| true));
}

#[test]
fn the_shortcuts_open_with_their_key_and_close_before_the_details() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let is_open = |texts: &[(String, Rect)]| shows(texts, "Keyboard shortcuts", |_| true);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!is_open(&texts));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Questionmark));
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(is_open(&texts));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::P));
    assert!(
        trial.app.page == Page::Canvas,
        "a key reached the window behind"
    );
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!is_open(&texts));
    assert_eq!(trial.app.view.selected(), Some(demo::FIRST_SELECTED));
}

#[test]
fn the_keyboard_stays_in_the_shortcuts_dialog_and_comes_back() {
    use egui::Key;
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let mut press = |keys: &[Key]| {
        for &one in keys {
            frame(&mut trial, &ctx, WIDE, key(one));
        }
        for _ in 0..3 {
            frame(&mut trial, &ctx, WIDE, Vec::new());
        }
        let focused = ctx.memory(|memory| memory.focused());
        (trial.shortcuts.is_open(), trial.app.page, focused)
    };
    // The button that folds the sidebar, Canvas, and then the page that Enter would open.
    let (_, _, behind) = press(&[Key::Tab, Key::Tab, Key::Tab]);
    assert!(behind.is_some());
    for keys in [
        &[Key::Enter][..],
        &[Key::Space],
        &[Key::Escape],
        &[Key::Tab, Key::ArrowDown, Key::Tab, Key::Enter],
    ] {
        let (is_open, _, focused) = press(&[Key::Questionmark]);
        assert!(is_open && focused != behind);
        assert_eq!(press(keys), (false, Page::Canvas, behind), "{keys:?}");
    }
    assert_eq!(press(&[Key::Enter]).1, Page::Presets);
}

#[test]
fn a_typed_question_mark_opens_the_shortcuts_only_outside_the_search_field() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    frame(&mut trial, &ctx, WIDE, Vec::new());
    frame(
        &mut trial,
        &ctx,
        WIDE,
        vec![egui::Event::Text("?".to_owned())],
    );
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(shows(&texts, "Keyboard shortcuts", |_| true));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    frame(&mut trial, &ctx, WIDE, Vec::new());
    frame(&mut trial, &ctx, WIDE, Vec::new());

    let mut slash = key(egui::Key::Slash);
    slash.insert(1, egui::Event::Text("/".to_owned()));
    frame(&mut trial, &ctx, WIDE, slash);
    frame(&mut trial, &ctx, WIDE, Vec::new());
    frame(
        &mut trial,
        &ctx,
        WIDE,
        vec![egui::Event::Text("?".to_owned())],
    );
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(trial.query, "?");
    assert!(!shows(&texts, "Keyboard shortcuts", |_| true));
}

#[test]
fn shift_and_2_does_not_change_what_is_shown() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Find the payment code", false);
    let mode = trial.app.shown_mode();
    frame(
        &mut trial,
        &ctx,
        WIDE,
        key_with(egui::Key::Num2, egui::Modifiers::SHIFT),
    );
    assert_eq!(trial.app.shown_mode(), mode);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Find the payment code", false);
    place(&texts, "Build the checkout form", false);
}

#[test]
fn a_dropped_selected_card_clears_the_selection_and_keeps_the_chat() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(trial.app.view.selected(), Some("call:form"));
    place(&texts, "Add a checkout page with saved cards", false);
    trial.hear(vec![StreamMessage::Drop(vec!["form".to_owned()])], NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(trial.app.view.selected(), None);
    place(&texts, "Add a checkout page with saved cards", false);
    place(&texts, "Find the payment code", false);
    assert!(!shows(&texts, "Build the checkout form", |_| true));
}

#[test]
fn moving_the_canvas_ends_auto_fit_without_a_change_of_zoom() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    let Painted { texts, canvas, .. } = painted(&mut trial, &ctx, WIDE, Vec::new(), None);
    let (canvas, _) = canvas.expect("the canvas is painted");
    assert!(shows(&texts, "Auto-fit on", |_| true));
    let zoom = trial.app.canvas.zoom_percent();
    let start = canvas.left_top() + egui::vec2(8.0, 8.0);
    let button = |pos: Pos2, pressed: bool| egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    };
    frame(
        &mut trial,
        &ctx,
        WIDE,
        vec![egui::Event::PointerMoved(start), button(start, true)],
    );
    let end = start + egui::vec2(40.0, 24.0);
    frame(&mut trial, &ctx, WIDE, vec![egui::Event::PointerMoved(end)]);
    assert!(
        !trial.app.canvas.is_following(),
        "moving the canvas ends auto-fit"
    );
    assert_eq!(
        trial.app.canvas.zoom_percent(),
        zoom,
        "moving the canvas zooms"
    );
    let texts = frame(&mut trial, &ctx, WIDE, vec![button(end, false)]);
    assert!(shows(&texts, "Auto-fit off", |_| true));
}

#[test]
fn the_update_button_stays_below_the_manager_row_at_every_height() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let update = hub_protocol::UpdateStatus {
        available: true,
        current_version: "0.9.0".to_owned(),
        latest_version: Some("0.10.0".to_owned()),
        latest_tag: None,
        release_url: None,
        packaged: true,
        checked_at: Some(NOW),
        message: String::new(),
        warning: None,
    };
    trial.hear(vec![StreamMessage::Update(Some(update))], NOW);
    for mode in [Mode::Expanded, Mode::Icons] {
        trial.app.sidebar = mode;
        for height in (320..=760).step_by(4) {
            let size = egui::vec2(WIDE.x, height as f32);
            let texts = frame(&mut trial, &ctx, size, Vec::new());
            let case = format!("{mode:?} at height {height}");
            let wrench = find(&texts, icon::WRENCH.glyph, true);
            let update = find(&texts, icon::UPDATE.glyph, true);
            assert!(
                update.top() > wrench.bottom(),
                "the update button at {update:?} touches the manager row at {wrench:?} ({case})"
            );
            if mode == Mode::Expanded {
                let text = find(&texts, "Update to 0.10.0", true);
                assert!(
                    text.top() > wrench.bottom(),
                    "the update text at {text:?} touches the manager row at {wrench:?} ({case})"
                );
            }
            if let Some((_, chats)) = texts.iter().find(|(text, rect)| {
                text == "Chats" && rect.is_positive() && rect.left() < SIDEBAR_WIDTH
            }) {
                assert!(
                    !update.intersect(*chats).is_positive(),
                    "the update button at {update:?} overlaps Chats at {chats:?} ({case})"
                );
            }
        }
    }
}

#[test]
fn update_progress_replaces_the_update_button_and_cannot_be_clicked() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let progress = hub_protocol::UpdateProgress {
        stage: "Downloading…".to_owned(),
        percent: Some(40),
    };
    trial.hear(
        vec![
            StreamMessage::Update(Some(available_update())),
            StreamMessage::UpdateProgress(Some(progress.clone())),
        ],
        NOW,
    );
    let in_sidebar = |rect: &Rect| rect.left() < SIDEBAR_WIDTH;
    let Painted { texts, rects, .. } = painted(&mut trial, &ctx, WIDE, Vec::new(), None);
    assert!(shows(&texts, "Downloading…", in_sidebar));
    assert!(shows(&texts, "40%", in_sidebar));
    assert!(!shows(&texts, "Update to 0.10.0", in_sidebar));
    assert!(!shows(&texts, icon::UPDATE.glyph, in_sidebar));
    let card = update_progress_card(&rects, SIDEBAR_WIDTH)
        .expect("the progress indicator is painted instead of the button");
    click_at(&mut trial, &ctx, WIDE, card.center());
    assert_eq!(
        trial.app.busy(),
        None,
        "the progress indicator does not start an update"
    );
    assert_eq!(trial.app.active_update_progress(), Some(progress));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(shows(&texts, "Downloading…", in_sidebar));
    assert!(!shows(&texts, "Update to 0.10.0", in_sidebar));

    trial.hear(vec![StreamMessage::UpdateProgress(None)], NOW);
    let Painted { texts, rects, .. } = painted(&mut trial, &ctx, WIDE, Vec::new(), None);
    assert!(shows(&texts, "Update to 0.10.0", in_sidebar));
    assert!(shows(&texts, icon::UPDATE.glyph, in_sidebar));
    assert!(!shows(&texts, "Downloading…", in_sidebar));
    assert_eq!(update_progress_card(&rects, SIDEBAR_WIDTH), None);
}

#[test]
fn update_progress_never_overlaps_the_manager_row_at_key_heights() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.hear(
        vec![
            StreamMessage::Update(Some(available_update())),
            StreamMessage::UpdateProgress(Some(hub_protocol::UpdateProgress {
                stage: "Downloading…".to_owned(),
                percent: Some(40),
            })),
        ],
        NOW,
    );
    for mode in [Mode::Expanded, Mode::Icons] {
        trial.app.sidebar = mode;
        let sidebar_width = if mode == Mode::Icons {
            sidebar::FOLDED_WIDTH
        } else {
            SIDEBAR_WIDTH
        };
        for height in [320.0_f32, 330.0, 340.0, 600.0] {
            let size = egui::vec2(WIDE.x, height);
            let case = format!("{mode:?} at height {height}");
            let Painted { texts, rects, .. } = painted(&mut trial, &ctx, size, Vec::new(), None);
            let card = update_progress_card(&rects, sidebar_width)
                .unwrap_or_else(|| panic!("progress indicator is not painted ({case})"));
            let wrench = find(&texts, icon::WRENCH.glyph, true);
            assert!(
                !card.intersect(wrench).is_positive(),
                "progress card {card:?} overlaps the manager icon {wrench:?} ({case})"
            );
            assert!(
                card.top() >= wrench.bottom(),
                "progress card {card:?} is not below the manager icon {wrench:?} ({case})"
            );
            if mode == Mode::Expanded {
                let label = find(&texts, "Manage Agent Hub", true);
                assert!(
                    !card.intersect(label).is_positive(),
                    "progress card {card:?} overlaps Manage Agent Hub {label:?} ({case})"
                );
                assert!(
                    card.top() >= label.bottom(),
                    "progress card {card:?} is not below Manage Agent Hub {label:?} ({case})"
                );
            }
        }
    }
}

/// What the page's own JavaScript says, from `rust/fixtures/generate.mjs`.
const FRAME: &str = include_str!("../../../../fixtures/frame.json");

#[test]
fn crew_strips_filters_and_menus_are_the_same_as_on_the_page() {
    #[derive(serde::Deserialize)]
    struct Helper {
        id: String,
        status: String,
        running: bool,
    }
    #[derive(serde::Deserialize)]
    struct Case {
        crew: Vec<Helper>,
        most: usize,
        selected: Option<String>,
        shown: Vec<usize>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Member {
        status: String,
        started_at: f64,
        #[serde(default)]
        steps: f64,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Team {
        chat: Member,
        crew: Vec<Member>,
        is_done: bool,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Join {
        kind: String,
        age_ms: f64,
        has_just_joined: bool,
    }
    #[derive(serde::Deserialize)]
    struct Frame {
        crews: Vec<Case>,
        teams: Vec<Team>,
        joins: Vec<Join>,
        filters: Vec<String>,
        #[serde(rename = "crewLabels")]
        crew_labels: Vec<CrewLabel>,
        signs: Vec<Sign>,
    }
    #[derive(serde::Deserialize)]
    struct Sign {
        id: String,
        label: String,
        icon: String,
        key: String,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CrewLabel {
        role: String,
        #[serde(default)]
        title: String,
        #[serde(default)]
        status_text: String,
        expected: String,
    }
    let frame: Frame = serde_json::from_str(FRAME).expect("the fixture is readable");
    let trees = made_up_state().canvas_trees(ShowMode::All, NOW);
    assert!(frame.crews.len() >= 200);
    for case in &frame.crews {
        let nodes: Vec<Node> = case
            .crew
            .iter()
            .map(|helper| Node {
                id: helper.id.clone(),
                status: status_of(&helper.status),
                running: helper.running,
                ..trees[0].nodes[0].clone()
            })
            .collect();
        let crew: Vec<&Node> = nodes.iter().collect();
        let shown = badge::crew_shown(&crew, case.most, case.selected.as_deref());
        let shown: Vec<usize> = shown.iter().map(|node| node.id.parse().unwrap()).collect();
        assert_eq!(shown, case.shown, "most {}, {:?}", case.most, case.selected);
    }
    let member = |member: &Member| Node {
        status: status_of(&member.status),
        started_at: member.started_at,
        steps: member.steps,
        ..trees[0].nodes[0].clone()
    };
    assert!(frame.teams.iter().filter(|team| team.is_done).count() >= 20);
    for (index, team) in frame.teams.iter().enumerate() {
        let nodes: Vec<Node> = team.crew.iter().map(member).collect();
        let crew: Vec<&Node> = nodes.iter().collect();
        let is_done = badge::is_team_done(&member(&team.chat), &crew);
        assert_eq!(is_done, team.is_done, "team {index}");
    }
    assert_eq!(frame.joins.len(), 8);
    for join in &frame.joins {
        let node = Node {
            role: match join.kind.as_str() {
                "session" => NodeRole::Architect,
                _ => NodeRole::Reader,
            },
            started_at: 10_000.0 - join.age_ms,
            ..trees[0].nodes[0].clone()
        };
        let has_just_joined = badge::has_just_joined(&node, 10_000.0);
        assert_eq!(has_just_joined, join.has_just_joined, "{} ms", join.age_ms);
    }
    assert_eq!(frame.crew_labels.len(), 48);
    for case in &frame.crew_labels {
        let node = Node {
            role: role_of(&case.role),
            title: case.title.clone(),
            status_text: case.status_text.clone(),
            ..trees[0].nodes[0].clone()
        };
        assert_eq!(
            badge::spoken(&node),
            case.expected,
            "{:?} {:?} {:?}",
            case.role,
            case.title,
            case.status_text
        );
    }
    let filters = bars::FILTERS.map(FilterPill::label);
    assert_eq!(filters.as_slice(), frame.filters);
    let menu_ids = [
        MenuId::Open,
        MenuId::Collapse,
        MenuId::Pin,
        MenuId::Reset,
        MenuId::Highlight,
        MenuId::Copy,
        MenuId::CopyText,
        MenuId::Update,
        MenuId::Close,
        MenuId::Reopen,
        MenuId::Arrange,
        MenuId::Fit,
        MenuId::Clear,
        MenuId::ClearRole,
        MenuId::ClearChats,
        MenuId::CloseAll,
    ];
    assert_eq!(frame.signs.len(), menu_ids.len() + 1, "two for collapse");
    for sign in &frame.signs {
        let is_it = |id: &MenuId| serde_json::to_value(id).unwrap() == sign.id;
        let id = menu_ids.into_iter().find(is_it);
        let here = canvas::menu_signs(&MenuItem {
            id: id.expect("the window has this entry"),
            label: sign.label.clone(),
            hint: None,
            value: None,
            colors: None,
            color: None,
        });
        let same_name = |(name, _): &&(&str, theme::Icon)| *name == sign.icon;
        let (_, icon) = icon::ALL.iter().find(same_name).expect("a known icon");
        assert_eq!(
            (here.icon.glyph, here.key),
            (icon.glyph, sign.key.as_str()),
            "{}",
            sign.id
        );
    }
}

#[test]
fn a_click_on_a_folded_away_helpers_crew_badge_selects_it_and_unfolds_its_chat() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    trial.app.view.toggle_collapse("session:claude:shop");
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    assert_eq!(
        trial.app.view.hidden_counts().get("session:claude:shop"),
        Some(&2)
    );
    assert!(!shows_on_canvas(&texts, "Build the checkout form", ROOMY));
    // The strip still shows both helpers while the chat is folded.
    let hammer = crew_badge(&texts, icon::HAMMER);
    let _book = crew_badge(&texts, icon::BOOK);

    click_at(&mut trial, &ctx, ROOMY, hammer);
    assert_eq!(trial.app.view.selected(), Some("call:form"));
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    assert!(
        trial.app.view.hidden_counts().is_empty(),
        "the chat did not unfold"
    );
    assert!(
        shows_on_canvas(&texts, "Build the checkout form", ROOMY),
        "the helper card is not back on the canvas"
    );
}

#[test]
fn a_click_on_the_selected_helpers_crew_badge_brings_its_card_into_view() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    assert_eq!(trial.app.view.selected(), Some("call:form"));
    let drawn = painted(&mut trial, &ctx, ROOMY, Vec::new(), None);
    let canvas = drawn.canvas.expect("the canvas is painted").0;
    let start = canvas.left_top() + egui::vec2(8.0, 8.0);
    let mut texts = drawn.texts;
    let mut left_view = false;
    for _ in 0..16 {
        drag_canvas(
            &mut trial,
            &ctx,
            ROOMY,
            start,
            start + egui::vec2(0.0, 60.0),
        );
        texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
        if !shows_on_canvas(&texts, "Build the checkout form", ROOMY) {
            left_view = true;
            break;
        }
    }
    assert!(left_view, "the helper card never left the view");
    assert!(
        !trial.app.canvas.is_following(),
        "panning turns auto-fit off"
    );
    assert!(
        shows_on_canvas(&texts, "Add a checkout page with saved cards", ROOMY),
        "the chat with the crew strip is still in view"
    );
    assert_eq!(trial.app.view.selected(), Some("call:form"));
    let hammer = crew_badge(&texts, icon::HAMMER);

    click_at(&mut trial, &ctx, ROOMY, hammer);
    assert_eq!(trial.app.view.selected(), Some("call:form"));
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    assert!(
        shows_on_canvas(&texts, "Build the checkout form", ROOMY),
        "the selected card is not back in view"
    );
    assert!(!trial.app.canvas.is_following());
}

#[test]
fn the_minimap_shows_only_when_the_setting_is_on_and_cards_are_out_of_view() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    let drawn = painted(&mut trial, &ctx, WIDE, Vec::new(), None);
    assert!(!drawn.minimap, "everything fits, so there is no minimap");
    assert!(shows(
        &drawn.texts,
        "Add a checkout page with saved cards",
        |rect| { rect.left() >= SIDEBAR_WIDTH && rect.top() > BARS_BOTTOM }
    ));
    let canvas = drawn.canvas.expect("the canvas is painted").0;
    let from = canvas.left_top() + egui::vec2(8.0, 8.0);
    drag_canvas(&mut trial, &ctx, WIDE, from, from + egui::vec2(120.0, 90.0));
    assert!(!trial.app.canvas.is_following());
    let drawn = painted(&mut trial, &ctx, WIDE, Vec::new(), None);
    assert!(
        drawn.minimap,
        "cards are outside the view and the setting is on"
    );

    let setting = |on: bool| {
        StreamMessage::from_value(
            &serde_json::json!({"type": "settings", "settings": {"minimap": on}}),
            NOW,
        )
        .expect("a settings message")
    };
    trial.hear(vec![setting(false)], NOW);
    let drawn = painted(&mut trial, &ctx, WIDE, Vec::new(), None);
    assert!(!drawn.minimap, "the setting is off");
    assert!(!trial.app.canvas.is_following(), "the view stayed panned");
    trial.hear(vec![setting(true)], NOW);
    let drawn = painted(&mut trial, &ctx, WIDE, Vec::new(), None);
    assert!(drawn.minimap, "the setting is on again");
}

#[test]
fn opening_and_closing_the_details_fits_the_cards_again_with_auto_fit_on() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let size = egui::vec2(1000.0, 800.0);
    trial.app.view.clear_selection();
    frame(&mut trial, &ctx, size, Vec::new());
    let without_details = trial.app.canvas.zoom_percent();
    assert!(trial.app.canvas.is_following());
    let texts = frame(&mut trial, &ctx, size, Vec::new());
    click_at(
        &mut trial,
        &ctx,
        size,
        place(&texts, "Find the payment code", false),
    );
    assert_eq!(trial.app.view.selected(), Some("call:reader"));
    // A second click may follow, so the card stays under the pointer for as long as that counts as a double-click.
    frame_at(&mut trial, &ctx, size, Vec::new(), NOW + 100.0);
    assert_eq!(trial.app.canvas.zoom_percent(), without_details);
    frame_at(&mut trial, &ctx, size, Vec::new(), NOW + 500.0);
    assert!(trial.app.canvas.is_following());
    let with_details = trial.app.canvas.zoom_percent();
    assert!(
        with_details < without_details,
        "the details take room beside the canvas: {with_details} vs {without_details}"
    );

    frame_at(&mut trial, &ctx, size, key(egui::Key::Escape), NOW + 500.0);
    assert_eq!(trial.app.view.selected(), None);
    frame_at(&mut trial, &ctx, size, Vec::new(), NOW + 510.0);
    assert!(trial.app.canvas.is_following());
    assert_eq!(
        trial.app.canvas.zoom_percent(),
        without_details,
        "closing the details fits the wider canvas again"
    );
}

#[test]
fn there_is_no_minimap_with_auto_fit_on_even_when_the_cards_cannot_fit() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    for _ in 0..6 {
        frame(&mut trial, &ctx, WIDE, key(egui::Key::N));
    }
    let size = egui::vec2(480.0, 200.0);
    frame(&mut trial, &ctx, size, Vec::new());
    let drawn = painted(&mut trial, &ctx, size, Vec::new(), None);
    assert!(trial.app.canvas.is_following());
    assert!(!drawn.minimap);

    trial.app.canvas.set_following(false);
    let drawn = painted(&mut trial, &ctx, size, Vec::new(), None);
    assert!(drawn.minimap, "the same cards have one without auto-fit");
}

#[test]
fn a_question_mark_closes_the_open_shortcuts_dialog_without_opening_it_again() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    frame(&mut trial, &ctx, WIDE, Vec::new());
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Questionmark));
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(shows(&texts, "Keyboard shortcuts", |_| true));
    assert!(trial.shortcuts.is_open());

    frame(&mut trial, &ctx, WIDE, key(egui::Key::Questionmark));
    assert!(!trial.shortcuts.is_open(), "? closed the dialog");
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(
        !shows(&texts, "Keyboard shortcuts", |_| true),
        "the same press opened the dialog again"
    );
    assert!(!trial.shortcuts.is_open());
}

const LOOK_PAGE: &str = include_str!("../../../../../src/harness-hub/page/index.html");

/// Where a text is on the canvas. The preset switch in the top bar has some of the same words.
fn below_the_bars(texts: &[(String, Rect)], wanted: &str) -> Option<Pos2> {
    let is_it = |(text, at): &&(String, Rect)| text == wanted && at.top() > 100.0;
    texts.iter().find(is_it).map(|(_, at)| at.center())
}

#[test]
fn the_empty_canvas_offers_the_pages_presets_and_saves_the_one_clicked() {
    let page: Vec<(&str, &str)> = LOOK_PAGE
        .lines()
        .filter_map(|line| {
            let rest = line.trim().strip_prefix(
                "<button type=\"button\" class=\"button is-plain\" data-empty-preset=\"",
            )?;
            let (preset, rest) = rest.split_once("\">")?;
            let (label, _) = rest.split_once("</button>")?;
            Some((preset, label))
        })
        .collect();
    let saved_as = |preset| json!(preset).as_str().unwrap_or_default().to_owned();
    let window = canvas::EMPTY_PRESETS.map(|(preset, label)| (saved_as(preset), label));
    let window: Vec<_> = window
        .iter()
        .map(|(id, label)| (id.as_str(), *label))
        .collect();
    assert_eq!(
        page, window,
        "the page and the window offer different presets"
    );

    let ctx = context(egui::Theme::Dark);
    let (handle, mut commands) = crate::client::test_handle();
    let mut trial = Window::new(ShellApp::new(handle, None, None, false));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(shows(&texts, canvas::NO_CHATS_TEXT.0, |_| true));
    for (_, label) in canvas::EMPTY_PRESETS {
        assert!(shows(&texts, label, |_| true), "{label} is missing");
    }
    for (_, label) in canvas::EMPTY_PRESETS.iter().rev() {
        let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
        let at = below_the_bars(&texts, label).unwrap_or_else(|| panic!("{label} is missing"));
        click_at(&mut trial, &ctx, WIDE, at);
    }
    let mut patches = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let crate::client::ClientCommand::SaveSettings { patch, .. } = command {
            patches.push(patch);
        }
    }
    let wanted = ["high", "medium", "low"].map(|preset| json!({ "preset": preset }));
    let wanted = wanted.into_iter().chain([json!({ "preset": null })]);
    assert_eq!(patches, wanted.collect::<Vec<_>>());
}

#[test]
fn closing_all_cards_hides_the_empty_presets() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.apply_canvas_choice(CanvasChoice::CloseAll, NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(shows(
        &texts,
        crate::state::cards::CLOSED_CARDS_TEXT.0,
        |_| true
    ));
    for (_, label) in canvas::EMPTY_PRESETS {
        assert!(
            below_the_bars(&texts, label).is_none(),
            "{label} is shown although cards are only closed"
        );
    }
}

#[test]
fn zoom_steps_are_the_same_as_on_the_page() {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Frame {
        zoom_steps: Vec<ZoomCase>,
    }
    #[derive(serde::Deserialize)]
    struct ZoomCase {
        scale: f32,
        step: String,
    }
    let fixture: Frame = serde_json::from_str(FRAME).expect("the fixture is readable");
    assert!(fixture.zoom_steps.len() >= 6);
    for case in &fixture.zoom_steps {
        let here = match card::Detail::at(case.scale) {
            card::Detail::Near => "near",
            card::Detail::Middle => "middle",
            card::Detail::Far => "far",
        };
        assert_eq!(here, case.step, "at zoom {}", case.scale);
    }
}

#[test]
fn the_fold_button_is_not_offered_when_zoomed_far_out() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.app.view.clear_selection();
    trial.app.view.toggle_collapse("session:claude:shop");
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    assert!(trial.app.canvas.zoom_percent() >= 70);
    assert!(
        shows(&texts, "+2", |_| true),
        "the fold button shows the hidden helpers"
    );

    while trial.app.canvas.zoom_percent() >= 65 {
        frame(&mut trial, &ctx, ROOMY, key(egui::Key::Minus));
    }
    let zoom = trial.app.canvas.zoom_percent();
    assert!((40..70).contains(&zoom), "middle zoom is {zoom}%");
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    assert!(
        shows(&texts, "+2", |_| true),
        "the fold button is offered at middle zoom"
    );

    while trial.app.canvas.zoom_percent() >= 40 {
        frame(&mut trial, &ctx, ROOMY, key(egui::Key::Minus));
    }
    assert!(trial.app.canvas.zoom_percent() < 40);
    let texts = frame(&mut trial, &ctx, ROOMY, Vec::new());
    assert!(
        !shows(&texts, "+2", |_| true),
        "the fold button is offered while zoomed far out"
    );
    assert!(
        shows(&texts, icon::CROWN.glyph, |rect| {
            rect.left() >= SIDEBAR_WIDTH && rect.top() > BARS_BOTTOM
        }),
        "the cards are still drawn at this zoom"
    );
    assert!(
        !shows(&texts, "Add a checkout page with saved cards", |rect| {
            rect.left() >= SIDEBAR_WIDTH && rect.top() > BARS_BOTTOM
        }),
        "far zoom draws only the badges"
    );
}

/// Runs the window's tick for one frame and returns the window titles it asked for.
fn tick_titles(window: &mut Window, ctx: &egui::Context, now_ms: f64) -> Vec<String> {
    let input = egui::RawInput {
        screen_rect: Some(Rect::from_min_size(Pos2::ZERO, egui::vec2(800.0, 600.0))),
        ..Default::default()
    };
    let output = ctx.run_ui(input, |ui| {
        window.tick(ui.ctx(), now_ms);
    });
    let titles = output
        .viewport_output
        .get(&egui::ViewportId::ROOT)
        .map(|viewport| {
            viewport
                .commands
                .iter()
                .filter_map(|command| match command {
                    egui::ViewportCommand::Title(title) => Some(title.clone()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    output.drop_without_applying_deltas();
    titles
}

#[test]
fn the_window_title_follows_a_hub_message_in_the_same_frame_outside_the_trial() {
    let ctx = context(egui::Theme::Dark);
    let (mut handle, _commands) = crate::client::test_handle();
    let (events, incoming) = std::sync::mpsc::channel();
    handle.events = incoming;
    let mut window = Window::new(ShellApp::new(handle, None, None, false));
    let message = |value: serde_json::Value| {
        StreamMessage::from_value(&value, NOW).expect("a valid stream message")
    };
    let send = |event: crate::client::ClientEvent| events.send(event).expect("the channel is open");
    send(crate::client::ClientEvent::Message(Box::new(message(
        serde_json::json!({"type": "hello", "version": "0.6.0", "platform": "win32", "canPin": true, "settings": {}}),
    ))));
    send(crate::client::ClientEvent::Message(Box::new(
        StreamMessage::Synced,
    )));
    send(crate::client::ClientEvent::Message(Box::new(message(
        serde_json::json!({
            "type": "change",
            "change": {
                "id": "c1",
                "info": {
                    "caller": "claude", "agent": "deepseek", "title": "Job",
                    "folder": "/a/b", "started": 6000, "session": "claude:s1", "role": "implementor"
                }
            }
        }),
    ))));
    assert_eq!(
        tick_titles(&mut window, &ctx, NOW),
        vec!["1 · Harness Hub".to_owned()]
    );
    assert!(tick_titles(&mut window, &ctx, NOW + 1.0).is_empty());

    let mut trial = Window::trial(NOW);
    assert!(trial.app.state.visible().running_helpers() > 0);
    assert!(
        tick_titles(&mut trial, &ctx, NOW).is_empty(),
        "the trial does not change the window title"
    );
}

#[derive(Clone, Copy)]
struct RunningTerminal {
    has_focus: bool,
}

impl crate::shell::terminal::TerminalView for RunningTerminal {
    fn read_output(&mut self, _ctx: &egui::Context) {}
    fn show(
        &mut self,
        _ui: &mut egui::Ui,
        _colors: &hub_terminal::TerminalColors,
        _draw: hub_terminal::DrawTabs<'_>,
    ) {
    }
    fn has_focus(&self) -> bool {
        self.has_focus
    }
    fn is_running(&self) -> bool {
        true
    }
    fn stop(&mut self) {}
}

#[test]
fn a_restart_with_an_open_terminal_asks_first() {
    let question = crate::shell::app::TERMINAL_QUESTION;
    let ctx = context(egui::Theme::Dark);
    let (handle, mut commands) = crate::client::test_handle();
    let mut window = Window::new(ShellApp::new(handle, None, None, false));
    let terminal = RunningTerminal { has_focus: false };
    window.app.test_set_terminal(Box::new(terminal));
    window.app.navigate(Page::Settings);
    let size = egui::vec2(1240.0, 940.0);
    let mut restarts = || {
        let sent = std::iter::from_fn(|| commands.try_recv().ok());
        sent.filter(|command| {
            matches!(
                command,
                crate::client::ClientCommand::Request(Request::Restart)
            )
        })
        .count()
    };

    // The keyboard starts on Cancel, so Enter changes nothing.
    let texts = frame(&mut window, &ctx, size, Vec::new());
    click_at(&mut window, &ctx, size, place(&texts, "Restart", false));
    frame(&mut window, &ctx, size, Vec::new());
    let texts = frame(&mut window, &ctx, size, Vec::new());
    assert!(shows(&texts, question, |_| true));
    assert_eq!(restarts(), 0);
    frame(&mut window, &ctx, size, key(egui::Key::Enter));
    let texts = frame(&mut window, &ctx, size, Vec::new());
    assert!(!shows(&texts, question, |_| true));
    assert_eq!(restarts(), 0);

    click_at(&mut window, &ctx, size, place(&texts, "Restart", false));
    frame(&mut window, &ctx, size, Vec::new());
    let texts = frame(&mut window, &ctx, size, Vec::new());
    click_at(&mut window, &ctx, size, place(&texts, "Continue", false));
    let texts = frame(&mut window, &ctx, size, Vec::new());
    assert!(!shows(&texts, question, |_| true));
    assert_eq!(restarts(), 1);
}

#[test]
fn keys_go_to_the_terminal_while_you_type_in_it() {
    for (has_focus, expected) in [
        (true, crate::shell::sidebar::Mode::Expanded),
        (false, crate::shell::sidebar::Mode::Icons),
    ] {
        let ctx = context(egui::Theme::Dark);
        let mut trial = Window::trial(NOW);
        trial
            .app
            .test_set_terminal(Box::new(RunningTerminal { has_focus }));
        trial.app.navigate(Page::Terminal);
        frame(&mut trial, &ctx, WIDE, Vec::new());
        assert_eq!(trial.app.sidebar, crate::shell::sidebar::Mode::Expanded);
        for sent in [
            key_with(egui::Key::B, egui::Modifiers::COMMAND),
            vec![egui::Event::Text("?".to_owned())],
        ] {
            frame(&mut trial, &ctx, WIDE, sent);
            frame(&mut trial, &ctx, WIDE, Vec::new());
        }
        assert_eq!(
            trial.app.sidebar, expected,
            "with the keyboard: {has_focus}"
        );
        assert_eq!(trial.shortcuts.is_open(), !has_focus);
    }
}

#[test]
fn the_details_stay_where_the_user_scrolled_when_more_steps_arrive() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    let size = egui::vec2(1240.0, 420.0);
    frame(&mut trial, &ctx, size, Vec::new());
    let texts = frame(&mut trial, &ctx, size, Vec::new());
    assert!(
        shows(&texts, "edit src/checkout/form.css", |_| true),
        "the details do not start at the newest step"
    );
    assert!(!shows(&texts, "Jump to the latest", |_| true));

    let over_panel = pos2(size.x - PANEL_WIDTH / 2.0, BARS_BOTTOM + 120.0);
    for _ in 0..8 {
        let events = vec![
            egui::Event::PointerMoved(over_panel),
            egui::Event::MouseWheel {
                unit: egui::MouseWheelUnit::Point,
                delta: egui::vec2(0.0, 120.0),
                phase: egui::TouchPhase::Move,
                source: egui::MouseWheelSource::Unknown,
                modifiers: egui::Modifiers::NONE,
            },
        ];
        frame(&mut trial, &ctx, size, events);
    }
    // The wheel comes to rest before anyone clicks.
    for _ in 0..40 {
        frame(&mut trial, &ctx, size, Vec::new());
    }
    let texts = frame(&mut trial, &ctx, size, Vec::new());
    assert!(
        shows(&texts, "Jump to the latest", |_| true),
        "there is no jump button after scrolling up"
    );
    let anchor = "Prompt";
    assert!(
        shows(&texts, anchor, |_| true),
        "the top of the details did not come into view"
    );
    let before = find(&texts, anchor, false);

    let message = StreamMessage::from_value(
        &json!({"type": "change", "change": {"id": "form", "items": [
            {"key": "6", "kind": "tool", "text": "run the new tests", "state": "running"}
        ]}}),
        NOW,
    )
    .expect("a valid change");
    trial.app.state.apply(message, NOW);
    let texts = frame(&mut trial, &ctx, size, Vec::new());
    assert!(shows(&texts, "Jump to the latest", |_| true));
    let after = find(&texts, anchor, false);
    assert!(
        (after.top() - before.top()).abs() < 0.01,
        "a new step moved the view: {before:?} -> {after:?}"
    );
    assert!(!shows(&texts, "run the new tests", |_| true));

    let at = place(&texts, "Jump to the latest", false);
    click_at(&mut trial, &ctx, size, at);
    let mut texts = Vec::new();
    for _ in 0..4 {
        texts = frame(&mut trial, &ctx, size, Vec::new());
    }
    assert!(
        shows(&texts, "run the new tests", |_| true),
        "the newest step is not in view after the jump"
    );
    assert!(
        !shows(&texts, "Jump to the latest", |_| true),
        "the jump button stayed at the end"
    );
}

#[test]
fn settings_shows_a_new_show_choice_at_once_and_takes_the_old_one_back() {
    let ctx = context(egui::Theme::Dark);
    let (mut handle, mut commands) = crate::client::test_handle();
    let (events, incoming) = std::sync::mpsc::channel();
    handle.events = incoming;
    let mut window = Window::new(ShellApp::new(handle, None, None, false));
    let send = |value: serde_json::Value| {
        let message = StreamMessage::from_value(&value, NOW).expect("a valid message");
        events
            .send(crate::client::ClientEvent::Message(Box::new(message)))
            .expect("the window listens");
    };
    send(json!({
        "type": "hello",
        "version": "0.10.0",
        "platform": "win32",
        "canPin": true,
        "settings": {"show": "task"},
    }));
    send(json!({"type": "synced"}));
    window.app.navigate(Page::Settings);
    let size = egui::vec2(1240.0, 900.0);
    let texts = frame(&mut window, &ctx, size, Vec::new());
    assert!(shows(&texts, "Current task", |_| true));

    let choose = |window: &mut Window, from: &str, to: &str| {
        let texts = frame(window, &ctx, size, Vec::new());
        let at = place(&texts, from, false);
        click_at(window, &ctx, size, at);
        let texts = frame(window, &ctx, size, Vec::new());
        let at = place(&texts, to, false);
        click_at(window, &ctx, size, at);
        frame(window, &ctx, size, Vec::new())
    };
    let texts = choose(&mut window, "Current task", "Running");
    assert!(shows(&texts, "Running", |_| true));
    assert_eq!(window.app.shown_mode(), ShowMode::Active);
    let mut patches = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let crate::client::ClientCommand::SaveSettings { patch, .. } = command {
            patches.push(patch);
        }
    }
    assert_eq!(patches, vec![json!({"show": "active"})]);

    let texts = choose(&mut window, "Running", "Current task");
    assert!(shows(&texts, "Current task", |_| true));
    assert_eq!(window.app.shown_mode(), ShowMode::Task);
    let mut patches = Vec::new();
    while let Ok(command) = commands.try_recv() {
        if let crate::client::ClientCommand::SaveSettings { patch, .. } = command {
            patches.push(patch);
        }
    }
    assert_eq!(patches, vec![json!({"show": "task"})]);
}

#[test]
fn escape_in_a_text_field_of_another_page_leaves_the_canvas_search_alone() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Window::trial(NOW);
    trial.query = "payment".to_owned();
    trial.app.navigate(Page::Terminal);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let folder = find(&texts, "Folder", false);
    click_at(
        &mut trial,
        &ctx,
        WIDE,
        pos2(folder.right() + 60.0, folder.center().y),
    );
    frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(
        ctx.text_edit_focused(),
        "the Folder field did not take the keyboard"
    );
    frame(
        &mut trial,
        &ctx,
        WIDE,
        vec![egui::Event::Text("x".to_owned())],
    );
    assert!(ctx.text_edit_focused());
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    assert_eq!(
        trial.query, "payment",
        "Escape in another page's field cleared the canvas search"
    );

    trial.app.navigate(Page::Canvas);
    trial.focus_search = true;
    frame(&mut trial, &ctx, WIDE, Vec::new());
    frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(
        ctx.text_edit_focused(),
        "the canvas search did not take the keyboard"
    );
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    assert_eq!(trial.query, "", "Escape did not clear the canvas search");
}
