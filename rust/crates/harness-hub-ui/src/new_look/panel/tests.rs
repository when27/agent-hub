use super::super::Window;
use super::model::{SEARCH_FROM, STEP_KINDS, content, steps, steps_count, steps_note};
use crate::new_look::pictures::{focused, play, take, then};
use crate::state::HubState;
use eframe::egui::{self, OutputCommand};
use egui_kittest::Harness;
use egui_kittest::kittest::{NodeT, Queryable};
use hub_protocol::{ItemKind, ShowMode, StreamMessage};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;

const FIXTURE: &str = include_str!("../../../../../fixtures/panel.json");

fn list<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    value[name].as_array().expect("the fixture has this list")
}

fn text<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().expect("the fixture has this text")
}

fn kind_named(name: &str) -> Option<ItemKind> {
    let place = STEP_KINDS
        .iter()
        .position(|(_, kind)| kind_id(*kind) == name);
    STEP_KINDS[place.expect("a known kind")].1
}

fn kind_id(kind: Option<ItemKind>) -> String {
    kind.map_or("all".to_owned(), |kind| {
        let id = serde_json::to_value(kind).expect("a kind serializes");
        id.as_str().expect("as a text").to_owned()
    })
}

#[test]
fn the_panel_says_the_same_as_in_the_browser() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("the fixture is valid JSON");
    let now_ms = fixture["now"].as_f64().expect("a time");
    let kinds = STEP_KINDS.map(|(name, kind)| json!([kind_id(kind), name]));
    assert_eq!(json!(kinds), fixture["kinds"]);
    assert_eq!(json!(SEARCH_FROM), fixture["searchFrom"]);
    let mut compared = 0;
    for stream in list(&fixture, "streams") {
        let name = text(stream, "name");
        let mut state = HubState::default();
        for message in list(stream, "messages") {
            let message = StreamMessage::from_value(message, now_ms);
            state.apply(message.expect("a known message"), now_ms);
        }
        let trees = state.canvas_trees(ShowMode::All, now_ms);
        for wanted in list(stream, "contents") {
            let id = text(wanted, "id");
            let content = content(&state, &trees, id, now_ms);
            let content = serde_json::to_value(content).expect("it serializes");
            assert_eq!(content, wanted["content"], "{id} in {name}");
            compared += 1;
        }
        for wanted in list(stream, "steps") {
            let id = text(wanted, "id");
            let call = id.strip_prefix("call:").unwrap_or(id);
            let call = state.call(call).expect("the helper is there");
            let all = steps(call);
            let rows: Vec<Value> = all
                .iter()
                .map(|step| {
                    let status = step.status.map_or(json!(""), |status| json!(status));
                    json!({
                        "key": step.key,
                        "kind": step.kind,
                        "status": status,
                        "word": step.word,
                        "text": step.text,
                        "detail": step.detail,
                    })
                })
                .collect();
            assert_eq!(json!(rows), wanted["rows"], "steps of {id} in {name}");
            for found in list(wanted, "found") {
                let (query, kind) = (text(found, "query"), text(found, "kind"));
                let is_shown =
                    |step: &&super::model::Step<'_>| step.matches(query, kind_named(kind));
                let keys: Vec<&str> = all.iter().filter(is_shown).map(|step| step.key).collect();
                assert_eq!(json!(keys), found["keys"], "{query:?} in {kind} of {id}");
                compared += 1;
            }
        }
    }
    assert!(compared > 20, "only {compared} cases were compared");
    for note in list(&fixture, "notes") {
        let number = |name: &str| note[name].as_u64().expect("a number") as usize;
        let (shown, all) = (number("shown"), number("all"));
        let is_over = note["isOver"].as_bool().expect("yes or no");
        assert_eq!(steps_count(shown, all), text(note, "count"));
        assert_eq!(steps_note(shown, all, is_over), text(note, "note"));
    }
}

/// Everything on the window that has a name, with whether it can be used.
fn names(harness: &Harness<'_>) -> Vec<(String, bool)> {
    let all = harness.root().children_recursive();
    all.filter_map(|node| {
        let node = node.accesskit_node();
        let name = node.label().or_else(|| node.value())?;
        Some((name, !node.is_disabled()))
    })
    .collect()
}

fn has(harness: &Harness<'_>, wanted: &str) -> bool {
    names(harness).iter().any(|(name, _)| name == wanted)
}

fn can_use(harness: &Harness<'_>, wanted: &str) -> bool {
    let names = names(harness);
    let found = names.iter().find(|(name, _)| name == wanted);
    found
        .unwrap_or_else(|| panic!("{wanted:?} is not there: {names:#?}"))
        .1
}

fn play_with_trial(size: egui::Vec2) -> (Harness<'static>, Rc<RefCell<Window>>) {
    let trial = Rc::new(RefCell::new(Window::trial(NOW)));
    let inside = Rc::clone(&trial);
    let mut harness = Harness::builder()
        .with_size(size)
        .with_pixels_per_point(1.25)
        .with_theme(egui::Theme::Dark)
        .with_context_setup(super::super::init)
        .allow_missing_glyphs()
        .build_ui(move |ui| {
            let whole = egui::UiBuilder::new().max_rect(ui.ctx().content_rect());
            let ui = &mut ui.new_child(whole);
            let mut trial = inside.borrow_mut();
            trial.tick(ui.ctx(), NOW);
            trial.show(ui, NOW);
        });
    harness.run();
    (harness, trial)
}

const NOW: f64 = 1_800_000_000_000.0;

const ABOVE: &str = "Open the card above";
const PREVIOUS: &str = "Previous card ([)";
const NEXT: &str = "Next card (])";
const CLOSE: &str = "Close the details (Esc)";
// Only the details call a card by its bare title.
const READER: &str = "Find the payment code";
const FORM: &str = "Build the checkout form";
const CHAT: &str = "Add a checkout page with saved cards";

#[test]
fn the_details_lead_to_the_cards_beside_and_above() {
    let (_, mut window) = play("a 1240x740");
    assert!(has(&window, FORM));
    assert!(!can_use(&window, NEXT), "the last helper has a next one");
    then(&mut window, &format!("click {PREVIOUS}"));
    assert!(has(&window, READER) && !has(&window, FORM));
    assert!(!can_use(&window, PREVIOUS) && can_use(&window, NEXT));
    then(&mut window, "key CloseBracket");
    assert!(has(&window, FORM), "the key for the next card does nothing");
    then(&mut window, "key OpenBracket");
    assert!(has(&window, READER));

    then(&mut window, &format!("click {ABOVE}"));
    assert!(has(&window, CHAT));
    for name in [ABOVE, PREVIOUS, NEXT] {
        assert!(!has(&window, name), "a chat has {name:?}");
    }
    then(&mut window, &format!("click {CLOSE}"));
    assert!(!has(&window, CLOSE));
}

#[test]
fn steps_are_found_by_word_and_kind_and_escape_first_ends_the_search() {
    let (_, mut window) = play("a 1240x740, click Find a step, type CSS");
    assert!(has(&window, "Steps 1 of 7"));
    then(&mut window, "key Escape");
    assert!(has(&window, "Steps 7"), "Escape did not end the search");
    assert!(has(&window, CLOSE), "Escape closed the details as well");

    then(&mut window, "click Find a step");
    then(&mut window, "type nothing like it");
    assert!(has(&window, "Steps 0 of 7") && has(&window, "No step matches."));

    // Another card starts without the search.
    then(&mut window, &format!("click {PREVIOUS}"));
    then(&mut window, &format!("click {NEXT}"));
    assert!(has(&window, "Steps 7"));
}

#[test]
fn a_helper_without_steps_shows_zero_beside_its_steps() {
    let (mut window, trial) = play_with_trial(egui::vec2(1240.0, 740.0));
    let change = StreamMessage::from_value(
        &json!({"type": "change", "change": {"id": "form", "reset": true, "items": []}}),
        NOW,
    )
    .expect("a valid change");
    trial.borrow_mut().app.state.apply(change, NOW);
    window.run();
    assert!(has(&window, "Steps 0"));
    assert!(has(&window, "Waiting for its first step…"));
}

#[test]
fn thinking_opens_at_once_or_step_by_step() {
    const SHOW: &str = "Show thinking";
    const HIDE: &str = "Hide thinking";
    let (_, mut window) = play("a 1240x900");
    assert!(has(&window, SHOW));
    // It is the only thought, so it stands for all of them.
    for (step, expected) in [
        (format!("click {SHOW}"), HIDE),
        ("click Thinking".to_owned(), SHOW),
        ("click Thinking".to_owned(), HIDE),
        (format!("click {HIDE}"), SHOW),
    ] {
        then(&mut window, &step);
        assert!(has(&window, expected), "no {expected:?} after {step:?}");
    }
}

#[test]
fn a_moved_card_can_be_put_back_from_its_details() {
    const PUT_BACK: &str = "Put this card back where it belongs";
    let (_, mut window) = play("a 1240x740, click Fit");
    assert!(!has(&window, PUT_BACK));
    let name = format!("Implementor {FORM}");
    let card = window.get_by_label_contains(&name);
    let from = card.rect().center();
    let step = format!(
        "drag {} {} {} {}",
        from.x,
        from.y,
        from.x + 60.0,
        from.y + 40.0
    );
    then(&mut window, &step);
    assert!(has(&window, PUT_BACK));
    then(&mut window, &format!("click {PUT_BACK}"));
    assert!(!has(&window, PUT_BACK));
    assert!(has(&window, CLOSE), "the details closed");
}

#[test]
fn a_program_in_the_sidebar_opens_its_details() {
    let (_, mut window) = play("a 1240x740, click Cursor");
    assert!(has(&window, "Process ID: 8100") && has(&window, CLOSE));
    for name in [ABOVE, PREVIOUS, NEXT, "Show this card in the middle"] {
        assert!(!has(&window, name), "a program has {name:?}");
    }
    // From another page, too.
    then(&mut window, &format!("click {CLOSE}"));
    then(&mut window, "click Settings");
    then(&mut window, "click Cursor");
    assert!(has(&window, CLOSE) && has(&window, "Process ID: 8100"));
}

#[test]
fn the_details_come_back_when_the_canvas_shows_again() {
    let (_, mut window) = play("a 1240x740");
    assert!(has(&window, CLOSE), "a card is selected at first");
    then(&mut window, "click Settings");
    assert!(!has(&window, CLOSE), "no details on another page");
    then(&mut window, "click Canvas");
    assert!(has(&window, CLOSE));
}

#[test]
fn a_programs_menu_opens_with_mouse_and_keyboard_and_copies_its_number() {
    const COPY: &str = "Copy process ID";
    for open in [&["menu Cursor"][..], &["focus Cursor", "key Shift+F10"]] {
        let (_, mut window) = play("a 1240x740");
        for step in open {
            then(&mut window, step);
        }
        assert!(has(&window, COPY), "{open:?} opened no menu");
        take(&mut window, &format!("click {COPY}"));
        let mut copied = Vec::new();
        for _ in 0..6 {
            window.step();
            for command in &window.output().platform_output.commands {
                if let OutputCommand::CopyText(text) = command {
                    copied.push(text.clone());
                }
            }
        }
        assert_eq!(copied, ["8100"], "{open:?}");
        assert!(!has(&window, COPY), "the menu stayed open");
    }
}

#[test]
fn the_keyboard_moves_to_close_when_a_head_button_is_gone_and_stays_on_a_usable_one() {
    let (_, mut window) = play("a 1240x740");
    then(&mut window, &format!("focus {ABOVE}"));
    assert_eq!(focused(&window).as_deref(), Some(ABOVE));
    then(&mut window, "key Enter");
    assert!(has(&window, CHAT));
    assert_eq!(focused(&window).as_deref(), Some(CLOSE));

    let (_, mut window) = play("a 2400x1300, key N");
    then(&mut window, "click Check the refunds");
    assert!(has(&window, "Check the refunds"));
    then(&mut window, &format!("focus {PREVIOUS}"));
    assert_eq!(focused(&window).as_deref(), Some(PREVIOUS));
    let mut presses = 0;
    while !has(&window, READER) && presses < 10 {
        then(&mut window, "key Enter");
        presses += 1;
        if has(&window, READER) {
            break;
        }
        assert!(can_use(&window, PREVIOUS), "Previous is off too early");
        assert_eq!(
            focused(&window).as_deref(),
            Some(PREVIOUS),
            "after {presses} presses"
        );
    }
    assert!(presses > 1, "only {presses} helper was passed");
    assert!(has(&window, READER));
    assert!(!can_use(&window, PREVIOUS));
    assert_eq!(focused(&window).as_deref(), Some(CLOSE));
}

#[test]
fn which_steps_to_show_keeps_the_chosen_kind_and_counts_it() {
    let (_, mut window) = play("a 1240x740");
    assert!(has(&window, "Steps 7"));
    then(&mut window, "focus Which steps to show");
    let choose = |window: &mut Harness<'_>, count: &str| {
        then(window, "key ArrowDown");
        then(window, "key ArrowDown");
        then(window, "key Enter");
        assert!(
            has(window, count),
            "expected {count:?}; there is {:#?}",
            names(window)
        );
    };

    choose(&mut window, "Steps 5 of 7");
    for step in [
        "Done: read src/cart/cart.js",
        "Done: write src/checkout/form.js",
        "Failed: npm test checkout",
        "Done: edit src/checkout/form.js",
        "Now: edit src/checkout/form.css",
    ] {
        assert!(has(&window, step), "{step:?} is not shown among the tools");
    }
    assert!(!has(&window, "Thinking"));

    choose(&mut window, "Steps 1 of 7");
    assert!(has(&window, "Thinking"));
    assert!(!has(&window, "Failed: npm test checkout"));

    choose(&mut window, "Steps 1 of 7");
    assert!(has(&window, "Failed: npm test checkout"));
    assert!(!has(&window, "Thinking"));
}

#[test]
fn opening_thinking_keeps_the_steps_in_place_and_new_thoughts_follow_the_choice() {
    let (mut window, trial) = play_with_trial(egui::vec2(1240.0, 640.0));
    assert!(has(&window, "Show thinking"));
    assert!(!has(&window, "Jump to the latest"));
    let steps_before = window.get_by_label("Which steps to show").rect();
    let button_before = window.get_by_label("Show thinking").rect();
    then(&mut window, "click Show thinking");
    assert!(has(&window, "Hide thinking"));
    for _ in 0..3 {
        window.run();
        let steps_after = window.get_by_label("Which steps to show").rect();
        assert!(
            (steps_after.top() - steps_before.top()).abs() < 0.01,
            "the steps controls moved from {steps_before:?} to {steps_after:?}"
        );
        let button_after = window.get_by_label("Hide thinking").rect();
        assert!(
            (button_after.top() - button_before.top()).abs() < 0.01,
            "the thinking button moved from {button_before:?} to {button_after:?}"
        );
    }

    let change = |key: &str, text: &str| {
        StreamMessage::from_value(
            &json!({"type": "change", "change": {"id": "form", "items": [
                {"key": key, "kind": "thinking", "text": text}
            ]}}),
            NOW,
        )
        .expect("a valid change")
    };
    trial
        .borrow_mut()
        .app
        .state
        .apply(change("t3", "A later thought"), NOW);
    window.run();
    assert!(has(&window, "A later thought"), "the new thought is closed");

    then(&mut window, "click Hide thinking");
    assert!(has(&window, "Show thinking"));
    trial
        .borrow_mut()
        .app
        .state
        .apply(change("t4", "A closed thought"), NOW);
    window.run();
    assert!(!has(&window, "A closed thought"), "the new thought opened");
}
