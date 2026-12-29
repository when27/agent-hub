//! The Indexes page: every project index on this computer, and the 3D map of the one that is open.

mod map;
pub mod model;
#[cfg(test)]
mod tests;

use super::controls::Button;
use super::library::{
    Asked as ListAsked, BOARD_DETAILS_FROM, BOARD_WIDTH, Library, List, RankedRow, Side, clickable,
    paint_beside, show_list_note, show_ranked_row,
};
use super::page::{show_head, show_lead, show_note, show_notice, show_text, show_text_as, speak};
use super::theme::{HEADING, Look, MONO, SMALL, TEXT, layout};
use super::{icon, paint_text};
use crate::shell::Loaded;
use eframe::egui::{Rect, Role, Stroke, StrokeKind, Ui, UiBuilder, Vec2, WidgetInfo, pos2, vec2};
use model::{Group, Index, IndexMap, Indexes, number_text};

const COUNT_WIDTH: f32 = 56.0;
const MAP_GAP: f32 = 14.0;
const MAP_LEAST_HEIGHT: f32 = 300.0;
const LEGEND_GAP: f32 = 10.0;
const LEGEND_HEIGHT: f32 = 26.0;
/// Between the buttons of the legend.
const LEGEND_BETWEEN: Vec2 = vec2(8.0, 4.0);
const LEGEND_SIDE: f32 = 8.0;
const LEGEND_NAME: f32 = 220.0;
/// Always the same, so that the map doesn't jump when a piece is chosen.
const BELOW_HEIGHT: f32 = 170.0;
const NEAR_HEIGHT: f32 = 22.0;
const NEAR_SIDE: f32 = 4.0;
const DOT: f32 = 9.0;
const DOT_GAP: f32 = 7.0;

#[derive(Default)]
pub(super) struct Page {
    library: Library,
    /// The id of an index, "" for the overview, or None for the list alone in a narrow window.
    open: Option<String>,
    map: map::Map,
    /// The index whose map was asked for last, with when it was read and its size.
    asked_for: Option<(String, Option<f64>, u64)>,
    /// The list that was shown last.
    list_revision: u64,
}

/// What the page wants after a frame.
pub enum Asked {
    /// Read the list of indexes again.
    List,
    /// Read the map of this index.
    Map(String),
}

impl Page {
    pub fn open_id(&self) -> &str {
        self.open.as_deref().unwrap_or_default()
    }

    pub fn show(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        indexes: &Loaded<Indexes>,
        map: Option<&Loaded<IndexMap>>,
        now_ms: f64,
    ) -> Option<Asked> {
        let data = indexes.data.as_ref();
        let folders = data.map_or_else(Vec::new, |data| data.folders(&self.library.query));
        let note = match &indexes.error {
            Some(error) => format!("Could not list the indexes: {error}"),
            None if data.is_none() => "Reading the indexes…".to_owned(),
            None => String::new(),
        };
        let index = data.and_then(|data| data.find(self.open_id()));
        let mut asked = index
            .filter(|index| self.must_ask(index, indexes.revision(), map))
            .map(|index| Asked::Map(index.id.clone()));
        let list = List {
            name: "Indexes",
            hint: "Find an index",
            folders: &folders,
            open: self.open.as_deref(),
            note: &note,
            is_error: indexes.error.is_some(),
            add: None,
            first: ("All indexes", icon::INDEXES),
        };
        let mut open = None;
        let from_list = self.library.show(ui, look, &list, |ui, side| {
            if let Some(index) = index {
                let has_failed = show_index(ui, look, side, index, map, &mut self.map, now_ms);
                asked = asked
                    .take()
                    .or(has_failed.then(|| Asked::Map(index.id.clone())));
            } else if let Some(data) = data {
                open = show_overview(ui, look, side, data, now_ms);
            }
        });
        match from_list {
            Some(ListAsked::Open(key)) => open = Some(key),
            Some(ListAsked::Back) => self.open = None,
            Some(ListAsked::Retry) => return Some(Asked::List),
            Some(ListAsked::Add) | None => {}
        }
        if let Some(id) = open.filter(|id| self.open.as_ref() != Some(id)) {
            self.open = Some(id);
            self.map = map::Map::default();
            ui.ctx().request_repaint();
        }
        asked
    }

    /// An index that changed needs a new map. One that failed is tried again whenever the list is read.
    fn must_ask(
        &mut self,
        index: &Index,
        list_revision: u64,
        map: Option<&Loaded<IndexMap>>,
    ) -> bool {
        let stamp = Some((index.id.clone(), index.refreshed_at, index.size_bytes));
        let is_new_list =
            std::mem::replace(&mut self.list_revision, list_revision) != list_revision;
        if map.is_some_and(|map| map.is_loading) {
            return false; // it is asked for when the answer is there, because that one may be older
        }
        let has_failed = map.is_some_and(|map| map.error.is_some());
        if !index.has_map() || (self.asked_for == stamp && !(is_new_list && has_failed)) {
            return false;
        }
        self.asked_for = stamp;
        true
    }
}

/// Returns the id of the index that was clicked.
fn show_overview(
    ui: &mut Ui,
    look: &Look,
    side: &Side,
    data: &Indexes,
    now_ms: f64,
) -> Option<String> {
    ui.set_max_width(ui.available_width().min(BOARD_WIDTH));
    let overview = data.overview(now_ms);
    show_head(ui, look, "All indexes", 0.0, |_| ());
    show_lead(ui, look, &overview.lead);
    ui.add_space(MAP_GAP);
    let has_details = side.page_width >= BOARD_DETAILS_FROM;
    let mut clicked = None;
    for (index, row) in overview.rows.iter().enumerate() {
        let ranked = RankedRow {
            key: &row.key,
            name: &row.name,
            count: &row.count,
            count_spoken: &format!("{} vectors", row.count),
            share: row.share,
            details: &row.details,
            is_gone: false,
        };
        if show_ranked_row(ui, look, index + 1, &ranked, has_details, COUNT_WIDTH) {
            clicked = Some(row.key.clone());
        }
    }
    clicked
}

/// Returns whether somebody wants to try a map again that could not be read.
fn show_index(
    ui: &mut Ui,
    look: &Look,
    side: &Side,
    index: &Index,
    map: Option<&Loaded<IndexMap>>,
    view: &mut map::Map,
    now_ms: f64,
) -> bool {
    show_head(ui, look, &index.name, 0.0, |_| ());
    for line in index.facts(now_ms) {
        show_lead(ui, look, &line);
    }
    if !index.notice().is_empty() {
        show_notice(ui, look, icon::STOPPED, index.notice());
    }
    if !index.has_map() {
        if !index.no_map_text().is_empty() {
            show_note(ui, look, index.no_map_text(), false);
        }
        return false;
    }
    ui.add_space(MAP_GAP);
    if let Some(error) = map.and_then(|map| map.error.as_ref()) {
        return show_list_note(ui, look, &format!("Could not read the map: {error}"), true);
    }
    let answer = map.and_then(|map| Some((map.data.as_ref()?, map.revision())));
    let width = ui.available_width();
    let legend = answer.map_or_else(Vec::new, |(map, _)| place_legend(ui, &map.groups, width));
    let legend_height = legend.last().map_or(LEGEND_HEIGHT, |place| place.bottom());
    let below = LEGEND_GAP + legend_height + LEGEND_GAP + BELOW_HEIGHT;
    let height = (side.bottom - ui.cursor().top() - below).max(MAP_LEAST_HEIGHT);
    let (_, rect) = ui.allocate_space(vec2(width, height));
    let edge = Stroke::new(1.0, look.line);
    ui.painter()
        .rect(rect, map::RADIUS, look.canvas, edge, StrokeKind::Inside);
    let Some((map, revision)) = answer else {
        let pieces = number_text(index.pieces);
        let text = format!("Placing {pieces} pieces… A large index takes a few seconds.");
        let words = layout(ui.painter(), &text, TEXT, look.fg2, width - 32.0, 3);
        let at = rect.center() - words.size() / 2.0;
        paint_text(ui.painter(), at.round(), words);
        return false;
    };
    view.show(ui, look, &index.name, map, revision, rect);
    ui.add_space(LEGEND_GAP);
    let (_, room) = ui.allocate_space(vec2(width, legend_height));
    for (group, place) in map.groups.iter().zip(legend) {
        let place = place.translate(room.min.to_vec2());
        let is_pressed = view.pressed == Some(group.group);
        if show_folder(ui, look, group, place, is_pressed) {
            view.pressed = (!is_pressed).then_some(group.group);
            ui.ctx().request_repaint();
        }
    }
    ui.add_space(LEGEND_GAP);
    let (_, room) = ui.allocate_space(vec2(width, BELOW_HEIGHT));
    let builder = UiBuilder::new().id_salt("index-below").max_rect(room);
    let mut ui = ui.new_child(builder);
    ui.spacing_mut().item_spacing = Vec2::ZERO;
    show_below(&mut ui, look, map, view);
    false
}

/// Where the button of each folder goes: beside each other, in as many rows as they need.
fn place_legend(ui: &Ui, groups: &[Group], room: f32) -> Vec<Rect> {
    let mut at = pos2(0.0, 0.0);
    let place = |group: &Group| {
        let words = |text: &str| {
            layout(
                ui.painter(),
                text,
                SMALL,
                ui.visuals().text_color(),
                LEGEND_NAME,
                1,
            )
        };
        let texts = words(&group.name).size().x + words(&number_text(group.count)).size().x;
        let width = (2.0 * LEGEND_SIDE + DOT + 2.0 * DOT_GAP + texts).ceil();
        if at.x > 0.0 && at.x + width > room {
            at = pos2(0.0, at.y + LEGEND_HEIGHT + LEGEND_BETWEEN.y);
        }
        let place = Rect::from_min_size(at, vec2(width, LEGEND_HEIGHT));
        at.x = place.right() + LEGEND_BETWEEN.x;
        place
    };
    groups.iter().map(place).collect()
}

/// A folder of the map. Returns whether it was clicked.
fn show_folder(ui: &mut Ui, look: &Look, group: &Group, place: Rect, is_pressed: bool) -> bool {
    let id = ui.make_persistent_id(("folder", group.group));
    let response = clickable(ui, look, place, id, 6);
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, is_pressed, &group.name));
    if is_pressed {
        let edge = Stroke::new(1.0, look.accent_line);
        ui.painter().rect_stroke(place, 6, edge, StrokeKind::Inside);
    }
    let color = if is_pressed { look.fg } else { look.fg2 };
    let count = number_text(group.count);
    paint_dot_and_words(
        ui,
        look,
        place.shrink2(vec2(LEGEND_SIDE, 0.0)),
        group.group,
        &group.name,
        &count,
        color,
    );
    response.clicked()
}

/// A dot in the colour of a folder, then two texts. The second one is quiet.
fn paint_dot_and_words(
    ui: &Ui,
    look: &Look,
    row: Rect,
    group: usize,
    first: &str,
    second: &str,
    color: eframe::egui::Color32,
) {
    let dot = row.left_center() + vec2(DOT / 2.0, 0.0);
    ui.painter().circle_filled(dot, DOT / 2.0, look.map[group]);
    let left = row.left() + DOT + DOT_GAP;
    let left = paint_beside(ui, left, row, first, SMALL, color, row.right() - left) + DOT_GAP;
    if left < row.right() {
        paint_beside(ui, left, row, second, SMALL, look.fg3, row.right() - left);
    }
}

/// What the map shows, or the chosen piece and the ones closest to it.
fn show_below(ui: &mut Ui, look: &Look, map: &IndexMap, view: &mut map::Map) {
    let Some(chosen) = view.chosen else {
        show_text(ui, &map.lead(), TEXT, look.fg3);
        ui.add_space(6.0);
        show_text(ui, model::HINT, SMALL, look.fg3);
        return;
    };
    let facts = map.piece_facts(chosen);
    let clear = Button::quiet("Clear the choice")
        .with_icon(icon::CLOSE)
        .small();
    let size = clear.size(ui);
    let (_, row) = ui.allocate_space(vec2(ui.available_width(), size.y));
    let clear_at = pos2(row.right() - size.x, row.top());
    let room = clear_at.x - row.left() - DOT_GAP;
    let left = paint_beside(ui, row.left(), row, &facts.place, MONO, look.fg, room) + 10.0;
    if left < clear_at.x {
        paint_beside(
            ui,
            left,
            row,
            &facts.name,
            TEXT,
            look.fg2,
            clear_at.x - left - DOT_GAP,
        );
    }
    speak(
        ui,
        row,
        format!("{} {}", facts.place, facts.name).trim_end(),
    );
    let mut choice = Some(chosen);
    if clear.show_at(ui, look, clear_at).clicked() {
        choice = None;
    }
    ui.add_space(6.0);
    show_text_as(ui, "Closest in meaning", HEADING, look.fg, Role::Heading);
    ui.add_space(4.0);
    for &piece in map.closest_pieces(chosen) {
        let facts = map.piece_facts(piece);
        let (_, row) = ui.allocate_space(vec2(ui.available_width(), NEAR_HEIGHT));
        let id = ui.make_persistent_id(("near", piece));
        let response = clickable(ui, look, row, id, 4);
        let spoken = format!("{} {}", facts.place, facts.name);
        response.widget_info(|| WidgetInfo::labeled(Role::Button, true, spoken.trim_end()));
        let row = row.shrink2(vec2(NEAR_SIDE, 0.0));
        paint_dot_and_words(
            ui,
            look,
            row,
            facts.group,
            &facts.place,
            &facts.name,
            look.fg2,
        );
        if response.clicked() {
            choice = Some(piece);
        }
    }
    if choice != Some(chosen) {
        // The button that was clicked goes away.
        ui.memory_mut(|memory| memory.request_focus(map::id()));
        view.choose(ui.ctx(), map, choice);
    }
}
