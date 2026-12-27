//! The page in the window: that everything can be set, also with the keyboard only, and that it fits everywhere.

use super::super::pictures::{play, take};
use super::super::theme::Look;
use super::model::{PRESET_TEXTS, team_table};
use super::{Facts, Page};
use crate::shell::presets::Action;
use eframe::egui::{self, Rect, vec2};
use egui_kittest::{Harness, kittest::NodeT};
use hub_protocol::{HubSettings, PresetId, RoleKey};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;

const OPEN: &str = "click Presets & Pipeline";

/// What a screen reader gets: the name of each control with its value and place, or a text.
fn spoken(harness: &Harness<'_>) -> Vec<(String, String, Rect)> {
    let nodes = harness.root().children_recursive();
    let nodes = nodes.filter(|node| node.accesskit_node().has_bounds());
    let read = |node: egui_kittest::Node<'_>| {
        let access = node.accesskit_node();
        let (name, value) = (access.label(), access.value());
        match name {
            Some(name) => Some((name, value.unwrap_or_default(), node.rect())),
            None => Some((value?, String::new(), node.rect())), // plain text has no name
        }
    };
    nodes.filter_map(read).collect()
}

fn value_of(harness: &Harness<'_>, name: &str) -> Option<String> {
    let mut all = spoken(harness).into_iter();
    all.find(|(label, ..)| label == name)
        .map(|(_, value, _)| value)
}

fn steps(harness: &mut Harness<'_>, line: &str) {
    for step in line.split(',').map(str::trim) {
        take(harness, step);
        harness.run();
    }
}

fn focused(harness: &Harness<'_>) -> Option<String> {
    let mut nodes = harness.root().children_recursive();
    let node = nodes.find(|node| node.accesskit_node().is_focused())?;
    node.accesskit_node().label()
}

#[test]
fn all_twelve_models_can_be_set_and_reset_with_the_keyboard_in_every_preset() {
    for (id, name) in PRESET_TEXTS.map(|preset| (preset.id, preset.name)) {
        let (_, mut harness) = play(&format!("a 1300x2100, {OPEN}, focus {name}. , key Enter"));
        let team = team_table(id);
        if id.is_some() {
            let fold = super::model::table_titles(id).others;
            steps(&mut harness, &format!("focus {fold}, key Enter"));
        }
        let models = team.rows.iter().chain(&team.others);
        let labels: Vec<_> = models
            .flat_map(|row| row.models.iter().map(|model| model.label))
            .collect();
        assert_eq!(labels.len(), RoleKey::ALL.len(), "{name}");
        for label in labels {
            let list = format!("{label}: model");
            let default = value_of(&harness, &list).unwrap_or_else(|| panic!("{list} in {name}"));
            assert!(default.starts_with("Default: "), "{list} in {name}");
            steps(
                &mut harness,
                &format!("focus {list}, key ArrowDown, key ArrowDown, key Enter"),
            );
            let chosen = value_of(&harness, &list).expect("the list stays");
            assert!(!chosen.starts_with("Default"), "{list} in {name}: {chosen}");
            assert_eq!(focused(&harness).as_ref(), Some(&list), "{name}");

            let reset = format!("{label}: back to the default");
            steps(&mut harness, &format!("focus {reset}, key Enter"));
            assert_eq!(value_of(&harness, &list), Some(default), "{list} in {name}");
            assert_eq!(value_of(&harness, &reset), None, "{list} in {name}");
            assert_eq!(focused(&harness), Some(list), "{name}");
        }
    }
}

#[test]
fn an_effort_can_be_set_and_reset_all_gives_every_default_back() {
    let (_, mut harness) = play(&format!(
        "a 1300x1300, {OPEN}, click Medium. , focus Implementor: model, key ArrowDown, key ArrowDown, key Enter"
    ));
    let effort = "Implementor: effort";
    let before = value_of(&harness, effort).expect("the first model has efforts");
    assert!(before.starts_with("Default"), "{before}");
    steps(
        &mut harness,
        &format!("focus {effort}, key ArrowDown, key ArrowDown, key Enter"),
    );
    let after = value_of(&harness, effort).expect("the effort stays");
    assert!(!after.starts_with("Default"), "{after}");

    steps(&mut harness, "focus Reset all, key Enter");
    assert_eq!(value_of(&harness, effort), None);
    assert_eq!(value_of(&harness, "Reset all"), None);
    let model = value_of(&harness, "Implementor: model").expect("the list stays");
    assert!(model.starts_with("Default: "), "{model}");
    assert_eq!(focused(&harness).as_deref(), Some("Refresh models"));
}

#[test]
fn a_template_is_chosen_with_the_keyboard_and_marked_afterwards() {
    let (_, mut harness) = play(&format!("a 1000x700, {OPEN}, focus Templates, key Enter"));
    let small = "Small change (low). ";
    let has = |harness: &Harness<'_>, start: &str| {
        let mut all = spoken(harness).into_iter();
        all.any(|(label, ..)| label.starts_with(start))
    };
    assert!(has(&harness, small), "the list is open");
    steps(&mut harness, "key ArrowDown, key Enter");
    assert!(!has(&harness, small), "the list is closed");
    assert!(has(&harness, "Who does what in Low"));
    assert_eq!(focused(&harness).as_deref(), Some("Templates"));

    steps(&mut harness, "key Enter");
    let nodes = harness.root().children_recursive();
    let mut chosen = nodes
        .filter(|node| node.accesskit_node().toggled() == Some(egui::accesskit::Toggled::True));
    let is_small = |label: String| label.starts_with(small);
    assert!(chosen.any(|node| node.accesskit_node().label().is_some_and(is_small)));
}

#[test]
fn the_keyboard_brings_what_is_out_of_view_into_view() {
    let (_, mut harness) = play(&format!("a 480x320, {OPEN}, focus Debloater: model"));
    let place = |harness: &Harness<'_>| {
        let mut all = spoken(harness).into_iter();
        let found = all.find(|(label, ..)| label == "Debloater: model");
        found.expect("the list is there").2
    };
    harness.run();
    let list = place(&harness);
    assert!(
        list.top() > 52.0 && list.bottom() < 320.0,
        "{list:?} is not in view"
    );
    steps(&mut harness, "key ArrowDown");
    assert!(value_of(&harness, "Debloater: model").is_some());
}

#[test]
fn nothing_sticks_out_or_overlaps_at_any_width() {
    let lists = RoleKey::ALL.len();
    for (width, sidebar) in [
        (480, "Show sidebar"),
        (480, ""),
        (560, ""),
        (700, ""),
        (820, ""),
        (1000, ""),
        (1240, ""),
        (1700, ""),
    ] {
        for (id, name) in PRESET_TEXTS.map(|preset| (preset.id, preset.name)) {
            let case = format!("{name} at {width}, {sidebar:?}");
            let line = format!("a {width}x3600, {OPEN}, click {name}. ");
            let (_, mut harness) = play(&line);
            if !sidebar.is_empty() {
                steps(&mut harness, &format!("click {sidebar}"));
            }
            if id.is_some() {
                let fold = super::model::table_titles(id).others;
                steps(&mut harness, &format!("click {fold}"));
            }
            // Both lists and the way back at one role, and Reset all at the top.
            steps(
                &mut harness,
                "focus Implementor: model, key ArrowDown, key ArrowDown, key Enter",
            );
            let all = spoken(&harness);
            let is_control = |label: &str| {
                let ends = [": model", ": effort", ": back to the default"];
                let names = [
                    "Reset all",
                    "Refresh models",
                    "Refresh",
                    "Which run to show",
                ];
                ends.iter().any(|end| label.ends_with(end)) || names.contains(&label)
            };
            let controls: Vec<_> = all.iter().filter(|(label, ..)| is_control(label)).collect();
            assert_eq!(controls.len(), lists + 2 + 4, "{case}");
            for (index, (label, _, place)) in controls.iter().enumerate() {
                assert!(
                    place.right() <= width as f32 - 12.0 && place.width() >= 30.0,
                    "{label} at {place:?} sticks out: {case}"
                );
                for (other, _, there) in &controls[index + 1..] {
                    let shared = place.intersect(*there);
                    assert!(
                        !shared.is_positive(),
                        "{label} at {place:?} covers {other} at {there:?}: {case}"
                    );
                }
            }
        }
    }
}

/// The page alone, with these facts. The answer is what was asked for in the last frame that asked for something.
fn page(
    size: egui::Vec2,
    settings: HubSettings,
    models: Option<Value>,
    pipeline: Option<Value>,
    is_loading_models: bool,
) -> (Harness<'static>, Rc<RefCell<Action>>) {
    let asked = Rc::new(RefCell::new(Action::default()));
    let answer = Rc::clone(&asked);
    let mut page = Page::default();
    let harness = Harness::builder()
        .with_size(size)
        .with_context_setup(super::super::init)
        .build_ui(move |ui| {
            let facts = Facts {
                settings: &settings,
                models: models.as_ref(),
                is_loading_models,
                models_error: None,
                pipeline: pipeline.as_ref(),
                now_ms: 1_800_000_000_000.0,
            };
            let action = page.show(ui, Look::of(ui.theme()), &facts);
            if action.patch.is_some() || action.refresh_models || action.refresh_pipeline {
                *answer.borrow_mut() = action;
            }
        });
    (harness, asked)
}

#[test]
fn it_draws_before_the_answers_are_there_and_with_odd_ones() {
    let run = |run: Value| Some(json!({ "runs": [run] }));
    for pipeline in [
        None,
        Some(Value::Null),
        Some(json!([])),
        Some(json!({ "runs": "none" })),
        run(json!({ "id": "run_01" })),
        run(json!({ "id": "run_01", "folder": 7, "stage": "later", "locks": {}, "billboard": [] })),
        run(json!({ "id": "", "locks": [{ "paths": [] }], "billboard": { "slots": [null, {}] } })),
    ] {
        for size in [vec2(1300.0, 900.0), vec2(480.0, 320.0), vec2(60.0, 40.0)] {
            for models in [None, Some(json!({ "workers": "none", "agents": [null] }))] {
                let settings = HubSettings::default();
                let (mut harness, _) = page(size, settings, models, pipeline.clone(), true);
                harness.run();
                let all = spoken(&harness);
                let is_title = |(label, ..): &(String, String, Rect)| label == "Pipeline";
                assert!(all.iter().any(is_title), "{pipeline:?} at {size:?}");
            }
        }
    }
}

#[test]
fn two_reviewers_with_the_same_model_are_both_read_out() {
    let slot = |slot: &str| json!({ "slot": slot, "status": "pending", "locked": false });
    let run = json!({
        "id": "run_01",
        "billboard": { "unlocked": false, "slots": [slot("glm"), slot("qwen")] },
    });
    let pipeline = Some(json!({ "runs": [run] }));
    let mut settings = HubSettings::default();
    let opus = json!({ "agent": "claude", "model": "opus" });
    assert!(settings.merge(&json!({ "presetBillboardGlm": opus, "presetBillboardQwen": opus })));
    let (mut harness, _) = page(vec2(1300.0, 2200.0), settings, None, pipeline, false);
    harness.run();
    let all = spoken(&harness);
    let same = all.iter().filter(|(label, ..)| label == "opus: Not yet");
    assert_eq!(same.count(), 2, "{all:#?}");
}

#[test]
fn reset_all_asks_for_every_default_and_the_keyboard_finds_a_place_while_models_load() {
    let mut settings = HubSettings {
        preset: Some(PresetId::Medium),
        ..Default::default()
    };
    assert!(settings.merge(&json!({ "presetAuditor": { "agent": "claude", "model": "opus" } })));
    for (is_loading, next) in [(false, "Refresh models"), (true, "Architect: model")] {
        let size = vec2(1300.0, 1300.0);
        let (mut harness, asked) = page(size, settings.clone(), None, None, is_loading);
        harness.run();
        steps(&mut harness, "focus Reset all, key Enter");
        let patch = asked.borrow_mut().patch.take().expect("something is saved");
        let patch = patch.as_object().expect("settings");
        assert_eq!(patch.len(), RoleKey::ALL.len());
        for key in RoleKey::ALL {
            assert_eq!(patch.get(key.setting_name()), Some(&Value::Null), "{key:?}");
        }
        assert_eq!(focused(&harness).as_deref(), Some(next));
    }
}
