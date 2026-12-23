use super::*;
use hub_protocol::{
    CanvasSources, ProcessRecord, ProcessSource, ProcessState, ProcessStatus, Role, ShowMode,
    StreamMessage, Theme,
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
                    "id": &node.id, "doing": &node.doing, "program": &node.program,
                    "links": &node.links, "linkText": &node.link_text,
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
        process_id: None,
        provenance: String::new(),
        source: None,
        harness: String::new(),
        process_name: String::new(),
        description: String::new(),
        pid: None,
        last_seen_at: None,
        refreshing: false,
        program: String::new(),
        links: vec![],
        link_text: String::new(),
        process: None,
    }
}

fn test_tree(nodes: Vec<Node>) -> Tree {
    Tree {
        key: "claude:s1".to_string(),
        root_id: Some("root".to_string()),
        nodes,
        lane: None,
        state: None,
        refreshing: false,
        filtered: false,
        message: String::new(),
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
        state.call("cleanup").and_then(|call| call.info.role),
        Some(Role::Debloater)
    );
    let trees = state.visible_trees(ShowMode::All, NOW);
    let nodes = &trees[0].nodes;
    let writer = nodes
        .iter()
        .find(|node| node.title == "Regression tests")
        .expect("test writer node");
    let debloater = nodes
        .iter()
        .find(|node| node.title == "Dead code cleanup")
        .expect("debloater node");
    assert_eq!(writer.role, NodeRole::TestWriter);
    assert_eq!(debloater.role, NodeRole::Debloater);
    assert_eq!(
        serde_json::to_value(writer.role).expect("serialize role"),
        json!("test-writer")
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
        processes_state_message(state.processes_state, 0),
        "Looking for AI processes…"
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
        processes_state_message(state.processes_state, state.processes.len()),
        ""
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
        processes_state_message(ProcessState::Empty, 0),
        "No AI processes detected."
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
        processes_state_message(ProcessState::Unavailable, 0),
        "AI process detection is unavailable right now."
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
        processes_state_message(ProcessState::Loading, 0),
        "Looking for AI processes…"
    );
    assert_eq!(processes_state_message(ProcessState::Loading, 2), "");
    assert_eq!(
        processes_state_message(ProcessState::Ready, 0),
        "No AI processes detected."
    );
    assert_eq!(processes_state_message(ProcessState::Ready, 2), "");
}

fn processes_message(state: &str, records: Value) -> StreamMessage {
    message(
        json!({"type": "processes", "state": state, "processes": records}),
        NOW,
    )
}

#[test]
fn process_lane_projects_flat_sorted_read_only_nodes_without_changing_sessions() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        message(
            json!({
                "type": "session",
                "session": {
                    "key": "claude:s1", "harness": "claude", "title": "Claude Code",
                    "status": "working", "turn": 2, "turnAt": 5000, "startedAt": 1000,
                },
            }),
            NOW,
        ),
        NOW,
    );
    state.apply(
        change_message(
            "old",
            json!({"info": {"session": "claude:s1", "title": "Old helper", "started": 2000}, "end": {"status": "done", "at": 3000}}),
        ),
        NOW,
    );
    state.apply(
        change_message(
            "cur",
            json!({"info": {"session": "claude:s1", "title": "Current helper", "started": 6000}}),
        ),
        NOW,
    );
    let session_only = state.visible_trees(ShowMode::All, NOW);
    let records = json!([
        {
            "id": "mcp:4200", "pid": 4200, "harness": "claude", "name": "claude.exe", "source": "mcp", "status": "working",
            "description": "Building the canvas UI", "lastSeenAt": 1_700_000_000_000_i64,
        },
        {
            "id": "foreign:5100", "pid": 5100, "harness": "codex", "name": "codex", "source": "foreign", "status": "idle",
            "description": "Running externally · activity unavailable",
        },
        {
            "id": "foreign:5101", "pid": 5101, "harness": "codex", "name": "codex", "source": "foreign", "status": "unknown",
            "description": "Second instance",
        },
        {
            "id": "session:deepseek:s1", "pid": null, "harness": "deepseek", "name": "DeepSeek Harness", "source": "mcp", "status": "idle",
            "description": "Idle · connected to Hub", "lastSeenAt": 1_700_000_000_100_i64,
        },
        {
            "id": "odd:77", "pid": 77, "harness": "custom-app", "source": "hacked", "status": "sleeping",
            "description": "  spaced   description\nwith whitespace  ",
        }
    ]);
    let applied = state.apply(processes_message("ready", records), NOW);
    assert!(applied.changed);
    assert_eq!(applied.kind, AppliedKind::Processes);
    assert_eq!(
        state.visible_trees(ShowMode::All, NOW),
        session_only,
        "visible_trees stays session-only"
    );

    let trees = state.canvas_trees(ShowMode::All, NOW);
    assert_eq!(trees.len(), session_only.len() + 1);
    assert_eq!(&trees[..trees.len() - 1], session_only.as_slice());
    let lane = trees.last().expect("process lane");
    assert_eq!(lane.key, PROCESS_LANE_KEY);
    assert_eq!(lane.lane.as_deref(), Some(PROCESS_LANE));
    assert_eq!(lane.root_id, None);
    assert_eq!(lane.state, Some(ProcessState::Ready));
    assert!(!lane.refreshing);
    assert_eq!(lane.message, "");
    let ids: Vec<&str> = lane.nodes.iter().map(|node| node.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "process:foreign:5100",
            "process:foreign:5101",
            "process:mcp:4200",
            "process:odd:77",
            "process:session:deepseek:s1",
        ]
    );
    let by_id = |id: &str| lane.nodes.iter().find(|node| node.id == id).expect("node");
    let mcp = by_id("process:mcp:4200");
    assert_eq!(mcp.kind, NodeKind::Process);
    assert_eq!(mcp.role, NodeRole::Process);
    assert_eq!(role_label(mcp.role.id()), "AI Process");
    assert_eq!(mcp.title, "Claude Code");
    assert_eq!(mcp.subtitle, "PID 4200");
    assert_eq!(mcp.provenance, "MCP native");
    assert_eq!(mcp.source, Some(ProcessSource::Mcp));
    assert_eq!(mcp.status, NodeStatus::Working);
    assert_eq!(mcp.status_text, "working");
    assert_eq!(mcp.description, "Building the canvas UI");
    assert_eq!(mcp.doing, "Building the canvas UI");
    assert_eq!(mcp.pid, Some(4200));
    assert_eq!(mcp.last_seen_at, Some(1_700_000_000_000.0));
    assert_eq!(mcp.harness, "claude");
    assert_eq!(mcp.process_name, "claude.exe");
    assert_eq!(mcp.process_id.as_deref(), Some("mcp:4200"));
    assert_eq!(
        mcp.process.as_ref().map(|p| p.id.as_str()),
        Some("mcp:4200")
    );
    assert!(mcp.running);
    assert!(!mcp.refreshing);
    assert_eq!(mcp.parent_id, None);
    assert_eq!(mcp.prompt, "");
    assert_eq!(mcp.steps, 0.0);
    assert_eq!(mcp.started_at, 0.0);
    let codex = lane
        .nodes
        .iter()
        .filter(|node| node.title == "OpenAI Codex")
        .map(|node| node.id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(codex, vec!["process:foreign:5100", "process:foreign:5101"]);
    assert_eq!(by_id("process:foreign:5100").status_text, "idle");
    assert_eq!(by_id("process:foreign:5101").status_text, "unknown");
    assert_eq!(by_id("process:foreign:5100").provenance, "Foreign AI");
    assert_eq!(by_id("process:session:deepseek:s1").pid, None);
    assert_eq!(
        by_id("process:session:deepseek:s1").subtitle,
        "Session · no PID"
    );
    assert_eq!(
        by_id("process:session:deepseek:s1").title,
        "DeepSeek Harness"
    );
    assert_eq!(by_id("process:odd:77").provenance, "Unknown");
    assert_eq!(by_id("process:odd:77").source, Some(ProcessSource::Unknown));
    assert_eq!(by_id("process:odd:77").status, NodeStatus::Unknown);
    assert_eq!(by_id("process:odd:77").title, "custom-app");
    assert_eq!(
        by_id("process:odd:77").description,
        "spaced description with whitespace"
    );
    for node in &lane.nodes {
        assert_eq!(
            node.parent_id, None,
            "processes are never children of sessions"
        );
    }

    // An activity-only refresh, even reordered, must not reshuffle the lane.
    let refreshed_records = json!([
        {"id": "session:deepseek:s1", "pid": null, "harness": "deepseek", "name": "DeepSeek Harness", "source": "mcp", "status": "idle", "description": "Idle · connected to Hub", "lastSeenAt": 1_700_000_000_100_i64},
        {"id": "odd:77", "pid": 77, "harness": "custom-app", "source": "hacked", "status": "sleeping", "description": "  spaced   description\nwith whitespace  "},
        {"id": "foreign:5101", "pid": 5101, "harness": "codex", "name": "codex", "source": "foreign", "status": "unknown", "description": "Updated activity"},
        {"id": "foreign:5100", "pid": 5100, "harness": "codex", "name": "codex", "source": "foreign", "status": "idle", "description": "Running externally · activity unavailable"},
        {"id": "mcp:4200", "pid": 4200, "harness": "claude", "name": "claude.exe", "source": "mcp", "status": "working", "description": "Building the canvas UI", "lastSeenAt": 1_700_000_000_000_i64}
    ]);
    let applied = state.apply(processes_message("ready", refreshed_records), NOW);
    assert!(applied.changed);
    let refreshed = state
        .canvas_trees(ShowMode::All, NOW)
        .pop()
        .expect("refreshed lane");
    let refreshed_ids: Vec<&str> = refreshed
        .nodes
        .iter()
        .map(|node| node.id.as_str())
        .collect();
    assert_eq!(refreshed_ids, ids);
    assert_eq!(
        refreshed
            .nodes
            .iter()
            .find(|node| node.id == "process:foreign:5101")
            .map(|node| node.description.as_str()),
        Some("Updated activity")
    );
    assert_eq!(state.visible_trees(ShowMode::All, NOW), session_only);

    // History show modes only filter calls; the process lane does not depend on them.
    for show in [ShowMode::Task, ShowMode::Active, ShowMode::All] {
        let trees = state.canvas_trees(show, NOW);
        assert_eq!(
            trees.last().map(|lane| lane.nodes.len()),
            Some(5),
            "{show:?}"
        );
    }
    assert!(
        state.visible_trees(ShowMode::Active, NOW)[0].nodes.len()
            < state.visible_trees(ShowMode::All, NOW)[0].nodes.len()
    );

    // Collapsing a session hides only its descendants, never process cards.
    let collapsed: HashSet<String> = ["session:claude:s1".to_owned()].into_iter().collect();
    let (filtered, counts) = filter_collapsed(&state.canvas_trees(ShowMode::All, NOW), &collapsed);
    assert_eq!(filtered[0].nodes.len(), 1);
    assert_eq!(counts.get("session:claude:s1"), Some(&2));
    assert_eq!(filtered.last().map(|lane| lane.nodes.len()), Some(5));

    // HUD stats exclude process nodes.
    let with_lane = state.canvas_trees(ShowMode::All, NOW);
    assert_eq!(state.stats(&with_lane), state.stats(&session_only));

    // Clearing finished calls never removes processes from the canvas projection.
    state.apply(
        StreamMessage::Drop(vec!["old".to_string(), "cur".to_string()]),
        NOW,
    );
    let after_clear = state.canvas_trees(ShowMode::All, NOW);
    assert_eq!(
        after_clear.last().map(|lane| lane
            .nodes
            .iter()
            .map(|node| node.id.as_str())
            .collect::<Vec<_>>()),
        Some(ids)
    );
}

#[test]
fn process_lane_handles_loading_empty_unavailable_and_restored_rows() {
    let mut state = HubState::default();
    let trees = state.canvas_trees(ShowMode::All, NOW);
    assert_eq!(trees.len(), 1);
    let lane = &trees[0];
    assert_eq!(lane.lane.as_deref(), Some(PROCESS_LANE));
    assert_eq!(lane.state, Some(ProcessState::Loading));
    assert!(lane.refreshing);
    assert_eq!(lane.message, "Looking for AI processes…");
    assert!(lane.nodes.is_empty());

    // Loading can carry restored rows: cards stay visible with a refreshing flag.
    state.apply(
        processes_message(
            "loading",
            json!([{
                "id": "session:claude:s1", "pid": null, "harness": "claude", "name": "Claude Code",
                "source": "mcp", "status": "idle", "description": "Idle · connected to Hub",
                "lastSeenAt": 1_700_000_000_000_i64,
            }]),
        ),
        NOW,
    );
    let lane = state.canvas_trees(ShowMode::All, NOW).pop().expect("lane");
    assert_eq!(lane.state, Some(ProcessState::Loading));
    assert!(lane.refreshing);
    assert_eq!(lane.message, "");
    assert_eq!(lane.nodes.len(), 1);
    assert!(lane.nodes[0].refreshing);
    assert_eq!(lane.nodes[0].subtitle, "Session · no PID");

    // Once a real session arrives it stays on the canvas in every lane state.
    state.apply(session_message("codex:s2"), NOW);
    state.apply(processes_message("unavailable", json!([])), NOW);
    let trees = state.canvas_trees(ShowMode::All, NOW);
    assert_eq!(trees.len(), 2);
    assert_eq!(trees[0].key, "codex:s2");
    let lane = trees.last().expect("lane");
    assert_eq!(lane.state, Some(ProcessState::Unavailable));
    assert!(!lane.refreshing);
    assert!(lane.nodes.is_empty());
    assert!(lane.message.contains("unavailable"));

    state.apply(processes_message("empty", json!([])), NOW);
    let trees = state.canvas_trees(ShowMode::All, NOW);
    assert_eq!(trees[0].key, "codex:s2");
    let lane = trees.last().expect("lane");
    assert_eq!(lane.state, Some(ProcessState::Empty));
    assert_eq!(lane.message, "No AI processes detected.");
    assert!(lane.nodes.is_empty());

    // Ready with zero rows normalizes to the confirmed-empty lane.
    state.apply(
        processes_message("ready", json!([{"id": "bad", "pid": -1}])),
        NOW,
    );
    let lane = state.canvas_trees(ShowMode::All, NOW).pop().expect("lane");
    assert_eq!(lane.state, Some(ProcessState::Empty));
    assert!(lane.nodes.is_empty());

    let good = process_record(
        "mcp:1",
        Some(1),
        "claude",
        "Claude Code",
        ProcessSource::Mcp,
        ProcessStatus::Working,
        "Planning",
    );
    assert!(
        build_process_lane(std::slice::from_ref(&good), ProcessState::Unavailable)
            .nodes
            .is_empty()
    );
    assert!(
        build_process_lane(std::slice::from_ref(&good), ProcessState::Empty)
            .nodes
            .is_empty()
    );
    let ready = build_process_lane(std::slice::from_ref(&good), ProcessState::Ready);
    assert_eq!(ready.state, Some(ProcessState::Ready));
    assert!(!ready.nodes[0].refreshing);
    assert_eq!(
        build_process_lane(&[], ProcessState::Loading).message,
        "Looking for AI processes…"
    );
    let restored = build_process_lane(std::slice::from_ref(&good), ProcessState::Loading);
    assert_eq!(restored.nodes.len(), 1);
    assert!(restored.nodes[0].refreshing);

    // Hello resets lane projection to loading until a fresh snapshot arrives.
    state.apply(hello(json!({})), NOW);
    let lane = state.canvas_trees(ShowMode::All, NOW).pop().expect("lane");
    assert_eq!(lane.state, Some(ProcessState::Loading));
    assert!(lane.nodes.is_empty());
}

#[test]
fn process_summary_counts_sources_and_messages_like_the_compact_sidebar() {
    let records = vec![
        process_record(
            "a",
            None,
            "claude",
            "",
            ProcessSource::Mcp,
            ProcessStatus::Idle,
            "",
        ),
        process_record(
            "b",
            None,
            "codex",
            "",
            ProcessSource::Foreign,
            ProcessStatus::Idle,
            "",
        ),
        process_record(
            "c",
            None,
            "codex",
            "",
            ProcessSource::Foreign,
            ProcessStatus::Unknown,
            "",
        ),
        process_record(
            "d",
            None,
            "other",
            "",
            ProcessSource::Unknown,
            ProcessStatus::Unknown,
            "",
        ),
    ];
    let summary = summarize_processes(&records, ProcessState::Ready);
    assert_eq!(summary.total, 4);
    assert_eq!(summary.mcp, 1);
    assert_eq!(summary.foreign, 2);
    assert_eq!(summary.unknown, 1);
    assert!(summary.show_count);
    assert!(summary.show_legend);
    assert_eq!(summary.note, "");

    let loading = summarize_processes(&records, ProcessState::Loading);
    assert!(loading.show_count);
    assert_eq!(loading.note, "Refreshing process list…");
    let loading_empty = summarize_processes(&[], ProcessState::Loading);
    assert!(!loading_empty.show_count);
    assert!(!loading_empty.show_legend);
    assert_eq!(loading_empty.note, "Looking for AI processes…");
    let unavailable = summarize_processes(&records, ProcessState::Unavailable);
    assert!(!unavailable.show_count);
    assert!(!unavailable.show_legend);
    assert_eq!(
        unavailable.note,
        "AI process detection is unavailable right now."
    );
    assert_eq!(
        summarize_processes(&[], ProcessState::Empty).note,
        "No AI processes detected."
    );
    assert_eq!(
        summarize_processes(&[], ProcessState::Ready).note,
        "No AI processes detected."
    );
}

fn process_state_with_sources() -> HubState {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(session_message("claude:s1"), NOW);
    add_call(
        &mut state,
        "c1",
        json!({"session": "claude:s1", "title": "Helper", "started": 2000}),
    );
    state.apply(
        processes_message(
            "ready",
            json!([
                {
                    "id": "mcp:1", "pid": 1, "harness": "claude", "name": "Claude Code",
                    "source": "mcp", "status": "working", "description": "MCP work",
                },
                {
                    "id": "foreign:2", "pid": 2, "harness": "codex", "name": "codex",
                    "source": "foreign", "status": "idle", "description": "External",
                },
                {
                    "id": "unknown:3", "pid": 3, "harness": "other",
                    "source": "hacked", "status": "unknown", "description": "",
                }
            ]),
        ),
        NOW,
    );
    state
}

fn source_ids(tree: &Tree) -> Vec<&str> {
    tree.nodes.iter().map(|node| node.id.as_str()).collect()
}

#[test]
fn filter_trees_by_source_hides_session_trees_and_filters_process_lane() {
    let state = process_state_with_sources();
    let trees = state.canvas_trees_for(ShowMode::All, NOW, CanvasSources::ALL);
    assert_eq!(trees.len(), 2);
    let lane = trees.last().expect("lane");
    assert_eq!(lane.state, Some(ProcessState::Ready));
    assert!(!lane.filtered);
    assert_eq!(lane.message, "");
    assert_eq!(
        source_ids(lane),
        vec!["process:foreign:2", "process:mcp:1", "process:unknown:3"]
    );

    let only_mcp = CanvasSources::from_id("mcp").unwrap();
    let mcp_trees = filter_trees_by_source(trees.clone(), only_mcp);
    assert_eq!(mcp_trees.len(), 2, "session trees count as mcp");
    assert_eq!(mcp_trees[0].key, "claude:s1");
    assert!(!mcp_trees[0].filtered);
    let mcp_lane = mcp_trees.last().expect("lane");
    assert!(mcp_lane.filtered);
    assert_eq!(mcp_lane.state, Some(ProcessState::Ready));
    assert_eq!(mcp_lane.message, "");
    assert_eq!(source_ids(mcp_lane), vec!["process:mcp:1"]);

    let foreign = CanvasSources::from_id("foreign").unwrap();
    let foreign_trees = filter_trees_by_source(trees.clone(), foreign);
    assert_eq!(foreign_trees.len(), 1, "session trees hide when mcp is off");
    let foreign_lane = &foreign_trees[0];
    assert_eq!(foreign_lane.lane.as_deref(), Some(PROCESS_LANE));
    assert!(foreign_lane.filtered);
    assert_eq!(foreign_lane.state, Some(ProcessState::Ready));
    assert_eq!(source_ids(foreign_lane), vec!["process:foreign:2"]);

    let foreign_unknown = CanvasSources::from_id("foreign+unknown").unwrap();
    let both = filter_trees_by_source(trees.clone(), foreign_unknown);
    assert_eq!(both.len(), 1);
    assert_eq!(
        source_ids(&both[0]),
        vec!["process:foreign:2", "process:unknown:3"]
    );
}

#[test]
fn filter_trees_by_source_sets_empty_state_messages_only_when_nodes_were_hidden() {
    let mut state = HubState::default();
    state.apply(hello(json!({})), NOW);
    state.apply(
        processes_message(
            "ready",
            json!([{
                "id": "mcp:1", "pid": 1, "harness": "claude", "name": "Claude Code",
                "source": "mcp", "status": "working", "description": "MCP work",
            }]),
        ),
        NOW,
    );
    let all_trees = state.canvas_trees(ShowMode::All, NOW);
    let foreign = filter_trees_by_source(
        all_trees.clone(),
        CanvasSources::from_id("foreign").unwrap(),
    );
    let lane = foreign.last().expect("lane");
    assert_eq!(lane.nodes.len(), 0);
    assert!(lane.filtered);
    assert_eq!(lane.state, Some(ProcessState::Empty));
    assert_eq!(lane.message, "No Foreign AI processes detected.");

    let combined = filter_trees_by_source(
        all_trees,
        CanvasSources::from_id("foreign+unknown").unwrap(),
    );
    let lane = combined.last().expect("lane");
    assert_eq!(lane.nodes.len(), 0);
    assert_eq!(lane.state, Some(ProcessState::Empty));
    assert_eq!(lane.message, "No Foreign AI or Unknown processes detected.");

    // Loading with restored rows filtered to none becomes confirmed empty too.
    let loading = build_process_lane(
        &[process_record(
            "mcp:1",
            Some(1),
            "claude",
            "Claude Code",
            ProcessSource::Mcp,
            ProcessStatus::Working,
            "Planning",
        )],
        ProcessState::Loading,
    );
    let loading_filtered =
        filter_trees_by_source(vec![loading], CanvasSources::from_id("unknown").unwrap());
    let lane = &loading_filtered[0];
    assert_eq!(lane.state, Some(ProcessState::Empty));
    assert_eq!(lane.message, "No Unknown processes detected.");
    assert_eq!(lane.nodes.len(), 0);

    // Loading without nodes, unavailable and empty keep their state and message.
    for (state, message) in [
        (ProcessState::Loading, "Looking for AI processes…"),
        (
            ProcessState::Unavailable,
            "AI process detection is unavailable right now.",
        ),
        (ProcessState::Empty, "No AI processes detected."),
    ] {
        let original = build_process_lane(&[], state);
        let filtered =
            filter_trees_by_source(vec![original], CanvasSources::from_id("foreign").unwrap());
        let lane = &filtered[0];
        assert!(lane.filtered);
        assert_eq!(lane.state, Some(state));
        assert_eq!(lane.message, message);
        assert!(lane.nodes.is_empty());
    }
}

fn fixture_tree_node(value: &Value) -> Node {
    let id = value["id"].as_str().expect("node id");
    let mut node = test_node(id, value["parentId"].as_str());
    node.source = match value["source"].as_str() {
        Some("mcp") => Some(ProcessSource::Mcp),
        Some("foreign") => Some(ProcessSource::Foreign),
        Some("unknown") => Some(ProcessSource::Unknown),
        _ => None,
    };
    if value["kind"].as_str() == Some("process") || node.source.is_some() {
        node.kind = NodeKind::Process;
        node.role = NodeRole::Process;
    }
    node
}

fn fixture_tree(value: &Value) -> Tree {
    Tree {
        key: value["key"].as_str().unwrap_or("").to_owned(),
        root_id: value["rootId"].as_str().map(str::to_owned),
        nodes: value["nodes"]
            .as_array()
            .map(|nodes| nodes.iter().map(fixture_tree_node).collect())
            .unwrap_or_default(),
        lane: value["lane"].as_str().map(str::to_owned),
        state: value["state"].as_str().and_then(ProcessState::parse),
        refreshing: value["refreshing"].as_bool().unwrap_or(false),
        filtered: value["filtered"].as_bool().unwrap_or(false),
        message: value["message"].as_str().unwrap_or("").to_owned(),
    }
}

fn assert_fixture_tree(tree: &Tree, expected: &Value) {
    assert_eq!(tree.key, expected["key"].as_str().unwrap_or(""));
    assert_eq!(tree.root_id.as_deref(), expected["rootId"].as_str());
    assert_eq!(tree.lane.as_deref(), expected["lane"].as_str());
    assert_eq!(tree.state.map(ProcessState::id), expected["state"].as_str());
    assert_eq!(tree.message, expected["message"].as_str().unwrap_or(""));
    assert_eq!(
        tree.filtered,
        expected["filtered"].as_bool().unwrap_or(false)
    );
    assert_eq!(
        tree.refreshing,
        expected["refreshing"].as_bool().unwrap_or(false)
    );
    let expected_nodes = expected["nodes"].as_array().expect("expected nodes");
    assert_eq!(tree.nodes.len(), expected_nodes.len());
    for (node, expected_node) in tree.nodes.iter().zip(expected_nodes) {
        assert_eq!(node.id, expected_node["id"].as_str().unwrap_or(""));
        let source = match expected_node["source"].as_str() {
            Some("mcp") => Some(ProcessSource::Mcp),
            Some("foreign") => Some(ProcessSource::Foreign),
            Some("unknown") => Some(ProcessSource::Unknown),
            _ => None,
        };
        assert_eq!(node.source, source);
    }
}

#[test]
fn fixture_filter_trees_by_source_matches_javascript() {
    let fixture: Value = serde_json::from_str(MODEL_FIXTURE).expect("model fixture JSON");
    let cases = fixture["filterTrees"]
        .as_array()
        .expect("filterTrees array");
    let mut values = HashSet::new();
    for case in cases {
        let name = case["name"].as_str().unwrap_or("<unnamed>");
        let value = case["value"].as_str().expect("filter value");
        values.insert(value.to_owned());
        let sources = CanvasSources::from_id(value).expect("valid filter value");
        let trees: Vec<Tree> = case["trees"]
            .as_array()
            .expect("input trees")
            .iter()
            .map(fixture_tree)
            .collect();
        let actual = filter_trees_by_source(trees, sources);
        let expected = case["expected"].as_array().expect("expected trees");
        assert_eq!(actual.len(), expected.len(), "tree count for {name}");
        for (index, (tree, expected_tree)) in actual.iter().zip(expected).enumerate() {
            assert_fixture_tree(tree, expected_tree);
            let _ = index;
        }
    }
    for value in [
        "all",
        "mcp",
        "foreign",
        "unknown",
        "mcp+foreign",
        "mcp+unknown",
        "foreign+unknown",
    ] {
        assert!(values.contains(value), "missing fixture case for {value}");
    }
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
