//! The colour tokens of `src/harness-hub/page/app.css`.

use crate::state::cards::CardColor;
use eframe::egui::Color32;

const fn rgb(r: u8, g: u8, b: u8) -> Color32 {
    Color32::from_rgb(r, g, b)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Palette {
    pub bg: Color32,
    pub bg_canvas: Color32,
    pub dot: Color32,
    pub surface: Color32,
    pub surface_subtle: Color32,
    pub surface_hover: Color32,
    pub surface_active: Color32,
    pub fg: Color32,
    pub fg_muted: Color32,
    pub fg_faint: Color32,
    pub border: Color32,
    pub border_strong: Color32,
    pub edge: Color32,
    pub edge_active: Color32,
    pub accent: Color32,
    pub accent_hover: Color32,
    pub accent_fg: Color32,
    pub accent_soft: Color32,
    pub role_architect: Color32,
    pub role_reader: Color32,
    pub role_planner: Color32,
    pub role_implementor: Color32,
    pub role_auditor: Color32,
    pub role_test_writer: Color32,
    pub role_merger: Color32,
    pub role_debloater: Color32,
    pub role_process: Color32,
    pub status_working: Color32,
    pub status_done: Color32,
    pub status_failed: Color32,
    pub status_failed_bg: Color32,
    pub status_failed_border: Color32,
    pub status_warn: Color32,
    pub status_warn_bg: Color32,
    pub status_warn_border: Color32,
    pub status_idle: Color32,
    pub status_idle_bg: Color32,
    pub status_closed: Color32,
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

    /// The card background of a highlighted card: 14% of the mark over the surface.
    pub fn mark_tint(&self, color: CardColor) -> Color32 {
        mark_tint(self.mark_color(color), self.surface)
    }
}

/// `color-mix(in srgb, mark 14%, surface)`.
pub fn mark_tint(mark: Color32, surface: Color32) -> Color32 {
    let mix =
        |mark: u8, surface: u8| (f32::from(mark) * 0.14 + f32::from(surface) * 0.86).round() as u8;
    Color32::from_rgb(
        mix(mark.r(), surface.r()),
        mix(mark.g(), surface.g()),
        mix(mark.b(), surface.b()),
    )
}

pub const LIGHT: Palette = Palette {
    bg: rgb(0xf6, 0xf7, 0xf6),
    bg_canvas: rgb(0xf2, 0xf4, 0xf3),
    dot: rgb(0xcf, 0xd6, 0xd2),
    surface: rgb(0xff, 0xff, 0xff),
    surface_subtle: rgb(0xf0, 0xf2, 0xf1),
    surface_hover: rgb(0xe7, 0xeb, 0xe9),
    surface_active: rgb(0xdc, 0xee, 0xe6),
    fg: rgb(0x18, 0x1c, 0x1a),
    fg_muted: rgb(0x4a, 0x55, 0x50),
    fg_faint: rgb(0x5c, 0x68, 0x62),
    border: rgb(0xd5, 0xdc, 0xd8),
    border_strong: rgb(0xb4, 0xbf, 0xb9),
    edge: rgb(0x8d, 0x9a, 0x93),
    edge_active: rgb(0x0d, 0x7c, 0x5f),
    accent: rgb(0x0d, 0x7c, 0x5f),
    accent_hover: rgb(0x0a, 0x63, 0x4c),
    accent_fg: rgb(0xff, 0xff, 0xff),
    accent_soft: rgb(0xe2, 0xf2, 0xec),
    role_architect: rgb(0x0d, 0x7c, 0x5f),
    role_reader: rgb(0x25, 0x63, 0xa8),
    role_planner: rgb(0x9a, 0x5a, 0x0a),
    role_implementor: rgb(0x0e, 0x74, 0x90),
    role_auditor: rgb(0x6d, 0x40, 0xa6),
    role_test_writer: rgb(0xa2, 0x3b, 0x72),
    role_merger: rgb(0xb4, 0x49, 0x1f),
    role_debloater: rgb(0x5b, 0x6b, 0x1f),
    role_process: rgb(0x5b, 0x5f, 0xc7),
    status_working: rgb(0x0d, 0x7c, 0x5f),
    status_done: rgb(0x15, 0x80, 0x3d),
    status_failed: rgb(0xb4, 0x23, 0x18),
    status_failed_bg: rgb(0xfe, 0xf3, 0xf2),
    status_failed_border: rgb(0xf0, 0xb4, 0xae),
    status_warn: rgb(0x9a, 0x5a, 0x0a),
    status_warn_bg: rgb(0xfe, 0xf7, 0xeb),
    status_warn_border: rgb(0xe9, 0xc9, 0x96),
    status_idle: rgb(0x52, 0x60, 0x59),
    status_idle_bg: rgb(0xed, 0xf0, 0xee),
    status_closed: rgb(0x5c, 0x66, 0x62),
    mark_yellow: rgb(0xc2, 0x8a, 0x00),
    mark_green: rgb(0x2f, 0x9e, 0x44),
    mark_blue: rgb(0x2f, 0x7f, 0xd6),
    mark_pink: rgb(0xd6, 0x40, 0x8f),
    code_bg: rgb(0xee, 0xf1, 0xef),
};

pub const DARK: Palette = Palette {
    bg: rgb(0x12, 0x14, 0x13),
    bg_canvas: rgb(0x0f, 0x11, 0x10),
    dot: rgb(0x29, 0x2e, 0x2b),
    surface: rgb(0x18, 0x1b, 0x19),
    surface_subtle: rgb(0x14, 0x17, 0x15),
    surface_hover: rgb(0x21, 0x25, 0x23),
    surface_active: rgb(0x19, 0x2f, 0x26),
    fg: rgb(0xec, 0xef, 0xed),
    fg_muted: rgb(0xa6, 0xb0, 0xaa),
    fg_faint: rgb(0x8e, 0x98, 0x92),
    border: rgb(0x2a, 0x2f, 0x2c),
    border_strong: rgb(0x3c, 0x44, 0x3f),
    edge: rgb(0x53, 0x5d, 0x57),
    edge_active: rgb(0x3e, 0xcf, 0x8e),
    accent: rgb(0x2f, 0x9f, 0x6f),
    accent_hover: rgb(0x3a, 0xb5, 0x80),
    accent_fg: rgb(0x0b, 0x14, 0x10),
    accent_soft: rgb(0x17, 0x2d, 0x23),
    role_architect: rgb(0x3e, 0xcf, 0x8e),
    role_reader: rgb(0x6e, 0xa8, 0xfe),
    role_planner: rgb(0xe5, 0xa9, 0x4c),
    role_implementor: rgb(0x4d, 0xc0, 0xd4),
    role_auditor: rgb(0xb3, 0x92, 0xf0),
    role_test_writer: rgb(0xf0, 0x8c, 0xbc),
    role_merger: rgb(0xff, 0x9e, 0x73),
    role_debloater: rgb(0xb8, 0xcc, 0x5a),
    role_process: rgb(0xa5, 0xb4, 0xfc),
    status_working: rgb(0x3e, 0xcf, 0x8e),
    status_done: rgb(0x4a, 0xde, 0x80),
    status_failed: rgb(0xf2, 0x74, 0x6a),
    status_failed_bg: rgb(0x2c, 0x16, 0x14),
    status_failed_border: rgb(0x63, 0x2b, 0x26),
    status_warn: rgb(0xe5, 0xa9, 0x4c),
    status_warn_bg: rgb(0x28, 0x20, 0x12),
    status_warn_border: rgb(0x5a, 0x43, 0x20),
    status_idle: rgb(0x9a, 0xa4, 0x9e),
    status_idle_bg: rgb(0x21, 0x26, 0x23),
    status_closed: rgb(0x8e, 0x98, 0x92),
    mark_yellow: rgb(0xe0, 0xb3, 0x41),
    mark_green: rgb(0x57, 0xc2, 0x6b),
    mark_blue: rgb(0x62, 0xa8, 0xf5),
    mark_pink: rgb(0xf0, 0x7a, 0xb8),
    code_bg: rgb(0x11, 0x13, 0x12),
};
