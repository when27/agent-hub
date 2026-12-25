//! Palette, egui visuals and small drawing helpers shared by the shell panels.

use crate::state::NodeStatus;
use crate::theme::{DARK, LIGHT, Palette};
use eframe::egui;
use eframe::egui::style::{Selection, WidgetVisuals};
use eframe::egui::{Color32, CornerRadius, Stroke};

pub const RADIUS: u8 = 6;
pub const RADIUS_SMALL: u8 = 4;

pub fn palette_for(theme: egui::Theme) -> &'static Palette {
    match theme {
        egui::Theme::Dark => &DARK,
        egui::Theme::Light => &LIGHT,
    }
}

/// Text sizes and spacing, applied once to both theme styles.
pub fn init(ctx: &egui::Context) {
    // Plain +/-/0 belong to the canvas; egui must not zoom the whole UI (and with it the
    // logical coordinates used for bounds reporting).
    ctx.options_mut(|options| {
        options.zoom_with_keyboard = false;
        // One wheel notch moves 100 points in Edge and Chrome. The canvas applies Ctrl/Cmd + wheel
        // zoom itself from the raw wheel events, matching the page's exp(delta * 0.002) clamp per
        // event; disable egui's own smoothed Ctrl/Cmd + wheel zoom so it is not applied twice.
        options.input_options.line_scroll_speed = 100.0;
        options.input_options.scroll_zoom_speed = 0.0;
    });
    ctx.all_styles_mut(|style| {
        use eframe::egui::{FontFamily, FontId, TextStyle};
        style.text_styles = [
            (TextStyle::Body, FontId::new(12.5, FontFamily::Proportional)),
            (
                TextStyle::Button,
                FontId::new(12.0, FontFamily::Proportional),
            ),
            (
                TextStyle::Small,
                FontId::new(11.0, FontFamily::Proportional),
            ),
            (
                TextStyle::Heading,
                FontId::new(14.5, FontFamily::Proportional),
            ),
            (
                TextStyle::Monospace,
                FontId::new(11.5, FontFamily::Monospace),
            ),
        ]
        .into();
        style.spacing.item_spacing = egui::vec2(6.0, 4.0);
        style.spacing.button_padding = egui::vec2(8.0, 4.0);
        style.spacing.interact_size = egui::vec2(36.0, 24.0);
        style.spacing.window_margin = egui::Margin::same(10);
        style.interaction.selectable_labels = true;
    });
}

/// egui visuals that match the colour tokens of `page/app.css`.
pub fn visuals_from(palette: &Palette, dark: bool) -> egui::Visuals {
    let mut visuals = if dark {
        egui::Visuals::dark()
    } else {
        egui::Visuals::light()
    };
    visuals.dark_mode = dark;
    visuals.override_text_color = Some(palette.fg);
    visuals.weak_text_alpha = 1.0;
    visuals.weak_text_color = Some(palette.fg_muted);
    visuals.panel_fill = palette.bg;
    visuals.window_fill = palette.surface;
    visuals.window_stroke = Stroke::new(1.0, palette.border);
    visuals.window_corner_radius = CornerRadius::same(RADIUS);
    visuals.menu_corner_radius = CornerRadius::same(RADIUS);
    visuals.faint_bg_color = palette.surface_subtle;
    visuals.extreme_bg_color = palette.code_bg;
    visuals.text_edit_bg_color = Some(palette.surface_subtle);
    visuals.hyperlink_color = palette.accent;
    visuals.warn_fg_color = palette.status_warn;
    visuals.error_fg_color = palette.status_failed;
    visuals.code.bg_color = palette.code_bg;
    visuals.code.stroke = Stroke::NONE;
    visuals.code.corner_radius = CornerRadius::same(RADIUS_SMALL);
    visuals.selection = Selection {
        bg_fill: palette.accent_soft,
        stroke: Stroke::new(1.0, palette.fg),
    };
    visuals.text_cursor.stroke = Stroke::new(2.0, palette.accent);
    visuals.ime_composition.active_underline_stroke = Stroke::new(2.0, palette.accent);
    visuals.ime_composition.inactive_underline_stroke = Stroke::new(1.0, palette.fg_muted);

    let radius = CornerRadius::same(RADIUS_SMALL);
    visuals.widgets.noninteractive = WidgetVisuals {
        bg_fill: palette.surface_subtle,
        weak_bg_fill: palette.surface_subtle,
        bg_stroke: Stroke::new(1.0, palette.border),
        fg_stroke: Stroke::new(1.0, palette.fg_muted),
        corner_radius: radius,
        expansion: 0.0,
    };
    visuals.widgets.inactive = WidgetVisuals {
        bg_fill: palette.surface,
        weak_bg_fill: palette.surface,
        bg_stroke: Stroke::new(1.0, palette.border),
        fg_stroke: Stroke::new(1.0, palette.fg),
        corner_radius: radius,
        expansion: 0.0,
    };
    visuals.widgets.hovered = WidgetVisuals {
        bg_fill: palette.surface_hover,
        weak_bg_fill: palette.surface_hover,
        bg_stroke: Stroke::new(1.0, palette.border_strong),
        fg_stroke: Stroke::new(1.0, palette.fg),
        corner_radius: radius,
        expansion: 0.0,
    };
    visuals.widgets.active = WidgetVisuals {
        bg_fill: palette.surface_active,
        weak_bg_fill: palette.surface_active,
        bg_stroke: Stroke::new(1.0, palette.border_strong),
        fg_stroke: Stroke::new(1.0, palette.fg),
        corner_radius: radius,
        expansion: 0.0,
    };
    visuals.widgets.open = WidgetVisuals {
        bg_fill: palette.surface,
        weak_bg_fill: palette.surface_hover,
        bg_stroke: Stroke::new(1.0, palette.border_strong),
        fg_stroke: Stroke::new(1.0, palette.fg),
        corner_radius: radius,
        expansion: 0.0,
    };
    visuals
}

pub fn apply_visuals(ctx: &egui::Context, palette: &Palette, theme: egui::Theme) {
    ctx.set_visuals_of(theme, visuals_from(palette, theme == egui::Theme::Dark));
}

pub fn status_color(palette: &Palette, status: NodeStatus) -> Color32 {
    match status {
        NodeStatus::Working => palette.status_working,
        NodeStatus::Done => palette.status_done,
        NodeStatus::Failed | NodeStatus::Timeout => palette.status_failed,
        NodeStatus::Cancelled | NodeStatus::Stopped => palette.status_warn,
        NodeStatus::Idle => palette.status_idle,
        NodeStatus::Closed => palette.status_closed,
        NodeStatus::Unknown => palette.fg_muted,
    }
}

pub fn role_color(palette: &Palette, role: &str) -> Color32 {
    match role {
        "architect" => palette.role_architect,
        "reader" => palette.role_reader,
        "planner" => palette.role_planner,
        "implementor" => palette.role_implementor,
        "auditor" => palette.role_auditor,
        "test-writer" => palette.role_test_writer,
        "merger" => palette.role_merger,
        "debloater" => palette.role_debloater,
        "process" => palette.role_process,
        _ => palette.fg_muted,
    }
}

/// A one-line label that is cut with an ellipsis at `width` instead of wrapping.
pub fn truncated_label(
    ui: &mut egui::Ui,
    text: egui::RichText,
    width: f32,
    height: f32,
    selectable: bool,
) {
    ui.allocate_ui_with_layout(
        egui::vec2(width.max(8.0), height),
        egui::Layout::left_to_right(egui::Align::Center),
        |ui| {
            ui.add(egui::Label::new(text).truncate().selectable(selectable));
        },
    );
}
