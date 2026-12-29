//! What the Skills and the Tools page share: a list with a search beside the details, and the leader board. The browser
//! has the same sizes in `page/new-look/library.css`.

pub mod model;
#[cfg(test)]
mod tests;

use super::controls::{Button, Field, SwitchKind, focus_ring_inside, switch, switch_width};
use super::page::{HEAD_GAP, Scroll, child, show_head, show_lead, show_text, speak};
use super::theme::{HEADING, Icon, Look, MEDIUM, MONO, SMALL, STRONG, TEXT, TextKind, layout};
use super::{icon, motion, paint_text};
use eframe::egui::{
    Align2, Color32, CursorIcon, Id, Margin, Pos2, Rect, Response, Role, Sense, Ui, UiBuilder,
    Vec2, WidgetInfo, pos2, vec2,
};
use model::{
    Board, ByName, FileRow, Folder, Span, board_lead, leader_board, places_above, shown_rows,
};
use std::collections::BTreeSet;

/// With the line at its right edge.
const LIST_WIDTH: f32 = 292.0;
/// A page with less room shows the list or what is open.
const ONE_PART_BELOW: f32 = 700.0;
const TOP_HEIGHT: f32 = 54.0;
const TOP_SIDE: f32 = 12.0;
const TOP_PAD: f32 = 14.0;
const TOP_GAP: f32 = 8.0;
const ROWS_MARGIN: Margin = Margin {
    left: 8,
    right: 8,
    top: 0,
    bottom: 20,
};
const ROW_HEIGHT: f32 = 30.0;
const ROW_SIDE: f32 = 10.0;
const FILE_INDENT: f32 = 42.0;
const TOPIC_INDENT: f32 = 58.0;
const ROW_GAP: f32 = 8.0;
const ROW_RADIUS: u8 = 6;
const ICON_SIZE: f32 = 16.0;
/// Above and below the line that parts two folders.
const FOLDER_GAP: f32 = 8.0;
const FOLDER_HEIGHT: f32 = 32.0;
const ARROW_SIZE: f32 = 12.0;
/// From the left edge to the line that ties the rows to their title. It stands below the middle of its arrow.
const GUIDE_LEFT: f32 = 15.0;
/// The arrow of a skill with topics, in the room before its name.
const FOLD_LEFT: f32 = 20.0;
const FOLD_SIZE: Vec2 = vec2(20.0, 24.0);
const FOLD_RADIUS: u8 = 4;

const SIDE_MARGIN: Margin = Margin {
    left: 26,
    right: 26,
    top: 22,
    bottom: 26,
};
const NARROW_SIDE_MARGIN: Margin = Margin {
    left: 12,
    right: 12,
    top: 12,
    bottom: 16,
};
const SIDE_GAP: f32 = 8.0;
const NOTE_MARGIN: Vec2 = vec2(18.0, 16.0);
const NOTE_GAP: f32 = 10.0;

pub const BOARD_WIDTH: f32 = 860.0;
/// A page with less room leaves out when each one was used last.
pub const BOARD_DETAILS_FROM: f32 = 900.0;
const BOARD_ROW_HEIGHT: f32 = 38.0;
const BOARD_SIDE: f32 = 10.0;
const BOARD_GAP: f32 = 12.0;
const RANK_WIDTH: f32 = 20.0;
const COUNT_WIDTH: f32 = 40.0;
const DETAILS_WIDTH: f32 = 132.0;
const BAR_HEIGHT: f32 = 10.0;
const BAR_RADIUS: u8 = 3;

/// The list of a page.
pub struct List<'a> {
    /// What is in it, such as "Skills".
    pub name: &'a str,
    pub hint: &'a str,
    pub folders: &'a [Folder],
    /// The key of the row that is open, "" for the leader board, or None for the list alone in a narrow window.
    pub open: Option<&'a str>,
    /// Why there is no list, or not the newest one.
    pub note: &'a str,
    pub is_error: bool,
    /// The text of the button beside the search.
    pub add: Option<&'a str>,
    /// The row above the folders: its title and icon.
    pub first: (&'a str, Icon),
}

/// What was clicked in the list or above the details.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Asked {
    /// The key of a row, or "" for the leader board.
    Open(String),
    /// Back to the list, in a narrow window.
    Back,
    Add,
    /// Ask for the list again.
    Retry,
}

/// The room for the details.
pub struct Side {
    /// The width of the whole page decides what fits, as in the browser.
    pub page_width: f32,
    /// Where the margin at the bottom begins while nothing is scrolled.
    pub bottom: f32,
}

#[derive(Default)]
pub struct Library {
    pub query: String,
    /// Ids of folders and keys of skills, until the window closes.
    folded: BTreeSet<String>,
    /// What was open in the last frame.
    open: Option<String>,
    /// It still has to be brought into sight.
    must_unfold: bool,
    rows: Scroll,
    side: Scroll,
}

impl Library {
    /// `details` draws what is open.
    pub fn show(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        list: &List<'_>,
        details: impl FnOnce(&mut Ui, &Side),
    ) -> Option<Asked> {
        if self.open.as_deref() != list.open {
            self.open = list.open.map(str::to_owned);
            self.must_unfold = true;
        }
        // The leader board, a new skill and a search open rows that may be folded away. A search leaves out the skill of a
        // topic.
        if self.must_unfold && !self.is_searching() {
            for place in places_above(list.folders, list.open.unwrap_or_default()) {
                self.folded.remove(place);
            }
            self.must_unfold = false;
        }
        let mut area = ui.max_rect();
        let is_wide = area.width() >= ONE_PART_BELOW;
        let mut asked = None;
        if !list.note.is_empty() {
            let place = area.shrink2(NOTE_MARGIN);
            let builder = UiBuilder::new().id_salt("note").max_rect(place);
            let shown = ui.scope_builder(builder, |ui| {
                show_list_note(ui, look, list.note, list.is_error)
            });
            asked = shown.inner.then_some(Asked::Retry);
            area.min.y = shown.response.rect.bottom();
        }
        if is_wide || list.open.is_none() {
            let width = if is_wide { LIST_WIDTH } else { area.width() };
            let place = Rect::from_min_size(area.min, vec2(width, area.height()));
            if is_wide {
                let edge = Rect::from_min_max(pos2(place.right() - 1.0, area.top()), place.max);
                ui.painter().rect_filled(edge, 0, look.line);
            }
            asked = asked.or(self.show_list(ui, look, list, place));
        }
        if is_wide || list.open.is_some() {
            let left = if is_wide { LIST_WIDTH } else { 0.0 };
            let place = Rect::from_min_max(pos2(area.left() + left, area.top()), area.max);
            asked = asked.or(self.show_side(ui, look, list, place, details));
        }
        asked
    }

    fn is_searching(&self) -> bool {
        !self.query.trim().is_empty()
    }

    fn show_list(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        list: &List<'_>,
        place: Rect,
    ) -> Option<Asked> {
        let mut asked = None;
        let top = Rect::from_min_size(place.min, vec2(place.width(), TOP_HEIGHT));
        let top = top.shrink2(vec2(TOP_SIDE, TOP_PAD));
        ui.scope_builder(UiBuilder::new().id_salt("list-top").max_rect(top), |ui| {
            let mut ui = child(ui, "row", top);
            ui.spacing_mut().item_spacing.x = TOP_GAP;
            let add = list
                .add
                .map(|text| Button::plain(text).with_icon(icon::PLUS));
            let add_width = add.as_ref().map_or(0.0, |add| add.size(&ui).x + TOP_GAP);
            Field::search(list.hint, &mut self.query)
                .hint(list.hint)
                .width(top.width() - add_width)
                .show(&mut ui, look);
            if add.is_some_and(|add| add.show(&mut ui, look).clicked()) {
                asked = Some(Asked::Add);
            }
        });
        let rows = Rect::from_min_max(pos2(place.left(), place.top() + TOP_HEIGHT), place.max);
        let builder = UiBuilder::new().id_salt("list-rows").max_rect(rows);
        let mut ui = ui.new_child(builder);
        ui.shrink_clip_rect(rows);
        // A search shows everything it finds, so nothing can be folded meanwhile.
        let folded = (!self.is_searching()).then_some(&self.folded);
        let clicked =
            self.rows
                .show_within(&mut ui, list.name, ROWS_MARGIN, f32::INFINITY, |ui, _| {
                    show_rows(ui, look, list, folded)
                });
        match clicked {
            Some(Clicked::Row(key)) => {
                self.must_unfold = true;
                return asked.or(Some(Asked::Open(key)));
            }
            Some(Clicked::Fold(id)) if !self.folded.remove(&id) => {
                self.folded.insert(id);
            }
            _ => {}
        }
        asked
    }

    fn show_side(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        list: &List<'_>,
        place: Rect,
        details: impl FnOnce(&mut Ui, &Side),
    ) -> Option<Asked> {
        let page_width = ui.max_rect().width();
        let is_wide = page_width >= ONE_PART_BELOW;
        let margin = if is_wide {
            SIDE_MARGIN
        } else {
            NARROW_SIDE_MARGIN
        };
        let mut ui = ui.new_child(UiBuilder::new().id_salt("side").max_rect(place));
        ui.shrink_clip_rect(place);
        let salt = (list.name, list.open.unwrap_or_default());
        self.side
            .show_within(&mut ui, salt, margin, f32::INFINITY, |ui, _| {
                let side = Side {
                    page_width,
                    bottom: ui.max_rect().top() + place.height() - margin.sum().y,
                };
                let mut asked = None;
                if !is_wide {
                    let back = format!("All {}", list.name.to_lowercase());
                    let at = ui.cursor().min - vec2(SIDE_GAP, 0.0);
                    let button = Button::quiet(&back).with_icon(icon::CARET_LEFT);
                    ui.allocate_space(vec2(1.0, button.size(ui).y));
                    asked = button
                        .show_at(ui, look, at)
                        .clicked()
                        .then_some(Asked::Back);
                    ui.add_space(SIDE_GAP);
                }
                // The first heading in here needs no room above it.
                ui.vertical(|ui| details(ui, &side));
                asked
            })
    }
}

/// Why there is no list, or not the newest one. Returns whether the user wants to ask again, which an error offers.
pub fn show_list_note(ui: &mut Ui, look: &Look, note: &str, is_error: bool) -> bool {
    show_text(
        ui,
        note,
        TEXT,
        if is_error { look.failed } else { look.fg2 },
    );
    if !is_error {
        return false;
    }
    ui.add_space(NOTE_GAP);
    let retry = Button::plain("Try again").with_icon(icon::REFRESH);
    retry.show(ui, look).clicked()
}

enum Clicked {
    /// The key of a row, or "" for the leader board.
    Row(String),
    /// The id of a folder or the key of a skill, to hide or show what belongs to it.
    Fold(String),
}

/// `folded` is missing while somebody searches.
fn show_rows(
    ui: &mut Ui,
    look: &Look,
    list: &List<'_>,
    folded: Option<&BTreeSet<String>>,
) -> Option<Clicked> {
    let board = FileRow {
        key: String::new(),
        title: list.first.0.to_owned(),
        is_topic: false,
        count: 0,
        is_unsaved: false,
    };
    let open = list.open.unwrap_or_default();
    let mut clicked = None;
    if show_row(
        ui,
        look,
        &board,
        Some(list.first.1),
        ROW_SIDE,
        open.is_empty(),
    )
    .clicked()
    {
        clicked = Some(Clicked::Row(String::new()));
    }
    let none = BTreeSet::new();
    for folder in list.folders {
        let is_folded = folded.map(|folded| folded.contains(&folder.id));
        if show_folder_head(ui, look, folder, is_folded) {
            clicked = Some(Clicked::Fold(folder.id.clone()));
        }
        if is_folded == Some(true) {
            continue;
        }
        if !folder.empty.is_empty() {
            ui.add_space(2.0);
            ui.horizontal_top(|ui| {
                ui.add_space(ROW_SIDE);
                ui.set_max_width(ui.available_width() - ROW_SIDE);
                show_text(ui, folder.empty, TEXT, look.fg3);
            });
            ui.add_space(6.0);
        }
        for (row, has_topics) in shown_rows(folder, folded.unwrap_or(&none)) {
            let indent = if row.is_topic {
                TOPIC_INDENT
            } else {
                FILE_INDENT
            };
            let is_open = row.key == open;
            let response = show_row(ui, look, row, None, indent, is_open);
            paint_guide(ui, look, response.rect, is_open);
            if response.clicked() {
                clicked = Some(Clicked::Row(row.key.clone()));
            }
            // After the row, so that it gets the click.
            if let Some(folded) = folded.filter(|_| has_topics)
                && show_topics_fold(ui, look, row, response.rect, folded.contains(&row.key))
            {
                clicked = Some(Clicked::Fold(row.key.clone()));
            }
        }
    }
    clicked
}

fn paint_arrow(ui: &Ui, center: Pos2, color: Color32, is_folded: bool) {
    let arrow = if is_folded {
        icon::CARET_RIGHT
    } else {
        icon::CARET_DOWN
    };
    arrow.paint(ui.painter(), center.round(), ARROW_SIZE, color);
}

/// The title of a folder, which hides or shows its rows. `is_folded` is missing while it can't. Returns whether it was
/// clicked.
fn show_folder_head(ui: &mut Ui, look: &Look, folder: &Folder, is_folded: Option<bool>) -> bool {
    ui.add_space(FOLDER_GAP);
    let (_, line) = ui.allocate_space(vec2(ui.available_width(), 1.0));
    ui.painter().rect_filled(line, 0, look.line);
    ui.add_space(FOLDER_GAP);
    let (_, place) = ui.allocate_space(vec2(ui.available_width(), FOLDER_HEIGHT));
    let id = ui.make_persistent_id(("folder", &folder.id));
    let mut is_clicked = false;
    if let Some(is_folded) = is_folded {
        let response = clickable(ui, look, place, id, ROW_RADIUS);
        response
            .widget_info(|| WidgetInfo::selected(Role::Button, true, !is_folded, &folder.title));
        is_clicked = response.clicked();
    } else {
        ui.interact(place, id, Sense::hover())
            .widget_info(|| WidgetInfo::labeled(Role::Heading, true, &folder.title));
    }
    let mut left = place.left() + ROW_SIDE;
    if let Some(is_folded) = is_folded {
        let center = pos2(left + ARROW_SIZE / 2.0, place.center().y);
        paint_arrow(ui, center, look.fg3, is_folded);
    }
    left += ARROW_SIZE + ROW_GAP;
    let center = pos2(left + ICON_SIZE / 2.0, place.center().y);
    icon::FOLDER.paint(ui.painter(), center.round(), ICON_SIZE, look.fg);
    left += ICON_SIZE + ROW_GAP;
    let room = place.right() - ROW_SIDE - left;
    paint_beside(ui, left, place, &folder.title, HEADING, look.fg, room);
    is_clicked
}

/// A place to click that lights up under the pointer.
pub fn clickable(ui: &Ui, look: &Look, place: Rect, id: Id, radius: u8) -> Response {
    let response = ui
        .interact(place, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let ground = motion::hover(&response, Color32::TRANSPARENT, look.raised);
    ui.painter().rect_filled(place, radius, ground);
    focus_ring_inside(ui, look, &response);
    response
}

/// The line that ties a row to its title. The part beside the open row is marked.
fn paint_guide(ui: &Ui, look: &Look, row: Rect, is_open: bool) {
    let left = row.left() + GUIDE_LEFT;
    let line = Rect::from_min_size(pos2(left, row.top()), vec2(1.0, row.height()));
    ui.painter().rect_filled(line, 0, look.line);
    if is_open {
        let mark = line.expand2(vec2(1.0, -5.0));
        ui.painter().rect_filled(mark, 2, look.accent_line);
    }
}

/// The arrow of a skill with topics. Returns whether it was clicked.
fn show_topics_fold(ui: &mut Ui, look: &Look, row: &FileRow, place: Rect, is_folded: bool) -> bool {
    let left = place.left() + FOLD_LEFT;
    let place = Rect::from_center_size(pos2(left + FOLD_SIZE.x / 2.0, place.center().y), FOLD_SIZE);
    let id = ui.make_persistent_id(("topics", &row.key));
    let response = clickable(ui, look, place, id, FOLD_RADIUS);
    let spoken = format!("Topics of {}", row.title);
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, !is_folded, &spoken));
    let color = motion::hover(&response, look.fg3, look.fg);
    paint_arrow(ui, place.center(), color, is_folded);
    response.clicked()
}

/// One line of text in the middle of the height of `row`.
/// Returns where the text ends.
pub fn paint_beside(
    ui: &Ui,
    left: f32,
    row: Rect,
    text: &str,
    kind: TextKind,
    color: Color32,
    room: f32,
) -> f32 {
    let words = layout(ui.painter(), text, kind, color, room, 1);
    let top = row.center().y - words.size().y / 2.0;
    let right = left + words.size().x;
    paint_text(ui.painter(), pos2(left, top).round(), words);
    right
}

/// Returns where the text begins.
fn paint_at_right(
    ui: &Ui,
    right: f32,
    row: Rect,
    text: &str,
    kind: TextKind,
    color: Color32,
) -> f32 {
    let words = layout(ui.painter(), text, kind, color, f32::INFINITY, 1);
    let at = pos2(
        right - words.size().x,
        row.center().y - words.size().y / 2.0,
    );
    paint_text(ui.painter(), at.round(), words);
    at.x
}

fn show_row(
    ui: &mut Ui,
    look: &Look,
    row: &FileRow,
    icon: Option<Icon>,
    indent: f32,
    is_open: bool,
) -> Response {
    let (_, place) = ui.allocate_space(vec2(ui.available_width(), ROW_HEIGHT));
    let id = ui.make_persistent_id(("row", &row.key));
    let response = ui
        .interact(place, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let spoken = match (row.is_unsaved, row.count) {
        (true, _) => format!("{}, not saved", row.title),
        (false, 0) => row.title.clone(),
        (false, count) => format!("{}, used {}", row.title, times(count)),
    };
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, is_open, &spoken));
    if !ui.is_rect_visible(place) {
        return response;
    }
    let plain = if is_open {
        look.raised
    } else {
        Color32::TRANSPARENT
    };
    let ground = motion::hover(&response, plain, look.raised);
    ui.painter().rect_filled(place, ROW_RADIUS, ground);
    focus_ring_inside(ui, look, &response);
    let color = if is_open {
        look.fg
    } else {
        motion::hover(&response, look.fg2, look.fg)
    };
    let mut left = place.left() + indent;
    if let Some(icon) = icon {
        let icon_color = if is_open { look.accent_line } else { color };
        let center = pos2(left + ICON_SIZE / 2.0, place.center().y);
        icon.paint(ui.painter(), center.round(), ICON_SIZE, icon_color);
        left += ICON_SIZE + ROW_GAP;
    }
    let mut right = place.right() - ROW_SIDE;
    if row.count > 0 {
        let count = row.count.to_string();
        right = paint_at_right(ui, right, place, &count, MONO, look.fg3) - ROW_GAP;
    }
    if row.is_unsaved {
        right = paint_at_right(ui, right, place, "Not saved", SMALL, look.warn) - ROW_GAP;
    }
    let title = layout(ui.painter(), &row.title, MEDIUM, color, right - left, 1);
    let is_cut = title.elided;
    let top = place.center().y - title.size().y / 2.0;
    paint_text(ui.painter(), pos2(left, top).round(), title);
    if is_cut {
        return response.on_hover_text(&row.title);
    }
    response
}

fn times(count: u64) -> String {
    model::count_of(count, "time", "times")
}

/// What the leader board counts.
pub struct BoardFacts<'a> {
    /// "skill" or "tool".
    pub what: &'a str,
    pub since: f64,
    pub uses: &'a ByName,
    /// Everything there is, also what nobody used yet.
    pub names: &'a [&'a str],
    pub now_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoardAsked {
    Open(String),
    Refresh,
}

pub fn show_board(
    ui: &mut Ui,
    look: &Look,
    side: &Side,
    facts: &BoardFacts<'_>,
    span: &mut Span,
) -> Option<BoardAsked> {
    ui.set_max_width(ui.available_width().min(BOARD_WIDTH));
    let mut asked = None;
    let refresh = || Button::icon(icon::REFRESH, "Read the numbers again");
    let width = refresh().size(ui).x + HEAD_GAP + switch_width(ui, &Span::TEXTS);
    show_head(ui, look, "Leader board", width, |ui| {
        if refresh().show(ui, look).clicked() {
            asked = Some(BoardAsked::Refresh);
        }
        let chosen = Span::ALL.iter().position(|other| other == span);
        let name = "Which time to count";
        let kind = SwitchKind::Normal;
        if let Some(index) = switch(ui, look, name, &Span::TEXTS, chosen.unwrap_or(0), kind) {
            *span = Span::ALL[index];
        }
    });
    show_lead(ui, look, &board_lead(facts.what, facts.since, facts.now_ms));

    let Board { rows, unused } = leader_board(facts.uses, facts.names, *span, facts.now_ms);
    if !rows.is_empty() {
        ui.add_space(14.0);
    }
    for (index, row) in rows.iter().enumerate() {
        let has_details = side.page_width >= BOARD_DETAILS_FROM;
        let count = row.count.to_string();
        let count_spoken = times(row.count);
        let ranked = RankedRow {
            key: &row.name,
            name: &row.name,
            count: &count,
            count_spoken: &count_spoken,
            share: row.share,
            details: &row.details,
            is_gone: row.is_gone,
        };
        if show_ranked_row(ui, look, index + 1, &ranked, has_details, COUNT_WIDTH) {
            asked = Some(BoardAsked::Open(row.name.clone()));
        }
    }
    if !unused.is_empty() {
        ui.add_space(16.0);
        let text = format!("Not used in this time: {}", unused.join(", "));
        show_text(ui, &text, TEXT, look.fg3);
    }
    asked
}

/// One row of a leader board or of the index overview.
pub struct RankedRow<'a> {
    /// Tells the rows apart in the window.
    pub key: &'a str,
    pub name: &'a str,
    /// What is written in the count column.
    pub count: &'a str,
    /// What screen readers say for the count, such as "12 times".
    pub count_spoken: &'a str,
    pub share: f32,
    pub details: &'a str,
    pub is_gone: bool,
}

/// Returns whether it was clicked. One that was removed can't be opened any more.
pub fn show_ranked_row(
    ui: &mut Ui,
    look: &Look,
    rank: usize,
    row: &RankedRow<'_>,
    has_details: bool,
    count_width: f32,
) -> bool {
    let (_, room) = ui.allocate_space(vec2(ui.available_width(), BOARD_ROW_HEIGHT));
    let place = room.expand2(vec2(BOARD_SIDE, 0.0));
    let details = if row.is_gone {
        format!("removed · {}", row.details)
    } else {
        row.details.to_owned()
    };
    let spoken = format!("{rank}. {}, {}, {details}", row.name, row.count_spoken);
    let mut is_clicked = false;
    if row.is_gone {
        speak(ui, place, &spoken);
    } else {
        let id = ui.make_persistent_id(("board", row.key));
        let response = clickable(ui, look, place, id, ROW_RADIUS);
        response.widget_info(|| WidgetInfo::labeled(Role::Button, true, &spoken));
        is_clicked = response.clicked();
    }
    if !ui.is_rect_visible(place) {
        return is_clicked;
    }

    paint_at_right(
        ui,
        room.left() + RANK_WIDTH,
        room,
        &rank.to_string(),
        HEADING,
        look.fg3,
    );
    let mut right = room.right();
    if has_details {
        let left = right - DETAILS_WIDTH;
        paint_beside(ui, left, room, &details, SMALL, look.fg3, DETAILS_WIDTH);
        right = left - BOARD_GAP;
    }
    paint_at_right(ui, right, room, row.count, HEADING, look.fg);
    right -= count_width + BOARD_GAP;

    let name_left = room.left() + RANK_WIDTH + BOARD_GAP;
    let both = right - name_left - BOARD_GAP;
    let name_width = if has_details {
        (both - 60.0).clamp(120.0, 210.0)
    } else {
        (both * 1.4 / 2.4).max(90.0)
    };
    paint_beside(ui, name_left, room, row.name, STRONG, look.fg, name_width);
    let bar_left = name_left + name_width + BOARD_GAP;
    let track = Align2::LEFT_CENTER.align_size_within_rect(
        vec2(right - bar_left, BAR_HEIGHT),
        Rect::from_min_max(pos2(bar_left, room.top()), pos2(right, room.bottom())),
    );
    let mut bar = track;
    bar.set_width(track.width() * row.share.max(0.01));
    let color = if row.is_gone {
        look.strong
    } else {
        look.accent
    };
    ui.painter().rect_filled(track, BAR_RADIUS, look.inset);
    ui.painter().rect_filled(bar, BAR_RADIUS, color);
    is_clicked
}
