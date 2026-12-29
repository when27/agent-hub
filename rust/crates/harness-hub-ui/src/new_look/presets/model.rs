//! What the Presets & Pipeline page says, as plain data: who is on each team, who does what with which
//! model, and how far a run is. The browser page has the same rules in
//! `src/harness-hub/page/new-look/presets-model.js`.

use super::super::provider_icons::{Provider, provider_for_model};
use super::super::{icon, theme::Icon};
use crate::shell::presets::{
    ModelCatalog as ShellModelCatalog, ModelGroup, ModelOption, agent_title_map, js_truthy,
    override_base_key, override_from_option, parse_model_catalog, resolve_billboard,
    value_to_js_string,
};
use crate::state::NodeRole;
use hub_protocol::{
    HubSettings, PresetId, RoleKey, RoleOverride, StageState, operation_preset,
    preset_default_role_label, resolve_pipeline_stages,
};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PresetText {
    pub id: Option<PresetId>,
    pub name: &'static str,
    pub text: &'static str,
}

const fn preset(id: Option<PresetId>, name: &'static str, text: &'static str) -> PresetText {
    PresetText { id, name, text }
}

/// The four cards of the page, in the order of the page.
pub const PRESET_TEXTS: [PresetText; 4] = [
    preset(None, "None", "You choose helpers for each task yourself."),
    preset(Some(PresetId::Low), "Low", "For a small, focused change."),
    preset(
        Some(PresetId::Medium),
        "Medium",
        "For everyday feature work.",
    ),
    preset(
        Some(PresetId::High),
        "High",
        "For big or risky work. Four reviewers judge it without seeing each other.",
    ),
];

/// The badges of the roles of all teams. The pipeline has three more roles than a chat can have.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoleBadge {
    Architect,
    Orchestrator,
    Reader,
    Implementor,
    Compiler,
    Auditor,
    Judge,
    TestWriter,
    Debloater,
}

impl RoleBadge {
    /// The role id used by the page's `data-role` and the fixtures.
    #[cfg(test)]
    pub fn id(self) -> &'static str {
        match self {
            Self::Architect => "architect",
            Self::Orchestrator => "orchestrator",
            Self::Reader => "reader",
            Self::Implementor => "implementor",
            Self::Compiler => "compiler",
            Self::Auditor => "auditor",
            Self::Judge => "judge",
            Self::TestWriter => "test-writer",
            Self::Debloater => "debloater",
        }
    }

    pub fn icon(self) -> Icon {
        match self {
            Self::Architect => icon::CROWN,
            Self::Orchestrator => icon::COMPASS,
            Self::Reader => icon::BOOK,
            Self::Implementor => icon::HAMMER,
            Self::Compiler => icon::CHECKLIST,
            Self::Auditor => icon::MAGNIFIER,
            Self::Judge => icon::GAVEL,
            Self::TestWriter => icon::FLASK,
            Self::Debloater => icon::BROOM,
        }
    }

    /// The chat role whose colours the badge uses.
    pub fn node_role(self) -> NodeRole {
        match self {
            Self::Architect | Self::Orchestrator => NodeRole::Architect,
            Self::Reader => NodeRole::Reader,
            Self::Implementor => NodeRole::Implementor,
            Self::Compiler | Self::Debloater => NodeRole::Debloater,
            Self::Auditor | Self::Judge => NodeRole::Auditor,
            Self::TestWriter => NodeRole::TestWriter,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamModel {
    pub key: RoleKey,
    pub label: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamRole {
    pub role: &'static str,
    pub badge: RoleBadge,
    pub name: &'static str,
    pub job: &'static str,
    pub models: &'static [TeamModel],
}

const fn model(key: RoleKey, label: &'static str) -> TeamModel {
    TeamModel { key, label }
}

/// The roles of all teams in the order of their work. `models` are the settings that say who does it.
pub const TEAM_ROLES: [TeamRole; 10] = [
    TeamRole {
        role: "architect",
        badge: RoleBadge::Architect,
        name: "Architect",
        job: "Plans the task and checks the result",
        models: &[model(RoleKey::Architect, "Architect")],
    },
    TeamRole {
        role: "orchestrator",
        badge: RoleBadge::Orchestrator,
        name: "Orchestrator",
        job: "Leads the run from the plan to the push",
        models: &[model(RoleKey::Orchestrator, "Orchestrator")],
    },
    TeamRole {
        role: "reader",
        badge: RoleBadge::Reader,
        name: "Reader",
        job: "Looks things up, changes nothing",
        models: &[model(RoleKey::Reader, "Reader")],
    },
    TeamRole {
        role: "implementor",
        badge: RoleBadge::Implementor,
        name: "Implementor",
        job: "Builds the parts, side by side",
        models: &[model(RoleKey::Worker, "Implementor")],
    },
    TeamRole {
        role: "compiler",
        badge: RoleBadge::Compiler,
        name: "Compiler",
        job: "Compares the reports with the real changes",
        models: &[model(RoleKey::Compiler, "Compiler")],
    },
    TeamRole {
        role: "reviewers",
        badge: RoleBadge::Auditor,
        name: "Reviewers",
        job: "Judge the changes without seeing each other",
        models: &[
            model(RoleKey::BillboardGlm, "Reviewer 1"),
            model(RoleKey::BillboardQwen, "Reviewer 2"),
            model(RoleKey::BillboardOpus, "Reviewer 3"),
            model(RoleKey::BillboardNeon, "Reviewer 4"),
        ],
    },
    TeamRole {
        role: "judge",
        badge: RoleBadge::Judge,
        name: "Final Judge",
        job: "Weighs the reviews and decides what gets fixed",
        models: &[model(RoleKey::Auditor, "Final Judge")],
    },
    TeamRole {
        role: "auditor",
        badge: RoleBadge::Auditor,
        name: "Auditor",
        job: "Checks the changes for mistakes",
        models: &[model(RoleKey::Auditor, "Auditor")],
    },
    TeamRole {
        role: "test-writer",
        badge: RoleBadge::TestWriter,
        name: "Test Writer",
        job: "Adds missing tests",
        models: &[model(RoleKey::TestWriter, "Test Writer")],
    },
    TeamRole {
        role: "debloater",
        badge: RoleBadge::Debloater,
        name: "Debloater",
        job: "Finds what can be simpler",
        models: &[model(RoleKey::Debloater, "Debloater")],
    },
];

fn roster_role(role: &str) -> Option<&'static str> {
    match role {
        "Architect" | "Architect (Planner)" => Some("architect"),
        "Orchestrator" => Some("orchestrator"),
        "Reader" => Some("reader"),
        "Implementor" | "Implementation" => Some("implementor"),
        "Compiler / Gate" => Some("compiler"),
        "Blind Billboard" => Some("reviewers"),
        "Final Judge" => Some("judge"),
        "Auditor" => Some("auditor"),
        "Debloater" => Some("debloater"),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamMember {
    pub role: &'static str,
    pub badge: RoleBadge,
    pub name: &'static str,
    pub count: u32,
}

/// The team of a preset. Without a preset it is only your own agent.
pub fn preset_team(preset: Option<PresetId>) -> Vec<TeamMember> {
    let mut counts: HashMap<&'static str, u32> = HashMap::new();
    if let Some(id) = preset {
        for row in operation_preset(id).roster {
            if let Some(role) = roster_role(row.role) {
                counts.insert(role, row.count);
            }
        }
    } else {
        counts.insert("architect", 1);
    }
    TEAM_ROLES
        .iter()
        .filter_map(|entry| {
            let count = *counts.get(entry.role)?;
            Some(TeamMember {
                role: entry.role,
                badge: entry.badge,
                name: entry.name,
                count,
            })
        })
        .collect()
}

/// "Architect, Reader, up to 6 Implementors", for screen readers.
pub fn team_sentence(team: &[TeamMember]) -> String {
    team.iter()
        .map(|member| {
            if member.role == "implementor" {
                format!("up to {} {}s", member.count, member.name)
            } else if member.role == "reviewers" {
                format!("{} {}", member.count, member.name)
            } else {
                member.name.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamRow {
    pub role: &'static str,
    pub badge: RoleBadge,
    pub name: &'static str,
    pub job: &'static str,
    /// `None` for the roles that only other presets have.
    pub count: Option<String>,
    pub models: &'static [TeamModel],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamTable {
    pub rows: Vec<TeamRow>,
    pub others: Vec<TeamRow>,
}

/// The table below the cards. `rows` are the roles of the preset, and `others` those that only other presets
/// have, so that every model can be chosen without changing the preset.
pub fn team_table(preset: Option<PresetId>) -> TeamTable {
    let team = preset_team(preset);
    let counts: HashMap<&str, u32> = team
        .iter()
        .map(|member| (member.role, member.count))
        .collect();
    let to_row = |entry: &TeamRole| -> TeamRow {
        let mut count = counts
            .get(entry.role)
            .map(|count| count.to_string())
            .unwrap_or_default();
        if entry.role == "implementor" {
            count = format!("up to {count}");
        }
        if entry.role == "test-writer" {
            count = "if needed".to_owned();
        }
        TeamRow {
            role: entry.role,
            badge: entry.badge,
            name: entry.name,
            job: entry.job,
            count: Some(count),
            models: entry.models,
        }
    };
    let rows: Vec<TeamRow> = TEAM_ROLES
        .iter()
        .filter(|entry| {
            preset.is_some() && (counts.contains_key(entry.role) || entry.role == "test-writer")
        })
        .map(&to_row)
        .collect();
    let mut taken: HashSet<RoleKey> = HashSet::new();
    for row in &rows {
        for model in row.models {
            taken.insert(model.key);
        }
    }
    let mut others: Vec<TeamRow> = Vec::new();
    // The auditor comes before the judge, whose model is the same setting.
    for entry in TEAM_ROLES.iter().rev() {
        if entry.models.iter().any(|model| taken.contains(&model.key)) {
            continue;
        }
        for model in entry.models {
            taken.insert(model.key);
        }
        let mut row = to_row(entry);
        row.count = None;
        others.insert(0, row);
    }
    TeamTable { rows, others }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableTitles {
    pub title: String,
    pub others: String,
}

pub fn table_titles(preset: Option<PresetId>) -> TableTitles {
    match preset {
        None => TableTitles {
            title: "Who does what".to_owned(),
            others: "Models for Low, Medium and High".to_owned(),
        },
        Some(id) => TableTitles {
            title: format!("Who does what in {}", operation_preset(id).label),
            others: if id == PresetId::High {
                "Only in Low and Medium"
            } else {
                "Only in High"
            }
            .to_owned(),
        },
    }
}

/// The model that does it when nothing else is chosen.
pub fn default_model(preset: Option<PresetId>, key: RoleKey) -> String {
    if key == RoleKey::TestWriter {
        return "Same as Implementor".to_owned();
    }
    let label = preset_default_role_label(preset.or(Some(PresetId::Medium)), key);
    if preset.is_none() && label != preset_default_role_label(Some(PresetId::High), key) {
        return "Depends on the preset".to_owned();
    }
    if label == "User's harness" {
        "Your own agent".to_owned()
    } else {
        label.to_owned()
    }
}

pub fn changed_count(settings: &HubSettings, keys: &[RoleKey]) -> usize {
    keys.iter()
        .filter(|key| settings.role(**key).is_some())
        .count()
}

/// The agent names and labels that a custom model can be typed for.
pub const CUSTOM_AGENTS: [(&str, &str); 7] = [
    ("deepseek", "DeepSeek"),
    ("claude", "Claude"),
    ("gemini", "Gemini"),
    ("codex", "Codex"),
    ("qwen", "Qwen"),
    ("glm", "GLM"),
    ("antigravity", "Antigravity"),
];

/// The effort levels that a custom model offers when the catalog does not know it.
pub const CUSTOM_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

fn valid_custom_agent(agent: &str) -> Option<&'static str> {
    CUSTOM_AGENTS
        .iter()
        .find(|(id, _)| *id == agent)
        .map(|(id, _)| *id)
}

/// Infer which Agent Hub agent should run a typed model ID when the user has not picked one
/// explicitly.
pub fn infer_agent_for_model(model_id: &str, fallback_agent: &str) -> &'static str {
    let clean_fallback = valid_custom_agent(fallback_agent).unwrap_or("deepseek");
    let text = model_id.trim();
    if text.is_empty() {
        return clean_fallback;
    }
    match provider_for_model(None, Some(text), None, None, false) {
        Provider::Claude => "claude",
        Provider::DeepSeek => "deepseek",
        Provider::Gemini => "gemini",
        Provider::OpenAi => "codex",
        Provider::Qwen => "qwen",
        Provider::Glm => "glm",
        Provider::Antigravity => "antigravity",
        _ => clean_fallback,
    }
}

/// The answer to typing a custom model: the validated override, or what is wrong with the text.
#[derive(Debug, Clone, PartialEq)]
pub enum CustomModelResult {
    Ok(RoleOverride),
    Err(String),
}

impl CustomModelResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok(_))
    }
}

/// Parse and validate a typed custom model entry. Accepts either a model ID (`claude-opus-4-6`)
/// or `agent:model` (`codex:gpt-5.4`).
pub fn build_custom_model_override(
    raw_input: &str,
    selected_agent: &str,
    fallback_agent: &str,
    existing_effort: &str,
) -> CustomModelResult {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return CustomModelResult::Err("Type a model name.".to_owned());
    }
    if trimmed.chars().any(char::is_whitespace) {
        return CustomModelResult::Err("Model names cannot contain spaces.".to_owned());
    }
    if trimmed.encode_utf16().count() > 140 {
        return CustomModelResult::Err("Model name is too long.".to_owned());
    }

    let mut agent = selected_agent.trim().to_lowercase();
    let mut model = trimmed.to_owned();
    if let Some(colon) = trimmed.find(':')
        && colon > 0
    {
        let prefix = trimmed[..colon].to_lowercase();
        let rest = &trimmed[colon + 1..];
        if valid_custom_agent(&prefix).is_some() && !rest.is_empty() {
            agent = prefix;
            model = rest.to_owned();
        }
    }
    if agent.is_empty() {
        agent = infer_agent_for_model(&model, fallback_agent).to_owned();
    }
    let mut candidate = Map::new();
    candidate.insert("agent".to_owned(), Value::String(agent));
    candidate.insert("model".to_owned(), Value::String(model));
    if !existing_effort.trim().is_empty() {
        candidate.insert(
            "effort".to_owned(),
            Value::String(existing_effort.trim().to_owned()),
        );
    }
    match RoleOverride::from_value(&Value::Object(candidate)) {
        Ok(Some(override_value)) => CustomModelResult::Ok(override_value),
        _ => CustomModelResult::Err(
            "Enter a valid model ID (no spaces or control characters, up to 120 chars).".to_owned(),
        ),
    }
}

/// Case-insensitive search over model groups by option text, model ID, agent or group title.
pub fn filter_model_groups(groups: &[ChoiceGroup], query: &str) -> Vec<ChoiceGroup> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return groups.to_vec();
    }
    let mut out = Vec::new();
    for group in groups {
        let group_hit = group.label.to_lowercase().contains(&needle);
        let options: Vec<ChoiceOption> = if group_hit {
            group.options.clone()
        } else {
            group
                .options
                .iter()
                .filter(|option| {
                    option.text.to_lowercase().contains(&needle)
                        || option.value.to_lowercase().contains(&needle)
                        || option.model.to_lowercase().contains(&needle)
                        || option.agent.to_lowercase().contains(&needle)
                        || option.provider.id().contains(&needle)
                })
                .cloned()
                .collect()
        };
        if !options.is_empty() {
            out.push(ChoiceGroup {
                agent: group.agent.clone(),
                label: group.label.clone(),
                options,
            });
        }
    }
    out
}

/// The brand icon of a role's current model: saved override or preset default.
pub fn provider_for_choice(
    preset: Option<PresetId>,
    key: RoleKey,
    settings: &HubSettings,
    catalog: &Catalog,
) -> Provider {
    if let Some(saved) = settings.role(key) {
        let saved_key = override_base_key(saved);
        let (options, _) = pool_for(catalog, key);
        if let Some(found) = options
            .iter()
            .find(|option| option.key.as_str() == saved_key.as_str())
        {
            return provider_for_model(
                Some(&found.base.agent),
                found.base.model.as_deref(),
                found.base.provider.as_deref(),
                Some(&found.text),
                found.base.alibaba == Some(true),
            );
        }
        return provider_for_model(
            Some(&saved.agent),
            saved.model.as_deref(),
            saved.provider.as_deref(),
            saved.label.as_deref(),
            saved.alibaba == Some(true),
        );
    }
    provider_for_model(None, None, None, Some(&default_model(preset, key)), false)
}

/// The default agent ID to pre-select when typing a custom model for a role.
pub fn default_agent_for_role(
    preset: Option<PresetId>,
    key: RoleKey,
    settings: &HubSettings,
) -> &'static str {
    if let Some(saved) = settings.role(key)
        && let Some(agent) = valid_custom_agent(&saved.agent)
    {
        return agent;
    }
    infer_agent_for_model(&default_model(preset, key), "deepseek")
}

/// Portable JSON text for the current preset: labels are local-only and unset roles are left out.
pub fn portable_preset_json(settings: &HubSettings) -> String {
    let preset = match settings.preset {
        None => "null".to_owned(),
        Some(id) => serde_json::to_string(&id).unwrap_or_else(|_| "null".to_owned()),
    };
    let mut roles = Vec::new();
    for key in RoleKey::ALL {
        let Some(saved) = settings.role(key) else {
            continue;
        };
        let mut rest = saved.clone();
        rest.label = None;
        let text = serde_json::to_string_pretty(&rest).unwrap_or_else(|_| "{}".to_owned());
        let lines: Vec<&str> = text.lines().collect();
        let mut entry = format!(
            "    \"{}\": {}",
            key.setting_name(),
            lines.first().copied().unwrap_or("{")
        );
        for line in lines.iter().skip(1).take(lines.len().saturating_sub(2)) {
            entry.push_str("\n      ");
            entry.push_str(line.trim_start());
        }
        entry.push_str("\n    }");
        roles.push(entry);
    }
    if roles.is_empty() {
        format!("{{\n  \"version\": 1,\n  \"preset\": {preset},\n  \"roles\": {{}}\n}}")
    } else {
        format!(
            "{{\n  \"version\": 1,\n  \"preset\": {preset},\n  \"roles\": {{\n{}\n  }}\n}}",
            roles.join(",\n")
        )
    }
}

fn is_worker_model(key: RoleKey) -> bool {
    matches!(
        key,
        RoleKey::Worker | RoleKey::Orchestrator | RoleKey::TestWriter | RoleKey::Debloater
    )
}

/// The catalog from `GET /models`, with whether the hub is still looking for models.
#[derive(Debug, Clone)]
pub struct Catalog {
    lists: ShellModelCatalog,
    titles: HashMap<String, String>,
    is_loading: bool,
}

pub fn model_catalog(models: Option<&Value>, is_loading: bool) -> Catalog {
    Catalog {
        lists: parse_model_catalog(models),
        titles: agent_title_map(models),
        is_loading,
    }
}

fn pool_for(catalog: &Catalog, key: RoleKey) -> (&[ModelOption], &[ModelGroup]) {
    if is_worker_model(key) {
        (
            catalog.lists.workers.as_slice(),
            catalog.lists.worker_groups.as_slice(),
        )
    } else {
        (
            catalog.lists.auditors.as_slice(),
            catalog.lists.auditor_groups.as_slice(),
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChoiceOption {
    pub value: String,
    pub text: String,
    pub agent: String,
    pub model: String,
    pub provider: Provider,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChoiceGroup {
    pub agent: String,
    pub label: String,
    pub options: Vec<ChoiceOption>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnknownModel {
    pub value: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelChoice {
    pub value: String,
    pub default_text: String,
    pub unknown: Option<UnknownModel>,
    pub groups: Vec<ChoiceGroup>,
    pub hint: &'static str,
    pub effort: String,
    pub efforts: Vec<ChoiceOption>,
}

/// What the two lists of a model offer and show. A model that is saved but was not found stays in its list.
pub fn model_choice(
    preset: Option<PresetId>,
    key: RoleKey,
    settings: &HubSettings,
    catalog: &Catalog,
) -> ModelChoice {
    let (options, groups) = pool_for(catalog, key);
    let saved = settings.role(key);
    let value = saved.map(override_base_key).unwrap_or_default();
    let found = options
        .iter()
        .find(|option| option.key.as_str() == value.as_str());
    let hint = if options.is_empty() {
        if catalog.is_loading {
            "Looking for models…"
        } else {
            "No models found yet"
        }
    } else {
        ""
    };
    let mut levels: Vec<String> = found
        .map(|option| option.efforts.clone())
        .unwrap_or_default();
    if let Some(effort) = saved
        .and_then(|saved| saved.effort.as_deref())
        .filter(|effort| !effort.is_empty())
        && !levels.iter().any(|level| level.as_str() == effort)
    {
        levels.push(effort.to_owned());
    }
    let unknown = match saved {
        Some(saved) if found.is_none() => {
            let mut without_effort = saved.clone();
            without_effort.effort = None;
            Some(UnknownModel {
                value: value.clone(),
                text: without_effort.display_label(),
            })
        }
        _ => None,
    };
    let effort = saved
        .and_then(|saved| saved.effort.clone())
        .unwrap_or_default();
    let efforts = if unknown.is_some() {
        let mut custom_levels: Vec<String> = CUSTOM_EFFORTS
            .iter()
            .map(|level| (*level).to_owned())
            .collect();
        if !effort.is_empty() && !custom_levels.iter().any(|level| level == &effort) {
            custom_levels.push(effort.clone());
        }
        let mut efforts = Vec::with_capacity(custom_levels.len() + 1);
        efforts.push(ChoiceOption {
            value: String::new(),
            text: "Default".to_owned(),
            agent: String::new(),
            model: String::new(),
            provider: Provider::Generic,
        });
        for level in custom_levels {
            efforts.push(ChoiceOption {
                value: level.clone(),
                text: level,
                agent: String::new(),
                model: String::new(),
                provider: Provider::Generic,
            });
        }
        efforts
    } else if levels.is_empty() {
        Vec::new()
    } else {
        let default_text = match found {
            Some(option) if !option.effort_default.is_empty() => {
                format!("Default ({})", option.effort_default)
            }
            _ => "Default".to_owned(),
        };
        let mut efforts = Vec::with_capacity(levels.len() + 1);
        efforts.push(ChoiceOption {
            value: String::new(),
            text: default_text,
            agent: String::new(),
            model: String::new(),
            provider: Provider::Generic,
        });
        for level in levels {
            efforts.push(ChoiceOption {
                value: level.clone(),
                text: level,
                agent: String::new(),
                model: String::new(),
                provider: Provider::Generic,
            });
        }
        efforts
    };
    let groups = groups
        .iter()
        .map(|group| {
            let label = catalog
                .titles
                .get(&group.agent)
                .cloned()
                .unwrap_or_else(|| group.agent.clone());
            let prefix = format!("{label} \u{2014} ");
            let group_options = group
                .option_indices
                .iter()
                .filter_map(|&index| options.get(index))
                .map(|option| ChoiceOption {
                    value: option.key.clone(),
                    text: option
                        .text
                        .strip_prefix(&prefix)
                        .map(str::to_owned)
                        .unwrap_or_else(|| option.text.clone()),
                    agent: option.base.agent.clone(),
                    model: option.base.model.clone().unwrap_or_default(),
                    provider: provider_for_model(
                        Some(&option.base.agent),
                        option.base.model.as_deref(),
                        option.base.provider.as_deref(),
                        Some(&option.text),
                        option.base.alibaba == Some(true),
                    ),
                })
                .collect();
            ChoiceGroup {
                agent: group.agent.clone(),
                label,
                options: group_options,
            }
        })
        .collect();
    ModelChoice {
        value,
        default_text: format!("Default: {}", default_model(preset, key)),
        unknown,
        groups,
        hint,
        effort,
        efforts,
    }
}

/// The setting for another model. It keeps the effort if the new model has it, too.
pub fn choose_model(
    key: RoleKey,
    value: &str,
    settings: &HubSettings,
    catalog: &Catalog,
) -> Option<RoleOverride> {
    if value.is_empty() {
        return None;
    }
    let saved = settings.role(key);
    if saved.is_some_and(|saved| override_base_key(saved).as_str() == value) {
        return saved.cloned();
    }
    let (options, _) = pool_for(catalog, key);
    if let Some(option) = options.iter().find(|option| option.key.as_str() == value) {
        let effort = saved
            .and_then(|saved| saved.effort.as_deref())
            .filter(|effort| {
                option
                    .efforts
                    .iter()
                    .any(|declared| declared.as_str() == *effort)
            });
        return override_from_option(option, effort);
    }
    // A saved model that is not in the list stays chosen as it is.
    saved.cloned()
}

pub fn choose_effort(key: RoleKey, effort: &str, settings: &HubSettings) -> Option<RoleOverride> {
    let mut model = settings.role(key)?.clone();
    model.effort = if effort.is_empty() {
        None
    } else {
        Some(effort.to_owned())
    };
    Some(model)
}

/// One line on the models when something about them needs a word, otherwise "".
pub fn models_note(models: Option<&Value>, is_loading: bool, error: Option<&str>) -> String {
    if let Some(error) = error {
        return format!("The models could not be loaded: {error}");
    }
    if is_loading {
        return String::new(); // the lists say so
    }
    let agents = models.and_then(|models| models.get("agents"));
    let agents = agents
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let titles = agent_title_map(models);
    let mut missing: Vec<String> = Vec::new();
    let mut notes: Vec<String> = Vec::new();
    for entry in agents {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let failed = object.get("error").is_some_and(js_truthy);
        let fallback = object.get("fallback") == Some(&Value::Bool(true));
        if failed || fallback {
            let name = match object.get("agent") {
                Some(Value::String(agent)) => {
                    titles.get(agent).cloned().unwrap_or_else(|| agent.clone())
                }
                Some(Value::Null) | None => String::new(),
                Some(other) => value_to_js_string(other),
            };
            missing.push(name);
        }
        if let Some(note) = object.get("note").and_then(Value::as_str)
            && !note.is_empty()
        {
            notes.push(note.to_owned());
        }
    }
    let mut parts: Vec<String> = Vec::new();
    if !missing.is_empty() {
        parts.push(format!(
            "Not everything could be asked for its models: {}. The lists may be incomplete.",
            missing.join(", ")
        ));
    }
    parts.extend(notes);
    parts.join(" ")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepState {
    Done,
    Working,
    Failed,
    Waiting,
}

impl StepState {
    /// What the page shows.
    pub fn word(self) -> &'static str {
        match self {
            Self::Done => "Done",
            Self::Working => "Working",
            Self::Failed => "Failed",
            Self::Waiting => "Not yet",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PipelineStep {
    pub name: &'static str,
    pub badge: RoleBadge,
    pub state: StepState,
}

const STEPS: [(&str, RoleBadge); 7] = [
    ("Plan", RoleBadge::Architect),
    ("Build", RoleBadge::Implementor),
    ("Compile", RoleBadge::Compiler),
    ("Review", RoleBadge::Auditor),
    ("Judge", RoleBadge::Judge),
    ("Debloat", RoleBadge::Debloater),
    ("Push", RoleBadge::Orchestrator),
];

fn step_state(state: StageState) -> StepState {
    match state {
        StageState::Done => StepState::Done,
        StageState::Active => StepState::Working,
        StageState::Failed => StepState::Failed,
        StageState::Pending => StepState::Waiting,
    }
}

/// The steps of a run with their state: done, working, failed or waiting.
pub fn pipeline_steps(run: &Value) -> Vec<PipelineStep> {
    let stage = run.get("stage").and_then(Value::as_str);
    let status = run.get("status").and_then(Value::as_str);
    resolve_pipeline_stages(stage, status)
        .into_iter()
        .zip(STEPS)
        .map(|(state, (name, badge))| PipelineStep {
            name,
            badge,
            state: step_state(state),
        })
        // A run from before that step skipped it.
        .filter(|step| step.name != "Debloat" || !matches!(run.get("debloat"), Some(Value::Null)))
        .collect()
}

/// What there is to say about the run as a whole.
pub fn run_note(run: &Value) -> String {
    let most = operation_preset(PresetId::High).max_patch_cycles;
    let round = run
        .get("patchCycle")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value.max(0.0).floor())
        .unwrap_or(0.0);
    if run.get("escalated").is_some_and(js_truthy) || round > f64::from(most) {
        return "It stopped and needs your decision.".to_owned();
    }
    if round > 0.0 {
        let round = round as u64;
        format!("Fixing what the reviews found, round {round} of {most}")
    } else {
        String::new()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewerState {
    pub name: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewState {
    pub summary: String,
    pub reviewers: Vec<ReviewerState>,
    pub verdict: String,
}

fn plural(count: u64, word: &str) -> String {
    let suffix = if count == 1 { "" } else { "s" };
    format!("{count} {word}{suffix}")
}

/// The reviews of a run. What they found stays hidden until all of them are in, so that none can follow
/// another.
pub fn review_state(run: &Value, settings: &HubSettings) -> ReviewState {
    let board = resolve_billboard(Some(run), settings);
    let reviewers = board
        .slots
        .into_iter()
        .map(|slot| {
            let mut text = if slot.locked { "Handed in" } else { "Not yet" }.to_owned();
            if board.unlocked {
                text = if slot.findings == 0 {
                    "Nothing found".to_owned()
                } else {
                    format!(
                        "{}, {} blocking",
                        plural(slot.findings, "finding"),
                        slot.blocking
                    )
                };
            }
            if board.unlocked && !slot.verdict.is_empty() {
                text = format!("{text}. {}", slot.verdict);
            }
            ReviewerState {
                name: slot.name,
                text,
            }
        })
        .collect();
    let summary = if board.unlocked {
        format!(
            "{}, {} blocking",
            plural(board.findings, "finding"),
            board.blocking
        )
    } else {
        format!(
            "{} of {} are in. What they found stays hidden until all are.",
            board.locked_count,
            board.expected.len()
        )
    };
    let verdict = if board.unlocked {
        if board.verdict.is_empty() {
            "Not yet".to_owned()
        } else {
            board.verdict
        }
    } else {
        String::new()
    };
    ReviewState {
        summary,
        reviewers,
        verdict,
    }
}
