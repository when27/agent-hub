//! A switch between a few choices, and an on/off switch.

use super::super::theme::{Look, MEDIUM, STRONG, layout};
use super::super::{icon, motion};
use super::{HEIGHT, RADIUS, arrow_step, choice_info, focus_ring};
use eframe::egui::{
    Color32, CursorIcon, Rect, Role, Sense, Stroke, StrokeKind, Ui, Vec2, WidgetInfo, pos2, vec2,
};

/// From the edge of a switch to what moves in it.
const EDGE: f32 = 3.0;
const INNER_RADIUS: u8 = 4;
const CHOICE_SIDE: f32 = 11.0;
const ON_OFF_SIZE: Vec2 = vec2(38.0, 22.0);
const KNOB_SIZE: f32 = 16.0;

/// How the chosen one stands out: `Main` for what matters most in view.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SwitchKind {
    Main,
    Normal,
}

/// As wide as the stronger text of a chosen one, so that nothing moves.
fn choice_width(ui: &Ui, choice: &str) -> f32 {
    let color = Color32::PLACEHOLDER;
    let word = layout(ui.painter(), choice, STRONG, color, f32::INFINITY, 1);
    word.size().x + 2.0 * CHOICE_SIDE
}

/// The room that [`switch`] takes for these choices.
pub fn switch_width(ui: &Ui, choices: &[&str]) -> f32 {
    let widths = choices.iter().map(|choice| choice_width(ui, choice));
    widths.sum::<f32>() + 2.0 * EDGE
}

/// One of a few choices next to each other. Returns the newly chosen one.
///
/// Like radio buttons it is one stop for the Tab key, and the arrow keys go round the choices.
pub fn switch(
    ui: &mut Ui,
    look: &Look,
    name: &str,
    choices: &[&str],
    chosen: usize,
    kind: SwitchKind,
) -> Option<usize> {
    let word = |ui: &Ui, text, kind| {
        let color = Color32::PLACEHOLDER;
        layout(ui.painter(), text, kind, color, f32::INFINITY, 1)
    };
    let size = vec2(switch_width(ui, choices), HEIGHT);
    let (_, rect) = ui.allocate_space(size);
    let id = ui.make_persistent_id(("switch", name));
    let whole = ui.interact(rect, id, Sense::focusable_noninteractive());
    let now = choices.get(chosen).copied().unwrap_or_default();
    whole.widget_info(|| choice_info(ui, Role::RadioGroup, name, now));

    let mut picked = arrow_step(ui, &whole).map(|step| {
        let count = choices.len().max(1) as isize;
        (chosen as isize + step).rem_euclid(count) as usize
    });

    let border = Stroke::new(1.0, look.line);
    ui.painter()
        .rect(rect, RADIUS, look.inset, border, StrokeKind::Inside);
    focus_ring(ui, look, &whole);
    let mut left = rect.left() + EDGE;
    for (index, &choice) in choices.iter().enumerate() {
        let width = choice_width(ui, choice);
        let size = vec2(width, HEIGHT - 2.0 * EDGE);
        let place = Rect::from_min_size(pos2(left, rect.top() + EDGE), size);
        left += width;
        let is_chosen = index == chosen;
        let response = ui
            .interact(place, id.with(index), Sense::CLICK)
            .on_hover_cursor(CursorIcon::PointingHand);
        response.widget_info(|| {
            WidgetInfo::selected(Role::RadioButton, ui.is_enabled(), is_chosen, choice)
        });
        if response.clicked() {
            picked = Some(index);
        }
        let (ground, color) = match kind {
            _ if !is_chosen => {
                let color = motion::hover(&response, look.fg2, look.fg);
                (Color32::TRANSPARENT, color)
            }
            SwitchKind::Main => (look.accent, look.on_accent),
            SwitchKind::Normal => (look.raised, look.fg),
        };
        ui.painter().rect_filled(place, INNER_RADIUS, ground);
        let word = word(ui, choice, if is_chosen { STRONG } else { MEDIUM });
        let at = place.center() - word.size() / 2.0;
        ui.painter().galley(at.round(), word, color);
    }
    picked.filter(|&index| index != chosen && index < choices.len())
}

/// On or off. Returns the new state when it was switched.
pub fn on_off(ui: &mut Ui, look: &Look, name: &str, is_on: bool) -> Option<bool> {
    let (_, rect) = ui.allocate_space(ON_OFF_SIZE);
    let id = ui.make_persistent_id(("on_off", name));
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| WidgetInfo::selected(Role::Switch, ui.is_enabled(), is_on, name));

    let tone = |plain, lit| motion::hover(&response, plain, lit);
    let (ground, border, knob) = if is_on {
        let ground = tone(look.accent, look.accent_hover);
        (ground, look.accent_line, look.on_accent)
    } else {
        let (border, knob) = (tone(look.strong, look.fg2), tone(look.fg3, look.fg2));
        (look.inset, border, knob)
    };
    let border = Stroke::new(1.0, border);
    ui.painter()
        .rect(rect, RADIUS, ground, border, StrokeKind::Inside);
    let inner = rect.shrink(EDGE);
    let left = if is_on {
        inner.right() - KNOB_SIZE
    } else {
        inner.left()
    };
    let place = Rect::from_min_size(pos2(left, inner.top()), Vec2::splat(KNOB_SIZE));
    ui.painter().rect_filled(place, INNER_RADIUS, knob);
    if is_on {
        icon::CHECK.paint(ui.painter(), place.center().round(), 12.0, look.accent);
    }
    focus_ring(ui, look, &response);
    response.clicked().then_some(!is_on)
}
