use super::*;
use eframe::egui;
use hub_protocol::{HubSettings, RoleKey, RoleOverride, StageState};
use serde_json::{Value, json};
use std::time::Duration;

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

struct Fixture<'a> {
    ctx: egui::Context,
    page: Page,
    settings: &'a HubSettings,
    models: Option<&'a Value>,
    pipeline: Option<&'a Value>,
    loading_models: bool,
    loading_pipeline: bool,
    models_error: Option<&'a str>,
    error: Option<&'a str>,
    width: f32,
    height: f32,
    time: f64,
}

impl<'a> Fixture<'a> {
    fn new(
        settings: &'a HubSettings,
        models: Option<&'a Value>,
        pipeline: Option<&'a Value>,
    ) -> Self {
        let ctx = egui::Context::default();
        ctx.set_theme(egui::ThemePreference::Light);
        Self {
            ctx,
            page: Page::default(),
            settings,
            models,
            pipeline,
            loading_models: false,
            loading_pipeline: false,
            models_error: None,
            error: None,
            width: 1200.0,
            height: 3200.0,
            time: 0.0,
        }
    }

    fn frame(&mut self, events: Vec<egui::Event>) -> (Action, Vec<(String, egui::Pos2)>, Duration) {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(self.width, self.height),
            )),
            time: Some(self.time),
            predicted_dt: 0.1,
            events,
            ..Default::default()
        };
        let mut action = Action::default();
        let page = &mut self.page;
        let settings = self.settings;
        let models = self.models;
        let pipeline = self.pipeline;
        let loading_models = self.loading_models;
        let loading_pipeline = self.loading_pipeline;
        let models_error = self.models_error;
        let error = self.error;
        let output = self.ctx.run_ui(input, |ui| {
            action = page.show(
                ui,
                &crate::theme::LIGHT,
                settings,
                models,
                pipeline,
                loading_models,
                loading_pipeline,
                models_error,
                error,
            );
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        let delay = output
            .viewport_output
            .get(&egui::ViewportId::ROOT)
            .map(|viewport| viewport.repaint_delay)
            .unwrap_or(Duration::ZERO);
        output.drop_without_applying_deltas();
        self.time += 0.1;
        (action, positions, delay)
    }

    fn render(&mut self) -> (Action, Vec<String>) {
        let (action, positions, _) = self.frame(Vec::new());
        (
            action,
            positions.into_iter().map(|(text, _)| text).collect(),
        )
    }

    fn click_text(&mut self, needle: &str) -> Action {
        self.click_matching(|text| text.contains(needle), needle)
    }

    fn click_exact(&mut self, exact: &str) -> Action {
        self.click_matching(|text| text == exact, exact)
    }

    fn click_matching(&mut self, predicate: impl Fn(&str) -> bool, label: &str) -> Action {
        let (_, positions, _) = self.frame(Vec::new());
        let pos = positions
            .iter()
            .find(|(text, _)| predicate(text))
            .map(|(_, pos)| *pos)
            .unwrap_or_else(|| {
                panic!(
                    "missing text {label:?}; rendered: {:?}",
                    positions
                        .iter()
                        .map(|(text, _)| text.as_str())
                        .collect::<Vec<_>>()
                )
            });
        let _ = self.frame(vec![egui::Event::PointerMoved(pos)]);
        let _ = self.frame(vec![pointer_button(pos, true)]);
        let (action, _, _) = self.frame(vec![pointer_button(pos, false)]);
        action
    }
}

struct OwnedFixture {
    ctx: egui::Context,
    page: Page,
    settings: HubSettings,
    models: Option<Value>,
    pipeline: Option<Value>,
    loading_models: bool,
    loading_pipeline: bool,
    models_error: Option<String>,
    error: Option<String>,
    width: f32,
    height: f32,
    time: f64,
}

impl OwnedFixture {
    fn new(settings: HubSettings, models: Option<Value>, pipeline: Option<Value>) -> Self {
        let ctx = egui::Context::default();
        ctx.set_theme(egui::ThemePreference::Light);
        Self {
            ctx,
            page: Page::default(),
            settings,
            models,
            pipeline,
            loading_models: false,
            loading_pipeline: false,
            models_error: None,
            error: None,
            width: 1200.0,
            height: 6000.0,
            time: 0.0,
        }
    }

    fn frame(&mut self, events: Vec<egui::Event>) -> (Action, Vec<(String, egui::Pos2)>, Duration) {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(self.width, self.height),
            )),
            time: Some(self.time),
            predicted_dt: 0.1,
            events,
            ..Default::default()
        };
        let mut action = Action::default();
        let page = &mut self.page;
        let settings = &self.settings;
        let models = self.models.as_ref();
        let pipeline = self.pipeline.as_ref();
        let loading_models = self.loading_models;
        let loading_pipeline = self.loading_pipeline;
        let models_error = self.models_error.as_deref();
        let error = self.error.as_deref();
        let output = self.ctx.run_ui(input, |ui| {
            action = page.show(
                ui,
                &crate::theme::LIGHT,
                settings,
                models,
                pipeline,
                loading_models,
                loading_pipeline,
                models_error,
                error,
            );
        });
        let mut positions = Vec::new();
        for clipped in &output.shapes {
            collect_text_positions(&clipped.shape, &mut positions);
        }
        let delay = output
            .viewport_output
            .get(&egui::ViewportId::ROOT)
            .map(|viewport| viewport.repaint_delay)
            .unwrap_or(Duration::ZERO);
        output.drop_without_applying_deltas();
        self.time += 0.1;
        (action, positions, delay)
    }

    fn render(&mut self) -> (Action, Vec<String>) {
        let (action, positions, _) = self.frame(Vec::new());
        (
            action,
            positions.into_iter().map(|(text, _)| text).collect(),
        )
    }

    fn click_exact(&mut self, exact: &str) -> Action {
        self.click_exact_nth(exact, 0)
    }

    fn click_exact_nth(&mut self, exact: &str, nth: usize) -> Action {
        self.click_matching(|text| text == exact, exact, nth)
    }

    fn click_text(&mut self, needle: &str) -> Action {
        self.click_matching(|text| text.contains(needle), needle, 0)
    }

    fn click_matching(
        &mut self,
        predicate: impl Fn(&str) -> bool,
        label: &str,
        nth: usize,
    ) -> Action {
        let (_, positions, _) = self.frame(Vec::new());
        let pos = positions
            .iter()
            .filter(|(text, _)| predicate(text))
            .nth(nth)
            .map(|(_, pos)| *pos)
            .unwrap_or_else(|| {
                panic!(
                    "missing text {label:?} at match {nth}; rendered: {:?}",
                    positions
                        .iter()
                        .map(|(text, _)| text.as_str())
                        .collect::<Vec<_>>()
                )
            });
        let _ = self.frame(vec![egui::Event::PointerMoved(pos)]);
        let _ = self.frame(vec![pointer_button(pos, true)]);
        let (action, _, _) = self.frame(vec![pointer_button(pos, false)]);
        action
    }

    fn apply_patch(&mut self, patch: Value) {
        assert!(
            self.settings.merge(&patch),
            "patch should change settings: {patch}"
        );
    }
}

fn pointer_button(pos: egui::Pos2, pressed: bool) -> egui::Event {
    egui::Event::PointerButton {
        pos,
        button: egui::PointerButton::Primary,
        pressed,
        modifiers: egui::Modifiers::NONE,
    }
}

fn collect_text_positions(shape: &egui::Shape, out: &mut Vec<(String, egui::Pos2)>) {
    match shape {
        egui::Shape::Text(text) => {
            out.push((
                text.galley.text().to_owned(),
                text.pos + text.galley.rect.center().to_vec2(),
            ));
        }
        egui::Shape::Vec(shapes) => {
            for shape in shapes {
                collect_text_positions(shape, out);
            }
        }
        _ => {}
    }
}

fn assert_has(texts: &[String], needle: &str) {
    assert!(
        texts.iter().any(|text| text.contains(needle)),
        "expected {needle:?} in rendered texts: {texts:?}"
    );
}

fn assert_lacks(texts: &[String], needle: &str) {
    assert!(
        !texts.iter().any(|text| text.contains(needle)),
        "did not expect {needle:?} in rendered texts: {texts:?}"
    );
}

// ---------------------------------------------------------------------------
// Pure helpers

#[test]
fn column_helpers_follow_the_page_breakpoints() {
    assert_eq!(preset_card_columns(1200.0), 4);
    assert_eq!(preset_card_columns(700.0), 3);
    assert_eq!(preset_card_columns(621.0), 2);
    assert_eq!(preset_card_columns(620.0), 1);
    assert_eq!(preset_card_columns(f32::NAN), 1);

    assert_eq!(billboard_columns(900.0), 4);
    assert_eq!(billboard_columns(760.0), 4);
    assert_eq!(billboard_columns(759.0), 2);
    assert_eq!(billboard_columns(460.0), 2);
    assert_eq!(billboard_columns(459.0), 1);
    assert_eq!(billboard_columns(f32::NAN), 1);

    assert_eq!(guardrail_columns(980.0), 4);
    assert_eq!(guardrail_columns(500.0), 2);
    assert_eq!(guardrail_columns(200.0), 1);
    assert_eq!(guardrail_columns(f32::NAN), 1);
}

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
    assert_eq!(seconds.expires_at, Some(1_700_000_045_000.0));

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
    assert_eq!(explicit.expires_at, None);

    let invalid_expires_falls_back = describe_lock_ttl(
        &lock_object(json!({ "expiresAt": "soon", "ttlRemainingMs": 9000 })),
        now,
    );
    assert_eq!(invalid_expires_falls_back.text, "9s left");

    let non_numeric = describe_lock_ttl(&lock_object(json!({ "ttlRemainingSec": "45" })), now);
    assert_eq!(non_numeric.text, "—");
    assert_eq!(non_numeric.expires_at, None);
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

#[test]
fn pipeline_runs_choose_active_or_selected_and_show_stage_states() {
    let pipeline = pipeline_fixture();
    let runs = collect_pipeline_runs(Some(&pipeline));
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[0].key, "C:/work/a:run_01");
    assert_eq!(runs[1].key, "C:/work/b:run_02");
    assert_eq!(choose_run_index(&runs, None, Some("run_02")), Some(1));
    assert_eq!(
        choose_run_index(&runs, None, Some("C:/work/a:run_01")),
        Some(0)
    );
    assert_eq!(
        choose_run_index(&runs, Some("C:/work/a:run_01"), Some("run_02")),
        Some(0)
    );
    assert_eq!(
        choose_run_index(&runs, Some("stale"), Some("nope")),
        Some(0)
    );
    assert_eq!(choose_run_index(&[], None, None), None);
    assert!(pipeline_show_folders(&runs));

    let array_pipeline = json!([{ "id": "r1" }, { "id": "" }, 5]);
    let array_runs = collect_pipeline_runs(Some(&array_pipeline));
    assert_eq!(array_runs.len(), 1);
    assert_eq!(array_runs[0].id, "r1");

    assert_eq!(
        resolve_run_stages(&json!({
            "stage": null,
            "currentStage": "compile",
            "status": "working"
        })),
        [
            StageState::Done,
            StageState::Done,
            StageState::Active,
            StageState::Pending,
            StageState::Pending,
            StageState::Pending,
            StageState::Pending
        ]
    );
    assert_eq!(
        resolve_run_stages(&json!({ "stage": "debloat", "status": "active" })),
        [
            StageState::Done,
            StageState::Done,
            StageState::Done,
            StageState::Done,
            StageState::Done,
            StageState::Active,
            StageState::Pending
        ]
    );
    assert_eq!(
        resolve_run_stages(&json!({ "stage": "reconcile", "status": "escalated" })),
        [
            StageState::Done,
            StageState::Done,
            StageState::Done,
            StageState::Done,
            StageState::Failed,
            StageState::Pending,
            StageState::Pending
        ]
    );
    assert_eq!(
        resolve_run_stages(&json!({ "stage": "done" })),
        [StageState::Done; 7]
    );
    let names = operation_preset(PresetId::High).stages;
    let shown = |run: Value| shown_run_stages(&run, &names);
    let (old_stages, old_states) = shown(json!({ "stage": "done", "debloat": null }));
    assert!(!old_stages.contains(&"Debloat"));
    assert_eq!((old_stages.len(), old_states.len()), (6, 6));
    for run in [
        json!({ "stage": "done", "debloat": "done" }),
        json!({ "stage": "done" }),
    ] {
        assert_eq!(shown(run).0, names);
    }
    assert_eq!(
        resolve_run_stages(&json!({ "status": "working" })),
        [
            StageState::Active,
            StageState::Pending,
            StageState::Pending,
            StageState::Pending,
            StageState::Pending,
            StageState::Pending,
            StageState::Pending
        ]
    );
}

#[test]
fn run_cycle_badges_handle_cycles_and_escalation() {
    assert_eq!(
        run_patch_cycle(&json!({ "patchCycle": 2, "cycle": 1 }), 2),
        (2, false)
    );
    assert_eq!(run_patch_cycle(&json!({ "patchCycle": 3 }), 2), (3, true));
    assert_eq!(
        run_patch_cycle(&json!({ "patchCycle": null, "cycle": 1 }), 2),
        (1, false)
    );
    assert_eq!(
        run_patch_cycle(&json!({ "patchCycle": "3" }), 2),
        (0, false)
    );
    assert_eq!(run_patch_cycle(&json!({ "escalated": true }), 2), (0, true));
    assert_eq!(
        run_patch_cycle(&json!({ "patchCycle": 2.9 }), 2),
        (2, false)
    );
    assert_eq!(run_patch_cycle(&json!({ "patchCycle": -1 }), 2), (0, false));
}

// ---------------------------------------------------------------------------
// Headless UI

#[test]
fn headless_default_page_shows_cards_roles_roster_and_pipeline_explainer() {
    let settings = HubSettings::default();
    let mut fixture = Fixture::new(&settings, None, None);
    let (action, texts) = fixture.render();
    assert_eq!(action, Action::default());

    assert_has(&texts, "None (Unset)");
    assert_has(&texts, "Low");
    assert_has(&texts, "Medium");
    assert_has(&texts, "High");
    assert_has(
        &texts,
        "No default preset. Pick an operation scale per task, or choose one below.",
    );
    assert_has(&texts, "PRESET ROLE MODELS");
    assert_has(&texts, "Refresh models");
    assert_has(&texts, "Models have not been discovered yet.");
    assert_has(&texts, "Preferred Worker (Implementor)");
    assert_has(&texts, "Preferred Reader");
    assert_has(&texts, "Preferred Auditor");
    assert_has(&texts, "Preset & High Pipeline Roles");
    assert_lacks(&texts, "Billboard Slot 1 (GLM)");
    assert_lacks(&texts, "Default: GLM-5.4");
    assert_lacks(&texts, "Reset all");

    assert_has(&texts, "PRESET ROSTER — HIGH PREVIEW");
    assert_has(
        &texts,
        "No preset is active. The High roster is shown for reference.",
    );
    assert_has(
        &texts,
        "Single-branch multi-model DevOps pipeline with up to 6 DeepSeek workers as needed, a blind billboard, an Opus judge, and a debloat step before push.",
    );
    assert_has(&texts, "Up to 2 workers as needed");
    assert_has(&texts, "Up to 6 workers as needed");
    assert_has(&texts, "Orchestrator");
    assert_has(&texts, "Blind Billboard");

    assert_has(&texts, "HIGH PIPELINE & BLIND BILLBOARD BOARD");
    assert_has(&texts, "Refresh");
    assert_has(
        &texts,
        "No pipeline runs yet. High runs use one branch and a temporary workspace under temporary/run_01/ with up to 6 workers as needed, a blind billboard and an Opus judge.",
    );
    assert_has(&texts, "temporary/run_01/ Workspace Layout");
    assert_has(&texts, "final_verdict.md");
    assert_has(&texts, "Baked-in MCP Guardrails");
    assert_has(&texts, "Stale-lock timeout");
    assert_has(&texts, "Diff over prose");
    assert_has(&texts, "Enforced blindness");
    assert_has(&texts, "Evidence-gated + 2-cycle cap");
}

#[test]
fn headless_high_preset_opens_extended_roles_and_shows_all_twelve() {
    let settings = settings_with(json!({
        "preset": "high",
        "presetWorker": {
            "agent": "deepseek",
            "model": "deepseek-v4",
            "provider": "alibaba",
            "effort": "high"
        },
        "presetArchitect": {
            "agent": "claude",
            "model": "opus-5.5",
            "effort": "xhigh"
        }
    }));
    let models = models_fixture();
    let mut fixture = Fixture::new(&settings, Some(&models), None);
    fixture.height = 5000.0;
    let (_, texts) = fixture.render();

    for label in [
        "Preferred Worker (Implementor)",
        "Preferred Reader",
        "Preferred Auditor",
        "Architect (Planner)",
        "Orchestrator",
        "Compiler / Gate",
        "Test Writer",
        "Debloater",
        "Billboard Slot 1 (GLM)",
        "Billboard Slot 2 (Qwen)",
        "Billboard Slot 3 (Opus)",
        "Billboard Slot 4 (Neon)",
    ] {
        assert_has(&texts, label);
    }
    assert_has(&texts, "SPECIALIST ROLES (TEST WRITER & DEBLOATER)");
    assert_has(
        &texts,
        "Writes focused regression tests and coverage for auditor findings or requested scope.",
    );
    assert_has(
        &texts,
        "Simplifies dead code, duplication, and redundant branches while preserving behavior. Runs read-only unless the caller grants edits.",
    );
    assert_has(
        &texts,
        "Preset default (alibaba/deepseek-v4 (high) · inherits worker)",
    );
    assert_has(
        &texts,
        "Preset default (DeepSeek Alibaba · low (read-only))",
    );
    assert_has(&texts, "BLIND BILLBOARD SLOTS (HIGH PRESET)");
    assert_has(&texts, "Default: GLM-5.4");
    assert_has(&texts, "Default: Qwen4-Max");
    assert_has(&texts, "Default: Opus (xhigh)");
    assert_has(&texts, "Default: Neon (high)");
    assert_has(&texts, "1 customized");
    assert_has(&texts, "Reset all");
    assert_has(&texts, "SELECTED PRESET ROSTER — HIGH");
    assert_has(
        &texts,
        "Discovered 2 worker models, 1 auditor model via list_models",
    );
    assert_has(
        &texts,
        "Partial discovery: claude (fallback), gemini (failed).",
    );
    assert_has(&texts, "Your claude command is old.");
    assert_has(&texts, "DeepSeek V4");
    assert_has(&texts, "alibaba/deepseek-v4 (high)");
    assert_has(&texts, "opus-5.5 (xhigh)");
}

#[test]
fn collapsible_extended_roles_toggle_persists() {
    let settings = HubSettings::default();
    let mut fixture = Fixture::new(&settings, None, None);
    let (_, texts) = fixture.render();
    assert_lacks(&texts, "Billboard Slot 1 (GLM)");

    let _ = fixture.click_text("Preset & High Pipeline Roles");
    let (_, texts) = fixture.render();
    assert_has(&texts, "Test Writer");
    assert_has(&texts, "Debloater");
    assert_has(&texts, "SPECIALIST ROLES (TEST WRITER & DEBLOATER)");
    assert_has(&texts, "Billboard Slot 1 (GLM)");
    assert_has(&texts, "Default: GLM-5.4");
    assert_has(&texts, "BLIND BILLBOARD SLOTS (HIGH PRESET)");
    assert_has(&texts, "Architect (Planner)");

    let _ = fixture.click_text("Preset & High Pipeline Roles");
    let (_, texts) = fixture.render();
    assert_lacks(&texts, "Billboard Slot 1 (GLM)");
}

#[test]
fn clicking_preset_cards_emits_preset_patches() {
    let settings = HubSettings::default();
    let mut fixture = Fixture::new(&settings, None, None);
    let action = fixture.click_text("Low");
    assert_eq!(action.patch, Some(json!({ "preset": "low" })));

    let mut fixture = Fixture::new(&settings, None, None);
    let action = fixture.click_exact("None (Unset)");
    assert_eq!(action.patch, Some(json!({ "preset": null })));
}

#[test]
fn refresh_buttons_set_their_flags() {
    let settings = HubSettings::default();
    let mut fixture = Fixture::new(&settings, None, None);
    let action = fixture.click_exact("Refresh models");
    assert!(action.refresh_models);
    assert!(!action.refresh_pipeline);
    assert!(action.patch.is_none());

    let mut fixture = Fixture::new(&settings, None, None);
    let action = fixture.click_exact("Refresh");
    assert!(action.refresh_pipeline);
    assert!(!action.refresh_models);
    assert!(action.patch.is_none());
}

#[test]
fn reset_all_and_per_role_reset_emit_null_patches() {
    let settings = settings_with(json!({
        "presetWorker": { "agent": "deepseek", "model": "deepseek-v4" },
        "presetReader": { "agent": "gemini", "model": "gemini-pro" }
    }));
    let mut fixture = Fixture::new(&settings, None, None);
    let action = fixture.click_exact("Reset all");
    let patch = action.patch.expect("reset all patch");
    let object = patch.as_object().expect("object patch");
    assert_eq!(object.len(), 12);
    for key in RoleKey::ALL {
        assert_eq!(object.get(key.setting_name()), Some(&Value::Null));
    }

    let single = settings_with(json!({
        "presetWorker": { "agent": "deepseek", "model": "deepseek-v4" }
    }));
    let mut fixture = Fixture::new(&single, None, None);
    let action = fixture.click_exact("Reset");
    assert_eq!(action.patch, Some(json!({ "presetWorker": null })));
}

#[test]
fn choosing_a_model_saves_a_normalized_override() {
    let settings = HubSettings::default();
    let models = models_fixture();
    let mut fixture = Fixture::new(&settings, Some(&models), None);
    fixture.height = 4500.0;

    let _ = fixture.click_text("Preset default (DeepSeek Alibaba · high)");
    let action = fixture.click_text("DeepSeek V4");
    assert_eq!(
        action.patch,
        Some(json!({
            "presetWorker": {
                "agent": "deepseek",
                "model": "deepseek-v4",
                "provider": "alibaba"
            }
        }))
    );
}

#[test]
fn changing_effort_keeps_the_override_and_reset_clears_it() {
    let settings = settings_with(json!({
        "preset": "low",
        "presetWorker": {
            "agent": "deepseek",
            "model": "deepseek-v4",
            "provider": "alibaba",
            "effort": "high"
        }
    }));
    let models = models_fixture();

    let mut fixture = Fixture::new(&settings, Some(&models), None);
    let _ = fixture.click_exact("high");
    let action = fixture.click_exact("max");
    assert_eq!(
        action.patch,
        Some(json!({
            "presetWorker": {
                "agent": "deepseek",
                "model": "deepseek-v4",
                "provider": "alibaba",
                "effort": "max"
            }
        }))
    );

    let mut fixture = Fixture::new(&settings, Some(&models), None);
    let _ = fixture.click_exact("high");
    let action = fixture.click_text("Default effort (high)");
    assert_eq!(
        action.patch,
        Some(json!({
            "presetWorker": {
                "agent": "deepseek",
                "model": "deepseek-v4",
                "provider": "alibaba"
            }
        }))
    );

    let mut fixture = Fixture::new(&settings, Some(&models), None);
    let action = fixture.click_exact("Reset");
    assert_eq!(action.patch, Some(json!({ "presetWorker": null })));
}

#[test]
fn loading_and_error_states_are_visible() {
    let settings = HubSettings::default();
    let mut fixture = Fixture::new(&settings, None, None);
    fixture.loading_models = true;
    fixture.loading_pipeline = true;
    let (_, texts) = fixture.render();
    assert_has(&texts, "Loading models via list_models…");
    assert_has(&texts, "Loading…");
    assert_has(&texts, "Refreshing…");

    let error_models = json!({
        "error": "timeout",
        "generatedAt": null,
        "workers": [],
        "auditors": [],
        "agents": [{ "agent": "gemini", "error": "boom" }]
    });
    let mut fixture = Fixture::new(&settings, Some(&error_models), None);
    let (_, texts) = fixture.render();
    assert_has(&texts, "Could not discover models: timeout");
    assert_has(&texts, "Partial discovery: gemini (failed).");
    assert_lacks(&texts, "Models have not been discovered yet.");
}

#[test]
fn models_request_failure_and_page_save_errors_are_visible() {
    let settings = HubSettings::default();
    let mut fixture = Fixture::new(&settings, None, None);
    fixture.models_error = Some("Could not reach Harness Hub.");
    fixture.error = Some("Could not save setting.");
    let (_, texts) = fixture.render();
    assert_has(
        &texts,
        "Could not discover models: Could not reach Harness Hub.",
    );
    assert_has(&texts, "Could not save setting.");
    assert_lacks(&texts, "Models have not been discovered yet.");
}

#[test]
fn headless_pipeline_shows_unlocked_board_and_switches_runs() {
    let settings = HubSettings::default();
    let pipeline = pipeline_fixture();
    let mut fixture = Fixture::new(&settings, None, Some(&pipeline));
    fixture.height = 4200.0;
    let (_, texts) = fixture.render();

    assert_has(&texts, "run_01");
    assert_has(&texts, "C:/work/a");
    assert_has(&texts, "run_02");
    assert_has(&texts, "C:/work/b");
    assert_has(&texts, "Cycle 1 / 2");
    for stage in [
        "Plan & Lock",
        "Workers (up to 6)",
        "Compile & Diff",
        "Blind Billboard",
        "Opus Judge",
        "Debloat",
        "Re-Verify & Push",
    ] {
        assert_has(&texts, stage);
    }
    assert_has(&texts, "✓");
    assert_has(&texts, "Active Folder Locks");
    assert_has(&texts, "temporary/run_02/locks.json");
    assert_has(&texts, "No active locks recorded for this run.");
    assert_has(&texts, "Findings: 6");
    assert_has(&texts, "Blocking: 1");
    assert_has(&texts, "UNLOCKED");
    assert_has(&texts, "OPUS FINAL_VERDICT");
    assert_has(&texts, "Accept with notes");
    assert_has(&texts, "Looks good");
    assert_has(&texts, "Defer");
    assert_has(&texts, "GLM-5.4");
    assert_has(&texts, "Qwen4-Max");
    assert_has(&texts, "Neon (high)");

    let _ = fixture.click_text("run_01");
    let (_, texts) = fixture.render();
    assert_has(&texts, "Cycle 0 / 2");
    assert_has(&texts, "1 / 4 locked");
    assert_has(&texts, "Blind — hidden until 4/4 locked");
    assert_has(&texts, "Hidden until unlocked");
    assert_has(&texts, "temporary/run_01/locks.json");
    assert_has(&texts, "worker_01");
    assert_has(&texts, "worker_02");
    assert_has(&texts, "45s left");
    assert_has(&texts, "Expired");
    assert_has(&texts, "src/a.rs");
    assert_has(&texts, "src/c.rs");
    assert_has(&texts, "src/d.rs");
    assert_has(&texts, "BLIND");
    assert_lacks(&texts, "OPUS FINAL_VERDICT");

    // The picked run stays selected across later renders.
    let (_, texts) = fixture.render();
    assert_has(&texts, "1 / 4 locked");
    assert_has(&texts, "temporary/run_01/locks.json");
}

#[test]
fn headless_pipeline_shows_escalation_and_missing_verdict_placeholder() {
    let settings = HubSettings::default();
    let pipeline = json!({
        "runs": [
            {
                "id": "run_01",
                "stage": "reconcile",
                "status": "escalated",
                "patchCycle": 3,
                "billboard": { "unlocked": true, "lockedCount": 4 }
            }
        ]
    });
    let mut fixture = Fixture::new(&settings, None, Some(&pipeline));
    fixture.height = 3500.0;
    let (_, texts) = fixture.render();
    assert_has(&texts, "Escalated");
    assert_lacks(&texts, "Cycle 2 / 2");
    assert_has(&texts, "OPUS FINAL_VERDICT");
    assert_has(&texts, "No final verdict recorded.");
    assert_has(&texts, "Awaiting lock");
}

#[test]
fn headless_narrow_page_renders_all_controls() {
    let settings = settings_with(json!({
        "preset": "high",
        "presetWorker": {
            "agent": "deepseek",
            "model": "deepseek-v4",
            "provider": "alibaba",
            "effort": "high"
        }
    }));
    let models = models_fixture();
    let pipeline = pipeline_fixture();
    let mut fixture = Fixture::new(&settings, Some(&models), Some(&pipeline));
    fixture.width = 380.0;
    fixture.height = 6500.0;
    let (_, texts) = fixture.render();

    assert_has(&texts, "PRESET ROLE MODELS");
    assert_has(&texts, "Preferred Worker (Implementor)");
    assert_has(&texts, "Billboard Slot 1 (GLM)");
    assert_has(&texts, "HIGH PIPELINE & BLIND BILLBOARD BOARD");
    assert_has(&texts, "Cycle 1 / 2");
    assert_has(&texts, "Accept with notes");
}

#[test]
fn active_lock_requests_a_countdown_repaint() {
    let settings = HubSettings::default();
    let pipeline = json!({
        "runs": [
            {
                "id": "run_01",
                "stage": "plan",
                "status": "working",
                "locks": {
                    "worker_01": {
                        "paths": ["src/a.rs"],
                        "ttlRemainingMs": 45000
                    }
                }
            }
        ]
    });
    let mut fixture = Fixture::new(&settings, None, Some(&pipeline));
    fixture.height = 3500.0;
    let mut delay = Duration::ZERO;
    for _ in 0..10 {
        let (_, _, next_delay) = fixture.frame(Vec::new());
        delay = next_delay;
    }
    assert!(
        delay > Duration::ZERO && delay <= Duration::from_secs(1),
        "a live lock should schedule the next countdown frame, got {delay:?}"
    );
}

fn populated_models_fixture() -> Value {
    json!({
        "generatedAt": 4321,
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
                "model": "qwen4-max",
                "efforts": ["low", "high"],
                "effortDefault": "high",
                "label": "Qwen4 Max"
            },
            {
                "agent": "deepseek",
                "model": "deepseek-lite",
                "efforts": ["lite", "high"],
                "effortDefault": "high",
                "label": "DeepSeek Lite"
            },
            {
                "agent": "qwen",
                "model": "qwen4-turbo",
                "efforts": ["rapid", "low"],
                "effortDefault": "low",
                "label": "Qwen4 Turbo"
            }
        ],
        "auditors": [
            {
                "agent": "claude",
                "model": "opus-5.5",
                "efforts": ["xhigh", "high"],
                "effortDefault": "xhigh",
                "label": "Opus 5.5"
            },
            {
                "agent": "claude",
                "model": "sonnet-5",
                "efforts": ["arch", "high"],
                "effortDefault": "high",
                "label": "Sonnet 5"
            },
            {
                "agent": "gemini",
                "model": "gemini-helium",
                "efforts": ["medium", "high"],
                "effortDefault": "high",
                "label": "Gemini Helium"
            },
            {
                "agent": "gemini",
                "model": "gemini-flash",
                "efforts": ["fast", "high"],
                "effortDefault": "high",
                "label": "Gemini Flash"
            },
            {
                "agent": "glm",
                "model": "glm-5.4",
                "efforts": ["audit", "high"],
                "effortDefault": "high",
                "label": "GLM 5.4"
            },
            {
                "agent": "glm",
                "model": "glm-air",
                "efforts": ["neon", "high"],
                "effortDefault": "high",
                "label": "GLM Air"
            },
            {
                "agent": "qwen",
                "model": "qwen4-audit",
                "efforts": ["deep", "high"],
                "effortDefault": "high",
                "label": "Qwen4 Audit"
            },
            {
                "agent": "qwen",
                "model": "qwen4-judge",
                "efforts": ["quick", "high"],
                "effortDefault": "high",
                "label": "Qwen4 Judge"
            }
        ],
        "agents": [
            { "agent": "deepseek", "title": "DeepSeek Harness" },
            { "agent": "qwen", "title": "Qwen" },
            { "agent": "claude", "title": "Claude Code" },
            { "agent": "gemini", "title": "Gemini / Helium" },
            { "agent": "glm", "title": "GLM" }
        ]
    })
}

#[test]
fn acceptance_populated_models_override_all_roles_change_efforts_and_reset() {
    let cases: [(RoleKey, &str, &str, &str, &str, &str); 12] = [
        (
            RoleKey::Worker,
            "DeepSeek V4",
            "deepseek",
            "deepseek-v4",
            "high",
            "max",
        ),
        (
            RoleKey::Reader,
            "Gemini Helium",
            "gemini",
            "gemini-helium",
            "high",
            "medium",
        ),
        (
            RoleKey::Auditor,
            "Opus 5.5",
            "claude",
            "opus-5.5",
            "xhigh",
            "high",
        ),
        (
            RoleKey::Architect,
            "Sonnet 5",
            "claude",
            "sonnet-5",
            "high",
            "arch",
        ),
        (
            RoleKey::Orchestrator,
            "Qwen4 Max",
            "qwen",
            "qwen4-max",
            "high",
            "low",
        ),
        (
            RoleKey::Compiler,
            "Gemini Flash",
            "gemini",
            "gemini-flash",
            "high",
            "fast",
        ),
        (
            RoleKey::TestWriter,
            "DeepSeek Lite",
            "deepseek",
            "deepseek-lite",
            "high",
            "lite",
        ),
        (
            RoleKey::Debloater,
            "Qwen4 Turbo",
            "qwen",
            "qwen4-turbo",
            "low",
            "rapid",
        ),
        (
            RoleKey::BillboardGlm,
            "Qwen4 Audit",
            "qwen",
            "qwen4-audit",
            "high",
            "deep",
        ),
        (
            RoleKey::BillboardQwen,
            "Qwen4 Judge",
            "qwen",
            "qwen4-judge",
            "high",
            "quick",
        ),
        (
            RoleKey::BillboardOpus,
            "GLM 5.4",
            "glm",
            "glm-5.4",
            "high",
            "audit",
        ),
        (
            RoleKey::BillboardNeon,
            "GLM Air",
            "glm",
            "glm-air",
            "high",
            "neon",
        ),
    ];
    let settings = settings_with(json!({ "preset": "low" }));
    let models = populated_models_fixture();
    let mut fixture = OwnedFixture::new(settings, Some(models), None);
    let (_, texts) = fixture.render();
    assert_has(
        &texts,
        "Discovered 4 worker models, 8 auditor models via list_models",
    );
    for label in [
        "Preferred Worker (Implementor)",
        "Preferred Reader",
        "Preferred Auditor",
    ] {
        assert_has(&texts, label);
    }

    let _ = fixture.click_text("Preset & High Pipeline Roles");
    let (_, texts) = fixture.render();
    for label in [
        "Architect (Planner)",
        "Orchestrator",
        "Compiler / Gate",
        "Test Writer",
        "Debloater",
        "Billboard Slot 1 (GLM)",
        "Billboard Slot 2 (Qwen)",
        "Billboard Slot 3 (Opus)",
        "Billboard Slot 4 (Neon)",
    ] {
        assert_has(&texts, label);
    }

    for (key, model_label, agent, model, default_effort, effort) in cases {
        let default_model_text = format!(
            "Preset default ({})",
            preset_role_label(Some(PresetId::Low), key, &fixture.settings)
        );
        let opening = fixture.click_exact(&default_model_text);
        assert_eq!(
            opening.patch,
            None,
            "opening {} must not save",
            key.setting_name()
        );
        let action = fixture.click_exact(model_label);
        let patch = action
            .patch
            .unwrap_or_else(|| panic!("choosing {model_label} for {}", key.setting_name()));
        let object = patch.as_object().expect("single-key patch");
        assert_eq!(object.len(), 1);
        let chosen = object
            .get(key.setting_name())
            .unwrap_or_else(|| panic!("missing {}", key.setting_name()));
        assert_eq!(chosen["agent"], json!(agent));
        assert_eq!(chosen["model"], json!(model));
        assert!(chosen.get("effort").is_none());
        fixture.apply_patch(patch);

        let default_effort_text = format!("Default effort ({default_effort})");
        let opening = fixture.click_exact(&default_effort_text);
        assert_eq!(opening.patch, None, "opening effort list must not save");
        let action = fixture.click_exact(effort);
        let patch = action
            .patch
            .unwrap_or_else(|| panic!("choosing effort {effort} for {}", key.setting_name()));
        let object = patch.as_object().expect("single-key patch");
        assert_eq!(object.len(), 1);
        let chosen = object
            .get(key.setting_name())
            .unwrap_or_else(|| panic!("missing {}", key.setting_name()));
        assert_eq!(chosen["agent"], json!(agent));
        assert_eq!(chosen["model"], json!(model));
        assert_eq!(chosen["effort"], json!(effort));
        fixture.apply_patch(patch);
        assert_eq!(
            fixture
                .settings
                .role(key)
                .and_then(|saved| saved.effort.as_deref()),
            Some(effort)
        );
    }

    let (_, texts) = fixture.render();
    assert_has(&texts, "9 customized");
    assert_has(&texts, "Reset all");
    for (_, model_label, _, _, _, _) in cases {
        assert_has(&texts, model_label);
    }
    assert_has(&texts, "alibaba/deepseek-v4 (max)");
    assert_has(&texts, "opus-5.5 (high)");

    let action = fixture.click_exact_nth("Reset", 0);
    let patch = action.patch.expect("per-role reset patch");
    assert_eq!(patch, json!({ "presetWorker": null }));
    fixture.apply_patch(patch);
    assert!(fixture.settings.role(RoleKey::Worker).is_none());
    for key in RoleKey::ALL {
        if key != RoleKey::Worker {
            assert!(fixture.settings.role(key).is_some());
        }
    }
    let (_, texts) = fixture.render();
    assert_has(&texts, "9 customized");
    assert_has(&texts, "Preset default (DeepSeek Alibaba · high)");

    let action = fixture.click_exact("Reset all");
    let patch = action.patch.expect("reset all patch");
    let object = patch.as_object().expect("object patch");
    assert_eq!(object.len(), 12);
    for key in RoleKey::ALL {
        assert_eq!(object.get(key.setting_name()), Some(&Value::Null));
    }
    fixture.apply_patch(patch);
    for key in RoleKey::ALL {
        assert!(fixture.settings.role(key).is_none());
    }
    let (_, texts) = fixture.render();
    assert_lacks(&texts, "Reset all");
    assert_lacks(&texts, "customized");
    assert_lacks(&texts, "Billboard Slot 1 (GLM)");
    assert_has(&texts, "Preset default (DeepSeek Alibaba · high)");
}

fn acceptance_pipeline_run(locked: &str, revealed: bool) -> Value {
    let billboard = if revealed {
        json!({
            "lockedCount": locked,
            "final_verdict": "Ship it",
            "slots": [
                { "key": "glm", "status": "done", "findings": 2, "blocking": 0, "verdict": "Good" },
                { "key": "qwen", "status": "done", "findings": 1, "blocking": 1, "verdict": "Needs fix" },
                { "key": "opus", "status": "done", "findings": 0, "blocking": 0, "verdict": "Clear" },
                { "key": "neon", "status": "done", "findings": 3, "blocking": 0, "verdict": "Fine" }
            ]
        })
    } else {
        json!({
            "lockedCount": locked,
            "slots": [
                { "key": "glm", "status": "locked", "findings": 2, "blocking": 0, "verdict": "Good" },
                { "key": "qwen", "status": "locked", "findings": 1, "blocking": 1, "verdict": "Needs fix" },
                { "key": "opus", "status": "pending" },
                { "key": "neon", "status": "pending" }
            ]
        })
    };
    json!({
        "activeRunId": "run_high",
        "runs": [{
            "id": "run_high",
            "folder": "C:/work/high",
            "stage": "billboard",
            "status": "working",
            "patchCycle": 1,
            "locks": {
                "worker_a": {
                    "paths": ["src/a.rs", "src/b.rs"],
                    "ttlRemainingMs": 45000
                },
                "worker_b": {
                    "paths": ["src/c.rs"],
                    "expired": true
                }
            },
            "billboard": billboard
        }]
    })
}

#[test]
fn acceptance_high_pipeline_locks_and_billboard_transition_from_sealed_to_revealed() {
    let mut fixture = OwnedFixture::new(
        settings_with(json!({ "preset": "high" })),
        None,
        Some(acceptance_pipeline_run("2 / 4", false)),
    );
    fixture.height = 4200.0;
    let (_, texts) = fixture.render();
    assert_has(&texts, "run_high");
    assert_has(&texts, "Cycle 1 / 2");
    assert_has(&texts, "Active Folder Locks");
    assert_has(&texts, "temporary/run_high/locks.json");
    assert_has(&texts, "worker_a");
    assert_has(&texts, "src/a.rs");
    assert_has(&texts, "src/b.rs");
    assert_has(&texts, "45s left");
    assert_has(&texts, "worker_b");
    assert_has(&texts, "src/c.rs");
    assert_has(&texts, "Expired");
    assert_has(&texts, "2 / 4 locked");
    assert_has(&texts, "Blind — hidden until 4/4 locked");
    assert_has(&texts, "Hidden until unlocked");
    assert!(
        texts.iter().any(|text| text == "BLIND"),
        "sealed slots must show the BLIND status"
    );
    assert_lacks(&texts, "UNLOCKED");
    assert_lacks(&texts, "OPUS FINAL_VERDICT");
    assert_lacks(&texts, "Findings:");
    assert_lacks(&texts, "Blocking:");
    assert_lacks(&texts, "Ship it");
    let mut delay = Duration::ZERO;
    for _ in 0..6 {
        let (_, _, next) = fixture.frame(Vec::new());
        delay = next;
    }
    assert!(
        delay > Duration::ZERO && delay <= Duration::from_secs(1),
        "a live lock should schedule the countdown frame, got {delay:?}"
    );

    fixture.pipeline = Some(acceptance_pipeline_run("4 / 4", true));
    let (_, texts) = fixture.render();
    assert_has(&texts, "UNLOCKED");
    assert!(
        !texts.iter().any(|text| text == "BLIND"),
        "revealed slots must not keep the BLIND status"
    );
    assert_lacks(&texts, "Blind — hidden until 4/4 locked");
    assert_lacks(&texts, "Hidden until unlocked");
    assert_has(&texts, "Findings: 6");
    assert_has(&texts, "Blocking: 1");
    assert_has(&texts, "Findings: 2");
    assert_has(&texts, "Findings: 1");
    assert_has(&texts, "Findings: 0");
    assert_has(&texts, "Findings: 3");
    assert_has(&texts, "OPUS FINAL_VERDICT");
    assert_has(&texts, "Ship it");
    for verdict in ["Good", "Needs fix", "Clear", "Fine"] {
        assert_has(&texts, verdict);
    }
    for name in ["GLM-5.4", "Qwen4-Max", "Opus (xhigh)", "Neon (high)"] {
        assert_has(&texts, name);
    }
    assert_has(&texts, "45s left");
    assert_has(&texts, "Expired");
}

// ---------------------------------------------------------------------------
// Preset templates

fn template_settings(preset: Option<&str>, worker: Option<Value>) -> Value {
    let mut map = Map::new();
    map.insert(
        "preset".to_owned(),
        match preset {
            Some(preset) => Value::String(preset.to_owned()),
            None => Value::Null,
        },
    );
    for key in RoleKey::ALL {
        map.insert(key.setting_name().to_owned(), Value::Null);
    }
    if let Some(worker) = worker {
        map.insert("presetWorker".to_owned(), worker);
    }
    Value::Object(map)
}

fn templates_fixture() -> Value {
    json!({
        "templates": [
            {
                "id": "fast",
                "title": "Fast",
                "summary": "Two workers and a reader.",
                "preset": "medium",
                "settings": template_settings(Some("medium"), None)
            },
            {
                "id": "deep",
                "title": "Deep",
                "summary": "High pipeline with a custom worker.",
                "preset": "high",
                "settings": template_settings(Some("high"), Some(json!({
                    "agent": "deepseek",
                    "model": "deepseek-v4",
                    "provider": "alibaba"
                })))
            }
        ]
    })
}

#[test]
fn templates_section_shows_titles_summary_and_sends_all_thirteen_keys() {
    let settings = HubSettings::default();
    let pipeline = templates_fixture();
    let mut fixture = OwnedFixture::new(settings, None, Some(pipeline));
    fixture.height = 6000.0;
    let (_, texts) = fixture.render();
    assert_has(&texts, "START FROM A TEMPLATE");
    assert_has(&texts, "Fast");
    assert_has(&texts, "Two workers and a reader.");
    assert_has(&texts, "Use template");

    let _ = fixture.click_exact("Fast");
    let action = fixture.click_exact("Deep");
    assert!(action.patch.is_none(), "picking a template only selects it");
    let (_, texts) = fixture.render();
    assert_has(&texts, "High pipeline with a custom worker.");

    let action = fixture.click_exact("Use template");
    let patch = action.patch.expect("template patch");
    let object = patch.as_object().expect("object patch");
    assert_eq!(object.len(), 13);
    assert_eq!(object.get("preset"), Some(&json!("high")));
    assert_eq!(
        object.get("presetWorker"),
        Some(&json!({
            "agent": "deepseek",
            "model": "deepseek-v4",
            "provider": "alibaba"
        }))
    );
    for key in RoleKey::ALL {
        assert!(
            object.contains_key(key.setting_name()),
            "missing {}",
            key.setting_name()
        );
        if key != RoleKey::Worker {
            assert_eq!(object.get(key.setting_name()), Some(&Value::Null));
        }
    }
    for key in object.keys() {
        assert!(
            key.as_str() == "preset"
                || RoleKey::ALL
                    .iter()
                    .any(|k| k.setting_name() == key.as_str()),
            "unknown key in patch: {key}"
        );
    }
}

#[test]
fn templates_section_is_absent_when_the_server_sends_none() {
    let settings = HubSettings::default();
    let mut fixture = OwnedFixture::new(settings, None, Some(pipeline_fixture()));
    let (_, texts) = fixture.render();
    assert_lacks(&texts, "START FROM A TEMPLATE");
    assert_lacks(&texts, "Use template");

    for pipeline in [
        None,
        Some(json!({"templates": []})),
        Some(json!({"templates": "text"})),
        Some(json!({"templates": [{"id": "no settings"}]})),
    ] {
        let mut fixture = OwnedFixture::new(HubSettings::default(), None, pipeline);
        let (_, texts) = fixture.render();
        assert_lacks(&texts, "START FROM A TEMPLATE");
    }
}

#[test]
fn template_in_use_disables_the_button_and_sends_nothing() {
    let settings = settings_with(template_settings(Some("medium"), None));
    let pipeline = templates_fixture();
    let mut fixture = OwnedFixture::new(settings, None, Some(pipeline));
    let (_, texts) = fixture.render();
    assert_has(&texts, "In use");
    assert_lacks(&texts, "Use template");
    let action = fixture.click_exact("In use");
    assert_eq!(action, Action::default());
}

#[test]
fn template_button_waits_while_a_save_is_running() {
    let mut fixture = OwnedFixture::new(HubSettings::default(), None, Some(templates_fixture()));
    fixture.page.set_saving(true);
    let (_, texts) = fixture.render();
    assert_has(&texts, "Use template");
    assert_lacks(&texts, "In use");
    let action = fixture.click_exact("Use template");
    assert_eq!(action, Action::default());
}
