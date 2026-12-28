use super::*;
use hub_protocol::{HubSettings, RoleOverride};
use serde_json::{Value, json};

fn settings_with(patch: Value) -> HubSettings {
    let mut settings = HubSettings::default();
    let _ = settings.merge(&patch);
    settings
}

fn lock_object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        other => panic!("expected object, got {other}"),
    }
}

fn models_fixture() -> Value {
    json!({
        "generatedAt": 1234,
        "workers": [
            {
                "agent": "deepseek",
                "model": "deepseek-v4",
                "provider": "alibaba",
                "efforts": ["high", "max"],
                "effortDefault": "high",
                "label": "DeepSeek V4"
            },
            {
                "agent": "qwen",
                "models": [
                    { "id": "qwen4", "label": "Qwen4" }
                ]
            }
        ],
        "auditors": [
            {
                "agent": "claude",
                "model": "opus-5.5",
                "efforts": ["xhigh"],
                "effortDefault": "xhigh",
                "label": "Opus 5.5"
            }
        ],
        "agents": [
            { "agent": "deepseek", "title": "DeepSeek Harness" },
            { "agent": "claude", "title": "Claude Code", "fallback": true, "note": "Your claude command is old." },
            { "agent": "gemini", "error": "timeout", "note": "" }
        ]
    })
}

fn pipeline_fixture() -> Value {
    json!({
        "activeRunId": "run_02",
        "runs": [
            {
                "id": "run_01",
                "folder": "C:/work/a",
                "stage": "implement",
                "status": "working",
                "patchCycle": 0,
                "locks": [
                    {
                        "workerId": "worker_01",
                        "paths": ["src/a.rs", "src/b.rs"],
                        "ttlRemainingMs": 45000
                    },
                    {
                        "worker": "worker_02",
                        "paths": "src/c.rs",
                        "expired": true
                    },
                    "src/d.rs"
                ],
                "billboard": {
                    "lockedCount": "1 / 4",
                    "slots": []
                }
            },
            {
                "id": "run_02",
                "folder": "C:/work/b",
                "stage": "billboard",
                "status": "working",
                "patchCycle": 1,
                "locks": {},
                "billboard": {
                    "unlocked": true,
                    "final_verdict": "Accept with notes",
                    "entries": [
                        {
                            "slot": "glm",
                            "status": "done",
                            "findings": 2,
                            "blocking": 0,
                            "verdict": "Looks good"
                        },
                        {
                            "key": "qwen",
                            "locked": true,
                            "findings": 1,
                            "blocking": 1
                        },
                        {
                            "name": "Opus (xhigh)",
                            "status": "locked",
                            "findings": 0,
                            "blocking": 0,
                            "final_verdict": "Defer"
                        },
                        {
                            "model": "NEON",
                            "status": "completed",
                            "findings": 3,
                            "blocking": 0
                        }
                    ]
                }
            }
        ]
    })
}

// ---------------------------------------------------------------------------
// Pure helpers

#[test]
fn model_catalog_normalizes_groups_dedupes_and_formats_labels() {
    let models = models_fixture();
    let catalog = parse_model_catalog(Some(&models));

    assert_eq!(catalog.workers.len(), 2);
    assert_eq!(catalog.workers[0].text, "DeepSeek V4");
    assert_eq!(catalog.workers[0].base.agent, "deepseek");
    assert_eq!(
        catalog.workers[0].base.model.as_deref(),
        Some("deepseek-v4")
    );
    assert_eq!(catalog.workers[0].efforts, vec!["high", "max"]);
    assert_eq!(catalog.workers[0].effort_default, "high");
    assert_eq!(catalog.workers[1].text, "Qwen4");
    assert_eq!(catalog.workers[1].base.agent, "qwen");
    assert_eq!(catalog.workers[1].base.model.as_deref(), Some("qwen4"));

    assert_eq!(catalog.worker_groups.len(), 2);
    assert_eq!(
        catalog.worker_groups[0].label,
        "DeepSeek Harness (deepseek)"
    );
    assert_eq!(catalog.worker_groups[0].option_indices, vec![0]);
    assert_eq!(catalog.worker_groups[1].label, "Qwen");
    assert_eq!(catalog.worker_groups[1].option_indices, vec![1]);

    assert_eq!(catalog.auditors.len(), 1);
    assert_eq!(catalog.auditors[0].text, "Opus 5.5");
    assert_eq!(catalog.auditors[0].effort_default, "xhigh");
    assert_eq!(catalog.auditor_groups.len(), 1);
    assert_eq!(catalog.auditor_groups[0].label, "Claude Code (claude)");

    let expected_override = RoleOverride::from_value(&json!({
        "agent": "deepseek",
        "model": "deepseek-v4",
        "provider": "alibaba",
        "effort": "high"
    }))
    .expect("valid override")
    .expect("some override");
    assert_eq!(
        override_base_key(&expected_override),
        catalog.workers[0].key
    );

    let raw = json!({
        "workers": [
            { "agent": "deepseek", "model": "m", "provider": "p" },
            { "agent": "deepseek", "model": "m", "provider": "p", "label": "duplicate" },
            { "agent": "deepseek", "alibaba": true, "model": "ignored", "label": "" },
            { "agent": "BAD", "model": "x" },
            { "agent": "deepseek", "provider": "p" }
        ]
    });
    let options = normalize_model_options(raw.get("workers"));
    assert_eq!(options.len(), 2);
    assert_eq!(options[0].text, "p/m");
    assert_eq!(options[1].text, "ignored (Alibaba)");
    assert_eq!(options[1].base.alibaba, Some(true));
    assert!(options[1].base.model.is_none());

    let empty = parse_model_catalog(None);
    assert!(empty.workers.is_empty());
    assert!(empty.auditors.is_empty());
    assert!(empty.worker_groups.is_empty());
}

#[test]
fn resolved_billboard_handles_objects_unlock_and_verdict() {
    let pipeline = pipeline_fixture();
    let run = &pipeline["runs"][1];
    let board = resolve_billboard(Some(run), &HubSettings::default());

    assert_eq!(
        board.expected,
        vec![
            "GLM-5.4".to_owned(),
            "Qwen4-Max".to_owned(),
            "Opus (xhigh)".to_owned(),
            "Neon (high)".to_owned()
        ]
    );
    assert_eq!(board.slots.len(), 4);
    assert_eq!(board.slots[0].name, "GLM-5.4");
    assert!(board.slots[0].locked);
    assert_eq!(board.slots[0].findings, 2);
    assert_eq!(board.slots[0].blocking, 0);
    assert_eq!(board.slots[0].verdict, "Looks good");
    assert_eq!(board.slots[1].findings, 1);
    assert_eq!(board.slots[1].blocking, 1);
    assert_eq!(board.slots[1].verdict, "");
    assert_eq!(board.slots[2].name, "Opus (xhigh)");
    assert_eq!(board.slots[2].verdict, "Defer");
    assert_eq!(board.slots[3].name, "Neon (high)");
    assert_eq!(board.slots[3].findings, 3);
    assert!(board.slots[3].locked);

    assert_eq!(board.locked_count, 4);
    assert!(board.unlocked);
    assert_eq!(board.findings, 6);
    assert_eq!(board.blocking, 1);
    assert_eq!(board.verdict, "Accept with notes");

    // An explicit false keeps the board sealed even when all four slots are locked.
    let sealed = resolve_billboard(
        Some(&json!({
            "billboard": { "lockedCount": "4 / 4", "unlocked": false, "slots": [] },
            "billboardUnlocked": true
        })),
        &HubSettings::default(),
    );
    assert!(!sealed.unlocked);
    assert_eq!(sealed.locked_count, 4);

    let count_clamped = resolve_billboard(
        Some(&json!({ "billboard": { "lockedCount": 99, "slots": [] } })),
        &HubSettings::default(),
    );
    assert_eq!(count_clamped.locked_count, 4);

    let locked_flag = resolve_billboard(
        Some(&json!({ "billboard": { "locked": true, "slots": [] } })),
        &HubSettings::default(),
    );
    assert_eq!(locked_flag.locked_count, 4);
    assert!(locked_flag.unlocked);

    // An explicit empty verdict stops the fallback chain.
    let empty_verdict = resolve_billboard(
        Some(&json!({
            "billboard": { "lockedCount": 4, "final_verdict": "", "verdict": "fallback" },
            "verdict": "run fallback"
        })),
        &HubSettings::default(),
    );
    assert_eq!(empty_verdict.verdict, "");

    // Board totals of zero fall through to the sum of the slot totals.
    let summed = resolve_billboard(
        Some(&json!({
            "billboard": {
                "lockedCount": 4,
                "findingsCount": 0,
                "blockingCount": 0,
                "slots": [
                    { "key": "glm", "status": "done", "findings": 2, "blocking": 1 },
                    { "key": "qwen", "status": "done", "findings": 3, "blocking": 0 }
                ]
            }
        })),
        &HubSettings::default(),
    );
    assert_eq!(summed.findings, 5);
    assert_eq!(summed.blocking, 1);
}

#[test]
fn resolved_billboard_handles_legacy_arrays_and_positional_slots() {
    let board = resolve_billboard(
        Some(&json!({
            "billboard": ["locked", "done", "ready", "pending"],
            "billboardUnlocked": true
        })),
        &HubSettings::default(),
    );
    assert_eq!(board.slots.len(), 4);
    assert_eq!(board.slots[0].name, "GLM-5.4");
    assert!(board.slots[0].locked);
    assert_eq!(board.slots[1].name, "Qwen4-Max");
    assert!(board.slots[1].locked);
    // OPUS is position 3 in billboardSlots, while the board order is glm, qwen, opus, neon.
    assert_eq!(board.slots[2].name, "Opus (xhigh)");
    assert!(!board.slots[2].locked);
    assert_eq!(board.slots[3].name, "Neon (high)");
    assert!(board.slots[3].locked);
    assert_eq!(board.locked_count, 3);
    assert!(board.unlocked);

    let aliased = resolve_billboard(
        Some(&json!({
            "billboard": [
                { "key": "neon", "status": "done", "findings": 3 },
                { "name": "Qwen4-Max", "status": "locked", "findings": 1 },
                { "slot": "glm", "status": "done", "findings": 2 },
                { "slot": "opus", "locked": true, "blocking": 1 }
            ]
        })),
        &HubSettings::default(),
    );
    assert_eq!(aliased.slots[0].findings, 2);
    assert_eq!(aliased.slots[1].findings, 1);
    assert_eq!(aliased.slots[2].blocking, 1);
    assert_eq!(aliased.slots[3].findings, 3);
    assert_eq!(aliased.locked_count, 4);

    let settings = settings_with(json!({
        "presetBillboardGlm": {
            "agent": "glm",
            "model": "glm-5.4",
            "effort": "high"
        }
    }));
    let custom = resolve_billboard(
        Some(&json!({
            "billboard": { "slots": [{ "key": "glm", "status": "done" }] }
        })),
        &settings,
    );
    assert_eq!(custom.expected[0], "glm-5.4 (high)");
    assert_eq!(custom.slots[0].name, "glm-5.4 (high)");
    assert!(custom.slots[0].locked);
}

#[test]
fn lock_ttls_and_formats_match_the_page() {
    assert_eq!(format_lock_ttl(None), (false, "—".to_owned()));
    assert_eq!(format_lock_ttl(Some(f64::NAN)), (false, "—".to_owned()));
    assert_eq!(
        format_lock_ttl(Some(f64::INFINITY)),
        (false, "—".to_owned())
    );
    assert_eq!(format_lock_ttl(Some(0.0)), (true, "Expired".to_owned()));
    assert_eq!(format_lock_ttl(Some(-5.0)), (true, "Expired".to_owned()));
    assert_eq!(format_lock_ttl(Some(1.0)), (false, "1s left".to_owned()));
    assert_eq!(
        format_lock_ttl(Some(59_001.0)),
        (false, "1m 00s left".to_owned())
    );
    assert_eq!(
        format_lock_ttl(Some(60_000.0)),
        (false, "1m 00s left".to_owned())
    );
    assert_eq!(
        format_lock_ttl(Some(61_000.0)),
        (false, "1m 01s left".to_owned())
    );

    let now = 1_700_000_000_000.0;
    let seconds = describe_lock_ttl(&lock_object(json!({ "expiresAt": 1_700_000_045 })), now);
    assert!(!seconds.expired);
    assert_eq!(seconds.text, "45s left");

    let millis = describe_lock_ttl(
        &lock_object(json!({ "expiresAt": 1_700_000_045_000_u64 })),
        now,
    );
    assert_eq!(millis.text, "45s left");

    let remaining_ms = describe_lock_ttl(&lock_object(json!({ "ttlRemainingMs": 45_000 })), now);
    assert_eq!(remaining_ms.text, "45s left");

    let remaining_sec = describe_lock_ttl(&lock_object(json!({ "ttlRemainingSec": 90 })), now);
    assert_eq!(remaining_sec.text, "1m 30s left");

    let remaining_ttl = describe_lock_ttl(&lock_object(json!({ "ttlMs": 500 })), now);
    assert_eq!(remaining_ttl.text, "1s left");

    let explicit = describe_lock_ttl(
        &lock_object(json!({ "expired": true, "ttlRemainingMs": 5000 })),
        now,
    );
    assert!(explicit.expired);
    assert_eq!(explicit.text, "Expired");

    let invalid_expires_falls_back = describe_lock_ttl(
        &lock_object(json!({ "expiresAt": "soon", "ttlRemainingMs": 9000 })),
        now,
    );
    assert_eq!(invalid_expires_falls_back.text, "9s left");

    let non_numeric = describe_lock_ttl(&lock_object(json!({ "ttlRemainingSec": "45" })), now);
    assert_eq!(non_numeric.text, "—");
}

#[test]
fn normalize_locks_reads_arrays_objects_and_paths() {
    let raw = json!({
        "locks": [
            {
                "workerId": "w1",
                "paths": ["a", " ", "b"],
                "ttlRemainingMs": 5000
            },
            "path/only",
            {
                "worker": "w2",
                "paths": "single",
                "ttlSec": 90
            },
            {
                "worker": "w3",
                "dirs": ["x"],
                "expired": true
            }
        ]
    });
    let locks = normalize_locks(raw.get("locks"), 1000.0);
    assert_eq!(locks.len(), 4);
    assert_eq!(locks[0].worker, "w1");
    assert_eq!(locks[0].paths, vec!["a", "b"]);
    assert_eq!(locks[0].ttl.text, "5s left");
    assert_eq!(locks[1].worker, "Unknown");
    assert_eq!(locks[1].paths, vec!["path/only"]);
    assert_eq!(locks[1].ttl.text, "—");
    assert_eq!(locks[2].worker, "w2");
    assert_eq!(locks[2].paths, vec!["single"]);
    assert_eq!(locks[2].ttl.text, "1m 30s left");
    assert_eq!(locks[3].worker, "w3");
    assert_eq!(locks[3].paths, vec!["x"]);
    assert!(locks[3].ttl.expired);

    let nested = normalize_locks(
        Some(&json!({
            "locks": {
                "worker_a": { "paths": ["a"] },
                "worker_b": { "path": "b" }
            }
        })),
        1000.0,
    );
    assert_eq!(nested.len(), 2);
    assert!(nested.iter().any(|lock| lock.worker == "worker_a"));
    assert!(nested.iter().any(|lock| lock.worker == "worker_b"));

    let root_map = normalize_locks(Some(&json!({ "worker_c": { "dir": "c" } })), 1000.0);
    assert_eq!(root_map.len(), 1);
    assert_eq!(root_map[0].worker, "worker_c");
    assert_eq!(root_map[0].paths, vec!["c"]);

    assert!(normalize_locks(None, 1000.0).is_empty());
}

#[test]
fn counts_and_verdicts_match_javascript_coercion() {
    assert_eq!(to_count(&json!(["a", "b"])), 2);
    assert_eq!(to_count(&json!(3.9)), 3);
    assert_eq!(to_count(&json!(-2)), 0);
    assert_eq!(to_count(&json!("2.9")), 2);
    assert_eq!(to_count(&json!("nope")), 1);
    assert_eq!(to_count(&json!("")), 0);
    assert_eq!(to_count(&json!("  ")), 0);
    assert_eq!(to_count(&json!(true)), 0);
    assert_eq!(to_count(&json!(null)), 0);

    assert_eq!(summarize_verdict(Some(&json!("  ok  "))), "ok");
    assert_eq!(
        summarize_verdict(Some(&json!({ "summary": "  good  " }))),
        "good"
    );
    assert_eq!(
        summarize_verdict(Some(&json!({ "reason": "because" }))),
        "because"
    );
    assert_eq!(summarize_verdict(Some(&json!({ "x": 1 }))), "{\"x\":1}");
    assert_eq!(summarize_verdict(Some(&json!(true))), "true");
    assert_eq!(summarize_verdict(Some(&json!(3))), "3");
    assert_eq!(summarize_verdict(Some(&json!([1, 2]))), "");
    assert_eq!(summarize_verdict(None), "");
}

// ---------------------------------------------------------------------------
// Headless UI

// ---------------------------------------------------------------------------
// Preset templates
