//! The top bar: view title, connection note, the Show choice and the canvas controls.

use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Align, Layout, RichText};
use hub_protocol::ShowMode;

pub const TOOLBAR_HEIGHT: f32 = 44.0;
pub const VIEW_TITLE: &str = "Canvas";
pub const CONNECTION_LOST: &str = "Connection lost. Trying again…";
pub const ZOOM_STEP: f64 = 1.15;

pub struct ToolbarView<'a> {
    pub sidebar_visible: bool,
    pub connected: bool,
    pub status_message: Option<&'a str>,
    pub show: ShowMode,
    pub zoom_percent: i32,
}

#[derive(Debug, Default)]
pub struct ToolbarAction {
    pub toggle_sidebar: bool,
    pub show: Option<ShowMode>,
    pub clear_finished: bool,
    pub auto_arrange: bool,
    pub fit: bool,
    pub zoom_in: bool,
    pub zoom_out: bool,
    pub reset_zoom: bool,
}

pub fn show(ui: &mut egui::Ui, palette: &Palette, view: &ToolbarView<'_>) -> ToolbarAction {
    let mut action = ToolbarAction::default();

    ui.horizontal_centered(|ui| {
        let toggle =
            egui::Button::selectable(view.sidebar_visible, RichText::new("Sidebar").size(11.5));
        if ui
            .add(toggle)
            .on_hover_text("Toggle sidebar (Ctrl+B)")
            .clicked()
        {
            action.toggle_sidebar = true;
        }

        ui.add(
            egui::Label::new(
                RichText::new(VIEW_TITLE)
                    .size(13.5)
                    .strong()
                    .color(palette.fg),
            )
            .selectable(false),
        );

        if !view.connected {
            ui.add(
                egui::Label::new(
                    RichText::new(CONNECTION_LOST)
                        .size(11.5)
                        .color(palette.status_warn)
                        .background_color(palette.status_warn_bg),
                )
                .wrap_mode(egui::TextWrapMode::Truncate)
                .selectable(false),
            )
            .on_hover_text(CONNECTION_LOST);
        }
        if let Some(message) = view.status_message {
            ui.add(
                egui::Label::new(
                    RichText::new(message)
                        .size(11.5)
                        .color(palette.status_failed)
                        .background_color(palette.status_failed_bg),
                )
                .wrap_mode(egui::TextWrapMode::Truncate),
            )
            .on_hover_text(message);
        }

        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            let zoom_label = format!("{}%", view.zoom_percent);
            if ui
                .add(egui::Button::new(
                    RichText::new(zoom_label).monospace().size(11.0),
                ))
                .on_hover_text("Reset zoom to 100% (0)")
                .clicked()
            {
                action.reset_zoom = true;
            }
            if ui
                .add(egui::Button::new(RichText::new("+").size(12.0)))
                .on_hover_text("Zoom in (+)")
                .clicked()
            {
                action.zoom_in = true;
            }
            if ui
                .add(egui::Button::new(RichText::new("-").size(12.0)))
                .on_hover_text("Zoom out (-)")
                .clicked()
            {
                action.zoom_out = true;
            }
            if ui
                .add(egui::Button::new(RichText::new("Fit").size(11.5)))
                .on_hover_text("Fit tree to view (F)")
                .clicked()
            {
                action.fit = true;
            }
            if ui
                .add(egui::Button::new(RichText::new("Auto arrange").size(11.5)))
                .on_hover_text("Auto arrange nodes (A)")
                .clicked()
            {
                action.auto_arrange = true;
            }
            if ui
                .add(egui::Button::new(
                    RichText::new("Clear finished").size(11.5),
                ))
                .on_hover_text("Remove finished helpers")
                .clicked()
            {
                action.clear_finished = true;
            }
            for (mode, label) in [
                (ShowMode::All, "All"),
                (ShowMode::Active, "Active"),
                (ShowMode::Task, "Task"),
            ] {
                if ui
                    .selectable_label(view.show == mode, RichText::new(label).size(11.5))
                    .on_hover_text("Show helpers")
                    .clicked()
                {
                    action.show = Some(mode);
                }
            }
            ui.add(
                egui::Label::new(RichText::new("Show").size(11.5).color(palette.fg_faint))
                    .selectable(false),
            );
        });
    });

    action
}
