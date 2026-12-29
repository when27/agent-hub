//! What the hub sends about presets, models and pipeline runs, read into types for `new_look/presets`.

use hub_protocol::{
    HubSettings, PresetId, Profile, RoleOverride, operation_preset, pipeline_run_key,
    resolve_billboard_slot_labels,
};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

/// What the page asks the window to do after this frame.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Action {
    /// A settings patch to send through `POST /settings`.
    pub patch: Option<serde_json::Value>,
    pub refresh_models: bool,
    pub refresh_pipeline: bool,
    /// Portable preset JSON to copy to the clipboard.
    pub copy: Option<String>,
}

// ---------------------------------------------------------------------------
// Preset templates

/// Ready-made settings: a template sets the preset and every role model in one save.
#[derive(Deserialize)]
pub(crate) struct PresetTemplate {
    pub(crate) title: String,
    pub(crate) summary: String,
    pub(crate) settings: Value,
}

impl PresetTemplate {
    /// Merging tells whether anything would change.
    pub(crate) fn is_in_use(&self, settings: &HubSettings) -> bool {
        !settings.clone().merge(&self.settings)
    }
}

/// None of them when the hub is older or sends something else.
pub(crate) fn parse_templates(pipeline: Option<&Value>) -> Vec<PresetTemplate> {
    pipeline
        .and_then(|pipeline| pipeline.get("templates"))
        .and_then(|templates| Vec::deserialize(templates).ok())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Model catalog

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ModelOption {
    pub(crate) base: RoleOverride,
    pub(crate) efforts: Vec<String>,
    pub(crate) effort_default: String,
    pub(crate) text: String,
    pub(crate) key: String,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ModelGroup {
    pub(crate) agent: String,
    label: String,
    pub(crate) option_indices: Vec<usize>,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct ModelCatalog {
    pub(crate) workers: Vec<ModelOption>,
    pub(crate) auditors: Vec<ModelOption>,
    pub(crate) worker_groups: Vec<ModelGroup>,
    pub(crate) auditor_groups: Vec<ModelGroup>,
}

pub(crate) fn parse_model_catalog(models: Option<&Value>) -> ModelCatalog {
    let object = models.and_then(Value::as_object);
    let titles = agent_title_map(models);
    let workers = normalize_model_options(object.and_then(|value| value.get("workers")));
    let auditors = normalize_model_options(object.and_then(|value| value.get("auditors")));
    let worker_groups = group_model_options(&workers, &titles);
    let auditor_groups = group_model_options(&auditors, &titles);
    ModelCatalog {
        workers,
        auditors,
        worker_groups,
        auditor_groups,
    }
}

pub(crate) fn agent_title_map(models: Option<&Value>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for (agent, title) in [
        ("claude", "Claude Code"),
        ("codex", "OpenAI Codex"),
        ("antigravity", "Google Antigravity"),
        ("deepseek", "DeepSeek Harness"),
        ("gemini", "Gemini / Helium"),
        ("qwen", "Qwen"),
        ("glm", "GLM"),
    ] {
        map.insert(agent.to_owned(), title.to_owned());
    }
    if let Some(Value::Array(entries)) = models.and_then(|value| value.get("agents")) {
        for entry in entries {
            let Some(object) = entry.as_object() else {
                continue;
            };
            let agent = object
                .get("agent")
                .and_then(Value::as_str)
                .filter(|agent| !agent.is_empty())
                .or_else(|| {
                    object
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|agent| !agent.is_empty())
                });
            let Some(agent) = agent else {
                continue;
            };
            let title = object
                .get("title")
                .and_then(Value::as_str)
                .filter(|title| !title.is_empty())
                .or_else(|| {
                    object
                        .get("label")
                        .and_then(Value::as_str)
                        .filter(|title| !title.is_empty())
                });
            if let Some(title) = title {
                map.insert(agent.to_owned(), title.to_owned());
            }
        }
    }
    map
}

fn normalize_model_options(raw_list: Option<&Value>) -> Vec<ModelOption> {
    let mut options = Vec::new();
    let mut seen = HashSet::new();
    if let Some(Value::Array(entries)) = raw_list {
        for entry in entries {
            expand_model_entry(entry, "", 0, &mut seen, &mut options);
        }
    }
    options
}

fn expand_model_entry(
    entry: &Value,
    inherited_agent: &str,
    depth: usize,
    seen: &mut HashSet<String>,
    options: &mut Vec<ModelOption>,
) {
    if depth > 32 {
        return;
    }
    let Some(object) = entry.as_object() else {
        return;
    };
    if !object.contains_key("model")
        && !object.contains_key("id")
        && let Some(Value::Array(children)) = object.get("models")
    {
        let agent = object
            .get("agent")
            .and_then(Value::as_str)
            .filter(|agent| !agent.is_empty())
            .unwrap_or(inherited_agent);
        for child in children {
            expand_model_entry(child, agent, depth + 1, seen, options);
        }
        return;
    }
    if let Some(option) = normalize_model_option(object, inherited_agent)
        && seen.insert(option.key.clone())
    {
        options.push(option);
    }
}

fn normalize_model_option(raw: &Map<String, Value>, inherited_agent: &str) -> Option<ModelOption> {
    let agent = raw
        .get("agent")
        .and_then(Value::as_str)
        .filter(|agent| !agent.is_empty())
        .unwrap_or(inherited_agent);
    if agent.is_empty() {
        return None;
    }
    let model = match raw.get("model").and_then(Value::as_str) {
        Some(model) => model.to_owned(),
        None => raw
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_default(),
    };
    let provider = raw
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let profile = raw
        .get("profile")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let alibaba = raw.get("alibaba") == Some(&Value::Bool(true));
    let efforts = match raw.get("efforts") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .filter(|effort| !effort.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    };
    let effort_default = raw
        .get("effortDefault")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|effort| !effort.is_empty())
        .unwrap_or("")
        .to_owned();
    let label = if let Some(label) = raw.get("label").and_then(Value::as_str) {
        label.to_owned()
    } else if let Some(name) = raw.get("name").and_then(Value::as_str) {
        name.to_owned()
    } else if let Some(display_name) = raw.get("displayName").and_then(Value::as_str) {
        display_name.to_owned()
    } else {
        String::new()
    };

    let mut base_map = Map::new();
    base_map.insert("agent".to_owned(), Value::String(agent.to_owned()));
    if alibaba {
        base_map.insert("alibaba".to_owned(), Value::Bool(true));
    } else {
        if !model.is_empty() {
            base_map.insert("model".to_owned(), Value::String(model.clone()));
        }
        if !provider.is_empty() {
            base_map.insert("provider".to_owned(), Value::String(provider.clone()));
        }
        if !profile.is_empty() {
            base_map.insert("profile".to_owned(), Value::String(profile.clone()));
        }
    }
    let Ok(Some(base)) = RoleOverride::from_value(&Value::Object(base_map)) else {
        return None;
    };
    let key = override_base_key(&base);

    let mut text = if !label.is_empty() {
        label
    } else if !provider.is_empty() && !model.is_empty() {
        format!("{provider}/{model}")
    } else if !model.is_empty() {
        model
    } else if !provider.is_empty() {
        provider
    } else {
        agent.to_owned()
    };
    if alibaba && !text.to_ascii_lowercase().contains("alibaba") {
        text.push_str(" (Alibaba)");
    }
    Some(ModelOption {
        base,
        efforts,
        effort_default,
        text,
        key,
    })
}

fn group_model_options(
    options: &[ModelOption],
    titles: &HashMap<String, String>,
) -> Vec<ModelGroup> {
    let mut groups: Vec<ModelGroup> = Vec::new();
    let mut index_by_agent: HashMap<String, usize> = HashMap::new();
    for (option_idx, option) in options.iter().enumerate() {
        let agent = option.base.agent.clone();
        if let Some(&group_idx) = index_by_agent.get(&agent) {
            groups[group_idx].option_indices.push(option_idx);
        } else {
            let group_idx = groups.len();
            groups.push(ModelGroup {
                agent: agent.clone(),
                label: String::new(),
                option_indices: vec![option_idx],
            });
            index_by_agent.insert(agent, group_idx);
        }
    }
    for group in &mut groups {
        group.label = group_title(&group.agent, titles.get(&group.agent).map(String::as_str));
    }
    groups
}

fn group_title(agent: &str, title: Option<&str>) -> String {
    let title = title.filter(|title| !title.is_empty()).unwrap_or(agent);
    if title.to_lowercase() != agent.to_lowercase() {
        format!("{title} ({agent})")
    } else {
        title.to_owned()
    }
}

pub(crate) fn override_base_key(value: &RoleOverride) -> String {
    let key_parts = [
        Value::String(value.agent.clone()),
        Value::String(value.model.clone().unwrap_or_default()),
        Value::String(value.provider.clone().unwrap_or_default()),
        Value::String(profile_name(value.profile).to_owned()),
        Value::Number(if value.alibaba == Some(true) { 1 } else { 0 }.into()),
    ];
    serde_json::to_string(&key_parts).unwrap_or_default()
}

fn profile_name(profile: Option<Profile>) -> &'static str {
    match profile {
        Some(Profile::Desktop) => "desktop",
        Some(Profile::Headless) => "headless",
        None => "",
    }
}

pub(crate) fn override_from_option(
    option: &ModelOption,
    effort: Option<&str>,
) -> Option<RoleOverride> {
    let mut next = option.base.clone();
    next.effort = effort.map(str::to_owned);
    let serialized = serde_json::to_value(&next).ok()?;
    RoleOverride::from_value(&serialized).ok().flatten()
}

// ---------------------------------------------------------------------------
// Roster section

// ---------------------------------------------------------------------------
// High pipeline section

#[derive(Debug)]
pub(crate) struct PipelineRunRef<'a> {
    pub(crate) key: String,
    pub(crate) id: String,
    pub(crate) run: &'a Value,
}

pub(crate) fn collect_pipeline_runs(pipeline: Option<&Value>) -> Vec<PipelineRunRef<'_>> {
    let values: Vec<&Value> = match pipeline {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(Value::Object(record)) => record
            .get("runs")
            .and_then(Value::as_array)
            .map(|items| items.iter().collect())
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    values
        .into_iter()
        .filter_map(|run| {
            let object = run.as_object()?;
            let id = object
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())?;
            let key = pipeline_run_key(run);
            if key.is_empty() {
                return None;
            }
            Some(PipelineRunRef {
                key,
                id: id.to_owned(),
                run,
            })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Locks

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LockTtl {
    pub(crate) expired: bool,
    pub(crate) text: String,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct FolderLock {
    pub(crate) worker: String,
    pub(crate) paths: Vec<String>,
    pub(crate) ttl: LockTtl,
}

fn format_lock_ttl(remaining_ms: Option<f64>) -> (bool, String) {
    let Some(remaining_ms) = remaining_ms.filter(|value| value.is_finite()) else {
        return (false, "—".to_owned());
    };
    if remaining_ms <= 0.0 {
        return (true, "Expired".to_owned());
    }
    let total_sec = (remaining_ms / 1000.0).ceil() as u64;
    if total_sec < 60 {
        (false, format!("{total_sec}s left"))
    } else {
        let minutes = total_sec / 60;
        let seconds = total_sec % 60;
        (false, format!("{minutes}m {seconds:02}s left"))
    }
}

fn describe_lock_ttl(lock: &Map<String, Value>, now_ms: f64) -> LockTtl {
    for key in ["expired", "isExpired", "is_expired"] {
        if lock.get(key) == Some(&Value::Bool(true)) {
            return LockTtl {
                expired: true,
                text: "Expired".to_owned(),
            };
        }
    }

    let mut expires_at = first_non_null_keys(
        lock,
        &["expiresAt", "expires_at", "expires", "expiry", "until"],
    )
    .and_then(finite_number)
    .map(|expires| {
        if expires < 1e11 {
            expires * 1000.0
        } else {
            expires
        }
    });

    if expires_at.is_none() {
        for key in ["ttlRemainingMs", "remainingMs", "ttl_remaining_ms"] {
            if let Some(remaining) = lock.get(key).and_then(finite_number) {
                expires_at = Some(now_ms + remaining);
                break;
            }
        }
    }
    if expires_at.is_none() {
        for key in [
            "ttlRemainingSec",
            "remainingSec",
            "ttlRemaining",
            "ttl_remaining_sec",
            "ttlSec",
            "ttl_sec",
            "ttl",
        ] {
            if let Some(remaining) = lock.get(key).and_then(finite_number) {
                expires_at = Some(now_ms + remaining * 1000.0);
                break;
            }
        }
    }
    if expires_at.is_none() {
        for key in ["ttlMs", "ttl_ms"] {
            if let Some(remaining) = lock.get(key).and_then(finite_number) {
                expires_at = Some(now_ms + remaining);
                break;
            }
        }
    }

    let Some(expires_at) = expires_at else {
        return LockTtl {
            expired: false,
            text: "—".to_owned(),
        };
    };
    let (expired, text) = format_lock_ttl(Some(expires_at - now_ms));
    LockTtl { expired, text }
}

pub(crate) fn normalize_locks(raw: Option<&Value>, now_ms: f64) -> Vec<FolderLock> {
    let mut locks = Vec::new();
    let Some(raw) = raw else {
        return locks;
    };
    match raw {
        Value::Array(entries) => {
            for entry in entries {
                push_lock(&mut locks, entry, None, now_ms);
            }
        }
        Value::Object(object) => {
            let nested = first_non_null_keys(object, &["locks", "items", "entries"]);
            match nested {
                Some(Value::Array(entries)) => {
                    for entry in entries {
                        push_lock(&mut locks, entry, None, now_ms);
                    }
                }
                Some(Value::Object(nested_object)) => {
                    for (worker, entry) in nested_object {
                        push_lock(&mut locks, entry, Some(worker), now_ms);
                    }
                }
                _ => {
                    for (worker, entry) in object {
                        push_lock(&mut locks, entry, Some(worker), now_ms);
                    }
                }
            }
        }
        _ => {}
    }
    locks
}

fn push_lock(
    locks: &mut Vec<FolderLock>,
    entry: &Value,
    fallback_worker: Option<&str>,
    now_ms: f64,
) {
    let converted;
    let entry = if let Value::String(path) = entry {
        let mut map = Map::new();
        map.insert("path".to_owned(), Value::String(path.clone()));
        converted = Value::Object(map);
        &converted
    } else {
        entry
    };
    let Some(object) = entry.as_object() else {
        return;
    };

    let worker = if let Some(value) =
        first_non_null_keys(object, &["workerId", "worker_id", "worker", "id", "owner"])
    {
        value_to_js_string(value)
    } else if let Some(fallback) = fallback_worker {
        fallback.to_owned()
    } else {
        "Unknown".to_owned()
    };

    let paths = match first_non_null_keys(
        object,
        &[
            "paths",
            "lockedPaths",
            "locked_paths",
            "directories",
            "dirs",
            "directory",
            "path",
            "dir",
        ],
    ) {
        Some(Value::String(path)) => {
            if path.trim().is_empty() {
                Vec::new()
            } else {
                vec![path.clone()]
            }
        }
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .filter(|path| !path.trim().is_empty())
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    };

    locks.push(FolderLock {
        worker,
        paths,
        ttl: describe_lock_ttl(object, now_ms),
    });
}

// ---------------------------------------------------------------------------
// Blind billboard

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct BillboardSlot {
    pub(crate) name: String,
    pub(crate) locked: bool,
    pub(crate) findings: u64,
    pub(crate) blocking: u64,
    pub(crate) verdict: String,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct BillboardView {
    pub(crate) expected: Vec<String>,
    pub(crate) slots: Vec<BillboardSlot>,
    pub(crate) locked_count: usize,
    pub(crate) unlocked: bool,
    pub(crate) findings: u64,
    pub(crate) blocking: u64,
    pub(crate) verdict: String,
}

#[derive(Debug, Clone)]
struct BillboardSpec {
    key: &'static str,
    default_name: &'static str,
    label: String,
    default_index: usize,
}

#[derive(Debug, Clone)]
struct BillboardEntry {
    value: Value,
    aliases: Vec<String>,
    raw: Value,
}

fn billboard_slot_specs(settings: &HubSettings) -> Vec<BillboardSpec> {
    const SLOT_KEYS: [&str; 4] = ["glm", "qwen", "opus", "neon"];
    const DEFAULT_INDEX: [usize; 4] = [0, 1, 3, 2];
    let defaults = operation_preset(PresetId::High).billboard_slots;
    let labels = resolve_billboard_slot_labels(settings);
    SLOT_KEYS
        .into_iter()
        .enumerate()
        .map(|(index, key)| {
            let default_index = DEFAULT_INDEX[index];
            let default_name = defaults.get(default_index).copied().unwrap_or(key);
            BillboardSpec {
                key,
                default_name,
                label: labels[index].clone(),
                default_index,
            }
        })
        .collect()
}

fn normalize_slot_token(value: &str) -> String {
    value.trim().to_lowercase()
}

fn billboard_slot_aliases(item: &Value) -> Vec<String> {
    let Some(object) = item.as_object() else {
        return Vec::new();
    };
    let mut aliases = Vec::new();
    for key in [
        "slot", "slotKey", "slot_key", "key", "id", "name", "model", "label",
    ] {
        if let Some(value) = object.get(key).and_then(Value::as_str)
            && !value.trim().is_empty()
        {
            aliases.push(value.to_owned());
        }
    }
    aliases
}

pub(crate) fn resolve_billboard(run: Option<&Value>, settings: &HubSettings) -> BillboardView {
    let specs = billboard_slot_specs(settings);
    let expected: Vec<String> = specs.iter().map(|spec| spec.label.clone()).collect();
    let run_object = run.and_then(Value::as_object);
    let raw = run_object.and_then(|record| {
        first_non_null_keys(
            record,
            &[
                "billboard",
                "blindBillboard",
                "blind_billboard",
                "billboardBoard",
            ],
        )
    });
    let raw_slots = match raw {
        Some(Value::Object(object)) => {
            first_non_null_keys(object, &["slots", "entries", "models", "results"])
        }
        _ => raw,
    };

    let mut entries: Vec<Option<BillboardEntry>> = Vec::new();
    if let Some(Value::Array(items)) = raw_slots {
        for item in items {
            if let Value::String(model) = item {
                let mut value = Map::new();
                value.insert("model".to_owned(), Value::String(model.clone()));
                entries.push(Some(BillboardEntry {
                    value: Value::Object(value),
                    aliases: vec![model.clone()],
                    raw: item.clone(),
                }));
            } else if item.as_object().is_some() {
                entries.push(Some(BillboardEntry {
                    value: item.clone(),
                    aliases: billboard_slot_aliases(item),
                    raw: item.clone(),
                }));
            } else {
                entries.push(None);
            }
        }
    } else if let Some(Value::Object(object)) = raw_slots {
        for (key, item) in object {
            let value = if item.as_object().is_some() {
                item.clone()
            } else {
                let status = if let Value::String(status) = item {
                    status.clone()
                } else if js_truthy(item) {
                    "done".to_owned()
                } else {
                    "pending".to_owned()
                };
                let mut map = Map::new();
                map.insert("status".to_owned(), Value::String(status));
                Value::Object(map)
            };
            let mut aliases = vec![key.clone()];
            aliases.extend(billboard_slot_aliases(item));
            entries.push(Some(BillboardEntry {
                value,
                aliases,
                raw: item.clone(),
            }));
        }
    }

    let mut claimed: HashSet<usize> = HashSet::new();
    let mut slots = Vec::with_capacity(specs.len());
    for spec in &specs {
        let wanted: HashSet<String> = [spec.key, spec.default_name, spec.label.as_str()]
            .into_iter()
            .map(normalize_slot_token)
            .filter(|token| !token.is_empty())
            .collect();
        let mut found_index: Option<usize> = None;
        for (index, entry) in entries.iter().enumerate() {
            if claimed.contains(&index) {
                continue;
            }
            let Some(entry) = entry else {
                continue;
            };
            if entry
                .aliases
                .iter()
                .any(|alias| wanted.contains(&normalize_slot_token(alias)))
            {
                found_index = Some(index);
                break;
            }
        }

        let mut picked: Option<BillboardEntry> = None;
        if let Some(index) = found_index {
            claimed.insert(index);
            picked = entries[index].clone();
        } else if matches!(raw_slots, Some(Value::Array(_))) {
            let index = spec.default_index;
            if let Some(Some(entry)) = entries.get(index) {
                let eligible = matches!(&entry.raw, Value::String(_)) || entry.aliases.is_empty();
                if !claimed.contains(&index) && eligible {
                    claimed.insert(index);
                    if let Value::String(status) = &entry.raw {
                        let mut value = Map::new();
                        value.insert(
                            "model".to_owned(),
                            Value::String(spec.default_name.to_owned()),
                        );
                        value.insert("status".to_owned(), Value::String(status.clone()));
                        picked = Some(BillboardEntry {
                            value: Value::Object(value),
                            aliases: Vec::new(),
                            raw: entry.raw.clone(),
                        });
                    } else {
                        picked = Some(entry.clone());
                    }
                }
            }
        }

        let object = picked.as_ref().and_then(|entry| entry.value.as_object());
        let status = object
            .and_then(|value| value.get("status"))
            .and_then(Value::as_str)
            .map(str::to_lowercase)
            .unwrap_or_default();
        let locked = object.is_some_and(|value| {
            value.get("locked") == Some(&Value::Bool(true))
                || value.get("done") == Some(&Value::Bool(true))
                || value.get("complete") == Some(&Value::Bool(true))
                || value.get("completed") == Some(&Value::Bool(true))
                || status.contains("lock")
                || status.contains("done")
                || status.contains("complete")
                || status.contains("finish")
                || status.contains("ready")
        });
        let findings = object
            .map(|value| {
                count_value(first_non_null_keys(
                    value,
                    &[
                        "findings",
                        "findingCount",
                        "finding_count",
                        "findingsCount",
                        "issues",
                    ],
                ))
            })
            .unwrap_or(0);
        let blocking = object
            .map(|value| {
                count_value(first_non_null_keys(
                    value,
                    &[
                        "blocking",
                        "blockingCount",
                        "blocking_count",
                        "blockers",
                        "blockingIssues",
                    ],
                ))
            })
            .unwrap_or(0);
        let verdict = object
            .map(|value| {
                summarize_verdict(first_non_null_keys(
                    value,
                    &["final_verdict", "finalVerdict", "verdict", "summary"],
                ))
            })
            .unwrap_or_default();
        slots.push(BillboardSlot {
            name: spec.label.clone(),
            locked,
            findings,
            blocking,
            verdict,
        });
    }

    let empty = Map::new();
    let board = raw.and_then(Value::as_object).unwrap_or(&empty);
    let locked_raw = first_non_null_keys(
        board,
        &["lockedCount", "locked_count", "lockedSlots", "locked"],
    );
    let mut locked_count: Option<usize> = None;
    if let Some(value) = locked_raw {
        match value {
            Value::Bool(true) => locked_count = Some(expected.len()),
            Value::Number(number) => {
                if let Some(number) = number.as_f64().filter(|number| number.is_finite()) {
                    locked_count = Some(clamp_locked_count(number.floor(), expected.len()));
                }
            }
            Value::String(text) => {
                if let Some(number) = parse_locked_fraction(text) {
                    locked_count = Some(clamp_locked_count(number, expected.len()));
                }
            }
            _ => {}
        }
    }
    let locked_count = locked_count
        .unwrap_or_else(|| slots.iter().filter(|slot| slot.locked).count())
        .min(expected.len());

    let unlocked_raw = first_non_null_keys(board, &["unlocked", "isUnlocked", "is_unlocked"])
        .or_else(|| {
            run_object.and_then(|record| {
                first_non_null_keys(record, &["billboardUnlocked", "billboard_unlocked"])
            })
        });
    let unlocked = match unlocked_raw {
        Some(Value::Bool(true)) => true,
        Some(Value::Bool(false)) => false,
        _ => locked_count >= expected.len(),
    };

    let board_findings = count_value(first_non_null_keys(
        board,
        &["findingsCount", "findings_count", "findings"],
    ));
    let findings = if board_findings > 0 {
        board_findings
    } else {
        slots.iter().map(|slot| slot.findings).sum()
    };
    let board_blocking = count_value(first_non_null_keys(
        board,
        &["blockingCount", "blocking_count", "blocking"],
    ));
    let blocking = if board_blocking > 0 {
        board_blocking
    } else {
        slots.iter().map(|slot| slot.blocking).sum()
    };

    let verdict = if let Some(value) =
        first_non_null_keys(board, &["final_verdict", "finalVerdict", "verdict"])
    {
        summarize_verdict(Some(value))
    } else if let Some(value) = run_object.and_then(|record| {
        first_non_null_keys(record, &["final_verdict", "finalVerdict", "verdict"])
    }) {
        summarize_verdict(Some(value))
    } else {
        slots
            .iter()
            .find(|slot| !slot.verdict.is_empty())
            .map(|slot| slot.verdict.clone())
            .unwrap_or_default()
    };

    BillboardView {
        expected,
        slots,
        locked_count,
        unlocked,
        findings,
        blocking,
        verdict,
    }
}

fn clamp_locked_count(value: f64, max: usize) -> usize {
    if !value.is_finite() || value <= 0.0 {
        return 0;
    }
    if value >= max as f64 {
        max
    } else {
        value as usize
    }
}

fn parse_locked_fraction(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    let (left, right) = trimmed.split_once('/')?;
    let left = left.trim();
    let right = right.trim();
    if left.is_empty()
        || right.is_empty()
        || !left.bytes().all(|byte| byte.is_ascii_digit())
        || !right.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    left.parse::<f64>().ok().filter(|value| value.is_finite())
}

// ---------------------------------------------------------------------------
// Shared layout and widgets

// ---------------------------------------------------------------------------
// JavaScript-compatible value helpers

fn first_non_null_keys<'a>(object: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for key in keys {
        if let Some(value) = object.get(*key)
            && !value.is_null()
        {
            return Some(value);
        }
    }
    None
}

fn finite_number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

pub(crate) fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(boolean) => *boolean,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_number_string(number: f64) -> String {
    if number.is_nan() {
        "NaN".to_owned()
    } else if number == f64::INFINITY {
        "Infinity".to_owned()
    } else if number == f64::NEG_INFINITY {
        "-Infinity".to_owned()
    } else if number == 0.0 {
        "0".to_owned()
    } else if number.fract() == 0.0 && number.abs() < 1e21 {
        format!("{number:.0}")
    } else {
        number.to_string()
    }
}

pub(crate) fn value_to_js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Number(number) => js_number_string(number.as_f64().unwrap_or(0.0)),
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    value_to_js_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

fn count_from_f64(number: f64) -> u64 {
    if !number.is_finite() || number <= 0.0 {
        return 0;
    }
    if number >= u64::MAX as f64 {
        u64::MAX
    } else {
        number.floor() as u64
    }
}

fn to_count(value: &Value) -> u64 {
    match value {
        Value::Array(items) => items.len() as u64,
        Value::Number(number) => number.as_f64().map(count_from_f64).unwrap_or(0),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                0
            } else {
                match trimmed.parse::<f64>() {
                    Ok(parsed) if parsed.is_finite() => count_from_f64(parsed),
                    _ => 1,
                }
            }
        }
        _ => 0,
    }
}

fn count_value(value: Option<&Value>) -> u64 {
    value.map(to_count).unwrap_or(0)
}

fn summarize_verdict(value: Option<&Value>) -> String {
    let Some(value) = value else {
        return String::new();
    };
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.trim().to_owned(),
        Value::Number(number) => js_number_string(number.as_f64().unwrap_or(0.0)),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Object(object) => {
            for key in [
                "summary", "verdict", "decision", "reason", "text", "message",
            ] {
                if let Some(Value::String(text)) = object.get(key) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        return trimmed.to_owned();
                    }
                }
            }
            serde_json::to_string(value).unwrap_or_default()
        }
        Value::Array(_) => String::new(),
    }
}

#[cfg(test)]
mod tests;
