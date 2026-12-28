//! What egui does by itself in this window: text sizes, spacing, scrolling and zoom keys.

use eframe::egui;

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
