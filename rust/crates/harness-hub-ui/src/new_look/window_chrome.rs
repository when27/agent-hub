//! Native window chrome when OS decorations are turned off: caption buttons, header dragging,
//! double-click maximize/restore, eight-way edge resizing and a subtle outer window border.

use super::controls::RADIUS;
use super::theme::{BRAND, Look, layout};
use super::{motion, paint_text};
use eframe::egui::{
    self, Color32, Context, CornerRadius, CursorIcon, Id, LayerId, Order, Painter, Pos2, Rect,
    ResizeDirection, Role, Sense, Stroke, StrokeKind, Ui, UiBuilder, ViewportCommand, WidgetInfo,
    pos2, vec2,
};

/// Width reserved at the right end of a 52-point header for the divider and three caption buttons.
const CAPTION_WIDTH: f32 = 132.0;
/// Outer strip along each edge of a restored window that starts a native resize.
const EDGE_THICKNESS: f32 = 4.0;
/// Distance along an adjoining edge within which an edge press becomes a diagonal corner resize.
const CORNER_SIZE: f32 = 12.0;

const BUTTON_HIT: f32 = 38.0;
const PILL_WIDTH: f32 = 34.0;
const PILL_HEIGHT: f32 = 32.0;
const RIGHT_INSET: f32 = 6.0;
const DIVIDER_HEIGHT: f32 = 20.0;
const GLYPH_SIZE: f32 = 10.0;
const GLYPH_STROKE: f32 = 1.35;

/// Single platform policy shared by viewport creation and rendering.
pub(crate) const fn uses_custom_chrome() -> bool {
    cfg!(windows)
}

fn enabled_id() -> Id {
    Id::unique("window-chrome-enabled")
}

/// Whether the window draws its own caption buttons, drag regions and resize edges.
pub(crate) fn is_enabled(ctx: &Context) -> bool {
    ctx.data(|data| data.get_temp(enabled_id()))
        .unwrap_or_else(uses_custom_chrome)
}

#[cfg(test)]
pub(crate) fn set_enabled(ctx: &Context, enabled: bool) {
    ctx.data_mut(|data| data.insert_temp(enabled_id(), enabled));
}

/// Header split between application controls on the left and native caption controls on the right.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CaptionLayout {
    pub app: Rect,
    pub caption: Option<Rect>,
}

/// Reserves [`CAPTION_WIDTH`] at the right edge of `header` when custom chrome is enabled.
pub(crate) fn caption_layout(header: Rect, enabled: bool) -> CaptionLayout {
    if !enabled {
        return CaptionLayout {
            app: header,
            caption: None,
        };
    }
    let width = header.width().max(0.0);
    let reserved = CAPTION_WIDTH.min(width);
    let split_x = (header.right() - reserved).max(header.left());
    CaptionLayout {
        app: Rect::from_min_max(header.min, pos2(split_x, header.bottom())),
        caption: Some(Rect::from_min_max(pos2(split_x, header.top()), header.max)),
    }
}

fn is_maximized_or_fullscreen(viewport: &egui::ViewportInfo) -> bool {
    viewport.maximized.unwrap_or(false) || viewport.fullscreen.unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptionKind {
    Minimize,
    Maximize { is_maximized: bool },
    Close,
}

/// Draws the divider and Minimize, Maximize/Restore and Close buttons inside `rect`.
pub(crate) fn show_caption_buttons(ui: &mut Ui, look: &Look, rect: Rect) {
    if !rect.is_positive() {
        return;
    }
    let mut child = ui.new_child(
        UiBuilder::new()
            .id_salt("window_chrome_captions")
            .max_rect(rect),
    );
    child.shrink_clip_rect(rect);

    let middle_y = rect.center().y;
    if rect.width() >= CAPTION_WIDTH - 1.0 {
        let divider_x = child.painter().round_to_pixel_center(rect.left() + 4.0);
        let half = DIVIDER_HEIGHT / 2.0;
        child.painter().line_segment(
            [
                pos2(divider_x, middle_y - half),
                pos2(divider_x, middle_y + half),
            ],
            Stroke::new(1.0, look.line),
        );
    }

    let is_maximized = child
        .ctx()
        .input(|input| input.viewport().maximized.unwrap_or(false));
    let buttons = [
        CaptionKind::Minimize,
        CaptionKind::Maximize { is_maximized },
        CaptionKind::Close,
    ];
    let right_edge = rect.right() - RIGHT_INSET;
    for (index, kind) in buttons.into_iter().enumerate() {
        let from_right = (buttons.len() - index) as f32;
        let left = right_edge - from_right * BUTTON_HIT;
        let hit = Rect::from_min_size(
            pos2(left, middle_y - BUTTON_HIT / 2.0),
            vec2(BUTTON_HIT, BUTTON_HIT),
        );
        if hit.right() <= rect.left() {
            continue;
        }
        paint_caption_button(&mut child, look, hit, kind);
    }
}

fn paint_caption_button(ui: &mut Ui, look: &Look, hit: Rect, kind: CaptionKind) {
    let (id_name, label, is_close) = match kind {
        CaptionKind::Minimize => ("minimize", "Minimize window", false),
        CaptionKind::Maximize { is_maximized: true } => ("maximize", "Restore window", false),
        CaptionKind::Maximize {
            is_maximized: false,
        } => ("maximize", "Maximize window", false),
        CaptionKind::Close => ("close", "Close window", true),
    };
    let id = ui.make_persistent_id(("window_chrome_btn", id_name));
    let response = ui
        .interact(hit, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand)
        .on_hover_text(label);
    response.widget_info(|| WidgetInfo::labeled(Role::Button, ui.is_enabled(), label));

    let is_pressed = response.is_pointer_button_down_on();
    let (plain_ground, lit_ground) = if is_pressed {
        (look.inset, look.inset)
    } else {
        (Color32::TRANSPARENT, look.raised)
    };
    let ground = motion::hover(&response, plain_ground, lit_ground);
    let lit_glyph = if is_close { look.failed } else { look.fg };
    let glyph_color = if is_pressed {
        lit_glyph
    } else {
        motion::hover(&response, look.fg2, lit_glyph)
    };

    let pill = Rect::from_center_size(hit.center().round(), vec2(PILL_WIDTH, PILL_HEIGHT));
    ui.painter()
        .rect_filled(pill, CornerRadius::same(RADIUS), ground);
    if response.has_focus() {
        let stroke = Stroke::new(2.0, look.accent_line);
        ui.painter()
            .rect_stroke(pill.expand(2.0), RADIUS + 2, stroke, StrokeKind::Outside);
    }

    paint_caption_glyph(ui.painter(), pill.center(), kind, glyph_color);

    let pointer_click = response.clicked_by(egui::PointerButton::Primary);
    let allow_activation = if !response.clicked() {
        false
    } else if pointer_click {
        // Guard against egui's 5-point interaction radius letting a perimeter resize click
        // accidentally activate a caption button (especially Close near the right/top edge).
        ui.ctx().input(|input| {
            let max_or_full = is_maximized_or_fullscreen(input.viewport());
            let window_rect = input.viewport_rect();
            let pos = input
                .pointer
                .press_origin()
                .or(input.pointer.interact_pos());
            pos.is_some_and(|pos| {
                hit.contains(pos) && resize_direction(window_rect, pos, max_or_full).is_none()
            })
        })
    } else {
        true
    };

    if allow_activation {
        match kind {
            CaptionKind::Minimize => {
                ui.ctx().send_viewport_cmd(ViewportCommand::Minimized(true));
            }
            CaptionKind::Maximize { is_maximized } => {
                ui.ctx()
                    .send_viewport_cmd(ViewportCommand::Maximized(!is_maximized));
            }
            CaptionKind::Close => {
                ui.ctx().send_viewport_cmd(ViewportCommand::Close);
            }
        }
    }
}

fn paint_caption_glyph(painter: &Painter, center: Pos2, kind: CaptionKind, color: Color32) {
    let stroke = Stroke::new(GLYPH_STROKE, color);
    let snap = |value: f32| painter.round_to_pixel_center(value);
    let half = GLYPH_SIZE / 2.0;
    match kind {
        CaptionKind::Minimize => {
            let y = snap(center.y + 0.5);
            painter.line_segment(
                [
                    pos2(snap(center.x - half), y),
                    pos2(snap(center.x + half), y),
                ],
                stroke,
            );
        }
        CaptionKind::Maximize {
            is_maximized: false,
        } => {
            let rect = Rect::from_min_max(
                pos2(snap(center.x - half), snap(center.y - half)),
                pos2(snap(center.x + half), snap(center.y + half)),
            );
            painter.rect_stroke(rect, CornerRadius::same(1), stroke, StrokeKind::Inside);
        }
        CaptionKind::Maximize { is_maximized: true } => {
            let front = Rect::from_min_max(
                pos2(snap(center.x - half), snap(center.y - half + 2.0)),
                pos2(snap(center.x + half - 2.0), snap(center.y + half)),
            );
            painter.rect_stroke(front, CornerRadius::same(1), stroke, StrokeKind::Inside);
            // Back window top and right edges peeking out behind the front square.
            let back_left = snap(center.x - half + 2.0);
            let back_top = snap(center.y - half);
            let back_right = snap(center.x + half);
            let back_bottom = snap(center.y + half - 2.0);
            painter.line_segment(
                [pos2(back_left, back_top), pos2(back_right, back_top)],
                stroke,
            );
            painter.line_segment(
                [pos2(back_right, back_top), pos2(back_right, back_bottom)],
                stroke,
            );
        }
        CaptionKind::Close => {
            let left = snap(center.x - half);
            let right = snap(center.x + half);
            let top = snap(center.y - half);
            let bottom = snap(center.y + half);
            painter.line_segment([pos2(left, top), pos2(right, bottom)], stroke);
            painter.line_segment([pos2(right, top), pos2(left, bottom)], stroke);
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct DragGesture {
    last_press_time: f64,
    last_press_pos: Pos2,
}

fn drag_gesture_id() -> Id {
    Id::unique("window-chrome-drag-gesture")
}

/// Handles dragging and double-click maximize/restore across all draggable header rectangles for
/// the current frame. Call once per frame after interactive header controls are placed.
pub(crate) fn handle_drag_regions(ctx: &Context, rects: &[Rect], blocked: bool) {
    if !is_enabled(ctx) {
        return;
    }
    let focused = ctx.input(|input| input.focused);
    if blocked || !focused {
        ctx.data_mut(|data| data.remove_temp::<DragGesture>(drag_gesture_id()));
        return;
    }

    let (primary_pressed, press_origin, time, is_maximized, max_or_full, window_rect) =
        ctx.input(|input| {
            let viewport = input.viewport();
            (
                input.pointer.primary_pressed(),
                input
                    .pointer
                    .press_origin()
                    .or(input.pointer.interact_pos()),
                input.time,
                viewport.maximized.unwrap_or(false),
                is_maximized_or_fullscreen(viewport),
                input.viewport_rect(),
            )
        });
    if !primary_pressed {
        return;
    }
    let Some(pos) = press_origin else {
        ctx.data_mut(|data| data.remove_temp::<DragGesture>(drag_gesture_id()));
        return;
    };
    if resize_direction(window_rect, pos, max_or_full).is_some() {
        ctx.data_mut(|data| data.remove_temp::<DragGesture>(drag_gesture_id()));
        return;
    }
    let in_drag = rects
        .iter()
        .any(|rect| rect.is_positive() && rect.contains(pos));
    if !in_drag {
        ctx.data_mut(|data| data.remove_temp::<DragGesture>(drag_gesture_id()));
        return;
    }

    let (max_delay, max_dist) = ctx.options(|options| {
        (
            options.input_options.max_double_click_delay,
            options.input_options.max_click_dist,
        )
    });
    let previous: Option<DragGesture> = ctx.data(|data| data.get_temp(drag_gesture_id()));
    let is_double = previous.is_some_and(|prev| {
        let elapsed = time - prev.last_press_time;
        elapsed >= 0.0 && elapsed <= max_delay && prev.last_press_pos.distance(pos) <= max_dist
    });
    if is_double {
        ctx.data_mut(|data| data.remove_temp::<DragGesture>(drag_gesture_id()));
        ctx.send_viewport_cmd(ViewportCommand::Maximized(!is_maximized));
    } else {
        ctx.data_mut(|data| {
            data.insert_temp(
                drag_gesture_id(),
                DragGesture {
                    last_press_time: time,
                    last_press_pos: pos,
                },
            );
        });
        ctx.send_viewport_cmd(ViewportCommand::StartDrag);
    }
}

/// Minimal 52-point header for early-return screens (connection failure or demo samples) so a
/// frameless window stays movable, resizable and closable.
pub(crate) fn show_minimal_header(ui: &mut Ui, look: &Look, title: &str, blocked: bool) {
    if !is_enabled(ui.ctx()) {
        return;
    }
    let drag_rect = super::show_bar(
        ui,
        look,
        egui::Panel::top("window_chrome_minimal_header"),
        super::bars::TOP_HEIGHT,
        |ui| {
            let area = ui.max_rect();
            let split = caption_layout(area, true);
            let title_room = (split.app.width() - 28.0).max(1.0);
            let words = layout(ui.painter(), title, BRAND, look.fg, title_room, 1);
            let at = pos2(
                split.app.left() + 14.0,
                (split.app.center().y - words.size().y / 2.0).round(),
            );
            paint_text(ui.painter(), at, words);
            if let Some(caption) = split.caption {
                show_caption_buttons(ui, look, caption);
            }
            let edge = Rect::from_x_y_ranges(area.x_range(), area.bottom() - 1.0..=area.bottom());
            ui.painter().rect_filled(edge, 0.0, look.line);
            split.app
        },
    );
    handle_drag_regions(ui.ctx(), &[drag_rect], blocked);
}

/// Which resize edge or corner `pointer` sits on inside `window_rect`, if any.
///
/// Only activates along the thin [`EDGE_THICKNESS`] perimeter strip so interior controls such as
/// the Close button or scrollbars are never shadowed by a large corner square.
fn resize_direction(
    window_rect: Rect,
    pointer: Pos2,
    is_maximized_or_fullscreen: bool,
) -> Option<ResizeDirection> {
    if is_maximized_or_fullscreen || !window_rect.is_positive() || !window_rect.contains(pointer) {
        return None;
    }
    let left = pointer.x - window_rect.left();
    let right = window_rect.right() - pointer.x;
    let top = pointer.y - window_rect.top();
    let bottom = window_rect.bottom() - pointer.y;

    let on_edge = left <= EDGE_THICKNESS
        || right <= EDGE_THICKNESS
        || top <= EDGE_THICKNESS
        || bottom <= EDGE_THICKNESS;
    if !on_edge {
        return None;
    }

    let near_left = left <= CORNER_SIZE;
    let near_right = right <= CORNER_SIZE;
    let near_top = top <= CORNER_SIZE;
    let near_bottom = bottom <= CORNER_SIZE;

    match (near_left, near_right, near_top, near_bottom) {
        (true, _, true, _) => Some(ResizeDirection::NorthWest),
        (_, true, true, _) => Some(ResizeDirection::NorthEast),
        (true, _, _, true) => Some(ResizeDirection::SouthWest),
        (_, true, _, true) => Some(ResizeDirection::SouthEast),
        (true, _, _, _) if left <= EDGE_THICKNESS => Some(ResizeDirection::West),
        (_, true, _, _) if right <= EDGE_THICKNESS => Some(ResizeDirection::East),
        (_, _, true, _) if top <= EDGE_THICKNESS => Some(ResizeDirection::North),
        (_, _, _, true) if bottom <= EDGE_THICKNESS => Some(ResizeDirection::South),
        _ => None,
    }
}

fn resize_cursor(direction: ResizeDirection) -> CursorIcon {
    match direction {
        ResizeDirection::North | ResizeDirection::South => CursorIcon::ResizeVertical,
        ResizeDirection::East | ResizeDirection::West => CursorIcon::ResizeHorizontal,
        ResizeDirection::NorthWest | ResizeDirection::SouthEast => CursorIcon::ResizeNwSe,
        ResizeDirection::NorthEast | ResizeDirection::SouthWest => CursorIcon::ResizeNeSw,
    }
}

/// Paints the subtle 1-physical-pixel window frame border and handles eight-way edge resizing when
/// the window is restored.
pub(crate) fn show_window_edges(ctx: &Context, look: &Look, blocked: bool) {
    if !is_enabled(ctx) {
        return;
    }
    let (window_rect, is_max_or_full, hover_pos, primary_pressed, press_origin) =
        ctx.input(|input| {
            let max_or_full = is_maximized_or_fullscreen(input.viewport());
            (
                input.viewport_rect(),
                max_or_full,
                input.pointer.hover_pos(),
                input.pointer.primary_pressed(),
                input
                    .pointer
                    .press_origin()
                    .or(input.pointer.interact_pos()),
            )
        });
    if is_max_or_full || !window_rect.is_positive() {
        return;
    }

    let painter = ctx.layer_painter(LayerId::new(
        Order::Foreground,
        Id::unique("window_chrome_outer_border"),
    ));
    let line_width = 1.0 / ctx.pixels_per_point().max(1.0);
    painter.rect_stroke(
        window_rect,
        CornerRadius::ZERO,
        Stroke::new(line_width, look.line),
        StrokeKind::Inside,
    );

    if blocked || ctx.dragged_id().is_some() {
        return;
    }
    if let Some(direction) = hover_pos.and_then(|pos| resize_direction(window_rect, pos, false)) {
        ctx.set_cursor_icon(resize_cursor(direction));
    }
    if primary_pressed
        && let Some(direction) =
            press_origin.and_then(|pos| resize_direction(window_rect, pos, false))
    {
        ctx.send_viewport_cmd(ViewportCommand::BeginResize(direction));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::new_look::bars::TOP_HEIGHT as HEADER_HEIGHT;
    use crate::new_look::tests::{context, key};
    use eframe::egui::{Event, Key, Modifiers, PointerButton, RawInput, ViewportId, ViewportInfo};

    fn commands_of(output: &eframe::egui::FullOutput) -> Vec<ViewportCommand> {
        output
            .viewport_output
            .get(&ViewportId::ROOT)
            .map(|out| {
                out.commands
                    .iter()
                    .filter(|cmd| {
                        matches!(
                            cmd,
                            ViewportCommand::StartDrag
                                | ViewportCommand::BeginResize(_)
                                | ViewportCommand::Minimized(_)
                                | ViewportCommand::Maximized(_)
                                | ViewportCommand::Close
                        )
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    fn chrome_context() -> Context {
        let ctx = context(eframe::egui::Theme::Dark);
        set_enabled(&ctx, true);
        ctx
    }

    fn pointer_button(pos: Pos2, pressed: bool) -> Event {
        Event::PointerButton {
            pos,
            button: PointerButton::Primary,
            pressed,
            modifiers: Modifiers::NONE,
        }
    }

    fn run_chrome(ctx: &Context, events: Vec<Event>) -> Vec<ViewportCommand> {
        let window = Rect::from_min_size(Pos2::ZERO, vec2(1000.0, 700.0));
        let header = Rect::from_min_size(Pos2::ZERO, vec2(window.width(), HEADER_HEIGHT));
        let caption = caption_layout(header, true).caption.expect("caption strip");
        let mut input = RawInput {
            screen_rect: Some(window),
            events,
            ..Default::default()
        };
        input.viewports.insert(
            ViewportId::ROOT,
            ViewportInfo {
                maximized: Some(false),
                ..Default::default()
            },
        );
        let output = ctx.run_ui(input, |ui| {
            let look = Look::of(ui.ctx().theme());
            show_caption_buttons(ui, look, caption);
            show_window_edges(ui.ctx(), look, false);
        });
        let cmds = commands_of(&output);
        output.drop_without_applying_deltas();
        cmds
    }

    #[test]
    fn resize_direction_covers_all_eight_directions_and_keeps_close_button_clear() {
        let win = Rect::from_min_size(Pos2::ZERO, vec2(1000.0, 700.0));
        assert_eq!(
            resize_direction(win, pos2(2.0, 2.0), false),
            Some(ResizeDirection::NorthWest)
        );
        assert_eq!(
            resize_direction(win, pos2(998.0, 8.0), false),
            Some(ResizeDirection::NorthEast)
        );
        assert_eq!(
            resize_direction(win, pos2(990.0, 2.0), false),
            Some(ResizeDirection::NorthEast)
        );
        assert_eq!(
            resize_direction(win, pos2(2.0, 696.0), false),
            Some(ResizeDirection::SouthWest)
        );
        assert_eq!(
            resize_direction(win, pos2(998.0, 698.0), false),
            Some(ResizeDirection::SouthEast)
        );
        assert_eq!(
            resize_direction(win, pos2(500.0, 2.0), false),
            Some(ResizeDirection::North)
        );
        assert_eq!(
            resize_direction(win, pos2(500.0, 698.0), false),
            Some(ResizeDirection::South)
        );
        assert_eq!(
            resize_direction(win, pos2(2.0, 350.0), false),
            Some(ResizeDirection::West)
        );
        assert_eq!(
            resize_direction(win, pos2(998.0, 350.0), false),
            Some(ResizeDirection::East)
        );
        // Inside the Close button hit area (x = 956..996, y = 6..46) must NOT resize.
        assert_eq!(resize_direction(win, pos2(988.0, 10.0), false), None);
        assert_eq!(resize_direction(win, pos2(976.0, 26.0), false), None);
        // Maximized or fullscreen never resizes.
        assert_eq!(resize_direction(win, pos2(2.0, 2.0), true), None);
    }

    #[test]
    fn caption_layout_reserves_right_strip_and_handles_tiny_headers() {
        let header = Rect::from_min_size(Pos2::ZERO, vec2(800.0, 52.0));
        let off = caption_layout(header, false);
        assert_eq!(off.app, header);
        assert_eq!(off.caption, None);

        let on = caption_layout(header, true);
        assert_eq!(on.app.width(), 800.0 - CAPTION_WIDTH);
        assert_eq!(on.caption.expect("caption").width(), CAPTION_WIDTH);

        let tiny = Rect::from_min_size(Pos2::ZERO, vec2(80.0, 52.0));
        let split = caption_layout(tiny, true);
        assert_eq!(split.app.width(), 0.0);
        assert_eq!(split.caption.expect("caption").width(), 80.0);
    }

    #[test]
    fn caption_buttons_emit_minimize_maximize_restore_and_close() {
        let ctx = context(eframe::egui::Theme::Dark);
        set_enabled(&ctx, true);
        let rect = Rect::from_min_size(Pos2::ZERO, vec2(CAPTION_WIDTH, HEADER_HEIGHT));
        let run = |events: Vec<Event>, maximized: bool| {
            let mut input = RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(400.0, 200.0))),
                events,
                ..Default::default()
            };
            input.viewports.insert(
                ViewportId::ROOT,
                ViewportInfo {
                    maximized: Some(maximized),
                    ..Default::default()
                },
            );
            let output = ctx.run_ui(input, |ui| {
                let look = Look::of(ui.ctx().theme());
                show_caption_buttons(ui, look, rect);
            });
            let cmds = commands_of(&output);
            output.drop_without_applying_deltas();
            cmds
        };

        // Prime layout once.
        let _ = run(vec![], false);

        // Button centers: right edge = 132 - 6 = 126; buttons at [12..50], [50..88], [88..126].
        let minimize_center = pos2(31.0, 26.0);
        let maximize_center = pos2(69.0, 26.0);
        let close_center = pos2(107.0, 26.0);

        let press_and_release = |pos: Pos2, maximized: bool| {
            let _ = run(
                vec![
                    Event::PointerMoved(pos),
                    Event::PointerButton {
                        pos,
                        button: PointerButton::Primary,
                        pressed: true,
                        modifiers: Modifiers::NONE,
                    },
                ],
                maximized,
            );
            run(
                vec![Event::PointerButton {
                    pos,
                    button: PointerButton::Primary,
                    pressed: false,
                    modifiers: Modifiers::NONE,
                }],
                maximized,
            )
        };

        assert!(
            press_and_release(minimize_center, false).contains(&ViewportCommand::Minimized(true))
        );
        assert!(
            press_and_release(maximize_center, false).contains(&ViewportCommand::Maximized(true))
        );
        assert!(
            press_and_release(maximize_center, true).contains(&ViewportCommand::Maximized(false))
        );
        assert!(press_and_release(close_center, false).contains(&ViewportCommand::Close));
    }

    #[test]
    fn drag_region_starts_drag_and_double_click_toggles_maximize() {
        let ctx = context(eframe::egui::Theme::Dark);
        set_enabled(&ctx, true);
        let drag_rect = Rect::from_min_size(pos2(0.0, 0.0), vec2(500.0, HEADER_HEIGHT));
        let press = |time: f64, pos: Pos2, maximized: bool| {
            let mut input = RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, vec2(800.0, 600.0))),
                time: Some(time),
                focused: true,
                events: vec![
                    Event::PointerMoved(pos),
                    Event::PointerButton {
                        pos,
                        button: PointerButton::Primary,
                        pressed: true,
                        modifiers: Modifiers::NONE,
                    },
                ],
                ..Default::default()
            };
            input.viewports.insert(
                ViewportId::ROOT,
                ViewportInfo {
                    maximized: Some(maximized),
                    ..Default::default()
                },
            );
            let output = ctx.run_ui(input, |ui| {
                handle_drag_regions(ui.ctx(), &[drag_rect], false);
            });
            let cmds = commands_of(&output);
            output.drop_without_applying_deltas();
            cmds
        };

        let first = press(1.0, pos2(200.0, 26.0), false);
        assert_eq!(first, vec![ViewportCommand::StartDrag]);

        let second = press(1.15, pos2(201.0, 26.0), false);
        assert_eq!(second, vec![ViewportCommand::Maximized(true)]);

        // Third click shortly after must not double-toggle; it starts a new drag.
        let third = press(1.25, pos2(201.0, 26.0), true);
        assert_eq!(third, vec![ViewportCommand::StartDrag]);

        // Press on top resize edge (y = 2) must NOT start drag.
        let edge = press(2.0, pos2(200.0, 2.0), false);
        assert!(edge.is_empty());

        // Press outside drag rect must NOT start drag.
        let outside = press(3.0, pos2(600.0, 26.0), false);
        assert!(outside.is_empty());
    }

    #[test]
    fn caption_and_edge_chrome_keep_resize_edges_clear_and_close_by_keyboard() {
        let press_and_release = |pos: Pos2| -> Vec<ViewportCommand> {
            let ctx = chrome_context();
            let _ = run_chrome(&ctx, Vec::new());
            let mut cmds = run_chrome(
                &ctx,
                vec![Event::PointerMoved(pos), pointer_button(pos, true)],
            );
            cmds.extend(run_chrome(&ctx, vec![pointer_button(pos, false)]));
            cmds
        };

        // The East resize edge sits right beside Close; pressing it must resize, not close.
        let east = press_and_release(pos2(998.0, 26.0));
        assert!(
            east.contains(&ViewportCommand::BeginResize(ResizeDirection::East)),
            "{east:?}"
        );
        assert!(!east.contains(&ViewportCommand::Close), "{east:?}");

        // The NorthEast corner is above Close; pressing it must resize, not close.
        let northeast = press_and_release(pos2(990.0, 2.0));
        assert!(
            northeast.contains(&ViewportCommand::BeginResize(ResizeDirection::NorthEast)),
            "{northeast:?}"
        );
        assert!(
            !northeast.contains(&ViewportCommand::Close),
            "{northeast:?}"
        );

        // Tabbing to Close and pressing Enter or Space still closes the window.
        let ctx = chrome_context();
        let _ = run_chrome(&ctx, Vec::new());
        for _ in 0..3 {
            let cmds = run_chrome(&ctx, key(Key::Tab));
            assert!(cmds.is_empty(), "tabbing to Close: {cmds:?}");
        }
        for activation in [Key::Enter, Key::Space] {
            let cmds = run_chrome(&ctx, key(activation));
            assert!(
                cmds.contains(&ViewportCommand::Close),
                "{activation:?} did not activate Close: {cmds:?}"
            );
        }
    }
}
