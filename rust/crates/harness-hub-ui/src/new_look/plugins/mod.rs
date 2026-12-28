//! The Plugins page: Agent Hub's own plugins, then those of each connected app. It only shows them. The browser has the
//! same sizes in `page/new-look/plugins.css`.

mod model;
#[cfg(test)]
mod tests;

use super::badge::{joined, state_tag_in};
use super::controls::Button;
use super::library::show_list_note;
use super::page::{self, HEAD_GAP, show_head, show_lead, show_note, show_notice, speak};
use super::theme::{Look, MONO, SMALL, STRONG, TEXT, layout};
use super::{icon, paint_text};
use eframe::egui::{Color32, Galley, Rect, Sense, Ui, pos2, vec2};
pub use model::Plugins;
use model::{Row, Section};
use std::sync::Arc;

const MOST_WIDTH: f32 = 1120.0;
/// In less room, the plugins stand below each other.
const ONE_COLUMN_BELOW: f32 = 760.0;
const COLUMN_GAP: f32 = 32.0;
/// Between two apps, on top of what every heading has above it.
const SECTION_EXTRA: f32 = 10.0;
const LIST_GAP: f32 = 12.0;
/// From the line above a plugin to its title.
const ROW_TOP: f32 = 12.0;
const ROW_BOTTOM: f32 = 13.0;
const LINE_GAP: f32 = 3.0;
const STATE_GAP: f32 = 14.0;
const VERSION_GAP: f32 = 8.0;
const DESCRIPTION_ROWS: usize = 2;

/// What the page shows. The shell knows it.
pub(crate) struct Facts<'a> {
    pub data: Option<&'a Plugins>,
    pub is_loading: bool,
    pub error: Option<&'a str>,
    /// The apps that are open now, or None while nobody knows.
    pub open: Option<&'a [String]>,
}

#[derive(Default)]
pub(super) struct Page {
    scroll: page::Scroll,
}

impl Page {
    /// Returns whether the user wants the apps to be asked again.
    pub fn show(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> bool {
        let sections = facts
            .data
            .map_or_else(Vec::new, |data| model::sections(data, facts.open));
        let note = model::note(facts.data, facts.is_loading, facts.error);
        self.scroll
            .show(ui, "plugins", MOST_WIDTH, |ui, page_width| {
                let is_wide = page_width >= ONE_COLUMN_BELOW;
                let mut wants_again = false;
                for (index, section) in sections.iter().enumerate() {
                    let refresh = (index == 0).then_some(facts.is_loading);
                    if index > 0 {
                        ui.add_space(SECTION_EXTRA);
                    }
                    ui.push_id(&section.id, |ui| {
                        wants_again |= show_section(ui, look, section, refresh, is_wide);
                    });
                }
                if !note.is_empty() {
                    ui.add_space(6.0);
                    wants_again |= show_list_note(ui, look, &note, facts.error.is_some());
                }
                wants_again
            })
    }
}

/// `refresh` is whether the apps are being asked now, for the part that has the button. Returns whether it was clicked.
fn show_section(
    ui: &mut Ui,
    look: &Look,
    section: &Section,
    refresh: Option<bool>,
    is_wide: bool,
) -> bool {
    let button = || Button::quiet("Refresh").with_icon(icon::REFRESH);
    let count = layout(
        ui.painter(),
        &section.count,
        TEXT,
        look.fg3,
        f32::INFINITY,
        1,
    );
    let button_width = refresh.map_or(0.0, |_| button().size(ui).x + HEAD_GAP);
    let width = count.size().x + button_width;
    let mut wants_again = false;
    show_head(ui, look, &section.title, width, |ui| {
        let (place, _) =
            ui.allocate_exact_size(vec2(count.size().x, ui.available_height()), Sense::hover());
        speak(ui, place, &section.count);
        let at = pos2(place.left(), place.center().y - count.size().y / 2.0);
        paint_text(ui.painter(), at.round(), count);
        if let Some(is_loading) = refresh {
            ui.add_enabled_ui(!is_loading, |ui| {
                let response = button().show(ui, look);
                wants_again = response
                    .on_hover_text("Ask your apps again which plugins they have")
                    .clicked();
            });
        }
    });
    if !section.lead.is_empty() {
        show_lead(ui, look, section.lead);
    }
    if !section.offline.is_empty() {
        show_notice(ui, look, icon::OFFLINE, &section.offline);
    }
    if !section.error.is_empty() {
        show_note(ui, look, &section.error, true);
    }
    if !section.empty.is_empty() {
        show_note(ui, look, &section.empty, false);
    }
    if !section.rows.is_empty() {
        ui.add_space(LIST_GAP);
        let is_offline = !section.offline.is_empty();
        show_rows(ui, look, &section.rows, is_offline, is_wide);
    }
    wants_again
}

fn show_rows(ui: &mut Ui, look: &Look, rows: &[Row], is_offline: bool, is_wide: bool) {
    let columns = if is_wide { 2 } else { 1 };
    let all = ui.available_width();
    let width = ((all - (columns as f32 - 1.0) * COLUMN_GAP) / columns as f32).floor();
    for (index, pair) in rows.chunks(columns).enumerate() {
        let cells: Vec<Cell> = pair
            .iter()
            .map(|row| Cell::new(ui, look, row, width, is_offline))
            .collect();
        let height = cells.iter().map(|cell| cell.height).fold(0.0, f32::max);
        let (_, place) = ui.allocate_space(vec2(all, height));
        if !ui.is_rect_visible(place) {
            continue;
        }
        for (column, cell) in cells.into_iter().enumerate() {
            let left = place.left() + column as f32 * (width + COLUMN_GAP);
            let place = Rect::from_min_size(pos2(left, place.top()), vec2(width, height));
            ui.push_id((index, column), |ui| cell.show(ui, look, place));
        }
    }
}

/// One plugin.
struct Cell<'a> {
    row: &'a Row,
    state_color: Color32,
    /// The parts below its title, from the top.
    lines: Vec<Arc<Galley>>,
    is_cut: bool,
    height: f32,
}

impl<'a> Cell<'a> {
    fn new(ui: &Ui, look: &Look, row: &'a Row, width: f32, is_offline: bool) -> Self {
        let state = row.status.map_or(look.fg3, |status| look.status(status));
        let mut lines = Vec::new();
        let mut add = |text: &str, kind, color, rows| {
            if text.is_empty() {
                return false;
            }
            let words = layout(ui.painter(), text, kind, color, width, rows);
            let is_cut = words.elided;
            lines.push(words);
            is_cut
        };
        let is_cut = add(&row.description, TEXT, look.fg2, DESCRIPTION_ROWS);
        add(&row.note, TEXT, state, usize::MAX);
        add(&row.details, SMALL, look.fg3, usize::MAX);
        let below: f32 = lines.iter().map(|words| LINE_GAP + words.size().y).sum();
        Self {
            row,
            // It is on, but nobody can use it now.
            state_color: if is_offline { look.fg3 } else { state },
            lines,
            is_cut,
            height: ROW_TOP + STRONG.line + below + ROW_BOTTOM,
        }
    }

    fn show(self, ui: &mut Ui, look: &Look, place: Rect) {
        let row = self.row;
        let name = joined(&[&row.title, &row.version, row.word]);
        let spoken = [&name, &row.description, &row.note, &row.details]
            .into_iter()
            .filter(|part| !part.is_empty())
            .map(|part| part.trim_end_matches('.'))
            .collect::<Vec<_>>()
            .join(". ");
        speak(ui, place, &spoken);
        if self.is_cut {
            let id = ui.make_persistent_id("description");
            ui.interact(place, id, Sense::hover())
                .on_hover_text(&row.description);
        }

        let painter = ui.painter();
        let line = Rect::from_min_size(place.min.round(), vec2(place.width(), 1.0));
        painter.rect_filled(line, 0, look.line);
        let top = place.top() + ROW_TOP;
        let right_top = pos2(place.right(), top);
        let state_left = state_tag_in(
            painter,
            right_top,
            self.state_color,
            row.status,
            row.word,
            STRONG,
        );
        let version = layout(painter, &row.version, MONO, look.fg3, f32::INFINITY, 1);
        let version_room = match row.version.is_empty() {
            true => 0.0,
            false => VERSION_GAP + version.size().x,
        };
        let room = state_left - STATE_GAP - place.left() - version_room;
        let title = layout(painter, &row.title, STRONG, look.fg, room, 1);
        let version_left = place.left() + title.size().x + VERSION_GAP;
        paint_text(painter, pos2(place.left(), top).round(), title);
        let version_top = top + (STRONG.line - version.size().y) / 2.0;
        paint_text(painter, pos2(version_left, version_top).round(), version);

        let mut top = top + STRONG.line;
        for words in self.lines {
            top += LINE_GAP;
            let height = words.size().y;
            paint_text(painter, pos2(place.left(), top).round(), words);
            top += height;
        }
    }
}
