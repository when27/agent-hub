//! A field that opens a list of choices.

use super::super::theme::{Icon, Look, STRONG, TEXT, layout};
use super::super::{icon, paint_text};
use super::{HEIGHT, arrow_step, choice_info, field_box};
use eframe::egui::{
    Align, Color32, CursorIcon, Frame, Key, Layout, Painter, PointerButton, Popup,
    PopupCloseBehavior, Rect, Role, ScrollArea, Sense, SetOpenCommand, Shadow, Stroke, Ui,
    WidgetInfo, vec2,
};

const SIDE: f32 = 10.0;
const ICON_SIZE: f32 = 14.0;
const ICON_GAP: f32 = 7.0;
/// Around the rows of the open list, its border included.
const EDGE: f32 = 5.0;
const ROW_HEIGHT: f32 = 32.0;
const MOST_ROWS: f32 = 8.0;

/// One of many choices, in a list that opens. Returns the newly chosen one.
///
/// The keyboard stays on the closed field: the arrow keys open the list and move the mark in it, which Enter or Space
/// chooses. Escape, Tab and a click elsewhere close it.
pub fn list(
    ui: &mut Ui,
    look: &Look,
    name: &str,
    choices: &[&str],
    chosen: usize,
    width: f32,
) -> Option<usize> {
    let (_, rect) = ui.allocate_space(vec2(width, HEIGHT));
    let id = ui.make_persistent_id(("list", name));
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let now = choices.get(chosen).copied().unwrap_or_default();
    response.widget_info(|| choice_info(ui, Role::ComboBox, name, now));
    let shape = field_box(ui, look, rect, response.has_focus(), false);
    ui.painter().add(shape);
    row(
        ui.painter(),
        look,
        rect,
        now,
        false,
        Some((icon::CARET_DOWN, look.fg2)),
    );

    let popup_id = Popup::default_response_id(&response);
    let is_open = Popup::is_id_open(ui.ctx(), popup_id);
    let is_pressed = |key| ui.input(|input| input.key_pressed(key));
    let step = arrow_step(ui, &response);
    let is_opening = !is_open && !choices.is_empty() && (response.clicked() || step.is_some());
    // With `clicked`, Enter and Space would close it before they choose.
    let is_closing = is_open
        && (response.clicked_by(PointerButton::Primary)
            || is_pressed(Key::Tab)
            || !ui.is_enabled());
    if is_opening || is_open && is_pressed(Key::Escape) {
        response.request_focus();
    }
    let last = choices.len().saturating_sub(1);
    let mut marked = chosen.min(last);
    if is_open {
        marked = ui.data(|data| data.get_temp(popup_id)).unwrap_or(marked);
        marked = marked.saturating_add_signed(step.unwrap_or(0)).min(last);
    }
    ui.data_mut(|data| data.insert_temp(popup_id, marked));

    let has_moved = is_opening || step.is_some();
    let clicked = Popup::from_response(&response)
        .open_memory((is_opening || is_closing).then_some(SetOpenCommand::Bool(is_opening)))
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
        .show(|ui| {
            rows(
                ui,
                look,
                choices,
                chosen,
                marked,
                has_moved,
                width - 2.0 * EDGE,
            )
        })
        .and_then(|shown| shown.inner);
    let is_choosing =
        is_open && response.has_focus() && (is_pressed(Key::Enter) || is_pressed(Key::Space));
    let picked = clicked.or(is_choosing.then_some(marked))?;
    Popup::close_id(ui.ctx(), popup_id);
    response.request_focus();
    (picked != chosen && picked < choices.len()).then_some(picked)
}

/// The rows of the open list. Returns the one that was clicked.
fn rows(
    ui: &mut Ui,
    look: &Look,
    choices: &[&str],
    chosen: usize,
    marked: usize,
    shows_marked: bool,
    width: f32,
) -> Option<usize> {
    let mut clicked = None;
    ui.spacing_mut().item_spacing.y = 0.0;
    let area = ScrollArea::vertical().max_height(MOST_ROWS * ROW_HEIGHT);
    area.show(ui, |ui| {
        for (index, &choice) in choices.iter().enumerate() {
            let (_, place) = ui.allocate_space(vec2(width, ROW_HEIGHT));
            let id = ui.make_persistent_id(index);
            let response = ui
                .interact(place, id, Sense::CLICK)
                .on_hover_cursor(CursorIcon::PointingHand);
            let is_chosen = index == chosen;
            response
                .widget_info(|| WidgetInfo::selected(Role::ListBoxOption, true, is_chosen, choice));
            if index == marked && shows_marked {
                ui.scroll_to_rect(place, None);
            }
            if index == marked || response.hovered() {
                ui.painter().rect_filled(place, 4, look.inset);
            }
            let check = is_chosen.then_some((icon::CHECK, look.fg));
            row(ui.painter(), look, place, choice, is_chosen, check);
            if response.clicked() {
                clicked = Some(index);
            }
        }
    });
    clicked
}

/// One choice, cut where it gets too long, with an icon at its right end.
fn row(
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
