use super::super::icon;
use super::model::*;
use crate::shell::presets::override_base_key;
use hub_protocol::{HubSettings, PresetId, RoleKey, RoleOverride};
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("../../../../../fixtures/presets.json");

fn role_override(value: Value) -> RoleOverride {
    RoleOverride::from_value(&value)
        .expect("the override is valid")
        .expect("the override is not null")
}

fn key_of(value: Value) -> String {
    override_base_key(&role_override(value))
}

fn settings_with(value: Value) -> HubSettings {
    let mut settings = HubSettings::default();
    assert!(
        settings.merge(&value),
        "the test settings must change something"
    );
    settings
}

fn option(value: &str, text: &str) -> ChoiceOption {
    ChoiceOption {
        value: value.to_owned(),
        text: text.to_owned(),
    }
}

fn id_json(id: Option<PresetId>) -> Value {
    match id {
        Some(id) => serde_json::to_value(id).expect("PresetId serializes"),
        None => Value::Null,
    }
}

fn row_json(preset: Option<PresetId>, row: &TeamRow) -> Value {
    let models: Vec<Value> = row
        .models
        .iter()
        .map(|model| {
            json!({
                "key": model.key.setting_name(),
                "label": model.label,
                "default": default_model(preset, model.key),
            })
        })
        .collect();
    let mut value = json!({
        "role": row.role,
        "badge": row.badge.id(),
        "name": row.name,
        "job": row.job,
        "models": models,
    });
    if let Some(count) = &row.count {
        value["count"] = json!(count);
    }
    value
}

#[test]
fn presets_match_the_page_fixture() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("the fixture is readable");
    let mut keys: Vec<&str> = fixture
        .as_object()
        .expect("the fixture is an object")
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys.as_slice(), ["presets", "runs", "settings"].as_slice());

    let presets = fixture["presets"].as_array().expect("presets are a list");
    assert_eq!(presets.len(), PRESET_TEXTS.len());
    for (entry, text) in presets.iter().zip(PRESET_TEXTS.iter()) {
        let team = preset_team(text.id);
        assert!(!team.is_empty(), "the team of {:?}", text.name);
        let table = team_table(text.id);
        if text.id.is_some() {
            assert!(!table.rows.is_empty(), "the rows of {:?}", text.name);
        }
        assert!(!table.others.is_empty(), "the others of {:?}", text.name);
        for row in table.rows.iter().chain(&table.others) {
            assert!(
                !row.models.is_empty(),
                "the models of {} in {:?}",
                row.role,
                text.name
            );
        }

        let sentence = team_sentence(&team);
        let team_json: Vec<Value> = team
            .iter()
            .map(|member| {
                json!({
                    "role": member.role,
                    "badge": member.badge.id(),
                    "name": member.name,
                    "count": member.count,
                })
            })
            .collect();
        let titles = table_titles(text.id);
        let rows: Vec<Value> = table
            .rows
            .iter()
            .map(|row| row_json(text.id, row))
            .collect();
        let others: Vec<Value> = table
            .others
            .iter()
            .map(|row| row_json(text.id, row))
            .collect();
        let expected = json!({
            "id": id_json(text.id),
            "name": text.name,
            "text": text.text,
            "team": team_json,
            "sentence": sentence,
            "titles": {
                "title": titles.title,
                "others": titles.others,
            },
            "rows": rows,
            "others": others,
        });
        assert_eq!(&expected, entry, "the preset {:?}", text.name);
    }
}

#[test]
fn pipeline_runs_match_the_page_fixture() {
    let fixture: Value = serde_json::from_str(FIXTURE).expect("the fixture is readable");
    let mut settings = HubSettings::default();
    assert!(
        settings.merge(&fixture["settings"]),
        "the fixture settings change the defaults"
    );
    let runs = fixture["runs"].as_array().expect("runs are a list");
    assert!(!runs.is_empty());
    for entry in runs {
        let run = &entry["run"];
        let steps = pipeline_steps(run);
        assert!(!steps.is_empty(), "the steps of {run}");
        let step_json: Vec<Value> = steps
            .iter()
            .map(|step| {
                json!({
                    "name": step.name,
                    "badge": step.badge.id(),
                    "state": match step.state {
                        StepState::Done => "done",
                        StepState::Working => "working",
                        StepState::Failed => "failed",
                        StepState::Waiting => "waiting",
                    },
                })
            })
            .collect();
        let reviews = review_state(run, &settings);
        assert!(!reviews.reviewers.is_empty(), "the reviewers of {run}");
        let reviewer_json: Vec<Value> = reviews
            .reviewers
            .iter()
            .map(|reviewer| {
                json!({
                    "name": reviewer.name,
                    "isIn": reviewer.is_in,
                    "text": reviewer.text,
                })
            })
            .collect();
        let expected = json!({
            "run": run,
            "steps": step_json,
            "note": run_note(run),
            "reviews": {
                "summary": reviews.summary,
                "reviewers": reviewer_json,
                "verdict": reviews.verdict,
            },
        });
        assert_eq!(&expected, entry, "the run {run}");
    }
}

fn test_models() -> Value {
    json!({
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
                "agent": "deepseek",
                "alibaba": true,
                "efforts": ["low"],
                "effortDefault": "low",
                "label": "DeepSeek"
            },
            {
                "agent": "qwen",
                "model": "qwen4",
                "efforts": ["medium", "high"],
                "effortDefault": "medium",
                "label": "Qwen4"
            },
            {
                "agent": "deepseek",
                "model": "deepseek-pro",
                "efforts": ["high"],
                "effortDefault": "high",
                "label": "DeepSeek Harness \u{2014} DeepSeek Pro"
            }
        ],
        "auditors": [
            {
                "agent": "claude",
                "model": "opus",
                "efforts": ["xhigh"],
                "effortDefault": "xhigh",
                "label": "Opus"
            }
        ],
        "agents": [
            { "agent": "deepseek", "title": "DeepSeek Harness" },
            { "agent": "qwen", "title": "Qwen" },
            { "agent": "claude", "title": "Claude Code" }
        ]
    })
}

fn test_catalog(is_loading: bool) -> Catalog {
    let models = test_models();
    model_catalog(Some(&models), is_loading)
}

#[test]
fn model_choice_shows_the_default_text_and_grouped_options() {
    let settings = HubSettings::default();
    let catalog = test_catalog(false);
    let choice = model_choice(Some(PresetId::High), RoleKey::Worker, &settings, &catalog);
    assert_eq!(choice.value, "");
    assert_eq!(choice.default_text, "Default: DeepSeek Alibaba · high");
    assert_eq!(choice.unknown, None);
    assert_eq!(choice.hint, "");
    assert_eq!(choice.effort, "");
    assert_eq!(choice.efforts, Vec::new());

    let deepseek_v4 = key_of(json!({
        "agent": "deepseek",
        "model": "deepseek-v4",
        "provider": "alibaba"
    }));
    let alibaba = key_of(json!({ "agent": "deepseek", "alibaba": true }));
    let qwen4 = key_of(json!({ "agent": "qwen", "model": "qwen4" }));
    let deepseek_pro = key_of(json!({ "agent": "deepseek", "model": "deepseek-pro" }));
    assert_eq!(
        choice.groups,
        vec![
            ChoiceGroup {
                label: "DeepSeek Harness".to_owned(),
                options: vec![
                    option(&deepseek_v4, "DeepSeek V4"),
                    option(&alibaba, "DeepSeek (Alibaba)"),
                    option(&deepseek_pro, "DeepSeek Pro"),
                ],
            },
            ChoiceGroup {
                label: "Qwen".to_owned(),
                options: vec![option(&qwen4, "Qwen4")],
            },
        ]
    );

    let opus = key_of(json!({ "agent": "claude", "model": "opus" }));
    let auditor = model_choice(
        Some(PresetId::High),
        RoleKey::Architect,
        &settings,
        &catalog,
    );
    assert_eq!(
        auditor.groups,
        vec![ChoiceGroup {
            label: "Claude Code".to_owned(),
            options: vec![option(&opus, "Opus")],
        }]
    );

    assert_eq!(
        model_choice(Some(PresetId::Low), RoleKey::Architect, &settings, &catalog).default_text,
        "Default: Your own agent"
    );
    assert_eq!(
        model_choice(None, RoleKey::Architect, &settings, &catalog).default_text,
        "Default: Depends on the preset"
    );
    assert_eq!(
        model_choice(None, RoleKey::TestWriter, &settings, &catalog).default_text,
        "Default: Same as Implementor"
    );
}

#[test]
fn model_choice_keeps_unknown_models_and_undeclared_efforts() {
    let catalog = test_catalog(false);

    let unknown = settings_with(json!({
        "presetWorker": { "agent": "deepseek", "model": "gone", "effort": "max" }
    }));
    let choice = model_choice(Some(PresetId::Low), RoleKey::Worker, &unknown, &catalog);
    let saved = role_override(json!({
        "agent": "deepseek",
        "model": "gone",
        "effort": "max"
    }));
    let saved_key = override_base_key(&saved);
    assert_eq!(choice.value, saved_key);
    assert_eq!(
        choice.unknown,
        Some(UnknownModel {
            value: saved_key,
            text: "gone".to_owned(),
        })
    );
    assert_eq!(choice.effort, "max");
    assert_eq!(
        choice.efforts,
        vec![option("", "Default"), option("max", "max")]
    );

    let undeclared = settings_with(json!({
        "presetWorker": { "agent": "qwen", "model": "qwen4", "effort": "max" }
    }));
    let choice = model_choice(Some(PresetId::Low), RoleKey::Worker, &undeclared, &catalog);
    assert_eq!(
        choice.value,
        key_of(json!({ "agent": "qwen", "model": "qwen4" }))
    );
    assert_eq!(choice.unknown, None);
    assert_eq!(choice.effort, "max");
    assert_eq!(
        choice.efforts,
        vec![
            option("", "Default (medium)"),
            option("medium", "medium"),
            option("high", "high"),
            option("max", "max"),
        ]
    );

    let declared = settings_with(json!({
        "presetWorker": { "agent": "qwen", "model": "qwen4" }
    }));
    let choice = model_choice(Some(PresetId::Low), RoleKey::Worker, &declared, &catalog);
    assert_eq!(choice.effort, "");
    assert_eq!(
        choice.efforts,
        vec![
            option("", "Default (medium)"),
            option("medium", "medium"),
            option("high", "high"),
        ]
    );
}

#[test]
fn model_choice_hints_while_loading_and_when_nothing_was_found() {
    let settings = HubSettings::default();
    let empty = json!({ "workers": [], "auditors": [], "agents": [] });
    let loading = model_catalog(Some(&empty), true);
    let choice = model_choice(Some(PresetId::Low), RoleKey::Worker, &settings, &loading);
    assert_eq!(choice.hint, "Looking for models…");
    assert!(choice.groups.is_empty());
    let idle = model_catalog(Some(&empty), false);
    let choice = model_choice(Some(PresetId::Low), RoleKey::Worker, &settings, &idle);
    assert_eq!(choice.hint, "No models found yet");
    assert!(choice.groups.is_empty());
    let catalog = test_catalog(false);
    let choice = model_choice(Some(PresetId::Low), RoleKey::Worker, &settings, &catalog);
    assert_eq!(choice.hint, "");
}

#[test]
fn choose_model_keeps_effort_only_when_the_new_model_has_it() {
    let catalog = test_catalog(false);
    let qwen_key = key_of(json!({ "agent": "qwen", "model": "qwen4" }));
    let alibaba_key = key_of(json!({ "agent": "deepseek", "alibaba": true }));

    let max_effort = settings_with(json!({
        "presetWorker": {
            "agent": "deepseek",
            "model": "deepseek-v4",
            "provider": "alibaba",
            "effort": "max"
        }
    }));
    let chosen = choose_model(RoleKey::Worker, &qwen_key, &max_effort, &catalog).expect("a choice");
    assert_eq!(
        chosen,
        role_override(json!({ "agent": "qwen", "model": "qwen4" }))
    );

    let high_effort = settings_with(json!({
        "presetWorker": {
            "agent": "deepseek",
            "model": "deepseek-v4",
            "provider": "alibaba",
            "effort": "high"
        }
    }));
    let chosen =
        choose_model(RoleKey::Worker, &qwen_key, &high_effort, &catalog).expect("a choice");
    assert_eq!(
        chosen,
        role_override(json!({
            "agent": "qwen",
            "model": "qwen4",
            "effort": "high"
        }))
    );

    let chosen =
        choose_model(RoleKey::Worker, &alibaba_key, &high_effort, &catalog).expect("a choice");
    assert_eq!(
        chosen,
        role_override(json!({ "agent": "deepseek", "alibaba": true }))
    );

    let low_effort = settings_with(json!({
        "presetWorker": {
            "agent": "deepseek",
            "model": "deepseek-v4",
            "provider": "alibaba",
            "effort": "low"
        }
    }));
    let chosen =
        choose_model(RoleKey::Worker, &alibaba_key, &low_effort, &catalog).expect("a choice");
    assert_eq!(
        chosen,
        role_override(json!({
            "agent": "deepseek",
            "alibaba": true,
            "effort": "low"
        }))
    );

    // A saved model stays as it is, even with an effort the catalog does not declare.
    let undeclared = settings_with(json!({
        "presetWorker": { "agent": "qwen", "model": "qwen4", "effort": "turbo" }
    }));
    let qwen_saved = role_override(json!({
        "agent": "qwen",
        "model": "qwen4",
        "effort": "turbo"
    }));
    let chosen = choose_model(
        RoleKey::Worker,
        &override_base_key(&qwen_saved),
        &undeclared,
        &catalog,
    )
    .expect("a choice");
    assert_eq!(chosen, qwen_saved);
    let chosen = choose_model(RoleKey::Worker, "not-in-the-list", &undeclared, &catalog)
        .expect("the saved fallback");
    assert_eq!(chosen, qwen_saved);

    assert_eq!(
        choose_model(RoleKey::Worker, "", &undeclared, &catalog),
        None
    );
    assert_eq!(
        choose_model(
            RoleKey::Worker,
            "not-in-the-list",
            &HubSettings::default(),
            &catalog
        ),
        None
    );
}

#[test]
fn choose_effort_changes_only_the_effort() {
    let settings = settings_with(json!({
        "presetWorker": {
            "agent": "qwen",
            "model": "qwen4",
            "effort": "medium",
            "label": "Saved"
        }
    }));
    let next = choose_effort(RoleKey::Worker, "high", &settings).expect("a choice");
    assert_eq!(
        next,
        role_override(json!({
            "agent": "qwen",
            "model": "qwen4",
            "effort": "high",
            "label": "Saved"
        }))
    );
    let cleared = choose_effort(RoleKey::Worker, "", &settings).expect("a choice");
    assert_eq!(
        cleared,
        role_override(json!({
            "agent": "qwen",
            "model": "qwen4",
            "label": "Saved"
        }))
    );
    assert_eq!(
        choose_effort(RoleKey::Worker, "high", &HubSettings::default()),
        None
    );
}

#[test]
fn changed_count_counts_saved_overrides_only() {
    let settings = settings_with(json!({
        "presetWorker": { "agent": "deepseek", "model": "deepseek-v4" },
        "presetReader": { "agent": "BAD" },
        "presetAuditor": { "agent": "claude", "model": "opus" }
    }));
    assert_eq!(changed_count(&settings, &RoleKey::ALL), 2);
    assert_eq!(changed_count(&settings, &[RoleKey::Worker]), 1);
    assert_eq!(changed_count(&settings, &[RoleKey::Reader]), 0);
    assert_eq!(changed_count(&HubSettings::default(), &RoleKey::ALL), 0);
}

#[test]
fn models_note_reports_errors_loading_failed_agents_and_notes() {
    assert_eq!(
        models_note(None, false, Some("timeout")),
        "The models could not be loaded: timeout"
    );
    assert_eq!(
        models_note(None, true, Some("timeout")),
        "The models could not be loaded: timeout"
    );
    assert_eq!(models_note(None, true, None), "");
    let failed = json!({ "agents": [{ "agent": "claude", "error": "boom" }] });
    assert_eq!(models_note(Some(&failed), true, None), "");
    let models = json!({
        "agents": [
            { "agent": "claude", "fallback": true, "note": "Your claude command is old." },
            { "agent": "gemini", "error": "timeout", "note": "" },
            { "agent": "codex", "note": "Codex is ready." },
            { "agent": "custom", "error": "boom", "title": "Custom App", "note": "Custom note." }
        ]
    });
    assert_eq!(
        models_note(Some(&models), false, None),
        "Not everything could be asked for its models: Claude Code, Gemini / Helium, Custom App. The lists may be incomplete. Your claude command is old. Codex is ready. Custom note."
    );
    assert_eq!(models_note(Some(&json!({})), false, None), "");
    let fine = json!({ "agents": [{ "agent": "claude", "fallback": false, "note": "Fine." }] });
    assert_eq!(models_note(Some(&fine), false, None), "Fine.");
}

#[test]
fn role_badges_use_their_icons_and_chat_role_colours() {
    use crate::state::NodeRole;
    let cases = [
        (
            RoleBadge::Architect,
            "architect",
            icon::CROWN,
            NodeRole::Architect,
        ),
        (
            RoleBadge::Orchestrator,
            "orchestrator",
            icon::COMPASS,
            NodeRole::Architect,
        ),
        (RoleBadge::Reader, "reader", icon::BOOK, NodeRole::Reader),
        (
            RoleBadge::Implementor,
            "implementor",
            icon::HAMMER,
            NodeRole::Implementor,
        ),
        (
            RoleBadge::Compiler,
            "compiler",
            icon::CHECKLIST,
            NodeRole::Debloater,
        ),
        (
            RoleBadge::Auditor,
            "auditor",
            icon::MAGNIFIER,
            NodeRole::Auditor,
        ),
        (RoleBadge::Judge, "judge", icon::GAVEL, NodeRole::Auditor),
        (
            RoleBadge::TestWriter,
            "test-writer",
            icon::FLASK,
            NodeRole::TestWriter,
        ),
        (
            RoleBadge::Debloater,
            "debloater",
            icon::BROOM,
            NodeRole::Debloater,
        ),
    ];
    for (badge, id, glyph, role) in cases {
        assert_eq!(badge.id(), id);
        assert_eq!(badge.icon(), glyph);
        assert_eq!(badge.node_role(), role);
    }
}
