//! `OPERATION_PRESETS` of `page/model.js` and the labels built from it.

use crate::{HubSettings, PresetId, RoleKey};
use serde::Serialize;
use std::borrow::Cow;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RosterRow {
    pub role: &'static str,
    pub model: String,
    pub count: u32,
    pub notes: &'static str,
}

/// Serializes to the same JSON as the JavaScript preset. `stages` and `billboard_slots` are empty, and
/// left out of the JSON, for every preset but High.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationPreset {
    pub id: PresetId,
    pub label: &'static str,
    pub summary: &'static str,
    pub workers: u32,
    pub reader: &'static str,
    pub auditor: &'static str,
    pub billboard: bool,
    pub max_patch_cycles: u32,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub stages: Vec<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub billboard_slots: Vec<&'static str>,
    pub roster: Vec<RosterRow>,
}

/// `DEBLOATER_ROW` of `page/model.js`.
fn debloater_row() -> RosterRow {
    RosterRow {
        role: "Debloater",
        model: "DeepSeek Alibaba (low, read-only)".to_owned(),
        count: 1,
        notes: "Runs after the audit fixes: finds dead code, duplication and slow paths without changing behavior.",
    }
}

pub fn operation_preset(id: PresetId) -> OperationPreset {
    match id {
        PresetId::Low => OperationPreset {
            id: PresetId::Low,
            label: "Low",
            summary: "Small, focused task with up to 2 DeepSeek workers as needed, one auditor and a final debloat step.",
            workers: 2,
            reader: "Gemini / Helium",
            auditor: "GPT-6.3 Astra",
            billboard: false,
            max_patch_cycles: 0,
            stages: Vec::new(),
            billboard_slots: Vec::new(),
            roster: vec![
                RosterRow {
                    role: "Architect",
                    model: "User's harness".to_owned(),
                    count: 1,
                    notes: "Plans the task and reviews the result.",
                },
                RosterRow {
                    role: "Implementor",
                    model: "DeepSeek".to_owned(),
                    count: 2,
                    notes: "Up to 2 workers as needed on scoped files.",
                },
                RosterRow {
                    role: "Reader",
                    model: "Gemini / Helium".to_owned(),
                    count: 1,
                    notes: "Read-only research and context gathering.",
                },
                RosterRow {
                    role: "Auditor",
                    model: "GPT-6.3 Astra".to_owned(),
                    count: 1,
                    notes: "Audits the changes before hand-off.",
                },
                debloater_row(),
            ],
        },
        PresetId::Medium => OperationPreset {
            id: PresetId::Medium,
            label: "Medium",
            summary: "Standard feature work with up to 6 DeepSeek workers as needed, an independent audit and a final debloat step.",
            workers: 6,
            reader: "Gemini / Helium",
            auditor: "GPT-6.3 Astra",
            billboard: false,
            max_patch_cycles: 0,
            stages: Vec::new(),
            billboard_slots: Vec::new(),
            roster: vec![
                RosterRow {
                    role: "Architect",
                    model: "User's harness".to_owned(),
                    count: 1,
                    notes: "Plans the task and reviews the result.",
                },
                RosterRow {
                    role: "Implementor",
                    model: "DeepSeek".to_owned(),
                    count: 6,
                    notes: "Up to 6 workers as needed, working in parallel by area.",
                },
                RosterRow {
                    role: "Reader",
                    model: "Gemini / Helium".to_owned(),
                    count: 1,
                    notes: "Read-only research and context gathering.",
                },
                RosterRow {
                    role: "Auditor",
                    model: "GPT-6.3 Astra".to_owned(),
                    count: 1,
                    notes: "Audits the changes before hand-off.",
                },
                debloater_row(),
            ],
        },
        PresetId::High => OperationPreset {
            id: PresetId::High,
            label: "High",
            summary: "Single-branch multi-model DevOps pipeline with up to 6 DeepSeek workers as needed, a blind billboard, an Opus judge, and a debloat step before push.",
            workers: 6,
            reader: "Gemini Helium (high)",
            auditor: "Opus 5.5 (xhigh)",
            billboard: true,
            max_patch_cycles: 2,
            stages: vec![
                "Plan & Lock",
                "Workers (up to 6)",
                "Compile & Diff",
                "Blind Billboard",
                "Opus Judge",
                "Debloat",
                "Re-Verify & Push",
            ],
            billboard_slots: vec!["GLM-5.4", "Qwen4-Max", "Neon (high)", "Opus 5.5 (xhigh)"],
            roster: vec![
                RosterRow {
                    role: "Orchestrator",
                    model: "Normal Claude (ultracode off)".to_owned(),
                    count: 1,
                    notes: "Coordinates the single-branch run.",
                },
                RosterRow {
                    role: "Architect (Planner)",
                    model: "GPT-6.3 Astra (temporary) → Opus 5.5 (xhigh)".to_owned(),
                    count: 1,
                    notes: "Plans, then locks the implementation directories.",
                },
                RosterRow {
                    role: "Implementation",
                    model: "DeepSeek workers (Alibaba, locked directories)".to_owned(),
                    count: 6,
                    notes: "Up to 6 workers as needed; each writes report.md and scratch/ in its locked directory.",
                },
                RosterRow {
                    role: "Compiler / Gate",
                    model: "Gemini Helium (high)".to_owned(),
                    count: 1,
                    notes: "Verifies reports against raw combined.diff and test output.",
                },
                RosterRow {
                    role: "Blind Billboard",
                    model: "GLM-5.4 · Qwen4-Max · Opus 5.5 (xhigh) · Neon (high)".to_owned(),
                    count: 4,
                    notes: "Read-isolated model families until all 4 slots lock in.",
                },
                RosterRow {
                    role: "Final Judge",
                    model: "Opus 5.5 (xhigh)".to_owned(),
                    count: 1,
                    notes: "Unlocks billboard, reconciles accept/reject/defer, dispatches blocking fixes, hard cap 2 patch cycles.",
                },
                debloater_row(),
            ],
        },
    }
}

/// `presetDefaultRoleLabel` with the saved settings: the test writer follows a changed worker.
pub fn preset_role_label(
    preset: Option<PresetId>,
    key: RoleKey,
    settings: &HubSettings,
) -> Cow<'static, str> {
    if key == RoleKey::TestWriter
        && let Some(worker) = settings.role(RoleKey::Worker)
    {
        return format!("{} · inherits worker", worker.display_label()).into();
    }
    preset_default_role_label(preset, key).into()
}

/// `presetDefaultRoleLabel`. `None` is an unknown or unset preset and uses the High defaults.
pub fn preset_default_role_label(preset: Option<PresetId>, key: RoleKey) -> &'static str {
    let low_or_medium = matches!(preset, Some(PresetId::Low) | Some(PresetId::Medium));
    match key {
        RoleKey::Worker => "DeepSeek Alibaba · high",
        RoleKey::Reader => "Gemini / Helium",
        RoleKey::Auditor => {
            if low_or_medium {
                "GPT-6.3 Astra · high"
            } else {
                "Opus 5.5 · xhigh"
            }
        }
        RoleKey::Architect => {
            if low_or_medium {
                "User's harness"
            } else {
                "GPT-6.3 Astra → Opus 5.5 · xhigh"
            }
        }
        RoleKey::Orchestrator => "Normal Claude · ultracode off",
        RoleKey::Compiler => "Gemini Helium · high",
        RoleKey::BillboardGlm => "GLM-5.4 · high",
        RoleKey::BillboardQwen => "Qwen4-Max · high",
        RoleKey::BillboardOpus => "Opus 5.5 · xhigh",
        RoleKey::BillboardNeon => "Neon · high",
        RoleKey::TestWriter => "DeepSeek Alibaba · high",
        RoleKey::Debloater => "DeepSeek Alibaba · low (read-only)",
    }
}

/// `resolveBillboardSlotLabels`, in glm, qwen, opus, neon order.
pub fn resolve_billboard_slot_labels(settings: &HubSettings) -> [String; 4] {
    let label_for = |key: RoleKey, fallback: &str| {
        settings
            .role(key)
            .map(|override_value| override_value.display_label())
            .unwrap_or_else(|| fallback.to_owned())
    };
    [
        label_for(RoleKey::BillboardGlm, "GLM-5.4"),
        label_for(RoleKey::BillboardQwen, "Qwen4-Max"),
        label_for(RoleKey::BillboardOpus, "Opus 5.5 (xhigh)"),
        label_for(RoleKey::BillboardNeon, "Neon (high)"),
    ]
}

/// `resolvePresetRoster`: the preset's rows with every saved override applied. Empty without a preset.
pub fn resolve_preset_roster(preset: Option<PresetId>, settings: &HubSettings) -> Vec<RosterRow> {
    let Some(id) = preset else {
        return Vec::new();
    };
    let role_label = |key: RoleKey| {
        settings
            .role(key)
            .map(|override_value| override_value.display_label())
            .unwrap_or_default()
    };
    let worker_label = role_label(RoleKey::Worker);
    let reader_label = role_label(RoleKey::Reader);
    let auditor_label = role_label(RoleKey::Auditor);
    let architect_label = role_label(RoleKey::Architect);
    let orchestrator_label = role_label(RoleKey::Orchestrator);
    let compiler_label = role_label(RoleKey::Compiler);
    let debloater_label = role_label(RoleKey::Debloater);
    let billboard_active = [
        RoleKey::BillboardGlm,
        RoleKey::BillboardQwen,
        RoleKey::BillboardOpus,
        RoleKey::BillboardNeon,
    ]
    .iter()
    .any(|key| settings.role(*key).is_some());
    let billboard_label = if billboard_active {
        resolve_billboard_slot_labels(settings).join(" · ")
    } else {
        String::new()
    };

    let mut preset = operation_preset(id);
    for row in &mut preset.roster {
        let model =
            if !worker_label.is_empty() && matches!(row.role, "Implementor" | "Implementation") {
                Some(&worker_label)
            } else if !reader_label.is_empty() && row.role == "Reader" {
                Some(&reader_label)
            } else if !auditor_label.is_empty() && matches!(row.role, "Auditor" | "Final Judge") {
                Some(&auditor_label)
            } else if !architect_label.is_empty()
                && matches!(row.role, "Architect" | "Architect (Planner)")
            {
                Some(&architect_label)
            } else if !orchestrator_label.is_empty() && row.role == "Orchestrator" {
                Some(&orchestrator_label)
            } else if !compiler_label.is_empty() && row.role == "Compiler / Gate" {
                Some(&compiler_label)
            } else if !debloater_label.is_empty() && row.role == "Debloater" {
                Some(&debloater_label)
            } else if !billboard_label.is_empty() && row.role == "Blind Billboard" {
                Some(&billboard_label)
            } else {
                None
            };
        if let Some(model) = model {
            row.model = model.clone();
        }
    }
    preset.roster
}
