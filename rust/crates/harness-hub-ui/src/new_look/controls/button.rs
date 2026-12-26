//! A button with an icon, a word or both.

use super::super::theme::{Icon, Look, MEDIUM, STRONG, layout};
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

pub struct Button<'a> {
    kind: Kind,
    text: &'a str,
    name: &'a str,
    icon: Option<Icon>,
    measures: Measures,
    is_on_raised: bool,
}

impl<'a> Button<'a> {
    fn new(kind: Kind, text: &'a str) -> Self {
        Self {
            kind,
            text,
            name: text,
            icon: None,
            measures: NORMAL,
            is_on_raised: false,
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

    fn word(&self, ui: &Ui) -> Arc<Galley> {
        let kind = match self.kind {
            Kind::Main => STRONG,
            Kind::Plain | Kind::Quiet => MEDIUM,
        };
        let color = Color32::PLACEHOLDER;
        layout(ui.painter(), self.text, kind, color, f32::INFINITY, 1)
    }

    pub fn size(&self, ui: &Ui) -> Vec2 {
        let measures = &self.measures;
        if self.text.is_empty() {
            return Vec2::splat(measures.height);
        }
        let icon = self.icon.map_or(0.0, |_| measures.icon + measures.gap);
        let width = 2.0 * measures.side + icon + self.word(ui).size().x;
        vec2(width, measures.height)
    }

    /// Takes its room from the layout.
    pub fn show(self, ui: &mut Ui, look: &Look) -> Response {
        let (_, rect) = ui.allocate_space(self.size(ui));
        self.show_at(ui, look, rect.min)
    }

    pub fn show_at(self, ui: &mut Ui, look: &Look, left_top: Pos2) -> Response {
        let rect = Rect::from_min_size(left_top, self.size(ui));
        let id = ui.make_persistent_id(("button", self.name));
        let mut response = ui
            .interact(rect, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        if self.text.is_empty() {
            response = response.on_hover_text(self.name);
        }
        response.widget_info(|| WidgetInfo::labeled(Role::Button, ui.is_enabled(), self.name));

        let is_pressed = response.is_pointer_button_down_on();
        let is_lit = response.hovered() || is_pressed;
        let ground = match self.kind {
            Kind::Main if is_lit && !is_pressed => look.accent_hover,
            Kind::Main => look.accent,
            _ if !is_lit => Color32::TRANSPARENT,
            _ if is_pressed || self.is_on_raised => look.inset,
            _ => look.raised,
        };
        let color = match self.kind {
            Kind::Main => look.on_accent,
            Kind::Quiet if !is_lit => look.fg2,
            Kind::Plain | Kind::Quiet => look.fg,
        };
        let border = match self.kind {
            Kind::Plain => Stroke::new(1.0, look.strong),
            Kind::Main | Kind::Quiet => Stroke::NONE,
        };
        ui.painter()
            .rect(rect, RADIUS, ground, border, StrokeKind::Inside);
        focus_ring(ui, look, &response);

        let middle = rect.center().round();
        if let Some(icon) = self.icon {
            let from_left = self.measures.side + self.measures.icon / 2.0;
            let center = match self.text {
                "" => middle,
                _ => pos2((rect.left() + from_left).round(), middle.y),
            };
            icon.paint(ui.painter(), center, self.measures.icon, color);
        }
        let word = self.word(ui);
        let at = pos2(
            rect.right() - self.measures.side - word.size().x,
            middle.y - word.size().y / 2.0,
        );
        ui.painter().galley(at.round(), word, color);
        response
    }
}
