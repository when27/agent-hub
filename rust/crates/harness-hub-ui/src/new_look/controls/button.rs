//! A button with an icon, a word or both.

use super::super::theme::{Icon, Look, MEDIUM, STRONG, layout};
use super::super::{icon, motion};
use super::{RADIUS, focus_ring};
use eframe::egui::{
    Color32, CursorIcon, Galley, Pos2, Rect, Response, Role, Sense, Stroke, StrokeKind, Ui, Vec2,
    WidgetInfo, pos2, vec2,
};
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Main,
    Plain,
    Quiet,
    Warning,
}

struct Measures {
    height: f32,
    side: f32,
    icon: f32,
    gap: f32,
}

const NORMAL: Measures = Measures {
    height: super::HEIGHT,
    side: 12.0,
    icon: 17.0,
    gap: 7.0,
};
const SMALL: Measures = Measures {
    height: 24.0,
    side: 8.0,
    icon: 16.0,
    gap: 6.0,
};

const ARROW_SIZE: f32 = 15.0;

pub struct Button<'a> {
    kind: Kind,
    text: &'a str,
    name: &'a str,
    icon: Option<Icon>,
    /// Behind the text, in a quieter colour.
    note: &'a str,
    measures: Measures,
    is_on_raised: bool,
    opens_list: bool,
    /// What it is called inside, and the longest text it must have room for.
    changing: Option<(&'a str, &'a str)>,
    width: Option<f32>,
}

impl<'a> Button<'a> {
    fn new(kind: Kind, text: &'a str) -> Self {
        Self {
            kind,
            text,
            name: text,
            icon: None,
            note: "",
            measures: NORMAL,
            is_on_raised: false,
            opens_list: false,
            changing: None,
            width: None,
        }
    }

    /// The one that matters most; at most one in view.
    pub fn main(text: &'a str) -> Self {
        Self::new(Kind::Main, text)
    }

    pub fn plain(text: &'a str) -> Self {
        Self::new(Kind::Plain, text)
    }

    pub fn quiet(text: &'a str) -> Self {
        Self::new(Kind::Quiet, text)
    }

    /// For the second click of something that can't be undone.
    pub fn warning(text: &'a str) -> Self {
        Self::new(Kind::Warning, text)
    }

    /// Quiet, and only an icon. The name is its tooltip.
    pub fn icon(icon: Icon, name: &'a str) -> Self {
        Self::quiet("").with_icon(icon).named(name)
    }

    pub fn with_icon(self, icon: Icon) -> Self {
        Self {
            icon: Some(icon),
            ..self
        }
    }

    /// A second word behind the text, such as how many it has.
    pub fn with_note(self, note: &'a str) -> Self {
        Self { note, ..self }
    }

    /// What screen readers say when the text alone is not enough, such as "Copy prompt".
    pub fn named(self, name: &'a str) -> Self {
        Self { name, ..self }
    }

    pub fn small(self) -> Self {
        Self {
            measures: SMALL,
            ..self
        }
    }

    /// It lies on a `raised` ground, where that colour would not show under the pointer.
    pub fn on_raised(self) -> Self {
        Self {
            is_on_raised: true,
            ..self
        }
    }

    /// With a small arrow behind its text, for the [`open_list`](super::open_list) below it.
    pub fn opening_list(self) -> Self {
        Self {
            opens_list: true,
            ..self
        }
    }

    /// Its text or name changes while it stays the same button: it keeps the keyboard under `id`, and its width
    /// is always that of the `longest` text.
    pub fn changing(self, id: &'a str, longest: &'a str) -> Self {
        Self {
            changing: Some((id, longest)),
            ..self
        }
    }

    /// The same with a width that follows its text.
    pub fn staying(self, id: &'a str) -> Self {
        let text = self.text;
        self.changing(id, text)
    }

    /// As wide as the controls above and below it.
    pub fn wide(self, width: f32) -> Self {
        Self {
            width: Some(width),
            ..self
        }
    }

    fn word(&self, ui: &Ui, text: &str) -> Arc<Galley> {
        let kind = match self.kind {
            Kind::Main => STRONG,
            Kind::Plain | Kind::Quiet | Kind::Warning => MEDIUM,
        };
        let color = Color32::PLACEHOLDER;
        layout(ui.painter(), text, kind, color, f32::INFINITY, 1)
    }

    pub fn size(&self, ui: &Ui) -> Vec2 {
        let measures = &self.measures;
        if self.text.is_empty() {
            return Vec2::splat(measures.height);
        }
        if let Some(width) = self.width {
            return vec2(width, measures.height);
        }
        let longest = self.changing.map_or(self.text, |(_, longest)| longest);
        let width = 2.0 * measures.side
            + self.icon_room()
            + self.word(ui, longest).size().x
            + self.note_room(ui)
            + self.arrow_room();
        vec2(width, measures.height)
    }

    fn icon_room(&self) -> f32 {
        self.icon
            .map_or(0.0, |_| self.measures.icon + self.measures.gap)
    }

    fn note_room(&self, ui: &Ui) -> f32 {
        if self.note.is_empty() {
            0.0
        } else {
            self.measures.gap + self.word(ui, self.note).size().x
        }
    }

    fn arrow_room(&self) -> f32 {
        if self.opens_list {
            self.measures.gap + ARROW_SIZE
        } else {
            0.0
        }
    }

    /// Takes its room from the layout.
    pub fn show(self, ui: &mut Ui, look: &Look) -> Response {
        let (_, rect) = ui.allocate_space(self.size(ui));
        self.show_at(ui, look, rect.min)
    }

    pub fn show_at(self, ui: &mut Ui, look: &Look, left_top: Pos2) -> Response {
        let rect = Rect::from_min_size(left_top, self.size(ui));
        let id = self.changing.map_or(self.name, |(id, _)| id);
        let id = ui.make_persistent_id(("button", id));
        let mut response = ui
            .interact(rect, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        if self.text.is_empty() {
            response = response.on_hover_text(self.name);
        }
        response.widget_info(|| WidgetInfo::labeled(Role::Button, ui.is_enabled(), self.name));

        let is_pressed = response.is_pointer_button_down_on();
        let (plain_ground, lit_ground) = match self.kind {
            Kind::Main if is_pressed => (look.accent, look.accent),
            Kind::Main => (look.accent, look.accent_hover),
            _ if is_pressed => (look.inset, look.inset),
            _ if self.is_on_raised => (Color32::TRANSPARENT, look.inset),
            _ => (Color32::TRANSPARENT, look.raised),
        };
        let ground = motion::hover(&response, plain_ground, lit_ground);
        let color = match self.kind {
            Kind::Main => look.on_accent,
            Kind::Quiet if !is_pressed => motion::hover(&response, look.fg2, look.fg),
            Kind::Plain | Kind::Quiet => look.fg,
            Kind::Warning => look.failed,
        };
        let border = match self.kind {
            Kind::Plain => Stroke::new(1.0, look.strong),
            Kind::Warning => Stroke::new(1.0, look.failed),
            Kind::Main | Kind::Quiet => Stroke::NONE,
        };
        ui.painter()
            .rect(rect, RADIUS, ground, border, StrokeKind::Inside);
        focus_ring(ui, look, &response);

        let middle = rect.center().round();
        let word = self.word(ui, self.text);
        let content = self.icon_room() + word.size().x + self.note_room(ui) + self.arrow_room();
        let left = rect.center().x - content / 2.0;
        if self.opens_list {
            let center = pos2(left + content - ARROW_SIZE / 2.0, middle.y);
            icon::CARET_DOWN.paint(ui.painter(), center.round(), ARROW_SIZE, color);
        }
        if let Some(icon) = self.icon {
            let center = match self.text {
                "" => middle,
                _ => pos2((left + self.measures.icon / 2.0).round(), middle.y),
            };
            icon.paint(ui.painter(), center, self.measures.icon, color);
        }
        let at = pos2(left + self.icon_room(), middle.y - word.size().y / 2.0);
        if !self.note.is_empty() {
            let note = self.word(ui, self.note);
            let at = at + vec2(word.size().x + self.measures.gap, 0.0);
            ui.painter().galley(at.round(), note, look.fg3);
        }
        ui.painter().galley(at.round(), word, color);
        response
    }
}
