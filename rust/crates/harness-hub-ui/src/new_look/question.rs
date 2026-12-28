//! The question before the window goes and takes unsaved texts or the programs in the terminal with it.

use super::controls::Button;
use super::page::show_text;
use super::shortcuts::dialog;
use super::theme::{Look, TEXT};
use crate::shell::app::ShellApp;
use eframe::egui::{Align, Context, Layout, vec2};

const WIDTH: f32 = 380.0;
const MARGINS: f32 = 60.0;

pub fn show(ctx: &Context, look: &Look, app: &mut ShellApp) {
    let window_width = ctx.content_rect().width();
    if window_width <= MARGINS {
        return; // still minimized: the question waits until the window is back
    }
    let Some((text, is_new)) = app.leaving_question() else {
        return;
    };
    let mut answer = None;
    let response = dialog(look, "new_look_question").show(ctx, |ui| {
        ui.set_width(WIDTH.min(window_width - MARGINS));
        for (index, paragraph) in text
            .split("\n\n")
            .map(str::trim)
            .filter(|paragraph| !paragraph.is_empty())
            .enumerate()
        {
            if index > 0 {
                ui.add_space(8.0);
            }
            show_text(ui, paragraph, TEXT, look.fg);
        }
        ui.add_space(14.0);
        ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
            ui.spacing_mut().item_spacing = vec2(8.0, 0.0);
            if Button::main("Continue").show(ui, look).clicked() {
                answer = Some(true);
            }
            let cancel = Button::plain("Cancel").show(ui, look);
            if is_new {
                cancel.request_focus();
            }
            if cancel.clicked() {
                answer = Some(false);
            }
        });
    });
    let answer = answer.or(response.should_close().then_some(false));
    if let Some(is_agreed) = answer {
        app.answer_leaving(ctx, is_agreed);
        ctx.request_repaint();
    }
}
