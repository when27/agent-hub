//! The dialog with the keyboard shortcuts.

use super::controls::Button;
use super::theme::{Look, MONO, PAGE_TITLE, TEXT, layout};
use super::{icon, paint_text};
use eframe::egui::{
    Context, Frame, Id, Margin, Modal, Rect, Role, ScrollArea, Sense, Shadow, Stroke, StrokeKind,
    Ui, Vec2, WidgetInfo, pos2, vec2,
};

const TITLE: &str = "Keyboard shortcuts";
const WIDTH: f32 = 420.0;
pub const PADDING: f32 = 18.0;
const ROW_HEIGHT: f32 = 30.0;
const KEY_HEIGHT: f32 = 22.0;
const KEY_SIDE: f32 = 7.0;
const KEY_GAP: f32 = 4.0;

/// The same as in the page's dialog.
pub const ROWS: [(&str, &[&str]); 18] = [
    ("Find a card", &["/"]),
    ("Fit the cards to the window", &["F"]),
    ("Arrange the cards", &["A"]),
    ("Zoom in or out", &["+", "-"]),
    ("Zoom to 100%", &["0"]),
    ("Show the current task", &["1"]),
    ("Show what is running", &["2"]),
    ("Show everything", &["3"]),
    ("Open Presets & Pipeline", &["P"]),
    ("Refresh the current page", &["R"]),
    ("Fold, hide or show the sidebar", &["Ctrl", "B"]),
    ("Previous or next card in the details", &["[", "]"]),
    ("Close this, a search or the details", &["Esc"]),
    ("Open the card you're on", &["Enter"]),
    (
        "Move the card you're on, faster with Shift",
        &["↑", "↓", "←", "→"],
    ),
    ("Move a card in steps of 20", &["Shift", "drag"]),
    ("Move a card without lining it up", &["Alt", "drag"]),
    (
        "Pin, colour, update or close a card",
        &["right-click", "Shift", "F10"],
    ),
];
/// Only this window has a terminal.
const TERMINAL_ROWS: [(&str, &[&str]); 4] = [
    ("Open the terminal or go back", &["Ctrl", "`"]),
    ("New terminal tab", &["Ctrl", "Shift", "T"]),
    (
        "Next terminal tab, or previous with Shift",
        &["Ctrl", "Tab"],
    ),
    ("Close the terminal tab", &["Ctrl", "Shift", "W"]),
];

/// The keyboard moves into the dialog when it opens, and back when it closes.
#[derive(Default)]
pub struct Dialog {
    is_open: bool,
    is_new: bool,
    had_focus: Option<Id>,
}

impl Dialog {
    pub fn open(&mut self) {
        self.is_new = !self.is_open;
        self.is_open = true;
    }

    pub fn close(&mut self) {
        self.is_open = false;
    }

    pub fn is_open(&self) -> bool {
        self.is_open
    }

    pub fn show(&mut self, ctx: &Context, look: &Look) {
        if self.is_open {
            let is_new = std::mem::take(&mut self.is_new);
            if is_new {
                self.had_focus = ctx.memory(|memory| memory.focused());
            }
            self.is_open = !show(ctx, look, is_new);
        }
        if self.is_open || self.had_focus.is_none() {
            return;
        }
        // For one more frame after the last one with the dialog, egui keeps the keyboard away from everything behind it.
        if ctx.memory(|memory| memory.top_modal_layer().is_some()) {
            ctx.request_repaint();
        } else if let Some(id) = self.had_focus.take() {
            ctx.memory_mut(|memory| memory.request_focus(id));
        }
    }
}

/// An empty dialog over the window.
pub fn dialog(look: &Look, name: &str) -> Modal {
    Modal::new(Id::unique(name)).frame(
        Frame::new()
            .fill(look.card)
            .stroke(Stroke::new(1.0, look.line))
            .corner_radius(8)
            .inner_margin(Margin::same(PADDING as i8))
            .shadow(Shadow {
                offset: [0, 3],
                blur: 0,
                spread: 0,
                color: look.shadow,
            }),
    )
}

/// Returns true when it was closed.
fn show(ctx: &Context, look: &Look, is_new: bool) -> bool {
    let window = ctx.content_rect().size();
    let response = dialog(look, "new_look_shortcuts").show(ctx, |ui| {
        let room = window - Vec2::splat(2.0 * PADDING + 24.0);
        let width = WIDTH.min(room.x).max(0.0);
        ui.set_width(width);
        ui.set_max_height(room.y.max(0.0)); // else egui stops at 400
        ui.spacing_mut().item_spacing = Vec2::ZERO;
        let (head, heading) = ui.allocate_exact_size(vec2(width, PAGE_TITLE.line), Sense::hover());
        heading.widget_info(|| WidgetInfo::labeled(Role::Heading, true, TITLE));
        let title = layout(ui.painter(), TITLE, PAGE_TITLE, look.fg, width - 30.0, 1);
        paint_text(ui.painter(), head.min, title);
        let close = Button::icon(icon::CLOSE, "Close shortcuts").small();
        let size = close.size(ui);
        let at = pos2(head.right() - size.x, head.center().y - size.y / 2.0);
        let close = close.show_at(ui, look, at);
        if is_new {
            close.request_focus();
        }
        ui.add_space(12.0);
        ScrollArea::vertical()
            .max_height((room.y - PAGE_TITLE.line - 12.0).max(0.0))
            .show(ui, |ui| {
                for (what, keys) in ROWS.into_iter().chain(TERMINAL_ROWS) {
                    show_row(ui, look, width, what, keys);
                }
            });
        close.clicked()
    });
    response.inner || response.should_close()
}

fn show_row(ui: &mut Ui, look: &Look, width: f32, what: &str, keys: &[&str]) {
    let (row, response) = ui.allocate_exact_size(vec2(width, ROW_HEIGHT), Sense::hover());
    let spoken = format!("{what}: {}", keys.join(" "));
    response.widget_info(|| WidgetInfo::labeled(Role::Label, true, spoken.as_str()));
    let painter = ui.painter();
    let mut right = row.right();
    for key in keys.iter().rev() {
        let word = layout(painter, key, MONO, look.fg, f32::INFINITY, 1);
        let size = vec2((word.size().x + 2.0 * KEY_SIDE).max(KEY_HEIGHT), KEY_HEIGHT);
        let at = pos2(right - size.x, row.center().y - size.y / 2.0);
        let place = Rect::from_min_size(at.round(), size);
        let border = Stroke::new(1.0, look.line);
        painter.rect(place, 4, look.inset, border, StrokeKind::Inside);
        let at = place.center() - word.size() / 2.0;
        paint_text(painter, at.round(), word);
        right = place.left() - KEY_GAP;
    }
    let room = right - row.left() - KEY_GAP;
    let what = layout(painter, what, TEXT, look.fg2, room, 1);
    let at = pos2(row.left(), row.center().y - what.size().y / 2.0);
    paint_text(painter, at.round(), what);
}
