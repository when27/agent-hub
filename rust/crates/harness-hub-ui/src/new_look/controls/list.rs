//! A field that opens a list of choices, and the open list itself, which a button can have, too.

use super::super::theme::{Icon, Look, SMALL, STRONG, TEXT, layout};
use super::super::{icon, motion, paint_text};
use super::{HEIGHT, arrow_step, choice_info, field_box};
use eframe::egui::{
    Align, Color32, CursorIcon, Frame, Id, Key, Layout, Painter, PointerButton, Popup,
    PopupCloseBehavior, Rect, RectAlign, Response, Role, ScrollArea, Sense, SetOpenCommand, Shadow,
    Stroke, Ui, WidgetInfo, vec2,
};

const SIDE: f32 = 10.0;
const ICON_SIZE: f32 = 14.0;
const ICON_GAP: f32 = 7.0;
/// Around the rows of the open list, its border included.
const EDGE: f32 = 5.0;
const ROW_HEIGHT: f32 = 32.0;
const MOST_ROWS: f32 = 8.0;
const HEADING_HEIGHT: f32 = 26.0;
/// Above and below the lines of an explained choice.
const EXPLAINED_PAD: f32 = 7.0;

/// A row of an open list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Row<'a> {
    /// A title over the choices below it, or a remark. Nobody can choose it.
    Heading(&'a str),
    Choice(&'a str),
    /// A choice with a sentence about it.
    Explained(&'a str, &'a str),
}

/// The keyboard place of the [`list`] called `name` in this `Ui`.
pub fn list_id(ui: &Ui, name: &str) -> Id {
    ui.make_persistent_id(("list", name))
}

/// One of many choices, in a list that opens. Returns the newly chosen one.
pub fn list(
    ui: &mut Ui,
    look: &Look,
    name: &str,
    choices: &[&str],
    chosen: usize,
    width: f32,
) -> Option<usize> {
    let rows: Vec<Row<'_>> = choices.iter().map(|choice| Row::Choice(choice)).collect();
    list_of_rows(ui, look, name, &rows, chosen, width)
}

/// [`list`] with headings between its choices. `chosen` and the answer count the choices only.
pub fn list_of_rows(
    ui: &mut Ui,
    look: &Look,
    name: &str,
    rows: &[Row<'_>],
    chosen: usize,
    width: f32,
) -> Option<usize> {
    let (_, rect) = ui.allocate_space(vec2(width, HEIGHT));
    let response = ui
        .interact(rect, list_id(ui, name), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let now = rows.iter().filter_map(choice_of).nth(chosen);
    let now = now.unwrap_or_default();
    response.widget_info(|| choice_info(ui, Role::ComboBox, name, now));
    let shape = field_box(ui, look, rect, &response, false);
    ui.painter().add(shape);
    let caret = Some((icon::CARET_DOWN, look.fg2));
    paint_choice(ui.painter(), look, rect, now, false, caret);
    let most_height = MOST_ROWS * ROW_HEIGHT;
    open_list(
        ui,
        look,
        &response,
        name,
        rows,
        Some(chosen),
        width,
        most_height,
    )
}

fn choice_of<'a>(row: &Row<'a>) -> Option<&'a str> {
    match *row {
        Row::Heading(_) => None,
        Row::Choice(choice) | Row::Explained(choice, _) => Some(choice),
    }
}

/// The list below the field or button `response`, which opens and closes it. Returns the newly chosen one.
///
/// The keyboard stays on the closed field: the arrow keys open the list and move the mark in it, which Enter or Space
/// chooses. Escape, Tab and a click elsewhere close it.
pub fn open_list(
    ui: &Ui,
    look: &Look,
    response: &Response,
    name: &str,
    rows: &[Row<'_>],
    chosen: Option<usize>,
    width: f32,
    most_height: f32,
) -> Option<usize> {
    let count = rows.iter().filter_map(choice_of).count();
    let popup_id = Popup::default_response_id(response);
    let is_open = Popup::is_id_open(ui.ctx(), popup_id);
    let is_pressed = |key| ui.input(|input| input.key_pressed(key));
    let step = arrow_step(ui, response);
    let is_opening = !is_open && count > 0 && (response.clicked() || step.is_some());
    // With `clicked`, Enter and Space would close it before they choose.
    let is_closing = is_open
        && (response.clicked_by(PointerButton::Primary)
            || is_pressed(Key::Tab)
            || !ui.is_enabled());
    if is_opening || is_open && is_pressed(Key::Escape) {
        response.request_focus();
    }
    let last = count.saturating_sub(1);
    let mut marked = chosen.unwrap_or(0).min(last);
    if is_open {
        marked = ui.data(|data| data.get_temp(popup_id)).unwrap_or(marked);
        marked = marked.saturating_add_signed(step.unwrap_or(0)).min(last);
    }
    ui.data_mut(|data| data.insert_temp(popup_id, marked));

    let shown = Shown {
        rows,
        chosen,
        marked,
        has_moved: is_opening || step.is_some(),
        width: width - 2.0 * EDGE,
        most_height,
    };
    let clicked = Popup::from_response(response)
        .open_memory((is_opening || is_closing).then_some(SetOpenCommand::Bool(is_opening)))
        .align(RectAlign::BOTTOM_END)
        .gap(4.0)
        .width(width)
        .layout(Layout::top_down(Align::Min))
        .close_behavior(PopupCloseBehavior::CloseOnClickOutside)
        .accessible_name(name)
        .frame(
            Frame::new()
                .fill(look.raised)
                .stroke(Stroke::new(1.0, look.line))
                .corner_radius(8)
                .inner_margin(EDGE - 1.0)
                .shadow(Shadow {
                    offset: [0, 3],
                    blur: 0,
                    spread: 0,
                    color: look.shadow,
                }),
        )
        .show(|ui| shown.show(ui, look))
        .and_then(|shown| shown.inner);
    let is_choosing =
        is_open && response.has_focus() && (is_pressed(Key::Enter) || is_pressed(Key::Space));
    let picked = clicked.or(is_choosing.then_some(marked))?;
    Popup::close_id(ui.ctx(), popup_id);
    response.request_focus();
    (Some(picked) != chosen && picked < count).then_some(picked)
}

/// The rows of an open list.
struct Shown<'a> {
    rows: &'a [Row<'a>],
    chosen: Option<usize>,
    marked: usize,
    /// Whether the mark has to come into view.
    has_moved: bool,
    width: f32,
    most_height: f32,
}

impl Shown<'_> {
    /// Returns the choice that was clicked.
    fn show(&self, ui: &mut Ui, look: &Look) -> Option<usize> {
        let mut clicked = None;
        ui.spacing_mut().item_spacing.y = 0.0;
        let area = ScrollArea::vertical().max_height(self.most_height);
        area.show(ui, |ui| {
            let mut index = 0;
            for row in self.rows {
                let Some(choice) = choice_of(row) else {
                    show_heading(ui, look, row, self.width);
                    continue;
                };
                if self.show_choice(ui, look, row, index, choice) {
                    clicked = Some(index);
                }
                index += 1;
            }
        });
        clicked
    }

    /// Returns whether it was clicked.
    fn show_choice(
        &self,
        ui: &mut Ui,
        look: &Look,
        row: &Row<'_>,
        index: usize,
        choice: &str,
    ) -> bool {
        let words = match row {
            Row::Explained(_, about) => {
                let room = self.width - 2.0 * SIDE - ICON_SIZE - ICON_GAP;
                Some(layout(
                    ui.painter(),
                    about,
                    SMALL,
                    look.fg2,
                    room,
                    usize::MAX,
                ))
            }
            _ => None,
        };
        let height = words.as_ref().map_or(ROW_HEIGHT, |words| {
            2.0 * EXPLAINED_PAD + TEXT.line + words.size().y
        });
        let (_, place) = ui.allocate_space(vec2(self.width, height));
        let id = ui.make_persistent_id(index);
        let response = ui
            .interact(place, id, Sense::CLICK)
            .on_hover_cursor(CursorIcon::PointingHand);
        let is_chosen = self.chosen == Some(index);
        let spoken = match row {
            Row::Explained(_, about) => format!("{choice}. {about}"),
            _ => choice.to_owned(),
        };
        response
            .widget_info(|| WidgetInfo::selected(Role::ListBoxOption, true, is_chosen, &spoken));
        if index == self.marked && self.has_moved {
            ui.scroll_to_rect(place, None);
        }
        let plain = if index == self.marked {
            look.inset
        } else {
            Color32::TRANSPARENT
        };
        let ground = motion::hover(&response, plain, look.inset);
        ui.painter().rect_filled(place, 4, ground);
        let check = is_chosen.then_some((icon::CHECK, look.fg));
        match words {
            None => paint_choice(ui.painter(), look, place, choice, is_chosen, check),
            Some(words) => {
                let line = Rect::from_min_size(
                    place.min + vec2(0.0, EXPLAINED_PAD),
                    vec2(place.width(), TEXT.line),
                );
                paint_choice(ui.painter(), look, line, choice, true, check);
                paint_text(ui.painter(), line.left_bottom() + vec2(SIDE, 0.0), words);
            }
        }
        response.clicked()
    }
}

fn show_heading(ui: &mut Ui, look: &Look, row: &Row<'_>, width: f32) {
    let Row::Heading(text) = *row else { return };
    let (_, place) = ui.allocate_space(vec2(width, HEADING_HEIGHT));
    let id = ui.make_persistent_id(("heading", text));
    ui.interact(place, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(Role::Label, true, text));
    let word = layout(ui.painter(), text, SMALL, look.fg3, width - 2.0 * SIDE, 1);
    let at = place.left_bottom() + vec2(SIDE, -word.size().y - 3.0);
    paint_text(ui.painter(), at.round(), word);
}

/// One choice, cut where it gets too long, with an icon at its right end.
fn paint_choice(
    painter: &Painter,
    look: &Look,
    place: Rect,
    choice: &str,
    is_strong: bool,
    end: Option<(Icon, Color32)>,
) {
    let mut width = place.width() - 2.0 * SIDE;
    if let Some((icon, color)) = end {
        let center = place.right_center() - vec2(SIDE + ICON_SIZE / 2.0, 0.0);
        icon.paint(painter, center.round(), ICON_SIZE, color);
        width -= ICON_SIZE + ICON_GAP;
    }
    let kind = if is_strong { STRONG } else { TEXT };
    let word = layout(painter, choice, kind, look.fg, width, 1);
    let at = place.left_center() + vec2(SIDE, -word.size().y / 2.0);
    paint_text(painter, at.round(), word);
}
