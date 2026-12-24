//! The right-click menu of a card, of the empty canvas and of a program in the sidebar, matching `.card-menu` in
//! `page/app.css`.

use crate::state::cards::{CARD_COLORS, CardColor, MenuItem};
use crate::theme::Palette;
use eframe::egui::{self, Color32, CornerRadius, FontId, Margin, Sense, Shadow, Stroke};

/// Room between the menu and the edge of the window.
const EDGE_GAP: f32 = 8.0;
const RADIUS: u8 = 6;
const RADIUS_SMALL: u8 = 4;
const PAD_X: f32 = 9.0;
const PAD_Y: f32 = 5.0;

/// The menu key, or Shift+F10.
pub(crate) fn menu_key(input: &egui::InputState) -> bool {
    input.key_pressed(egui::Key::Menu)
        || input.events.iter().any(|event| {
            matches!(
                event,
                egui::Event::Key {
                    key: egui::Key::F10,
                    pressed: true,
                    modifiers,
                    ..
                } if modifiers.shift
            )
        })
}

fn frame(palette: &Palette) -> egui::Frame {
    egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border_strong))
        .corner_radius(CornerRadius::same(RADIUS))
        .inner_margin(Margin::same(4))
        .shadow(Shadow {
            offset: [0, 6],
            blur: 20,
            spread: 0,
            color: Color32::from_black_alpha(56),
        })
}

pub(super) fn color_title(color: CardColor, active: bool) -> String {
    if active {
        "Remove highlight".to_owned()
    } else {
        format!("Highlight {}", color.id())
    }
}

fn item_row(ui: &mut egui::Ui, palette: &Palette, item: &MenuItem, focus: bool) -> bool {
    let width = ui.available_width().max(1.0);
    let inner_width = (width - PAD_X * 2.0).max(1.0);
    let label = ui.painter().layout(
        item.label.clone(),
        FontId::proportional(12.5),
        palette.fg,
        inner_width,
    );
    let hint = item.hint.as_ref().map(|hint| {
        ui.painter().layout(
            hint.clone(),
            FontId::proportional(11.0),
            palette.fg_faint,
            inner_width,
        )
    });
    let height =
        PAD_Y * 2.0 + label.size().y + hint.as_ref().map_or(0.0, |galley| 2.0 + galley.size().y);
    let label_height = label.size().y;
    let (rect, _) = ui.allocate_exact_size(egui::vec2(width, height), Sense::hover());
    // Named after the item, so that one that comes or goes during a click does not hand it to another.
    let id = ui.make_persistent_id(("card-menu-item", item.label.as_str()));
    let response = ui.interact(rect, id, Sense::click());
    if focus {
        response.request_focus();
    }
    if response.hovered() || response.has_focus() {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(RADIUS_SMALL),
            palette.surface_hover,
        );
    }
    let pad = ui.painter().with_clip_rect(rect);
    let label_pos = egui::pos2(rect.left() + PAD_X, rect.top() + PAD_Y);
    pad.galley(label_pos, label, palette.fg);
    if let Some(galley) = hint {
        pad.galley(
            egui::pos2(rect.left() + PAD_X, label_pos.y + label_height + 2.0),
            galley,
            palette.fg_faint,
        );
    }
    let clicked = response.clicked();
    response
        .widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, true, item.label.clone()));
    clicked
}

fn color_button(
    ui: &mut egui::Ui,
    palette: &Palette,
    color: CardColor,
    active: bool,
    center: egui::Pos2,
) -> bool {
    let id = ui.make_persistent_id(("card-menu-color", color.id()));
    let hit = egui::Rect::from_center_size(center, egui::vec2(20.0, 20.0));
    let response = ui.interact(hit, id, Sense::click());
    let painter = ui.painter();
    let mark = palette.mark_color(color);
    let ring = active || response.hovered() || response.has_focus();
    if ring {
        painter.circle_stroke(center, 10.0, Stroke::new(2.0, palette.fg_muted));
    }
    painter.circle_filled(center, 8.0, mark);
    painter.circle_stroke(center, 8.0, Stroke::new(1.0, palette.border_strong));
    let title = color_title(color, active);
    response.widget_info(|| {
        egui::WidgetInfo::selected(egui::Role::RadioButton, true, active, title.clone())
    });
    let clicked = response.clicked();
    let _ = response.on_hover_text(title);
    clicked
}

fn color_row(ui: &mut egui::Ui, palette: &Palette, item: &MenuItem) -> Option<Option<CardColor>> {
    let width = ui.available_width().max(1.0);
    let (rect, _) = ui.allocate_exact_size(egui::vec2(width, 26.0), Sense::hover());
    let label =
        ui.painter()
            .layout_no_wrap(item.label.clone(), FontId::proportional(12.5), palette.fg);
    let label_y = rect.center().y - label.size().y / 2.0;
    ui.painter()
        .galley(egui::pos2(rect.left() + PAD_X, label_y), label, palette.fg);
    let active = item.color.flatten();
    let mut right = rect.right() - PAD_X - 10.0;
    let mut clicked = None;
    for color in CARD_COLORS.iter().rev().copied() {
        let center = egui::pos2(right, rect.center().y);
        if color_button(ui, palette, color, active == Some(color), center) {
            let choice = if active == Some(color) {
                None
            } else {
                Some(color)
            };
            clicked = Some(choice);
        }
        right -= 23.0;
    }
    clicked
}

fn show_groups(
    ui: &mut egui::Ui,
    palette: &Palette,
    groups: &[Vec<MenuItem>],
    focus_first: bool,
) -> Option<MenuItem> {
    ui.spacing_mut().item_spacing.y = 0.0;
    let mut picked = None;
    for (index, group) in groups.iter().enumerate() {
        if index > 0 {
            ui.add_space(4.0);
            ui.separator();
            ui.add_space(4.0);
        }
        for (row, item) in group.iter().enumerate() {
            if item.colors.is_some() {
                if let Some(color) = color_row(ui, palette, item) {
                    picked = Some(MenuItem {
                        color: Some(color),
                        ..item.clone()
                    });
                }
            } else if item_row(ui, palette, item, focus_first && index == 0 && row == 0) {
                picked = Some(item.clone());
            }
        }
    }
    picked
}

/// A menu that is open. Show it every frame until the outcome is another one than `Open`.
pub struct MenuPopup<'a> {
    pub id: egui::Id,
    pub pos: egui::Pos2,
    pub width: f32,
    pub label: String,
    pub groups: &'a [Vec<MenuItem>],
    /// Only in the first frame: a menu opened by the keyboard focuses the first item.
    pub needs_focus: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuOutcome {
    Open,
    /// Closed without a choice.
    Closed,
    /// For the row of colours, `color` is the chosen one or `Some(None)` to remove it.
    Picked(MenuItem),
}

pub fn show(ui: &egui::Ui, palette: &Palette, popup: &MenuPopup<'_>) -> MenuOutcome {
    let content = ui.ctx().content_rect();
    let left = content.left() + EDGE_GAP;
    let right = (content.right() - EDGE_GAP).max(left);
    let top = content.top() + EDGE_GAP;
    let bottom = (content.bottom() - EDGE_GAP).max(top);
    let pos = egui::pos2(
        popup.pos.x.clamp(left, right),
        popup.pos.y.clamp(top, bottom),
    );
    let mut open = true;
    let mut picked = None;
    let response = egui::Popup::new(
        popup.id,
        ui.ctx().clone(),
        egui::PopupAnchor::Position(pos),
        ui.layer_id(),
    )
    .kind(egui::PopupKind::Menu)
    .layout(egui::Layout::top_down_justified(egui::Align::Min))
    .style(egui::containers::menu::menu_style)
    .frame(frame(palette))
    .open_bool(&mut open)
    // A choice closes it; a click on a line or a gap does nothing, as in the page.
    .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside)
    .accessible_name(popup.label.clone())
    .show(|ui| {
        ui.set_width(popup.width);
        egui::ScrollArea::vertical()
            .id_salt("menu-scroll")
            .max_height((content.height() - 2.0 * EDGE_GAP).max(80.0))
            .show(ui, |ui| {
                picked = show_groups(ui, palette, popup.groups, popup.needs_focus);
                if picked.is_some() {
                    ui.close();
                }
            });
    });
    match picked {
        Some(item) => MenuOutcome::Picked(item),
        None if !open || response.is_none() => MenuOutcome::Closed,
        None => MenuOutcome::Open,
    }
}
