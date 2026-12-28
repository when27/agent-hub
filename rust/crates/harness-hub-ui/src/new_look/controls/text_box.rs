//! A field for many lines of text.

use super::super::theme::{CODE, Look, format};
use super::field_box;
use eframe::egui::text::LayoutJob;
use eframe::egui::{
    Frame, Margin, Rect, Response, ScrollArea, Shape, TextBuffer, TextEdit, Ui, UiBuilder, vec2,
};

const MARGIN: Margin = Margin::symmetric(14, 12);

/// The text scrolls inside `rect`. `key` says which text it is, so that each one keeps its own cursor and undo steps. A
/// fixed one can be read and copied, but not changed. The response is that of the text.
pub fn text_box(
    ui: &mut Ui,
    look: &Look,
    name: &str,
    key: &str,
    text: &mut String,
    is_fixed: bool,
    rect: Rect,
) -> Response {
    let ground = ui.painter().add(Shape::Noop);
    let mut inner = ui.new_child(UiBuilder::new().id_salt((name, key)).max_rect(rect));
    inner.shrink_clip_rect(rect.shrink(1.0));
    let mut layouter = |ui: &Ui, text: &dyn TextBuffer, width: f32| {
        let mut job = LayoutJob::single_section(text.as_str().to_owned(), format(CODE, look.fg));
        job.wrap.max_width = width;
        ui.painter().layout_job(job)
    };
    let response = ScrollArea::vertical()
        .auto_shrink(false)
        .show(&mut inner, |ui| {
            let mut fixed = text.as_str();
            let edit = if is_fixed {
                TextEdit::multiline(&mut fixed)
            } else {
                TextEdit::multiline(text)
            };
            let edit = edit
                .id_salt("text")
                .frame(Frame::new().inner_margin(MARGIN))
                .desired_width(rect.width())
                .min_size(vec2(rect.width(), rect.height()))
                .layouter(&mut layouter);
            ui.add(edit)
        })
        .inner;
    let shape = field_box(ui, look, rect, &response, false);
    ui.painter().set(ground, shape);
    response.accessible_name(name)
}
