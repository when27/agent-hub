//! Buttons, switches, fields and lists of the new look, the native twin of `page/new-look/base.css`.
//!
//! A name tells two controls in one [`Ui`] apart, so it must differ there, or each needs its own `push_id`.
//! They follow the `Ui`: in a disabled one they are pale and react to nothing.

mod button;
mod field;
mod list;
mod switch;
#[cfg(test)]
mod tests;
mod text_box;

pub use button::Button;
pub use field::Field;
pub use list::{Row, list, list_id, open_list};
pub use switch::{SwitchKind, on_off, switch, switch_width};
pub use text_box::text_box;

use super::motion;
use super::theme::Look;
use eframe::egui::epaint::RectShape;
use eframe::egui::{FocusDirection, Key, Rect, Response, Role, Stroke, StrokeKind, Ui, WidgetInfo};

pub(super) const HEIGHT: f32 = 30.0;
pub(super) const RADIUS: u8 = 6;
const FOCUS_WIDTH: f32 = 2.0;

/// Around a control that the keyboard is on.
pub(super) fn focus_ring(ui: &Ui, look: &Look, response: &Response) {
    if response.has_focus() {
        let stroke = Stroke::new(FOCUS_WIDTH, look.accent_line);
        let ring = response.rect.expand(2.0);
        ui.painter()
            .rect_stroke(ring, RADIUS + 2, stroke, StrokeKind::Outside);
    }
}

/// The same for a row in a list, where a ring around it would reach into the rows beside it.
pub(super) fn focus_ring_inside(ui: &Ui, look: &Look, response: &Response) {
    if response.has_focus() {
        let stroke = Stroke::new(FOCUS_WIDTH, look.accent_line);
        ui.painter()
            .rect_stroke(response.rect, RADIUS, stroke, StrokeKind::Inside);
    }
}

/// The ground and border of a field or list.
pub(super) fn field_box(
    ui: &Ui,
    look: &Look,
    rect: Rect,
    response: &Response,
    is_wrong: bool,
) -> RectShape {
    let is_hovered = ui.is_enabled() && ui.rect_contains_pointer(rect);
    let (width, plain, lit) = if response.has_focus() {
        (FOCUS_WIDTH, look.accent_line, look.accent_line)
    } else if is_wrong {
        (1.0, look.failed, look.failed)
    } else {
        (1.0, look.strong, look.fg3)
    };
    let color = motion::tone(ui.ctx(), response.id, is_hovered, plain, lit);
    let border = Stroke::new(width, color);
    RectShape::new(rect, RADIUS, look.inset, border, StrokeKind::Inside)
}

/// One back or on with the arrow keys, which would otherwise leave the control for the next one.
pub(super) fn arrow_step(ui: &Ui, response: &Response) -> Option<isize> {
    let is_pressed =
        |keys: [Key; 2]| ui.input(|input| keys.iter().any(|&key| input.key_pressed(key)));
    let step = if !response.has_focus() {
        return None;
    } else if is_pressed([Key::ArrowLeft, Key::ArrowUp]) {
        -1
    } else if is_pressed([Key::ArrowRight, Key::ArrowDown]) {
        1
    } else {
        return None;
    };
    ui.memory_mut(|memory| memory.move_focus(FocusDirection::None));
    Some(step)
}

/// What screen readers say about a control with a few choices.
pub(super) fn choice_info(ui: &Ui, role: Role, name: &str, chosen: &str) -> WidgetInfo {
    WidgetInfo {
        current_text_value: Some(chosen.to_owned()),
        ..WidgetInfo::labeled(role, ui.is_enabled(), name)
    }
}
