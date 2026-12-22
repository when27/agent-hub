//! The left panel: chats, AI processes, open harnesses and the helper count.

use crate::state::{self, Chat};
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Align, CornerRadius, Layout, RichText, ScrollArea, Sense, UiBuilder};
use hub_protocol::{ProcessRecord, ProcessState};

pub const SIDEBAR_WIDTH: f32 = 236.0;
pub(super) const FOLD_GLYPH: &str = "«";
pub(super) const MANAGER_GLYPH: &str = "↗";
pub(super) const UPDATE_GLYPH: &str = "↑";
/// The sidebar order and the monospace glyphs used in icons-only mode. The bundled monospace font
/// has every one of them.
pub(super) const NAV_VIEWS: [(View, &str); 5] = [
    (View::Canvas, "▦"),
    (View::Presets, "≡"),
    (View::Terminal, "❯"),
    (View::Changelog, "▤"),
    (View::Settings, "⊞"),
];

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Expanded,
    Icons,
    Hidden,
}
impl Mode {
    pub fn next(self) -> Self {
        match self {
            Self::Expanded => Self::Icons,
            Self::Icons => Self::Hidden,
            Self::Hidden => Self::Expanded,
        }
    }
}

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
pub enum View {
    #[default]
    Canvas,
    Presets,
    Terminal,
    Changelog,
    Settings,
}
impl View {
    pub fn title(self) -> &'static str {
        match self {
            Self::Canvas => "Canvas",
            Self::Presets => "Presets & Pipeline",
            Self::Terminal => "Terminal",
            Self::Changelog => "Changelog",
            Self::Settings => "Settings",
        }
    }
}

#[derive(Default)]
pub struct Navigation<'a> {
    pub mode: Mode,
    pub view: View,
    pub open: Option<&'a [String]>,
    pub processes: &'a [ProcessRecord],
    pub processes_state: ProcessState,
    pub update: Option<&'a hub_protocol::UpdateStatus>,
    pub busy: Option<&'a str>,
    pub active_chat: Option<&'a str>,
}

#[derive(Debug, Default)]
pub struct SidebarAction {
    pub toggle: bool,
    pub view: Option<View>,
    pub update: bool,
    pub manager: bool,
    pub center_on: Option<String>,
    pub focus_processes: bool,
}

pub fn show(
    ui: &mut egui::Ui,
    palette: &Palette,
    chats: &[Chat],
    version: &str,
    helpers_running: usize,
    nav: Navigation<'_>,
) -> SidebarAction {
    let mut action = SidebarAction::default();

    let icons = nav.mode == Mode::Icons;
    if icons {
        action.toggle = ui
            .add(egui::Button::new(glyph_text(FOLD_GLYPH)))
            .on_hover_text("Hide sidebar (Ctrl+B)")
            .clicked();
    } else {
        ui.horizontal(|ui| {
            ui.add(
                egui::Label::new(
                    RichText::new("Harness Hub")
                        .size(13.0)
                        .strong()
                        .color(palette.fg),
                )
                .selectable(false),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if ui
                    .add(egui::Button::new(RichText::new("Fold").size(11.0)))
                    .on_hover_text("Toggle sidebar (Ctrl+B)")
                    .clicked()
                {
                    action.toggle = true;
                }
            });
        });
    }
    ui.separator();
    for (view, icon) in NAV_VIEWS {
        let label = if icons {
            glyph_text(icon)
        } else {
            RichText::new(view.title())
        };
        if ui
            .selectable_label(nav.view == view, label)
            .on_hover_text(view.title())
            .clicked()
        {
            action.view = Some(view);
        }
    }
    let manager_label = if icons {
        glyph_text(MANAGER_GLYPH)
    } else {
        RichText::new("Manage Agent Hub")
    };
    if ui
        .selectable_label(false, manager_label)
        .on_hover_text("Set up, update and repair Agent Hub in its own window")
        .clicked()
    {
        action.manager = true;
    }
    ui.separator();
    let update = nav.update.filter(|status| status.available);
    let summary = state::summarize_processes(nav.processes, nav.processes_state);
    if icons {
        compact_icons_processes(ui, palette, &summary);
    }
    // A panel measures the AI Processes block and the footer, so the chat list gets the rest.
    let footer_panel = egui::Panel::bottom("sidebar_footer")
        .resizable(false)
        .show_separator_line(false)
        .frame(egui::Frame::new())
        .show(ui, |ui| {
            if !icons {
                ui.separator();
                ai_processes_panel(ui, palette, nav.processes_state, &summary, &mut action);
            }
            footer(
                ui,
                palette,
                &nav,
                update,
                version,
                helpers_running,
                &mut action,
            );
        });
    // A panel learns its height from its content one pass late; draw the pass again when it changed.
    let height_id = egui::Id::unique("sidebar_footer_height");
    let height = footer_panel.response.rect.height();
    let previous = ui.ctx().data_mut(|data| {
        let previous = data.get_temp::<f32>(height_id);
        data.insert_temp(height_id, height);
        previous
    });
    if previous != Some(height) {
        ui.ctx().request_discard("sidebar footer height");
    }
    if !icons {
        ScrollArea::vertical()
            .id_salt("sidebar_chats")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                if chats.is_empty() {
                    ui.add(
                        egui::Label::new(
                            RichText::new("No chats yet")
                                .size(12.0)
                                .color(palette.fg_faint),
                        )
                        .wrap()
                        .selectable(false),
                    );
                }
                for chat in chats {
                    let active = nav.active_chat == Some(chat.key.as_str());
                    if chat_item(ui, palette, chat, active).clicked() {
                        action.center_on = Some(chat.key.clone());
                    }
                    ui.add_space(2.0);
                }
            });
    }

    action
}

/// Helper count, version, open apps and the update button.
fn footer(
    ui: &mut egui::Ui,
    palette: &Palette,
    nav: &Navigation<'_>,
    update: Option<&hub_protocol::UpdateStatus>,
    version: &str,
    helpers_running: usize,
    action: &mut SidebarAction,
) {
    let icons = nav.mode == Mode::Icons;
    if !icons {
        ui.add(
            egui::Label::new(
                RichText::new(format!("{helpers_running} helpers running"))
                    .size(12.0)
                    .color(palette.fg_muted),
            )
            .selectable(false),
        );
        ui.add_space(6.0);
        let version_text = if version.is_empty() {
            "v—".to_owned()
        } else {
            format!("v{version}")
        };
        ui.add(
            egui::Label::new(
                RichText::new(version_text)
                    .monospace()
                    .size(11.0)
                    .color(palette.fg_faint),
            )
            .selectable(false),
        );
        ui.add_space(3.0);
    }
    if !icons && let Some(open) = nav.open {
        let names = open
            .iter()
            .map(|h| hub_protocol::harness_label(h))
            .collect::<Vec<_>>()
            .join(", ");
        let text = format!("Open: {}", if names.is_empty() { "None" } else { &names });
        ui.add(egui::Label::new(text.clone()).truncate())
            .on_hover_text(text);
    }
    if let Some(status) = update {
        let updating = nav.busy == Some("update");
        let label = super::settings::update_button_label(status, updating);
        let disabled = updating || nav.busy == Some("restart");
        let button = egui::Button::new(if icons {
            glyph_text(UPDATE_GLYPH)
        } else {
            RichText::new(&label)
        })
        .fill(ui.visuals().selection.bg_fill);
        action.update = ui
            .add_enabled(!disabled, button)
            .on_hover_text(label)
            .clicked();
    }
}

fn glyph_text(glyph: &str) -> RichText {
    RichText::new(glyph).monospace()
}

fn chat_item(ui: &mut egui::Ui, palette: &Palette, chat: &Chat, active: bool) -> egui::Response {
    let width = ui.available_width();
    let (rect, response) = ui.allocate_exact_size(egui::vec2(width, 42.0), Sense::click());
    if active {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(4), palette.surface);
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(4),
            egui::Stroke::new(1.0, palette.border),
            egui::StrokeKind::Inside,
        );
    } else if response.hovered() {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(4), palette.surface_hover);
    }

    let inner = rect.shrink2(egui::vec2(8.0, 5.0));
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(inner)
            .layout(Layout::top_down(Align::Min)),
    );
    child.shrink_clip_rect(inner);
    child.spacing_mut().item_spacing = egui::vec2(4.0, 1.0);
    child.spacing_mut().interact_size = egui::vec2(0.0, 14.0);

    child.horizontal(|ui| {
        let (dot_rect, _) = ui.allocate_exact_size(egui::vec2(10.0, 14.0), Sense::hover());
        ui.painter().circle_filled(
            dot_rect.center(),
            3.5,
            super::style::status_color(palette, chat.status),
        );
        let badge_width = if chat.running > 0 { 24.0 } else { 0.0 };
        let name_width = (ui.available_width() - badge_width).max(10.0);
        super::style::truncated_label(
            ui,
            RichText::new(&chat.harness_name)
                .size(12.0)
                .strong()
                .color(palette.fg),
            name_width,
            14.0,
            false,
        );
        if chat.running > 0 {
            ui.add(
                egui::Label::new(
                    RichText::new(chat.running.to_string())
                        .monospace()
                        .size(10.5)
                        .color(palette.accent)
                        .background_color(palette.accent_soft),
                )
                .selectable(false),
            );
        }
    });

    child.horizontal(|ui| {
        let status_width = 62.0;
        let folder_width = (ui.available_width() - status_width).max(10.0);
        super::style::truncated_label(
            ui,
            RichText::new(&chat.folder)
                .monospace()
                .size(10.5)
                .color(palette.fg_faint),
            folder_width,
            14.0,
            false,
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.add(
                egui::Label::new(
                    RichText::new(&chat.status_text)
                        .size(10.5)
                        .color(palette.fg_faint),
                )
                .truncate()
                .selectable(false),
            );
        });
    });

    response
}

fn count_badge(ui: &mut egui::Ui, palette: &Palette, count: usize) {
    let label = ui.add(
        egui::Label::new(
            RichText::new(count.to_string())
                .monospace()
                .size(10.0)
                .color(palette.fg_muted)
                .background_color(palette.surface),
        )
        .selectable(false),
    );
    label.on_hover_text(format!(
        "{count} AI {} detected",
        if count == 1 { "process" } else { "processes" }
    ));
}

/// Icons-only mode keeps just the compact AI process count.
fn compact_icons_processes(ui: &mut egui::Ui, palette: &Palette, summary: &state::ProcessSummary) {
    if !summary.show_count {
        return;
    }
    ui.vertical_centered(|ui| {
        count_badge(ui, palette, summary.total);
    });
}

/// The compact AI Processes legend, state note, and "Show on canvas" action. The full
/// per-instance inventory lives on the canvas process lane instead of the sidebar.
fn ai_processes_panel(
    ui: &mut egui::Ui,
    palette: &Palette,
    state: ProcessState,
    summary: &state::ProcessSummary,
    action: &mut SidebarAction,
) {
    ui.horizontal(|ui| {
        ui.add(
            egui::Label::new(
                RichText::new("AI PROCESSES")
                    .size(10.5)
                    .strong()
                    .color(palette.fg_faint),
            )
            .selectable(false),
        );
        if summary.show_count {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                count_badge(ui, palette, summary.total);
            });
        }
    });
    if !summary.note.is_empty() {
        let color = if state == ProcessState::Loading {
            palette.fg_muted
        } else {
            palette.fg_faint
        };
        ui.add(
            egui::Label::new(RichText::new(summary.note).size(11.0).color(color))
                .wrap()
                .selectable(false),
        );
    }
    if summary.show_legend {
        ui.spacing_mut().item_spacing = egui::vec2(4.0, 4.0);
        for (source, label, count) in [
            (hub_protocol::ProcessSource::Mcp, "MCP native", summary.mcp),
            (
                hub_protocol::ProcessSource::Foreign,
                "Foreign AI",
                summary.foreign,
            ),
            (
                hub_protocol::ProcessSource::Unknown,
                "Unknown",
                summary.unknown,
            ),
        ] {
            ui.horizontal(|ui| {
                let (dot_rect, _) = ui.allocate_exact_size(egui::vec2(10.0, 14.0), Sense::hover());
                let dot_color = match source {
                    hub_protocol::ProcessSource::Mcp => palette.accent,
                    hub_protocol::ProcessSource::Foreign => palette.status_warn,
                    hub_protocol::ProcessSource::Unknown => palette.fg_faint,
                };
                if source == hub_protocol::ProcessSource::Unknown {
                    ui.painter()
                        .circle_filled(dot_rect.center(), 3.5, palette.surface);
                    ui.painter().circle_stroke(
                        dot_rect.center(),
                        3.5,
                        egui::Stroke::new(1.0, palette.border_strong),
                    );
                } else {
                    ui.painter()
                        .circle_filled(dot_rect.center(), 3.5, dot_color);
                }
                let text_color = if count == 0 {
                    palette.fg_faint
                } else {
                    palette.fg_muted
                };
                ui.add(
                    egui::Label::new(RichText::new(label).size(11.0).color(text_color))
                        .truncate()
                        .selectable(false),
                );
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.add(
                        egui::Label::new(
                            RichText::new(count.to_string())
                                .monospace()
                                .size(10.0)
                                .color(if count == 0 {
                                    palette.fg_faint
                                } else {
                                    palette.fg
                                })
                                .background_color(palette.surface),
                        )
                        .selectable(false),
                    );
                });
            });
        }
    }
    let locate = egui::Button::new(RichText::new("Show on canvas").size(11.0));
    if ui
        .add_sized([ui.available_width().max(1.0), 22.0], locate)
        .on_hover_text("Fit the AI process lane on the canvas")
        .clicked()
    {
        action.focus_processes = true;
    }
}
