//! What the canvas of the new look draws around its cards. [`crate::canvas`] does the rest.

use super::badge::{Corners, empty_badge};
use super::controls::Button;
use super::icon;
use super::theme::{Icon, Look, MENU, PAGE_TITLE, SMALL, TEXT, layout};
use crate::canvas::edges::EdgeStyle;
use crate::canvas::menu_popup::{MenuSigns, MenuStyle};
use crate::canvas::minimap::MinimapStyle;
use crate::state::cards::{MenuId, MenuItem};
use crate::theme::Palette;
use eframe::egui::{self, Color32, Painter, Pos2, Rect, Shadow, Stroke, Ui, Vec2, pos2, vec2};
use hub_protocol::PresetId;

/// A choice on an empty canvas. The user may want no preset, too.
type PresetChoice = (Option<PresetId>, &'static str);

/// The presets that an empty canvas offers, as in the page.
pub const EMPTY_PRESETS: [PresetChoice; 4] = [
    (None, "None"),
    (Some(PresetId::Low), "Low (up to 2 workers)"),
    (Some(PresetId::Medium), "Medium (up to 6 workers)"),
    (Some(PresetId::High), "High (blind review)"),
];
const PRESET_GAP: f32 = 8.0;

/// Around the text of an empty canvas.
const MARGIN: f32 = 20.0;

/// The empty badges above the text of an empty canvas, and the height it needs to have room for them.
const EMPTY_TEAM: Vec2 = vec2(120.0, 108.0);
const EMPTY_TEAM_GAP: f32 = 14.0;
const EMPTY_TEAM_FROM: f32 = 340.0;
const EMPTY_PRESETS_FROM: f32 = 240.0;

/// The title and the sentence of an empty canvas.
pub const NO_CHATS_TEXT: (&str, &str) = (
    "Waiting for a chat",
    "Send a prompt in Claude Code, Codex, Antigravity or DeepSeek Harness, and its team shows up here.",
);
pub const NOTHING_SHOWN_TEXT: (&str, &str) = (
    "Nothing to show right now",
    "Choose All at the top to see everything.",
);

pub fn line_style(look: &Look) -> EdgeStyle {
    EdgeStyle {
        color: look.strong,
        active: look.working,
        width: 2.5,
        active_width: 2.5,
        dash: 9.0,
        gap: 6.0,
        has_arrows: false,
    }
}

pub fn minimap_style(look: &Look) -> MinimapStyle {
    MinimapStyle {
        ground: look.card,
        border: look.line,
        radius: 8,
        card: (look.strong, Color32::TRANSPARENT),
        running: (look.working, Color32::TRANSPARENT),
        view: look.fg2,
    }
}

/// `palette` is [`Look::palette`].
pub fn menu_style<'a>(look: &Look, palette: &'a Palette) -> MenuStyle<'a> {
    MenuStyle {
        palette,
        border: palette.border,
        text: palette.fg_muted,
        radius: 8,
        padding: vec2(8.0, 4.0),
        row_height: 32.0,
        label: MENU.face.at(MENU.size),
        hint: SMALL.face.at(SMALL.size),
        shadow: Shadow {
            offset: [0, 3],
            blur: 0,
            spread: 0,
            color: look.shadow,
        },
        separator: Some(palette.border),
        swatch_ring: Some(look.accent_line),
        signs: Some(menu_signs),
    }
}

pub fn menu_signs(item: &MenuItem) -> MenuSigns {
    let (icon, key): (Icon, &str) = match item.id {
        MenuId::Open => (icon::EYE, "Enter"),
        MenuId::Collapse if item.label.starts_with("Show") => (icon::PLUS, ""),
        MenuId::Collapse => (icon::MINUS, ""),
        MenuId::Pin => (icon::PIN, ""),
        MenuId::Reset => (icon::RESET, ""),
        MenuId::Highlight => (icon::HIGHLIGHT, ""),
        MenuId::Copy | MenuId::CopyText => (icon::COPY, ""),
        MenuId::Update => (icon::UPDATE, ""),
        MenuId::Close | MenuId::CloseAll => (icon::CLOSE, ""),
        MenuId::Reopen => (icon::REFRESH, ""),
        MenuId::Arrange => (icon::ARRANGE, "A"),
        MenuId::Fit => (icon::FIT, "F"),
        MenuId::Clear | MenuId::ClearRole | MenuId::ClearChats => (icon::CLEAR, ""),
    };
    MenuSigns { icon, key }
}

/// One empty badge with two below it: the team that isn't there yet.
fn paint_empty_team(painter: &Painter, look: &Look, left_top: Pos2) {
    let at = |x: f32, y: f32| left_top + vec2(x, y);
    let line = Stroke::new(2.0, look.line);
    painter.line_segment([at(60.0, 47.0), at(60.0, 60.0)], line);
    let corners = [
        at(30.0, 75.0),
        at(30.0, 60.0),
        at(90.0, 60.0),
        at(90.0, 75.0),
    ];
    painter.line(corners.to_vec(), line);
    let badge = |x: f32, y: f32, side: f32, radius: f32| {
        let place = Rect::from_min_size(at(x, y), Vec2::splat(side));
        empty_badge(painter, place, Corners::All(radius), look);
    };
    badge(36.0, 1.0, 46.0, 7.0);
    badge(14.0, 75.0, 32.0, 5.0);
    badge(74.0, 75.0, 32.0, 5.0);
}

/// What the canvas says instead of cards, and below it the `presets` to choose from, with the `chosen` one marked.
/// Returns the one that was clicked.
pub fn show_note(
    ui: &mut Ui,
    look: &Look,
    title: &str,
    body: &str,
    presets: &[PresetChoice],
    chosen: Option<PresetId>,
) -> Option<Option<PresetId>> {
    let area = ui.max_rect();
    // The top bar has the presets, too.
    let presets = if area.height() < EMPTY_PRESETS_FROM {
        &[]
    } else {
        presets
    };
    let room = (area.width() - 2.0 * MARGIN).max(0.0);
    let width = room.min(360.0);
    let title = layout(ui.painter(), title, PAGE_TITLE, look.fg, width, 2);
    let body = layout(ui.painter(), body, TEXT, look.fg2, width, 4);
    let button = |preset, label| match preset == chosen {
        true => Button::main(label),
        false => Button::plain(label),
    };
    let mut rows: Vec<(f32, Vec<_>)> = Vec::new();
    for (preset, label) in presets {
        let size = button(*preset, label).size(ui);
        match rows.last_mut() {
            Some((used, row)) if *used + PRESET_GAP + size.x <= room => {
                *used += PRESET_GAP + size.x;
                row.push((*preset, *label, size));
            }
            _ => rows.push((size.x, vec![(*preset, *label, size)])),
        }
    }
    let presets_height: f32 = rows.iter().map(|(_, row)| row[0].2.y + PRESET_GAP).sum();
    let has_team = area.height() >= EMPTY_TEAM_FROM;
    let team_height = if has_team {
        EMPTY_TEAM.y + EMPTY_TEAM_GAP
    } else {
        0.0
    };
    let height = team_height + title.size().y + 6.0 + body.size().y + presets_height;
    let mut top = area.center().y - height / 2.0;
    if has_team {
        let left = area.center().x - EMPTY_TEAM.x / 2.0;
        paint_empty_team(ui.painter(), look, pos2(left, top).round());
        top += team_height;
    }
    for text in [title, body] {
        let size = text.size();
        let at = pos2(area.center().x - size.x / 2.0, top).round();
        ui.allocate_rect(Rect::from_min_size(at, size), egui::Sense::hover())
            .widget_info(|| {
                egui::WidgetInfo::labeled(egui::Role::Label, true, text.job.text.as_str())
            });
        super::paint_text(ui.painter(), at, text);
        top += size.y + 6.0;
    }
    top += 10.0;
    let mut clicked = None;
    for (used, row) in rows {
        let mut left = area.center().x - used / 2.0;
        for (preset, label, size) in &row {
            let place = pos2(left, top).round();
            let response = button(*preset, label).show_at(ui, look, place);
            if response.clicked() {
                clicked = Some(*preset);
            }
            left += size.x + PRESET_GAP;
        }
        top += row[0].2.y + PRESET_GAP;
    }
    clicked
}

/// One soft light from above the middle: `lit` there, `canvas` at the edges.
pub fn paint_light(painter: &Painter, area: Rect, look: &Look) {
    const EDGES: u32 = 64;
    let center = pos2(area.center().x, area.top() + area.height() * 0.28);
    let radius = vec2(area.width() * 0.75, area.height() * 0.8);
    let mut mesh = egui::Mesh::default();
    mesh.colored_vertex(center, look.lit);
    for edge in 0..EDGES {
        let angle = edge as f32 / EDGES as f32 * std::f32::consts::TAU;
        let point: Pos2 = center + radius * vec2(angle.cos(), angle.sin());
        mesh.colored_vertex(point, look.canvas);
        mesh.add_triangle(0, edge + 1, (edge + 1) % EDGES + 1);
    }
    painter.add(egui::Shape::mesh(mesh));
}
