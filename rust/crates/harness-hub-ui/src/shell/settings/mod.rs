//! The Settings page: `renderSettingsView` in `src/harness-hub/page/views.js`.

use super::style;
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Align, CornerRadius, Layout, Margin, RichText, ScrollArea, Stroke};
use hub_protocol::{
    HubSettings, OpenMode, PresetId, ReopenMode, RoleKey, RoleOverride, ShowMode, Theme,
    UpdateStatus,
};
use serde_json::Value;

#[cfg(test)]
mod tests;

const PAGE_MAX_WIDTH: f32 = 820.0;
const NARROW_WIDTH: f32 = 820.0;
const PAGE_PADDING_X: i8 = 28;
const PAGE_PADDING_TOP: i8 = 24;
const PAGE_PADDING_BOTTOM: i8 = 40;
const PAGE_GAP: f32 = 20.0;
const ROW_GAP: f32 = 16.0;
const COMBO_WIDTH: f32 = 220.0;
const VALUE_MAX_WIDTH: f32 = 260.0;

const PRESET_OPTIONS: [(&str, &str); 4] = [
    ("", "None (unset)"),
    ("low", "Low — up to 2 workers as needed"),
    ("medium", "Medium — up to 6 workers as needed"),
    ("high", "High — Blind Billboard pipeline"),
];
const OPEN_OPTIONS: [(&str, &str); 3] = [
    ("prompt", "When I prompt a harness"),
    ("helpers", "When helpers run"),
    ("never", "Only by hand"),
];
const REOPEN_OPTIONS: [(&str, &str); 2] = [
    ("new-chat", "Stay closed for that chat"),
    ("prompt", "Open again at my next prompt"),
];
const THEME_OPTIONS: [(&str, &str); 3] =
    [("system", "System"), ("light", "Light"), ("dark", "Dark")];
const SHOW_OPTIONS: [(&str, &str); 3] = [
    ("task", "Current task"),
    ("active", "Running"),
    ("all", "All"),
];

struct RoleSummary {
    key: RoleKey,
    short_label: &'static str,
}

const ROLE_SUMMARIES: [RoleSummary; 12] = [
    RoleSummary {
        key: RoleKey::Worker,
        short_label: "Preferred worker",
    },
    RoleSummary {
        key: RoleKey::Reader,
        short_label: "Preferred reader",
    },
    RoleSummary {
        key: RoleKey::Auditor,
        short_label: "Preferred auditor",
    },
    RoleSummary {
        key: RoleKey::Architect,
        short_label: "Architect (Planner)",
    },
    RoleSummary {
        key: RoleKey::Orchestrator,
        short_label: "Orchestrator",
    },
    RoleSummary {
        key: RoleKey::Compiler,
        short_label: "Compiler / Gate",
    },
    RoleSummary {
        key: RoleKey::TestWriter,
        short_label: "Test Writer",
    },
    RoleSummary {
        key: RoleKey::Debloater,
        short_label: "Debloater",
    },
    RoleSummary {
        key: RoleKey::BillboardGlm,
        short_label: "Billboard: GLM slot",
    },
    RoleSummary {
        key: RoleKey::BillboardQwen,
        short_label: "Billboard: Qwen slot",
    },
    RoleSummary {
        key: RoleKey::BillboardOpus,
        short_label: "Billboard: Opus slot",
    },
    RoleSummary {
        key: RoleKey::BillboardNeon,
        short_label: "Billboard: Neon slot",
    },
];

#[derive(Debug, Default)]
pub struct Page;

/// What the page asks the shell to do after a click.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    None,
    Patch(Value),
    Check,
    Update,
    Restart,
}

impl Page {
    pub fn show(
        &mut self,
        ui: &mut egui::Ui,
        palette: &Palette,
        settings: &HubSettings,
        can_pin: bool,
        version: &str,
        agent_apps: &str,
        update: Option<&UpdateStatus>,
        busy: Option<&str>,
        error: Option<&str>,
    ) -> Action {
        let update_checking = busy == Some("check");
        let update_busy = busy == Some("update");
        let restart_busy = busy == Some("restart");
        let narrow = ui.ctx().input(|input| input.viewport_rect().width()) <= NARROW_WIDTH;
        let mut action = Action::None;

        egui::Frame::new()
            .fill(palette.bg)
            .inner_margin(Margin::ZERO)
            .show(ui, |ui| {
                ScrollArea::vertical()
                    .id_salt("settings_page_scroll")
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        egui::Frame::new()
                            .inner_margin(Margin {
                                left: PAGE_PADDING_X,
                                right: PAGE_PADDING_X,
                                top: PAGE_PADDING_TOP,
                                bottom: PAGE_PADDING_BOTTOM,
                            })
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                let column_width = ui.available_width().min(PAGE_MAX_WIDTH);
                                ui.vertical_centered(|ui| {
                                    ui.allocate_ui_with_layout(
                                        egui::vec2(column_width, 0.0),
                                        Layout::top_down(Align::Min),
                                        |ui| {
                                            ui.set_width(column_width);
                                            if let Some(message) = error_message(error) {
                                                error_box(ui, palette, message);
                                                page_gap(ui);
                                            }
                                            choose(
                                                &mut action,
                                                operation_card(ui, palette, settings, narrow),
                                            );
                                            page_gap(ui);
                                            choose(
                                                &mut action,
                                                window_card(ui, palette, settings, can_pin, narrow),
                                            );
                                            page_gap(ui);
                                            choose(
                                                &mut action,
                                                appearance_card(ui, palette, settings, narrow),
                                            );
                                            page_gap(ui);
                                            choose(
                                                &mut action,
                                                app_updates_card(
                                                    ui,
                                                    palette,
                                                    version,
                                                    agent_apps,
                                                    update,
                                                    update_checking,
                                                    update_busy,
                                                    restart_busy,
                                                    narrow,
                                                ),
                                            );
                                        },
                                    );
                                });
                            });
                    });
            });
        action
    }
}

fn choose(action: &mut Action, next: Action) {
    if matches!(action, Action::None) && !matches!(next, Action::None) {
        *action = next;
    }
}

fn page_gap(ui: &mut egui::Ui) {
    ui.add_space((PAGE_GAP - ui.spacing().item_spacing.y).max(0.0));
}

fn card<R>(
    ui: &mut egui::Ui,
    palette: &Palette,
    title: &str,
    add_contents: impl FnOnce(&mut egui::Ui) -> R,
) -> R {
    egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(style::RADIUS))
        .inner_margin(Margin::ZERO)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.spacing_mut().item_spacing.y = 0.0;
            let header_radius = style::RADIUS.saturating_sub(1);
            let header = egui::Frame::new()
                .fill(palette.surface_subtle)
                .corner_radius(CornerRadius {
                    nw: header_radius,
                    ne: header_radius,
                    sw: 0,
                    se: 0,
                })
                .inner_margin(Margin::symmetric(14, 10))
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.add(
                        egui::Label::new(
                            RichText::new(title.to_uppercase())
                                .size(12.0)
                                .strong()
                                .color(palette.fg_faint),
                        )
                        .wrap()
                        .selectable(false),
                    );
                });
            let line_y = header.response.rect.bottom();
            ui.painter().hline(
                header.response.rect.x_range(),
                line_y,
                Stroke::new(1.0, palette.border),
            );
            add_contents(ui)
        })
        .inner
}

#[allow(clippy::too_many_arguments)]
fn setting_row(
    ui: &mut egui::Ui,
    palette: &Palette,
    narrow: bool,
    first: &mut bool,
    add_copy: impl FnOnce(&mut egui::Ui),
    add_control: impl FnOnce(&mut egui::Ui, bool),
) {
    let is_first = *first;
    *first = false;
    let response = egui::Frame::new()
        .inner_margin(Margin {
            left: 14,
            right: 14,
            top: 12,
            bottom: 12,
        })
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            if narrow {
                ui.vertical(|ui| {
                    ui.set_width(ui.available_width());
                    copy_column(ui, add_copy);
                    ui.add_space((ROW_GAP - ui.spacing().item_spacing.y).max(0.0));
                    ui.horizontal_wrapped(|ui| {
                        add_control(ui, false);
                    });
                });
            } else {
                ui.horizontal_top(|ui| {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        add_control(ui, true);
                        ui.add_space((ROW_GAP - ui.spacing().item_spacing.x).max(0.0));
                        let copy_width = ui.available_width();
                        ui.allocate_ui_with_layout(
                            egui::vec2(copy_width, 0.0),
                            Layout::top_down(Align::Min),
                            |ui| {
                                ui.set_width(copy_width);
                                copy_column(ui, add_copy);
                            },
                        );
                    });
                });
            }
        });
    if !is_first {
        let rect = response.response.rect;
        ui.painter()
            .hline(rect.x_range(), rect.top(), Stroke::new(1.0, palette.border));
    }
}

fn copy_column(ui: &mut egui::Ui, add_contents: impl FnOnce(&mut egui::Ui)) {
    ui.vertical(|ui| {
        ui.set_width(ui.available_width());
        ui.spacing_mut().item_spacing.y = 2.0;
        add_contents(ui);
    });
}

fn copy_label(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    ui.add(
        egui::Label::new(RichText::new(text).size(13.0).strong().color(palette.fg))
            .wrap()
            .selectable(false),
    );
}

fn copy_desc(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    ui.add(
        egui::Label::new(RichText::new(text).size(12.0).color(palette.fg_muted))
            .wrap()
            .selectable(true),
    );
}

fn copy_status(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    ui.add(
        egui::Label::new(
            RichText::new(text)
                .monospace()
                .size(11.0)
                .color(palette.fg_muted),
        )
        .wrap()
        .selectable(true),
    );
}

pub(super) fn error_message(error: Option<&str>) -> Option<&str> {
    error.map(str::trim).filter(|text| !text.is_empty())
}

pub(super) fn error_box(ui: &mut egui::Ui, palette: &Palette, message: &str) {
    egui::Frame::new()
        .fill(palette.status_failed_bg)
        .stroke(Stroke::new(1.0, palette.status_failed_border))
        .corner_radius(CornerRadius::same(style::RADIUS_SMALL))
        .inner_margin(Margin::symmetric(12, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.add(
                egui::Label::new(
                    RichText::new(message)
                        .size(12.0)
                        .color(palette.status_failed),
                )
                .wrap()
                .selectable(true),
            );
        });
}

fn operation_card(
    ui: &mut egui::Ui,
    palette: &Palette,
    settings: &HubSettings,
    narrow: bool,
) -> Action {
    card(ui, palette, "Operation", |ui| {
        let mut action = Action::None;
        let mut first = true;
        if let Some(next) = select_setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            "preset",
            "Operation preset",
            "Orchestration scale (up to 6 workers as needed, reader, auditor, or High blind billboard pipeline). Leave unset for no default.",
            preset_value(settings.preset),
            &PRESET_OPTIONS,
        ) {
            choose(&mut action, next);
        }
        for meta in &ROLE_SUMMARIES {
            let Some(role) = settings.role(meta.key) else {
                continue;
            };
            choose(
                &mut action,
                role_row(ui, palette, narrow, &mut first, meta, role),
            );
        }
        action
    })
}

fn window_card(
    ui: &mut egui::Ui,
    palette: &Palette,
    settings: &HubSettings,
    can_pin: bool,
    narrow: bool,
) -> Action {
    card(ui, palette, "Window", |ui| {
        let mut action = Action::None;
        let mut first = true;
        if let Some(next) = select_setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            "open",
            "Open the window",
            "When Harness Hub should open automatically.",
            open_value(settings.open),
            &OPEN_OPTIONS,
        ) {
            choose(&mut action, next);
        }
        if let Some(next) = select_setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            "reopen",
            "After I close it",
            "Whether closing the window keeps it closed for that chat.",
            reopen_value(settings.reopen),
            &REOPEN_OPTIONS,
        ) {
            choose(&mut action, next);
        }
        if let Some(next) = toggle_setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            "closeWithHarnesses",
            "Close when all harnesses are closed",
            "Automatically exit after no recognised harness or helper is running.",
            settings.close_with_harnesses,
        ) {
            choose(&mut action, next);
        }
        if can_pin
            && let Some(next) = toggle_setting_row(
                ui,
                palette,
                narrow,
                &mut first,
                "alwaysOnTop",
                "Always on top",
                "Keep this window above other normal windows.",
                settings.always_on_top,
            )
        {
            choose(&mut action, next);
        }
        action
    })
}

fn appearance_card(
    ui: &mut egui::Ui,
    palette: &Palette,
    settings: &HubSettings,
    narrow: bool,
) -> Action {
    card(ui, palette, "Appearance", |ui| {
        let mut action = Action::None;
        let mut first = true;
        if let Some(next) = select_setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            "theme",
            "Theme",
            "Follow your system appearance or choose light or dark.",
            theme_value(settings.theme),
            &THEME_OPTIONS,
        ) {
            choose(&mut action, next);
        }
        if let Some(next) = select_setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            "show",
            "Show helpers",
            "Which helpers appear on the canvas by default.",
            show_value(settings.show),
            &SHOW_OPTIONS,
        ) {
            choose(&mut action, next);
        }
        if let Some(next) = toggle_setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            "minimap",
            "Minimap",
            "Show the overview map in the bottom-left corner of the canvas.",
            settings.minimap,
        ) {
            choose(&mut action, next);
        }
        action
    })
}

fn app_updates_card(
    ui: &mut egui::Ui,
    palette: &Palette,
    version: &str,
    agent_apps: &str,
    update: Option<&UpdateStatus>,
    update_checking: bool,
    update_busy: bool,
    restart_busy: bool,
    narrow: bool,
) -> Action {
    card(ui, palette, "App & Updates", |ui| {
        let mut action = Action::None;
        let mut first = true;
        let installed = installed_version(update, version);
        let installed_desc = if installed.is_empty() {
            "Checks GitHub releases on launch.".to_owned()
        } else {
            format!("Installed version v{installed}. Checks GitHub releases on launch.")
        };
        let status_text = update_status_text(update, update_checking, update_busy);

        setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            |ui| {
                copy_label(ui, palette, "Updates");
                copy_desc(ui, palette, &installed_desc);
                copy_status(ui, palette, &status_text);
            },
            |ui, rtl| {
                choose(
                    &mut action,
                    update_controls(
                        ui,
                        palette,
                        update,
                        update_checking,
                        update_busy,
                        restart_busy,
                        rtl,
                    ),
                );
            },
        );

        setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            |ui| {
                copy_label(ui, palette, "Agent apps");
                copy_desc(
                    ui,
                    palette,
                    "Your connected agents are updated when Harness Hub opens. The manager has a switch for it.",
                );
                let status = if agent_apps.is_empty() {
                    "Not checked yet"
                } else {
                    agent_apps
                };
                copy_status(ui, palette, status);
            },
            |_ui, _rtl| {},
        );

        setting_row(
            ui,
            palette,
            narrow,
            &mut first,
            |ui| {
                copy_label(ui, palette, "Restart Harness Hub");
                copy_desc(
                    ui,
                    palette,
                    "Relaunch the Harness Hub window to reload its server and UI.",
                );
            },
            |ui, _rtl| {
                if restart_button(ui, palette, restart_busy, !(restart_busy || update_busy)) {
                    choose(&mut action, Action::Restart);
                }
            },
        );
        action
    })
}

#[allow(clippy::too_many_arguments)]
fn select_setting_row(
    ui: &mut egui::Ui,
    palette: &Palette,
    narrow: bool,
    first: &mut bool,
    key: &'static str,
    label: &str,
    desc: &str,
    selected: &str,
    options: &[(&str, &str)],
) -> Option<Action> {
    let mut chosen = None;
    setting_row(
        ui,
        palette,
        narrow,
        first,
        |ui| {
            copy_label(ui, palette, label);
            copy_desc(ui, palette, desc);
        },
        |ui, _rtl| {
            chosen = select_control(ui, key, selected, options);
        },
    );
    chosen.map(|value| {
        let value = if key == "preset" && value.is_empty() {
            Value::Null
        } else {
            Value::String(value)
        };
        Action::Patch(patch(key, value))
    })
}

#[allow(clippy::too_many_arguments)]
fn toggle_setting_row(
    ui: &mut egui::Ui,
    palette: &Palette,
    narrow: bool,
    first: &mut bool,
    key: &'static str,
    label: &str,
    desc: &str,
    checked: bool,
) -> Option<Action> {
    let mut next = None;
    setting_row(
        ui,
        palette,
        narrow,
        first,
        |ui| {
            copy_label(ui, palette, label);
            copy_desc(ui, palette, desc);
        },
        |ui, _rtl| {
            if let Some(value) = toggle_control(ui, checked) {
                next = Some(Action::Patch(patch(key, Value::Bool(value))));
            }
        },
    );
    next
}

fn select_control(
    ui: &mut egui::Ui,
    key: &str,
    selected: &str,
    options: &[(&str, &str)],
) -> Option<String> {
    let selected_label = options
        .iter()
        .find(|(value, _)| *value == selected)
        .map(|(_, label)| *label)
        .unwrap_or(selected);
    let width = ui.available_width().clamp(1.0, COMBO_WIDTH);
    let mut chosen = None;
    let response = egui::ComboBox::from_id_salt(("settings_select", key))
        .selected_text(RichText::new(selected_label).size(12.0))
        .width(width)
        .show_ui(ui, |ui| {
            for (value, label) in options {
                if ui
                    .selectable_label(*value == selected, RichText::new(*label).size(12.0))
                    .clicked()
                    && *value != selected
                {
                    chosen = Some((*value).to_owned());
                }
            }
        })
        .response;
    let _ = response.on_hover_text(selected_label);
    chosen
}

fn toggle_control(ui: &mut egui::Ui, checked: bool) -> Option<bool> {
    let mut value = checked;
    if ui.add(egui::Checkbox::without_text(&mut value)).changed() {
        Some(value)
    } else {
        None
    }
}

fn role_row(
    ui: &mut egui::Ui,
    palette: &Palette,
    narrow: bool,
    first: &mut bool,
    meta: &RoleSummary,
    role: &RoleOverride,
) -> Action {
    let mut action = Action::None;
    let value = role.display_label();
    setting_row(
        ui,
        palette,
        narrow,
        first,
        |ui| {
            copy_label(ui, palette, meta.short_label);
            copy_desc(ui, palette, "Set in Presets & Pipeline for preset runs.");
        },
        |ui, rtl| {
            if rtl {
                add_role_reset(ui, meta, &mut action);
                readonly_value(ui, palette, &value);
            } else {
                readonly_value(ui, palette, &value);
                add_role_reset(ui, meta, &mut action);
            }
        },
    );
    action
}

fn add_role_reset(ui: &mut egui::Ui, meta: &RoleSummary, action: &mut Action) {
    let hover = format!(
        "Reset {} to preset default",
        meta.short_label.to_lowercase()
    );
    if ui
        .add(egui::Button::new(RichText::new("Reset").size(11.0)).small())
        .on_hover_text(hover)
        .clicked()
    {
        choose(
            action,
            Action::Patch(patch(meta.key.setting_name(), Value::Null)),
        );
    }
}

fn readonly_value(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    egui::Frame::new()
        .fill(palette.surface_subtle)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(style::RADIUS_SMALL))
        .inner_margin(Margin::symmetric(8, 3))
        .show(ui, |ui| {
            let max_width = ui.available_width().min(VALUE_MAX_WIDTH);
            ui.set_max_width(max_width);
            ui.add(
                egui::Label::new(RichText::new(text).monospace().size(11.0).color(palette.fg))
                    .wrap()
                    .selectable(true),
            );
        });
}

fn update_controls(
    ui: &mut egui::Ui,
    palette: &Palette,
    update: Option<&UpdateStatus>,
    update_checking: bool,
    update_busy: bool,
    restart_busy: bool,
    rtl: bool,
) -> Action {
    let available = update.is_some_and(|status| status.available);
    let check_enabled = !(update_checking || update_busy || restart_busy);
    let mut action = Action::None;
    if rtl {
        if check_button(ui, palette, update_checking, check_enabled) {
            choose(&mut action, Action::Check);
        }
        if available && update_button(ui, palette, update, update_busy, restart_busy) {
            choose(&mut action, Action::Update);
        }
    } else {
        if available && update_button(ui, palette, update, update_busy, restart_busy) {
            choose(&mut action, Action::Update);
        }
        if check_button(ui, palette, update_checking, check_enabled) {
            choose(&mut action, Action::Check);
        }
    }
    action
}

fn update_button(
    ui: &mut egui::Ui,
    palette: &Palette,
    update: Option<&UpdateStatus>,
    update_busy: bool,
    restart_busy: bool,
) -> bool {
    let Some(status) = update.filter(|status| status.available) else {
        return false;
    };
    let label = update_button_label(status, update_busy);
    let enabled = !(update_busy || restart_busy);
    let (fill, border, text_color) = if enabled {
        (palette.accent, palette.accent, palette.accent_fg)
    } else {
        (palette.surface_subtle, palette.border, palette.fg_muted)
    };
    ui.add_enabled(
        enabled,
        egui::Button::new(RichText::new(label).size(12.0).strong().color(text_color))
            .fill(fill)
            .stroke(Stroke::new(1.0, border)),
    )
    .clicked()
}

fn check_button(ui: &mut egui::Ui, palette: &Palette, checking: bool, enabled: bool) -> bool {
    let label = if checking {
        "Checking…"
    } else {
        "Check for updates"
    };
    ui.add_enabled(
        enabled,
        egui::Button::new(RichText::new(label).size(12.0))
            .stroke(Stroke::new(1.0, palette.border_strong)),
    )
    .clicked()
}

fn restart_button(ui: &mut egui::Ui, palette: &Palette, restarting: bool, enabled: bool) -> bool {
    let label = if restarting {
        "Restarting…"
    } else {
        "Restart"
    };
    ui.add_enabled(
        enabled,
        egui::Button::new(RichText::new(label).size(12.0))
            .stroke(Stroke::new(1.0, palette.border_strong)),
    )
    .clicked()
}

pub(super) fn update_button_label(status: &UpdateStatus, updating: bool) -> String {
    if updating {
        return "Updating…".to_owned();
    }
    let tag = update_tag(status);
    if tag.is_empty() {
        "Update & Restart".to_owned()
    } else {
        format!("Update & Restart ({tag})")
    }
}

pub(super) fn update_tag(status: &UpdateStatus) -> String {
    if let Some(tag) = status.latest_tag.as_deref().filter(|tag| !tag.is_empty()) {
        tag.to_owned()
    } else if let Some(version) = status
        .latest_version
        .as_deref()
        .filter(|version| !version.is_empty())
    {
        format!("v{version}")
    } else {
        String::new()
    }
}

fn update_status_text(
    update: Option<&UpdateStatus>,
    update_checking: bool,
    update_busy: bool,
) -> String {
    if update_checking {
        return "Checking GitHub releases…".to_owned();
    }
    if update_busy {
        return "Updating Harness Hub…".to_owned();
    }
    if let Some(status) = update {
        if status.available {
            let tag = update_tag(status);
            let tag = if tag.is_empty() {
                "a new version".to_owned()
            } else {
                tag
            };
            return match status
                .warning
                .as_deref()
                .filter(|warning| !warning.is_empty())
            {
                Some(warning) => format!("Update available: {tag} — {warning}"),
                None => format!("Update available: {tag}"),
            };
        }
        if let Some(warning) = status
            .warning
            .as_deref()
            .filter(|warning| !warning.is_empty())
        {
            return warning.to_owned();
        }
        if !status.message.is_empty() {
            return status.message.clone();
        }
        if status
            .checked_at
            .is_some_and(|checked_at| checked_at.is_finite() && checked_at != 0.0)
        {
            return "Up to date".to_owned();
        }
    }
    "Not checked yet".to_owned()
}

fn installed_version<'a>(update: Option<&'a UpdateStatus>, version: &'a str) -> &'a str {
    update
        .map(|status| status.current_version.as_str())
        .filter(|value| !value.is_empty())
        .or_else(|| (!version.is_empty()).then_some(version))
        .unwrap_or("")
}

fn preset_value(preset: Option<PresetId>) -> &'static str {
    match preset {
        None => "",
        Some(PresetId::Low) => "low",
        Some(PresetId::Medium) => "medium",
        Some(PresetId::High) => "high",
    }
}

fn open_value(mode: OpenMode) -> &'static str {
    match mode {
        OpenMode::Prompt => "prompt",
        OpenMode::Helpers => "helpers",
        OpenMode::Never => "never",
    }
}

fn reopen_value(mode: ReopenMode) -> &'static str {
    match mode {
        ReopenMode::NewChat => "new-chat",
        ReopenMode::Prompt => "prompt",
    }
}

fn theme_value(theme: Theme) -> &'static str {
    match theme {
        Theme::System => "system",
        Theme::Light => "light",
        Theme::Dark => "dark",
    }
}

fn show_value(mode: ShowMode) -> &'static str {
    match mode {
        ShowMode::Task => "task",
        ShowMode::Active => "active",
        ShowMode::All => "all",
    }
}

fn patch(key: &str, value: Value) -> Value {
    let mut object = serde_json::Map::new();
    object.insert(key.to_owned(), value);
    Value::Object(object)
}
