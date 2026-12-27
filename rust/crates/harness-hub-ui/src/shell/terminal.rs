//! The Terminal page: the shell panel and its colours from the window palette.

use crate::theme::Palette;
use eframe::egui;
use hub_terminal::{DrawTabs, TerminalColors, TerminalPanel};

/// The small seam between the window and the terminal panel, so tests can drive the page without
/// starting a real shell.
pub(crate) trait TerminalView {
    fn read_output(&mut self, ctx: &egui::Context);
    fn show(&mut self, ui: &mut egui::Ui, colors: &TerminalColors);
    /// With tabs that the window draws itself.
    fn show_with(&mut self, ui: &mut egui::Ui, colors: &TerminalColors, _draw: DrawTabs<'_>) {
        self.show(ui, colors);
    }
    fn has_focus(&self) -> bool;
    fn is_running(&self) -> bool;
    fn stop(&mut self);
}

impl TerminalView for TerminalPanel {
    fn read_output(&mut self, ctx: &egui::Context) {
        TerminalPanel::read_output(self, ctx);
    }

    fn show(&mut self, ui: &mut egui::Ui, colors: &TerminalColors) {
        TerminalPanel::show(self, ui, colors);
    }

    fn show_with(&mut self, ui: &mut egui::Ui, colors: &TerminalColors, draw: DrawTabs<'_>) {
        TerminalPanel::show_with(self, ui, colors, draw);
    }

    fn has_focus(&self) -> bool {
        TerminalPanel::has_focus(self)
    }

    fn is_running(&self) -> bool {
        TerminalPanel::is_running(self)
    }

    fn stop(&mut self) {
        TerminalPanel::stop(self);
    }
}

pub(super) fn colors(palette: &Palette) -> TerminalColors {
    TerminalColors {
        background: palette.code_bg,
        foreground: palette.fg,
        muted: palette.fg_muted,
        accent: palette.accent,
        selection: palette.accent_soft,
        error: palette.status_failed,
    }
}
