//! The Presets & Pipeline page: preset cards, the twelve role model overrides, the selected preset
//! roster, and the High pipeline run board, ported from `renderPresetsView` in `page/views.js`.

use crate::theme::Palette;
use eframe::egui::{
    self, Align, Align2, Color32, CornerRadius, FontId, Layout, Margin, RichText, ScrollArea,
    Sense, Stroke, TextWrapMode,
};
use hub_protocol::{
    HubSettings, PresetId, Profile, RoleKey, RoleOverride, RosterRow, StageState, operation_preset,
    pipeline_run_key, preset_role_label, resolve_billboard_slot_labels, resolve_pipeline_stages,
    resolve_preset_roster,
};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_CONTENT_WIDTH: f32 = 980.0;
const TOP_CORNERS: CornerRadius = CornerRadius {
    nw: 6,
    ne: 6,
    sw: 0,
    se: 0,
};
const CORE_ROLE_KEYS: [RoleKey; 3] = [RoleKey::Worker, RoleKey::Reader, RoleKey::Auditor];
const PIPELINE_ROLE_KEYS: [RoleKey; 3] =
    [RoleKey::Architect, RoleKey::Orchestrator, RoleKey::Compiler];
const SPECIALIST_ROLE_KEYS: [RoleKey; 2] = [RoleKey::TestWriter, RoleKey::Debloater];
const BILLBOARD_ROLE_KEYS: [RoleKey; 4] = [
    RoleKey::BillboardGlm,
    RoleKey::BillboardQwen,
    RoleKey::BillboardOpus,
    RoleKey::BillboardNeon,
];
const EXTENDED_ROLE_KEYS: [RoleKey; 9] = [
    RoleKey::Architect,
    RoleKey::Orchestrator,
    RoleKey::Compiler,
    RoleKey::TestWriter,
    RoleKey::Debloater,
    RoleKey::BillboardGlm,
    RoleKey::BillboardQwen,
    RoleKey::BillboardOpus,
    RoleKey::BillboardNeon,
];
const EXTRA_CARD_ROLE_KEYS: [RoleKey; 8] = [
    RoleKey::Architect,
    RoleKey::Orchestrator,
    RoleKey::TestWriter,
    RoleKey::Debloater,
    RoleKey::BillboardGlm,
    RoleKey::BillboardQwen,
    RoleKey::BillboardOpus,
    RoleKey::BillboardNeon,
];

/// What the page asks the window to do after this frame.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Action {
    /// A settings patch to send through `POST /settings`.
    pub patch: Option<serde_json::Value>,
    pub refresh_models: bool,
    pub refresh_pipeline: bool,
}

/// Interaction state that outlives a frame.
#[derive(Debug, Default)]
pub struct Page {
    /// Mirrors `presetRolesDetailsOpen` in `views.js`: `None` follows the default open rule.
    roles_open: Option<bool>,
    selected_run_key: Option<String>,
    template_choice: Option<String>,
    saving: bool,
}

impl Page {
    pub(super) fn set_saving(&mut self, saving: bool) {
        self.saving = saving;
    }

    /// Draw the page for one frame. `models` and `pipeline` are the raw `GET /models` and
    /// `GET /pipeline` JSON values.
    pub fn show(
        &mut self,
        ui: &mut egui::Ui,
        palette: &crate::theme::Palette,
        settings: &hub_protocol::HubSettings,
        models: Option<&serde_json::Value>,
        pipeline: Option<&serde_json::Value>,
        loading_models: bool,
        loading_pipeline: bool,
        models_error: Option<&str>,
        error: Option<&str>,
    ) -> Action {
        let mut action = Action::default();
        let now_ms = now_unix_ms();
        let active_preset = settings.preset;
        let catalog = parse_model_catalog(models);
        let templates = parse_templates(pipeline);
        let models_has_error = models_error
            .map(str::trim)
            .is_some_and(|text| !text.is_empty())
            || models
                .and_then(Value::as_object)
                .and_then(|object| object.get("error"))
                .is_some_and(js_truthy);

        egui::Frame::new()
            .fill(palette.bg)
            .inner_margin(Margin::ZERO)
            .show(ui, |ui| {
                ScrollArea::vertical()
                    .id_salt("presets_page_scroll")
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        egui::Frame::new()
                            .inner_margin(Margin {
                                left: 28,
                                right: 28,
                                top: 24,
                                bottom: 40,
                            })
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                let full_width = ui.available_width();
                                let content_width = full_width.min(MAX_CONTENT_WIDTH);
                                let side = ((full_width - content_width) * 0.5).max(0.0);
                                ui.horizontal_top(|ui| {
                                    ui.spacing_mut().item_spacing.x = 0.0;
                                    ui.add_space(side);
                                    ui.vertical(|ui| {
                                        ui.set_width(content_width);
                                        if let Some(message) = super::settings::error_message(error)
                                        {
                                            super::settings::error_box(ui, palette, message);
                                            ui.add_space(20.0);
                                        }
                                        show_preset_cards(
                                            ui,
                                            palette,
                                            settings,
                                            active_preset,
                                            &mut action,
                                        );
                                        ui.add_space(20.0);
                                        show_template_section(
                                            ui,
                                            palette,
                                            self,
                                            settings,
                                            &templates,
                                            &mut action,
                                        );
                                        show_model_prefs_card(
                                            ui,
                                            palette,
                                            self,
                                            settings,
                                            active_preset,
                                            models,
                                            &catalog,
                                            loading_models,
                                            models_error,
                                            models_has_error,
                                            &mut action,
                                        );
                                        ui.add_space(20.0);
                                        show_roster_section(ui, palette, settings, active_preset);
                                        ui.add_space(20.0);
                                        show_pipeline_section(
                                            ui,
                                            palette,
                                            self,
                                            settings,
                                            pipeline,
                                            loading_pipeline,
                                            now_ms,
                                            &mut action,
                                        );
                                    });
                                });
                            });
                    });
            });

        action
    }
}

// ---------------------------------------------------------------------------
// Preset cards

#[derive(Debug, Clone, Copy)]
struct PresetCardDef {
    id: Option<PresetId>,
    label: &'static str,
    summary: &'static str,
    workers: u32,
    reader: &'static str,
    auditor: &'static str,
    billboard: bool,
}

#[derive(Debug, Default)]
struct PresetCardOverrides {
    worker: String,
    reader: String,
    compiler: String,
    auditor: String,
    extra_count: usize,
}

fn show_preset_cards(
    ui: &mut egui::Ui,
    palette: &Palette,
    settings: &HubSettings,
    active_preset: Option<PresetId>,
    action: &mut Action,
) {
    let overrides = PresetCardOverrides {
        worker: role_override_label(settings, RoleKey::Worker),
        reader: role_override_label(settings, RoleKey::Reader),
        compiler: role_override_label(settings, RoleKey::Compiler),
        auditor: role_override_label(settings, RoleKey::Auditor),
        extra_count: active_override_count(settings, &EXTRA_CARD_ROLE_KEYS),
    };
    let defs = preset_card_defs();
    let columns = preset_card_columns(ui.available_width());
    let mut chosen: Option<Option<PresetId>> = None;

    ui.scope(|ui| {
        ui.spacing_mut().item_spacing = egui::vec2(12.0, 12.0);
        for chunk in defs.chunks(columns) {
            ui.columns(columns, |columns_ui| {
                for (slot, def) in chunk.iter().enumerate() {
                    let active = active_preset == def.id;
                    if preset_card(&mut columns_ui[slot], palette, def, active, &overrides) {
                        chosen = Some(def.id);
                    }
                }
            });
        }
    });

    if let Some(id) = chosen {
        add_patch_setting(action, "preset", preset_value(id));
    }
}

fn preset_card_defs() -> [PresetCardDef; 4] {
    let card = |id: PresetId| {
        let preset = operation_preset(id);
        PresetCardDef {
            id: Some(id),
            label: preset.label,
            summary: preset.summary,
            workers: preset.workers,
            reader: preset.reader,
            auditor: preset.auditor,
            billboard: preset.billboard,
        }
    };
    [
        PresetCardDef {
            id: None,
            label: "None (Unset)",
            summary: "No default preset. Pick an operation scale per task, or choose one below.",
            workers: 0,
            reader: "",
            auditor: "",
            billboard: false,
        },
        card(PresetId::Low),
        card(PresetId::Medium),
        card(PresetId::High),
    ]
}

fn preset_card(
    ui: &mut egui::Ui,
    palette: &Palette,
    def: &PresetCardDef,
    active: bool,
    overrides: &PresetCardOverrides,
) -> bool {
    let width = ui.available_width();
    let frame = egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(
            if active { 1.5 } else { 1.0 },
            if active {
                palette.accent
            } else {
                palette.border
            },
        ))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin::same(14))
        .show(ui, |ui| {
            ui.set_width((width - 28.0).max(80.0));
            ui.set_min_height(138.0);
            ui.spacing_mut().item_spacing = egui::vec2(6.0, 4.0);
            ui.horizontal(|ui| {
                ui.add(
                    egui::Label::new(
                        RichText::new(def.label)
                            .size(14.0)
                            .strong()
                            .color(palette.fg),
                    )
                    .wrap()
                    .selectable(false),
                );
                if active {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        badge(
                            ui,
                            "ACTIVE",
                            palette.accent_soft,
                            palette.border,
                            palette.accent,
                            true,
                        );
                    });
                }
            });
            ui.add_space(4.0);
            ui.add(
                egui::Label::new(
                    RichText::new(def.summary)
                        .size(12.0)
                        .color(palette.fg_muted),
                )
                .wrap()
                .selectable(false),
            );
            ui.add_space(4.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = egui::vec2(4.0, 4.0);
                card_pills(ui, palette, def, overrides);
            });
        });

    let rect = frame.response.rect;
    let response = ui.interact(
        rect,
        ui.make_persistent_id(("preset_card", def.id.map(preset_id_name).unwrap_or("none"))),
        Sense::click(),
    );
    if response.hovered() && !active {
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(6),
            Stroke::new(1.0, palette.border_strong),
            egui::StrokeKind::Inside,
        );
    }
    response.clicked()
}

fn card_pills(
    ui: &mut egui::Ui,
    palette: &Palette,
    def: &PresetCardDef,
    overrides: &PresetCardOverrides,
) {
    if def.workers > 0 {
        let worker_count = format!(
            "Up to {} worker{} as needed",
            def.workers,
            if def.workers == 1 { "" } else { "s" }
        );
        let worker_text = if overrides.worker.is_empty() {
            worker_count
        } else {
            format!("{worker_count} · {}", overrides.worker)
        };
        let worker_kind = if overrides.worker.is_empty() {
            PillKind::Workers
        } else {
            PillKind::Override
        };
        pill(ui, palette, &worker_text, worker_kind);

        if def.billboard {
            let compiler = if overrides.compiler.is_empty() {
                def.reader
            } else {
                overrides.compiler.as_str()
            };
            let kind = if overrides.compiler.is_empty() {
                PillKind::Default
            } else {
                PillKind::Override
            };
            pill(ui, palette, &format!("Compiler: {compiler}"), kind);
        } else {
            let reader = if overrides.reader.is_empty() {
                def.reader
            } else {
                overrides.reader.as_str()
            };
            let kind = if overrides.reader.is_empty() {
                PillKind::Default
            } else {
                PillKind::Override
            };
            pill(ui, palette, &format!("Reader: {reader}"), kind);
        }

        let auditor = if overrides.auditor.is_empty() {
            def.auditor
        } else {
            overrides.auditor.as_str()
        };
        let kind = if overrides.auditor.is_empty() {
            PillKind::Default
        } else {
            PillKind::Override
        };
        pill(ui, palette, &format!("Auditor: {auditor}"), kind);
        if def.billboard {
            pill(ui, palette, "Blind Billboard", PillKind::Billboard);
        }
    } else {
        let has_overrides = !overrides.worker.is_empty()
            || !overrides.reader.is_empty()
            || !overrides.auditor.is_empty()
            || overrides.extra_count > 0;
        if !has_overrides {
            pill(ui, palette, "No default orchestration", PillKind::Default);
        } else {
            if !overrides.worker.is_empty() {
                pill(
                    ui,
                    palette,
                    &format!("Worker: {}", overrides.worker),
                    PillKind::Override,
                );
            }
            if !overrides.reader.is_empty() {
                pill(
                    ui,
                    palette,
                    &format!("Reader: {}", overrides.reader),
                    PillKind::Override,
                );
            }
            if !overrides.auditor.is_empty() {
                pill(
                    ui,
                    palette,
                    &format!("Auditor: {}", overrides.auditor),
                    PillKind::Override,
                );
            }
            if overrides.extra_count > 0 {
                pill(
                    ui,
                    palette,
                    &format!("+{} more", overrides.extra_count),
                    PillKind::Override,
                );
            }
        }
    }
}

fn preset_card_columns(width: f32) -> usize {
    if !width.is_finite() || width <= 620.0 {
        return 1;
    }
    ((width + 12.0) / (205.0 + 12.0)).floor().clamp(1.0, 4.0) as usize
}

fn preset_id_name(id: PresetId) -> &'static str {
    match id {
        PresetId::Low => "low",
        PresetId::Medium => "medium",
        PresetId::High => "high",
    }
}

fn preset_value(id: Option<PresetId>) -> Value {
    match id {
        Some(id) => serde_json::to_value(id).unwrap_or(Value::Null),
        None => Value::Null,
    }
}

// ---------------------------------------------------------------------------
// Preset templates

/// Ready-made settings: a template sets the preset and every role model in one save.
#[derive(Deserialize)]
pub(crate) struct PresetTemplate {
    id: String,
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

fn show_template_section(
    ui: &mut egui::Ui,
    palette: &Palette,
    page: &mut Page,
    settings: &HubSettings,
    templates: &[PresetTemplate],
    action: &mut Action,
) {
    let wanted = page.template_choice.as_deref();
    let Some(chosen) = templates
        .iter()
        .find(|template| Some(template.id.as_str()) == wanted)
        .or(templates.first())
    else {
        return;
    };
    let show_body = |ui: &mut egui::Ui| {
        ui.spacing_mut().item_spacing = egui::vec2(6.0, 8.0);
        egui::ComboBox::from_id_salt("preset_template")
            .width(ui.available_width().clamp(160.0, 420.0))
            .truncate()
            .selected_text(RichText::new(&chosen.title).size(12.0))
            .show_ui(ui, |ui| {
                for template in templates {
                    let label = RichText::new(&template.title).size(12.0);
                    if ui
                        .selectable_label(template.id == chosen.id, label)
                        .clicked()
                    {
                        page.template_choice = Some(template.id.clone());
                    }
                }
            });
        let summary = RichText::new(&chosen.summary)
            .size(12.0)
            .color(palette.fg_muted);
        ui.add(egui::Label::new(summary).wrap());
        let is_in_use = chosen.is_in_use(settings);
        let label = if is_in_use { "In use" } else { "Use template" };
        let button = egui::Button::new(RichText::new(label).size(11.5));
        if ui.add_enabled(!is_in_use && !page.saving, button).clicked() {
            action.patch = Some(chosen.settings.clone());
        }
    };
    section_card(ui, palette, "Start from a template", |_, _| {}, show_body);
    ui.add_space(20.0);
}

// ---------------------------------------------------------------------------
// Preset Role Models card

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RolePool {
    Workers,
    Auditors,
}

#[derive(Debug, Clone, Copy)]
struct RoleMeta {
    key: RoleKey,
    role: &'static str,
    label: &'static str,
    desc: &'static str,
    pool: RolePool,
}

const ROLE_META: [RoleMeta; 12] = [
    RoleMeta {
        key: RoleKey::Worker,
        role: "worker",
        label: "Preferred Worker (Implementor)",
        desc: "Model used for Implementor workers (up to 2 in Low, up to 6 in Medium and High) as needed.",
        pool: RolePool::Workers,
    },
    RoleMeta {
        key: RoleKey::Reader,
        role: "reader",
        label: "Preferred Reader",
        desc: "Dedicated read-only model for research and context gathering (Low and Medium presets).",
        pool: RolePool::Auditors,
    },
    RoleMeta {
        key: RoleKey::Auditor,
        role: "auditor",
        label: "Preferred Auditor",
        desc: "Model used for the Auditor (Low/Medium) and Final Judge (High) roles.",
        pool: RolePool::Auditors,
    },
    RoleMeta {
        key: RoleKey::Architect,
        role: "architect",
        label: "Architect (Planner)",
        desc: "Planning model for Low, Medium, and High presets.",
        pool: RolePool::Auditors,
    },
    RoleMeta {
        key: RoleKey::Orchestrator,
        role: "orchestrator",
        label: "Orchestrator",
        desc: "Coordinates the High single-branch pipeline.",
        pool: RolePool::Workers,
    },
    RoleMeta {
        key: RoleKey::Compiler,
        role: "compiler",
        label: "Compiler / Gate",
        desc: "Verifies worker reports against combined.diff in the High preset.",
        pool: RolePool::Auditors,
    },
    RoleMeta {
        key: RoleKey::TestWriter,
        role: "test-writer",
        label: "Test Writer",
        desc: "Writes focused regression tests and coverage for auditor findings or requested scope.",
        pool: RolePool::Workers,
    },
    RoleMeta {
        key: RoleKey::Debloater,
        role: "debloater",
        label: "Debloater",
        desc: "Simplifies dead code, duplication, and redundant branches while preserving behavior. Runs read-only unless the caller grants edits.",
        pool: RolePool::Workers,
    },
    RoleMeta {
        key: RoleKey::BillboardGlm,
        role: "billboard-glm",
        label: "Billboard Slot 1 (GLM)",
        desc: "Default: GLM-5.4",
        pool: RolePool::Auditors,
    },
    RoleMeta {
        key: RoleKey::BillboardQwen,
        role: "billboard-qwen",
        label: "Billboard Slot 2 (Qwen)",
        desc: "Default: Qwen4-Max",
        pool: RolePool::Auditors,
    },
    RoleMeta {
        key: RoleKey::BillboardOpus,
        role: "billboard-opus",
        label: "Billboard Slot 3 (Opus)",
        desc: "Default: Opus (xhigh)",
        pool: RolePool::Auditors,
    },
    RoleMeta {
        key: RoleKey::BillboardNeon,
        role: "billboard-neon",
        label: "Billboard Slot 4 (Neon)",
        desc: "Default: Neon (high)",
        pool: RolePool::Auditors,
    },
];

fn role_meta(key: RoleKey) -> &'static RoleMeta {
    ROLE_META
        .iter()
        .find(|meta| meta.key == key)
        .unwrap_or(&ROLE_META[0])
}

fn role_override_label(settings: &HubSettings, key: RoleKey) -> String {
    settings
        .role(key)
        .map(RoleOverride::display_label)
        .unwrap_or_default()
}

fn active_override_count(settings: &HubSettings, keys: &[RoleKey]) -> usize {
    keys.iter()
        .filter(|key| settings.role(**key).is_some())
        .count()
}

fn show_model_prefs_card(
    ui: &mut egui::Ui,
    palette: &Palette,
    page: &mut Page,
    settings: &HubSettings,
    active_preset: Option<PresetId>,
    models: Option<&Value>,
    catalog: &ModelCatalog,
    loading_models: bool,
    models_error: Option<&str>,
    models_has_error: bool,
    action: &mut Action,
) {
    let has_any_override = active_override_count(settings, &RoleKey::ALL) > 0;
    let mut clicked_reset_all = false;
    let mut clicked_refresh_models = false;

    section_card(
        ui,
        palette,
        "Preset Role Models",
        |ui, wide| {
            if wide {
                clicked_refresh_models |= refresh_models_button(ui, loading_models);
                if has_any_override {
                    clicked_reset_all |= reset_all_models_button(ui);
                }
            } else {
                if has_any_override {
                    clicked_reset_all |= reset_all_models_button(ui);
                }
                clicked_refresh_models |= refresh_models_button(ui, loading_models);
            }
        },
        |ui| {
            ui.spacing_mut().item_spacing = egui::vec2(6.0, 8.0);
            render_models_meta(ui, palette, models, loading_models, models_error, catalog);

            let mut first = true;
            for key in CORE_ROLE_KEYS {
                if !first {
                    model_pref_separator(ui);
                }
                first = false;
                role_model_row(
                    ui,
                    palette,
                    role_meta(key),
                    settings,
                    active_preset,
                    catalog,
                    loading_models,
                    models_has_error,
                    action,
                );
            }
            show_extended_roles(
                ui,
                palette,
                page,
                settings,
                active_preset,
                catalog,
                loading_models,
                models_has_error,
                action,
            );
        },
    );

    if clicked_reset_all {
        reset_all_models(page, action);
    }
    if clicked_refresh_models {
        action.refresh_models = true;
    }
}

fn show_extended_roles(
    ui: &mut egui::Ui,
    palette: &Palette,
    page: &mut Page,
    settings: &HubSettings,
    active_preset: Option<PresetId>,
    catalog: &ModelCatalog,
    loading_models: bool,
    models_has_error: bool,
    action: &mut Action,
) {
    let extended_count = active_override_count(settings, &EXTENDED_ROLE_KEYS);
    let default_open = active_preset == Some(PresetId::High) || extended_count > 0;
    let open = page.roles_open.unwrap_or(default_open);
    let mut toggle_clicked = false;

    egui::Frame::new()
        .fill(palette.surface_subtle)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::ZERO)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let summary = egui::Frame::new()
                .inner_margin(Margin::symmetric(12, 9))
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.horizontal(|ui| {
                        ui.add(
                            egui::Label::new(
                                RichText::new(if open { "▾" } else { "▸" })
                                    .size(11.0)
                                    .color(palette.fg_faint),
                            )
                            .selectable(false),
                        );
                        ui.add(
                            egui::Label::new(
                                RichText::new("Preset & High Pipeline Roles")
                                    .size(12.0)
                                    .strong()
                                    .color(palette.fg),
                            )
                            .wrap()
                            .selectable(false),
                        );
                        if extended_count > 0 {
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                badge(
                                    ui,
                                    &format!("{extended_count} customized"),
                                    palette.accent_soft,
                                    palette.accent,
                                    palette.accent,
                                    true,
                                );
                            });
                        }
                    });
                });
            let response = ui.interact(
                summary.response.rect,
                ui.make_persistent_id("preset_roles_details_toggle"),
                Sense::click(),
            );
            if response.clicked() {
                toggle_clicked = true;
            }

            if open {
                ui.separator();
                egui::Frame::new()
                    .fill(palette.surface)
                    .inner_margin(Margin::same(12))
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.spacing_mut().item_spacing = egui::vec2(6.0, 8.0);

                        let mut first = true;
                        for key in PIPELINE_ROLE_KEYS {
                            if !first {
                                model_pref_separator(ui);
                            }
                            first = false;
                            role_model_row(
                                ui,
                                palette,
                                role_meta(key),
                                settings,
                                active_preset,
                                catalog,
                                loading_models,
                                models_has_error,
                                action,
                            );
                        }

                        ui.add_space(4.0);
                        ui.separator();
                        ui.add_space(4.0);
                        model_pref_subhead(
                            ui,
                            palette,
                            "Specialist Roles (Test Writer & Debloater)",
                        );

                        let mut first_specialist = true;
                        for key in SPECIALIST_ROLE_KEYS {
                            if !first_specialist {
                                model_pref_separator(ui);
                            }
                            first_specialist = false;
                            role_model_row(
                                ui,
                                palette,
                                role_meta(key),
                                settings,
                                active_preset,
                                catalog,
                                loading_models,
                                models_has_error,
                                action,
                            );
                        }

                        ui.add_space(4.0);
                        ui.separator();
                        ui.add_space(4.0);
                        model_pref_subhead(ui, palette, "Blind Billboard Slots (High Preset)");

                        let mut first_billboard = true;
                        for key in BILLBOARD_ROLE_KEYS {
                            if !first_billboard {
                                model_pref_separator(ui);
                            }
                            first_billboard = false;
                            role_model_row(
                                ui,
                                palette,
                                role_meta(key),
                                settings,
                                active_preset,
                                catalog,
                                loading_models,
                                models_has_error,
                                action,
                            );
                        }
                    });
            }
        });

    if toggle_clicked {
        page.roles_open = Some(!open);
        ui.ctx().request_repaint();
    }
}

fn model_pref_separator(ui: &mut egui::Ui) {
    ui.add_space(4.0);
    ui.separator();
    ui.add_space(8.0);
}

fn model_pref_subhead(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    ui.add(
        egui::Label::new(
            RichText::new(text.to_uppercase())
                .size(11.0)
                .strong()
                .color(palette.fg_faint),
        )
        .wrap()
        .selectable(false),
    );
}

fn role_model_row(
    ui: &mut egui::Ui,
    palette: &Palette,
    meta: &RoleMeta,
    settings: &HubSettings,
    active_preset: Option<PresetId>,
    catalog: &ModelCatalog,
    loading_models: bool,
    models_has_error: bool,
    action: &mut Action,
) {
    let saved = settings.role(meta.key).cloned();
    let (options, groups) = match meta.pool {
        RolePool::Workers => (&catalog.workers, &catalog.worker_groups),
        RolePool::Auditors => (&catalog.auditors, &catalog.auditor_groups),
    };
    let default_model_label = preset_role_label(active_preset, meta.key, settings);
    let width = ui.available_width();

    if width >= 760.0 {
        let copy_width = (width * 0.42).clamp(240.0, 360.0);
        let controls_width = (width - copy_width - 16.0).max(220.0);
        ui.horizontal_top(|ui| {
            ui.spacing_mut().item_spacing.x = 16.0;
            ui.allocate_ui_with_layout(
                egui::vec2(copy_width, 0.0),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.set_width(copy_width);
                    role_copy(ui, palette, meta);
                },
            );
            ui.allocate_ui_with_layout(
                egui::vec2(controls_width, 0.0),
                Layout::top_down(Align::Min),
                |ui| {
                    ui.set_width(controls_width);
                    role_controls(
                        ui,
                        palette,
                        meta,
                        saved.as_ref(),
                        options,
                        groups,
                        &default_model_label,
                        loading_models,
                        models_has_error,
                        controls_width,
                        action,
                    );
                },
            );
        });
    } else {
        role_copy(ui, palette, meta);
        ui.add_space(6.0);
        let controls_width = width.max(120.0);
        role_controls(
            ui,
            palette,
            meta,
            saved.as_ref(),
            options,
            groups,
            &default_model_label,
            loading_models,
            models_has_error,
            controls_width,
            action,
        );
    }
}

fn role_copy(ui: &mut egui::Ui, palette: &Palette, meta: &RoleMeta) {
    ui.add(
        egui::Label::new(
            RichText::new(meta.label)
                .size(12.5)
                .strong()
                .color(palette.fg),
        )
        .wrap()
        .selectable(false),
    );
    ui.add(
        egui::Label::new(RichText::new(meta.desc).size(11.5).color(palette.fg_muted))
            .wrap()
            .selectable(false),
    );
}

#[derive(Debug, Clone, Copy)]
enum ModelChoice {
    Default,
    Option(usize),
    Saved,
}

#[derive(Debug, Clone)]
enum EffortChoice {
    Default,
    Effort(String),
}

fn role_controls(
    ui: &mut egui::Ui,
    palette: &Palette,
    meta: &RoleMeta,
    saved: Option<&RoleOverride>,
    options: &[ModelOption],
    groups: &[ModelGroup],
    default_label: &str,
    loading_models: bool,
    models_has_error: bool,
    available_width: f32,
    action: &mut Action,
) {
    let saved_key = saved.map(override_base_key);
    let matched_idx = saved_key
        .as_ref()
        .and_then(|key| options.iter().position(|option| &option.key == key));
    let is_fallback = saved.is_some() && matched_idx.is_none();
    let saved_effort = saved
        .and_then(|value| value.effort.as_deref())
        .unwrap_or_default();
    let declared_efforts: &[String] = matched_idx
        .map(|index| options[index].efforts.as_slice())
        .unwrap_or(&[]);
    let show_effort = saved.is_some() && (!declared_efforts.is_empty() || !saved_effort.is_empty());

    let default_model_text = if default_label.is_empty() {
        "Preset default".to_owned()
    } else {
        format!("Preset default ({default_label})")
    };
    let selected_model_text = if let Some(index) = matched_idx {
        options[index].text.clone()
    } else if let Some(saved_override) = saved {
        saved_override.display_label()
    } else {
        default_model_text.clone()
    };

    let extras = (if show_effort { 124.0 } else { 0.0 })
        + (if saved.is_some() { 56.0 } else { 0.0 })
        + (if show_effort || saved.is_some() {
            6.0
        } else {
            0.0
        });
    let extra_gap = if extras > 0.0 { 12.0 } else { 0.0 };
    let model_width = if available_width >= 180.0 + extras + extra_gap {
        (available_width - extras - extra_gap).max(180.0)
    } else {
        available_width.clamp(120.0, 420.0)
    };
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = egui::vec2(6.0, 6.0);

        let combo = egui::ComboBox::from_id_salt(("preset_model", meta.key.setting_name()))
            .width(model_width)
            .height(320.0)
            .truncate()
            .selected_text(selected_model_text.clone())
            .show_ui(ui, |ui| {
                let mut chosen: Option<ModelChoice> = None;
                if ui
                    .selectable_label(
                        saved.is_none(),
                        RichText::new(&default_model_text).size(11.5),
                    )
                    .clicked()
                {
                    chosen = Some(ModelChoice::Default);
                }

                if options.is_empty() {
                    if loading_models {
                        ui.add_enabled(
                            false,
                            egui::Label::new(
                                RichText::new("Loading available models…")
                                    .size(11.5)
                                    .color(palette.fg_faint),
                            )
                            .selectable(false),
                        );
                    } else if !models_has_error {
                        ui.add_enabled(
                            false,
                            egui::Label::new(
                                RichText::new("No models discovered — click Refresh models")
                                    .size(11.5)
                                    .color(palette.fg_faint),
                            )
                            .selectable(false),
                        );
                    }
                }

                if is_fallback
                    && ui
                        .selectable_label(true, RichText::new(&selected_model_text).size(11.5))
                        .on_hover_text("Saved selection (not in the current model list)")
                        .clicked()
                {
                    chosen = Some(ModelChoice::Saved);
                }

                for group in groups {
                    ui.add(
                        egui::Label::new(
                            RichText::new(&group.label)
                                .size(11.0)
                                .strong()
                                .color(palette.fg_faint),
                        )
                        .selectable(false),
                    );
                    for &option_idx in &group.option_indices {
                        let option = &options[option_idx];
                        if ui
                            .selectable_label(
                                matched_idx == Some(option_idx),
                                RichText::new(&option.text).size(11.5),
                            )
                            .on_hover_text(option.text.as_str())
                            .clicked()
                        {
                            chosen = Some(ModelChoice::Option(option_idx));
                        }
                    }
                }
                chosen
            });
        let egui::InnerResponse { response, inner } = combo;
        let _ = response.on_hover_text(selected_model_text.clone());
        if let Some(choice) = inner.flatten() {
            match choice {
                ModelChoice::Default => {
                    if saved.is_some() {
                        add_patch_setting(action, meta.key.setting_name(), Value::Null);
                    }
                }
                ModelChoice::Option(option_idx) => {
                    if matched_idx != Some(option_idx)
                        && let Some(option) = options.get(option_idx)
                    {
                        let keep_effort =
                            saved
                                .and_then(|value| value.effort.as_deref())
                                .filter(|effort| {
                                    option
                                        .efforts
                                        .iter()
                                        .any(|declared| declared.as_str() == *effort)
                                });
                        if let Some(next) = override_from_option(option, keep_effort) {
                            save_override_patch(action, meta.key.setting_name(), &next);
                        }
                    }
                }
                ModelChoice::Saved => {}
            }
        }

        if show_effort {
            let default_effort_text = if let Some(index) = matched_idx {
                let effort_default = options[index].effort_default.as_str();
                if effort_default.is_empty() {
                    "Default effort".to_owned()
                } else {
                    format!("Default effort ({effort_default})")
                }
            } else {
                "Default effort".to_owned()
            };
            let selected_effort_text = if saved_effort.is_empty() {
                default_effort_text.clone()
            } else {
                saved_effort.to_owned()
            };
            let effort_combo =
                egui::ComboBox::from_id_salt(("preset_effort", meta.key.setting_name()))
                    .width(124.0)
                    .truncate()
                    .selected_text(selected_effort_text.clone())
                    .show_ui(ui, |ui| {
                        let mut chosen: Option<EffortChoice> = None;
                        if ui
                            .selectable_label(
                                saved_effort.is_empty(),
                                RichText::new(&default_effort_text).size(11.5),
                            )
                            .clicked()
                        {
                            chosen = Some(EffortChoice::Default);
                        }
                        for effort in declared_efforts {
                            let selected = saved_effort == effort.as_str();
                            if ui
                                .selectable_label(
                                    selected,
                                    RichText::new(effort).size(11.5).monospace(),
                                )
                                .clicked()
                            {
                                chosen = Some(EffortChoice::Effort(effort.clone()));
                            }
                        }
                        if !saved_effort.is_empty()
                            && !declared_efforts
                                .iter()
                                .any(|effort| effort.as_str() == saved_effort)
                            && ui
                                .selectable_label(
                                    true,
                                    RichText::new(saved_effort).size(11.5).monospace(),
                                )
                                .clicked()
                        {
                            chosen = Some(EffortChoice::Effort(saved_effort.to_owned()));
                        }
                        chosen
                    });
            let egui::InnerResponse { response, inner } = effort_combo;
            let _ = response.on_hover_text("Reasoning effort for the preferred model");
            if let Some(choice) = inner.flatten()
                && let Some(saved_override) = saved
            {
                let next_effort = match choice {
                    EffortChoice::Default => None,
                    EffortChoice::Effort(value) => Some(value),
                };
                if next_effort != saved_override.effort {
                    let mut next = saved_override.clone();
                    next.effort = next_effort;
                    save_override_patch(action, meta.key.setting_name(), &next);
                }
            }
        }

        if saved.is_some() {
            let response = ui
                .add(egui::Button::new(RichText::new("Reset").size(11.0)).small())
                .on_hover_text(format!("Reset {} to preset default", meta.role));
            if response.clicked() {
                add_patch_setting(action, meta.key.setting_name(), Value::Null);
            }
        }
    });
}

fn render_models_meta(
    ui: &mut egui::Ui,
    palette: &Palette,
    models: Option<&Value>,
    loading_models: bool,
    models_error: Option<&str>,
    catalog: &ModelCatalog,
) {
    let error = models_error
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .or_else(|| {
            models
                .and_then(Value::as_object)
                .and_then(|object| object.get("error"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
        });

    if let Some(error) = error {
        egui::Frame::new()
            .fill(palette.status_failed_bg)
            .stroke(Stroke::new(1.0, palette.status_failed_border))
            .corner_radius(CornerRadius::same(4))
            .inner_margin(Margin::symmetric(10, 7))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.add(
                    egui::Label::new(
                        RichText::new(format!("Could not discover models: {error}"))
                            .size(11.5)
                            .color(palette.status_failed),
                    )
                    .wrap()
                    .selectable(true),
                );
            });
    } else if loading_models {
        note(ui, palette, "Loading models via list_models…");
    } else if models
        .and_then(Value::as_object)
        .and_then(|object| object.get("generatedAt"))
        .is_some_and(|value| !value.is_null())
    {
        let workers = catalog.workers.len();
        let auditors = catalog.auditors.len();
        let worker_suffix = if workers == 1 { "" } else { "s" };
        let auditor_suffix = if auditors == 1 { "" } else { "s" };
        note(
            ui,
            palette,
            &format!(
                "Discovered {workers} worker model{worker_suffix}, {auditors} auditor model{auditor_suffix} via list_models"
            ),
        );
    } else {
        note(ui, palette, "Models have not been discovered yet.");
    }

    let mut partial_parts: Vec<String> = Vec::new();
    let mut agent_notes: Vec<&str> = Vec::new();
    if let Some(Value::Array(agents)) = models.and_then(|value| value.get("agents")) {
        for entry in agents {
            let Some(object) = entry.as_object() else {
                continue;
            };
            let agent_note = object.get("note").and_then(Value::as_str);
            agent_notes.extend(agent_note.filter(|text| !text.is_empty()));
            let fallback = object.get("fallback") == Some(&Value::Bool(true));
            let failed = object.get("error").is_some_and(js_truthy);
            if !fallback && !failed {
                continue;
            }
            let name = object
                .get("agent")
                .and_then(Value::as_str)
                .filter(|agent| !agent.is_empty())
                .unwrap_or("unknown");
            let mut reasons = Vec::new();
            if fallback {
                reasons.push("fallback");
            }
            if failed {
                reasons.push("failed");
            }
            partial_parts.push(format!("{name} ({})", reasons.join(", ")));
        }
    }
    let small_note = |ui: &mut egui::Ui, text: &str| {
        let text = RichText::new(text).size(11.0).color(palette.fg_faint);
        ui.add(egui::Label::new(text).wrap().selectable(true));
    };
    if !partial_parts.is_empty() {
        small_note(
            ui,
            &format!("Partial discovery: {}.", partial_parts.join(", ")),
        );
    }
    for agent_note in agent_notes {
        small_note(ui, agent_note);
    }
}

// ---------------------------------------------------------------------------
// Model catalog

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ModelOption {
    base: RoleOverride,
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

fn save_override_patch(action: &mut Action, key: &str, value: &RoleOverride) {
    if let Ok(serialized) = serde_json::to_value(value)
        && matches!(RoleOverride::from_value(&serialized), Ok(Some(_)))
    {
        add_patch_setting(action, key, serialized);
    }
}

// ---------------------------------------------------------------------------
// Roster section

fn show_roster_section(
    ui: &mut egui::Ui,
    palette: &Palette,
    settings: &HubSettings,
    active_preset: Option<PresetId>,
) {
    let detail_id = active_preset.unwrap_or(PresetId::High);
    let detail_preset = operation_preset(detail_id);
    let title = match active_preset {
        Some(id) => format!("Selected Preset Roster — {}", operation_preset(id).label),
        None => "Preset Roster — High Preview".to_owned(),
    };

    section_card(
        ui,
        palette,
        &title,
        |_, _| {},
        |ui| {
            ui.spacing_mut().item_spacing = egui::vec2(6.0, 8.0);
            if active_preset.is_none() {
                note(
                    ui,
                    palette,
                    "No preset is active. The High roster is shown for reference.",
                );
            }
            note(ui, palette, detail_preset.summary);
            let rows = resolve_preset_roster(Some(detail_id), settings);
            roster_table(ui, palette, &rows, &detail_preset.roster, detail_id);
        },
    );
}

fn roster_table(
    ui: &mut egui::Ui,
    palette: &Palette,
    rows: &[RosterRow],
    defaults: &[RosterRow],
    detail_id: PresetId,
) {
    let available = ui.available_width();
    let role_width = 150.0;
    let model_width = 270.0;
    let count_width = 64.0;
    let gap = 10.0;
    let notes_width = (available - role_width - model_width - count_width - gap * 4.0).max(240.0);
    let total_width = role_width + model_width + count_width + notes_width + gap * 4.0;

    ScrollArea::horizontal()
        .id_salt(("preset_roster_scroll", preset_id_name(detail_id)))
        .auto_shrink([false, true])
        .show(ui, |ui| {
            ui.set_min_width(total_width);
            egui::Grid::new("preset_roster_grid")
                .num_columns(4)
                .striped(true)
                .spacing(egui::vec2(gap, 4.0))
                .show(ui, |ui| {
                    table_header(ui, palette, "Role", role_width);
                    table_header(ui, palette, "Model", model_width);
                    table_header(ui, palette, "Capacity", count_width);
                    table_header(ui, palette, "Notes", notes_width);
                    ui.end_row();

                    for (index, row) in rows.iter().enumerate() {
                        let overridden = defaults
                            .get(index)
                            .is_some_and(|default_row| row.model != default_row.model);
                        table_cell(ui, role_width, |ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(row.role)
                                        .size(12.0)
                                        .strong()
                                        .color(palette.fg),
                                )
                                .wrap()
                                .selectable(true),
                            );
                        });
                        table_cell(ui, model_width, |ui| {
                            let mut rich = RichText::new(&row.model).monospace().size(11.0).color(
                                if overridden {
                                    palette.accent
                                } else {
                                    palette.fg
                                },
                            );
                            if overridden {
                                rich = rich.strong();
                            }
                            ui.add(egui::Label::new(rich).wrap().selectable(true));
                        });
                        table_cell(ui, count_width, |ui| {
                            let variable_capacity =
                                matches!(row.role, "Implementor" | "Implementation");
                            let count_text = if variable_capacity {
                                format!("Up to {}", row.count)
                            } else {
                                row.count.to_string()
                            };
                            ui.add(
                                egui::Label::new(
                                    RichText::new(count_text)
                                        .monospace()
                                        .size(11.0)
                                        .color(palette.fg),
                                )
                                .selectable(false),
                            );
                        });
                        table_cell(ui, notes_width, |ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(row.notes).size(11.5).color(palette.fg_muted),
                                )
                                .wrap()
                                .selectable(true),
                            );
                        });
                        ui.end_row();
                    }
                });
        });
}

// ---------------------------------------------------------------------------
// High pipeline section

const WORKSPACE_TREE: &str = "temporary/
└── run_01/
    ├── task_spec.md
    ├── locks.json
    ├── worker_01/
    │   ├── report.md
    │   └── scratch/
    ├── worker_02/ ... worker_06/  (up to 6 workers as needed)
    ├── compiled_brief.md
    ├── combined.diff
    └── billboard/
        ├── note_glm.md
        ├── note_qwen.md
        ├── note_neon.md
        ├── note_opus.md
        └── final_verdict.md";

const GUARDRAILS: [(&str, &str); 4] = [
    (
        "Stale-lock timeout",
        "Every lock in locks.json expires after a short TTL so a dead worker cannot block the pipeline forever.",
    ),
    (
        "Diff over prose",
        "Workers are judged on the raw combined.diff and test output, never their report summaries.",
    ),
    (
        "Enforced blindness",
        "Billboard slots stay read-isolated and hidden until all 4 models have locked in their findings.",
    ),
    (
        "Evidence-gated + 2-cycle cap",
        "Opus can only accept, reject, or defer with evidence, and re-verification is capped at 2 patch cycles before escalation.",
    ),
];

#[derive(Debug)]
pub(crate) struct PipelineRunRef<'a> {
    pub(crate) key: String,
    pub(crate) id: String,
    pub(crate) run: &'a Value,
}

fn show_pipeline_section(
    ui: &mut egui::Ui,
    palette: &Palette,
    page: &mut Page,
    settings: &HubSettings,
    pipeline: Option<&Value>,
    loading_pipeline: bool,
    now_ms: f64,
    action: &mut Action,
) {
    let mut clicked_refresh = false;
    section_card(
        ui,
        palette,
        "High Pipeline & Blind Billboard Board",
        |ui, _wide| {
            clicked_refresh = pipeline_refresh_button(ui, loading_pipeline);
        },
        |ui| {
            ui.spacing_mut().item_spacing = egui::vec2(6.0, 8.0);
            let runs = collect_pipeline_runs(pipeline);
            if runs.is_empty() {
                render_pipeline_explainer(ui, palette);
                return;
            }

            let active_run_id = pipeline
                .and_then(Value::as_object)
                .and_then(|record| record.get("activeRunId"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty());
            let mut chosen_idx =
                choose_run_index(&runs, page.selected_run_key.as_deref(), active_run_id);
            if let Some(index) = chosen_idx {
                let key = runs[index].key.clone();
                if page.selected_run_key.as_deref() != Some(key.as_str()) {
                    page.selected_run_key = Some(key);
                }
            }
            let show_folders = pipeline_show_folders(&runs);

            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = egui::vec2(6.0, 6.0);
                for (index, run) in runs.iter().enumerate() {
                    let active = chosen_idx == Some(index);
                    let label = run_pill_label(run, show_folders);
                    let button = egui::Button::selectable(
                        active,
                        RichText::new(label).monospace().size(11.0),
                    )
                    .corner_radius(CornerRadius::same(10));
                    if ui.add(button).clicked() {
                        page.selected_run_key = Some(run.key.clone());
                        chosen_idx = Some(index);
                    }
                }
                if let Some(index) = chosen_idx {
                    let max_cycles = operation_preset(PresetId::High).max_patch_cycles;
                    let (cycle, escalated) = run_patch_cycle(runs[index].run, max_cycles);
                    let badge_text = if escalated {
                        "Escalated".to_owned()
                    } else {
                        format!("Cycle {cycle} / {max_cycles}")
                    };
                    let (fill, stroke, color) = if escalated {
                        (
                            palette.status_failed_bg,
                            palette.status_failed_border,
                            palette.status_failed,
                        )
                    } else {
                        (palette.surface_subtle, palette.border, palette.fg_muted)
                    };
                    badge(ui, &badge_text, fill, stroke, color, true);
                }
            });

            if let Some(index) = chosen_idx
                && let Some(run) = runs.get(index)
            {
                ui.add_space(10.0);
                render_pipeline_run(ui, palette, run.run, &run.id, settings, now_ms);
            }
        },
    );

    if clicked_refresh {
        action.refresh_pipeline = true;
    }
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

fn choose_run_index(
    runs: &[PipelineRunRef<'_>],
    selected: Option<&str>,
    active_run_id: Option<&str>,
) -> Option<usize> {
    if runs.is_empty() {
        return None;
    }
    if let Some(selected) = selected
        && let Some(index) = runs.iter().position(|run| run.key == selected)
    {
        return Some(index);
    }
    if let Some(active) = active_run_id
        && let Some(index) = runs
            .iter()
            .position(|run| run.key == active || run.id == active)
    {
        return Some(index);
    }
    Some(0)
}

fn pipeline_show_folders(runs: &[PipelineRunRef<'_>]) -> bool {
    let mut folders = HashSet::new();
    for run in runs {
        if let Some(folder) = run
            .run
            .get("folder")
            .and_then(Value::as_str)
            .filter(|folder| !folder.is_empty())
        {
            folders.insert(folder);
        }
    }
    folders.len() > 1
}

fn run_pill_label(run: &PipelineRunRef<'_>, show_folders: bool) -> String {
    let mut label = run.id.clone();
    if show_folders
        && let Some(folder) = run.run.get("folder")
        && js_truthy(folder)
    {
        let folder_text = value_to_js_string(folder);
        if !folder_text.is_empty() {
            label.push_str("  ");
            label.push_str(&folder_text);
        }
    }
    label
}

fn run_patch_cycle(run: &Value, max_cycles: u32) -> (u64, bool) {
    let object = run.as_object();
    let raw = object
        .and_then(|record| first_non_null_keys(record, &["patchCycle", "cycle"]))
        .unwrap_or(&Value::Null);
    let cycle_float = finite_number(raw)
        .map(|cycle| cycle.max(0.0).floor())
        .unwrap_or(0.0);
    let cycle = if cycle_float >= u64::MAX as f64 {
        u64::MAX
    } else {
        cycle_float as u64
    };
    let escalated = object
        .and_then(|record| record.get("escalated"))
        .is_some_and(js_truthy)
        || cycle_float > f64::from(max_cycles);
    (cycle, escalated)
}

fn render_pipeline_run(
    ui: &mut egui::Ui,
    palette: &Palette,
    run: &Value,
    run_id: &str,
    settings: &HubSettings,
    now_ms: f64,
) {
    let preset = operation_preset(PresetId::High);
    let (stages, states) = shown_run_stages(run, &preset.stages);
    render_stepper(ui, palette, &stages, &states);
    ui.add_space(12.0);

    let raw_locks = run
        .as_object()
        .and_then(|object| first_non_null_keys(object, &["locks", "folderLocks", "folder_locks"]));
    let locks = normalize_locks(raw_locks, now_ms);
    render_locks(ui, palette, run_id, &locks);
    if locks.iter().any(|lock| lock.ttl.expires_at.is_some()) {
        ui.ctx().request_repaint_after(Duration::from_secs(1));
    }
    ui.add_space(12.0);

    let board = resolve_billboard(Some(run), settings);
    render_billboard(ui, palette, &board);
}

/// The stages of a run and their states. A run from before the debloat step skipped it and does not show it.
fn shown_run_stages(run: &Value, stages: &[&'static str]) -> (Vec<&'static str>, Vec<StageState>) {
    let has_debloat = !run.get("debloat").is_some_and(Value::is_null);
    stages
        .iter()
        .copied()
        .zip(resolve_run_stages(run))
        .filter(|(name, _)| has_debloat || *name != "Debloat")
        .unzip()
}

fn resolve_run_stages(run: &Value) -> [StageState; 7] {
    let object = run.as_object();
    let stage = object.and_then(|record| {
        first_non_null_keys(record, &["stage", "currentStage", "current_stage", "phase"])
    });
    let status = object
        .and_then(|record| record.get("status"))
        .filter(|value| !value.is_null());
    resolve_pipeline_stages(
        stage.and_then(Value::as_str),
        status.and_then(Value::as_str),
    )
}

fn render_stepper(
    ui: &mut egui::Ui,
    palette: &Palette,
    stages: &[&'static str],
    states: &[StageState],
) {
    let available = ui.available_width();
    let columns = if available.is_finite() && available >= 720.0 {
        6
    } else {
        2
    };
    for chunk_start in (0..stages.len()).step_by(columns) {
        let chunk_len = (stages.len() - chunk_start).min(columns);
        ui.columns(columns, |columns_ui| {
            for (offset, column) in columns_ui.iter_mut().take(chunk_len).enumerate() {
                let index = chunk_start + offset;
                let state = states.get(index).copied().unwrap_or(StageState::Pending);
                stage_tile(column, palette, index, stages[index], state);
            }
        });
    }
}

fn stage_tile(ui: &mut egui::Ui, palette: &Palette, index: usize, name: &str, state: StageState) {
    let (fill, stroke, text_color, index_fill, index_border, index_text_color) = match state {
        StageState::Done => (
            palette.surface,
            palette.status_done,
            palette.fg,
            palette.status_done,
            palette.status_done,
            palette.accent_fg,
        ),
        StageState::Active => (
            palette.accent_soft,
            palette.accent,
            palette.fg,
            palette.accent,
            palette.accent,
            palette.accent_fg,
        ),
        StageState::Failed => (
            palette.status_failed_bg,
            palette.status_failed_border,
            palette.status_failed,
            palette.status_failed,
            palette.status_failed,
            palette.accent_fg,
        ),
        StageState::Pending => (
            palette.surface_subtle,
            palette.border,
            palette.fg_muted,
            palette.surface,
            palette.border,
            palette.fg_faint,
        ),
    };

    let response = egui::Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0, stroke))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::symmetric(8, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.set_min_height(24.0);
            ui.horizontal_top(|ui| {
                let (circle_rect, _) =
                    ui.allocate_exact_size(egui::vec2(15.0, 15.0), Sense::hover());
                ui.painter()
                    .circle_filled(circle_rect.center(), 7.0, index_fill);
                ui.painter().circle_stroke(
                    circle_rect.center(),
                    7.0,
                    Stroke::new(1.0, index_border),
                );
                let index_label = if state == StageState::Done {
                    "✓".to_owned()
                } else {
                    (index + 1).to_string()
                };
                ui.painter().text(
                    circle_rect.center(),
                    Align2::CENTER_CENTER,
                    index_label,
                    FontId::monospace(9.5),
                    index_text_color,
                );

                let name_width = ui.available_width().max(20.0);
                ui.allocate_ui_with_layout(
                    egui::vec2(name_width, 0.0),
                    Layout::top_down(Align::Min),
                    |ui| {
                        ui.set_width(name_width);
                        let mut rich = RichText::new(name).size(11.0).color(text_color);
                        if state == StageState::Active {
                            rich = rich.strong();
                        }
                        ui.add(egui::Label::new(rich).wrap().selectable(false));
                    },
                );
            });
        });
    let _ = response
        .response
        .on_hover_text(format!("{name} — {}", stage_state_label(state)));
}

fn stage_state_label(state: StageState) -> &'static str {
    match state {
        StageState::Done => "done",
        StageState::Active => "active",
        StageState::Pending => "pending",
        StageState::Failed => "failed",
    }
}

// ---------------------------------------------------------------------------
// Locks

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LockTtl {
    pub(crate) expired: bool,
    pub(crate) text: String,
    expires_at: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct FolderLock {
    pub(crate) worker: String,
    pub(crate) paths: Vec<String>,
    pub(crate) ttl: LockTtl,
}

fn render_locks(ui: &mut egui::Ui, palette: &Palette, run_id: &str, locks: &[FolderLock]) {
    let file_note = format!("temporary/{run_id}/locks.json");
    header_row(ui, palette, "Active Folder Locks", false, |ui, _wide| {
        ui.add(
            egui::Label::new(
                RichText::new(&file_note)
                    .monospace()
                    .size(10.5)
                    .color(palette.fg_faint),
            )
            .wrap()
            .selectable(true),
        );
    });
    ui.add_space(8.0);

    if locks.is_empty() {
        egui::Frame::new()
            .fill(palette.surface_subtle)
            .stroke(Stroke::new(1.0, palette.border))
            .corner_radius(CornerRadius::same(4))
            .inner_margin(Margin::symmetric(12, 10))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                note(ui, palette, "No active locks recorded for this run.");
            });
        return;
    }

    let available = ui.available_width();
    let worker_width = 140.0;
    let ttl_width = 110.0;
    let gap = 10.0;
    let paths_width = (available - worker_width - ttl_width - gap * 3.0).max(280.0);
    let total_width = worker_width + ttl_width + paths_width + gap * 3.0;

    ScrollArea::horizontal()
        .id_salt(("locks_scroll", run_id))
        .auto_shrink([false, true])
        .show(ui, |ui| {
            ui.set_min_width(total_width);
            egui::Grid::new(("locks_grid", run_id))
                .num_columns(3)
                .striped(true)
                .spacing(egui::vec2(gap, 4.0))
                .show(ui, |ui| {
                    table_header(ui, palette, "Worker ID", worker_width);
                    table_header(ui, palette, "Locked paths", paths_width);
                    table_header(ui, palette, "TTL", ttl_width);
                    ui.end_row();

                    for lock in locks {
                        table_cell(ui, worker_width, |ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(&lock.worker)
                                        .monospace()
                                        .size(11.0)
                                        .color(palette.fg),
                                )
                                .wrap()
                                .selectable(true),
                            );
                        });
                        table_cell(ui, paths_width, |ui| {
                            if lock.paths.is_empty() {
                                ui.add(
                                    egui::Label::new(
                                        RichText::new("—").size(11.0).color(palette.fg_faint),
                                    )
                                    .selectable(false),
                                );
                            } else {
                                ui.horizontal_wrapped(|ui| {
                                    ui.spacing_mut().item_spacing = egui::vec2(3.0, 3.0);
                                    for path in &lock.paths {
                                        lock_path_chip(ui, palette, path, paths_width);
                                    }
                                });
                            }
                        });
                        table_cell(ui, ttl_width, |ui| {
                            let (fill, stroke, color, strong) = if lock.ttl.expired {
                                (
                                    palette.status_failed_bg,
                                    palette.status_failed_border,
                                    palette.status_failed,
                                    true,
                                )
                            } else if lock.ttl.text == "—" {
                                (
                                    palette.surface_subtle,
                                    palette.border,
                                    palette.fg_faint,
                                    false,
                                )
                            } else {
                                (
                                    palette.status_warn_bg,
                                    palette.status_warn_border,
                                    palette.status_warn,
                                    true,
                                )
                            };
                            let mut rich = RichText::new(&lock.ttl.text)
                                .monospace()
                                .size(10.5)
                                .color(color);
                            if strong {
                                rich = rich.strong();
                            }
                            badge_with_rich(ui, rich, fill, stroke, TextWrapMode::Extend);
                        });
                        ui.end_row();
                    }
                });
        });
}

fn lock_path_chip(ui: &mut egui::Ui, palette: &Palette, path: &str, max_width: f32) {
    egui::Frame::new()
        .fill(palette.code_bg)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(3))
        .inner_margin(Margin::symmetric(5, 1))
        .show(ui, |ui| {
            ui.set_max_width((max_width - 12.0).max(48.0));
            ui.add(
                egui::Label::new(RichText::new(path).monospace().size(10.5).color(palette.fg))
                    .wrap()
                    .selectable(true),
            );
        });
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
                expires_at: None,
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
            expires_at: None,
        };
    };
    let (expired, text) = format_lock_ttl(Some(expires_at - now_ms));
    LockTtl {
        expired,
        text,
        expires_at: Some(expires_at),
    }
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

fn render_billboard(ui: &mut egui::Ui, palette: &Palette, board: &BillboardView) {
    header_row(ui, palette, "Blind Billboard", false, |ui, wide| {
        if board.unlocked {
            if wide {
                count_badge(ui, palette, &format!("Blocking: {}", board.blocking));
                count_badge(ui, palette, &format!("Findings: {}", board.findings));
            } else {
                count_badge(ui, palette, &format!("Findings: {}", board.findings));
                count_badge(ui, palette, &format!("Blocking: {}", board.blocking));
            }
        } else {
            ui.add(
                egui::Label::new(
                    RichText::new(format!(
                        "{} / {} locked",
                        board.locked_count,
                        board.expected.len()
                    ))
                    .monospace()
                    .size(10.5)
                    .color(palette.fg_faint),
                )
                .selectable(false),
            );
        }
    });
    ui.add_space(8.0);

    if !board.unlocked {
        egui::Frame::new()
            .fill(palette.surface_subtle)
            .stroke(Stroke::new(1.0, palette.border_strong))
            .corner_radius(CornerRadius::same(4))
            .inner_margin(Margin::symmetric(9, 6))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.add(
                    egui::Label::new(
                        RichText::new("Blind — hidden until 4/4 locked")
                            .size(11.5)
                            .color(palette.fg_muted),
                    )
                    .wrap()
                    .selectable(false),
                );
            });
        ui.add_space(8.0);
    }

    let columns = billboard_columns(ui.available_width());
    for chunk_start in (0..board.slots.len()).step_by(columns) {
        let chunk_len = (board.slots.len() - chunk_start).min(columns);
        ui.scope(|ui| {
            ui.spacing_mut().item_spacing.x = 8.0;
            ui.columns(columns, |columns_ui| {
                for offset in 0..chunk_len {
                    billboard_slot_card(
                        &mut columns_ui[offset],
                        palette,
                        &board.slots[chunk_start + offset],
                        board.unlocked,
                    );
                }
            });
        });
        if chunk_start + columns < board.slots.len() {
            ui.add_space(8.0);
        }
    }

    if board.unlocked {
        ui.add_space(10.0);
        let verdict_frame = egui::Frame::new()
            .fill(palette.surface_subtle)
            .stroke(Stroke::new(1.0, palette.border))
            .corner_radius(CornerRadius::same(4))
            .inner_margin(Margin::symmetric(11, 9))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.add(
                    egui::Label::new(
                        RichText::new("OPUS FINAL_VERDICT")
                            .size(10.5)
                            .strong()
                            .color(palette.fg_faint),
                    )
                    .selectable(false),
                );
                ui.add_space(2.0);
                let text = if board.verdict.is_empty() {
                    "No final verdict recorded."
                } else {
                    board.verdict.as_str()
                };
                ui.add(
                    egui::Label::new(RichText::new(text).size(12.0).color(palette.fg))
                        .wrap()
                        .selectable(true),
                );
            });
        let rect = verdict_frame.response.rect;
        let bar = egui::Rect::from_min_max(
            rect.left_top(),
            egui::pos2(rect.left() + 3.0, rect.bottom()),
        );
        ui.painter()
            .rect_filled(bar, CornerRadius::same(1), palette.accent);
    }
}

fn billboard_columns(width: f32) -> usize {
    if !width.is_finite() || width < 460.0 {
        1
    } else if width < 760.0 {
        2
    } else {
        4
    }
}

fn billboard_slot_card(ui: &mut egui::Ui, palette: &Palette, slot: &BillboardSlot, unlocked: bool) {
    let fill = if unlocked {
        palette.surface
    } else {
        palette.surface_subtle
    };
    let stroke = if unlocked {
        palette.accent
    } else {
        palette.border
    };
    egui::Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0, stroke))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin::symmetric(10, 10))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.set_min_height(76.0);
            ui.spacing_mut().item_spacing = egui::vec2(4.0, 4.0);
            ui.horizontal_top(|ui| {
                let status_width = 62.0;
                let name_width = (ui.available_width() - status_width - 6.0).max(40.0);
                ui.allocate_ui_with_layout(
                    egui::vec2(name_width, 0.0),
                    Layout::top_down(Align::Min),
                    |ui| {
                        ui.set_width(name_width);
                        ui.add(
                            egui::Label::new(
                                RichText::new(&slot.name)
                                    .size(12.0)
                                    .strong()
                                    .color(palette.fg),
                            )
                            .wrap()
                            .selectable(false),
                        );
                    },
                );
                ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
                    let status_text = if unlocked { "Unlocked" } else { "Blind" };
                    let status_color = if unlocked {
                        palette.accent
                    } else {
                        palette.fg_faint
                    };
                    ui.add(
                        egui::Label::new(
                            RichText::new(status_text.to_uppercase())
                                .size(9.5)
                                .strong()
                                .color(status_color),
                        )
                        .selectable(false),
                    );
                });
            });

            if unlocked {
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing = egui::vec2(5.0, 4.0);
                    count_badge(ui, palette, &format!("Findings: {}", slot.findings));
                    count_badge(ui, palette, &format!("Blocking: {}", slot.blocking));
                });
                if !slot.verdict.is_empty() {
                    ui.add(
                        egui::Label::new(
                            RichText::new(&slot.verdict)
                                .size(11.0)
                                .color(palette.fg_muted),
                        )
                        .wrap()
                        .selectable(true),
                    );
                } else {
                    let pending = if slot.locked {
                        "Locked in"
                    } else {
                        "Awaiting lock"
                    };
                    ui.add(
                        egui::Label::new(
                            RichText::new(pending)
                                .italics()
                                .size(11.0)
                                .color(palette.fg_faint),
                        )
                        .wrap()
                        .selectable(false),
                    );
                }
            } else {
                ui.add(
                    egui::Label::new(
                        RichText::new("Hidden until unlocked")
                            .italics()
                            .size(11.0)
                            .color(palette.fg_faint),
                    )
                    .wrap()
                    .selectable(false),
                );
            }
        });
}

fn count_badge(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    badge(
        ui,
        text,
        palette.surface_subtle,
        palette.border,
        palette.fg_muted,
        false,
    );
}

fn render_pipeline_explainer(ui: &mut egui::Ui, palette: &Palette) {
    note(
        ui,
        palette,
        "No pipeline runs yet. High runs use one branch and a temporary workspace under temporary/run_01/ with up to 6 workers as needed, a blind billboard and an Opus judge.",
    );
    ui.add_space(4.0);
    pipeline_subtitle(ui, palette, "temporary/run_01/ Workspace Layout");
    ui.add_space(6.0);
    egui::Frame::new()
        .fill(palette.code_bg)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ScrollArea::horizontal()
                .id_salt("pipeline_tree_scroll")
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    ui.add(
                        egui::Label::new(
                            RichText::new(WORKSPACE_TREE)
                                .monospace()
                                .size(11.0)
                                .color(palette.fg_muted),
                        )
                        .wrap_mode(TextWrapMode::Extend)
                        .selectable(false),
                    );
                });
        });
    ui.add_space(8.0);
    pipeline_subtitle(ui, palette, "Baked-in MCP Guardrails");
    ui.add_space(4.0);
    let columns = guardrail_columns(ui.available_width());
    ui.scope(|ui| {
        ui.spacing_mut().item_spacing = egui::vec2(8.0, 8.0);
        for chunk in GUARDRAILS.as_slice().chunks(columns) {
            ui.columns(columns, |columns_ui| {
                for (slot, (title, desc)) in chunk.iter().enumerate() {
                    guardrail_card(&mut columns_ui[slot], palette, title, desc);
                }
            });
        }
    });
}

fn guardrail_card(ui: &mut egui::Ui, palette: &Palette, title: &str, desc: &str) {
    egui::Frame::new()
        .fill(palette.surface_subtle)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::symmetric(12, 10))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.spacing_mut().item_spacing = egui::vec2(4.0, 2.0);
            ui.add(
                egui::Label::new(RichText::new(title).size(12.0).strong().color(palette.fg))
                    .wrap()
                    .selectable(false),
            );
            ui.add(
                egui::Label::new(RichText::new(desc).size(11.5).color(palette.fg_muted))
                    .wrap()
                    .selectable(false),
            );
        });
}

fn guardrail_columns(width: f32) -> usize {
    if !width.is_finite() {
        return 1;
    }
    ((width + 8.0) / (205.0 + 8.0)).floor().clamp(1.0, 4.0) as usize
}

// ---------------------------------------------------------------------------
// Shared layout and widgets

fn section_card(
    ui: &mut egui::Ui,
    palette: &Palette,
    title: &str,
    header_actions: impl FnMut(&mut egui::Ui, bool),
    body: impl FnOnce(&mut egui::Ui),
) {
    egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin::ZERO)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            egui::Frame::new()
                .fill(palette.surface_subtle)
                .corner_radius(TOP_CORNERS)
                .inner_margin(Margin::symmetric(14, 10))
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    header_row(ui, palette, title, true, header_actions);
                });
            ui.separator();
            egui::Frame::new()
                .inner_margin(Margin::same(14))
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    body(ui);
                });
        });
}

fn header_row(
    ui: &mut egui::Ui,
    palette: &Palette,
    title: &str,
    section: bool,
    mut side: impl FnMut(&mut egui::Ui, bool),
) {
    let wide = ui.available_width() >= 520.0;
    if wide {
        ui.horizontal(|ui| {
            header_title(ui, palette, title, section);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                side(ui, true);
            });
        });
    } else {
        ui.vertical(|ui| {
            header_title(ui, palette, title, section);
            ui.horizontal_wrapped(|ui| {
                side(ui, false);
            });
        });
    }
}

fn header_title(ui: &mut egui::Ui, palette: &Palette, title: &str, section: bool) {
    let text = if section {
        title.to_uppercase()
    } else {
        title.to_owned()
    };
    let color = if section {
        palette.fg_faint
    } else {
        palette.fg
    };
    ui.add(
        egui::Label::new(RichText::new(text).size(12.0).strong().color(color))
            .wrap()
            .selectable(false),
    );
}

fn pipeline_subtitle(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    ui.add(
        egui::Label::new(RichText::new(text).size(12.0).strong().color(palette.fg))
            .wrap()
            .selectable(false),
    );
}

fn note(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    ui.add(
        egui::Label::new(RichText::new(text).size(12.0).color(palette.fg_muted))
            .wrap()
            .selectable(true),
    );
}

fn table_header(ui: &mut egui::Ui, palette: &Palette, text: &str, width: f32) {
    table_cell(ui, width, |ui| {
        ui.add(
            egui::Label::new(
                RichText::new(text.to_uppercase())
                    .size(10.5)
                    .strong()
                    .color(palette.fg_faint),
            )
            .wrap()
            .selectable(false),
        );
    });
}

fn table_cell(ui: &mut egui::Ui, width: f32, add_contents: impl FnOnce(&mut egui::Ui)) {
    ui.allocate_ui_with_layout(egui::vec2(width, 0.0), Layout::top_down(Align::Min), |ui| {
        ui.set_width(width);
        add_contents(ui);
    });
}

#[derive(Debug, Clone, Copy)]
enum PillKind {
    Default,
    Workers,
    Billboard,
    Override,
}

fn pill(ui: &mut egui::Ui, palette: &Palette, text: &str, kind: PillKind) {
    let (fill, stroke, color, strong) = match kind {
        PillKind::Default => (
            palette.surface_subtle,
            palette.border,
            palette.fg_muted,
            false,
        ),
        PillKind::Workers => (
            palette.surface_subtle,
            palette.border_strong,
            palette.role_implementor,
            false,
        ),
        PillKind::Billboard => (
            palette.surface_subtle,
            palette.border_strong,
            palette.role_auditor,
            false,
        ),
        PillKind::Override => (palette.accent_soft, palette.accent, palette.accent, true),
    };
    let mut rich = RichText::new(text).size(10.5).color(color);
    if strong {
        rich = rich.strong();
    }
    // Card pills may wrap inside narrow cards, as `.preset-pill` does in the page.
    badge_with_rich(ui, rich, fill, stroke, TextWrapMode::Wrap);
}

#[allow(clippy::too_many_arguments)]
fn badge(
    ui: &mut egui::Ui,
    text: &str,
    fill: Color32,
    stroke: Color32,
    text_color: Color32,
    strong: bool,
) {
    let mut rich = RichText::new(text).size(10.5).color(text_color);
    if strong {
        rich = rich.strong();
    }
    badge_with_rich(ui, rich, fill, stroke, TextWrapMode::Extend);
}

fn badge_with_rich(
    ui: &mut egui::Ui,
    rich: RichText,
    fill: Color32,
    stroke: Color32,
    wrap_mode: TextWrapMode,
) {
    let frame = egui::Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0, stroke))
        .corner_radius(CornerRadius::same(10))
        .inner_margin(Margin::symmetric(6, 2));
    egui::WidgetAtom::new(rich)
        .frame(frame)
        .wrap_mode(wrap_mode)
        .selectable(false)
        .show(ui);
}

fn refresh_models_button(ui: &mut egui::Ui, loading: bool) -> bool {
    let label = if loading {
        "Loading…"
    } else {
        "Refresh models"
    };
    ui.add_enabled(
        !loading,
        egui::Button::new(RichText::new(label).size(11.0)).small(),
    )
    .on_hover_text("Discover available models via list_models")
    .clicked()
}

fn reset_all_models_button(ui: &mut egui::Ui) -> bool {
    ui.add(egui::Button::new(RichText::new("Reset all").size(11.0)).small())
        .on_hover_text("Reset all preset role models to preset defaults")
        .clicked()
}

fn pipeline_refresh_button(ui: &mut egui::Ui, loading: bool) -> bool {
    let label = if loading { "Refreshing…" } else { "Refresh" };
    ui.add_enabled(
        !loading,
        egui::Button::new(RichText::new(label).size(11.0)).small(),
    )
    .on_hover_text("Fetch the latest pipeline runs")
    .clicked()
}

fn reset_all_models(page: &mut Page, action: &mut Action) {
    if let Some(Value::Object(existing)) = action.patch.as_mut() {
        for key in RoleKey::ALL {
            existing.insert(key.setting_name().to_owned(), Value::Null);
        }
    } else {
        let mut patch = Map::new();
        for key in RoleKey::ALL {
            patch.insert(key.setting_name().to_owned(), Value::Null);
        }
        action.patch = Some(Value::Object(patch));
    }
    page.roles_open = None;
}

fn add_patch_setting(action: &mut Action, key: &str, value: Value) {
    if let Some(Value::Object(patch)) = action.patch.as_mut() {
        patch.insert(key.to_owned(), value);
    } else {
        let mut patch = Map::new();
        patch.insert(key.to_owned(), value);
        action.patch = Some(Value::Object(patch));
    }
}

// ---------------------------------------------------------------------------
// JavaScript-compatible value helpers

fn now_unix_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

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
