//! The left panel: chats, their status and the helper count.

use crate::state::Chat;
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Align, CornerRadius, Layout, RichText, ScrollArea, Sense, UiBuilder};

pub const SIDEBAR_WIDTH: f32 = 236.0;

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
    Changelog,
    Settings,
}
impl View {
    pub fn title(self) -> &'static str {
        match self {
            Self::Canvas => "Canvas",
            Self::Presets => "Presets & Pipeline",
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
    pub update: Option<&'a hub_protocol::UpdateStatus>,
    pub busy: Option<&'a str>,
    pub active_chat: Option<&'a str>,
}

#[derive(Debug, Default)]
pub struct SidebarAction {
    pub toggle: bool,
    pub view: Option<View>,
    pub update: bool,
    pub center_on: Option<String>,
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
            .button("«")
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
    for (view, icon) in [
        (View::Canvas, "▦"),
        (View::Presets, "≡"),
        (View::Changelog, "☷"),
        (View::Settings, "⚙"),
    ] {
        if ui
            .selectable_label(nav.view == view, if icons { icon } else { view.title() })
            .on_hover_text(view.title())
            .clicked()
        {
            action.view = Some(view);
        }
    }
    ui.separator();
    let update = nav.update.filter(|status| status.available);
    let footer_height = 52.0
        + if nav.open.is_some() { 32.0 } else { 0.0 }
        + if update.is_some() { 32.0 } else { 0.0 };
    let list_height = (ui.available_height() - footer_height).max(32.0);
    if !icons {
        ScrollArea::vertical()
            .id_salt("sidebar_chats")
            .auto_shrink([false, false])
            .max_height(list_height)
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

    ui.with_layout(Layout::bottom_up(Align::Min), |ui| {
        if let Some(status) = update {
            let updating = nav.busy == Some("update");
            let label = super::settings::update_button_label(status, updating);
            let disabled = updating || nav.busy == Some("restart");
            let button = egui::Button::new(if icons { "↑" } else { &label })
                .fill(ui.visuals().selection.bg_fill);
            action.update = ui
                .add_enabled(!disabled, button)
                .on_hover_text(label)
                .clicked();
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
        if icons {
            return;
        }
        ui.add_space(3.0);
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
        ui.add_space(6.0);
        ui.add(
            egui::Label::new(
                RichText::new(format!("{helpers_running} helpers running"))
                    .size(12.0)
                    .color(palette.fg_muted),
            )
            .selectable(false),
        );
    });

    action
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
