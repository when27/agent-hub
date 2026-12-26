use super::*;
use crate::manager::{self, choose_mode};
use crate::state::{NodeRole, NodeStatus};
use egui::{Rect, Shape, pos2};
use std::ffi::OsString;
use std::path::Path;

const NOW: f64 = 1_800_000_000_000.0;
const SIDEBAR_WIDTH: f32 = sidebar::WIDTH;
const BARS_BOTTOM: f32 = bars::TOP_HEIGHT + bars::FILTER_HEIGHT;

#[test]
fn only_its_own_argument_opens_the_new_look() {
    let mode = |args: &[&str], exe: &str| {
        let args: Vec<OsString> = args.iter().map(OsString::from).collect();
        choose_mode(&args, Path::new(exe))
    };
    for exe in ["harness-hub-ui.exe", "Harness Hub.exe"] {
        assert_eq!(mode(&["--new-look"], exe), manager::Mode::NewLook);
        assert_eq!(mode(&["--window"], exe), manager::Mode::HarnessHub);
        assert_eq!(
            mode(&["--new-look", "extra"], exe),
            manager::Mode::HarnessHub
        );
    }
    assert_eq!(mode(&[], "harness-hub-ui.exe"), manager::Mode::HarnessHub);
}

#[test]
fn the_made_up_data_gives_three_cards_and_two_chats() {
    let state = demo::made_up_state(NOW);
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

pub(super) fn context(theme: egui::Theme) -> egui::Context {
    let ctx = egui::Context::default();
    init(&ctx);
    ctx.set_theme(theme);
    ctx
}

struct Painted {
    texts: Vec<(String, Rect)>,
    copied: Vec<String>,
    /// The canvas, and everything that is drawn on it.
    canvas: Option<(Rect, Rect)>,
}

/// Runs one frame, returning every text with the part of it that is visible, and any copied text.
fn painted(
    trial: &mut Trial,
    ctx: &egui::Context,
    size: egui::Vec2,
    events: Vec<egui::Event>,
    native_scale: Option<f32>,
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
    let output = ctx.run_ui(input, |ui| trial.show(ui, NOW));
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
                Some((
                    text.galley.job.text.clone(),
                    rect.intersect(clipped.clip_rect),
                ))
            }
            _ => None,
        })
        .collect();
    output.drop_without_applying_deltas();
    Painted {
        texts,
        copied,
        canvas,
    }
}

/// Runs one frame and returns every text it painted, with the part of it that is visible.
fn frame(
    trial: &mut Trial,
    ctx: &egui::Context,
    size: egui::Vec2,
    events: Vec<egui::Event>,
) -> Vec<(String, Rect)> {
    painted(trial, ctx, size, events, None).texts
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

/// Where a visible text is.
fn place(texts: &[(String, Rect)], wanted: &str, in_sidebar: bool) -> Pos2 {
    find(texts, wanted, in_sidebar).center()
}

fn shows(texts: &[(String, Rect)], wanted: &str, within: impl Fn(&Rect) -> bool) -> bool {
    texts
        .iter()
        .any(|(text, rect)| text == wanted && rect.is_positive() && within(rect))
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
    frame(&mut Trial::new(NOW), &ctx, WIDE, Vec::new());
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
    let mut trial = Trial::new(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());

    let card = place(&texts, "Find the payment code", false);
    frame(&mut trial, &ctx, WIDE, click(card));
    assert_eq!(trial.selected.as_deref(), Some("call:reader"));

    let crew_badge = place(&texts, icon::HAMMER.glyph, true);
    frame(&mut trial, &ctx, WIDE, click(crew_badge));
    assert_eq!(trial.selected.as_deref(), Some("call:form"));

    let chat = place(&texts, "Tidy the release notes", true);
    frame(&mut trial, &ctx, WIDE, click(chat));
    assert_eq!(trial.selected.as_deref(), Some("session:codex:docs"));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Check the code examples", false);
}

#[test]
fn escape_closes_the_details_and_keeps_the_chat() {
    let ctx = context(egui::Theme::Light);
    let mut trial = Trial::new(NOW);
    trial.selected = Some("call:plan".to_owned());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(texts.iter().any(|(text, _)| text == "Asked by"));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    assert_eq!(trial.selected, None);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!texts.iter().any(|(text, _)| text == "Asked by"));
    place(&texts, "Sort the notes by topic", false);
}

#[test]
fn every_card_draws_without_panic_in_a_tiny_window() {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        let ctx = context(theme);
        let mut trial = Trial::new(NOW);
        for (id, _) in CARD_TITLES {
            trial.selected = Some(id.to_owned());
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
            let mut trial = Trial::new(NOW);
            for (id, title) in CARD_TITLES {
                trial.selected = Some(id.to_owned());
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
    let mut trial = Trial::new(NOW);
    let texts = frame(&mut trial, &ctx, egui::vec2(1000.0, 320.0), Vec::new());
    place(&texts, "Manage Agent Hub", true);
    assert!(!texts.iter().any(|(text, _)| text == "Other AI programs"));
}

#[test]
fn scrolled_steps_stay_below_the_head_of_the_details() {
    const HEAD_BOTTOM: f32 = BARS_BOTTOM + 52.0;
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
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
    let mut trial = Trial::new(NOW);
    frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(ctx.theme(), egui::Theme::Dark);

    frame(&mut trial, &ctx, WIDE, key(egui::Key::T));
    assert_eq!(ctx.theme(), egui::Theme::Light);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Find the payment code", false);

    frame(&mut trial, &ctx, WIDE, key(egui::Key::T));
    assert_eq!(ctx.theme(), egui::Theme::Dark);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Find the payment code", false);
}

#[test]
fn s_shows_the_samples_and_letters_typed_there_stay_letters() {
    let ctx = context(egui::Theme::Dark);
    let size = egui::vec2(1240.0, 1420.0);
    let mut trial = Trial::new(NOW);
    let sheet = frame(&mut trial, &ctx, size, key(egui::Key::S));
    assert!(!shows(&sheet, "Chats", |_| true));
    let field = find(&sheet, "checkout", false).center();
    frame(&mut trial, &ctx, size, click(field));
    let mut typed = key(egui::Key::T);
    typed.push(egui::Event::Text("t".to_owned()));
    typed.extend(key(egui::Key::S));
    typed.push(egui::Event::Text("s".to_owned()));
    let sheet = frame(&mut trial, &ctx, size, typed);
    assert!(sheet.iter().any(|(text, _)| text.contains("ts")));
    assert_eq!(ctx.theme(), egui::Theme::Dark);
    frame(&mut trial, &ctx, size, click(Pos2::new(5.0, 5.0)));
    let canvas = frame(&mut trial, &ctx, size, key(egui::Key::S));
    assert!(shows(&canvas, "Chats", |_| true));
}

#[test]
fn ctrl_and_a_digit_set_the_scale_on_the_following_frames() {
    for native_scale in [None, Some(1.25)] {
        let ctx = context(egui::Theme::Dark);
        let mut trial = Trial::new(NOW);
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
            place(&texts, "Find the payment code", false);
        }
    }
}

#[test]
fn a_click_on_the_architects_crew_badge_shows_its_helper() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    trial.selected = Some("session:claude:shop".to_owned());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    // The first one below the bars is on the architect's card, which is drawn before those of its helpers.
    let is_on_canvas = |rect: &Rect| {
        rect.left() >= SIDEBAR_WIDTH
            && rect.right() <= WIDE.x - PANEL_WIDTH
            && rect.top() >= BARS_BOTTOM
    };
    let hammer = texts
        .iter()
        .find(|(text, rect)| text == icon::HAMMER.glyph && is_on_canvas(rect))
        .expect("the hammer is on the canvas")
        .1;

    frame(&mut trial, &ctx, WIDE, click(hammer.center()));
    assert_eq!(trial.selected.as_deref(), Some("call:form"));
    assert_ne!(trial.selected.as_deref(), Some("session:claude:shop"));

    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let edge = panel_left(WIDE);
    assert!(
        shows(&texts, "Asked by", |rect| rect.left() >= edge),
        "the details panel does not show the helper content"
    );
}

#[test]
fn a_click_below_a_sidebar_badge_still_selects_the_helper() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    trial.selected = Some("call:reader".to_owned());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let hammer = find(&texts, icon::HAMMER.glyph, true);
    let badge_top = hammer.center().y - badge::CREW_BADGE / 2.0;
    let at = pos2(
        hammer.center().x + badge::CREW_BADGE / 2.0 - 2.0,
        badge_top + 25.0,
    );

    frame(&mut trial, &ctx, WIDE, click(at));
    assert_eq!(trial.selected.as_deref(), Some("call:form"));
    assert_ne!(trial.selected.as_deref(), Some("session:claude:shop"));
}

#[test]
fn the_close_button_closes_the_details_and_a_card_click_opens_it_again() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let close = place(&texts, icon::CLOSE.glyph, false);
    frame(&mut trial, &ctx, WIDE, click(close));
    assert_eq!(trial.selected, None);

    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let card = place(&texts, "Find the payment code", false);
    frame(&mut trial, &ctx, WIDE, click(card));
    assert_eq!(trial.selected.as_deref(), Some("call:reader"));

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
    let mut trial = Trial::new(NOW);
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
    let mut trial = Trial::new(NOW);
    let call = trial.state.call("form").expect("the form call exists");
    let expected_steps = call
        .items
        .iter()
        .map(|item| item.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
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
                for selected in [None, Some(demo::FIRST_SELECTED.to_owned())] {
                    let ctx = context(egui::Theme::Dark);
                    let mut trial = Trial::new(NOW);
                    for _ in 0..more {
                        demo::add_helpers(&mut trial.state, NOW);
                    }
                    trial.selected = selected.clone();
                    trial.was_narrow = size.x < FOLD_BELOW;
                    trial.sidebar = mode;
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
    let mut trial = Trial::new(NOW);
    let mode_at = |trial: &mut Trial, width: f32| {
        frame(trial, &ctx, egui::vec2(width, 700.0), Vec::new());
        trial.sidebar
    };
    assert_eq!(mode_at(&mut trial, 960.0), Mode::Expanded);
    assert_eq!(mode_at(&mut trial, 959.0), Mode::Icons);
    trial.sidebar = Mode::Expanded;
    assert_eq!(mode_at(&mut trial, 900.0), Mode::Expanded, "folded twice");
    assert_eq!(mode_at(&mut trial, 1000.0), Mode::Expanded);
    assert_eq!(mode_at(&mut trial, 500.0), Mode::Icons);
    assert_eq!(mode_at(&mut trial, 1000.0), Mode::Expanded);
    trial.sidebar = Mode::Hidden;
    assert_eq!(mode_at(&mut trial, 500.0), Mode::Hidden);
    assert_eq!(mode_at(&mut trial, 1000.0), Mode::Hidden);
}

#[test]
fn buttons_and_ctrl_b_lead_through_all_three_sidebars() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let fold = place(&texts, icon::SIDEBAR.glyph, true);
    frame(&mut trial, &ctx, WIDE, click(fold));
    assert_eq!(trial.sidebar, Mode::Icons);
    let mut folded = Trial::new(NOW);
    folded.sidebar = Mode::Icons;
    let texts = frame(&mut folded, &ctx, WIDE, Vec::new());
    let open = place(&texts, icon::SIDEBAR.glyph, true);
    frame(&mut folded, &ctx, WIDE, click(open));
    assert_eq!(folded.sidebar, Mode::Expanded, "not hidden, its next state");
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let hide = place(&texts, icon::CARET_LEFT.glyph, true);
    frame(&mut trial, &ctx, WIDE, click(hide));
    assert_eq!(trial.sidebar, Mode::Hidden);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    let show = place(&texts, icon::SIDEBAR.glyph, true);
    frame(&mut trial, &ctx, WIDE, click(show));
    assert_eq!(trial.sidebar, Mode::Expanded);
    for expected in [Mode::Icons, Mode::Hidden, Mode::Expanded] {
        let keys = key_with(egui::Key::B, egui::Modifiers::COMMAND);
        frame(&mut trial, &ctx, WIDE, keys);
        assert_eq!(trial.sidebar, expected);
    }
}

#[test]
fn the_folded_sidebar_still_opens_pages_and_chats() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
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
    frame(&mut trial, &ctx, size, click(crowns[1].1.center()));
    assert_eq!(trial.selected.as_deref(), Some("session:codex:docs"));

    let settings = place(&texts, icon::GEAR.glyph, true);
    frame(&mut trial, &ctx, size, click(settings));
    assert!(trial.page == Page::Settings);
    let texts = frame(&mut trial, &ctx, size, Vec::new());
    assert!(shows(&texts, "Settings isn't in the new look yet", |_| {
        true
    }));
    let has_canvas_parts = texts.iter().any(|(text, _)| {
        text == "Find a card (/)" || text == "Auto-fit on" || text == "Find the payment code"
    });
    assert!(!has_canvas_parts);
}

#[test]
fn a_slash_starts_a_search_and_escape_ends_it_before_the_details() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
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
        shows(&texts, "2 of 3 cards", |_| true),
        "the count of matches"
    );

    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    assert_eq!(trial.query, "");
    assert_eq!(trial.selected.as_deref(), Some(demo::FIRST_SELECTED));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    assert_eq!(trial.selected, None);
}

#[test]
fn enter_in_the_search_opens_the_first_card_that_fits() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    trial.focus_search = true;
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let typed = vec![egui::Event::Text("payment code".to_owned())];
    frame(&mut trial, &ctx, WIDE, typed);
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Enter));
    assert_eq!(trial.selected.as_deref(), Some("call:reader"));
}

#[test]
fn zooming_ends_auto_fit_and_fitting_starts_it_again() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    trial.selected = None;
    frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(trial.view.zoom_percent(), 100);
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Minus));
    assert!(!trial.view.is_following);
    assert_eq!(trial.view.zoom_percent(), 83);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(shows(&texts, "83%", |rect| rect.bottom() < bars::TOP_HEIGHT));
    assert!(shows(&texts, "Auto-fit off", |_| true));
    frame(&mut trial, &ctx, egui::vec2(700.0, 500.0), Vec::new());
    assert_eq!(
        trial.view.zoom_percent(),
        83,
        "a smaller window must not zoom"
    );
    frame(&mut trial, &ctx, WIDE, key(egui::Key::F));
    assert!(trial.view.is_following);
    assert_eq!(trial.view.zoom_percent(), 100);
}

#[test]
fn what_is_shown_changes_the_canvas_but_not_the_chats() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    trial.selected = None;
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
    frame(&mut trial, &ctx, WIDE, click(clear));
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!shows(&texts, "Find the payment code", |_| true));
    assert!(shows(&texts, "Build the checkout form", |_| true));
}

#[test]
fn the_shortcuts_open_with_their_key_and_close_before_the_details() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    let is_open = |texts: &[(String, Rect)]| shows(texts, "Keyboard shortcuts", |_| true);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!is_open(&texts));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Questionmark));
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(is_open(&texts));
    frame(&mut trial, &ctx, WIDE, key(egui::Key::P));
    assert!(
        trial.page == Page::Canvas,
        "a key reached the window behind"
    );
    frame(&mut trial, &ctx, WIDE, key(egui::Key::Escape));
    frame(&mut trial, &ctx, WIDE, Vec::new());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert!(!is_open(&texts));
    assert_eq!(trial.selected.as_deref(), Some(demo::FIRST_SELECTED));
}

#[test]
fn the_keyboard_stays_in_the_shortcuts_dialog_and_comes_back() {
    use egui::Key;
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    let mut press = |keys: &[Key]| {
        for &one in keys {
            frame(&mut trial, &ctx, WIDE, key(one));
        }
        for _ in 0..3 {
            frame(&mut trial, &ctx, WIDE, Vec::new());
        }
        let focused = ctx.memory(|memory| memory.focused());
        (trial.shortcuts.is_open(), trial.page, focused)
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
    let mut trial = Trial::new(NOW);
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
    let mut trial = Trial::new(NOW);
    trial.selected = None;
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Find the payment code", false);
    let mode = trial.state.settings.show;
    frame(
        &mut trial,
        &ctx,
        WIDE,
        key_with(egui::Key::Num2, egui::Modifiers::SHIFT),
    );
    assert_eq!(trial.state.settings.show, mode);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    place(&texts, "Find the payment code", false);
    place(&texts, "Build the checkout form", false);
}

#[test]
fn a_dropped_selected_card_clears_the_selection_and_keeps_the_chat() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(trial.selected.as_deref(), Some("call:form"));
    place(&texts, "Add a checkout page with saved cards", false);
    let dropped = trial.state.apply(
        hub_protocol::StreamMessage::Drop(vec!["form".to_owned()]),
        0.0,
    );
    assert!(dropped.changed);
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(trial.selected, None);
    place(&texts, "Add a checkout page with saved cards", false);
    place(&texts, "Find the payment code", false);
    assert!(!shows(&texts, "Build the checkout form", |_| true));
}

#[test]
fn a_chat_that_is_gone_shows_the_first_chat() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    trial.selected = None;
    trial.open_chat = Some("gone".to_owned());
    let texts = frame(&mut trial, &ctx, WIDE, Vec::new());
    assert_eq!(trial.selected, None);
    place(&texts, "Add a checkout page with saved cards", false);
    assert!(!shows(&texts, "Nothing to show right now", |_| true));
}

#[test]
fn moving_the_canvas_ends_auto_fit_without_a_change_of_zoom() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    trial.selected = None;
    let Painted { texts, canvas, .. } = painted(&mut trial, &ctx, WIDE, Vec::new(), None);
    let (canvas, _) = canvas.expect("the canvas is painted");
    assert!(shows(&texts, "Auto-fit on", |_| true));
    let zoom = trial.view.zoom_percent();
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
    assert!(!trial.view.is_following, "moving the canvas ends auto-fit");
    assert_eq!(trial.view.zoom_percent(), zoom, "moving the canvas zooms");
    let texts = frame(&mut trial, &ctx, WIDE, vec![button(end, false)]);
    assert!(shows(&texts, "Auto-fit off", |_| true));
}

#[test]
fn the_update_button_stays_below_the_manager_row_at_every_height() {
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    trial.state.update = Some(hub_protocol::UpdateStatus {
        available: true,
        current_version: "0.9.0".to_owned(),
        latest_version: Some("0.10.0".to_owned()),
        latest_tag: None,
        release_url: None,
        packaged: true,
        checked_at: Some(NOW),
        message: String::new(),
        warning: None,
    });
    for mode in [Mode::Expanded, Mode::Icons] {
        trial.sidebar = mode;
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

/// What the page's own JavaScript says, from `rust/fixtures/generate.mjs`.
const FRAME: &str = include_str!("../../../../fixtures/frame.json");

#[test]
fn a_crew_strip_shows_the_same_helpers_as_the_page() {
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
    struct Frame {
        crews: Vec<Case>,
        filters: Vec<String>,
    }
    let frame: Frame = serde_json::from_str(FRAME).expect("the fixture is readable");
    let trees = demo::made_up_state(NOW).canvas_trees(ShowMode::All, NOW);
    assert!(frame.crews.len() >= 200);
    for case in &frame.crews {
        let nodes: Vec<Node> = case
            .crew
            .iter()
            .map(|helper| Node {
                id: helper.id.clone(),
                status: match helper.status.as_str() {
                    "failed" => NodeStatus::Failed,
                    "timeout" => NodeStatus::Timeout,
                    "working" => NodeStatus::Working,
                    _ => NodeStatus::Done,
                },
                running: helper.running,
                ..trees[0].nodes[0].clone()
            })
            .collect();
        let crew: Vec<&Node> = nodes.iter().collect();
        let shown = badge::crew_shown(&crew, case.most, case.selected.as_deref());
        let shown: Vec<usize> = shown.iter().map(|node| node.id.parse().unwrap()).collect();
        assert_eq!(shown, case.shown, "most {}, {:?}", case.most, case.selected);
    }
    let filters = bars::FILTERS.map(FilterPill::label);
    assert_eq!(filters.as_slice(), frame.filters);
}
