//! Colours, fonts and icons of the new look. The page has the same values in
//! `src/harness-hub/page/new-look/base.css`, and a test compares the two.

use super::icon;
use crate::state::cards::CardColor;
use crate::state::{NodeRole, NodeStatus};
use crate::theme::Palette;
use eframe::egui::{self, Color32, FontFamily, FontId, Stroke};
use egui::epaint::text::{FontInsert, FontPriority, InsertFontFamily, VariationCoords};
use egui::text::{LayoutJob, TextFormat, TextWrapping};
use egui::{Align2, FontData, FontTweak, Galley, Painter, Pos2};
use std::sync::Arc;

pub struct Look {
    /// Sidebar and details panel.
    pub frame: Color32,
    /// The canvas at its edges, and where the light falls.
    pub canvas: Color32,
    pub lit: Color32,
    pub card: Color32,
    /// Selected or under the pointer.
    pub raised: Color32,
    /// Fields, switches, prompt text and other sunken areas.
    pub inset: Color32,
    pub fg: Color32,
    pub fg2: Color32,
    pub fg3: Color32,
    /// Separators, decoration only.
    pub line: Color32,
    /// Borders of buttons and fields, and the lines between cards.
    pub strong: Color32,
    /// The main button, what is chosen or switched on and the mark, with `on_accent` on top.
    pub accent: Color32,
    /// The main button under the pointer.
    pub accent_hover: Color32,
    pub on_accent: Color32,
    /// The outline of what is selected or has the keyboard.
    pub accent_line: Color32,
    pub working: Color32,
    pub done: Color32,
    pub failed: Color32,
    pub warn: Color32,
    pub idle: Color32,
    /// Two of the four colours that a card can be highlighted with. The other two are `done` and `working`.
    pub mark_yellow: Color32,
    pub mark_pink: Color32,
    pub shadow: Color32,
    architect: Color32,
    architect_symbol: Color32,
}

const fn rgb(hex: u32) -> Color32 {
    Color32::from_rgb((hex >> 16) as u8, (hex >> 8) as u8, hex as u8)
}

/// The symbol on every badge but the architect's in light mode.
const BADGE_SYMBOL: Color32 = rgb(0x251C20);

pub const DARK: Look = Look {
    frame: rgb(0x2E262A),
    canvas: rgb(0x251F23),
    lit: rgb(0x33292E),
    card: rgb(0x3C3238),
    raised: rgb(0x4A3E45),
    inset: rgb(0x231D21),
    fg: rgb(0xFCF4EB),
    fg2: rgb(0xDCCFC9),
    fg3: rgb(0xBDAFAB),
    line: rgb(0x50444A),
    strong: rgb(0x9A8A91),
    accent: rgb(0xFFC14D),
    accent_hover: rgb(0xFFD27D),
    on_accent: rgb(0x2A1D08),
    accent_line: rgb(0xFFC14D),
    working: rgb(0x7CD3FF),
    done: rgb(0xA0DA84),
    failed: rgb(0xFF9584),
    warn: rgb(0xFFB067),
    idle: rgb(0xC9BDBB),
    mark_yellow: rgb(0xF2D64B),
    mark_pink: rgb(0xFF8FC0),
    shadow: Color32::from_rgba_premultiplied(5, 3, 4, 89),
    architect: rgb(0xF7E7CF),
    architect_symbol: BADGE_SYMBOL,
};

pub const LIGHT: Look = Look {
    frame: rgb(0xF3EAE6),
    canvas: rgb(0xE6D9D4),
    lit: rgb(0xF5ECE8),
    card: rgb(0xFFFDFB),
    raised: rgb(0xFFF4E6),
    inset: rgb(0xE9DDD8),
    fg: rgb(0x2A2024),
    fg2: rgb(0x54474C),
    fg3: rgb(0x6A5B61),
    line: rgb(0xD9CAC5),
    strong: rgb(0x84737A),
    accent: rgb(0xFFC14D),
    accent_hover: rgb(0xFFD27D),
    on_accent: rgb(0x2A1D08),
    accent_line: rgb(0x8C5200),
    working: rgb(0x00607C),
    done: rgb(0x2F6B23),
    failed: rgb(0xB02A1E),
    warn: rgb(0x8F4A00),
    idle: rgb(0x5E5157),
    mark_yellow: rgb(0xC79A00),
    mark_pink: rgb(0xB8326F),
    shadow: Color32::from_rgba_premultiplied(10, 6, 7, 36),
    architect: rgb(0x43363C),
    architect_symbol: rgb(0xFFF3E2),
};

impl Look {
    pub fn of(theme: egui::Theme) -> &'static Self {
        match theme {
            egui::Theme::Dark => &DARK,
            egui::Theme::Light => &LIGHT,
        }
    }

    /// Every colour with the name it has in the page, except those of the badges.
    pub fn tokens(&self) -> [(&'static str, Color32); 23] {
        [
            ("frame", self.frame),
            ("canvas", self.canvas),
            ("lit", self.lit),
            ("card", self.card),
            ("raised", self.raised),
            ("inset", self.inset),
            ("fg", self.fg),
            ("fg2", self.fg2),
            ("fg3", self.fg3),
            ("line", self.line),
            ("strong", self.strong),
            ("accent", self.accent),
            ("accent-hover", self.accent_hover),
            ("on-accent", self.on_accent),
            ("accent-line", self.accent_line),
            ("working", self.working),
            ("done", self.done),
            ("failed", self.failed),
            ("warn", self.warn),
            ("idle", self.idle),
            ("mark-yellow", self.mark_yellow),
            ("mark-pink", self.mark_pink),
            ("shadow", self.shadow),
        ]
    }

    pub fn status(&self, status: NodeStatus) -> Color32 {
        match status {
            NodeStatus::Working => self.working,
            NodeStatus::Done => self.done,
            NodeStatus::Failed | NodeStatus::Timeout => self.failed,
            NodeStatus::Cancelled | NodeStatus::Stopped => self.warn,
            NodeStatus::Idle | NodeStatus::Closed | NodeStatus::Unknown => self.idle,
        }
    }

    /// The fill of a role's badge and the colour of its symbol.
    /// The colour of a highlight that the user gave a card.
    pub fn mark(&self, color: CardColor) -> Color32 {
        match color {
            CardColor::Yellow => self.mark_yellow,
            CardColor::Green => self.done,
            CardColor::Blue => self.working,
            CardColor::Pink => self.mark_pink,
        }
    }

    /// `ground` with a highlight over it.
    pub fn tinted(&self, ground: Color32, color: CardColor) -> Color32 {
        ground.lerp_to_gamma(self.mark(color), 0.18)
    }

    /// The same colours for the parts that today's window and the new look share, such as the right-click menu.
    pub fn palette(&self) -> Palette {
        let badge = |role| self.badge(role).0;
        Palette {
            bg: self.frame,
            bg_canvas: self.canvas,
            dot: self.canvas,
            surface: self.raised,
            surface_subtle: self.card,
            surface_hover: self.inset,
            surface_active: self.strong,
            fg: self.fg,
            fg_muted: self.fg2,
            fg_faint: self.fg3,
            border: self.line,
            border_strong: self.strong,
            edge: self.strong,
            edge_active: self.working,
            accent: self.accent_line,
            accent_hover: self.accent_hover,
            accent_fg: self.on_accent,
            accent_soft: self.inset,
            role_architect: badge(NodeRole::Architect),
            role_reader: badge(NodeRole::Reader),
            role_planner: badge(NodeRole::Planner),
            role_implementor: badge(NodeRole::Implementor),
            role_auditor: badge(NodeRole::Auditor),
            role_test_writer: badge(NodeRole::TestWriter),
            role_merger: badge(NodeRole::Merger),
            role_debloater: badge(NodeRole::Debloater),
            role_process: self.idle,
            status_working: self.working,
            status_done: self.done,
            status_failed: self.failed,
            status_failed_bg: self.card,
            status_failed_border: self.failed,
            status_warn: self.warn,
            status_warn_bg: self.card,
            status_warn_border: self.warn,
            status_idle: self.idle,
            status_idle_bg: self.card,
            status_closed: self.idle,
            mark_yellow: self.mark(CardColor::Yellow),
            mark_green: self.mark(CardColor::Green),
            mark_blue: self.mark(CardColor::Blue),
            mark_pink: self.mark(CardColor::Pink),
            code_bg: self.inset,
        }
    }

    pub fn badge(&self, role: NodeRole) -> (Color32, Color32) {
        let fill = match role {
            NodeRole::Architect => return (self.architect, self.architect_symbol),
            NodeRole::Reader => rgb(0x9DB4FF),
            NodeRole::Planner => rgb(0xFF9EC4),
            NodeRole::Implementor => rgb(0x5CD0B6),
            NodeRole::Auditor => rgb(0xC5A8FF),
            NodeRole::TestWriter => rgb(0xCDDF6B),
            NodeRole::Merger => rgb(0xFF9F6E),
            NodeRole::Debloater => rgb(0xA9C6D3),
        };
        (fill, BADGE_SYMBOL)
    }
}

pub const ROLES: [NodeRole; 8] = [
    NodeRole::Architect,
    NodeRole::Reader,
    NodeRole::Planner,
    NodeRole::Implementor,
    NodeRole::Auditor,
    NodeRole::TestWriter,
    NodeRole::Merger,
    NodeRole::Debloater,
];

pub fn role_icon(role: NodeRole) -> Icon {
    match role {
        NodeRole::Architect => icon::CROWN,
        NodeRole::Reader => icon::BOOK,
        NodeRole::Planner => icon::ROUTE,
        NodeRole::Implementor => icon::HAMMER,
        NodeRole::Auditor => icon::MAGNIFIER,
        NodeRole::TestWriter => icon::FLASK,
        NodeRole::Merger => icon::MERGE,
        NodeRole::Debloater => icon::BROOM,
    }
}

pub const STATES: [NodeStatus; 9] = [
    NodeStatus::Working,
    NodeStatus::Done,
    NodeStatus::Failed,
    NodeStatus::Timeout,
    NodeStatus::Cancelled,
    NodeStatus::Stopped,
    NodeStatus::Idle,
    NodeStatus::Closed,
    NodeStatus::Unknown,
];

pub fn status_icon(status: NodeStatus) -> Icon {
    match status {
        NodeStatus::Working => icon::WORKING,
        NodeStatus::Done => icon::DONE,
        NodeStatus::Failed => icon::FAILED,
        NodeStatus::Timeout => icon::TIMEOUT,
        NodeStatus::Cancelled => icon::CANCELLED,
        NodeStatus::Stopped => icon::STOPPED,
        NodeStatus::Idle => icon::IDLE,
        NodeStatus::Closed => icon::CLOSED,
        NodeStatus::Unknown => icon::UNKNOWN,
    }
}

/// One symbol and the icon font that has it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Icon {
    pub face: Face,
    pub glyph: &'static str,
}

impl Icon {
    pub const fn fill(glyph: &'static str) -> Self {
        let face = Face::IconFill;
        Self { face, glyph }
    }

    pub const fn bold(glyph: &'static str) -> Self {
        let face = Face::IconBold;
        Self { face, glyph }
    }

    pub fn paint(self, painter: &Painter, center: Pos2, size: f32, color: Color32) {
        let font = self.face.at(size);
        painter.text(center, Align2::CENTER_CENTER, self.glyph, font, color);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Face {
    /// Barlow Semi Condensed 600, for titles of 15 points and up.
    Title,
    /// Atkinson Hyperlegible Next in weights 400, 500 and 600.
    Text,
    Medium,
    Strong,
    Mono,
    IconFill,
    IconBold,
}

impl Face {
    pub fn at(self, size: f32) -> FontId {
        let family = match self {
            Self::Title => FontFamily::Name("title".into()),
            Self::Text => FontFamily::Proportional,
            Self::Medium => FontFamily::Name("medium".into()),
            Self::Strong => FontFamily::Name("strong".into()),
            Self::Mono => FontFamily::Monospace,
            Self::IconFill => FontFamily::Name("icon-fill".into()),
            Self::IconBold => FontFamily::Name("icon-bold".into()),
        };
        FontId::new(size, family)
    }
}

/// One text size of the new look: its font, size and line height in points.
#[derive(Debug, Clone, Copy)]
pub struct TextKind {
    pub face: Face,
    pub size: f32,
    pub line: f32,
}

pub const fn kind(face: Face, size: f32, line: f32) -> TextKind {
    TextKind { face, size, line }
}

impl TextKind {
    pub fn zoomed(self, scale: f32) -> Self {
        kind(self.face, self.size * scale, self.line * scale)
    }
}

pub const PRESET_NAME: TextKind = kind(Face::Title, 24.0, 26.0);
pub const PAGE_TITLE: TextKind = kind(Face::Title, 21.0, 26.0);
pub const PANEL_TITLE: TextKind = kind(Face::Title, 22.0, 26.0);
pub const LEAD_TITLE: TextKind = kind(Face::Title, 20.0, 23.0);
pub const BRAND: TextKind = kind(Face::Title, 19.0, 24.0);
pub const CARD_TITLE: TextKind = kind(Face::Title, 17.5, 21.0);
pub const HEADING: TextKind = kind(Face::Title, 15.0, 20.0);
pub const MENU: TextKind = kind(Face::Medium, 14.0, 20.0);
pub const STRONG: TextKind = kind(Face::Strong, 13.5, 18.0);
pub const MEDIUM: TextKind = kind(Face::Medium, 13.5, 18.0);
pub const TEXT: TextKind = kind(Face::Text, 13.5, 18.0);
/// For longer reading, such as the change log.
pub const READING: TextKind = kind(Face::Text, 14.5, 22.0);
pub const SMALL: TextKind = kind(Face::Text, 12.0, 16.0);
pub const MONO: TextKind = kind(Face::Mono, 12.0, 16.0);

/// Every text size with the name it has in the page.
pub const TYPE: [(&str, TextKind); 14] = [
    ("preset-name", PRESET_NAME),
    ("panel-title", PANEL_TITLE),
    ("page-title", PAGE_TITLE),
    ("lead-title", LEAD_TITLE),
    ("brand", BRAND),
    ("card-title", CARD_TITLE),
    ("heading", HEADING),
    ("menu", MENU),
    ("strong", STRONG),
    ("medium", MEDIUM),
    ("text", TEXT),
    ("reading", READING),
    ("small", SMALL),
    ("mono", MONO),
];

/// Lays out plain text in at most `rows` rows, cut with an ellipsis. Line breaks and tabs become spaces.
pub fn layout(
    painter: &Painter,
    text: &str,
    kind: TextKind,
    color: Color32,
    width: f32,
    rows: usize,
) -> Arc<Galley> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut job = LayoutJob::single_section(text, format(kind, color));
    job.wrap = TextWrapping {
        max_width: width.max(1.0),
        max_rows: rows,
        // Else a long file name would be left out as a whole.
        break_anywhere: rows == 1,
        ..Default::default()
    };
    painter.layout_job(job)
}

/// [`layout`] for a card that is zoomed by `scale`. The lines break as they do at 100%, so that zooming never moves a word,
/// and the letters are drawn in their real size, so that they stay sharp. `width` counts at 100%.
pub fn layout_zoomed(
    painter: &Painter,
    text: &str,
    kind: TextKind,
    color: Color32,
    width: f32,
    rows: usize,
    scale: f32,
) -> Arc<Galley> {
    let galley = layout(painter, text, kind, color, width, rows);
    if scale == 1.0 {
        return galley;
    }
    let lines: Vec<String> = galley.rows.iter().map(|row| row.text()).collect();
    let job = LayoutJob::single_section(lines.join("\n"), format(kind.zoomed(scale), color));
    painter.layout_job(job)
}

pub fn format(kind: TextKind, color: Color32) -> TextFormat {
    TextFormat {
        font_id: kind.face.at(kind.size),
        line_height: Some(kind.line),
        color,
        ..Default::default()
    }
}

/// Adds the fonts of the new look, the same files the page uses. Letters they do not have come from the fonts of the
/// system, which eframe looks up.
pub fn install_fonts(ctx: &egui::Context) {
    let named = |name: &str| FontFamily::Name(name.into());
    let add = |name: &str, bytes: &'static [u8], weight: Option<f32>, family: FontFamily| {
        let mut data = FontData::from_static(bytes);
        if let Some(weight) = weight {
            data = data.tweak(FontTweak {
                coords: VariationCoords::new([(b"wght", weight)]),
                ..Default::default()
            });
        }
        ctx.add_font(FontInsert::new(
            name,
            data,
            vec![InsertFontFamily {
                family,
                priority: FontPriority::Highest,
            }],
        ));
    };
    const NEXT: &[u8] =
        include_bytes!("../../../../../src/harness-hub/page/fonts/AtkinsonHyperlegibleNext.ttf");
    const MONO: &[u8] =
        include_bytes!("../../../../../src/harness-hub/page/fonts/AtkinsonHyperlegibleMono.ttf");
    const BARLOW: &[u8] = include_bytes!(
        "../../../../../src/harness-hub/page/fonts/BarlowSemiCondensed-SemiBold.ttf"
    );
    const FILL: &[u8] =
        include_bytes!("../../../../../src/harness-hub/page/fonts/Phosphor-Fill-cut.ttf");
    const BOLD: &[u8] =
        include_bytes!("../../../../../src/harness-hub/page/fonts/Phosphor-Bold-cut.ttf");
    add("next-400", NEXT, Some(400.0), FontFamily::Proportional);
    add("mono-400", MONO, Some(400.0), FontFamily::Monospace);
    add("next-500", NEXT, Some(500.0), named("medium"));
    add("next-600", NEXT, Some(600.0), named("strong"));
    add("barlow-600", BARLOW, None, named("title"));
    add("phosphor-fill", FILL, None, named("icon-fill"));
    add("phosphor-bold", BOLD, None, named("icon-bold"));
}

/// What egui's own widgets use: the tooltip, the scroll bar and selected text.
pub fn apply_visuals(ctx: &egui::Context, theme: egui::Theme) {
    let look = Look::of(theme);
    let mut visuals = match theme {
        egui::Theme::Dark => egui::Visuals::dark(),
        egui::Theme::Light => egui::Visuals::light(),
    };
    visuals.override_text_color = Some(look.fg);
    visuals.panel_fill = look.frame;
    visuals.window_fill = look.raised;
    visuals.window_stroke = Stroke::new(1.0, look.line);
    visuals.extreme_bg_color = look.inset;
    visuals.weak_text_color = Some(look.fg3);
    visuals.text_cursor.stroke = Stroke::new(2.0, look.fg);
    visuals.disabled_alpha = 0.45;
    visuals.selection.bg_fill = look.accent;
    visuals.selection.stroke = Stroke::new(1.0, look.on_accent);
    ctx.set_visuals_of(theme, visuals);
}
