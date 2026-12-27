use super::super::pictures::{play, take_all, value_of};
use super::model::*;
use crate::shell::settings::Action;
use eframe::egui::{self, Rect};
use egui_kittest::{Harness, kittest::NodeT};
use hub_protocol::{HubSettings, UpdateStatus};
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../../../fixtures/settings.json");

fn sections_json(can_pin: bool) -> Value {
    let built: Vec<Value> = sections(can_pin)
        .iter()
        .map(|section| {
            let rows: Vec<Value> = section
                .rows
                .iter()
                .map(|row| {
                    let options = row.options.map(|options| {
                        options
                            .iter()
                            .map(|(value, text)| json!({ "value": value, "text": text }))
                            .collect::<Vec<_>>()
                    });
                    json!({
                        "key": row.key,
                        "label": row.label,
                        "hint": row.hint,
                        "options": options,
                    })
                })
                .collect();
            json!({ "title": section.title, "rows": rows })
        })
        .collect();
    Value::Array(built)
}

fn update_from_json(value: &Value) -> Option<UpdateStatus> {
    if value.is_null() {
        return None;
    }
    Some(UpdateStatus {
        available: value["available"].as_bool().unwrap_or(false),
        current_version: value["currentVersion"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        latest_version: value["latestVersion"].as_str().map(str::to_owned),
        latest_tag: value["latestTag"].as_str().map(str::to_owned),
        release_url: None,
        packaged: false,
        checked_at: value["checkedAt"].as_f64(),
        message: value["message"].as_str().unwrap_or_default().to_owned(),
        warning: value["warning"].as_str().map(str::to_owned),
    })
}

fn button_json(button: Option<&ButtonText>) -> Value {
    match button {
        Some(button) => json!({ "text": button.text, "isOff": button.is_off }),
        None => Value::Null,
    }
}

fn state_name(state: UpdateState) -> &'static str {
    match state {
        UpdateState::None => "",
        UpdateState::Working => "working",
        UpdateState::Ready => "ready",
        UpdateState::Warning => "warning",
        UpdateState::Done => "done",
    }
}

fn updates_json(facts: &Value) -> Value {
    let update = update_from_json(&facts["update"]);
    let busy = facts["busy"].as_str().filter(|busy| !busy.is_empty());
    let rows = update_rows(
        update.as_ref(),
        facts["version"].as_str().unwrap_or_default(),
        facts["agentApps"].as_str().unwrap_or_default(),
        busy,
    );
    json!({
        "agentHub": {
            "label": rows.agent_hub.label,
            "hint": rows.agent_hub.hint,
            "state": state_name(rows.agent_hub.state),
            "status": rows.agent_hub.status,
            "update": button_json(rows.agent_hub.update.as_ref()),
            "check": button_json(Some(&rows.agent_hub.check)),
        },
        "agentApps": {
            "label": rows.agent_apps.label,
            "hint": rows.agent_apps.hint,
            "status": rows.agent_apps.status,
        },
        "restart": {
            "label": rows.restart.label,
            "hint": rows.restart.hint,
            "button": button_json(Some(&rows.restart.button)),
        },
    })
}

#[test]
fn settings_match_the_page_fixture() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("the fixture is readable");
    let mut keys: Vec<&str> = fixture
        .as_object()
        .expect("the fixture is an object")
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys.as_slice(),
        ["sections", "updates", "updatesTitle", "withoutPin"].as_slice()
    );
    assert_eq!(&sections_json(true), &fixture["sections"]);
    assert_eq!(&sections_json(false), &fixture["withoutPin"]);
    assert_eq!(fixture["updatesTitle"].as_str(), Some(UPDATES_TITLE));
    let updates = fixture["updates"].as_array().expect("updates is a list");
    assert_eq!(updates.len(), 33);
    for entry in updates {
        let facts = &entry["facts"];
        assert_eq!(&updates_json(facts), &entry["rows"], "{facts}");
    }
}

#[test]
fn current_values_and_patches_follow_the_settings() {
    let mut settings = HubSettings::default();
    assert_eq!(current(&settings, "open"), Some(Current::Choice("prompt")));
    assert_eq!(
        current(&settings, "reopen"),
        Some(Current::Choice("new-chat"))
    );
    assert_eq!(
        current(&settings, "closeWithHarnesses"),
        Some(Current::Flag(true))
    );
    assert_eq!(
        current(&settings, "alwaysOnTop"),
        Some(Current::Flag(false))
    );
    assert_eq!(current(&settings, "theme"), Some(Current::Choice("system")));
    assert_eq!(current(&settings, "show"), Some(Current::Choice("task")));
    assert_eq!(current(&settings, "minimap"), Some(Current::Flag(true)));
    assert_eq!(current(&settings, "unknown"), None);

    assert!(settings.merge(&json!({
        "open": "never",
        "reopen": "prompt",
        "closeWithHarnesses": false,
        "alwaysOnTop": true,
        "theme": "dark",
        "show": "all",
        "minimap": false,
    })));
    assert_eq!(current(&settings, "open"), Some(Current::Choice("never")));
    assert_eq!(
        current(&settings, "reopen"),
        Some(Current::Choice("prompt"))
    );
    assert_eq!(
        current(&settings, "closeWithHarnesses"),
        Some(Current::Flag(false))
    );
    assert_eq!(current(&settings, "alwaysOnTop"), Some(Current::Flag(true)));
    assert_eq!(current(&settings, "theme"), Some(Current::Choice("dark")));
    assert_eq!(current(&settings, "show"), Some(Current::Choice("all")));
    assert_eq!(current(&settings, "minimap"), Some(Current::Flag(false)));
    for section in sections(true) {
        for row in section.rows {
            assert!(current(&settings, row.key).is_some(), "{}", row.key);
        }
    }

    assert_eq!(
        patch("minimap", json!(false)),
        Action::Patch(json!({ "minimap": false }))
    );
    assert_eq!(
        patch("open", json!("helpers")),
        Action::Patch(json!({ "open": "helpers" }))
    );
}

fn controls(harness: &Harness<'_>, names: &[&str]) -> Vec<(String, Rect)> {
    harness
        .root()
        .children_recursive()
        .filter(|node| node.accesskit_node().has_bounds())
        .filter_map(|node| {
            let label = node.accesskit_node().label()?;
            names
                .contains(&label.as_str())
                .then(|| (label, node.rect()))
        })
        .collect()
}

fn is_on(harness: &Harness<'_>, name: &str) -> Option<bool> {
    let mut nodes = harness.root().children_recursive();
    let node = nodes.find(|node| node.accesskit_node().label().as_deref() == Some(name))?;
    let toggled = node.accesskit_node().toggled()?;
    Some(toggled == egui::accesskit::Toggled::True)
}

fn has_label(harness: &Harness<'_>, name: &str) -> bool {
    harness
        .root()
        .children_recursive()
        .any(|node| node.accesskit_node().label().as_deref() == Some(name))
}

fn label_rect(harness: &Harness<'_>, text: &str) -> Rect {
    let mut nodes = harness.root().children_recursive();
    let node = nodes
        .find(|node| {
            let access = node.accesskit_node();
            access.label().is_none() && access.value().as_deref() == Some(text)
        })
        .expect("the label is there");
    node.rect()
}

#[test]
fn every_setting_changes_with_the_keyboard_alone() {
    let (_, mut harness) = play("a 1240x900, click Settings");
    for section in sections(true) {
        for row in section.rows {
            if let Some(options) = row.options {
                let before = value_of(&harness, row.label)
                    .unwrap_or_else(|| panic!("no value for {}", row.label));
                assert_eq!(before.as_str(), options[0].1, "{}", row.label);
                take_all(
                    &mut harness,
                    &format!(
                        "focus {}, key ArrowDown, key ArrowDown, key Enter",
                        row.label
                    ),
                );
                let after =
                    value_of(&harness, row.label).unwrap_or_else(|| panic!("{} stays", row.label));
                assert_eq!(after.as_str(), options[1].1, "{}", row.label);
            } else {
                let before = is_on(&harness, row.label)
                    .unwrap_or_else(|| panic!("no switch for {}", row.label));
                take_all(&mut harness, &format!("focus {}, key Space", row.label));
                let after =
                    is_on(&harness, row.label).unwrap_or_else(|| panic!("{} stays", row.label));
                assert_eq!(after, !before, "{}", row.label);
            }
        }
    }
}

#[test]
fn a_click_on_a_switch_label_toggles_it_as_well() {
    let (_, mut harness) = play("a 1240x900, click Settings");
    let label = "Always on top";
    let before = is_on(&harness, label).expect("the switch is there");
    let place = label_rect(&harness, label);
    take_all(
        &mut harness,
        &format!("click {} {}", place.center().x, place.center().y),
    );
    assert_eq!(is_on(&harness, label), Some(!before));
}

#[test]
fn nothing_sticks_out_or_overlaps_at_any_size() {
    let names = [
        "Open the window",
        "After I close it",
        "Close it with the last agent app",
        "Always on top",
        "Theme",
        "Show helpers",
        "Small map",
        "Check for updates",
        "Restart",
    ];
    for (width, height) in [(480, 320), (900, 650), (1240, 740), (1920, 1080)] {
        let case = format!("{width}x{height}");
        let (_, harness) = play(&format!("a {width}x{height}, click Settings"));
        let found = controls(&harness, &names);
        assert_eq!(found.len(), names.len(), "{case}: {found:#?}");
        for (index, (label, place)) in found.iter().enumerate() {
            assert!(
                place.right() <= width as f32 - 12.0 && place.width() >= 30.0,
                "{label} at {place:?} sticks out: {case}"
            );
            for (other, there) in &found[index + 1..] {
                let shared = place.intersect(*there);
                assert!(
                    !shared.is_positive(),
                    "{label} at {place:?} covers {other} at {there:?}: {case}"
                );
            }
        }
    }
}

#[test]
fn checking_for_updates_offers_the_new_version() {
    let (_, mut harness) = play("a 1240x900, click Settings");
    assert!(!has_label(&harness, "Update to 0.11.0"));
    take_all(&mut harness, "focus Check for updates, key Enter");
    harness.run();
    assert!(has_label(&harness, "Update to 0.11.0"));
}
