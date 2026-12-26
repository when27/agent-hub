//! The manager window: a calm settings-style page with confirmation questions.

use super::state::{
    ButtonId, ClientInfo, ConfirmKind, Dialog, ManagerState, Page, Phase, event_status_word,
    is_https_url, mode_name,
};
use crate::shell::style;
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Color32, CornerRadius, Margin, RichText, Stroke};

const COLUMN_WIDTH: f32 = 720.0;
const NARROW_WIDTH: f32 = 700.0;
const PROJECTS_HELP: &str = "The folder that holds your projects. Antigravity and DeepSeek start outside your projects, so Agent Hub needs this to find them. You can leave it empty and add it later.";
const AGENT_HELP: &str =
    "Pick the agents you use. Agent Hub needs at least two so they can ask each other for help.";
const PAGES: [(Page, &str); 4] = [
    (Page::Overview, "Overview"),
    (Page::Agents, "Agents"),
    (Page::Maintenance, "Maintenance"),
    (Page::Settings, "Settings"),
];

pub(crate) fn show(ui: &mut egui::Ui, state: &mut ManagerState, palette: &Palette, now_ms: f64) {
    top_bar(ui, state, palette);
    if let Some(progress) = state.progress_text(now_ms) {
        progress_panel(ui, palette, &progress);
    }
    match state.phase.clone() {
        Phase::Starting => {
            starting_screen(ui, palette);
            return;
        }
        Phase::Failed(message) => {
            centered(ui, palette, |ui| {
                text(ui, &message, 14.0, palette.fg);
                ui.add_space(12.0);
                if primary_button(ui, true, palette, "Try again") {
                    state.click(ButtonId::Retry, now_ms);
                }
            });
            return;
        }
        Phase::Ready => {}
    }
    if state.is_loading() {
        starting_screen(ui, palette);
        return;
    }
    let narrow = ui.ctx().input(|input| input.viewport_rect().width()) < NARROW_WIDTH;
    if !narrow {
        egui::Panel::left("manager_pages")
            .exact_size(176.0)
            .resizable(false)
            .frame(panel_frame(palette.surface_subtle, Margin::same(10)))
            .show(ui, |ui| pages_nav(ui, state, palette, true));
    }
    egui::CentralPanel::default()
        .frame(panel_frame(palette.bg, Margin::same(14)))
        .show(ui, |ui| {
            egui::ScrollArea::vertical()
                .id_salt("manager_page_scroll")
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    let column = ui.available_width().min(COLUMN_WIDTH);
                    ui.vertical_centered(|ui| {
                        ui.allocate_ui_with_layout(
                            egui::vec2(column, 0.0),
                            egui::Layout::top_down(egui::Align::Min),
                            |ui| {
                                ui.set_width(column);
                                if narrow {
                                    pages_nav(ui, state, palette, false);
                                    ui.add_space(6.0);
                                }
                                content(ui, state, palette, now_ms);
                                results(ui, state, palette);
                            },
                        );
                    });
                });
        });
    dialog_modal(ui.ctx(), state, palette, now_ms);
}

fn panel_frame(fill: Color32, margin: Margin) -> egui::Frame {
    egui::Frame::new().fill(fill).inner_margin(margin)
}

fn starting_screen(ui: &mut egui::Ui, palette: &Palette) {
    centered(ui, palette, |ui| {
        strong_text(ui, "Starting…", 15.0, palette.fg)
    });
}

fn text(ui: &mut egui::Ui, value: &str, size: f32, color: Color32) {
    ui.add(egui::Label::new(RichText::new(value).size(size).color(color)).wrap());
}

fn strong_text(ui: &mut egui::Ui, value: &str, size: f32, color: Color32) {
    ui.add(egui::Label::new(RichText::new(value).size(size).strong().color(color)).wrap());
}

fn muted(ui: &mut egui::Ui, palette: &Palette, value: &str) {
    text(ui, value, 11.5, palette.fg_muted);
}

fn top_bar(ui: &mut egui::Ui, state: &ManagerState, palette: &Palette) {
    egui::Panel::top("manager_top")
        .resizable(false)
        .frame(panel_frame(palette.surface, Margin::symmetric(12, 8)))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                strong_text(ui, "Agent Hub Manager", 15.0, palette.fg);
                if let Some(status) = state.status.as_ref()
                    && !status.version.is_empty()
                {
                    text(
                        ui,
                        &format!("Version {}", status.version),
                        11.5,
                        palette.fg_muted,
                    );
                }
                if state.update_available {
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        egui::Frame::new()
                            .fill(palette.accent_soft)
                            .corner_radius(CornerRadius::same(style::RADIUS_SMALL))
                            .inner_margin(Margin::symmetric(6, 2))
                            .show(ui, |ui| {
                                ui.label(
                                    RichText::new("Update available")
                                        .size(11.0)
                                        .strong()
                                        .color(palette.accent),
                                );
                            });
                    });
                }
            });
        });
}

fn progress_panel(ui: &mut egui::Ui, palette: &Palette, progress: &str) {
    egui::Panel::bottom("manager_progress")
        .resizable(false)
        .show_separator_line(false)
        .frame(panel_frame(
            palette.surface_subtle,
            Margin::symmetric(12, 6),
        ))
        .show(ui, |ui| {
            strong_text(ui, progress, 11.5, palette.fg);
            text(
                ui,
                "You can close this window; the action keeps running.",
                11.0,
                palette.fg_muted,
            );
        });
}

fn centered(ui: &mut egui::Ui, palette: &Palette, add: impl FnOnce(&mut egui::Ui)) {
    egui::CentralPanel::default()
        .frame(panel_frame(palette.bg, Margin::same(24)))
        .show(ui, |ui| {
            let available = ui.available_size();
            ui.allocate_ui_with_layout(
                available,
                egui::Layout::top_down(egui::Align::Center),
                |ui| {
                    ui.add_space((available.y * 0.3).max(24.0));
                    add(ui);
                },
            );
        });
}

fn pages_nav(ui: &mut egui::Ui, state: &mut ManagerState, palette: &Palette, vertical: bool) {
    let single = if state.show_setup {
        Some("Set up")
    } else if state.show_next_steps() {
        Some("Next steps")
    } else {
        None
    };
    if let Some(label) = single {
        let mut button =
            egui::Button::new(RichText::new(label).strong().color(palette.fg)).selected(true);
        if vertical {
            button = button.min_size(egui::vec2(ui.available_width(), 28.0));
        }
        let _ = ui.add(button);
        return;
    }
    let buttons = |ui: &mut egui::Ui| {
        for (page, label) in PAGES {
            let selected = state.page == page;
            let color = if selected {
                palette.fg
            } else {
                palette.fg_muted
            };
            let mut button =
                egui::Button::new(RichText::new(label).color(color)).selected(selected);
            if vertical {
                button = button.min_size(egui::vec2(ui.available_width(), 28.0));
            }
            if ui.add(button).clicked() {
                state.page = page;
            }
        }
    };
    if vertical {
        ui.vertical(buttons);
    } else {
        ui.horizontal_wrapped(buttons);
    }
}

fn content(ui: &mut egui::Ui, state: &mut ManagerState, palette: &Palette, now_ms: f64) {
    if state.show_next_steps() {
        next_steps_page(ui, state, palette, now_ms);
    } else if state.show_setup {
        setup_page(ui, state, palette, now_ms, true);
    } else {
        match state.page {
            Page::Overview => overview_page(ui, state, palette, now_ms),
            Page::Agents => setup_page(ui, state, palette, now_ms, false),
            Page::Maintenance => maintenance_page(ui, state, palette, now_ms),
            Page::Settings => settings_page(ui, state, palette, now_ms),
        }
    }
}

fn page_heading(ui: &mut egui::Ui, palette: &Palette, title: &str, sentence: &str) {
    strong_text(ui, title, 18.0, palette.fg);
    text(ui, sentence, 12.5, palette.fg_muted);
    ui.add_space(8.0);
}

fn card(
    ui: &mut egui::Ui,
    palette: &Palette,
    heading: &str,
    sentence: &str,
    add: impl FnOnce(&mut egui::Ui),
) {
    egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(style::RADIUS))
        .inner_margin(Margin::same(12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            strong_text(ui, heading, 13.5, palette.fg);
            text(ui, sentence, 12.0, palette.fg_muted);
            ui.add_space(4.0);
            add(ui);
        });
    ui.add_space(8.0);
}

fn accent_response(
    ui: &mut egui::Ui,
    enabled: bool,
    palette: &Palette,
    label: &str,
) -> egui::Response {
    let (fill, color, stroke) = if enabled {
        (palette.accent, palette.accent_fg, palette.accent)
    } else {
        (palette.surface_subtle, palette.fg_faint, palette.border)
    };
    ui.add_enabled(
        enabled,
        egui::Button::new(RichText::new(label).strong().color(color))
            .fill(fill)
            .stroke(Stroke::new(1.0, stroke))
            .corner_radius(CornerRadius::same(style::RADIUS_SMALL)),
    )
}

fn primary_button(ui: &mut egui::Ui, enabled: bool, palette: &Palette, label: &str) -> bool {
    accent_response(ui, enabled, palette, label).clicked()
}

fn secondary_button(ui: &mut egui::Ui, enabled: bool, label: &str) -> bool {
    ui.add_enabled(
        enabled,
        egui::Button::new(label).corner_radius(CornerRadius::same(style::RADIUS_SMALL)),
    )
    .clicked()
}

fn checkbox(ui: &mut egui::Ui, enabled: bool, value: &mut bool, label: &str) -> bool {
    ui.add_enabled(enabled, egui::Checkbox::new(value, label))
        .changed()
}

fn vendor_link(
    ui: &mut egui::Ui,
    enabled: bool,
    palette: &Palette,
    docs: &str,
    label: &str,
) -> bool {
    if !enabled || !is_https_url(docs) {
        return false;
    }
    let clicked = ui
        .link(RichText::new(label).size(11.5).color(palette.accent))
        .clicked();
    if clicked {
        ui.ctx().open_url(egui::OpenUrl::new_tab(docs));
    }
    clicked
}

fn agents_checklist(
    ui: &mut egui::Ui,
    state: &ManagerState,
    clients: &[ClientInfo],
    palette: &Palette,
    enabled: bool,
) -> Vec<(String, bool)> {
    if clients.is_empty() {
        muted(ui, palette, "No agents were found on this computer.");
        return Vec::new();
    }
    let mut changes = Vec::new();
    for client in clients {
        let mut checked = client.installed || state.is_selected(&client.id);
        let can_tick = enabled && !client.installed && client.can_install;
        let changed = ui
            .horizontal_wrapped(|ui| {
                let response =
                    ui.add_enabled(can_tick, egui::Checkbox::new(&mut checked, &client.title));
                let (state_label, color) = if client.installed {
                    ("Installed", palette.status_done)
                } else {
                    ("Not installed", palette.fg_muted)
                };
                ui.label(RichText::new(state_label).size(11.0).color(color));
                if !client.installed && !client.can_install && is_https_url(&client.docs) {
                    let _ = vendor_link(ui, enabled, palette, &client.docs, "Install from vendor");
                }
                response.changed()
            })
            .inner;
        if changed {
            changes.push((client.id.clone(), checked));
        }
    }
    changes
}

fn vendor_terms(ui: &mut egui::Ui, palette: &Palette, clients: &[ClientInfo], enabled: bool) {
    if clients.is_empty() {
        return;
    }
    muted(
        ui,
        palette,
        "Installing an agent means you accept its vendor's terms:",
    );
    ui.horizontal_wrapped(|ui| {
        for (index, client) in clients.iter().enumerate() {
            let suffix = if index + 1 == clients.len() { "." } else { "," };
            let label = format!("{}{suffix}", client.title);
            if is_https_url(&client.docs) {
                let _ = vendor_link(ui, enabled, palette, &client.docs, &label);
            } else {
                ui.label(RichText::new(&label).size(11.5).color(palette.fg_muted));
            }
        }
    });
}

fn folder_field(
    ui: &mut egui::Ui,
    palette: &Palette,
    enabled: bool,
    label: &str,
    value: &mut String,
    help: &str,
) {
    ui.add_space(6.0);
    strong_text(ui, label, 12.0, palette.fg);
    ui.add_enabled(
        enabled,
        egui::TextEdit::singleline(value).desired_width(f32::INFINITY),
    );
    muted(ui, palette, help);
}

fn agents_form(
    ui: &mut egui::Ui,
    state: &mut ManagerState,
    palette: &Palette,
    enabled: bool,
    now_ms: f64,
    submit_label: &str,
) {
    let clients = state
        .status
        .as_ref()
        .map(|s| s.clients.as_slice())
        .unwrap_or(&[]);
    let changes = agents_checklist(ui, state, clients, palette, enabled);
    vendor_terms(ui, palette, clients, enabled);
    for (id, checked) in changes {
        state.set_selected(&id, checked);
    }
    folder_field(
        ui,
        palette,
        enabled,
        "Projects folder",
        &mut state.projects_input,
        PROJECTS_HELP,
    );
    ui.add_space(6.0);
    let _ = checkbox(
        ui,
        enabled,
        &mut state.meaning_search,
        "Include meaning search (about 25 MB download)",
    );
    ui.add_space(8.0);
    if primary_button(ui, enabled, palette, submit_label) {
        state.click(ButtonId::SetupSubmit, now_ms);
    }
}

fn setup_page(
    ui: &mut egui::Ui,
    state: &mut ManagerState,
    palette: &Palette,
    now_ms: f64,
    first_run: bool,
) {
    let (heading, sentence, card_heading, submit_label) = if first_run {
        (
            "Set up Agent Hub",
            "Choose the agents and projects folder to prepare this computer.",
            "Choose agents and projects",
            "Set up Agent Hub",
        )
    } else {
        (
            "Agents",
            "Choose the agents to add and install their integrations.",
            "Agents",
            "Install selected agents",
        )
    };
    page_heading(ui, palette, heading, sentence);
    let enabled = state.controls_enabled();
    card(ui, palette, card_heading, AGENT_HELP, |ui| {
        agents_form(ui, state, palette, enabled, now_ms, submit_label)
    });
}

fn overview_page(ui: &mut egui::Ui, state: &mut ManagerState, palette: &Palette, now_ms: f64) {
    page_heading(
        ui,
        palette,
        "Overview",
        "Review your installation, check for updates and see which agents are installed.",
    );
    let enabled = state.controls_enabled();
    card(
        ui,
        palette,
        "Diagnostics and updates",
        "Check this installation for problems or look for a newer version of Agent Hub.",
        |ui| {
            ui.horizontal_wrapped(|ui| {
                if primary_button(ui, enabled, palette, "Run diagnostics") {
                    state.click(ButtonId::Doctor, now_ms);
                }
                if secondary_button(ui, enabled, "Check for updates") {
                    state.click(ButtonId::CheckUpdate, now_ms);
                }
            });
        },
    );
    let clients = state
        .status
        .as_ref()
        .map(|s| s.clients.as_slice())
        .unwrap_or(&[]);
    card(
        ui,
        palette,
        "Installed agents",
        "Agents that are ready to use with Agent Hub.",
        |ui| {
            let installed: Vec<&ClientInfo> = clients.iter().filter(|c| c.installed).collect();
            if installed.is_empty() {
                muted(ui, palette, "No agents are installed yet.");
            }
            for client in installed {
                ui.horizontal_wrapped(|ui| {
                    ui.label(
                        RichText::new(&client.title)
                            .size(12.5)
                            .strong()
                            .color(palette.fg),
                    );
                    ui.label(
                        RichText::new("Installed")
                            .size(11.0)
                            .color(palette.status_done),
                    );
                });
            }
        },
    );
}

fn maintenance_page(ui: &mut egui::Ui, state: &mut ManagerState, palette: &Palette, now_ms: f64) {
    page_heading(
        ui,
        palette,
        "Maintenance",
        "Update Agent Hub and keep your integrations in good shape.",
    );
    let enabled = state.controls_enabled();
    card(
        ui,
        palette,
        "Update",
        "Preview what an update would change or apply the latest version.",
        |ui| {
            ui.horizontal_wrapped(|ui| {
                if secondary_button(ui, enabled, "Preview update") {
                    state.click(ButtonId::PreviewUpdate, now_ms);
                }
                if primary_button(ui, enabled, palette, "Apply update") {
                    state.click(ButtonId::Ask(ConfirmKind::Update), now_ms);
                }
            });
            ui.add_space(4.0);
            muted(
                ui,
                palette,
                "Updates preserve local changes. Restart clients listed in the results.",
            );
            let _ = checkbox(
                ui,
                enabled,
                &mut state.keep_local,
                "Keep current source code",
            );
            let _ = checkbox(
                ui,
                enabled,
                &mut state.include_embeddings,
                "Include local embeddings",
            );
        },
    );
    card(
        ui,
        palette,
        "Integrations",
        "Install or repair the hooks and settings for your agent apps, roll back the last change, or remove Agent Hub from them.",
        |ui| {
            ui.horizontal_wrapped(|ui| {
                if primary_button(ui, enabled, palette, "Install integrations") {
                    state.click(ButtonId::Ask(ConfirmKind::Install), now_ms);
                }
                if secondary_button(ui, enabled, "Repair") {
                    state.click(ButtonId::Ask(ConfirmKind::Repair), now_ms);
                }
                if secondary_button(ui, enabled, "Roll back last change") {
                    state.click(ButtonId::Ask(ConfirmKind::Rollback), now_ms);
                }
                if secondary_button(ui, enabled, "Uninstall integrations") {
                    state.click(ButtonId::Ask(ConfirmKind::Uninstall), now_ms);
                }
            });
            muted(
                ui,
                palette,
                "Uninstall keeps your projects, models and source files.",
            );
        },
    );
    card(
        ui,
        palette,
        "Old files",
        "Review files that are no longer needed, then remove them if you want.",
        |ui| {
            if secondary_button(ui, enabled, "Clean up old files") {
                state.click(ButtonId::Cleanup, now_ms);
            }
        },
    );
}

fn settings_page(ui: &mut egui::Ui, state: &mut ManagerState, palette: &Palette, now_ms: f64) {
    page_heading(
        ui,
        palette,
        "Settings",
        "Choose how Agent Hub behaves and where it opens a terminal.",
    );
    let enabled = state.controls_enabled();
    let (notifications, auto_launch, auto_update) = state
        .status
        .as_ref()
        .map(|s| (s.notifications, s.auto_launch, s.auto_update))
        .unwrap_or((false, false, false));
    card(
        ui,
        palette,
        "Startup and updates",
        "Choose what Agent Hub does when it starts.",
        |ui| {
            let mut value = notifications;
            if checkbox(
                ui,
                enabled,
                &mut value,
                "Check for updates daily when Agent Hub starts",
            ) {
                state.click(ButtonId::Notifications(value), now_ms);
            }
            let mut value = auto_launch;
            if checkbox(
                ui,
                enabled,
                &mut value,
                "Open this manager when an agent app starts",
            ) {
                state.click(ButtonId::AutoLaunch(value), now_ms);
            }
            let mut value = auto_update;
            if checkbox(
                ui,
                enabled,
                &mut value,
                "Update the agent apps when Harness Hub opens",
            ) {
                state.click(ButtonId::AutoUpdate(value), now_ms);
            }
        },
    );
    card(
        ui,
        palette,
        "Runtime variant",
        "Choose how Agent Hub opens its window and searches project files. Auto uses the native Rust components when they are available and falls back to JavaScript and the browser otherwise.",
        |ui| {
            ui.add_enabled_ui(enabled, |ui| {
                ui.radio_value(&mut state.variant_choice, "auto".to_string(), "Auto");
                ui.radio_value(
                    &mut state.variant_choice,
                    "js".to_string(),
                    "JavaScript (browser window, JavaScript search)",
                );
                ui.radio_value(
                    &mut state.variant_choice,
                    "rust".to_string(),
                    "Rust (native window, native search)",
                );
            });
            if let Some(runtime) = state.status.as_ref().and_then(|s| s.runtime.as_ref()) {
                let current = format!(
                    "Current requested variant: {}.",
                    mode_name(&runtime.requested)
                );
                muted(ui, palette, &current);
                muted(ui, palette, &runtime.effective);
                if let Some(unavailable) = &runtime.unavailable {
                    text(ui, unavailable, 11.5, palette.status_warn);
                }
            }
            muted(
                ui,
                palette,
                "Restart open agent apps and the Harness Hub window after changing the variant so they load the other window and search components.",
            );
            if primary_button(ui, enabled, palette, "Save runtime variant") {
                state.click(ButtonId::Variant, now_ms);
            }
        },
    );
    card(
        ui,
        palette,
        "Open terminal",
        "Open a terminal window in a project folder or in the Agent Hub app folder. Agent Hub only opens the terminal; it does not run commands for you.",
        |ui| {
            strong_text(ui, "Terminal folder (optional)", 12.0, palette.fg);
            let response = ui.add_enabled(
                enabled,
                egui::TextEdit::singleline(&mut state.terminal_input)
                    .hint_text("Leave empty for the Agent Hub app folder")
                    .desired_width(f32::INFINITY),
            );
            if response.changed() {
                state.terminal_touched = true;
            }
            muted(
                ui,
                palette,
                "Enter an existing folder, or leave empty to open the folder where Agent Hub is installed.",
            );
            if let Some(note) = &state.terminal_note {
                muted(ui, palette, note);
            }
            if secondary_button(ui, enabled, "Open terminal") {
                state.click(ButtonId::Terminal, now_ms);
            }
        },
    );
    if let Some(status) = state.status.as_ref().filter(|s| s.app_supported) {
        let installed = status.app_installed;
        let (title, description, add_label, remove_label, pin) = match status.platform.as_str() {
            "darwin" => (
                "Applications folder",
                "Add Harness Hub as its own app, so you can open it from the Applications folder. It has a button for this manager.",
                "Add to Applications folder",
                "Remove from Applications folder",
                None,
            ),
            "linux" => (
                "App menu entry",
                "Add Harness Hub as its own app, so you can open it from the app menu. It has a button for this manager.",
                "Add to app menu",
                "Remove from app menu",
                None,
            ),
            _ => (
                "Start menu entry",
                "Add Harness Hub as its own app, so you can open it from the Start menu. It has a button for this manager.",
                "Add to Start menu",
                "Remove from Start menu",
                Some("To pin it: right-click its taskbar icon and choose Pin to taskbar."),
            ),
        };
        card(ui, palette, title, description, |ui| {
            if let Some(pin) = pin {
                muted(ui, palette, pin);
            }
            let label = if installed { remove_label } else { add_label };
            if secondary_button(ui, enabled, label) {
                state.click(ButtonId::AppToggle, now_ms);
            }
        });
    }
}

fn next_steps_page(ui: &mut egui::Ui, state: &mut ManagerState, palette: &Palette, now_ms: f64) {
    page_heading(
        ui,
        palette,
        "Agent Hub is installed",
        "Finish the steps below to start using it.",
    );
    let steps = state.next_steps();
    let enabled = state.controls_enabled();
    card(
        ui,
        palette,
        "Next steps",
        "Finish these steps to start using Agent Hub.",
        |ui| {
            for step in &steps {
                let color = if step.warning {
                    palette.status_warn
                } else {
                    palette.fg
                };
                text(ui, &format!("• {}", step.text), 12.0, color);
                if let Some(link) = &step.link {
                    let _ = vendor_link(ui, enabled, palette, link, "Open vendor page");
                }
            }
            ui.add_space(6.0);
            if primary_button(ui, enabled, palette, "Open manager") {
                state.click(ButtonId::OpenManager, now_ms);
            }
        },
    );
}

fn event_color(palette: &Palette, status: &str) -> Color32 {
    match status {
        "warning" | "planned" | "restart" => palette.status_warn,
        "available" => palette.status_done,
        _ => palette.fg_muted,
    }
}

fn results(ui: &mut egui::Ui, state: &ManagerState, palette: &Palette) {
    if let Some(error) = &state.error {
        egui::Frame::new()
            .fill(palette.status_failed_bg)
            .stroke(Stroke::new(1.0, palette.status_failed_border))
            .corner_radius(CornerRadius::same(style::RADIUS))
            .inner_margin(Margin::same(8))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                text(ui, error, 12.0, palette.status_failed);
            });
        ui.add_space(6.0);
    }
    if state.results_title.is_empty() && state.events.is_empty() {
        return;
    }
    ui.add_space(4.0);
    if !state.results_title.is_empty() {
        strong_text(ui, &state.results_title, 13.5, palette.fg);
    }
    for event in state.ordered_events() {
        ui.horizontal_wrapped(|ui| {
            ui.label(
                RichText::new(event_status_word(&event.status))
                    .size(11.0)
                    .strong()
                    .color(event_color(palette, &event.status)),
            );
            if !event.id.is_empty() {
                ui.label(RichText::new(&event.id).size(11.0).color(palette.fg_muted));
            }
        });
        text(ui, &event.message, 12.0, palette.fg);
        ui.add_space(2.0);
    }
}

fn modal_frame(palette: &Palette) -> egui::Frame {
    egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border_strong))
        .corner_radius(CornerRadius::same(style::RADIUS))
        .inner_margin(Margin::same(14))
}

fn dialog_modal(ctx: &egui::Context, state: &mut ManagerState, palette: &Palette, now_ms: f64) {
    let focus = state.take_dialog_focus();
    let Some(dialog) = state.dialog.as_ref() else {
        return;
    };
    let (id, width) = match dialog {
        Dialog::Confirm(_) => ("manager_confirm", 420.0),
        Dialog::Cleanup(_) => ("manager_cleanup", 460.0),
    };
    let response = egui::Modal::new(egui::Id::unique(id))
        .frame(modal_frame(palette))
        .show(ctx, |ui| {
            ui.set_max_width(width);
            match dialog {
                Dialog::Confirm(kind) => {
                    text(ui, &kind.question(), 13.0, palette.fg);
                    ui.add_space(8.0);
                    ui.horizontal(|ui| {
                        let cancel = ui.add(egui::Button::new("Cancel"));
                        if focus {
                            cancel.request_focus();
                        }
                        if primary_button(ui, true, palette, kind.confirm_label()) {
                            Some(ButtonId::Confirm)
                        } else if cancel.clicked() {
                            Some(ButtonId::Cancel)
                        } else {
                            None
                        }
                    })
                    .inner
                }
                Dialog::Cleanup(question) => {
                    strong_text(ui, "Old files can be removed", 14.0, palette.fg);
                    muted(
                        ui,
                        palette,
                        "Remove the files listed below? Choose No to keep them. Removal cannot be undone.",
                    );
                    egui::ScrollArea::vertical()
                        .id_salt("manager_cleanup_list")
                        .max_height(180.0)
                        .auto_shrink([false, true])
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            for item in &question.items {
                                text(ui, &format!("• {}", item.message), 12.0, palette.fg);
                            }
                        });
                    ui.add_space(8.0);
                    ui.horizontal_wrapped(|ui| {
                        let keep = accent_response(ui, true, palette, "No, keep files");
                        if focus {
                            keep.request_focus();
                        }
                        let remove = ui
                            .add(
                                egui::Button::new("Yes, remove old files")
                                    .corner_radius(CornerRadius::same(style::RADIUS_SMALL)),
                            )
                            .clicked();
                        if keep.clicked() {
                            Some(ButtonId::CleanupKeep)
                        } else if remove {
                            Some(ButtonId::CleanupRemove)
                        } else {
                            None
                        }
                    })
                    .inner
                }
            }
        });
    let clicked = response.inner;
    let close = response.should_close();
    let confirm = matches!(state.dialog, Some(Dialog::Confirm(_)));
    let button = match (confirm, clicked, close) {
        (true, Some(ButtonId::Confirm), _) => Some(ButtonId::Confirm),
        (true, _, true) | (true, Some(ButtonId::Cancel), _) => Some(ButtonId::Cancel),
        (false, _, true) | (false, Some(ButtonId::CleanupKeep), _) => Some(ButtonId::CleanupKeep),
        (false, Some(ButtonId::CleanupRemove), _) => Some(ButtonId::CleanupRemove),
        _ => None,
    };
    if let Some(button) = button {
        state.click(button, now_ms);
    }
}
