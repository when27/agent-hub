//! The top bar: view title, connection note, the Show choice and the canvas controls.

use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Align, Layout, RichText};
use hub_protocol::ShowMode;

pub const TOOLBAR_HEIGHT: f32 = 44.0;
use super::sidebar::View;
use hub_protocol::PresetId;
pub const CONNECTION_LOST: &str = "Connection lost — reconnecting…";
pub const ZOOM_STEP: f64 = 1.15;

pub struct ToolbarView<'a> {
    pub view: View,
    pub preset: Option<PresetId>,
    pub sidebar_visible: bool,
    pub connected: bool,
    pub status_message: Option<&'a str>,
    pub show: ShowMode,
    pub zoom_percent: i32,
}

#[derive(Debug, Default)]
pub struct ToolbarAction {
    pub preset: Option<Option<PresetId>>,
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
    let total_width = ui.available_width();

    ui.horizontal_centered(|ui| {
        if !view.sidebar_visible
            && ui
                .add(egui::Button::new(RichText::new("Sidebar").size(11.5)))
                .on_hover_text("Show sidebar (Ctrl+B)")
                .clicked()
        {
            action.toggle_sidebar = true;
        }
        if total_width >= 460.0 {
            ui.add(
                egui::Label::new(
                    RichText::new(view.view.title())
                        .size(13.5)
                        .strong()
                        .color(palette.fg),
                )
                .selectable(false),
            );
        }

        let label = |preset| match preset {
            Some(PresetId::Low) => "Low",
            Some(PresetId::Medium) => "Medium",
            Some(PresetId::High) => "High",
            None => "None",
        };
        if total_width >= 520.0 {
            ui.label("Preset");
        }
        let combo_width = if total_width < 360.0 { 60.0 } else { 85.0 };
        egui::ComboBox::from_id_salt("toolbar-preset")
            .width(combo_width)
            .selected_text(label(view.preset))
            .show_ui(ui, |ui| {
                for choice in [
                    None,
                    Some(PresetId::Low),
                    Some(PresetId::Medium),
                    Some(PresetId::High),
                ] {
                    if ui
                        .selectable_label(view.preset == choice, label(choice))
                        .clicked()
                    {
                        action.preset = Some(choice);
                    }
                }
            });
        let before_notes = ui.available_width();
        let connection_text = (!view.connected).then_some(CONNECTION_LOST);
        let status_text = view.status_message;
        let connection_w = connection_text.map_or(0.0, |text| text_width(ui, text));
        let status_w = status_text.map_or(0.0, |text| text_width(ui, text));
        let note_count =
            usize::from(connection_text.is_some()) + usize::from(status_text.is_some());
        let notes_gap = ui.spacing().item_spacing.x * note_count as f32;
        let desired_total = connection_w + status_w;
        let compact = view.view == View::Canvas
            && (before_notes - desired_total - notes_gap).max(0.0) < 530.0;
        let reserve = if view.view == View::Canvas {
            if compact { 70.0 } else { 530.0 }
        } else {
            0.0
        };
        let usable = (before_notes - reserve - notes_gap).max(0.0);
        let (connection_alloc, status_alloc) = if desired_total <= usable {
            (connection_w, status_w)
        } else if connection_text.is_some() && status_text.is_some() {
            (usable / 2.0, usable / 2.0)
        } else if connection_text.is_some() {
            (usable, 0.0)
        } else {
            (0.0, usable)
        };
        if let Some(text) = connection_text {
            note(
                ui,
                text,
                palette.status_warn,
                palette.status_warn_bg,
                connection_alloc,
            );
        }
        if let Some(text) = status_text {
            note(
                ui,
                text,
                palette.status_failed,
                palette.status_failed_bg,
                status_alloc,
            );
        }

        if view.view != View::Canvas {
            return;
        }
        let controls = |ui: &mut egui::Ui| {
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
                    (ShowMode::Active, "Running"),
                    (ShowMode::Task, "Current task"),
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
        };
        if compact {
            ui.menu_button(format!("{}%", view.zoom_percent), |ui| {
                ui.set_width(260.0);
                ui.horizontal_wrapped(|ui| {
                    for (mode, name) in [
                        (ShowMode::Task, "Current task"),
                        (ShowMode::Active, "Running"),
                        (ShowMode::All, "All"),
                    ] {
                        if ui.selectable_label(view.show == mode, name).clicked() {
                            action.show = Some(mode);
                        }
                    }
                    action.fit = ui.button("Fit").clicked();
                    action.auto_arrange = ui.button("Auto arrange").clicked();
                    action.clear_finished = ui.button("Clear finished").clicked();
                    action.zoom_out = ui.button("-").clicked();
                    action.reset_zoom = ui.button(format!("{}%", view.zoom_percent)).clicked();
                    action.zoom_in = ui.button("+").clicked();
                });
            });
        } else {
            let mut controls = controls;
            controls(ui);
        }
    });

    action
}

fn text_width(ui: &egui::Ui, text: &str) -> f32 {
    let size = ui.ctx().fonts_mut(|fonts| {
        fonts
            .layout_no_wrap(
                text.to_string(),
                egui::FontId::proportional(11.5),
                egui::Color32::WHITE,
            )
            .size()
    });
    if size.x.is_finite() && size.x > 0.0 {
        size.x
    } else {
        0.0
    }
}

fn note(
    ui: &mut egui::Ui,
    text: &str,
    color: egui::Color32,
    background: egui::Color32,
    width: f32,
) {
    if width < 16.0 {
        return;
    }
    let response = ui
        .allocate_ui_with_layout(
            egui::vec2(width, 20.0),
            egui::Layout::left_to_right(egui::Align::Center),
            |ui| {
                ui.add(
                    egui::Label::new(
                        RichText::new(text)
                            .size(11.5)
                            .color(color)
                            .background_color(background),
                    )
                    .truncate()
                    .selectable(false),
                );
            },
        )
        .response;
    response.on_hover_text(text);
}
