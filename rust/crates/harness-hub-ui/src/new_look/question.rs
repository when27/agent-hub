//! The question before a restart that would end the programs in the terminal.

use super::controls::Button;
use super::page::show_text;
use super::shortcuts::dialog;
use super::theme::{Look, TEXT};
use crate::shell::app::{ShellApp, TERMINAL_QUESTION};
use eframe::egui::{Align, Context, Layout, vec2};

const WIDTH: f32 = 380.0;

pub fn show(ctx: &Context, look: &Look, app: &mut ShellApp) {
    let Some(is_new) = app.terminal_question() else {
        return;
    };
    let mut answer = None;
    let response = dialog(look, "new_look_question").show(ctx, |ui| {
        ui.set_width(WIDTH.min(ctx.content_rect().width() - 60.0));
        show_text(ui, TERMINAL_QUESTION, TEXT, look.fg);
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
        app.confirm_terminal_request(is_agreed);
        ctx.request_repaint();
    }
}
