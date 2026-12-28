//! The Terminal page. Only its tabs and the controls above them have the new look: what is inside belongs to the programs.

#[cfg(test)]
mod tests;

use super::controls::{Button, HEIGHT, focus_ring};
use super::theme::{Look, MEDIUM, STRONG, layout};
use super::{icon, motion, paint_text};
use crate::shell::app::ShellApp;
use eframe::egui::{
    Color32, CornerRadius, CursorIcon, Rect, Role, Sense, Stroke, StrokeKind, Ui, WidgetInfo, pos2,
    vec2,
};
use hub_terminal::{TabAction, TabFacts};

// As in the switches of the top bar.
const ROW_HEIGHT: f32 = 24.0;
const EDGE: f32 = 3.0;
const RADIUS: u8 = 6;
const INNER_RADIUS: u8 = 4;
const SIDE: f32 = 11.0;
const MOST_NAME_WIDTH: f32 = 200.0;
/// The button that closes a tab, and the room after it.
const CLOSE_WIDTH: f32 = 26.0;
const DOT_ROOM: f32 = 13.0;
const DOT_RADIUS: f32 = 3.0;

pub fn show(ui: &mut Ui, look: &Look, app: &mut ShellApp) {
    set_controls(ui, look);
    let tabs = |ui: &mut Ui, tabs: &[TabFacts<'_>]| show_tabs(ui, look, tabs);
    app.draw_terminal_page(ui, &look.palette(), &tabs);
}

/// Gives egui's own controls above the tabs the sizes and colours of ours.
fn set_controls(ui: &mut Ui, look: &Look) {
    let spacing = ui.spacing_mut();
    spacing.interact_size.y = HEIGHT;
    spacing.button_padding = vec2(12.0, 6.0);
    spacing.item_spacing = vec2(8.0, 10.0);
    let corners = CornerRadius::same(RADIUS);
    let widgets = &mut ui.visuals_mut().widgets;
    for (widget, ground, border) in [
        (&mut widgets.inactive, look.raised, look.strong),
        (&mut widgets.hovered, look.inset, look.fg3),
        (&mut widgets.active, look.inset, look.accent_line),
        (&mut widgets.open, look.inset, look.strong),
        (&mut widgets.noninteractive, look.frame, look.line),
    ] {
        widget.bg_fill = ground;
        widget.weak_bg_fill = ground;
        widget.bg_stroke = Stroke::new(1.0, border);
        widget.fg_stroke = Stroke::new(1.0, look.fg);
        widget.corner_radius = corners;
        widget.expansion = 0.0;
    }
}

/// One of the terminals, with as many rows as the tabs need.
fn show_tabs(ui: &mut Ui, look: &Look, tabs: &[TabFacts<'_>]) -> Option<TabAction> {
    if tabs.is_empty() {
        return None;
    }
    let widths = tabs.iter().map(|tab| {
        let word = layout(ui.painter(), tab.name, STRONG, look.fg, MOST_NAME_WIDTH, 1);
        DOT_ROOM + word.size().x + CLOSE_WIDTH + SIDE - 4.0
    });
    let room = (ui.available_width() - 2.0 * EDGE).max(1.0);
    let mut places = Vec::new();
    let (mut left, mut row, mut widest) = (0.0, 0, 0.0_f32);
    for width in widths {
        let width = width.min(room);
        if left > 0.0 && left + width > room {
            (left, row) = (0.0, row + 1);
        }
        let at = pos2(left, row as f32 * ROW_HEIGHT);
        places.push(Rect::from_min_size(at, vec2(width, ROW_HEIGHT)));
        left += width;
        widest = widest.max(left);
    }
    let size = vec2(widest, (row + 1) as f32 * ROW_HEIGHT) + 2.0 * vec2(EDGE, EDGE);
    let (_, whole) = ui.allocate_space(size);
    let border = Stroke::new(1.0, look.line);
    ui.painter()
        .rect(whole, RADIUS, look.inset, border, StrokeKind::Inside);
    let mut action = None;
    for (index, (tab, place)) in tabs.iter().zip(places).enumerate() {
        let place = place.translate(whole.min.to_vec2() + vec2(EDGE, EDGE));
        let asked = ui.push_id(tab.id, |ui| show_tab(ui, look, tab, index, place));
        action = asked.inner.or(action);
    }
    action
}

fn show_tab(
    ui: &mut Ui,
    look: &Look,
    tab: &TabFacts<'_>,
    index: usize,
    place: Rect,
) -> Option<TabAction> {
    let response = ui
        .interact(place, ui.make_persistent_id("tab"), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| WidgetInfo::selected(Role::Tab, true, tab.is_active, tab.name));
    let (kind, ground, color) = if tab.is_active {
        (STRONG, look.raised, look.fg)
    } else {
        let color = motion::hover(&response, look.fg2, look.fg);
        (MEDIUM, Color32::TRANSPARENT, color)
    };
    ui.painter().rect_filled(place, INNER_RADIUS, ground);
    focus_ring(ui, look, &response);
    if tab.has_new_output && !tab.is_active {
        let center = place.left_center() + vec2(DOT_ROOM / 2.0 - 0.5, 0.0);
        ui.painter()
            .circle_filled(center.round(), DOT_RADIUS, look.accent_line);
    }
    let left = place.left() + DOT_ROOM;
    let room = place.right() - CLOSE_WIDTH - left;
    let name = layout(ui.painter(), tab.name, kind, color, room, 1);
    let is_cut = name.elided;
    let at = pos2(left, place.center().y - name.size().y / 2.0);
    paint_text(ui.painter(), at.round(), name);

    let label = format!("Close {}", tab.name);
    let close = Button::icon(icon::CLOSE, &label).small().on_raised();
    let size = close.size(ui);
    let at = pos2(place.right() - size.x, place.center().y - size.y / 2.0);
    let close = close.show_at(ui, look, at.round());
    if close.clicked() || close.middle_clicked() || response.middle_clicked() {
        return Some(TabAction::Close(tab.id));
    }
    let is_clicked = response.clicked();
    if is_cut {
        response.on_hover_text(tab.name);
    }
    is_clicked.then_some(TabAction::Select(index))
}
