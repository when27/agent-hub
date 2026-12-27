//! Pictures of the window, drawn without opening it. `node dev/native-pictures.js` runs this and explains the steps.

use super::{Window, init};
use eframe::egui::{self, Event, Key, Modifiers, PointerButton, Pos2, pos2, vec2};
use egui_kittest::{Harness, Node, kittest::NodeT};
use std::path::Path;
use std::sync::Arc;

/// The same moment in every picture, so that two of them can be compared.
const NOW: f64 = 1_800_000_000_000.0;
const SCALE: f32 = 1.25;

#[test]
#[ignore = "draws pictures when asked to"]
fn pictures() {
    let wanted = std::env::var("NATIVE_PICTURES").expect("NATIVE_PICTURES says what to draw");
    let folder = std::env::var("NATIVE_PICTURES_FOLDER").expect("NATIVE_PICTURES_FOLDER");
    for line in wanted.lines() {
        let (name, mut harness) = play(line);
        let file = Path::new(&folder).join(name).with_extension("png");
        let picture = harness.render().expect("the picture can be drawn");
        picture.save(&file).expect("the picture can be saved");
        println!("{}", file.display());
    }
}

/// Take the steps of `line`, which is `NAME WIDTHxHEIGHT, step, step`. It needs no graphics device until the picture.
pub(super) fn play(line: &str) -> (&str, Harness<'static>) {
    let mut parts = line.split(',').map(str::trim);
    let (name, size) = parts
        .next()
        .and_then(|head| head.split_once(' '))
        .unwrap_or_else(|| panic!("{line:?} does not start with a name and a size"));
    let is_plain = |letter: char| letter.is_ascii_alphanumeric() || "-_".contains(letter);
    assert!(name.chars().all(is_plain), "{name:?} is not a file name");
    let [width, height] = numbers(size, 'x')
        .filter(|size: &[f32; 2]| size.iter().all(|side| *side >= 1.0))
        .unwrap_or_else(|| panic!("{size:?} is not a size"));

    let mut trial = Window::trial(NOW);
    let mut harness = Harness::builder()
        .with_size(vec2(width, height))
        .with_pixels_per_point(SCALE)
        .with_theme(egui::Theme::Dark)
        .with_context_setup(|ctx| {
            init(ctx);
            // For other scripts, as in the real window.
            ctx.add_font_provider(Arc::new(
                egui_system_font_provider::SystemFontProvider::new(),
            ));
        })
        .allow_missing_glyphs()
        .build_ui(move |ui| {
            // The kit leaves a margin around what it is given.
            let whole = egui::UiBuilder::new().max_rect(ui.ctx().content_rect());
            trial.tick(ui.ctx(), NOW);
            trial.show(&mut ui.new_child(whole), NOW);
        });
    harness.run();
    for step in parts {
        take(&mut harness, step);
        harness.run();
    }
    (name, harness)
}

pub(super) fn take(harness: &mut Harness<'_>, step: &str) {
    let (what, value) = step.split_once(' ').unwrap_or((step, ""));
    match what {
        "click" => click(harness, value, PointerButton::Primary),
        "menu" => click(harness, value, PointerButton::Secondary),
        "hover" => harness.hover_at(place_of(harness, value)),
        "focus" => called(harness, value).focus(),
        "drag" => {
            let [from_x, from_y, to_x, to_y] =
                numbers(value, ' ').unwrap_or_else(|| panic!("{step:?} needs four numbers"));
            let (from, to) = (pos2(from_x, from_y), pos2(to_x, to_y));
            harness.hover_at(from);
            harness.drag_at(from);
            harness.run();
            // A drag only begins after a few points.
            for part in [0.5, 1.0] {
                harness.hover_at(from.lerp(to, part));
                harness.run();
            }
            harness.drop_at(to);
        }
        "key" => {
            let (modifiers, name) = match value.split_once('+') {
                Some(("Ctrl", name)) => (Modifiers::COMMAND, name),
                Some(("Shift", name)) => (Modifiers::SHIFT, name),
                _ => (Modifiers::NONE, value),
            };
            let key = Key::from_name(name).unwrap_or_else(|| panic!("{value:?} is not a key"));
            harness.key_press_modifiers(modifiers, key);
        }
        "type" => harness.event(Event::Text(value.to_owned())),
        _ => panic!("{step:?} is not a step"),
    }
}

fn click(harness: &mut Harness<'_>, what: &str, button: PointerButton) {
    let pos = place_of(harness, what);
    harness.hover_at(pos);
    for pressed in [true, false] {
        harness.event(Event::PointerButton {
            pos,
            button,
            pressed,
            modifiers: Modifiers::NONE,
        });
    }
}

/// The middle of what is [`called`] `what`, or the point `x y`.
fn place_of(harness: &Harness<'_>, what: &str) -> Pos2 {
    match numbers(what, ' ') {
        Some([x, y]) => pos2(x, y),
        None => called(harness, what).rect().center(),
    }
}

/// What a screen reader calls `what`, or the first one with it in its name.
fn called<'a>(harness: &'a Harness<'_>, what: &str) -> Node<'a> {
    assert!(!what.is_empty(), "a step does not say what it is for");
    let wanted = what.to_lowercase();
    let named: Vec<(String, Node<'a>)> = harness
        .root()
        .children_recursive()
        // A list that is open has a name, but no place of its own.
        .filter(|node| node.accesskit_node().has_bounds())
        .filter_map(|node| Some((node.accesskit_node().label()?, node)))
        .collect();
    let is_same = |(name, _): &(String, Node<'a>)| name.to_lowercase() == wanted;
    let has_it = |(name, _): &(String, Node<'a>)| name.to_lowercase().contains(&wanted);
    let found = named
        .iter()
        .position(is_same)
        .or(named.iter().position(has_it));
    let Some(found) = found else {
        let names: Vec<&String> = named.iter().map(|(name, _)| name).collect();
        panic!("nothing is called {what:?}. There is: {names:#?}");
    };
    named.into_iter().nth(found).expect("it was just found").1
}

fn numbers<const COUNT: usize>(text: &str, between: char) -> Option<[f32; COUNT]> {
    let numbers: Result<Vec<f32>, _> = text.split(between).map(str::parse).collect();
    let numbers: [f32; COUNT] = numbers.ok()?.try_into().ok()?;
    numbers
        .iter()
        .all(|number| number.is_finite())
        .then_some(numbers)
}

/// Whether the window shows something called `name` after the steps of `line`.
fn shows(line: &str, name: &str) -> bool {
    let (_, harness) = play(line);
    let mut all = harness.root().children_recursive();
    all.any(|node| node.accesskit_node().label().as_deref() == Some(name))
}

#[test]
fn steps_reach_the_window() {
    let (dialog, fold) = ("Close shortcuts", "Fold the sidebar (Ctrl+B)");
    let free = "Auto-fit the cards to the window, off";
    // From the card of the first chat to the first badge in its crew strip.
    let badge = "a 1900x1100, key Escape, focus Architect Add a checkout, key Tab";
    for (line, name, expected) in [
        ("a 900x700", dialog, false),
        ("a 900x700, click shortcuts", dialog, true),
        ("a 900x700, type ?", dialog, true),
        ("a 900x700, type ?, key Escape", dialog, false),
        ("a 800x600, click Preset", "High", true),
        ("a 800x600, click Preset, click High", "High", false),
        ("a 1240x740", fold, true),
        ("a 1240x740, key Ctrl+B", fold, false),
        ("a 1240x740, click 700 600", free, false),
        ("a 1240x740, drag 300 200 420 260", free, true),
        (badge, "Close details", false),
        (&format!("{badge}, key Enter"), "Copy answer", true),
        (&format!("{badge}, key Shift+F10"), "Hide helpers", true),
    ] {
        assert_eq!(shows(line, name), expected, "{name:?} after {line:?}");
    }
}
