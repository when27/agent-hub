use super::*;
use crate::manager::{Mode, choose_mode};
use crate::state::{NodeRole, NodeStatus};
use std::ffi::OsString;
use std::path::Path;

const NOW: f64 = 1_800_000_000_000.0;

#[test]
fn only_its_own_argument_opens_the_new_look() {
    let mode = |args: &[&str], exe: &str| {
        let args: Vec<OsString> = args.iter().map(OsString::from).collect();
        choose_mode(&args, Path::new(exe))
    };
    for exe in ["harness-hub-ui.exe", "Harness Hub.exe"] {
        assert_eq!(mode(&["--new-look"], exe), Mode::NewLook);
        assert_eq!(mode(&["--window"], exe), Mode::HarnessHub);
        assert_eq!(mode(&["--new-look", "extra"], exe), Mode::HarnessHub);
    }
    assert_eq!(mode(&[], "harness-hub-ui.exe"), Mode::HarnessHub);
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
    Painted { texts, copied }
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
    let event = |pressed| egui::Event::Key {
        key,
        physical_key: None,
        pressed,
        repeat: false,
        modifiers: egui::Modifiers::NONE,
    };
    vec![event(true), event(false)]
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

/// Where the details panel starts; a narrow window squeezes it to the room left of the sidebar.
fn panel_left(size: egui::Vec2) -> f32 {
    size.x - PANEL_WIDTH.min((size.x - SIDEBAR_WIDTH).max(0.0))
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
                // Below 1240 points the canvas is narrower than the row of helper cards, so a
                // card may start outside the scroll view; the details panel is what must show it.
                if size.x >= 1240.0 {
                    assert!(
                        shows(&texts, title, |rect| rect.left() < edge),
                        "{title:?} is not in the sidebar or canvas at {size:?} in {theme:?}"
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
    let texts = frame(&mut trial, &ctx, egui::vec2(900.0, 320.0), Vec::new());
    place(&texts, "Manage Agent Hub", true);
    assert!(!texts.iter().any(|(text, _)| text == "Other AI programs"));
}

#[test]
fn scrolled_steps_stay_below_the_head_of_the_details() {
    const HEAD_BOTTOM: f32 = 52.0;
    let ctx = context(egui::Theme::Dark);
    let mut trial = Trial::new(NOW);
    // So low that the first steps scroll out at the top.
    let size = egui::vec2(1240.0, 160.0);
    let over_panel = pos2(size.x - PANEL_WIDTH / 2.0, 110.0);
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
        last.is_positive() && last.bottom() <= size.y,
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
fn digit_keys_set_the_scale_on_the_following_frames() {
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
            painted(&mut trial, &ctx, WIDE, key(digit), native_scale);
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
    let hammer = find(&texts, icon::HAMMER.glyph, false);
    assert!(
        hammer.left() >= SIDEBAR_WIDTH && hammer.right() <= WIDE.x - PANEL_WIDTH,
        "the hammer is not on the canvas: {hammer:?}"
    );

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
