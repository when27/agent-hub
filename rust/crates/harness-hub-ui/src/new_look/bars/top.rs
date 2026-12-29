//! The top bar: the page title, a note, the preset or its templates, and on the canvas what is shown, three buttons and
//! zoom.

use super::super::controls::{
    Button, HEIGHT, Row, SwitchKind, list, open_list, switch, switch_width,
};
use super::super::theme::{Icon, Look, PAGE_TITLE, SMALL, layout};
use super::super::{icon, paint_text};
use super::{Action, BUTTON_GAP, NARROW_BAR, paint_edge, side_of};
use crate::shell::app::OFFLINE_NOTE;
use eframe::egui::{
    Align, Layout, Response, Role, Sense, Ui, UiBuilder, Vec2, WidgetInfo, pos2, vec2,
};
use hub_protocol::{PresetId, ShowMode};

const GAP: f32 = 14.0;
const GAP_NARROW: f32 = 8.0;
const NOTE_ICON: f32 = 15.0;
const NOTE_GAP: f32 = 6.0;
const NOTE_MIN_ROOM: f32 = 16.0;
const NOTE_FULL_ROOM: f32 = 60.0;
const PRESET_LIST_WIDTH: f32 = 96.0;
const SHOW_LIST_WIDTH: f32 = 124.0;
const TEMPLATES_WIDTH: f32 = 348.0;
const LONGEST_ZOOM: &str = "400%";

const PRESET_CHOICES: [&str; 4] = ["None", "Low", "Medium", "High"];
const PRESETS: [Option<PresetId>; 4] = [
    None,
    Some(PresetId::Low),
    Some(PresetId::Medium),
    Some(PresetId::High),
];
const SHOW_CHOICES: [&str; 3] = ["Current task", "Running", "All"];
const SHOWS: [ShowMode; 3] = [ShowMode::Task, ShowMode::Active, ShowMode::All];
const BUTTONS: [(Icon, &str, Action); 3] = [
    (icon::CLEAR, "Clear finished", Action::ClearFinished),
    (icon::ARRANGE, "Arrange", Action::Arrange),
    (icon::FIT, "Fit", Action::Fit),
];

const WORDS_FROM: f32 = 1060.0;
const PRESET_SWITCH_FROM: f32 = 860.0;
const SWITCH_WINDOW_FROM: f32 = 960.0;
const SHOW_SWITCH_FROM: f32 = 720.0;
const TITLE_FROM: f32 = 620.0;
const ZOOM_FROM: f32 = 540.0;
const BUTTONS_FROM: f32 = 400.0;

/// Which pieces of the top bar have room in a bar `w` wide in a window `window_width` wide.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Shape {
    words: bool,
    /// The preset as a switch on the canvas.
    preset_switch: bool,
    /// The preset as a switch on the other pages, where only the preset fits.
    page_preset_switch: bool,
    show_switch: bool,
    title: bool,
    zoom: bool,
    buttons: bool,
}

fn fit(w: f32, window_width: f32) -> Shape {
    Shape {
        words: w >= WORDS_FROM,
        preset_switch: w >= PRESET_SWITCH_FROM && window_width >= SWITCH_WINDOW_FROM,
        page_preset_switch: window_width >= SWITCH_WINDOW_FROM,
        show_switch: w >= SHOW_SWITCH_FROM,
        title: w >= TITLE_FROM,
        zoom: w >= ZOOM_FROM,
        buttons: w >= BUTTONS_FROM,
    }
}

pub struct TopBar<'a> {
    pub title: &'a str,
    /// The canvas has controls of its own, the other pages only have the preset.
    pub is_canvas: bool,
    /// While the sidebar is folded or hidden; the full one has its own button.
    pub has_sidebar_button: bool,
    pub preset: Option<PresetId>,
    /// On the page with the teams, whose cards are its preset switch: the ready-made ones, and which one is in use.
    pub templates: Option<(&'a [Row<'a>], Option<usize>)>,
    pub show: ShowMode,
    pub zoom_percent: i32,
    /// Something that needs saying, such as a lost connection.
    pub note: Option<&'a str>,
    pub window_width: f32,
}

impl TopBar<'_> {
    pub fn show(&self, ui: &mut Ui, look: &Look) -> Option<Action> {
        let bar = ui.max_rect();
        let width = bar.width().max(0.0);
        paint_edge(ui, look, bar, true);
        let is_narrow = width < NARROW_BAR;
        let pad = side_of(width);
        let gap = if is_narrow { GAP_NARROW } else { GAP };
        let shape = fit(width, self.window_width);

        let preset_is_switch = if self.is_canvas {
            shape.preset_switch
        } else {
            shape.page_preset_switch
        };
        let templates_button = Button::plain("Templates").opening_list();
        let preset_w = if let Some((templates, _)) = self.templates {
            match templates {
                [] => 0.0,
                _ => templates_button.size(ui).x,
            }
        } else if preset_is_switch {
            switch_width(ui, &PRESET_CHOICES)
        } else {
            PRESET_LIST_WIDTH
        };
        let show_is_switch = shape.show_switch;
        let show_w = if show_is_switch {
            switch_width(ui, &SHOW_CHOICES)
        } else {
            SHOW_LIST_WIDTH
        };
        let shows_buttons = self.is_canvas && shape.buttons;
        let buttons_w = if shows_buttons {
            buttons_width(ui, shape.words)
        } else {
            0.0
        };
        let shows_zoom = self.is_canvas && shape.zoom;
        let zoom_w = if shows_zoom {
            2.0 * HEIGHT + reset_button(LONGEST_ZOOM).size(ui).x
        } else {
            0.0
        };

        let mut base_right_w = preset_w;
        if self.is_canvas {
            if base_right_w > 0.0 {
                base_right_w += gap;
            }
            base_right_w += show_w;
            if shows_buttons {
                base_right_w += gap + buttons_w;
            }
            if shows_zoom {
                base_right_w += gap + zoom_w;
            }
        }
        let refresh_gap = if base_right_w > 0.0 { gap } else { 0.0 };
        let note_reserve = if self.note.is_some() {
            gap + NOTE_FULL_ROOM
        } else {
            0.0
        };
        let shows_refresh = width - 2.0 * pad >= base_right_w + HEIGHT + refresh_gap + note_reserve;
        let right_w = if shows_refresh {
            HEIGHT + refresh_gap + base_right_w
        } else {
            base_right_w
        };
        let right_end = (bar.right() - pad).round();
        let right_start = (right_end - right_w).round();

        let mut action = None;
        let mut bar_ui = ui.new_child(
            UiBuilder::new()
                .id_salt("top_bar")
                .max_rect(bar)
                .layout(Layout::left_to_right(Align::Center)),
        );
        bar_ui.spacing_mut().item_spacing = Vec2::ZERO;
        bar_ui.shrink_clip_rect(bar);
        bar_ui.add_space(pad);

        // At the narrowest widths the sidebar button makes way for the preset and show controls.
        let sidebar_fits = bar.left() + pad + HEIGHT + gap <= right_start;
        if self.has_sidebar_button && sidebar_fits {
            let clicked = Button::icon(icon::SIDEBAR, "Show sidebar")
                .show(&mut bar_ui, look)
                .clicked();
            if clicked {
                action = Some(Action::ShowSidebar);
            }
            bar_ui.add_space(gap);
        }

        let title_shown = !self.is_canvas || shape.title;
        let mut has_title = false;
        if title_shown && !self.title.is_empty() {
            let cursor = bar_ui.cursor().min.x;
            let available = (right_start - gap - cursor).max(0.0);
            if available > 0.0 {
                let galley = layout(
                    bar_ui.painter(),
                    self.title,
                    PAGE_TITLE,
                    look.fg,
                    available,
                    1,
                );
                if galley.size().x > 0.0 {
                    let (rect, response) =
                        bar_ui.allocate_exact_size(galley.size(), Sense::hover());
                    paint_text(bar_ui.painter(), rect.min.round(), galley);
                    response.widget_info(|| {
                        WidgetInfo::labeled(Role::Heading, bar_ui.is_enabled(), self.title)
                    });
                    has_title = true;
                }
            }
        }
        if has_title {
            bar_ui.add_space(gap);
        }

        if let Some(note) = self.note.filter(|note| !note.is_empty()) {
            let cursor = bar_ui.cursor().min.x;
            let room = (right_start - gap - cursor).max(0.0);
            if room >= NOTE_MIN_ROOM {
                let is_warning = note == OFFLINE_NOTE;
                let (color, icon_size, text_left) = if is_warning {
                    (look.warn, NOTE_ICON, NOTE_ICON + NOTE_GAP)
                } else {
                    (look.fg2, 0.0, 0.0)
                };
                // In a narrow bar the sign alone has to do.
                let word = (!is_warning || room >= NOTE_FULL_ROOM).then(|| {
                    let text_w = (room - text_left).max(0.0);
                    layout(bar_ui.painter(), note, SMALL, color, text_w, 1)
                });
                let size = word.as_ref().map_or(vec2(icon_size, icon_size), |word| {
                    vec2(text_left + word.size().x, word.size().y.max(icon_size))
                });
                let (rect, response) = bar_ui.allocate_exact_size(size, Sense::hover());
                let center_y = rect.center().y.round();
                if is_warning {
                    let icon_center = pos2((rect.left() + NOTE_ICON / 2.0).round(), center_y);
                    icon::REFRESH.paint(bar_ui.painter(), icon_center, NOTE_ICON, color);
                }
                if let Some(word) = word {
                    let text_at = pos2(
                        (rect.left() + text_left).round(),
                        (center_y - word.size().y / 2.0).round(),
                    );
                    paint_text(bar_ui.painter(), text_at, word);
                }
                let response = response.on_hover_text(note);
                response
                    .widget_info(|| WidgetInfo::labeled(Role::Label, bar_ui.is_enabled(), note));
            }
        }

        let right_rect = eframe::egui::Rect::from_min_max(
            pos2(right_start, bar.top()),
            pos2(right_end, bar.bottom()),
        );
        let mut right_ui = bar_ui.new_child(
            UiBuilder::new()
                .id_salt("right")
                .max_rect(right_rect)
                .layout(Layout::left_to_right(Align::Center)),
        );
        right_ui.spacing_mut().item_spacing = Vec2::ZERO;
        right_ui.shrink_clip_rect(bar);

        if shows_refresh {
            if Button::icon(icon::REFRESH, "Refresh this page (R)")
                .show(&mut right_ui, look)
                .clicked()
            {
                action = Some(Action::Refresh);
            }
            if base_right_w > 0.0 {
                right_ui.add_space(gap);
            }
        }

        let preset_chosen = place_of(&PRESETS, &self.preset);
        let picked = if let Some((templates, in_use)) = self.templates {
            show_templates(&mut right_ui, look, templates_button, templates, in_use)
        } else if preset_is_switch {
            switch(
                &mut right_ui,
                look,
                "Preset",
                &PRESET_CHOICES,
                preset_chosen,
                SwitchKind::Main,
            )
            .map(|index| Action::Preset(PRESETS[index]))
        } else {
            list(
                &mut right_ui,
                look,
                "Preset",
                &PRESET_CHOICES,
                preset_chosen,
                PRESET_LIST_WIDTH,
            )
            .map(|index| Action::Preset(PRESETS[index]))
        };
        if let Some(picked) = picked {
            action = Some(picked);
        }

        if self.is_canvas {
            right_ui.add_space(gap);
            let show_chosen = place_of(&SHOWS, &self.show);
            let picked = if show_is_switch {
                switch(
                    &mut right_ui,
                    look,
                    "Which helpers to show",
                    &SHOW_CHOICES,
                    show_chosen,
                    SwitchKind::Normal,
                )
                .map(|index| Action::Show(SHOWS[index]))
            } else {
                list(
                    &mut right_ui,
                    look,
                    "Which helpers to show",
                    &SHOW_CHOICES,
                    show_chosen,
                    SHOW_LIST_WIDTH,
                )
                .map(|index| Action::Show(SHOWS[index]))
            };
            if let Some(picked) = picked {
                action = Some(picked);
            }
            if shows_buttons {
                right_ui.add_space(gap);
                if let Some(picked) = show_buttons(&mut right_ui, look, shape.words) {
                    action = Some(picked);
                }
            }
            if shows_zoom {
                right_ui.add_space(gap);
                if Button::icon(icon::MINUS, "Zoom out")
                    .show(&mut right_ui, look)
                    .clicked()
                {
                    action = Some(Action::ZoomOut);
                }
                if show_reset(&mut right_ui, look, self.zoom_percent).clicked() {
                    action = Some(Action::ResetZoom);
                }
                if Button::icon(icon::PLUS, "Zoom in")
                    .show(&mut right_ui, look)
                    .clicked()
                {
                    action = Some(Action::ZoomIn);
                }
            }
        }
        action
    }
}

fn show_templates(
    ui: &mut Ui,
    look: &Look,
    button: Button<'_>,
    templates: &[Row<'_>],
    in_use: Option<usize>,
) -> Option<Action> {
    if templates.is_empty() {
        return None;
    }
    let button = button
        .show(ui, look)
        .on_hover_text("Ready-made teams with their models");
    let window = ui.ctx().content_rect();
    let width = TEMPLATES_WIDTH.min(window.width() - 16.0).max(100.0);
    let height = (window.bottom() - button.rect.bottom() - 24.0).max(100.0);
    open_list(
        ui,
        look,
        &button,
        "Templates",
        templates,
        in_use,
        width,
        height,
    )
    .map(Action::Template)
}

fn place_of<T: PartialEq>(all: &[T], one: &T) -> usize {
    all.iter().position(|other| other == one).unwrap_or(0)
}

fn button(glyph: Icon, name: &str, has_word: bool) -> Button<'_> {
    if has_word {
        Button::quiet(name).with_icon(glyph)
    } else {
        Button::icon(glyph, name)
    }
}

fn buttons_width(ui: &Ui, words: bool) -> f32 {
    let widths = BUTTONS.map(|(glyph, name, _)| button(glyph, name, words).size(ui).x);
    widths.iter().sum::<f32>() + 2.0 * BUTTON_GAP
}

fn show_buttons(ui: &mut Ui, look: &Look, words: bool) -> Option<Action> {
    let mut action = None;
    for (index, (glyph, name, result)) in BUTTONS.into_iter().enumerate() {
        if index > 0 {
            ui.add_space(BUTTON_GAP);
        }
        if button(glyph, name, words).show(ui, look).clicked() {
            action = Some(result);
        }
    }
    action
}

/// It keeps its width and the keyboard while the zoom changes.
fn show_reset(ui: &mut Ui, look: &Look, zoom_percent: i32) -> Response {
    let name = format!("Reset zoom, now {zoom_percent}%");
    reset_button(&format!("{zoom_percent}%"))
        .named(&name)
        .show(ui, look)
}

fn reset_button(text: &str) -> Button<'_> {
    Button::quiet(text).changing("Reset zoom", LONGEST_ZOOM)
}
