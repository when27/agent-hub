//! The colours that the canvas, its menu and the terminal draw with. [`crate::new_look::theme`] fills them in.

use crate::state::cards::CardColor;
use eframe::egui::Color32;

#[derive(Debug, Clone, PartialEq)]
pub struct Palette {
    pub bg: Color32,
    pub bg_canvas: Color32,
    pub surface: Color32,
    pub surface_hover: Color32,
    pub fg: Color32,
    pub fg_muted: Color32,
    pub fg_faint: Color32,
    pub border: Color32,
    pub accent: Color32,
    pub accent_soft: Color32,
    pub status_failed: Color32,
    pub mark_yellow: Color32,
    pub mark_green: Color32,
    pub mark_blue: Color32,
    pub mark_pink: Color32,
    pub code_bg: Color32,
}

impl Palette {
    pub fn mark_color(&self, color: CardColor) -> Color32 {
        match color {
            CardColor::Yellow => self.mark_yellow,
            CardColor::Green => self.mark_green,
            CardColor::Blue => self.mark_blue,
            CardColor::Pink => self.mark_pink,
        }
    }
}
