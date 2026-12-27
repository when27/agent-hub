//! The four teams, one card each.

use super::super::badge::{Corners, plate};
use super::super::theme::{Look, PRESET_NAME, STRONG, TEXT, layout};
use super::super::{icon, paint_text};
use super::Room;
use super::model::{PRESET_TEXTS, PresetText, TeamMember, preset_team, team_sentence};
use eframe::egui::{
    CursorIcon, Galley, Rect, Role, Sense, Stroke, StrokeKind, Ui, WidgetInfo, pos2, vec2,
};
use hub_protocol::PresetId;
use std::sync::Arc;

const RADIUS: u8 = 8;
/// From the edge of a card to its words, the border included.
const SIDE: f32 = 16.0;
const TOP: f32 = 15.0;
const TEXT_GAP: f32 = 5.0;
const TEAM_GAP: f32 = 14.0;
pub const BADGE: f32 = 30.0;
pub const BADGE_CORNERS: Corners = Corners::All(5.0);
const BADGE_GAP: f32 = 6.0;
const COUNT_GAP: f32 = 5.0;
const AFTER_COUNT: f32 = 3.0;
const IN_USE_ICON: f32 = 15.0;

struct Card {
    preset: PresetText,
    words: Arc<Galley>,
    team: Vec<TeamMember>,
    /// Where each badge begins, counted from the left end of the first row, and the words beside it.
    badges: Vec<(f32, usize, Option<Arc<Galley>>)>,
    badge_rows: usize,
}

impl Card {
    fn new(ui: &Ui, look: &Look, preset: PresetText, width: f32) -> Self {
        let team = preset_team(preset.id);
        let mut badges = Vec::new();
        let (mut left, mut row) = (0.0, 0);
        for member in &team {
            let count = (member.count > 1).then(|| {
                let text = format!("×{}", member.count);
                layout(ui.painter(), &text, TEXT, look.fg2, f32::INFINITY, 1)
            });
            let count_width = count
                .as_ref()
                .map_or(0.0, |count| COUNT_GAP + count.size().x + AFTER_COUNT);
            if left > 0.0 && left + BADGE + count_width > width {
                left = 0.0;
                row += 1;
            }
            badges.push((left, row, count));
            left += BADGE + count_width + BADGE_GAP;
        }
        Self {
            preset,
            words: layout(ui.painter(), preset.text, TEXT, look.fg2, width, usize::MAX),
            team,
            badges,
            badge_rows: row + 1,
        }
    }

    fn badges_height(&self) -> f32 {
        self.badge_rows as f32 * (BADGE + BADGE_GAP) - BADGE_GAP
    }

    fn height(&self) -> f32 {
        let words = PRESET_NAME.line + TEXT_GAP + self.words.size().y;
        TOP + words + TEAM_GAP + self.badges_height() + SIDE
    }

    /// Returns whether it was clicked.
    fn show(self, ui: &mut Ui, look: &Look, place: Rect, is_chosen: bool) -> bool {
        let id = ui.make_persistent_id(("team", self.preset.name));
        let response = ui
            .interact(place, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        response.widget_info(|| {
            let (name, text) = (self.preset.name, self.preset.text);
            let spoken = format!("{name}. {text} Team: {}", team_sentence(&self.team));
            WidgetInfo::selected(Role::Button, ui.is_enabled(), is_chosen, spoken)
        });

        let painter = ui.painter();
        painter.rect_filled(place.translate(vec2(0.0, 3.0)), RADIUS, look.shadow);
        let ground = if is_chosen || response.hovered() {
            look.raised
        } else {
            look.card
        };
        let border = Stroke::new(1.0, look.line);
        painter.rect(place, RADIUS, ground, border, StrokeKind::Inside);
        let outline = |gap: f32, width: f32| {
            let stroke = Stroke::new(width, look.accent_line);
            let radius = RADIUS + gap as u8;
            painter.rect_stroke(place.expand(gap), radius, stroke, StrokeKind::Outside);
        };
        match (is_chosen, response.has_focus()) {
            (true, true) => outline(3.0, 3.0),
            (true, false) => outline(1.0, 3.0),
            (false, true) => outline(3.0, 2.0),
            (false, false) => {}
        }

        let at = place.min + vec2(SIDE, TOP);
        let right = place.right() - SIDE;
        let room = right - at.x;
        let name = layout(painter, self.preset.name, PRESET_NAME, look.fg, room, 1);
        paint_text(painter, at, name);
        if is_chosen {
            let color = look.accent_line;
            let word = layout(painter, "In use", STRONG, color, room, 1);
            let middle = at.y + PRESET_NAME.line / 2.0;
            let left = (right - word.size().x).round();
            let mark = pos2(left - 5.0 - IN_USE_ICON / 2.0, middle);
            icon::DONE.paint(painter, mark.round(), IN_USE_ICON, color);
            let top = (middle - word.size().y / 2.0).round();
            paint_text(painter, pos2(left, top), word);
        }
        paint_text(
            painter,
            at + vec2(0.0, PRESET_NAME.line + TEXT_GAP),
            Arc::clone(&self.words),
        );

        let first = pos2(at.x, place.bottom() - SIDE - self.badges_height());
        for (member, (left, row, count)) in self.team.iter().zip(self.badges) {
            let corner = first + vec2(left, row as f32 * (BADGE + BADGE_GAP));
            let badge = Rect::from_min_size(corner, vec2(BADGE, BADGE));
            let (fill, symbol) = look.badge(member.badge.node_role());
            let sign = member.badge.icon();
            plate(painter, badge, BADGE_CORNERS, fill, sign, symbol);
            if let Some(count) = count {
                let at = badge.right_center() + vec2(COUNT_GAP, -count.size().y / 2.0);
                paint_text(painter, at.round(), count);
            }
        }
        response.clicked()
    }
}

/// Returns the preset that was chosen.
pub fn show(
    ui: &mut Ui,
    look: &Look,
    chosen: Option<PresetId>,
    room: Room,
) -> Option<Option<PresetId>> {
    let (columns, gap, least) = match room {
        Room::Wide => (4, 14.0, 186.0),
        Room::Medium | Room::Narrow => (2, 14.0, 140.0),
        Room::Tiny => (1, 12.0, 0.0),
    };
    let all = ui.available_width();
    let width = (all - (columns as f32 - 1.0) * gap) / columns as f32;
    let mut picked = None;
    for (index, row) in PRESET_TEXTS.chunks(columns).enumerate() {
        if index > 0 {
            ui.add_space(gap);
        }
        let card = |preset: &PresetText| Card::new(ui, look, *preset, width - 2.0 * SIDE);
        let cards: Vec<Card> = row.iter().map(card).collect();
        let height = cards.iter().map(Card::height).fold(least, f32::max).ceil();
        let (_, place) = ui.allocate_space(vec2(all, height));
        for (column, card) in cards.into_iter().enumerate() {
            let left = (place.left() + column as f32 * (width + gap)).round();
            let place = Rect::from_min_size(pos2(left, place.top()), vec2(width.floor(), height));
            let id = card.preset.id;
            if card.show(ui, look, place, id == chosen) && id != chosen {
                picked = Some(id);
            }
        }
    }
    picked
}
