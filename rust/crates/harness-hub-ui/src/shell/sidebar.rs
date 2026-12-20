//! The left panel: chats, their status and the helper count.

use crate::state::Chat;
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Align, CornerRadius, Layout, RichText, ScrollArea, Sense, UiBuilder};

pub const SIDEBAR_WIDTH: f32 = 236.0;

#[derive(Debug, Default)]
pub struct SidebarAction {
    pub toggle: bool,
    pub center_on: Option<String>,
}

pub fn show(
    ui: &mut egui::Ui,
    palette: &Palette,
    chats: &[Chat],
    version: &str,
    helpers_running: usize,
) -> SidebarAction {
    let mut action = SidebarAction::default();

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
                .add(egui::Button::new(RichText::new("Hide").size(11.0)))
                .on_hover_text("Toggle sidebar (Ctrl+B)")
                .clicked()
            {
                action.toggle = true;
            }
        });
    });
    ui.separator();

    let footer_height = 52.0;
    let list_height = (ui.available_height() - footer_height).max(32.0);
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
                if chat_item(ui, palette, chat).clicked() {
                    action.center_on = Some(chat.key.clone());
                }
                ui.add_space(2.0);
            }
        });

    ui.with_layout(Layout::bottom_up(Align::Min), |ui| {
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

fn chat_item(ui: &mut egui::Ui, palette: &Palette, chat: &Chat) -> egui::Response {
    let width = ui.available_width();
    let (rect, response) = ui.allocate_exact_size(egui::vec2(width, 42.0), Sense::click());
    if response.hovered() {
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
