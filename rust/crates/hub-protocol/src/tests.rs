use super::*;
use serde_json::{Map, Value, json};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/model.json"))
        .expect("model.json is valid JSON")
}

fn fixture_preset(name: &str) -> Option<PresetId> {
    match name {
        "low" => Some(PresetId::Low),
        "medium" => Some(PresetId::Medium),
        "high" => Some(PresetId::High),
        _ => None,
    }
}

fn fixture_role_key(name: &str) -> RoleKey {
    RoleKey::ALL
        .into_iter()
        .find(|key| key.setting_name() == name)
        .unwrap_or_else(|| panic!("unknown role key: {name}"))
}

fn one_key(key: &str, value: Value) -> Value {
    let mut object = Map::new();
    object.insert(key.to_owned(), value);
    Value::Object(object)
}

fn parsed(line: &str, now_ms: f64) -> StreamMessage {
    StreamMessage::parse_line(line, now_ms).unwrap_or_else(|| panic!("line should parse: {line}"))
}

fn change_from(value: Value, now_ms: f64) -> CallChange {
    match StreamMessage::from_value(&value, now_ms) {
        Some(StreamMessage::Change(change)) => *change,
        other => panic!("expected a change, got {other:?}"),
    }
}

#[test]
fn fixture_overrides_match_javascript() {
    let fixture = fixture();
    let entries = fixture["overrides"].as_array().expect("overrides array");
    assert_eq!(entries.len(), 25);
    for entry in entries {
        let input = &entry["input"];
        let valid = entry["valid"].as_bool().expect("valid flag");
        let result = RoleOverride::from_value(input);
        assert_eq!(result.is_ok(), valid, "validity for input {input}");
        if !valid {
            assert!(result.is_err(), "invalid input accepted: {input}");
            continue;
        }
        match result.expect("valid override result") {
            None => assert!(
                entry["output"].is_null(),
                "null override expected for input {input}"
            ),
            Some(override_value) => {
                let output = serde_json::to_value(&override_value).expect("serialize override");
                assert_eq!(output, entry["output"], "output for {input}");
                let label = entry["label"].as_str().expect("label string");
                assert_eq!(override_value.display_label(), label, "label for {input}");
            }
        }
    }
}

#[test]
fn fixture_presets_match_javascript() {
    let fixture = fixture();
    let presets = fixture["presets"].as_object().expect("presets object");
    assert_eq!(presets.len(), 3);
    for (name, id) in [
        ("low", PresetId::Low),
        ("medium", PresetId::Medium),
        ("high", PresetId::High),
    ] {
        let expected = presets.get(name).expect("preset in fixture");
        let actual = serde_json::to_value(operation_preset(id)).expect("serialize preset");
        assert_eq!(&actual, expected, "preset {name}");
    }
}

#[test]
fn test_writer_label_follows_a_changed_worker() {
    let role = |label: &str| {
        RoleOverride::from_value(&serde_json::json!({ "agent": "codex", "label": label }))
            .expect("a valid override")
            .expect("an override")
    };
    let label = |settings: &HubSettings, key| {
        preset_role_label(Some(PresetId::Medium), key, settings).into_owned()
    };
    let mut settings = HubSettings::default();
    assert_eq!(
        label(&settings, RoleKey::TestWriter),
        "DeepSeek Alibaba · high"
    );
    settings.preset_worker = Some(role("Codex"));
    assert_eq!(
        label(&settings, RoleKey::TestWriter),
        "Codex · inherits worker"
    );
    assert_eq!(
        label(&settings, RoleKey::Debloater),
        "DeepSeek Alibaba · low (read-only)"
    );
    // The label names what a reset leads to, so the override itself does not change it.
    settings.preset_test_writer = Some(role("Neon"));
    assert_eq!(
        label(&settings, RoleKey::TestWriter),
        "Codex · inherits worker"
    );
}

#[test]
fn presets_add_the_debloater_row_and_stage() {
    for id in [PresetId::Low, PresetId::Medium, PresetId::High] {
        let preset = operation_preset(id);
        let last = preset.roster.last().expect("debloater row");
        assert_eq!(last.role, "Debloater");
        assert_eq!(last.model, "DeepSeek Alibaba (low, read-only)");
        assert_eq!(last.count, 1);
        assert_eq!(
            last.notes,
            "Runs after the audit fixes: finds dead code, duplication and slow paths without changing behavior."
        );
    }
    let stages = operation_preset(PresetId::High).stages;
    assert_eq!(
        stages,
        vec![
            "Plan & Lock",
            "Workers (up to 6)",
            "Compile & Diff",
            "Blind Billboard",
            "Opus Judge",
            "Debloat",
            "Re-Verify & Push",
        ]
    );

    let role = RoleOverride::from_value(&json!({"agent": "qwen", "label": "Qwen Debloater"}))
        .expect("valid override")
        .expect("override");
    let settings = HubSettings {
        preset_debloater: Some(role),
        ..Default::default()
    };
    for id in [PresetId::Low, PresetId::Medium, PresetId::High] {
        let rows = resolve_preset_roster(Some(id), &settings);
        assert_eq!(
            rows.iter()
                .find(|row| row.role == "Debloater")
                .map(|row| row.model.as_str()),
            Some("Qwen Debloater"),
            "debloater override for {id:?}"
        );
    }
}

#[test]
fn fixture_role_labels_match_javascript() {
    let fixture = fixture();
    let entries = fixture["labels"].as_array().expect("labels array");
    assert_eq!(entries.len(), 48);
    for entry in entries {
        let preset_name = entry["preset"].as_str().expect("preset name");
        let key_name = entry["key"].as_str().expect("key name");
        let expected = entry["expected"].as_str().expect("expected label");
        let preset = fixture_preset(preset_name);
        assert_eq!(
            preset_default_role_label(preset, fixture_role_key(key_name)),
            expected,
            "label for {preset_name}/{key_name}"
        );
    }
}

#[test]
fn fixture_rosters_match_javascript() {
    let fixture = fixture();
    let entries = fixture["rosters"].as_array().expect("rosters array");
    for entry in entries {
        let preset = fixture_preset(entry["preset"].as_str().expect("preset name"));
        let mut settings = HubSettings::default();
        let _ = settings.merge(&entry["settings"]);
        let actual = serde_json::to_value(resolve_preset_roster(preset, &settings))
            .expect("serialize roster");
        assert_eq!(
            actual, entry["expected"],
            "roster for {} with {}",
            entry["preset"], entry["settings"]
        );
    }
}

#[test]
fn fixture_slots_match_javascript() {
    let fixture = fixture();
    let entries = fixture["slots"].as_array().expect("slots array");
    for entry in entries {
        let mut settings = HubSettings::default();
        let _ = settings.merge(&entry["settings"]);
        let actual = serde_json::to_value(resolve_billboard_slot_labels(&settings))
            .expect("serialize slots");
        assert_eq!(actual, entry["expected"], "slots for {}", entry["settings"]);
    }
}

#[test]
fn fixture_stages_match_javascript() {
    let fixture = fixture();
    let entries = fixture["stages"].as_array().expect("stages array");
    for entry in entries {
        let stage = entry["stage"].as_str();
        let status = entry["status"].as_str();
        let actual =
            serde_json::to_value(resolve_pipeline_stages(stage, status)).expect("serialize stages");
        assert_eq!(actual, entry["expected"], "stages for {stage:?}/{status:?}");
    }
}

#[test]
fn fixture_run_keys_match_javascript() {
    let fixture = fixture();
    let entries = fixture["runKeys"].as_array().expect("runKeys array");
    for entry in entries {
        let expected = entry["expected"].as_str().expect("expected key");
        assert_eq!(pipeline_run_key(&entry["run"]), expected);
    }
}

#[test]
fn fixture_stream_messages_convert() {
    let fixture = fixture();
    let now = fixture["now"].as_f64().expect("now");
    for stream in fixture["streams"].as_array().expect("streams array") {
        let messages = stream["messages"].as_array().expect("messages array");
        let results = stream["results"].as_array().expect("results array");
        assert_eq!(messages.len(), results.len());
        for (message, result) in messages.iter().zip(results) {
            let converted = StreamMessage::from_value(message, now);
            let kind = result["kind"].as_str().expect("kind");
            let changed = result["changed"].as_bool().expect("changed");
            if kind == "ignored" || !changed {
                assert!(converted.is_none(), "message should be refused: {message}");
            } else {
                assert!(converted.is_some(), "message should convert: {message}");
            }
        }
    }
}

#[test]
fn parse_line_rejects_malformed_blank_and_unknown() {
    let now = 1_000.0;
    for blank in ["", "   ", "\t\r\n", "\u{00a0}\u{3000}", "\u{feff}"] {
        assert!(
            StreamMessage::parse_line(blank, now).is_none(),
            "blank line accepted: {blank:?}"
        );
    }
    for malformed in [
        "{",
        "{\"type\":\"ping\"",
        "not json",
        "{\"type\":\"ping\"} trailing",
        "{\"type\":}",
    ] {
        assert!(
            StreamMessage::parse_line(malformed, now).is_none(),
            "malformed line accepted: {malformed}"
        );
    }
    for unknown in [
        "null",
        "[]",
        "\"text\"",
        "42",
        "true",
        "{}",
        "{\"type\":1}",
        "{\"type\":null}",
        "{\"type\":\"future\"}",
        "{\"type\":\"pipeline\",\"runs\":[]}",
    ] {
        assert!(
            StreamMessage::parse_line(unknown, now).is_none(),
            "unknown line accepted: {unknown}"
        );
    }
    assert!(matches!(
        StreamMessage::parse_line("  {\"type\":\"ping\"}\t\r\n", now),
        Some(StreamMessage::Ping)
    ));
    assert!(matches!(
        StreamMessage::parse_line("\u{feff}{\"type\":\"synced\"}", now),
        Some(StreamMessage::Synced)
    ));
}

#[test]
fn parse_line_reads_each_message_type() {
    let now = 1_700_000_000_000.0;

    match parsed(
        r#"{"type":"hello","v":3,"version":"0.6.0","platform":"win32","canPin":true,"settings":{"theme":"dark"},"update":{"available":true,"currentVersion":"0.6.0","latestVersion":"0.7.0","packaged":1,"checkedAt":5}}"#,
        now,
    ) {
        StreamMessage::Hello(hello) => {
            assert_eq!(hello.v, 3.0);
            assert_eq!(hello.version, "0.6.0");
            assert_eq!(hello.platform, "win32");
            assert!(hello.can_pin);
            assert_eq!(hello.settings, json!({"theme": "dark"}));
            match &hello.update {
                Some(Some(update)) => {
                    assert!(update.available);
                    assert_eq!(update.current_version, "0.6.0");
                    assert_eq!(update.latest_version.as_deref(), Some("0.7.0"));
                    assert_eq!(update.latest_tag, None);
                    assert_eq!(update.release_url, None);
                    assert!(update.packaged);
                    assert_eq!(update.checked_at, Some(5.0));
                    assert_eq!(update.message, "");
                    assert_eq!(update.warning, None);
                }
                other => panic!("expected an update status, got {other:?}"),
            }
        }
        other => panic!("expected hello, got {other:?}"),
    }

    match parsed(
        r#"{"type":"update","update":{"available":false,"currentVersion":"0.7.0","latestVersion":"","checkedAt":"bad"}}"#,
        now,
    ) {
        StreamMessage::Update(Some(status)) => {
            assert!(!status.available);
            assert_eq!(status.current_version, "0.7.0");
            assert_eq!(status.latest_version, None);
            assert_eq!(status.checked_at, None);
            assert_eq!(status.message, "");
        }
        other => panic!("expected update status, got {other:?}"),
    }
    assert!(matches!(
        parsed(r#"{"type":"update","update":"bad"}"#, now),
        StreamMessage::Update(None)
    ));
    assert!(matches!(
        parsed(r#"{"type":"update"}"#, now),
        StreamMessage::Update(None)
    ));

    match parsed(
        r#"{"type":"harnesses","open":["claude",42,"","codex"]}"#,
        now,
    ) {
        StreamMessage::Harnesses(Some(open)) => {
            assert_eq!(open, vec!["claude".to_owned(), "codex".to_owned()]);
        }
        other => panic!("expected harnesses, got {other:?}"),
    }
    assert!(matches!(
        parsed(r#"{"type":"harnesses","open":null}"#, now),
        StreamMessage::Harnesses(None)
    ));
    assert!(StreamMessage::parse_line(r#"{"type":"harnesses","open":4}"#, now).is_none());

    match parsed(
        r#"{"type":"session","session":{"key":"claude:s1","harness":"claude","title":"","model":"opus","effort":"high","folder":"C:\\work\\repo","status":"working","turn":2,"turnAt":5000,"prompt":"Do it","startedAt":1000,"updatedAt":9000,"implicit":1}}"#,
        now,
    ) {
        StreamMessage::Session(session) => {
            assert_eq!(session.key, "claude:s1");
            assert_eq!(session.harness, "claude");
            assert_eq!(session.title, "Claude Code");
            assert_eq!(session.model.as_deref(), Some("opus"));
            assert_eq!(session.effort.as_deref(), Some("high"));
            assert_eq!(session.folder, "C:\\work\\repo");
            assert_eq!(session.status, SessionStatus::Working);
            assert_eq!(session.turn, 2.0);
            assert_eq!(session.turn_at, Some(5000.0));
            assert_eq!(session.prompt.as_deref(), Some("Do it"));
            assert_eq!(session.started_at, 1000.0);
            assert_eq!(session.updated_at, 9000.0);
            assert!(session.implicit);
        }
        other => panic!("expected session, got {other:?}"),
    }

    assert!(matches!(
        parsed(r#"{"type":"session-gone","key":"codex:s2"}"#, now),
        StreamMessage::SessionGone(key) if key == "codex:s2"
    ));
    assert!(StreamMessage::parse_line(r#"{"type":"session-gone"}"#, now).is_none());
    assert!(StreamMessage::parse_line(r#"{"type":"session-gone","key":""}"#, now).is_none());
    assert!(StreamMessage::parse_line(r#"{"type":"session-gone","key":5}"#, now).is_none());

    match parsed(
        r#"{"type":"change","change":{"id":"c1","reset":true,"info":{"caller":"claude","agent":"deepseek","title":"Job","folder":"/a/b","prompt":"Do","model":null,"effort":"high","parent":null,"panel":"p1","session":"claude:s1","role":"planner","readOnly":true,"resumed":false,"started":6000},"doing":"Reading","items":[{"key":"a","kind":"text","text":"Hello"},{"key":"b","kind":"tool","state":"running"}],"end":{"status":"done","at":7000,"answer":"ok","error":""}}}"#,
        now,
    ) {
        StreamMessage::Change(change) => {
            assert_eq!(change.id, "c1");
            assert!(change.reset);
            assert_eq!(change.doing.as_deref(), Some("Reading"));
            let info = change.info.as_ref().expect("info patch");
            assert_eq!(info.caller.as_deref(), Some("claude"));
            assert_eq!(info.agent.as_deref(), Some("deepseek"));
            assert_eq!(info.title.as_deref(), Some("Job"));
            assert_eq!(info.folder.as_deref(), Some("/a/b"));
            assert_eq!(info.prompt.as_deref(), Some("Do"));
            assert_eq!(info.model, Some(None));
            assert_eq!(info.effort, Some(Some("high".to_owned())));
            assert_eq!(info.parent, Some(None));
            assert_eq!(info.panel, Some(Some("p1".to_owned())));
            assert_eq!(info.session, Some(Some("claude:s1".to_owned())));
            assert_eq!(info.role, Some(Some(Role::Planner)));
            assert_eq!(info.read_only, Some(true));
            assert_eq!(info.resumed, Some(false));
            assert_eq!(info.started, Some(6000.0));
            assert_eq!(
                change.items,
                vec![
                    ItemOp {
                        key: "a".to_owned(),
                        kind: Some(ItemKind::Text),
                        text: Some("Hello".to_owned()),
                        append: false,
                        state: None,
                        detail: None,
                    },
                    ItemOp {
                        key: "b".to_owned(),
                        kind: Some(ItemKind::Tool),
                        text: None,
                        append: false,
                        state: Some(ItemState::Running),
                        detail: None,
                    },
                ]
            );
            let end = change.end.as_ref().expect("end record");
            assert_eq!(end.status, EndStatus::Done);
            assert_eq!(end.at, 7000.0);
            assert_eq!(end.answer, "ok");
            assert_eq!(end.error, "");
        }
        other => panic!("expected change, got {other:?}"),
    }
    assert!(StreamMessage::parse_line(r#"{"type":"change","change":{}}"#, now).is_none());
    assert!(StreamMessage::parse_line(r#"{"type":"change","change":{"id":""}}"#, now).is_none());
    assert!(StreamMessage::parse_line(r#"{"type":"change","change":{"id":7}}"#, now).is_none());
    assert!(StreamMessage::parse_line(r#"{"type":"change","change":[]}"#, now).is_none());

    assert!(matches!(
        parsed(r#"{"type":"drop","ids":["a",5,"","missing",null]}"#, now),
        StreamMessage::Drop(ids) if ids == vec!["a".to_owned(), String::new(), "missing".to_owned()]
    ));
    assert!(StreamMessage::parse_line(r#"{"type":"drop"}"#, now).is_none());
    assert!(StreamMessage::parse_line(r#"{"type":"drop","ids":"a"}"#, now).is_none());

    match parsed(
        r#"{"type":"settings","settings":{"theme":"dark"},"settingsRev":7}"#,
        now,
    ) {
        StreamMessage::Settings {
            settings: value,
            rev,
        } => {
            assert_eq!(value, json!({"theme": "dark"}));
            assert_eq!(rev, Some(7));
        }
        other => panic!("expected settings, got {other:?}"),
    }
    assert!(matches!(
        parsed(r#"{"type":"settings"}"#, now),
        StreamMessage::Settings {
            settings: Value::Null,
            rev: None
        }
    ));

    assert!(matches!(
        parsed(r#"{"type":"ping"}"#, now),
        StreamMessage::Ping
    ));
    assert!(matches!(
        parsed(r#"{"type":"synced"}"#, now),
        StreamMessage::Synced
    ));
    assert!(matches!(
        parsed(r#"{"type":"close"}"#, now),
        StreamMessage::Close
    ));
}

#[test]
fn parse_line_keeps_multibyte_text() {
    let now = 42.0;
    match parsed(
        r#"{"type":"change","change":{"id":"c-multi","doing":"阅读文件 ✓","items":[{"key":"k","kind":"text","text":"héllo 世界 🌍"},{"key":"k2","kind":"thinking","text":"思考 — 2×"}]}}"#,
        now,
    ) {
        StreamMessage::Change(change) => {
            assert_eq!(change.doing.as_deref(), Some("阅读文件 ✓"));
            assert_eq!(change.items.len(), 2);
            assert_eq!(change.items[0].text.as_deref(), Some("héllo 世界 🌍"));
            assert_eq!(change.items[1].text.as_deref(), Some("思考 — 2×"));
        }
        other => panic!("expected change, got {other:?}"),
    }
    match parsed(
        r#"{"type":"session","session":{"key":"claude:sé","harness":"unknownh","title":"Título 🎉"}}"#,
        now,
    ) {
        StreamMessage::Session(session) => {
            assert_eq!(session.key, "claude:sé");
            assert_eq!(session.title, "Título 🎉");
            assert_eq!(session.harness, "unknownh");
        }
        other => panic!("expected session, got {other:?}"),
    }
    match parsed(
        r#"{"type":"update","update":{"message":"Mise à jour ✓"}}"#,
        now,
    ) {
        StreamMessage::Update(Some(status)) => assert_eq!(status.message, "Mise à jour ✓"),
        other => panic!("expected update, got {other:?}"),
    }
}

#[test]
fn parse_line_repairs_lone_surrogate_escapes() {
    let now = 100.0;

    // Valid pairs, in either hex case, still parse on the fast path.
    match parsed(
        r#"{"type":"settings","settings":{"text":"\ud83d\ude00 \uD83D\uDE00"}}"#,
        now,
    ) {
        StreamMessage::Settings {
            settings: value, ..
        } => assert_eq!(value["text"], "😀 😀"),
        other => panic!("expected settings, got {other:?}"),
    }

    // The second item forces the retry path; the valid pairs must still decode as emoji.
    match parsed(
        r#"{"type":"change","change":{"id":"pairs","items":[{"key":"a","kind":"text","text":"\ud83d\ude00 \uD83D\uDE00"},{"key":"b","kind":"text","text":"\ud83d"}]}}"#,
        now,
    ) {
        StreamMessage::Change(change) => {
            assert_eq!(change.items.len(), 2);
            assert_eq!(change.items[0].text.as_deref(), Some("😀 😀"));
            assert_eq!(change.items[1].text.as_deref(), Some("\u{fffd}"));
        }
        other => panic!("expected change, got {other:?}"),
    }

    // A high half followed by non-low text is replaced and the rest is kept.
    match parsed(
        r#"{"type":"settings","settings":{"text":"\ud83dX\ude00"}}"#,
        now,
    ) {
        StreamMessage::Settings {
            settings: value, ..
        } => assert_eq!(value["text"], "\u{fffd}X\u{fffd}"),
        other => panic!("expected settings, got {other:?}"),
    }

    // A high half followed by a non-low escape, and another high half followed by a low half.
    match parsed(
        r#"{"type":"settings","settings":{"text":"\ud83d\u0041|\ud83d\ud83d\ude00"}}"#,
        now,
    ) {
        StreamMessage::Settings {
            settings: value, ..
        } => assert_eq!(value["text"], "\u{fffd}A|\u{fffd}😀"),
        other => panic!("expected settings, got {other:?}"),
    }

    // A low half without a high half before it is replaced.
    match parsed(r#"{"type":"settings","settings":{"text":"\ude00z"}}"#, now) {
        StreamMessage::Settings {
            settings: value, ..
        } => assert_eq!(value["text"], "\u{fffd}z"),
        other => panic!("expected settings, got {other:?}"),
    }

    // Multibyte text around the lone half stays intact while the repair walks the line.
    match parsed(
        r#"{"type":"change","change":{"id":"utf8","items":[{"key":"k","kind":"text","text":"héllo 世界\ud83d✓"}]}}"#,
        now,
    ) {
        StreamMessage::Change(change) => {
            assert_eq!(change.items.len(), 1);
            assert_eq!(change.items[0].text.as_deref(), Some("héllo 世界\u{fffd}✓"));
        }
        other => panic!("expected change, got {other:?}"),
    }
}

#[test]
fn parse_line_skips_escaped_backslashes_and_broken_escapes() {
    let now = 100.0;

    // The first text is a backslash followed by the letters ud83d; only the lone surrogate
    // in the second item may be replaced.
    match parsed(
        r#"{"type":"change","change":{"id":"slash","items":[{"key":"a","kind":"text","text":"\\ud83d"},{"key":"b","kind":"text","text":"\ud83d"}]}}"#,
        now,
    ) {
        StreamMessage::Change(change) => {
            assert_eq!(change.items.len(), 2);
            assert_eq!(change.items[0].text.as_deref(), Some(r"\ud83d"));
            assert_eq!(change.items[1].text.as_deref(), Some("\u{fffd}"));
        }
        other => panic!("expected change, got {other:?}"),
    }

    for broken in [
        r#"{"type":"settings","settings":{"text":"\u12"}}"#,
        r#"{"type":"settings","settings":{"text":"\u12…"}}"#,
        r#"{"type":"change","change":{"id":"c","doing":"\u12"#,
        r#"{"type":"change","change":{"id":"c","items":[{"key":"k","kind":"text","text":"\ud83d \u12"}]}}"#,
    ] {
        assert!(
            StreamMessage::parse_line(broken, now).is_none(),
            "broken escape accepted: {broken}"
        );
    }
}

#[test]
fn parse_line_repairs_split_emoji_in_change_messages() {
    let now = 100.0;

    match parsed(
        r#"{"type":"change","change":{"id":"c-end","items":[],"end":{"status":"done","at":9000,"answer":"Finished \ud83d…","error":""}}}"#,
        now,
    ) {
        StreamMessage::Change(change) => {
            assert_eq!(change.id, "c-end");
            let end = change.end.as_ref().expect("end record");
            assert_eq!(end.status, EndStatus::Done);
            assert_eq!(end.at, 9000.0);
            assert_eq!(end.answer, "Finished \u{fffd}…");
            assert_eq!(end.error, "");
        }
        other => panic!("expected change, got {other:?}"),
    }

    match parsed(
        r#"{"type":"change","change":{"id":"c-item","items":[{"key":"answer","kind":"text","text":"Streaming \ud83d…","append":true,"state":"done"}]}}"#,
        now,
    ) {
        StreamMessage::Change(change) => {
            assert_eq!(change.id, "c-item");
            assert_eq!(change.items.len(), 1);
            let item = &change.items[0];
            assert_eq!(item.key, "answer");
            assert_eq!(item.kind, Some(ItemKind::Text));
            assert_eq!(item.text.as_deref(), Some("Streaming \u{fffd}…"));
            assert!(item.append);
            assert_eq!(item.state, Some(ItemState::Done));
        }
        other => panic!("expected change, got {other:?}"),
    }
}

#[test]
fn info_patch_skips_invalid_fields() {
    let now = 100.0;
    let change = parsed(
        r#"{"type":"change","change":{"id":"c","info":{"caller":"","agent":7,"title":null,"folder":true,"prompt":[],"model":null,"effort":"","parent":99,"panel":false,"session":{},"role":"boss","readOnly":"true","resumed":1,"started":"5","extra":"ignored"}}}"#,
        now,
    );
    let change = match change {
        StreamMessage::Change(change) => change,
        other => panic!("expected change, got {other:?}"),
    };
    assert_eq!(
        change.info.expect("info patch"),
        InfoPatch {
            caller: Some(String::new()),
            agent: None,
            title: None,
            folder: None,
            prompt: None,
            model: Some(None),
            effort: Some(Some(String::new())),
            parent: None,
            panel: None,
            session: None,
            role: None,
            read_only: None,
            resumed: None,
            started: None,
        }
    );

    for (role_text, expected) in [
        ("reader", Role::Reader),
        ("planner", Role::Planner),
        ("implementor", Role::Implementor),
        ("auditor", Role::Auditor),
        ("test-writer", Role::TestWriter),
        ("debloater", Role::Debloater),
    ] {
        let change = change_from(
            json!({"type": "change", "change": {"id": "c", "info": {"role": role_text}}}),
            now,
        );
        assert_eq!(change.info.expect("info patch").role, Some(Some(expected)));
        assert_eq!(
            serde_json::to_value(expected).expect("serialize role"),
            json!(role_text),
            "serialized role {role_text}"
        );
    }
    let change = change_from(
        json!({"type": "change", "change": {"id": "c", "info": {"role": null}}}),
        now,
    );
    assert_eq!(change.info.expect("info patch").role, Some(None));
    for ignored in [
        json!("boss"),
        json!(""),
        json!("READER"),
        json!(5),
        json!(true),
        json!([]),
        json!({}),
    ] {
        let line =
            json!({"type": "change", "change": {"id": "c", "info": {"role": ignored.clone()}}});
        let change = change_from(line, now);
        assert_eq!(
            change.info.expect("info patch").role,
            None,
            "role {ignored}"
        );
    }

    let change = change_from(
        json!({"type": "change", "change": {"id": "c", "info": {
            "caller": "c", "agent": "a", "title": "t", "folder": "f", "prompt": "p",
            "model": "m", "effort": "e", "parent": "pa", "panel": "pn", "session": "s",
            "started": 12.5
        }}}),
        now,
    );
    assert_eq!(
        change.info.expect("info patch"),
        InfoPatch {
            caller: Some("c".to_owned()),
            agent: Some("a".to_owned()),
            title: Some("t".to_owned()),
            folder: Some("f".to_owned()),
            prompt: Some("p".to_owned()),
            model: Some(Some("m".to_owned())),
            effort: Some(Some("e".to_owned())),
            parent: Some(Some("pa".to_owned())),
            panel: Some(Some("pn".to_owned())),
            session: Some(Some("s".to_owned())),
            role: None,
            read_only: None,
            resumed: None,
            started: Some(12.5),
        }
    );

    let empty = change_from(
        json!({"type": "change", "change": {"id": "c", "info": {}}}),
        now,
    );
    assert_eq!(empty.info.expect("info patch"), InfoPatch::default());
    let missing = change_from(json!({"type": "change", "change": {"id": "c"}}), now);
    assert!(missing.info.is_none());
    let non_object = change_from(
        json!({"type": "change", "change": {"id": "c", "info": []}}),
        now,
    );
    assert!(non_object.info.is_none());
    let null_info = change_from(
        json!({"type": "change", "change": {"id": "c", "info": null}}),
        now,
    );
    assert!(null_info.info.is_none());
}

#[test]
fn item_ops_skip_invalid_entries_and_fields() {
    let change = parsed(
        r#"{"type":"change","change":{"id":"c","items":[null,"text",42,[],{"kind":"text","text":"no key"},{"key":"","kind":"text"},{"key":5,"kind":"text"},{"key":"a"},{"key":"b","kind":"bogus","text":7,"state":"bogus","detail":false,"append":"true"},{"key":"c","kind":"tool","text":"","state":"running","detail":"","append":true},{"key":"d","kind":"error","state":"failed","append":1},{"key":"e","kind":"thinking","state":"done","append":false}]}}"#,
        100.0,
    );
    let change = match change {
        StreamMessage::Change(change) => change,
        other => panic!("expected change, got {other:?}"),
    };
    assert_eq!(
        change.items,
        vec![
            ItemOp {
                key: "a".to_owned(),
                kind: None,
                text: None,
                append: false,
                state: None,
                detail: None,
            },
            ItemOp {
                key: "b".to_owned(),
                kind: None,
                text: None,
                append: false,
                state: None,
                detail: None,
            },
            ItemOp {
                key: "c".to_owned(),
                kind: Some(ItemKind::Tool),
                text: Some(String::new()),
                append: true,
                state: Some(ItemState::Running),
                detail: Some(String::new()),
            },
            ItemOp {
                key: "d".to_owned(),
                kind: Some(ItemKind::Error),
                text: None,
                append: false,
                state: Some(ItemState::Failed),
                detail: None,
            },
            ItemOp {
                key: "e".to_owned(),
                kind: Some(ItemKind::Thinking),
                text: None,
                append: false,
                state: Some(ItemState::Done),
                detail: None,
            },
        ]
    );

    for items in [json!(null), json!("items"), json!({"key": "a"}), json!(4)] {
        let change = change_from(
            json!({"type": "change", "change": {"id": "c", "items": items}}),
            100.0,
        );
        assert!(change.items.is_empty());
    }
}

#[test]
fn end_records_require_known_status_and_default_at() {
    let now = 1234.0;
    for (status_text, expected) in [
        ("done", EndStatus::Done),
        ("failed", EndStatus::Failed),
        ("timeout", EndStatus::Timeout),
        ("cancelled", EndStatus::Cancelled),
        ("stopped", EndStatus::Stopped),
    ] {
        let change = change_from(
            json!({"type": "change", "change": {"id": "c", "end": {"status": status_text}}}),
            now,
        );
        assert_eq!(
            change.end.expect("end record"),
            EndRecord {
                status: expected,
                at: now,
                answer: String::new(),
                error: String::new(),
            }
        );
    }

    let change = change_from(
        json!({"type": "change", "change": {"id": "c", "end": {
            "status": "done", "at": -5, "answer": 5, "error": null
        }}}),
        now,
    );
    assert_eq!(
        change.end.expect("end record"),
        EndRecord {
            status: EndStatus::Done,
            at: -5.0,
            answer: String::new(),
            error: String::new(),
        }
    );
    let change = change_from(
        json!({"type": "change", "change": {"id": "c", "end": {"status": "done", "at": "later"}}}),
        now,
    );
    assert_eq!(change.end.expect("end record").at, now);

    for end in [
        json!("done"),
        json!(null),
        json!([]),
        json!({"status": "nonsense"}),
        json!({"status": 5}),
        json!({"at": 10}),
        json!({"status": "DONE"}),
    ] {
        let change = change_from(
            json!({"type": "change", "change": {"id": "c", "end": end.clone()}}),
            now,
        );
        assert!(change.end.is_none(), "end should be ignored: {end}");
    }
    let change = change_from(json!({"type": "change", "change": {"id": "c"}}), now);
    assert!(change.end.is_none());
}

#[test]
fn hello_uses_javascript_defaults() {
    let now = 50.0;
    let hello =
        match StreamMessage::from_value(&json!({"type": "hello"}), now).expect("hello message") {
            StreamMessage::Hello(hello) => hello,
            other => panic!("expected hello, got {other:?}"),
        };
    assert_eq!(hello.v, 2.0);
    assert_eq!(hello.version, "");
    assert_eq!(hello.platform, "");
    assert!(!hello.can_pin);
    assert_eq!(hello.settings, Value::Null);
    assert!(hello.update.is_none());

    for (v, expected) in [
        (json!(3.5), 3.5),
        (json!(0), 0.0),
        (json!(-2), -2.0),
        (json!("2"), 2.0),
        (json!(null), 2.0),
        (json!(true), 2.0),
        (json!([2]), 2.0),
    ] {
        let message = json!({"type": "hello", "v": v.clone()});
        let hello = match StreamMessage::from_value(&message, now).expect("hello") {
            StreamMessage::Hello(hello) => hello,
            other => panic!("expected hello, got {other:?}"),
        };
        assert_eq!(hello.v, expected, "v {v}");
    }

    let message = json!({"type": "hello", "version": 5, "platform": null});
    let hello = match StreamMessage::from_value(&message, now).expect("hello") {
        StreamMessage::Hello(hello) => hello,
        other => panic!("expected hello, got {other:?}"),
    };
    assert_eq!(hello.version, "");
    assert_eq!(hello.platform, "");

    for (can_pin, expected) in [
        (json!(true), true),
        (json!(false), false),
        (json!(0), false),
        (json!(1), true),
        (json!(""), false),
        (json!("false"), true),
        (json!(null), false),
        (json!([]), true),
        (json!({}), true),
    ] {
        let message = json!({"type": "hello", "canPin": can_pin.clone()});
        let hello = match StreamMessage::from_value(&message, now).expect("hello") {
            StreamMessage::Hello(hello) => hello,
            other => panic!("expected hello, got {other:?}"),
        };
        assert_eq!(hello.can_pin, expected, "canPin {can_pin}");
    }

    let raw_settings = json!({"theme": "dark", "bogus": 1});
    let message = json!({"type": "hello", "settings": raw_settings.clone()});
    let hello = match StreamMessage::from_value(&message, now).expect("hello") {
        StreamMessage::Hello(hello) => hello,
        other => panic!("expected hello, got {other:?}"),
    };
    assert_eq!(hello.settings, raw_settings);
    let message = json!({"type": "hello", "settings": "bad"});
    let hello = match StreamMessage::from_value(&message, now).expect("hello") {
        StreamMessage::Hello(hello) => hello,
        other => panic!("expected hello, got {other:?}"),
    };
    assert_eq!(hello.settings, json!("bad"));

    for update in [json!(null), json!([1]), json!("bad")] {
        let message = json!({"type": "hello", "update": update.clone()});
        let hello = match StreamMessage::from_value(&message, now).expect("hello") {
            StreamMessage::Hello(hello) => hello,
            other => panic!("expected hello, got {other:?}"),
        };
        assert_eq!(hello.update, Some(None), "update {update}");
    }
    let message = json!({"type": "hello", "update": {"available": 1, "message": 7}});
    let hello = match StreamMessage::from_value(&message, now).expect("hello") {
        StreamMessage::Hello(hello) => hello,
        other => panic!("expected hello, got {other:?}"),
    };
    match hello.update {
        Some(Some(status)) => {
            assert!(status.available);
            assert_eq!(status.message, "");
        }
        other => panic!("expected an update status, got {other:?}"),
    }
}

#[test]
fn harnesses_and_drop_filter_strings() {
    let now = 50.0;
    assert_eq!(
        StreamMessage::from_value(
            &json!({"type": "harnesses", "open": ["claude", "", null, 4, true, {}, "codex"]}),
            now
        ),
        Some(StreamMessage::Harnesses(Some(vec![
            "claude".to_owned(),
            "codex".to_owned(),
        ])))
    );
    assert_eq!(
        StreamMessage::from_value(&json!({"type": "harnesses", "open": null}), now),
        Some(StreamMessage::Harnesses(None))
    );
    for open in [json!(4), json!("claude"), json!({}), json!(true)] {
        let message = json!({"type": "harnesses", "open": open.clone()});
        assert_eq!(
            StreamMessage::from_value(&message, now),
            None,
            "open {open}"
        );
    }
    assert_eq!(
        StreamMessage::from_value(&json!({"type": "harnesses"}), now),
        None
    );

    assert_eq!(
        StreamMessage::from_value(
            &json!({"type": "drop", "ids": ["a", "", 5, null, true, [], {}, "b"]}),
            now
        ),
        Some(StreamMessage::Drop(vec![
            "a".to_owned(),
            String::new(),
            "b".to_owned(),
        ]))
    );
    for ids in [json!(null), json!("a"), json!(4), json!({})] {
        let message = json!({"type": "drop", "ids": ids.clone()});
        assert_eq!(StreamMessage::from_value(&message, now), None, "ids {ids}");
    }
    assert_eq!(
        StreamMessage::from_value(&json!({"type": "drop"}), now),
        None
    );
}

#[test]
fn session_payload_normalizes_defaults() {
    let now = 5000.0;
    let session = match StreamMessage::from_value(
        &json!({"type": "session", "session": {"key": "claude:s1", "harness": "claude"}}),
        now,
    )
    .expect("session message")
    {
        StreamMessage::Session(session) => session,
        other => panic!("expected session, got {other:?}"),
    };
    assert_eq!(
        *session,
        SessionRecord {
            key: "claude:s1".to_owned(),
            harness: "claude".to_owned(),
            title: "Claude Code".to_owned(),
            model: None,
            effort: None,
            folder: String::new(),
            status: SessionStatus::Idle,
            turn: 0.0,
            turn_at: None,
            prompt: None,
            started_at: now,
            updated_at: now,
            implicit: false,
            review: None,
        }
    );

    let session = match StreamMessage::from_value(
        &json!({"type": "session", "session": {"key": "x:1"}}),
        now,
    )
    .expect("session message")
    {
        StreamMessage::Session(session) => session,
        other => panic!("expected session, got {other:?}"),
    };
    assert_eq!(session.harness, "unknown");
    assert_eq!(session.title, "unknown");

    for (status_text, expected) in [
        ("working", SessionStatus::Working),
        ("idle", SessionStatus::Idle),
        ("closed", SessionStatus::Closed),
        ("closed ", SessionStatus::Idle),
        ("WORKING", SessionStatus::Idle),
    ] {
        let message = json!({"type": "session", "session": {"key": "k", "status": status_text}});
        let session = match StreamMessage::from_value(&message, now).expect("session") {
            StreamMessage::Session(session) => session,
            other => panic!("expected session, got {other:?}"),
        };
        assert_eq!(session.status, expected, "status {status_text}");
    }

    let message = json!({"type": "session", "session": {
        "key": "k", "harness": "", "title": "Chat", "model": "", "effort": "high",
        "folder": 5, "turn": -1, "turnAt": "soon", "prompt": "",
        "startedAt": "bad", "updatedAt": 0, "implicit": "0"
    }});
    let session = match StreamMessage::from_value(&message, now).expect("session") {
        StreamMessage::Session(session) => session,
        other => panic!("expected session, got {other:?}"),
    };
    assert_eq!(session.harness, "unknown");
    assert_eq!(session.title, "Chat");
    assert_eq!(session.model, None);
    assert_eq!(session.effort.as_deref(), Some("high"));
    assert_eq!(session.folder, "");
    assert_eq!(session.turn, 0.0);
    assert_eq!(session.turn_at, None);
    assert_eq!(session.prompt, None);
    assert_eq!(session.started_at, now);
    assert_eq!(session.updated_at, 0.0);
    assert!(session.implicit);

    let message = json!({"type": "session", "session": {"key": "k", "turn": 2.5, "turnAt": 0, "implicit": 0}});
    let session = match StreamMessage::from_value(&message, now).expect("session") {
        StreamMessage::Session(session) => session,
        other => panic!("expected session, got {other:?}"),
    };
    assert_eq!(session.turn, 2.5);
    assert_eq!(session.turn_at, Some(0.0));
    assert!(!session.implicit);

    for message in [
        json!({"type": "session"}),
        json!({"type": "session", "session": null}),
        json!({"type": "session", "session": []}),
        json!({"type": "session", "session": {}}),
        json!({"type": "session", "session": {"key": ""}}),
        json!({"type": "session", "session": {"key": 5, "title": "no key"}}),
    ] {
        assert_eq!(StreamMessage::from_value(&message, now), None, "{message}");
    }
}

#[test]
fn update_status_normalizes_fields() {
    let message = json!({"type": "update", "update": {
        "available": 1, "currentVersion": 7, "latestVersion": "", "latestTag": "v1",
        "releaseUrl": "https://example.test/u", "packaged": 0, "checkedAt": "bad",
        "message": 5, "warning": "w"
    }});
    match StreamMessage::from_value(&message, 0.0).expect("update message") {
        StreamMessage::Update(Some(status)) => assert_eq!(
            status,
            UpdateStatus {
                available: true,
                current_version: String::new(),
                latest_version: None,
                latest_tag: Some("v1".to_owned()),
                release_url: Some("https://example.test/u".to_owned()),
                packaged: false,
                checked_at: None,
                message: String::new(),
                warning: Some("w".to_owned()),
            }
        ),
        other => panic!("expected update status, got {other:?}"),
    }
    for message in [
        json!({"type": "update"}),
        json!({"type": "update", "update": null}),
        json!({"type": "update", "update": "bad"}),
        json!({"type": "update", "update": []}),
    ] {
        assert_eq!(
            StreamMessage::from_value(&message, 0.0),
            Some(StreamMessage::Update(None)),
            "{message}"
        );
    }
    let message = json!({"type": "update", "update": {
        "latestVersion": "v", "latestTag": "", "releaseUrl": "",
        "checkedAt": 0, "warning": ""
    }});
    match StreamMessage::from_value(&message, 0.0).expect("update") {
        StreamMessage::Update(Some(status)) => {
            assert!(!status.available);
            assert!(!status.packaged);
            assert_eq!(status.latest_version.as_deref(), Some("v"));
            assert_eq!(status.latest_tag, None);
            assert_eq!(status.release_url, None);
            assert_eq!(status.checked_at, Some(0.0));
            assert_eq!(status.warning, None);
        }
        other => panic!("expected update status, got {other:?}"),
    }
}

#[test]
fn harness_label_maps_known_and_empty_names() {
    assert_eq!(harness_label("claude"), "Claude Code");
    assert_eq!(harness_label("codex"), "OpenAI Codex");
    assert_eq!(harness_label("antigravity"), "Google Antigravity");
    assert_eq!(harness_label("deepseek"), "DeepSeek Harness");
    assert_eq!(harness_label(""), "Unknown harness");
    assert_eq!(harness_label("custom"), "custom");
    assert_eq!(harness_label("其它"), "其它");
}

#[test]
fn role_overrides_validate_shapes_and_fields() {
    assert_eq!(RoleOverride::from_value(&Value::Null), Ok(None));
    for invalid in [
        json!("codex"),
        json!([]),
        json!(4),
        json!(true),
        json!({}),
        json!({"unknown": 1}),
        json!({"agent": "codex", "extra": 1}),
        json!({"agent": "Codex"}),
        json!({"agent": "1codex"}),
        json!({"agent": "_codex"}),
        json!({"agent": "-codex"}),
        json!({"agent": ""}),
        json!({"agent": "code x"}),
        json!({"agent": "code.x"}),
        json!({"agent": "codex\n"}),
        json!({"agent": "codex "}),
        json!({"agent": "é"}),
        json!({"agent": "a".repeat(33)}),
    ] {
        assert!(
            RoleOverride::from_value(&invalid).is_err(),
            "invalid agent override accepted: {invalid}"
        );
    }
    for agent in ["a", "codex", "code-1_x", &"a".repeat(32)] {
        let value = RoleOverride::from_value(&json!({"agent": agent}))
            .expect("valid agent result")
            .expect("override");
        assert_eq!(value.agent, agent);
    }

    for invalid_model in [
        json!(""),
        json!(5),
        json!(null),
        json!("has space"),
        json!("bad\ntab\there"),
        json!("non\u{00a0}break"),
        json!("em\u{2003}space"),
        json!("line\u{2028}sep"),
        json!("ideo\u{3000}space"),
        json!("bom\u{feff}space"),
        json!("ctrl\u{007f}"),
        json!("ctrl\u{009f}"),
        json!("x".repeat(121)),
        json!("🚀".repeat(61)),
    ] {
        let input = json!({"agent": "codex", "model": invalid_model});
        assert!(
            RoleOverride::from_value(&input).is_err(),
            "invalid model accepted: {input}"
        );
    }
    for model in ["m", &"m".repeat(120), "模型", &"🚀".repeat(60)] {
        let value = RoleOverride::from_value(&json!({"agent": "codex", "model": model}))
            .expect("valid model result")
            .expect("override");
        assert_eq!(value.model.as_deref(), Some(model));
    }

    for invalid_effort in [
        json!(""),
        json!(5),
        json!(null),
        json!("high effort"),
        json!("high.effort"),
        json!("high/effort"),
        json!("é"),
        json!("x".repeat(33)),
    ] {
        assert!(
            RoleOverride::from_value(&json!({"agent": "codex", "effort": invalid_effort})).is_err(),
            "invalid effort accepted: {invalid_effort}"
        );
    }
    for effort in ["x", "High", "max-1_2", &"x".repeat(32)] {
        let value = RoleOverride::from_value(&json!({"agent": "codex", "effort": effort}))
            .expect("valid effort result")
            .expect("override");
        assert_eq!(value.effort.as_deref(), Some(effort));
    }

    for invalid_alibaba in [json!("yes"), json!(1), json!(0), json!(null)] {
        assert!(
            RoleOverride::from_value(&json!({"agent": "codex", "alibaba": invalid_alibaba}))
                .is_err(),
            "invalid alibaba accepted: {invalid_alibaba}"
        );
    }
    for alibaba in [true, false] {
        let value = RoleOverride::from_value(&json!({"agent": "codex", "alibaba": alibaba}))
            .expect("valid alibaba result")
            .expect("override");
        assert_eq!(value.alibaba, Some(alibaba));
    }

    for invalid_provider in [
        json!(""),
        json!(5),
        json!(".abc"),
        json!("-abc"),
        json!("_abc"),
        json!("a b"),
        json!("a/b"),
        json!("é"),
        json!("a".repeat(65)),
    ] {
        assert!(
            RoleOverride::from_value(
                &json!({"agent": "codex", "provider": invalid_provider, "model": "m"})
            )
            .is_err(),
            "invalid provider accepted: {invalid_provider}"
        );
    }
    for provider in ["A", "llm-pi-ai", "a.b_c-1", &"a".repeat(64)] {
        let value = RoleOverride::from_value(
            &json!({"agent": "codex", "provider": provider, "model": "m"}),
        )
        .expect("valid provider result")
        .expect("override");
        assert_eq!(value.provider.as_deref(), Some(provider));
    }

    for invalid_profile in [json!("other"), json!(null), json!("Desktop"), json!(1)] {
        assert!(
            RoleOverride::from_value(&json!({"agent": "codex", "provider": "p", "model": "m", "profile": invalid_profile})).is_err(),
            "invalid profile accepted: {invalid_profile}"
        );
    }
    for (profile_text, expected) in [
        ("desktop", Profile::Desktop),
        ("headless", Profile::Headless),
    ] {
        let value = RoleOverride::from_value(
            &json!({"agent": "codex", "provider": "p", "model": "m", "profile": profile_text}),
        )
        .expect("valid profile result")
        .expect("override");
        assert_eq!(value.profile, Some(expected));
    }
}

#[test]
fn role_overrides_enforce_combinations_and_label_rules() {
    for invalid in [
        json!({"agent": "deepseek", "alibaba": true, "model": "m"}),
        json!({"agent": "deepseek", "alibaba": false, "model": "m"}),
        json!({"agent": "deepseek", "alibaba": true, "provider": "p", "model": "m"}),
        json!({"agent": "deepseek", "alibaba": false, "provider": "p", "model": "m"}),
        json!({"agent": "deepseek", "alibaba": true, "model": "m", "profile": "desktop"}),
        json!({"agent": "deepseek", "alibaba": false, "model": "m", "profile": "desktop"}),
        json!({"agent": "deepseek", "alibaba": false, "provider": "p", "model": "m", "profile": "desktop"}),
        json!({"agent": "deepseek", "provider": "p"}),
        json!({"agent": "deepseek", "profile": "desktop"}),
        json!({"agent": "deepseek", "model": "m", "profile": "desktop"}),
        json!({"agent": "deepseek", "provider": "p", "profile": "desktop"}),
        json!({"agent": "deepseek", "alibaba": "yes"}),
    ] {
        assert!(
            RoleOverride::from_value(&invalid).is_err(),
            "invalid combination accepted: {invalid}"
        );
    }
    for valid in [
        json!({"agent": "deepseek", "alibaba": true}),
        json!({"agent": "deepseek", "alibaba": true, "effort": "max", "label": "Alibaba"}),
        json!({"agent": "deepseek", "alibaba": false}),
        json!({"agent": "deepseek", "model": "deepseek-v3"}),
        json!({"agent": "deepseek", "provider": "ali", "model": "qwen"}),
        json!({"agent": "deepseek", "provider": "ali", "model": "qwen", "profile": "desktop"}),
        json!({"agent": "deepseek", "provider": "ali", "model": "qwen", "profile": "headless"}),
    ] {
        assert!(
            RoleOverride::from_value(&valid).is_ok(),
            "valid combination rejected: {valid}"
        );
    }

    for invalid_label in [
        json!(""),
        json!("   "),
        json!("\t"),
        json!("bad\u{0007}"),
        json!("bad\u{001f}"),
        json!("bad\u{007f}"),
        json!("bad\u{0085}"),
        json!("bad\u{009f}"),
        json!("bad\u{2028}line"),
        json!("bad\u{2029}line"),
        json!("x".repeat(121)),
        json!(format!("{}ok", " ".repeat(119))),
        json!(format!("{}abc", "🚀".repeat(59))),
        json!(5),
        json!(null),
    ] {
        assert!(
            RoleOverride::from_value(&json!({"agent": "glm", "label": invalid_label})).is_err(),
            "invalid label accepted: {invalid_label}"
        );
    }
    for (raw_label, expected) in [
        ("  GLM  ".to_owned(), "GLM".to_owned()),
        ("\u{feff}GLM\u{feff}".to_owned(), "GLM".to_owned()),
        ("🚀".repeat(60), "🚀".repeat(60)),
        (
            format!("{}ab", "🚀".repeat(59)),
            format!("{}ab", "🚀".repeat(59)),
        ),
    ] {
        let value = RoleOverride::from_value(&json!({"agent": "glm", "label": raw_label}))
            .expect("valid label result")
            .expect("override");
        assert_eq!(
            value.label.as_deref(),
            Some(expected.as_str()),
            "label {raw_label:?}"
        );
    }

    let value = RoleOverride::from_value(&json!({"agent": "deepseek", "alibaba": false}))
        .expect("valid result")
        .expect("override");
    assert_eq!(value.alibaba, Some(false));
    assert_eq!(
        serde_json::to_value(&value).expect("serialize"),
        json!({"agent": "deepseek", "alibaba": false})
    );
}

#[test]
fn role_override_labels_format_like_javascript() {
    let label = |value: Value| {
        RoleOverride::from_value(&value)
            .expect("valid result")
            .expect("override")
            .display_label()
    };
    assert_eq!(
        label(json!({"agent": "codex", "label": "GPT-6.3 Astra", "effort": "high"})),
        "GPT-6.3 Astra (high)"
    );
    assert_eq!(
        label(json!({"agent": "deepseek", "alibaba": true, "effort": "max"})),
        "deepseek (alibaba, max)"
    );
    assert_eq!(
        label(json!({"agent": "deepseek", "alibaba": true})),
        "deepseek (alibaba)"
    );
    assert_eq!(
        label(json!({"agent": "codex", "model": "gpt-6.3-astra"})),
        "gpt-6.3-astra"
    );
    assert_eq!(
        label(json!({"agent": "claude", "model": "opus", "label": "Opus 5.5", "effort": "xhigh"})),
        "Opus 5.5 (xhigh)"
    );
    assert_eq!(
        label(json!({"agent": "deepseek", "provider": "ali", "model": "qwen"})),
        "ali/qwen"
    );
    assert_eq!(
        label(json!({"agent": "glm", "label": "Alibaba route", "alibaba": true})),
        "Alibaba route"
    );
    assert_eq!(
        label(json!({"agent": "glm", "label": "ALIBABA route", "alibaba": true})),
        "ALIBABA route"
    );
    assert_eq!(
        label(json!({"agent": "glm", "label": "MyRoute", "alibaba": true, "effort": "high"})),
        "MyRoute (alibaba, high)"
    );
    assert_eq!(
        label(json!({"agent": "glm", "label": "模型", "alibaba": true})),
        "模型 (alibaba)"
    );
}

#[test]
fn settings_merge_changes_only_valid_keys() {
    let mut settings = HubSettings::default();
    assert!(!settings.merge(&json!(null)));
    assert!(!settings.merge(&json!([])));
    assert!(!settings.merge(&json!("bad")));
    assert!(!settings.merge(&json!({"unknown": true})));
    assert!(!settings.merge(&json!({
        "open": "invalid", "theme": 5, "minimap": 1,
        "preset": "extreme", "presetWorker": {"agent": "BAD"}
    })));
    assert_eq!(settings, HubSettings::default());

    assert!(settings.merge(&json!({
        "open": "helpers", "reopen": "prompt", "theme": "dark", "show": "active",
        "closeWithHarnesses": false, "alwaysOnTop": true, "minimap": false, "preset": "high"
    })));
    assert_eq!(settings.open, OpenMode::Helpers);
    assert_eq!(settings.reopen, ReopenMode::Prompt);
    assert_eq!(settings.theme, Theme::Dark);
    assert_eq!(settings.show, ShowMode::Active);
    assert!(!settings.close_with_harnesses);
    assert!(settings.always_on_top);
    assert!(!settings.minimap);
    assert_eq!(settings.preset, Some(PresetId::High));
    assert!(!settings.merge(&json!({
        "open": "helpers", "reopen": "prompt", "theme": "dark", "show": "active",
        "closeWithHarnesses": false, "alwaysOnTop": true, "minimap": false, "preset": "high"
    })));

    assert!(settings.merge(&json!({
        "open": "never", "reopen": "bad", "theme": "light", "show": 7,
        "closeWithHarnesses": true, "alwaysOnTop": "yes", "minimap": true, "preset": "low"
    })));
    assert_eq!(settings.open, OpenMode::Never);
    assert_eq!(settings.reopen, ReopenMode::Prompt);
    assert_eq!(settings.theme, Theme::Light);
    assert_eq!(settings.show, ShowMode::Active);
    assert!(settings.close_with_harnesses);
    assert!(settings.always_on_top);
    assert!(settings.minimap);
    assert_eq!(settings.preset, Some(PresetId::Low));

    assert!(!settings.merge(&json!({
        "open": "NEVER", "reopen": "new chat", "theme": "Light", "show": "ALL",
        "closeWithHarnesses": 0, "alwaysOnTop": 1, "minimap": null, "preset": "LOW"
    })));
    assert_eq!(settings.open, OpenMode::Never);
    assert_eq!(settings.reopen, ReopenMode::Prompt);
    assert_eq!(settings.theme, Theme::Light);
    assert_eq!(settings.show, ShowMode::Active);
    assert!(settings.close_with_harnesses);
    assert!(settings.always_on_top);
    assert!(settings.minimap);
    assert_eq!(settings.preset, Some(PresetId::Low));

    assert!(settings.merge(&json!({"preset": null})));
    assert_eq!(settings.preset, None);
    assert!(!settings.merge(&json!({"preset": null})));
}

#[test]
fn settings_merge_role_overrides_per_java_script_rules() {
    let mut settings = HubSettings::default();
    for key in RoleKey::ALL {
        let name = key.setting_name();
        let override_value = json!({
            "agent": "codex", "model": "gpt-6.3-astra", "effort": "high", "label": "GPT-6.3 Astra"
        });
        assert!(
            settings.merge(&one_key(name, override_value)),
            "{name} sets"
        );
        assert!(
            settings.role(key).is_some(),
            "{name} visible through role()"
        );

        let same = json!({
            "label": "GPT-6.3 Astra", "effort": "high", "model": "gpt-6.3-astra", "agent": "codex"
        });
        assert!(
            !settings.merge(&one_key(name, same)),
            "{name} same values in another key order is not a change"
        );
        assert!(!settings.merge(&one_key(name, json!({"agent": "codex", "unknown": true}))));
        assert!(!settings.merge(&one_key(
            name,
            json!({"agent": "deepseek", "alibaba": true, "model": "bad"})
        )));
        assert!(!settings.merge(&one_key(name, json!([]))));
        assert!(
            settings.role(key).is_some(),
            "{name} invalid values keep the saved override"
        );

        assert!(settings.merge(&one_key(name, Value::Null)), "{name} clears");
        assert!(settings.role(key).is_none());
        assert!(
            !settings.merge(&one_key(name, Value::Null)),
            "{name} clear is a no-op"
        );
    }

    let mut settings = HubSettings::default();
    assert!(settings.merge(&json!({
        "presetWorker": {"agent": "deepseek", "alibaba": false}
    })));
    let worker = settings.role(RoleKey::Worker).expect("worker override");
    assert_eq!(worker.alibaba, Some(false));
    assert_eq!(worker.model, None);
    assert_eq!(
        serde_json::to_value(worker).expect("serialize"),
        json!({"agent": "deepseek", "alibaba": false})
    );
    assert!(!settings.merge(&json!({
        "presetWorker": {"agent": "deepseek", "alibaba": false}
    })));
    assert!(!settings.merge(&json!({
        "presetWorker": {"agent": "deepseek", "alibaba": true, "model": "deepseek-v3"}
    })));
    assert!(!settings.merge(&json!({
        "presetWorker": {"agent": "deepseek", "alibaba": false, "model": "deepseek-v3"}
    })));
    assert_eq!(
        settings
            .role(RoleKey::Worker)
            .expect("worker override")
            .alibaba,
        Some(false)
    );
    assert!(settings.merge(&json!({"presetWorker": null})));
    assert!(settings.role(RoleKey::Worker).is_none());
}

#[test]
fn pipeline_stages_trim_and_lowercase() {
    use StageState::{Active, Done, Failed, Pending};

    assert_eq!(
        resolve_pipeline_stages(Some("  Implement "), Some(" RUNNING ")),
        [Done, Active, Pending, Pending, Pending, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("plan"), Some("active")),
        [Active, Pending, Pending, Pending, Pending, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("compile"), Some("active")),
        [Done, Done, Active, Pending, Pending, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("billboard"), Some("active")),
        [Done, Done, Done, Active, Pending, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("reconcile"), Some("active")),
        [Done, Done, Done, Done, Active, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("debloat"), Some("active")),
        [Done, Done, Done, Done, Done, Active, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("\tVerify_Push\n"), None),
        [Done, Done, Done, Done, Done, Done, Active]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("\u{feff}PLAN\u{feff}"), None),
        [Active, Pending, Pending, Pending, Pending, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some(" Reconcile "), Some(" FAILED ")),
        [Done, Done, Done, Done, Failed, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("  ESCALATED "), Some(" Running ")),
        [Done, Done, Done, Done, Done, Done, Failed]
    );
    assert_eq!(
        resolve_pipeline_stages(None, Some(" Succeeded ")),
        [Done; 7]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("done"), Some("failed")),
        [Done; 7]
    );
    for (stage, status) in [
        (Some("ready_to_push"), Some("completed")),
        (Some(""), Some("completed")),
        (Some(""), Some("done")),
    ] {
        assert_eq!(
            resolve_pipeline_stages(stage, status),
            [Done; 7],
            "finished {stage:?}/{status:?}"
        );
    }
    assert_eq!(
        resolve_pipeline_stages(Some("escalated"), Some("escalated")),
        [Done, Done, Done, Done, Done, Done, Failed]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("implement"), Some("escalated")),
        [Done, Failed, Pending, Pending, Pending, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("unknown_phase"), Some("active")),
        [Active, Pending, Pending, Pending, Pending, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(None, None),
        [Active, Pending, Pending, Pending, Pending, Pending, Pending]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("unknown"), Some("error")),
        [Done, Done, Done, Done, Done, Done, Failed]
    );
    assert_eq!(
        resolve_pipeline_stages(Some("plan"), Some("timeout")),
        [Failed, Pending, Pending, Pending, Pending, Pending, Pending]
    );
}

#[test]
fn pipeline_run_key_prefers_key_then_folder_and_id() {
    assert_eq!(
        pipeline_run_key(&json!({"key": "", "id": "run", "folder": "f"})),
        "f:run"
    );
    assert_eq!(
        pipeline_run_key(&json!({"key": 5, "id": "run", "folder": "f"})),
        "f:run"
    );
    assert_eq!(pipeline_run_key(&json!({"id": "run", "folder": 5})), "run");
    assert_eq!(pipeline_run_key(&json!({"id": "run", "folder": ""})), "run");
    assert_eq!(pipeline_run_key(&json!({"id": 7, "key": "k"})), "k");
    assert_eq!(pipeline_run_key(&json!({"id": 7})), "");
    assert_eq!(pipeline_run_key(&json!(["id"])), "");
}

#[test]
fn role_override_settings_cover_twelve_keys_in_page_order() {
    let names: Vec<&str> = RoleKey::ALL.iter().map(|key| key.setting_name()).collect();
    assert_eq!(
        names,
        vec![
            "presetWorker",
            "presetReader",
            "presetAuditor",
            "presetArchitect",
            "presetOrchestrator",
            "presetCompiler",
            "presetBillboardGlm",
            "presetBillboardQwen",
            "presetBillboardOpus",
            "presetBillboardNeon",
            "presetTestWriter",
            "presetDebloater",
        ]
    );
    let defaults = serde_json::to_value(HubSettings::default()).expect("serialize defaults");
    let object = defaults.as_object().expect("settings object");
    assert_eq!(object.len(), 21);
    assert_eq!(object.get("canvasSources"), Some(&json!("all")));
    for name in &names {
        assert_eq!(object.get(*name), Some(&Value::Null), "default for {name}");
    }

    let mut settings = HubSettings::default();
    assert!(settings.merge(&json!({
        "presetTestWriter": {"agent": "deepseek", "alibaba": true, "effort": "high"},
        "presetDebloater": {"agent": "deepseek", "alibaba": true, "effort": "low", "label": "Debloater"}
    })));
    let test_writer = settings
        .role(RoleKey::TestWriter)
        .expect("test writer override");
    assert_eq!(test_writer.agent, "deepseek");
    assert_eq!(test_writer.alibaba, Some(true));
    assert_eq!(test_writer.effort.as_deref(), Some("high"));
    let debloater = settings
        .role(RoleKey::Debloater)
        .expect("debloater override");
    assert_eq!(debloater.effort.as_deref(), Some("low"));
    assert_eq!(debloater.label.as_deref(), Some("Debloater"));
    let serialized = serde_json::to_value(&settings).expect("serialize settings");
    assert!(serialized["presetTestWriter"].is_object());
    assert!(serialized["presetDebloater"].is_object());
}

#[test]
fn canvas_sources_ids_parse_serialize_and_default_to_all() {
    assert_eq!(CanvasSources::default(), CanvasSources::ALL);
    assert!(CanvasSources::ALL.is_all());
    for value in [
        "all",
        "mcp",
        "foreign",
        "unknown",
        "mcp+foreign",
        "mcp+unknown",
        "foreign+unknown",
    ] {
        let parsed = CanvasSources::from_id(value).expect("valid canvas sources id");
        assert_eq!(parsed.id(), value);
        assert_eq!(
            serde_json::to_value(parsed).expect("serialize canvas sources"),
            json!(value)
        );
        assert_eq!(parsed.is_all(), value == "all");
        assert!(
            [
                ProcessSource::Mcp,
                ProcessSource::Foreign,
                ProcessSource::Unknown,
            ]
            .into_iter()
            .any(|source| parsed.contains(source)),
            "{value} must not be empty"
        );
    }
    for invalid in [
        "",
        "ALL",
        "mcp+foreign+unknown",
        "foreign+mcp",
        "mcp+mcp",
        "other",
    ] {
        assert_eq!(CanvasSources::from_id(invalid), None, "{invalid}");
    }
    let mcp_foreign = CanvasSources::from_id("mcp+foreign").unwrap();
    assert!(mcp_foreign.contains(ProcessSource::Mcp));
    assert!(mcp_foreign.contains(ProcessSource::Foreign));
    assert!(!mcp_foreign.contains(ProcessSource::Unknown));
}

#[test]
fn canvas_sources_next_keeps_at_least_one_kind() {
    use ProcessSource::{Foreign, Mcp, Unknown};
    let all = CanvasSources::ALL;
    for add in [false, true] {
        assert_eq!(all.next(None, add), all);
    }
    for source in [Mcp, Foreign, Unknown] {
        assert_eq!(all.next(Some(source), false).id(), source.id());
        let only = CanvasSources::from_id(source.id()).unwrap();
        assert_eq!(only.next(Some(source), false), all);
        assert_eq!(
            only.next(Some(source), true),
            only,
            "the last source cannot be switched off"
        );
    }
    assert_eq!(all.next(Some(Mcp), true).id(), "foreign+unknown");
    assert_eq!(all.next(Some(Foreign), true).id(), "mcp+unknown");
    assert_eq!(all.next(Some(Unknown), true).id(), "mcp+foreign");
    let mcp = CanvasSources::from_id("mcp").unwrap();
    assert_eq!(mcp.next(Some(Foreign), true).id(), "mcp+foreign");
    let mcp_foreign = CanvasSources::from_id("mcp+foreign").unwrap();
    assert_eq!(mcp_foreign.next(Some(Mcp), true).id(), "foreign");
    assert_eq!(mcp_foreign.next(Some(Unknown), true), all);
    assert_eq!(mcp_foreign.next(Some(Mcp), false).id(), "mcp");
    let mcp_unknown = CanvasSources::from_id("mcp+unknown").unwrap();
    assert_eq!(mcp_unknown.next(Some(Unknown), true).id(), "mcp");
    let foreign_unknown = CanvasSources::from_id("foreign+unknown").unwrap();
    assert_eq!(foreign_unknown.next(Some(Foreign), true).id(), "unknown");
    assert_eq!(foreign_unknown.next(Some(Mcp), true), all);
}

#[test]
fn settings_merge_validates_canvas_sources_like_show() {
    let mut settings = HubSettings::default();
    assert_eq!(settings.canvas_sources, CanvasSources::ALL);
    assert!(!settings.merge(&json!({"canvasSources": "everything"})));
    assert!(!settings.merge(&json!({"canvasSources": 7})));
    assert!(!settings.merge(&json!({"canvasSources": "ALL"})));
    assert_eq!(settings.canvas_sources, CanvasSources::ALL);

    assert!(settings.merge(&json!({"canvasSources": "foreign+unknown"})));
    assert_eq!(settings.canvas_sources.id(), "foreign+unknown");
    assert!(!settings.merge(&json!({"canvasSources": "foreign+unknown"})));
    assert!(!settings.merge(&json!({"canvasSources": "bogus"})));
    assert_eq!(settings.canvas_sources.id(), "foreign+unknown");
    assert!(settings.merge(&json!({"canvasSources": "mcp"})));
    assert_eq!(settings.canvas_sources.id(), "mcp");
    assert!(settings.merge(&json!({"canvasSources": "all"})));
    assert_eq!(settings.canvas_sources, CanvasSources::ALL);
    let serialized = serde_json::to_value(&settings).expect("serialize settings");
    assert_eq!(serialized["canvasSources"], json!("all"));
}

#[test]
fn fixture_next_canvas_sources_matches_javascript() {
    let fixture = fixture();
    let entries = fixture["nextCanvasSources"]
        .as_array()
        .expect("nextCanvasSources array");
    assert_eq!(entries.len(), 56);
    for entry in entries {
        let current = CanvasSources::from_id(entry["current"].as_str().expect("current"))
            .expect("valid current");
        let source_name = entry["source"].as_str().expect("source");
        let source = match source_name {
            "all" => None,
            "mcp" => Some(ProcessSource::Mcp),
            "foreign" => Some(ProcessSource::Foreign),
            "unknown" => Some(ProcessSource::Unknown),
            other => panic!("unknown source in fixture: {other}"),
        };
        let add = entry["add"].as_bool().expect("add");
        let expected = entry["expected"].as_str().expect("expected");
        assert_eq!(
            current.next(source, add).id(),
            expected,
            "next({}, {source_name}, {add})",
            entry["current"]
        );
    }
}

#[test]
fn processes_messages_normalize_entries_like_javascript() {
    let now = 100.0;
    let message = json!({
        "type": "processes",
        "state": "loading",
        "processes": [
            {
                "id": "  session:claude:s1  ",
                "pid": null,
                "harness": "claude",
                "name": "Claude Code",
                "source": "mcp",
                "status": "idle",
                "description": "  Idle \t ·  connected\n to Hub  ",
                "lastSeenAt": 1700000000000_i64
            },
            {
                "id": "mcp:4200",
                "pid": 4200,
                "harness": "claude",
                "name": "Claude Code",
                "source": "mcp",
                "status": "working",
                "description": "Building the canvas UI"
            },
            {"id": "bad-pid:0", "pid": 0, "harness": "claude"},
            {"id": "bad-pid:negative", "pid": -3, "harness": "claude"},
            {"id": "bad-pid:float", "pid": 1.5, "harness": "claude"},
            {"id": "bad-pid:str", "pid": "12", "harness": "claude"},
            {"id": "bad-pid:missing", "harness": "claude"},
            {"id": "", "pid": 1, "harness": "claude"},
            {"id": "bad\nid", "pid": 9, "harness": "claude"},
            {"id": "x".repeat(201), "pid": 9, "harness": "claude"},
            null,
            "claude",
            [],
            {
                "id": "odd",
                "pid": 77,
                "harness": "  custom\tapp ",
                "name": "   ",
                "source": "hacked",
                "status": "sleeping",
                "description": ""
            }
        ]
    });
    match StreamMessage::from_value(&message, now).expect("processes message") {
        StreamMessage::Processes { state, processes } => {
            assert_eq!(state, ProcessState::Loading);
            assert_eq!(processes.len(), 3, "malformed entries are dropped");
            assert_eq!(
                processes[0],
                ProcessRecord {
                    id: "session:claude:s1".to_owned(),
                    pid: None,
                    harness: "claude".to_owned(),
                    name: "Claude Code".to_owned(),
                    source: ProcessSource::Mcp,
                    status: ProcessStatus::Idle,
                    description: "Idle · connected to Hub".to_owned(),
                    last_seen_at: Some(1_700_000_000_000.0),
                    chats: vec![],
                    calls: vec![],
                }
            );
            assert_eq!(processes[1].pid, Some(4200));
            assert_eq!(processes[1].status, ProcessStatus::Working);
            assert_eq!(processes[1].last_seen_at, None);
            assert_eq!(processes[2].harness, "custom app");
            assert_eq!(processes[2].name, "");
            assert_eq!(processes[2].source, ProcessSource::Unknown);
            assert_eq!(processes[2].status, ProcessStatus::Unknown);
            assert_eq!(processes[2].description, "");
        }
        other => panic!("expected processes, got {other:?}"),
    }

    // Duplicate ids keep their first position and the last entry's values, like a JS Map.
    let duplicates = json!({
        "type": "processes",
        "state": "ready",
        "processes": [
            {"id": "dup", "pid": 1, "harness": "claude", "source": "mcp", "status": "working", "description": "old"},
            {"id": "other", "pid": 2, "harness": "codex", "source": "foreign", "status": "idle"},
            {"id": "dup", "pid": 1, "harness": "claude", "source": "mcp", "status": "idle", "description": "new"}
        ]
    });
    match StreamMessage::from_value(&duplicates, now).expect("duplicate processes") {
        StreamMessage::Processes { state, processes } => {
            assert_eq!(state, ProcessState::Ready);
            let ids: Vec<&str> = processes.iter().map(|entry| entry.id.as_str()).collect();
            assert_eq!(ids, vec!["dup", "other"]);
            assert_eq!(processes[0].description, "new");
            assert_eq!(processes[0].status, ProcessStatus::Idle);
        }
        other => panic!("expected processes, got {other:?}"),
    }

    for state_text in ["empty", "unavailable"] {
        let message = json!({
            "type": "processes",
            "state": state_text,
            "processes": [{"id": "ignored", "pid": 1, "harness": "claude"}]
        });
        match StreamMessage::from_value(&message, now).expect("terminal processes state") {
            StreamMessage::Processes { state, processes } => {
                assert_eq!(state, ProcessState::parse(state_text).expect("known state"));
                assert!(processes.is_empty(), "{state_text} clears processes");
            }
            other => panic!("expected processes, got {other:?}"),
        }
    }

    for bad in [
        json!({"type": "processes"}),
        json!({"type": "processes", "state": "ready", "processes": "nope"}),
        json!({"type": "processes", "state": "ready"}),
        json!({"type": "processes", "state": "broken", "processes": []}),
        json!({"type": "processes", "state": 7, "processes": []}),
        json!({"type": "processes", "state": null, "processes": []}),
    ] {
        assert_eq!(
            StreamMessage::from_value(&bad, now),
            None,
            "malformed processes message: {bad}"
        );
    }

    // The list is capped at 100 unique instances; later new ids are ignored.
    let entries: Vec<Value> = (0..125)
        .map(|index| {
            json!({
                "id": format!("claude:{index}"),
                "pid": 1000 + index,
                "harness": "claude",
                "name": "Claude Code",
                "source": "mcp",
                "status": "working",
                "description": format!("Task {index}")
            })
        })
        .collect();
    let line = json!({"type": "processes", "state": "ready", "processes": entries});
    match StreamMessage::from_value(&line, now).expect("capped processes") {
        StreamMessage::Processes { processes, .. } => {
            assert_eq!(processes.len(), MAX_PROCESSES);
            assert_eq!(processes[0].id, "claude:0");
            assert_eq!(processes[MAX_PROCESSES - 1].id, "claude:99");
        }
        other => panic!("expected processes, got {other:?}"),
    }

    // Long text is collapsed and capped in UTF-16 units with an ellipsis.
    let long = "a".repeat(500);
    let message = json!({
        "type": "processes",
        "state": "ready",
        "processes": [{
            "id": "long",
            "pid": 1,
            "harness": "claude",
            "name": long,
            "source": "mcp",
            "status": "working",
            "description": long
        }]
    });
    match StreamMessage::from_value(&message, now).expect("long processes") {
        StreamMessage::Processes { processes, .. } => {
            assert_eq!(processes[0].name.chars().count(), 120);
            assert_eq!(processes[0].description.chars().count(), 400);
            assert!(processes[0].name.ends_with('…'));
            assert!(processes[0].description.ends_with('…'));
        }
        other => panic!("expected processes, got {other:?}"),
    }

    // parse_line follows the same path.
    match StreamMessage::parse_line(
        r#"{"type":"processes","state":"empty","processes":[]}"#,
        now,
    )
    .expect("parse processes line")
    {
        StreamMessage::Processes { state, processes } => {
            assert_eq!(state, ProcessState::Empty);
            assert!(processes.is_empty());
        }
        other => panic!("expected processes, got {other:?}"),
    }
}

#[test]
fn session_review_keeps_only_known_steps_and_states() {
    let review = |value: Value| match StreamMessage::from_value(
        &json!({"type": "session", "session": {"key": "k", "review": value}}),
        0.0,
    )
    .expect("session")
    {
        StreamMessage::Session(session) => session.review,
        other => panic!("expected session, got {other:?}"),
    };
    assert_eq!(
        review(json!({"audit": "done", "debloat": "skipped"})),
        Some(Review {
            audit: Some(ReviewState::Done),
            debloat: Some(ReviewState::Skipped),
        })
    );
    assert_eq!(
        review(json!({"audit": "later", "debloat": "missing", "tests": "done"})),
        Some(Review {
            audit: None,
            debloat: Some(ReviewState::Missing),
        })
    );
    for bad in [
        json!(null),
        json!("done"),
        json!(["done"]),
        json!({}),
        json!({"audit": "DONE"}),
        json!({"audit": ["done"]}),
        json!({"constructor": "done", "__proto__": "done", "toString": "done"}),
    ] {
        assert_eq!(review(bad.clone()), None, "{bad}");
    }
}
