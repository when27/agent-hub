//! What the pages of the new look share: how they scroll, their headings and plain text. The browser has the same sizes in
//! `page/new-look/pages.css`.

use super::paint_text;
use super::theme::{Icon, LEAD_TITLE, Look, MEDIUM, TEXT, TextKind, layout};
use eframe::egui::{
    Align, Align2, Color32, CornerRadius, Frame, Id, Layout, Margin, Painter, Rect, Role,
    ScrollArea, Sense, Stroke, StrokeKind, Ui, UiBuilder, Vec2, WidgetInfo, pos2, vec2,
};
use std::fmt::Debug;
use std::hash::Hash;

/// In less room, a page has smaller margins, as in the browser.
pub const NARROW_BELOW: f32 = 620.0;
pub const MARGIN: Margin = Margin {
    left: 26,
    right: 26,
    top: 22,
    bottom: 40,
};
pub const NARROW_MARGIN: Margin = Margin {
    left: 12,
    right: 12,
    top: 14,
    bottom: 28,
};
/// In less room, the right end is cut off. Even the smallest window with an open sidebar has more.
const LEAST_WIDTH: f32 = 200.0;
const SECTION_GAP: f32 = 26.0;
const HEAD_HEIGHT: f32 = 30.0;
pub const HEAD_GAP: f32 = 8.0;
const NOTICE_GAP: f32 = 8.0;
const NOTICE_SIDE: f32 = 13.0;
const NOTICE_PAD: f32 = 9.0;
const NOTICE_ICON: f32 = 17.0;
const NOTICE_ICON_GAP: f32 = 9.0;

/// A page that scrolls and keeps the control that the keyboard is on in view.
#[derive(Default, Clone, Copy)]
pub struct Scroll {
    focused: Option<Id>,
}

impl Scroll {
    /// `content` gets the width of the page with its margins, which decides how its parts are laid out. They get at most
    /// `most_width` of it.
    pub fn show<R>(
        &mut self,
        ui: &mut Ui,
        salt: &str,
        most_width: f32,
        content: impl FnOnce(&mut Ui, f32) -> R,
    ) -> R {
        let margin = if ui.available_width() < NARROW_BELOW {
            NARROW_MARGIN
        } else {
            MARGIN
        };
        self.show_within(ui, salt, margin, most_width, content)
    }

    /// The same with margins of its own.
    pub fn show_within<R>(
        &mut self,
        ui: &mut Ui,
        salt: impl Hash + Debug,
        margin: Margin,
        most_width: f32,
        content: impl FnOnce(&mut Ui, f32) -> R,
    ) -> R {
        let area = ScrollArea::vertical().auto_shrink(false).id_salt(salt);
        area.show(ui, |ui| {
            let room = ui.available_width();
            let width = room.min(most_width) - margin.sum().x;
            let framed = Frame::new().inner_margin(margin).show(ui, |ui| {
                ui.set_width(width.max(LEAST_WIDTH));
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                content(ui, room)
            });
            self.follow_keyboard(ui);
            framed.inner
        })
        .inner
    }

    /// Scrolls to the control that the keyboard just came to.
    fn follow_keyboard(&mut self, ui: &Ui) {
        let focused = ui.memory(|memory| memory.focused());
        if focused == self.focused {
            return;
        }
        self.focused = focused;
        let Some(control) = focused.and_then(|id| ui.ctx().read_response(id)) else {
            return;
        };
        // One that is cut off lies on this page, and not in a bar. A long text scrolls in a box of its own.
        let is_long = control.rect.height() > ui.clip_rect().height();
        if control.interact_rect != control.rect && !is_long {
            ui.scroll_to_rect(control.rect.expand(12.0), None);
        }
    }
}

/// Text over as many lines as it needs. Screen readers get it, too.
pub fn show_text(ui: &mut Ui, text: &str, kind: TextKind, color: Color32) {
    show_text_as(ui, text, kind, color, Role::Label);
}

pub fn show_text_as(ui: &mut Ui, text: &str, kind: TextKind, color: Color32, role: Role) {
    let width = ui.available_width();
    let words = layout(ui.painter(), text, kind, color, width, usize::MAX);
    let (place, response) = ui.allocate_exact_size(words.size(), Sense::hover());
    response.widget_info(|| WidgetInfo::labeled(role, true, text));
    paint_text(ui.painter(), place.min.round(), words);
}

/// A line below a section, grey or in the colour of a failure.
pub fn show_note(ui: &mut Ui, look: &Look, text: &str, is_error: bool) {
    ui.add_space(6.0);
    show_text(
        ui,
        text,
        TEXT,
        if is_error { look.failed } else { look.fg2 },
    );
}

/// Says `spoken` to screen readers for what is painted in `place`.
pub fn speak(ui: &Ui, place: Rect, spoken: &str) {
    let id = ui.make_persistent_id(("spoken", spoken));
    ui.interact(place, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(Role::Label, true, spoken));
}

/// The title of a part of the page, with its controls at the right end or, when there is no room, below it.
/// `controls_width` is the room that `controls` needs.
pub fn show_head<R>(
    ui: &mut Ui,
    look: &Look,
    title: &str,
    controls_width: f32,
    controls: impl FnOnce(&mut Ui) -> R,
) -> R {
    if ui.cursor().top() > ui.max_rect().top() {
        ui.add_space(SECTION_GAP); // not above the first one on the page
    }
    let width = ui.available_width();
    let word = layout(ui.painter(), title, LEAD_TITLE, look.fg, width, 1);
    let is_below = word.size().x + HEAD_GAP + controls_width > width;
    let rows = if is_below { 2.0 } else { 1.0 };
    let (_, place) = ui.allocate_space(vec2(width, rows * HEAD_HEIGHT + (rows - 1.0) * 4.0));
    let at = pos2(
        place.left(),
        place.top() + (HEAD_HEIGHT - word.size().y) / 2.0,
    );
    let heading = Rect::from_min_size(at.round(), word.size());
    let id = ui.make_persistent_id(("heading", title));
    ui.interact(heading, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(Role::Heading, true, title));
    paint_text(ui.painter(), heading.min, word);

    let left = if is_below {
        place.left()
    } else {
        place.right() - controls_width
    };
    let row = Rect::from_min_max(pos2(left, place.bottom() - HEAD_HEIGHT), place.max);
    let mut ui = child(ui, "head", row);
    ui.spacing_mut().item_spacing.x = HEAD_GAP;
    controls(&mut ui)
}

/// The mark at the left end of the row that is chosen.
pub fn paint_chosen_mark(painter: &Painter, look: &Look, left: f32, width: f32, row: Rect) {
    let mark = Rect::from_min_max(
        pos2(left, row.top() + 5.0),
        pos2(left + width, row.bottom() - 5.0),
    );
    let corners = CornerRadius {
        nw: 0,
        ne: 3,
        sw: 0,
        se: 3,
    };
    painter.rect_filled(mark, corners, look.accent_line);
}

/// A `Ui` in `place`, with its parts beside each other.
pub fn child(ui: &mut Ui, salt: &str, place: Rect) -> Ui {
    let builder = UiBuilder::new()
        .id_salt(salt)
        .max_rect(place)
        .layout(Layout::left_to_right(Align::Min));
    let mut child = ui.new_child(builder);
    child.spacing_mut().item_spacing = Vec2::ZERO;
    child
}

/// The one thing to notice in a part of the page.
pub fn show_notice(ui: &mut Ui, look: &Look, icon: Icon, text: &str) {
    ui.add_space(NOTICE_GAP);
    let width = ui.available_width();
    let left = NOTICE_SIDE + NOTICE_ICON + NOTICE_ICON_GAP;
    let room = width - left - NOTICE_SIDE;
    let words = layout(ui.painter(), text, MEDIUM, look.warn, room, usize::MAX);
    let (_, place) = ui.allocate_space(vec2(width, words.size().y + 2.0 * NOTICE_PAD));
    speak(ui, place, text);
    let edge = Stroke::new(1.0, look.warn);
    let painter = ui.painter();
    painter.rect(place, 6, look.card, edge, StrokeKind::Inside);
    let mark = place.left_center() + vec2(NOTICE_SIDE + NOTICE_ICON / 2.0, 0.0);
    icon.paint(painter, mark.round(), NOTICE_ICON, look.warn);
    let at = Align2::LEFT_CENTER.align_size_within_rect(words.size(), place);
    paint_text(painter, pos2(place.left() + left, at.top()).round(), words);
}

/// A grey line below a title.
pub fn show_lead(ui: &mut Ui, look: &Look, text: &str) {
    ui.add_space(2.0);
    show_text(ui, text, TEXT, look.fg3);
}
