//! The right-click menu of a card, of the empty canvas and of a program in the sidebar, matching `.card-menu` in
//! `page/app.css`.

use crate::new_look::theme::Icon;
use crate::state::cards::{CARD_COLORS, CardColor, MenuItem};
use crate::theme::Palette;
use eframe::egui::{
    self, Color32, CornerRadius, FontId, Margin, Sense, Shadow, Stroke, StrokeKind,
};

/// Room between the menu and the edge of the window.
const EDGE_GAP: f32 = 8.0;
const RADIUS_SMALL: u8 = 4;

/// How a menu looks.
pub struct MenuStyle<'a> {
    pub palette: &'a Palette,
    pub border: Color32,
    pub text: Color32,
    pub radius: u8,
    pub padding: egui::Vec2,
    /// A row may be taller, never lower.
    pub row_height: f32,
    pub label: FontId,
    pub hint: FontId,
    pub shadow: Shadow,
    /// `None` for the colour that egui's own separators have.
    pub separator: Option<Color32>,
    /// Square swatches in the row of colours, with this ring around the chosen one. `None` for today's round ones.
    pub swatch_ring: Option<Color32>,
    /// What stands beside the words of an item.
    pub signs: Option<fn(&MenuItem) -> MenuSigns>,
}

/// The icon before the words of an item, and the key at its end that does the same.
pub struct MenuSigns {
    pub icon: Icon,
    pub key: &'static str,
}

const SIGN_SIZE: f32 = 16.0;
const SIGN_ROOM: f32 = 26.0;

impl<'a> MenuStyle<'a> {
    /// Today's look.
    pub fn today(palette: &'a Palette) -> Self {
        Self {
            palette,
            border: palette.border_strong,
            text: palette.fg,
            radius: 6,
            padding: egui::vec2(9.0, 5.0),
            row_height: 0.0,
            label: FontId::proportional(12.5),
            hint: FontId::proportional(11.0),
            shadow: Shadow {
                offset: [0, 6],
                blur: 20,
                spread: 0,
                color: Color32::from_black_alpha(56),
            },
            separator: None,
            swatch_ring: None,
            signs: None,
        }
    }
}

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

fn frame(style: &MenuStyle<'_>) -> egui::Frame {
    egui::Frame::new()
        .fill(style.palette.surface)
        .stroke(Stroke::new(1.0, style.border))
        .corner_radius(CornerRadius::same(style.radius))
        .inner_margin(Margin::same(4))
        .shadow(style.shadow)
}

pub(super) fn color_title(color: CardColor, active: bool) -> String {
    if active {
        "Remove highlight".to_owned()
    } else {
        format!("Highlight {}", color.id())
    }
}

fn item_row(ui: &mut egui::Ui, style: &MenuStyle<'_>, item: &MenuItem, focus: bool) -> bool {
    let (palette, padding) = (style.palette, style.padding);
    let width = ui.available_width().max(1.0);
    let signs = style.signs.map(|of| of(item));
    let indent = if signs.is_some() { SIGN_ROOM } else { 0.0 };
    let key = signs.as_ref().map(|signs| {
        let key = signs.key.to_owned();
        let painter = ui.painter();
        painter.layout_no_wrap(key, style.hint.clone(), palette.fg_faint)
    });
    let key_width = key.as_ref().map_or(0.0, |key| key.size().x);
    let inner_width = (width - padding.x * 2.0 - indent - key_width).max(1.0);
    let label = ui.painter().layout(
        item.label.clone(),
        style.label.clone(),
        Color32::PLACEHOLDER,
        inner_width,
    );
    let hint = item.hint.as_ref().map(|hint| {
        ui.painter().layout(
            hint.clone(),
            style.hint.clone(),
            palette.fg_faint,
            inner_width,
        )
    });
    let label_height = label.size().y;
    let text_height = label_height + hint.as_ref().map_or(0.0, |galley| 2.0 + galley.size().y);
    let height = (padding.y * 2.0 + text_height).max(style.row_height);
    let (rect, _) = ui.allocate_exact_size(egui::vec2(width, height), Sense::hover());
    // Named after the item, so that one that comes or goes during a click does not hand it to another.
    let id = ui.make_persistent_id(("card-menu-item", item.label.as_str()));
    let response = ui.interact(rect, id, Sense::click());
    if focus {
        response.request_focus();
    }
    let is_active = response.hovered() || response.has_focus();
    if is_active {
        ui.painter().rect_filled(
            rect,
            CornerRadius::same(RADIUS_SMALL),
            palette.surface_hover,
        );
    }
    let pad = ui.painter().with_clip_rect(rect);
    let label_pos = egui::pos2(
        rect.left() + padding.x + indent,
        rect.top() + (height - text_height) / 2.0,
    );
    let color = if is_active { palette.fg } else { style.text };
    let line_middle = label_pos.y + label_height / 2.0;
    if let Some(signs) = signs {
        let center = egui::pos2(rect.left() + padding.x + SIGN_SIZE / 2.0, line_middle);
        signs.icon.paint(&pad, center, SIGN_SIZE, color);
    }
    if let Some(key) = key {
        let left = rect.right() - padding.x - key.size().x;
        let at = egui::pos2(left, line_middle - key.size().y / 2.0);
        pad.galley(at, key, palette.fg_faint);
    }
    pad.galley(label_pos, label, color);
    if let Some(galley) = hint {
        pad.galley(
            egui::pos2(label_pos.x, label_pos.y + label_height + 2.0),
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
    style: &MenuStyle<'_>,
    color: CardColor,
    active: bool,
    center: egui::Pos2,
) -> bool {
    let id = ui.make_persistent_id(("card-menu-color", color.id()));
    let hit = egui::Rect::from_center_size(center, egui::vec2(20.0, 20.0));
    let response = ui.interact(hit, id, Sense::click());
    let painter = ui.painter();
    let palette = style.palette;
    let mark = palette.mark_color(color);
    let is_chosen = active || response.has_focus();
    if let Some(chosen_ring) = style.swatch_ring {
        let swatch = egui::Rect::from_center_size(center, egui::Vec2::splat(18.0));
        let line = Stroke::new(1.0, style.border);
        painter.rect(swatch, RADIUS_SMALL, mark, line, StrokeKind::Inside);
        if is_chosen || response.hovered() {
            let color = if is_chosen { chosen_ring } else { style.text };
            let ring = Stroke::new(2.0, color);
            painter.rect_stroke(swatch.expand(1.0), 5, ring, StrokeKind::Outside);
        }
    } else {
        if is_chosen || response.hovered() {
            painter.circle_stroke(center, 10.0, Stroke::new(2.0, palette.fg_muted));
        }
        painter.circle_filled(center, 8.0, mark);
        painter.circle_stroke(center, 8.0, Stroke::new(1.0, palette.border_strong));
    }
    let title = color_title(color, active);
    response.widget_info(|| {
        egui::WidgetInfo::selected(egui::Role::RadioButton, true, active, title.clone())
    });
    let clicked = response.clicked();
    let _ = response.on_hover_text(title);
    clicked
}

fn color_row(
    ui: &mut egui::Ui,
    style: &MenuStyle<'_>,
    item: &MenuItem,
) -> Option<Option<CardColor>> {
    let pad_x = style.padding.x;
    let width = ui.available_width().max(1.0);
    let height = style.row_height.max(26.0);
    let (rect, _) = ui.allocate_exact_size(egui::vec2(width, height), Sense::hover());
    let label = ui
        .painter()
        .layout_no_wrap(item.label.clone(), style.label.clone(), style.text);
    let label_y = rect.center().y - label.size().y / 2.0;
    let mut left = rect.left() + pad_x;
    if let Some(signs) = style.signs.map(|of| of(item)) {
        let center = egui::pos2(left + SIGN_SIZE / 2.0, rect.center().y);
        signs
            .icon
            .paint(ui.painter(), center, SIGN_SIZE, style.text);
        left += SIGN_ROOM;
    }
    ui.painter()
        .galley(egui::pos2(left, label_y), label, style.text);
    let active = item.color.flatten();
    // Half a swatch, and from one to the next.
    let (half, step) = if style.swatch_ring.is_some() {
        (9.0, 24.0)
    } else {
        (10.0, 23.0)
    };
    let mut right = rect.right() - pad_x - half;
    let mut clicked = None;
    for color in CARD_COLORS.iter().rev().copied() {
        let center = egui::pos2(right, rect.center().y);
        if color_button(ui, style, color, active == Some(color), center) {
            let choice = if active == Some(color) {
                None
            } else {
                Some(color)
            };
            clicked = Some(choice);
        }
        right -= step;
    }
    clicked
}

fn show_groups(
    ui: &mut egui::Ui,
    style: &MenuStyle<'_>,
    groups: &[Vec<MenuItem>],
    focus_first: bool,
) -> Option<MenuItem> {
    ui.spacing_mut().item_spacing.y = 0.0;
    let mut picked = None;
    for (index, group) in groups.iter().enumerate() {
        if index > 0 {
            ui.add_space(4.0);
            if let Some(line) = style.separator {
                ui.visuals_mut().widgets.noninteractive.bg_stroke.color = line;
            }
            ui.separator();
            ui.add_space(4.0);
        }
        for (row, item) in group.iter().enumerate() {
            if item.colors.is_some() {
                if let Some(color) = color_row(ui, style, item) {
                    picked = Some(MenuItem {
                        color: Some(color),
                        ..item.clone()
                    });
                }
            } else if item_row(ui, style, item, focus_first && index == 0 && row == 0) {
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

pub fn show(ui: &egui::Ui, style: &MenuStyle<'_>, popup: &MenuPopup<'_>) -> MenuOutcome {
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
    .frame(frame(style))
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
                picked = show_groups(ui, style, popup.groups, popup.needs_focus);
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
