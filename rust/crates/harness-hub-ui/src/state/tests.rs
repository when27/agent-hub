use super::*;
use hub_protocol::{
    ProcessRecord, ProcessSource, ProcessState, ProcessStatus, Role, SessionRecord, SessionStatus,
    ShowMode, StreamMessage, Theme,
};
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::HashSet;

const NOW: f64 = 1_700_000_000_000.0;
const MODEL_FIXTURE: &str = include_str!("../../../../fixtures/model.json");

fn message(value: Value, now: f64) -> StreamMessage {
    StreamMessage::from_value(&value, now).expect("valid stream message")
}

fn hello(settings: Value) -> StreamMessage {
    message(
        json!({
            "type": "hello",
            "v": 2,
            "version": "0.6.0",
            "platform": "win32",
            "canPin": true,
            "settings": settings,
        }),
        NOW,
    )
}

fn session_message(key: &str) -> StreamMessage {
    message(
        json!({
            "type": "session",
            "session": {
                "key": key,
                "harness": "claude",
                "title": "",
                "model": "opus",
                "effort": "high",
                "folder": "C:\\work\\repo\\agent-hub",
                "status": "idle",
                "turn": 2,
                "turnAt": 5000,
                "prompt": "Do it",
                "startedAt": 1000,
                "updatedAt": 9000,
            },
        }),
        NOW,
    )
}

fn change_message(id: &str, rest: Value) -> StreamMessage {
    let mut change = json!({ "id": id });
    if let (Some(target), Value::Object(extra)) = (change.as_object_mut(), rest) {
        for (key, value) in extra {
            target.insert(key, value);
        }
    }
    message(json!({ "type": "change", "change": change }), NOW)
}

fn add_call(state: &mut HubState, id: &str, info: Value) {
    state.apply(change_message(id, json!({"info": info})), NOW);
}

fn assert_strings(actual: Vec<String>, expected: &[&str]) {
    let actual: Vec<&str> = actual.iter().map(String::as_str).collect();
    assert_eq!(actual, expected.to_vec());
}

fn snapshot(state: &HubState, now: f64) -> Value {
    let all_trees = state.visible_trees(ShowMode::All, now);
    let canvas: Vec<Value> = state
        .canvas_trees(ShowMode::All, now)
        .iter()
        .map(|tree| {
            let node = |node: &Node| {
                json!({
                    "id": &node.id,
                    "title": &node.title,
                    "doing": &node.doing,
                    "ownFolder": &node.own_folder,
                    "runsIn": &node.runs_in,
                })
            };
            json!({ "key": &tree.key, "nodes": tree.nodes.iter().map(node).collect::<Vec<_>>() })
        })
        .collect();
    let items: Vec<Value> = state
        .calls()
        .iter()
        .map(|call| {
            json!({
                "id": &call.id,
                "end": &call.end,
                "items": &call.items,
            })
        })
        .collect();
    let other = state.other_programs();
    let other_message = other_programs_message(state.processes_state, other.len());
    json!({
        "settings": &state.settings,
        "update": &state.update,
        "openHarnesses": &state.open_harnesses,
        "processes": &state.processes,
        "processesState": state.processes_state,
        "closed": state.closed,
        "running": state.running_helpers(),
        "trees": {
            "task": state.visible_trees(ShowMode::Task, now),
            "active": state.visible_trees(ShowMode::Active, now),
            "all": &all_trees,
        },
        "canvas": canvas,
        "otherPrograms": &other,
        "otherProgramsMessage": other_message,
        "chats": state.chats(now),
        "stats": state.stats(&all_trees),
        "items": items,
    })
}

fn compare_json(actual: &Value, expected: &Value, path: &str) -> Result<(), String> {
    match (actual, expected) {
        (Value::Null, Value::Null) => Ok(()),
        (Value::Bool(a), Value::Bool(b)) if a == b => Ok(()),
        (Value::String(a), Value::String(b)) if a == b => Ok(()),
        (Value::Number(a), Value::Number(b)) => match (a.as_f64(), b.as_f64()) {
            (Some(x), Some(y)) if x == y => Ok(()),
            _ => Err(format!("{path}: expected {expected}, got {actual}")),
        },
        (Value::Array(a), Value::Array(b)) => {
            if a.len() != b.len() {
                return Err(format!(
                    "{path}: expected {} items, got {}",
                    b.len(),
                    a.len()
                ));
            }
            for (index, (left, right)) in a.iter().zip(b.iter()).enumerate() {
                compare_json(left, right, &format!("{path}[{index}]"))?;
            }
            Ok(())
        }
        (Value::Object(a), Value::Object(b)) => {
            for (key, expected_value) in b {
                match a.get(key) {
                    Some(actual_value) => {
                        compare_json(actual_value, expected_value, &format!("{path}.{key}"))?
                    }
                    None => {
                        return Err(format!("{path}.{key}: missing, expected {expected_value}"));
                    }
                }
            }
            for (key, actual_value) in a {
                if !b.contains_key(key) {
                    return Err(format!("{path}.{key}: unexpected, got {actual_value}"));
                }
            }
            Ok(())
        }
        _ => Err(format!("{path}: expected {expected}, got {actual}")),
    }
}

#[test]
fn fixture_streams_match_javascript() {
    let fixture: Value = serde_json::from_str(MODEL_FIXTURE).expect("model fixture JSON");
    let now = fixture
        .get("now")
        .and_then(Value::as_f64)
        .expect("fixture now");
    let streams = fixture
        .get("streams")
        .and_then(Value::as_array)
        .expect("fixture streams");
    for stream in streams {
        let name = stream
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("<unnamed>");
        let messages = stream
            .get("messages")
            .and_then(Value::as_array)
            .expect("messages");
        let results = stream
            .get("results")
            .and_then(Value::as_array)
            .expect("results");
        let expected = stream.get("expected").expect("expected snapshot");
        let mut state = HubState::default();
        for (index, message_value) in messages.iter().enumerate() {
            let result = results.get(index).expect("result entry");
            let expected_changed = result
                .get("changed")
                .and_then(Value::as_bool)
                .expect("changed");
            let expected_kind = result.get("kind").and_then(Value::as_str).expect("kind");
            match StreamMessage::from_value(message_value, now) {
                Some(parsed) => {
                    let applied = state.apply(parsed, now);
                    if applied.changed != expected_changed {
                        panic!(
                            "stream {name} message {index}: changed expected {expected_changed}, got {}",
                            applied.changed
                        );
                    }
                    let actual_kind = serde_json::to_value(applied.kind).expect("kind serializes");
                    if actual_kind != Value::String(expected_kind.to_string()) {
                        panic!(
                            "stream {name} message {index}: kind expected {expected_kind}, got {actual_kind}"
                        );
                    }
                }
                None => {
                    if expected_changed {
                        panic!(
                            "stream {name} message {index}: from_value returned None but JavaScript changed state"
                        );
                    }
                }
            }
        }
        let actual = snapshot(&state, now);
        if let Err(error) = compare_json(&actual, expected, "$") {
            panic!("stream {name} mismatch at {error}");
        }
    }
}

#[test]
fn fixture_elapsed_matches_javascript() {
    let fixture: Value = serde_json::from_str(MODEL_FIXTURE).expect("model fixture JSON");
    let now = fixture
        .get("now")
        .and_then(Value::as_f64)
        .expect("fixture now");
    let elapsed = fixture
        .get("elapsed")
        .and_then(Value::as_array)
        .expect("elapsed entries");
    for (index, entry) in elapsed.iter().enumerate() {
        let start = entry.get("start").and_then(Value::as_f64).expect("start");
        let end = entry.get("end").and_then(Value::as_f64);
        let expected = entry
            .get("expected")
            .and_then(Value::as_str)
            .expect("expected");
        assert_eq!(
            format_elapsed(start, end, now),
            expected,
            "elapsed case {index}"
        );
    }
}

#[test]
fn fixture_chat_titles_match_javascript() {
    let fixture: Value = serde_json::from_str(MODEL_FIXTURE).expect("model fixture JSON");
    let cases = fixture["chatTitles"].as_array().expect("chatTitles array");
    assert!(!cases.is_empty());
    for (index, case) in cases.iter().enumerate() {
        let session = SessionRecord {
            key: "claude:s1".to_owned(),
            harness: case["harness"].as_str().expect("harness").to_owned(),
            title: String::new(),
            model: None,
            effort: None,
            folder: case["folder"].as_str().expect("folder").to_owned(),
            status: SessionStatus::Idle,
            turn: 0.0,
            turn_at: None,
            prompt: case["prompt"].as_str().map(str::to_owned),
            started_at: 0.0,
            updated_at: 0.0,
            implicit: false,
            review: None,
        };
        assert_eq!(
            chat_title(&session),
            case["expected"].as_str().expect("expected title"),
            "chatTitles case {index}"
        );
    }
}

#[test]
fn apply_reports_changes_like_javascript() {
    let mut state = HubState::default();
    assert_eq!(state.apply(hello(json!({})), NOW).kind, AppliedKind::Hello);

    let applied = state.apply(StreamMessage::Ping, NOW);
    assert!(!applied.changed);
    assert_eq!(applied.kind, AppliedKind::Ping);

    // A new call always counts as changed, even without any info.
    let applied = state.apply(change_message("a", json!({})), NOW);
    assert!(applied.changed);
    assert_eq!(applied.kind, AppliedKind::Change);
    assert_eq!(state.call("a").map(|call| call.info.started), Some(NOW));
    assert_eq!(state.call("a").map(|call| call.order), Some(1));
    assert_eq!(state.call("a").map(|call| call.doing.as_str()), Some(""));
    assert_eq!(state.call("a").map(|call| call.items.len()), Some(0));
    assert!(state.call("a").and_then(|call| call.end.as_ref()).is_none());

    // Sending the same empty info and doing does not change anything.
    let applied = state.apply(
        change_message("a", json!({"info": {"caller": ""}, "doing": ""})),
        NOW,
    );
    assert!(!applied.changed);

    // A valid end replaces the old one and always counts as changed.
    let applied = state.apply(
        change_message(
            "a",
            json!({"end": {"status": "done", "at": 10, "answer": "ok"}}),
        ),
        NOW,
    );
    assert!(applied.changed);
    assert_eq!(
        state
            .call("a")
            .and_then(|call| call.end.as_ref())
            .map(|end| end.status),
        Some(hub_protocol::EndStatus::Done)
    );
    let applied = state.apply(
        change_message(
            "a",
            json!({"end": {"status": "failed", "at": 20, "error": "bad"}}),
        ),
        NOW,
    );
    assert!(applied.changed);
    assert_eq!(
        state
            .call("a")
            .and_then(|call| call.end.as_ref())
            .map(|end| end.status),
        Some(hub_protocol::EndStatus::Failed)
    );
    let repeated = state.apply(
        change_message(
            "a",
            json!({"end": {"status": "failed", "at": 20, "error": "bad"}}),
        ),
        NOW,
    );
    assert!(repeated.changed);

    // Settings only report a change when a value changed.
    let applied = state.apply(
        StreamMessage::Settings {
            settings: json!({"theme": "dark", "bogus": true}),
            rev: None,
        },
        NOW,
    );
    assert!(applied.changed);
    let applied = state.apply(
        StreamMessage::Settings {
            settings: json!({"theme": "dark"}),
            rev: None,
        },
        NOW,
    );
    assert!(!applied.changed);

    // Update status only reports a change when it differs.
    let update =
        json!({"type": "update", "update": {"available": true, "currentVersion": "0.6.0"}});
    let first_update = state.apply(message(update.clone(), NOW), NOW);
    assert!(first_update.changed);
    let second_update = state.apply(message(update, NOW), NOW);
    assert!(!second_update.changed);

    let apps = json!({"type": "agentApps", "text": "Last check: done."});
    assert!(state.apply(message(apps.clone(), NOW), NOW).changed);
    assert!(!state.apply(message(apps, NOW), NOW).changed);
    assert_eq!(state.agent_apps, "Last check: done.");

    // Sessions always report a change, even for the same key.
    assert!(state.apply(session_message("claude:s1"), NOW).changed);
    assert!(state.apply(session_message("claude:s1"), NOW).changed);

    // Dropping or removing something that does not exist reports no change.
    let drop_missing = state.apply(
        message(json!({"type": "drop", "ids": ["missing"]}), NOW),
        NOW,
    );
    assert!(!drop_missing.changed);
    let gone_missing = state.apply(
        message(json!({"type": "session-gone", "key": "missing"}), NOW),
        NOW,
    );
    assert!(!gone_missing.changed);

    // Harnesses always report a change, including null.
    assert!(
        state
            .apply(
                message(
                    json!({"type": "harnesses", "open": ["claude", "", "codex"]}),
                    NOW
                ),
                NOW
            )
            .changed
    );
    assert_eq!(
        state.open_harnesses,
        Some(vec!["claude".to_string(), "codex".to_string()])
    );
    assert!(
        state
            .apply(
                message(json!({"type": "harnesses", "open": null}), NOW),
                NOW
            )
            .changed
    );
    assert_eq!(state.open_harnesses, None);

    // Closing always reports changed, even twice.
    assert!(state.apply(StreamMessage::Close, NOW).changed);
    assert!(state.apply(StreamMessage::Close, NOW).changed);
}

#[test]
fn settings_revisions_ignore_delayed_broadcasts_and_hello_resets_them() {
    let mut state = HubState::default();
    state.apply(
        message(
            json!({"type": "hello", "settings": {"show": "all"}, "settingsRev": 6}),
            NOW,
        ),
        NOW,
    );
    assert_eq!(state.settings_rev, Some(6));
    assert_eq!(state.settings.show, ShowMode::All);

    // A delayed older broadcast is ignored completely.
    let stale = state.apply(
        message(
            json!({"type": "settings", "settings": {"show": "task"}, "settingsRev": 5}),
            NOW,
        ),
        NOW,
    );
    assert!(!stale.changed);
    assert_eq!(state.settings_rev, Some(6));
    assert_eq!(state.settings.show, ShowMode::All);

    // A newer broadcast applies and moves the revision forward.
    let fresh = state.apply(
        message(
            json!({"type": "settings", "settings": {"show": "active"}, "settingsRev": 7}),
            NOW,
        ),
        NOW,
    );
    assert!(fresh.changed);
    assert_eq!(state.settings_rev, Some(7));
    assert_eq!(state.settings.show, ShowMode::Active);

    // Hello always adopts its revision, even when a server restart reset it to zero.
    state.apply(
        message(
            json!({"type": "hello", "settings": {"show": "task"}, "settingsRev": 0}),
            NOW,
        ),
        NOW,
    );
    assert_eq!(state.settings_rev, Some(0));
    assert_eq!(state.settings.show, ShowMode::Task);

    // Legacy messages without settingsRev keep working.
    let legacy = state.apply(
        StreamMessage::Settings {
            settings: json!({"show": "all"}),
            rev: None,
        },
        NOW,
    );
    assert!(legacy.changed);
    assert_eq!(state.settings_rev, Some(0));
    assert_eq!(state.settings.show, ShowMode::All);
}

#[test]
fn hello_merges_settings_clears_calls_and_keeps_order_counter() {
    let mut state = HubState::default();
    state.apply(hello(json!({"theme": "dark", "minimap": false})), NOW);
    assert_eq!(state.settings.theme, Theme::Dark);
    assert!(!state.settings.minimap);

    let update = message(
        json!({"type": "update", "update": {"available": true, "currentVersion": "0.6.0"}}),
        NOW,
    );
    state.apply(update, NOW);
    assert!(state.update.is_some());

    state.apply(session_message("claude:old"), NOW);
    state.apply(
        change_message(
            "a",
            json!({"info": {"caller": "claude", "session": "claude:old", "started": 100}}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "b",
            json!({"info": {"caller": "claude", "session": "claude:old", "started": 200}}),
        ),
        NOW,
    );
    assert_eq!(state.call("a").map(|call| call.order), Some(1));
    assert_eq!(state.call("b").map(|call| call.order), Some(2));
    assert_eq!(state.chats(NOW).len(), 1);

    // A hello without `update` keeps the old update status, and settings merge instead of reset.
    state.apply(hello(json!({"show": "all"})), NOW);
    assert_eq!(state.settings.theme, Theme::Dark);
    assert_eq!(state.settings.show, ShowMode::All);
    assert!(!state.settings.minimap);
    assert!(state.update.is_some());
    assert!(state.calls().is_empty());
    assert!(state.chats(NOW).is_empty());

    // A hello with a top-level `update` replaces it, and `update: null` clears it.
    state.apply(
        message(
            json!({
                "type": "hello", "v": 2, "version": "0.6.0", "platform": "win32", "canPin": true,
                "settings": {},
                "update": {"available": true, "currentVersion": "0.7.0"}
            }),
            NOW,
        ),
        NOW,
    );
    assert_eq!(
        state
            .update
            .as_ref()
            .map(|update| update.current_version.as_str()),
        Some("0.7.0")
    );
    state.apply(
        message(
            json!({
                "type": "hello", "v": 2, "version": "0.6.0", "platform": "win32", "canPin": true,
                "settings": {},
                "update": null
            }),
            NOW,
        ),
        NOW,
    );
    assert!(state.update.is_none());

    // The order counter keeps counting after a hello.
    state.apply(
        change_message(
            "c",
            json!({"info": {"caller": "claude", "session": "claude:new"}}),
        ),
        NOW,
    );
    assert_eq!(state.call("c").map(|call| call.order), Some(3));
    assert_eq!(state.call("c").map(|call| call.info.started), Some(NOW));
}

#[test]
fn reset_clears_items_end_and_doing_then_applies_the_rest() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1", "title": "Old", "started": 100},
                "doing": "Working",
                "items": [{"key": "k", "kind": "text", "text": "old"}],
                "end": {"status": "done", "at": 200, "answer": "ok"}
            }),
        ),
        NOW,
    );
    assert_eq!(state.call("a").map(|call| call.items.len()), Some(1));
    assert!(state.call("a").and_then(|call| call.end.as_ref()).is_some());

    let applied = state.apply(
        change_message(
            "a",
            json!({
                "reset": true,
                "info": {"title": "Again"},
                "items": [{"key": "n", "kind": "tool", "text": "new"}]
            }),
        ),
        NOW,
    );
    assert!(applied.changed);
    let call = state.call("a").expect("call exists");
    assert_eq!(call.info.title, "Again");
    assert_eq!(call.doing, "");
    assert!(call.end.is_none());
    assert_eq!(call.items.len(), 1);
    assert_eq!(call.items.first().map(|item| item.key.as_str()), Some("n"));
}

#[test]
fn drop_rebuilds_call_lookup_and_keeps_order() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    for id in ["a", "b", "c"] {
        state.apply(
            change_message(
                id,
                json!({"info": {"caller": "claude", "session": "claude:s1"}}),
            ),
            NOW,
        );
    }
    let dropped = state.apply(
        message(json!({"type": "drop", "ids": ["a", "c"]}), NOW),
        NOW,
    );
    assert!(dropped.changed);
    assert_eq!(dropped.kind, AppliedKind::Drop);
    assert!(state.call("a").is_none());
    assert!(state.call("c").is_none());
    assert_eq!(state.call("b").map(|call| call.order), Some(2));
    assert_eq!(state.calls().len(), 1);

    // Re-adding a dropped id creates a fresh call with the next order.
    let readded = state.apply(
        change_message(
            "a",
            json!({"info": {"caller": "claude", "session": "claude:s1"}}),
        ),
        NOW,
    );
    assert!(readded.changed);
    assert_eq!(state.call("a").map(|call| call.order), Some(4));
    assert_eq!(state.calls().len(), 2);
}

#[test]
fn item_ops_update_in_place_and_skip_unknown_keys_without_kind() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1"},
                "items": [
                    {"key": "a", "kind": "text", "text": "Hello "},
                    {"key": "b", "kind": "tool", "text": "read", "state": "running"}
                ]
            }),
        ),
        NOW,
    );
    let applied = state.apply(
        change_message(
            "a",
            json!({
                "items": [
                    {"key": "a", "text": "world", "append": true},
                    {"key": "b", "state": "failed", "detail": "ENOENT"},
                    {"key": "c", "text": "no kind"}
                ]
            }),
        ),
        NOW,
    );
    assert!(applied.changed);
    let call = state.call("a").expect("call exists");
    assert_eq!(call.items.len(), 2);
    assert_eq!(
        call.items.first().map(|item| item.text.as_str()),
        Some("Hello world")
    );
    assert_eq!(
        call.items.get(1).and_then(|item| item.state),
        Some(hub_protocol::ItemState::Failed)
    );
    assert_eq!(
        call.items.get(1).map(|item| item.detail.as_str()),
        Some("ENOENT")
    );

    // Sending the same values again changes nothing.
    let applied = state.apply(
        change_message(
            "a",
            json!({
                "items": [
                    {"key": "a", "text": "Hello world"},
                    {"key": "b", "state": "failed", "detail": "ENOENT"}
                ]
            }),
        ),
        NOW,
    );
    assert!(!applied.changed);

    // A new key without a valid kind is skipped and reports no change by itself.
    let applied = state.apply(
        change_message(
            "a",
            json!({"items": [{"key": "d", "text": "still no kind"}]}),
        ),
        NOW,
    );
    assert!(!applied.changed);
    assert_eq!(state.call("a").map(|call| call.items.len()), Some(2));
}

#[test]
fn item_limit_keeps_the_newest_four_hundred_across_messages() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    let first_ops: Vec<Value> = (0..250)
        .map(|index| json!({"key": format!("k{index}"), "kind": "thinking", "text": index.to_string()}))
        .collect();
    let applied = state.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1", "started": 1},
                "items": first_ops
            }),
        ),
        NOW,
    );
    assert!(applied.changed);
    let call = state.call("a").expect("call exists");
    assert_eq!(call.items.len(), 250);
    assert_eq!(call.items.first().map(|item| item.key.as_str()), Some("k0"));

    let second_ops: Vec<Value> = (250..450)
        .map(|index| json!({"key": format!("k{index}"), "kind": "thinking", "text": index.to_string()}))
        .collect();
    let applied = state.apply(change_message("a", json!({"items": second_ops})), NOW);
    assert!(applied.changed);
    let call = state.call("a").expect("call exists");
    assert_eq!(call.items.len(), 400);
    assert_eq!(
        call.items.first().map(|item| item.key.as_str()),
        Some("k50")
    );
    assert_eq!(
        call.items.last().map(|item| item.key.as_str()),
        Some("k449")
    );

    // A dropped key without a kind is no longer known, so the op is skipped.
    let applied = state.apply(
        change_message("a", json!({"items": [{"key": "k0", "text": "lost"}]})),
        NOW,
    );
    assert!(!applied.changed);
    assert_eq!(state.call("a").map(|call| call.items.len()), Some(400));

    // One more new item drops the current oldest.
    let applied = state.apply(
        change_message(
            "a",
            json!({"items": [{"key": "fresh", "kind": "text", "text": "new"}]}),
        ),
        NOW,
    );
    assert!(applied.changed);
    let call = state.call("a").expect("call exists");
    assert_eq!(call.items.len(), 400);
    assert_eq!(
        call.items.first().map(|item| item.key.as_str()),
        Some("k51")
    );
    assert_eq!(
        call.items.last().map(|item| item.key.as_str()),
        Some("fresh")
    );
}

fn item_text(state: &HubState, call_id: &str, key: &str) -> String {
    state
        .call(call_id)
        .and_then(|call| call.items.iter().find(|item| item.key == key))
        .map(|item| item.text.clone())
        .expect("item exists")
}

#[test]
fn many_small_appends_match_one_big_append() {
    let piece = "0123456789abcdef0123456789abcdef0";
    let big = piece.repeat(500);
    assert!(big.len() > 16_000);
    let expected = format!("{}…", &big[..15_999]);

    let mut many = HubState::default();
    many.apply(hello(json!({})), NOW);
    many.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1"},
                "items": [{"key": "k", "kind": "text", "text": ""}]
            }),
        ),
        NOW,
    );
    let mut seen = String::new();
    for _ in 0..500 {
        let applied = many.apply(
            change_message(
                "a",
                json!({"items": [{"key": "k", "text": piece, "append": true}]}),
            ),
            NOW,
        );
        seen.push_str(piece);
        if seen.len() <= 16_000 {
            assert!(
                applied.changed,
                "a non-empty append that still fits must report a change"
            );
        }
    }
    assert_eq!(item_text(&many, "a", "k"), expected);
    let applied = many.apply(
        change_message(
            "a",
            json!({"items": [{"key": "k", "text": "more", "append": true}]}),
        ),
        NOW,
    );
    assert!(!applied.changed);

    let mut one = HubState::default();
    one.apply(hello(json!({})), NOW);
    one.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1"},
                "items": [{"key": "k", "kind": "text", "text": &big}]
            }),
        ),
        NOW,
    );
    assert_eq!(item_text(&one, "a", "k"), expected);
}

#[test]
fn text_limit_matches_server_cut_for_new_and_replaced_items() {
    let at_limit = "a".repeat(16_000);
    let longer = "a".repeat(16_001);
    let expected_cut = format!("{}…", "a".repeat(15_999));
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);

    state.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1"},
                "items": [
                    {"key": "exact", "kind": "text", "text": &at_limit},
                    {"key": "long", "kind": "text", "text": &longer}
                ]
            }),
        ),
        NOW,
    );
    assert_eq!(item_text(&state, "a", "exact"), at_limit);
    assert_eq!(item_text(&state, "a", "long"), expected_cut);
    assert_eq!(
        item_text(&state, "a", "long").encode_utf16().count(),
        16_000
    );

    // Counting is by UTF-16 unit, not by byte: 16,000 two-byte characters still fit whole.
    let wide = "é".repeat(16_000);
    state.apply(
        change_message(
            "a",
            json!({"items": [{"key": "wide", "kind": "text", "text": &wide}]}),
        ),
        NOW,
    );
    assert_eq!(item_text(&state, "a", "wide"), wide);

    // Replacing an existing item applies the same cut.
    state.apply(
        change_message("a", json!({"items": [{"key": "exact", "text": &longer}]})),
        NOW,
    );
    assert_eq!(item_text(&state, "a", "exact"), expected_cut);

    // Replacing with a short text clears the full state, so appends work again.
    state.apply(
        change_message("a", json!({"items": [{"key": "exact", "text": "short"}]})),
        NOW,
    );
    assert_eq!(item_text(&state, "a", "exact"), "short");
    let applied = state.apply(
        change_message(
            "a",
            json!({"items": [{"key": "exact", "text": "!", "append": true}]}),
        ),
        NOW,
    );
    assert!(applied.changed);
    assert_eq!(item_text(&state, "a", "exact"), "short!");

    // An empty append changes nothing, even before the item is full.
    let applied = state.apply(
        change_message(
            "a",
            json!({"items": [{"key": "exact", "text": "", "append": true}]}),
        ),
        NOW,
    );
    assert!(!applied.changed);
    assert_eq!(item_text(&state, "a", "exact"), "short!");
}

#[test]
fn appending_to_a_full_item_changes_nothing() {
    let long = "a".repeat(16_001);
    let expected = format!("{}…", "a".repeat(15_999));
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1"},
                "items": [{"key": "k", "kind": "text", "text": &long}]
            }),
        ),
        NOW,
    );
    for addition in ["b", "another piece", "😀", ""] {
        let applied = state.apply(
            change_message(
                "a",
                json!({"items": [{"key": "k", "text": addition, "append": true}]}),
            ),
            NOW,
        );
        assert!(
            !applied.changed,
            "append {addition:?} to a full item reported a change"
        );
        assert_eq!(item_text(&state, "a", "k"), expected);
    }
}

#[test]
fn two_unit_character_at_the_limit_is_never_split() {
    let exact = format!("{}😀", "a".repeat(15_998));
    assert_eq!(exact.encode_utf16().count(), 16_000);
    let crossing = format!("{}😀b", "a".repeat(15_998));
    assert_eq!(crossing.encode_utf16().count(), 16_001);
    // The server keeps half of the emoji here, which reaches us as a replacement character.
    let cut_expected = format!("{}\u{FFFD}…", "a".repeat(15_998));

    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1"},
                "items": [
                    {"key": "exact", "kind": "text", "text": &exact},
                    {"key": "crossing", "kind": "text", "text": &crossing}
                ]
            }),
        ),
        NOW,
    );
    assert_eq!(item_text(&state, "a", "exact"), exact);
    let cut = item_text(&state, "a", "crossing");
    assert_eq!(cut, cut_expected);
    assert_eq!(cut.encode_utf16().count(), 16_000);
    assert!(!cut.contains('😀'));

    // An emoji can finish an appended item exactly at the cap; the next append cuts it.
    let mut appended = HubState::default();
    appended.apply(hello(json!({})), NOW);
    appended.apply(
        change_message(
            "a",
            json!({
                "info": {"caller": "claude", "session": "claude:s1"},
                "items": [{"key": "k", "kind": "text", "text": "a".repeat(15_998)}]
            }),
        ),
        NOW,
    );
    let applied = appended.apply(
        change_message(
            "a",
            json!({"items": [{"key": "k", "text": "😀", "append": true}]}),
        ),
        NOW,
    );
    assert!(applied.changed);
    assert_eq!(item_text(&appended, "a", "k"), exact);
    let applied = appended.apply(
        change_message(
            "a",
            json!({"items": [{"key": "k", "text": "b", "append": true}]}),
        ),
        NOW,
    );
    assert!(applied.changed);
    assert_eq!(item_text(&appended, "a", "k"), cut_expected);
    let applied = appended.apply(
        change_message(
            "a",
            json!({"items": [{"key": "k", "text": "c", "append": true}]}),
        ),
        NOW,
    );
    assert!(!applied.changed);
    assert_eq!(item_text(&appended, "a", "k"), cut_expected);
}

#[test]
fn resolve_session_key_handles_empty_sessions_parents_and_orphans() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        change_message(
            "parent",
            json!({"info": {"caller": "claude", "session": "", "started": 10}}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "child",
            json!({"info": {"caller": "codex", "parent": "parent", "session": "", "started": 20}}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "rooted",
            json!({"info": {"caller": "claude", "session": "claude:s1", "started": 30}}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "under-rooted",
            json!({"info": {"caller": "codex", "parent": "rooted", "started": 40}}),
        ),
        NOW,
    );
    state.apply(
        change_message("nameless", json!({"info": {"started": 50}})),
        NOW,
    );

    let parent = state.call("parent").expect("parent call");
    assert_eq!(state.resolve_session_key(parent), "orphan:claude");
    let child = state.call("child").expect("child call");
    assert_eq!(state.resolve_session_key(child), "orphan:codex");
    let under_rooted = state.call("under-rooted").expect("under-rooted call");
    assert_eq!(state.resolve_session_key(under_rooted), "claude:s1");
    let nameless = state.call("nameless").expect("nameless call");
    assert_eq!(state.resolve_session_key(nameless), "orphan:unknown");

    let chats = state.chats(NOW);
    let keys: Vec<&str> = chats.iter().map(|chat| chat.key.as_str()).collect();
    assert!(keys.contains(&"orphan:claude"));
    assert!(keys.contains(&"orphan:codex"));
    assert!(keys.contains(&"orphan:unknown"));
    assert!(keys.contains(&"claude:s1"));
    let orphan_codex = chats
        .iter()
        .find(|chat| chat.key == "orphan:codex")
        .expect("orphan chat");
    assert_eq!(orphan_codex.harness, "codex");
    assert_eq!(orphan_codex.harness_name, "OpenAI Codex");
    assert!(orphan_codex.implicit);
    let orphan_unknown = chats
        .iter()
        .find(|chat| chat.key == "orphan:unknown")
        .expect("unknown orphan chat");
    assert_eq!(orphan_unknown.harness, "unknown");
    assert_eq!(orphan_unknown.harness_name, "unknown");
}

#[test]
fn stats_counts_panel_groups_and_statuses() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(session_message("claude:s1"), NOW);
    state.apply(
        change_message(
            "p1",
            json!({"info": {"caller": "claude", "session": "claude:s1", "panel": "team", "started": 100}}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "p2",
            json!({"info": {"caller": "claude", "session": "claude:s1", "panel": "team", "started": 200}}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "p3",
            json!({
                "info": {"caller": "claude", "session": "claude:s1", "panel": "other", "started": 300},
                "end": {"status": "done", "at": 400}
            }),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "p4",
            json!({
                "info": {"caller": "claude", "session": "claude:s1", "started": 500},
                "end": {"status": "timeout", "at": 600}
            }),
        ),
        NOW,
    );
    let trees = state.visible_trees(ShowMode::All, NOW);
    let stats = state.stats(&trees);
    assert_eq!(stats.total, 5);
    assert_eq!(stats.running, 3);
    assert_eq!(stats.done, 1);
    assert_eq!(stats.failed, 1);
    assert_eq!(stats.panels, 2);
}

#[test]
fn sibling_call_ids_group_panels_by_id_across_parents() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    add_call(
        &mut state,
        "root",
        json!({"caller": "claude", "session": "claude:s1"}),
    );
    add_call(
        &mut state,
        "plain",
        json!({"caller": "claude", "session": "claude:s1", "parent": "root"}),
    );
    add_call(
        &mut state,
        "p1a",
        json!({
            "caller": "claude", "session": "claude:s1", "parent": "root", "panel": "alpha"
        }),
    );
    add_call(
        &mut state,
        "p1b",
        json!({
            "caller": "claude", "session": "claude:s2", "panel": "alpha"
        }),
    );
    add_call(
        &mut state,
        "p2a",
        json!({
            "caller": "claude", "session": "claude:s1", "parent": "root", "panel": "beta"
        }),
    );
    add_call(
        &mut state,
        "other-root",
        json!({"caller": "claude", "session": "claude:s1"}),
    );
    add_call(
        &mut state,
        "p1c",
        json!({
            "caller": "claude",
            "session": "claude:s1",
            "parent": "other-root",
            "panel": "alpha"
        }),
    );
    add_call(
        &mut state,
        "p2b",
        json!({
            "caller": "claude", "session": "claude:s1", "parent": "root", "panel": "beta"
        }),
    );

    // Both panels share `root`; alpha also spans another parent, no parent and another session.
    assert_strings(state.sibling_call_ids("p1a"), &["p1a", "p1b", "p1c"]);
    assert_strings(state.sibling_call_ids("p2b"), &["p2a", "p2b"]);

    // A re-added call has a newer order and moves to the end of its panel.
    state.apply(message(json!({"type": "drop", "ids": ["p1a"]}), NOW), NOW);
    add_call(
        &mut state,
        "p1a",
        json!({
            "caller": "claude", "session": "claude:s1", "parent": "root", "panel": "alpha"
        }),
    );
    assert_strings(state.sibling_call_ids("p1a"), &["p1b", "p1c", "p1a"]);
}

#[test]
fn sibling_call_ids_non_panel_uses_session_and_safe_parent() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(session_message("claude:s1"), NOW);
    state.apply(session_message("claude:s2"), NOW);
    add_call(
        &mut state,
        "root",
        json!({"caller": "claude", "session": "claude:s1"}),
    );
    add_call(
        &mut state,
        "plain-a",
        json!({"caller": "claude", "session": "claude:s1", "parent": "root"}),
    );
    add_call(
        &mut state,
        "panel-a",
        json!({
            "caller": "claude", "session": "claude:s1", "parent": "root", "panel": "alpha"
        }),
    );
    add_call(
        &mut state,
        "panel-b",
        json!({
            "caller": "claude", "session": "claude:s1", "parent": "root", "panel": "beta"
        }),
    );
    add_call(
        &mut state,
        "nested",
        json!({"caller": "claude", "session": "claude:s1", "parent": "plain-a"}),
    );
    add_call(
        &mut state,
        "other-session",
        json!({"caller": "claude", "session": "claude:s2", "parent": "root"}),
    );
    add_call(
        &mut state,
        "top-a",
        json!({"caller": "claude", "session": "claude:s1"}),
    );
    add_call(
        &mut state,
        "top-panel",
        json!({
            "caller": "claude", "session": "claude:s1", "panel": "alpha"
        }),
    );
    add_call(
        &mut state,
        "cycle-a",
        json!({"caller": "claude", "session": "claude:s1", "parent": "cycle-b"}),
    );
    add_call(
        &mut state,
        "cycle-b",
        json!({"caller": "claude", "session": "claude:s1", "parent": "cycle-a"}),
    );
    add_call(
        &mut state,
        "self-parent",
        json!({"caller": "claude", "session": "claude:s1", "parent": "self-parent"}),
    );
    add_call(
        &mut state,
        "empty-panel",
        json!({
            "caller": "claude", "session": "claude:s1", "parent": "root", "panel": ""
        }),
    );

    // Panels sharing a safe parent are included by a non-panel selection in that session.
    // An empty panel name behaves like a normal call, as it does in JavaScript.
    assert_strings(
        state.sibling_call_ids("plain-a"),
        &["plain-a", "panel-a", "panel-b", "empty-panel"],
    );
    assert_strings(
        state.sibling_call_ids("empty-panel"),
        &["plain-a", "panel-a", "panel-b", "empty-panel"],
    );
    assert_strings(state.sibling_call_ids("nested"), &["nested"]);

    // Top-level calls include panels and calls whose parent cycles are unsafe (treated as top level).
    assert_strings(
        state.sibling_call_ids("top-a"),
        &[
            "root",
            "top-a",
            "top-panel",
            "cycle-a",
            "cycle-b",
            "self-parent",
        ],
    );
}

#[test]
fn sibling_call_ids_returns_empty_for_missing_ids() {
    let mut state = HubState::default();
    assert!(state.sibling_call_ids("missing").is_empty());
    state.apply(hello(json!({})), NOW);
    add_call(
        &mut state,
        "a",
        json!({"caller": "claude", "session": "claude:s1"}),
    );
    assert!(state.sibling_call_ids("missing").is_empty());
    assert!(state.sibling_call_ids("").is_empty());
    assert_strings(state.sibling_call_ids("a"), &["a"]);
}

#[test]
fn locale_compare_keys_match_javascript_mixed_case_ascii() {
    assert_eq!(compare_locale_keys("claude:a", "claude:A"), Ordering::Less);
    assert_eq!(
        compare_locale_keys("claude:A", "claude:a"),
        Ordering::Greater
    );
    assert_eq!(compare_locale_keys("a", "B"), Ordering::Less);
    assert_eq!(compare_locale_keys("A", "b"), Ordering::Less);
    assert_eq!(compare_locale_keys("ab", "aB"), Ordering::Less);
    assert_eq!(compare_locale_keys("aB", "Ab"), Ordering::Less);
    assert_eq!(compare_locale_keys("Ab", "AB"), Ordering::Less);
    assert_eq!(compare_locale_keys("claude:10", "claude:2"), Ordering::Less);
    assert_eq!(compare_locale_keys("a b", "a_b"), Ordering::Less);
    assert_eq!(compare_locale_keys("a_b", "a-b"), Ordering::Less);
    assert_eq!(compare_locale_keys("a-b", "a:b"), Ordering::Less);
    assert_eq!(compare_locale_keys("same", "same"), Ordering::Equal);

    let mut keys = vec!["claude:B", "claude:a", "claude:A", "claude:b"];
    keys.sort_by(|a, b| compare_locale_keys(a, b));
    assert_eq!(keys, vec!["claude:a", "claude:A", "claude:b", "claude:B"]);
}

#[test]
fn locale_compare_keys_keeps_non_ascii_deterministic() {
    assert_eq!(compare_locale_keys("claude:é", "claude:é"), Ordering::Equal);
    assert_eq!(compare_locale_keys("claude:z", "claude:é"), Ordering::Less);
    assert_eq!(
        compare_locale_keys("claude:é", "claude:É"),
        Ordering::Greater
    );

    let mut keys = vec!["claude:é", "claude:z", "claude:😀", "claude:É", "claude:a"];
    keys.sort_by(|a, b| compare_locale_keys(a, b));
    assert_eq!(
        keys,
        vec!["claude:a", "claude:z", "claude:É", "claude:é", "claude:😀"]
    );
}

#[test]
fn session_sort_tie_break_matches_locale_order() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    for key in [
        "claude:B",
        "claude:a",
        "claude:10",
        "claude:A",
        "claude:2",
        "claude:b",
    ] {
        state.apply(session_message(key), NOW);
    }
    let expected = [
        "claude:10",
        "claude:2",
        "claude:a",
        "claude:A",
        "claude:b",
        "claude:B",
    ];
    let chats: Vec<String> = state.chats(NOW).into_iter().map(|chat| chat.key).collect();
    assert_strings(chats, &expected);
    let trees: Vec<String> = state
        .visible_trees(ShowMode::All, NOW)
        .into_iter()
        .map(|tree| tree.key)
        .collect();
    assert_strings(trees, &expected);
}

#[test]
fn synced_state_first_load_shows_nothing_until_it_is_complete() {
    let mut synced = SyncedState::default();
    let applied = synced.apply(hello(json!({})), NOW);
    assert_eq!(applied.kind, AppliedKind::Hello);
    assert!(applied.changed);
    assert!(synced.is_syncing());
    synced.apply(session_message("claude:first"), NOW);
    synced.apply(
        change_message(
            "first-call",
            json!({"info": {"caller": "claude", "session": "claude:first", "started": 100}}),
        ),
        NOW,
    );
    assert!(synced.visible().call("first-call").is_none());
    assert!(
        synced
            .visible()
            .visible_trees(ShowMode::All, NOW)
            .is_empty()
    );
    let applied = synced.apply(StreamMessage::Synced, NOW);
    assert_eq!(applied.kind, AppliedKind::Synced);
    assert!(!synced.is_syncing());
    assert!(synced.visible().call("first-call").is_some());
}

#[test]
fn synced_state_reconnect_keeps_previous_picture_until_synced() {
    let mut synced = SyncedState::default();
    synced.apply(hello(json!({})), NOW);
    synced.apply(session_message("claude:old"), NOW);
    synced.apply(
        change_message(
            "old-call",
            json!({"info": {"caller": "claude", "session": "claude:old", "started": 100}}),
        ),
        NOW,
    );
    synced.apply(StreamMessage::Synced, NOW);

    synced.apply(hello(json!({"show": "all"})), NOW);
    assert!(synced.is_syncing());
    // The old picture stays visible; new messages only feed the live state.
    assert!(synced.visible().call("old-call").is_some());
    assert_eq!(synced.visible().settings.show, ShowMode::Task);
    synced.apply(session_message("claude:new"), NOW);
    synced.apply(
        change_message(
            "new-call",
            json!({"info": {"caller": "claude", "session": "claude:new", "started": 200}}),
        ),
        NOW,
    );
    assert!(synced.visible().call("new-call").is_none());
    assert!(synced.visible().call("old-call").is_some());

    synced.apply(StreamMessage::Synced, NOW);
    assert!(!synced.is_syncing());
    assert!(synced.visible().call("new-call").is_some());
    assert!(synced.visible().call("old-call").is_none());
    assert_eq!(synced.visible().settings.show, ShowMode::All);
}

#[test]
fn synced_state_second_hello_before_synced_keeps_the_older_picture() {
    let mut synced = SyncedState::default();
    synced.apply(hello(json!({})), NOW);
    synced.apply(session_message("claude:complete"), NOW);
    synced.apply(
        change_message(
            "complete-call",
            json!({"info": {"caller": "claude", "session": "claude:complete", "started": 100}}),
        ),
        NOW,
    );
    synced.apply(StreamMessage::Synced, NOW);

    synced.apply(hello(json!({"show": "all"})), NOW);
    synced.apply(session_message("claude:partial"), NOW);
    synced.apply(
        change_message(
            "partial-call",
            json!({"info": {"caller": "claude", "session": "claude:partial", "started": 200}}),
        ),
        NOW,
    );
    synced.apply(hello(json!({"show": "active"})), NOW);
    assert!(synced.is_syncing());
    assert!(synced.visible().call("complete-call").is_some());
    assert!(synced.visible().call("partial-call").is_none());
    assert_eq!(synced.visible().settings.show, ShowMode::Task);

    synced.apply(StreamMessage::Synced, NOW);
    assert!(!synced.is_syncing());
    assert!(synced.visible().call("complete-call").is_none());
    assert!(synced.visible().call("partial-call").is_none());
    assert_eq!(synced.visible().settings.show, ShowMode::Active);
}

#[test]
fn synced_state_close_is_visible_while_syncing() {
    let mut synced = SyncedState::default();
    synced.apply(hello(json!({})), NOW);
    synced.apply(session_message("claude:old"), NOW);
    synced.apply(
        change_message(
            "old-call",
            json!({"info": {"caller": "claude", "session": "claude:old", "started": 100}}),
        ),
        NOW,
    );
    synced.apply(StreamMessage::Synced, NOW);
    assert!(!synced.visible().closed);

    synced.apply(hello(json!({})), NOW);
    assert!(synced.is_syncing());
    let applied = synced.apply(StreamMessage::Close, NOW);
    assert_eq!(applied.kind, AppliedKind::Close);
    assert!(applied.changed);
    assert!(synced.visible().closed);
    // The old picture is still there until synced.
    assert!(synced.visible().call("old-call").is_some());
    synced.apply(StreamMessage::Synced, NOW);
    assert!(synced.visible().closed);
}

fn test_node(id: &str, parent_id: Option<&str>) -> Node {
    Node {
        id: id.to_string(),
        kind: NodeKind::Call,
        call_id: Some(id.to_string()),
        session_key: "claude:s1".to_string(),
        parent_id: parent_id.map(str::to_string),
        role: NodeRole::Implementor,
        title: id.to_string(),
        subtitle: String::new(),
        model: String::new(),
        effort: String::new(),
        access: String::new(),
        folder: String::new(),
        folder_full: String::new(),
        own_folder: String::new(),
        doing: String::new(),
        prompt: String::new(),
        steps: 0.0,
        steps_label: String::new(),
        review_label: None,
        started_at: 0.0,
        ended_at: None,
        status: NodeStatus::Working,
        status_text: "working".to_string(),
        running: true,
        order: 0.0,
        runs_in: None,
        harness: String::new(),
        app_title: String::new(),
    }
}

fn test_tree(nodes: Vec<Node>) -> Tree {
    Tree {
        key: "claude:s1".to_string(),
        root_id: Some("root".to_string()),
        nodes,
    }
}

fn node_ids(tree: &Tree) -> Vec<&str> {
    tree.nodes.iter().map(|node| node.id.as_str()).collect()
}

#[test]
fn filter_collapsed_hides_descendants_and_counts_visible_collapsed_nodes() {
    let tree = test_tree(vec![
        test_node("root", None),
        test_node("a", Some("root")),
        test_node("b", Some("a")),
        test_node("c", Some("b")),
        test_node("d", Some("root")),
        // A cycle that must end.
        test_node("e", Some("f")),
        test_node("f", Some("e")),
    ]);

    // Nothing collapsed: every node stays and no counts are produced.
    let empty = HashSet::new();
    let (trees, counts) = filter_collapsed(std::slice::from_ref(&tree), &empty);
    assert_eq!(trees.first().map(|tree| tree.nodes.len()), Some(7));
    assert!(counts.is_empty());

    // Collapsing A hides B and C, leaving the rest in order; unknown ids are ignored.
    let mut collapsed = HashSet::new();
    collapsed.insert("a".to_string());
    collapsed.insert("missing".to_string());
    let (trees, counts) = filter_collapsed(std::slice::from_ref(&tree), &collapsed);
    assert_eq!(node_ids(&trees[0]), vec!["root", "a", "d", "e", "f"]);
    assert_eq!(counts.get("a"), Some(&2));
    assert!(!counts.contains_key("missing"));

    // Nested collapse: B is hidden by A, so only the visible A is counted, and A still counts B's subtree.
    let mut nested = HashSet::new();
    nested.insert("a".to_string());
    nested.insert("b".to_string());
    let (trees, counts) = filter_collapsed(std::slice::from_ref(&tree), &nested);
    assert_eq!(node_ids(&trees[0]), vec!["root", "a", "d", "e", "f"]);
    assert_eq!(counts.get("a"), Some(&2));
    assert!(!counts.contains_key("b"));
}

#[test]
fn filter_collapsed_handles_cycles_in_parent_chains() {
    let tree = test_tree(vec![
        test_node("root", None),
        test_node("e", Some("f")),
        test_node("f", Some("e")),
        test_node("self", Some("self")),
        test_node("child", Some("e")),
    ]);
    let mut collapsed = HashSet::new();
    collapsed.insert("e".to_string());
    let (trees, counts) = filter_collapsed(std::slice::from_ref(&tree), &collapsed);
    // F is hidden by E; E is not hidden by itself in the cycle, and the self-parent is ignored.
    assert_eq!(node_ids(&trees[0]), vec!["root", "e", "self"]);
    assert_eq!(counts.get("e"), Some(&2));
}

#[test]
fn folder_short_and_format_elapsed_edge_cases() {
    assert_eq!(folder_short("   "), "");
    assert_eq!(folder_short("/a/"), "a");
    assert_eq!(folder_short("C:\\work\\repo\\agent-hub"), "repo/agent-hub");
    assert_eq!(format_elapsed(0.0, None, NOW), "0s");
    assert_eq!(format_elapsed(f64::NAN, None, NOW), "0s");
    assert_eq!(format_elapsed(1000.0, Some(f64::NAN), 6000.0), "5s");
    assert_eq!(format_elapsed(1000.0, Some(1000.0), NOW), "0s");
    assert_eq!(
        format_elapsed(1000.0, Some(1000.0 + 59.999 * 1000.0), NOW),
        "59s"
    );
}

#[test]
fn specialist_roles_flow_through_calls_nodes_and_labels() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(session_message("claude:s1"), NOW);
    state.apply(
        change_message(
            "tests",
            json!({"info": {
                "caller": "claude", "session": "claude:s1", "title": "Regression tests",
                "role": "test-writer", "readOnly": false, "started": 1000
            }}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "merge",
            json!({"info": {
                "caller": "claude", "session": "claude:s1", "title": "Branch merge",
                "role": "merger", "readOnly": false, "started": 1050
            }}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "cleanup",
            json!({"info": {
                "caller": "claude", "session": "claude:s1", "title": "Dead code cleanup",
                "role": "debloater", "readOnly": true, "started": 1100
            }}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "untitled",
            json!({"info": {"caller": "claude", "session": "claude:s1", "role": "test-writer", "started": 1200}}),
        ),
        NOW,
    );
    assert_eq!(
        state.call("tests").and_then(|call| call.info.role),
        Some(Role::TestWriter)
    );
    assert_eq!(
        state.call("merge").and_then(|call| call.info.role),
        Some(Role::Merger)
    );
    assert_eq!(
        state.call("cleanup").and_then(|call| call.info.role),
        Some(Role::Debloater)
    );
    let trees = state.visible_trees(ShowMode::All, NOW);
    let nodes = &trees[0].nodes;
    let writer = nodes
        .iter()
        .find(|node| node.title == "Regression tests")
        .expect("test writer node");
    let merger = nodes
        .iter()
        .find(|node| node.title == "Branch merge")
        .expect("merger node");
    let debloater = nodes
        .iter()
        .find(|node| node.title == "Dead code cleanup")
        .expect("debloater node");
    assert_eq!(writer.role, NodeRole::TestWriter);
    assert_eq!(merger.role, NodeRole::Merger);
    assert_eq!(debloater.role, NodeRole::Debloater);
    assert_eq!(
        serde_json::to_value(writer.role).expect("serialize role"),
        json!("test-writer")
    );
    assert_eq!(
        serde_json::to_value(merger.role).expect("serialize role"),
        json!("merger")
    );
    assert_eq!(
        serde_json::to_value(debloater.role).expect("serialize role"),
        json!("debloater")
    );
    assert_eq!(
        nodes
            .iter()
            .find(|node| node.call_id.as_deref() == Some("untitled"))
            .map(|node| node.title.as_str()),
        Some("Test Writer")
    );
    assert_eq!(role_label("test-writer"), "Test Writer");
    assert_eq!(role_label("merger"), "Merger");
    assert_eq!(role_label("debloater"), "Debloater");
    assert_eq!(role_label("architect"), "Architect");
    assert_eq!(role_label("custom"), "custom");
}

fn process_record(
    id: &str,
    pid: Option<u64>,
    harness: &str,
    name: &str,
    source: ProcessSource,
    status: ProcessStatus,
    description: &str,
) -> ProcessRecord {
    ProcessRecord {
        id: id.to_owned(),
        pid,
        harness: harness.to_owned(),
        name: name.to_owned(),
        source,
        status,
        description: description.to_owned(),
        last_seen_at: None,
        chats: vec![],
        calls: vec![],
    }
}

#[test]
fn processes_state_starts_loading_handles_reconnect_and_hello() {
    let mut state = HubState::default();
    assert!(state.processes.is_empty());
    assert_eq!(state.processes_state, ProcessState::Loading);
    assert_eq!(
        other_programs_message(state.processes_state, 0),
        "Looking for AI programs…"
    );

    let loading = message(
        json!({
            "type": "processes", "state": "loading",
            "processes": [{
                "id": "session:claude:s1", "pid": null, "harness": "claude", "name": "Claude Code",
                "source": "mcp", "status": "idle", "description": "Idle · connected to Hub"
            }]
        }),
        NOW,
    );
    let applied = state.apply(loading, NOW);
    assert!(applied.changed);
    assert_eq!(applied.kind, AppliedKind::Processes);
    assert_eq!(state.processes_state, ProcessState::Loading);
    assert_eq!(state.processes.len(), 1);
    assert_eq!(state.processes[0].pid, None);
    assert_eq!(
        other_programs_message(state.processes_state, state.other_programs().len()),
        "Looking for AI programs…"
    );

    let ready = message(
        json!({
            "type": "processes", "state": "ready",
            "processes": [
                {"id": "mcp:4200", "pid": 4200, "harness": "claude", "name": "Claude Code", "source": "mcp", "status": "working", "description": "Building the canvas UI", "lastSeenAt": 1700000000000_i64},
                {"id": "foreign:5100", "pid": 5100, "harness": "codex", "name": "codex", "source": "foreign", "status": "idle", "description": "Running externally · activity unavailable"},
                {"id": "foreign:5101", "pid": 5101, "harness": "codex", "name": "codex", "source": "foreign", "status": "unknown", "description": "  second   instance\nwith whitespace  "}
            ]
        }),
        NOW,
    );
    assert!(state.apply(ready, NOW).changed);
    assert_eq!(state.processes_state, ProcessState::Ready);
    assert_eq!(
        state.processes.len(),
        3,
        "same-name instances stay separate"
    );
    assert_eq!(state.processes[0].last_seen_at, Some(1_700_000_000_000.0));
    assert_eq!(state.processes[1].last_seen_at, None);
    assert_eq!(
        state.processes[2].description,
        "second instance with whitespace"
    );

    let repeated = message(
        json!({
            "type": "processes", "state": "ready",
            "processes": [
                {"id": "mcp:4200", "pid": 4200, "harness": "claude", "name": "Claude Code", "source": "mcp", "status": "working", "description": "Building the canvas UI", "lastSeenAt": 1700000000000_i64},
                {"id": "foreign:5100", "pid": 5100, "harness": "codex", "name": "codex", "source": "foreign", "status": "idle", "description": "Running externally · activity unavailable"},
                {"id": "foreign:5101", "pid": 5101, "harness": "codex", "name": "codex", "source": "foreign", "status": "unknown", "description": "second instance with whitespace"}
            ]
        }),
        NOW,
    );
    let applied = state.apply(repeated, NOW);
    assert!(!applied.changed);
    assert_eq!(applied.kind, AppliedKind::Processes);

    let empty = message(
        json!({"type": "processes", "state": "empty", "processes": []}),
        NOW,
    );
    assert!(state.apply(empty, NOW).changed);
    assert_eq!(state.processes_state, ProcessState::Empty);
    assert!(state.processes.is_empty());
    assert_eq!(
        other_programs_message(ProcessState::Empty, 0),
        "No other AI programs open."
    );
    let empty_again = message(
        json!({"type": "processes", "state": "empty", "processes": []}),
        NOW,
    );
    assert!(!state.apply(empty_again, NOW).changed);

    let unavailable = message(
        json!({
            "type": "processes", "state": "unavailable",
            "processes": [{"id": "a", "pid": 1, "harness": "claude", "source": "mcp", "status": "working", "description": "x"}]
        }),
        NOW,
    );
    assert!(state.apply(unavailable, NOW).changed);
    assert_eq!(state.processes_state, ProcessState::Unavailable);
    assert!(state.processes.is_empty());
    assert_eq!(
        other_programs_message(ProcessState::Unavailable, 0),
        "AI programs can't be detected right now."
    );

    // A ready snapshot whose entries were all malformed becomes the empty state.
    let malformed = message(
        json!({"type": "processes", "state": "ready", "processes": [{"id": "bad", "pid": -1}]}),
        NOW,
    );
    assert!(state.apply(malformed, NOW).changed);
    assert_eq!(state.processes_state, ProcessState::Empty);
    assert!(state.processes.is_empty());

    // Hello resets processes to loading until the fresh snapshot arrives.
    let ready = message(
        json!({
            "type": "processes", "state": "ready",
            "processes": [{"id": "mcp:1", "pid": 1, "harness": "claude", "name": "Claude Code", "source": "mcp", "status": "working", "description": "Planning"}]
        }),
        NOW,
    );
    assert!(state.apply(ready, NOW).changed);
    assert_eq!(state.processes.len(), 1);
    state.apply(hello(json!({})), NOW);
    assert!(state.processes.is_empty());
    assert_eq!(state.processes_state, ProcessState::Loading);
}

#[test]
fn process_labels_descriptions_and_fallbacks_match_javascript() {
    assert_eq!(
        process_display_name(&process_record(
            "1",
            Some(1),
            "claude",
            "claude.exe",
            ProcessSource::Mcp,
            ProcessStatus::Working,
            ""
        )),
        "Claude Code"
    );
    assert_eq!(
        process_display_name(&process_record(
            "1",
            Some(1),
            "codex",
            "",
            ProcessSource::Foreign,
            ProcessStatus::Unknown,
            ""
        )),
        "OpenAI Codex"
    );
    assert_eq!(
        process_display_name(&process_record(
            "1",
            Some(1),
            "unknown",
            "node.exe",
            ProcessSource::Unknown,
            ProcessStatus::Unknown,
            ""
        )),
        "node.exe"
    );
    assert_eq!(
        process_display_name(&process_record(
            "1",
            Some(1),
            "my-tool",
            "",
            ProcessSource::Unknown,
            ProcessStatus::Unknown,
            ""
        )),
        "my-tool"
    );
    assert_eq!(
        process_display_name(&process_record(
            "1",
            Some(1),
            "unknown",
            "",
            ProcessSource::Unknown,
            ProcessStatus::Unknown,
            ""
        )),
        "AI process"
    );
    assert_eq!(process_source_label(ProcessSource::Mcp), "MCP native");
    assert_eq!(process_source_label(ProcessSource::Foreign), "Foreign AI");
    assert_eq!(process_source_label(ProcessSource::Unknown), "Unknown");
    assert_eq!(process_status_label(ProcessStatus::Working), "working");
    assert_eq!(process_status_label(ProcessStatus::Idle), "idle");
    assert_eq!(process_status_label(ProcessStatus::Unknown), "unknown");
    assert_eq!(process_pid_label(Some(4242)), "PID 4242");
    assert_eq!(process_pid_label(None), "Session · no PID");
    assert_eq!(process_pid_label(Some(0)), "Session · no PID");

    let with_description = process_record(
        "1",
        Some(1),
        "claude",
        "Claude Code",
        ProcessSource::Mcp,
        ProcessStatus::Working,
        "Writing tests for the parser",
    );
    assert_eq!(
        process_description(&with_description),
        "Writing tests for the parser"
    );
    let mcp_idle = process_record(
        "1",
        None,
        "claude",
        "Claude Code",
        ProcessSource::Mcp,
        ProcessStatus::Idle,
        "",
    );
    assert_eq!(
        process_description(&mcp_idle),
        "Connected through MCP · activity unavailable"
    );
    let mcp_working = process_record(
        "1",
        None,
        "claude",
        "Claude Code",
        ProcessSource::Mcp,
        ProcessStatus::Working,
        "",
    );
    assert_eq!(process_description(&mcp_working), "Working through MCP");
    let foreign = process_record(
        "1",
        Some(1),
        "codex",
        "codex",
        ProcessSource::Foreign,
        ProcessStatus::Working,
        "",
    );
    assert_eq!(
        process_description(&foreign),
        "Running externally · activity unavailable"
    );

    assert_eq!(
        other_programs_message(ProcessState::Loading, 0),
        "Looking for AI programs…"
    );
    assert_eq!(other_programs_message(ProcessState::Loading, 2), "");
    assert_eq!(
        other_programs_message(ProcessState::Ready, 0),
        "No other AI programs open."
    );
    assert_eq!(other_programs_message(ProcessState::Ready, 2), "");
    assert_eq!(
        other_programs_message(ProcessState::Unavailable, 0),
        "AI programs can't be detected right now."
    );
    assert_eq!(
        other_programs_message(ProcessState::Empty, 0),
        "No other AI programs open."
    );
}

fn processes_message(state: &str, records: Value) -> StreamMessage {
    message(
        json!({"type": "processes", "state": state, "processes": records}),
        NOW,
    )
}

fn closed_session_message(key: &str) -> StreamMessage {
    message(
        json!({
            "type": "session",
            "session": {
                "key": key,
                "harness": key.split(':').next().unwrap_or("claude"),
                "title": "",
                "folder": "C:\\work\\repo\\agent-hub",
                "status": "closed",
                "turn": 1,
                "turnAt": 5000,
                "prompt": "Do it",
                "startedAt": 1000,
                "updatedAt": 9000,
            },
        }),
        NOW,
    )
}

fn find_node<'a>(trees: &'a [Tree], id: &str) -> &'a Node {
    trees
        .iter()
        .flat_map(|tree| tree.nodes.iter())
        .find(|node| node.id == id)
        .unwrap_or_else(|| panic!("missing canvas node {id}"))
}

fn other_program_ids(state: &HubState) -> Vec<String> {
    state
        .other_programs()
        .into_iter()
        .map(|row| row.id)
        .collect()
}

#[test]
fn process_records_leave_session_trees_unchanged() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(session_message("claude:s1"), NOW);
    add_call(
        &mut state,
        "c1",
        json!({"caller": "claude", "session": "claude:s1", "title": "Helper", "started": 2000}),
    );
    let before_visible = state.visible_trees(ShowMode::All, NOW);
    let before_canvas = state.canvas_trees(ShowMode::All, NOW);
    let before_stats = state.stats(&before_visible);
    state.apply(
        processes_message(
            "ready",
            json!([
                {"id": "mcp:1", "pid": 1, "harness": "claude", "name": "Claude Code",
                 "source": "mcp", "status": "working", "description": "MCP work"},
                {"id": "foreign:2", "pid": 2, "harness": "codex", "name": "codex",
                 "source": "foreign", "status": "idle", "description": "External"},
                {"id": "unknown:3", "pid": 3, "harness": "other",
                 "source": "hacked", "status": "unknown", "description": ""}
            ]),
        ),
        NOW,
    );
    let visible = state.visible_trees(ShowMode::All, NOW);
    assert_eq!(visible, before_visible);
    assert_eq!(state.canvas_trees(ShowMode::All, NOW), before_canvas);
    assert_eq!(state.stats(&visible), before_stats);
}

#[test]
fn a_program_shows_on_one_chat_and_counts_the_other_open_chats() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    for key in ["claude:s1", "claude:s2", "claude:s3"] {
        state.apply(session_message(key), NOW);
    }
    state.apply(
        processes_message(
            "ready",
            json!([{
                "id": "p1", "pid": 7, "harness": "claude", "name": "claude",
                "source": "mcp", "status": "working", "description": "Building",
                "chats": ["claude:s1"],
            }]),
        ),
        NOW,
    );
    let trees = state.canvas_trees(ShowMode::All, NOW);
    let one = find_node(&trees, "session:claude:s1")
        .runs_in
        .clone()
        .expect("runs in");
    assert_eq!(one.text, "Claude Code · 7");
    assert_eq!(one.hint, "MCP native · PID 7");
    assert_eq!(one.shared, "");
    assert_eq!(one.source, Some(ProcessSource::Mcp));
    assert_eq!(one.pid, Some(7));
    assert!(state.other_programs().is_empty());

    state.apply(
        processes_message(
            "ready",
            json!([{
                "id": "p1", "pid": 7, "harness": "claude", "name": "claude",
                "source": "mcp", "status": "working", "description": "Building",
                "chats": ["claude:s1", "claude:s2", "claude:s3"],
            }]),
        ),
        NOW,
    );
    let trees = state.canvas_trees(ShowMode::All, NOW);
    for key in ["claude:s1", "claude:s2", "claude:s3"] {
        let node = find_node(&trees, &format!("session:{key}"));
        let runs_in = node.runs_in.as_ref().expect("runs in");
        assert_eq!(runs_in.text, "Claude Code · 7", "{key}");
        assert_eq!(runs_in.shared, "+2 chats", "{key}");
        assert_eq!(runs_in.source, Some(ProcessSource::Mcp), "{key}");
    }

    state.apply(closed_session_message("claude:s3"), NOW);
    let trees = state.canvas_trees(ShowMode::All, NOW);
    for key in ["claude:s1", "claude:s2"] {
        let runs_in = find_node(&trees, &format!("session:{key}"))
            .runs_in
            .clone()
            .expect("runs in");
        assert_eq!(runs_in.shared, "+1 chat", "{key}");
    }
    let closed = find_node(&trees, "session:claude:s3");
    assert_eq!(closed.status, NodeStatus::Closed);
    assert_eq!(closed.doing, "Chat closed · app still open");
    let closed_runs_in = closed.runs_in.as_ref().expect("closed runs in");
    assert_eq!(closed_runs_in.text, "Claude Code");
    assert_eq!(closed_runs_in.hint, "");
    assert_eq!(closed_runs_in.shared, "");
    assert_eq!(closed_runs_in.source, None);
    assert_eq!(closed_runs_in.pid, None);
    assert!(state.other_programs().is_empty());
}

#[test]
fn a_running_helper_shows_its_program_until_it_ends_and_processes_report_again() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(session_message("claude:s1"), NOW);
    add_call(
        &mut state,
        "h1",
        json!({"caller": "claude", "session": "claude:s1", "started": 100}),
    );
    state.apply(
        processes_message(
            "ready",
            json!([{
                "id": "p1", "pid": 7, "harness": "codex", "name": "codex",
                "source": "foreign", "status": "working", "description": "",
                "calls": ["h1"],
            }]),
        ),
        NOW,
    );
    let trees = state.canvas_trees(ShowMode::All, NOW);
    let runs_in = find_node(&trees, "call:h1")
        .runs_in
        .as_ref()
        .expect("running helper program");
    assert_eq!(runs_in.text, "OpenAI Codex · 7");
    assert_eq!(runs_in.hint, "Foreign AI · PID 7");
    assert_eq!(runs_in.source, Some(ProcessSource::Foreign));
    assert_eq!(runs_in.pid, Some(7));
    assert!(state.other_programs().is_empty());

    state.apply(
        change_message("h1", json!({"end": {"status": "done", "at": 200}})),
        NOW,
    );
    let trees = state.canvas_trees(ShowMode::All, NOW);
    assert!(find_node(&trees, "call:h1").runs_in.is_none());
    assert!(
        state.other_programs().is_empty(),
        "the ended helper still links its process until the server reports again"
    );

    state.apply(
        processes_message(
            "ready",
            json!([{
                "id": "p1", "pid": 7, "harness": "codex", "name": "codex",
                "source": "foreign", "status": "idle", "description": "",
            }]),
        ),
        NOW,
    );
    let rows = state.other_programs();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "process:p1");
    assert_eq!(rows[0].name, "OpenAI Codex");
    assert_eq!(rows[0].pid, Some(7));
    assert_eq!(rows[0].source, ProcessSource::Foreign);
    assert_eq!(rows[0].note, "");
    assert_eq!(
        rows[0].hint,
        "Foreign AI · PID 7 · Running externally · activity unavailable"
    );
}

#[test]
fn an_app_with_only_closed_chats_stays_in_other_programs_and_says_the_app_is_open() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(closed_session_message("claude:s1"), NOW);
    state.apply(
        processes_message(
            "ready",
            json!([{
                "id": "p1", "pid": 7, "harness": "claude", "name": "claude",
                "source": "mcp", "status": "idle", "description": "",
                "chats": ["claude:s1"],
            }]),
        ),
        NOW,
    );
    let rows = state.other_programs();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].note, "Open, no active chat");
    assert_eq!(
        rows[0].hint,
        "MCP native · PID 7 · Connected through MCP · activity unavailable"
    );
    assert_eq!(
        other_programs_message(state.processes_state, rows.len()),
        ""
    );

    let trees = state.canvas_trees(ShowMode::All, NOW);
    let chat = find_node(&trees, "session:claude:s1");
    assert_eq!(chat.status, NodeStatus::Closed);
    assert_eq!(chat.doing, "Chat closed · app still open");
    let runs_in = chat.runs_in.as_ref().expect("closed chat runs in");
    assert_eq!(runs_in.source, None);
    assert_eq!(runs_in.pid, None);
    assert_eq!(runs_in.text, "Claude Code");
    assert_eq!(runs_in.hint, "");
}

#[test]
fn other_programs_are_sorted_by_source_name_pid_and_id() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        processes_message(
            "ready",
            json!([
                {"id": "u1", "pid": 3, "harness": "other", "name": "Beta", "source": "hacked", "status": "unknown"},
                {"id": "f2", "pid": 20, "harness": "codex", "name": "codex", "source": "foreign", "status": "idle"},
                {"id": "f1", "pid": 5, "harness": "codex", "name": "codex", "source": "foreign", "status": "idle"},
                {"id": "m3", "pid": null, "harness": "codex", "name": "codex", "source": "mcp", "status": "idle"},
                {"id": "m2", "pid": null, "harness": "codex", "name": "codex", "source": "mcp", "status": "idle"},
                {"id": "m1", "pid": 7, "harness": "claude", "name": "claude", "source": "mcp", "status": "idle"},
            ]),
        ),
        NOW,
    );
    assert_strings(
        other_program_ids(&state),
        &[
            "process:m1",
            "process:m2",
            "process:m3",
            "process:f1",
            "process:f2",
            "process:u1",
        ],
    );
}

#[test]
fn loading_hides_mcp_rows_but_keeps_foreign_and_unknown_programs() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    let records = json!([
        {"id": "mcp:1", "pid": 1, "harness": "claude", "name": "Claude Code", "source": "mcp", "status": "working"},
        {"id": "foreign:2", "pid": 2, "harness": "codex", "name": "codex", "source": "foreign", "status": "idle"},
        {"id": "unknown:3", "pid": 3, "harness": "other", "name": "Other", "source": "unknown", "status": "unknown"},
    ]);
    state.apply(processes_message("loading", records.clone()), NOW);
    assert_strings(
        other_program_ids(&state),
        &["process:foreign:2", "process:unknown:3"],
    );
    assert_eq!(other_programs_message(state.processes_state, 2), "");

    let mut only_mcp = HubState::default();
    only_mcp.apply(hello(json!({})), NOW);
    only_mcp.apply(
        processes_message(
            "loading",
            json!([{
                "id": "mcp:1", "pid": 1, "harness": "claude", "name": "Claude Code",
                "source": "mcp", "status": "working",
            }]),
        ),
        NOW,
    );
    assert!(only_mcp.other_programs().is_empty());
    assert_eq!(
        other_programs_message(only_mcp.processes_state, 0),
        "Looking for AI programs…"
    );

    state.apply(processes_message("ready", records), NOW);
    assert_strings(
        other_program_ids(&state),
        &["process:mcp:1", "process:foreign:2", "process:unknown:3"],
    );
}

#[test]
fn a_program_without_a_pid_shows_no_pid_on_a_card_or_row() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(session_message("claude:s1"), NOW);
    state.apply(
        processes_message(
            "ready",
            json!([
                {"id": "session-only", "pid": null, "harness": "deepseek", "name": "DeepSeek Harness",
                 "source": "mcp", "status": "idle", "description": "Idle", "chats": ["claude:s1"]},
                {"id": "foreign-session", "pid": null, "harness": "codex", "name": "codex",
                 "source": "foreign", "status": "idle", "description": ""},
            ]),
        ),
        NOW,
    );
    let trees = state.canvas_trees(ShowMode::All, NOW);
    let runs_in = find_node(&trees, "session:claude:s1")
        .runs_in
        .clone()
        .expect("runs in");
    assert_eq!(runs_in.text, "DeepSeek Harness");
    assert_eq!(runs_in.hint, "MCP native · Session · no PID");
    assert_eq!(runs_in.shared, "");
    assert_eq!(runs_in.source, Some(ProcessSource::Mcp));
    assert_eq!(runs_in.pid, None);

    let rows = state.other_programs();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "process:foreign-session");
    assert_eq!(rows[0].name, "OpenAI Codex");
    assert_eq!(rows[0].pid, None);
    assert_eq!(
        rows[0].hint,
        "Foreign AI · Session · no PID · Running externally · activity unavailable"
    );
}

#[test]
fn an_orphan_chat_known_only_from_a_helper_is_open_for_its_program() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    add_call(
        &mut state,
        "h1",
        json!({"caller": "claude", "started": 100}),
    );
    state.apply(
        processes_message(
            "ready",
            json!([{
                "id": "p1", "pid": 5, "harness": "claude", "name": "claude",
                "source": "mcp", "status": "working", "description": "",
                "chats": ["orphan:claude"],
            }]),
        ),
        NOW,
    );
    let chats = state.chats(NOW);
    assert_eq!(chats.len(), 1);
    assert_eq!(chats[0].key, "orphan:claude");
    assert!(chats[0].implicit);
    let trees = state.canvas_trees(ShowMode::All, NOW);
    let chat = find_node(&trees, "session:orphan:claude");
    let runs_in = chat.runs_in.as_ref().expect("orphan chat runs in");
    assert_eq!(runs_in.text, "Claude Code · 5");
    assert_eq!(runs_in.source, Some(ProcessSource::Mcp));
    assert_eq!(runs_in.pid, Some(5));
    assert!(state.other_programs().is_empty());
}

#[test]
fn hidden_cards_do_not_move_their_program_into_other_programs() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(session_message("claude:s1"), NOW);
    add_call(
        &mut state,
        "h",
        json!({"caller": "claude", "session": "claude:s1", "started": 100}),
    );
    add_call(
        &mut state,
        "h_end",
        json!({"caller": "claude", "session": "claude:s1", "started": 100}),
    );
    state.apply(
        change_message("h_end", json!({"end": {"status": "done", "at": 200}})),
        NOW,
    );
    state.apply(
        processes_message(
            "ready",
            json!([
                {"id": "p1", "pid": 1, "harness": "claude", "source": "mcp", "status": "working",
                 "calls": ["h"]},
                {"id": "p2", "pid": 2, "harness": "claude", "source": "mcp", "status": "idle",
                 "calls": ["h_end"]},
                {"id": "p3", "pid": 3, "harness": "claude", "source": "mcp", "status": "idle",
                 "chats": ["claude:s1"]},
            ]),
        ),
        NOW,
    );
    assert!(state.other_programs().is_empty());

    let before = state.canvas_trees(ShowMode::All, NOW);
    let mut marks = crate::state::cards::CardMarks::default();
    crate::state::cards::close_card(&mut marks, find_node(&before, "session:claude:s1"));
    let after = state.canvas_trees_with_marks(ShowMode::All, NOW, &marks);
    assert!(
        after
            .iter()
            .flat_map(|tree| &tree.nodes)
            .all(|node| node.id != "session:claude:s1")
    );
    assert!(state.other_programs().is_empty());

    let visible = state.visible_trees(ShowMode::All, NOW);
    let collapsed: HashSet<String> = ["session:claude:s1".to_owned()].into_iter().collect();
    let (folded, _) = filter_collapsed(&visible, &collapsed);
    assert!(
        folded
            .iter()
            .flat_map(|tree| &tree.nodes)
            .all(|node| node.id != "call:h")
    );
    assert!(state.other_programs().is_empty());

    let active = state.visible_trees(ShowMode::Active, NOW);
    assert!(
        active
            .iter()
            .flat_map(|tree| &tree.nodes)
            .all(|node| node.id != "call:h_end")
    );
    assert!(state.other_programs().is_empty());
}

struct SeededRng(u64);

impl SeededRng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound as u64) as usize
    }
}

#[test]
fn every_program_is_either_listed_or_has_an_open_chat_or_known_helper() {
    let seed: u64 = 0x5eed_2026_1224;
    let mut rng = SeededRng(seed);
    let mut rounds = 0usize;
    let mut active_seen = 0usize;
    let mut listed_seen = 0usize;
    let mut hinted_runs_in_seen = 0usize;
    for round in 0..300 {
        let mut state = HubState::default();
        state.apply(hello(json!({})), NOW);
        state.apply(session_message("claude:open"), NOW);

        let session_keys = ["claude:open", "claude:a", "codex:b", "claude:c"];
        let session_count = 1 + rng.below(4);
        for (index, key) in session_keys
            .into_iter()
            .enumerate()
            .take(session_count)
            .skip(1)
        {
            let status = match rng.below(3) {
                0 => "working",
                1 => "idle",
                _ => "closed",
            };
            state.apply(
                message(
                    json!({
                        "type": "session",
                        "session": {
                            "key": key,
                            "harness": key.split(':').next().unwrap_or("claude"),
                            "title": "",
                            "folder": "C:\\work\\repo\\agent-hub",
                            "status": status,
                            "turn": 1,
                            "turnAt": 5000,
                            "prompt": "Do it",
                            "startedAt": index * 1000,
                            "updatedAt": 9000,
                        },
                    }),
                    NOW,
                ),
                NOW,
            );
        }

        let helper_ids = ["h1", "h2", "h3", "h4", "h5"];
        let call_count = rng.below(5);
        for (index, &helper_id) in helper_ids.iter().take(call_count).enumerate() {
            let pick = rng.below(6);
            let session = if pick < 4 {
                Some(session_keys[pick])
            } else if pick == 4 {
                None
            } else {
                Some("gone:1")
            };
            let mut info = json!({
                "caller": "claude",
                "agent": "deepseek",
                "started": 1000 + index as u64,
            });
            if let Some(key) = session {
                info["session"] = json!(key);
            }
            let mut rest = json!({"info": info});
            if rng.below(2) == 0 {
                rest["end"] = json!({"status": "done", "at": 2000});
            }
            state.apply(change_message(helper_id, rest), NOW);
        }
        if rng.below(3) == 0 {
            let key = ["claude:a", "codex:b", "claude:c"][rng.below(3)];
            state.apply(
                message(json!({"type": "session-gone", "key": key}), NOW),
                NOW,
            );
        }

        let sources = ["mcp", "foreign", "unknown"];
        let harnesses = ["claude", "codex", "cursor", "unknown", "deepseek"];
        let statuses = ["working", "idle", "unknown"];
        let record_count = 1 + rng.below(4);
        let mut records = Vec::with_capacity(record_count + 2);
        records.push(json!({
            "id": "linked", "pid": 1, "harness": "claude", "name": "claude",
            "source": "mcp", "status": "working", "description": "",
            "chats": ["claude:open"],
        }));
        records.push(json!({
            "id": "alone", "pid": 2, "harness": "codex", "name": "codex",
            "source": "foreign", "status": "idle", "description": "",
        }));
        for index in 0..record_count {
            let mut chats: Vec<String> = session_keys
                .iter()
                .filter(|_| rng.below(2) == 0)
                .map(|key| (*key).to_owned())
                .collect();
            if rng.below(4) == 0 {
                chats.push("gone:1".to_owned());
            }
            let mut calls: Vec<String> = helper_ids
                .iter()
                .filter(|_| rng.below(2) == 0)
                .map(|id| (*id).to_owned())
                .collect();
            if rng.below(4) == 0 {
                calls.push("gone".to_owned());
            }
            let pid = if rng.below(5) == 0 {
                None
            } else {
                Some(100 + index as u64)
            };
            let name = if rng.below(2) == 0 { "" } else { "Program" };
            let description = if rng.below(2) == 0 { "" } else { "Busy" };
            records.push(json!({
                "id": format!("p{index}"),
                "pid": pid,
                "harness": harnesses[rng.below(harnesses.len())],
                "name": name,
                "source": sources[rng.below(sources.len())],
                "status": statuses[rng.below(statuses.len())],
                "description": description,
                "chats": chats,
                "calls": calls,
            }));
        }
        state.apply(processes_message("ready", Value::Array(records)), NOW);

        let mut chats_of_calls: HashSet<String> = HashSet::new();
        let mut busy_chats: HashSet<String> = HashSet::new();
        for call in state.calls() {
            let key = state.resolve_session_key(call);
            if call.end.is_none() {
                busy_chats.insert(key.clone());
            }
            chats_of_calls.insert(key);
        }
        let others: HashSet<String> = state
            .other_programs()
            .into_iter()
            .map(|row| row.id)
            .collect();
        for process in &state.processes {
            let has_open_chat = process.chats.iter().any(|key| {
                busy_chats.contains(key)
                    || match state
                        .sessions
                        .iter()
                        .find(|session| session.key.as_str() == key.as_str())
                    {
                        Some(session) => session.status != SessionStatus::Closed,
                        None => chats_of_calls.contains(key),
                    }
            });
            let has_known_helper = process.calls.iter().any(|id| state.call(id).is_some());
            let in_others = others.contains(&process_node_id(&process.id));
            let has_program_place = has_open_chat || has_known_helper;
            assert_eq!(
                in_others, !has_program_place,
                "seed {seed:#x} round {round}: process {} in_others={in_others} has_open_chat={has_open_chat} has_known_helper={has_known_helper}",
                process.id
            );
            if in_others {
                listed_seen += 1;
            }
            if has_program_place {
                active_seen += 1;
            }
        }

        let canvas = state.canvas_trees(ShowMode::All, NOW);
        for node in canvas.iter().flat_map(|tree| &tree.nodes) {
            let Some(runs_in) = &node.runs_in else {
                continue;
            };
            if runs_in.hint.is_empty() {
                continue;
            }
            hinted_runs_in_seen += 1;
            let names_record = state.processes.iter().any(|process| {
                let name = process_display_name(process);
                let expected_text = match process.pid {
                    Some(pid) => format!("{name} · {pid}"),
                    None => name.clone(),
                };
                runs_in.text == expected_text
                    && runs_in.pid == process.pid
                    && runs_in.source == Some(process.source)
            });
            assert!(
                names_record,
                "seed {seed:#x} round {round}: runsIn hint {:?} on {} names no record",
                runs_in.hint, node.id
            );
        }
        rounds += 1;
    }
    assert_eq!(rounds, 300);
    assert!(listed_seen > 0, "seed {seed:#x}: no record was listed");
    assert!(
        active_seen > 0,
        "seed {seed:#x}: no record had an open chat or helper"
    );
    assert!(
        hinted_runs_in_seen > 0,
        "seed {seed:#x}: no runsIn hint was checked"
    );
}

#[test]
fn is_panel_member_ignores_a_chat_in_a_panel_folder() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        message(
            json!({
                "type": "session",
                "session": {
                    "key": "claude:s1",
                    "harness": "claude",
                    "folder": "/panel",
                    "status": "idle",
                    "turn": 1,
                    "prompt": "Fix it",
                    "startedAt": 1000,
                    "updatedAt": 9000,
                },
            }),
            NOW,
        ),
        NOW,
    );
    add_call(
        &mut state,
        "p1",
        json!({"caller": "claude", "session": "claude:s1", "panel": "team", "started": 100}),
    );
    let trees = state.visible_trees(ShowMode::All, NOW);
    let chat = find_node(&trees, "session:claude:s1");
    assert_eq!(chat.subtitle, "panel");
    assert!(!chat.is_panel_member());
    let member = find_node(&trees, "call:p1");
    assert_eq!(member.subtitle, "panel");
    assert!(member.is_panel_member());
}

#[test]
fn last_seen_formatting_is_deterministic_utc() {
    assert_eq!(
        format_last_seen(1_700_000_000_000.0).as_deref(),
        Some("2023-11-14 22:13:20 UTC")
    );
    assert_eq!(format_last_seen(0.0), None);
    assert_eq!(format_last_seen(f64::NAN), None);
    assert_eq!(format_last_seen(-5.0), None);
}

#[test]
fn review_label_names_audit_before_debloat_and_reaches_the_chat_node() {
    let mut state = HubState::default();
    state.apply(
        message(
            json!({"type": "session", "session": {"key": "claude:s1", "harness": "claude",
                "review": {"debloat": "skipped", "audit": "done"}}}),
            NOW,
        ),
        NOW,
    );
    let trees = state.visible_trees(ShowMode::All, NOW);
    assert_eq!(
        trees[0].nodes[0].review_label.as_deref(),
        Some("Audit done · debloat skipped")
    );
    assert_eq!(review_label(None), "");
    let only_debloat = Review {
        audit: None,
        debloat: Some(ReviewState::Done),
    };
    assert_eq!(review_label(Some(only_debloat)), "Debloat done");
}
