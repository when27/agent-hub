//! A field for one line of text.

use super::super::theme::{Look, SMALL, TEXT, layout};
use super::super::{icon, paint_text};
use super::{Button, HEIGHT, field_box};
use eframe::egui::{
    Align, Align2, Frame, Layout, Margin, Rect, Response, RichText, Shape, TextEdit, Ui, UiBuilder,
    vec2,
};

const SIDE: f32 = 10.0;
const SEARCH_ICON: f32 = 16.0;
const SEARCH_GAP: f32 = 7.0;
/// Between the button that clears a search and the right edge.
const CLEAR_EDGE: f32 = 3.0;
const ABOVE_ERROR: f32 = 4.0;
const ERROR_ICON: f32 = 14.0;
const ERROR_GAP: f32 = 5.0;

pub struct Field<'a> {
    name: &'a str,
    text: &'a mut String,
    is_search: bool,
    hint: &'a str,
    width: Option<f32>,
    error: Option<&'a str>,
    is_fixed: bool,
}

impl<'a> Field<'a> {
    pub fn new(name: &'a str, text: &'a mut String) -> Self {
        Self {
            name,
            text,
            is_search: false,
            hint: "",
            width: None,
            error: None,
            is_fixed: false,
        }
    }

    /// With the search icon and a button that clears it.
    pub fn search(name: &'a str, text: &'a mut String) -> Self {
        Self {
            is_search: true,
            ..Self::new(name, text)
        }
    }

    pub fn hint(self, hint: &'a str) -> Self {
        Self { hint, ..self }
    }

    /// Without it the field takes all the width there is.
    pub fn width(self, width: f32) -> Self {
        Self {
            width: Some(width),
            ..self
        }
    }

    /// A sentence below the field that says what is wrong with the text.
    pub fn error(self, error: Option<&'a str>) -> Self {
        Self { error, ..self }
    }

    /// A fixed text can be read and copied, but not changed.
    pub fn fixed(self, is_fixed: bool) -> Self {
        Self { is_fixed, ..self }
    }

    /// The response is that of the text: `changed`, `lost_focus` and so on.
    pub fn show(self, ui: &mut Ui, look: &Look) -> Response {
        let width = self.width.unwrap_or(ui.available_width()).max(0.0);
        let error = self.error.map(|error| {
            let width = width - ERROR_ICON - ERROR_GAP;
            layout(ui.painter(), error, SMALL, look.failed, width, usize::MAX)
        });
        let below = error
            .as_ref()
            .map_or(0.0, |error| ABOVE_ERROR + error.size().y);
        let (_, whole) = ui.allocate_space(vec2(width, HEIGHT + below));
        let rect = Rect::from_min_size(whole.min, vec2(width, HEIGHT));

        let ground = ui.painter().add(Shape::Noop);
        let area = UiBuilder::new()
            .id_salt(("field", self.name))
            .max_rect(rect)
            .layout(Layout::top_down(Align::LEFT));
        let mut inner = ui.new_child(area);
        inner.shrink_clip_rect(rect);
        let clear = Button::icon(icon::CLOSE, "Clear search").small();
        let clear_size = clear.size(ui);
        let mut margin = Margin::symmetric(SIDE as i8, 0);
        if self.is_search {
            margin.left += (SEARCH_ICON + SEARCH_GAP) as i8;
            margin.right = (CLEAR_EDGE + clear_size.x) as i8;
        }
        let font = TEXT.face.at(TEXT.size);
        let mut fixed = self.text.as_str();
        let edit = if self.is_fixed {
            TextEdit::singleline(&mut fixed)
        } else {
            TextEdit::singleline(self.text)
        };
        let edit = edit
            .id_salt("text")
            .frame(Frame::new().inner_margin(margin))
            .desired_width(width)
            .min_size(rect.size())
            .align(Align2::LEFT_CENTER)
            .hint_text(RichText::new(self.hint).font(font.clone()))
            .font(font);
        let mut response = inner.add(edit);

        if self.is_search {
            let center = rect.left_center() + vec2(SIDE + SEARCH_ICON / 2.0, 0.0);
            icon::SEARCH.paint(ui.painter(), center.round(), SEARCH_ICON, look.fg3);
        }
        if self.is_search && !self.text.is_empty() {
            let from_right = vec2(CLEAR_EDGE + clear_size.x, clear_size.y / 2.0);
            let at = rect.right_center() - from_right;
            if clear.show_at(&mut inner, look, at).clicked() {
                self.text.clear();
                response.mark_changed();
                response.request_focus();
            }
        }
        let is_wrong = error.is_some();
        let shape = field_box(ui, look, rect, &response, is_wrong);
        ui.painter().set(ground, shape);
        if let Some(error) = error {
            let at = rect.left_bottom() + vec2(0.0, ABOVE_ERROR);
            let center = at + vec2(ERROR_ICON, SMALL.line) / 2.0;
            icon::FAILED.paint(ui.painter(), center.round(), ERROR_ICON, look.failed);
            let at = at + vec2(ERROR_ICON + ERROR_GAP, 0.0);
            paint_text(ui.painter(), at.round(), error);
        }
        match self.error {
            Some(error) => response.accessible_name(format!("{}. {error}", self.name)),
            None => response.accessible_name(self.name),
        }
    }
}
