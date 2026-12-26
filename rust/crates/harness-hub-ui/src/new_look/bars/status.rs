//! The status bar: what is on the canvas, and the two buttons at its right end.

use super::super::controls::Button;
use super::super::theme::{Look, MEDIUM, layout};
use super::super::{icon, paint_text};
use super::{Action, BUTTON_GAP, NARROW_BAR, paint_edge, side_of};
use crate::state::CanvasStats;
use eframe::egui::{Color32, Painter, Pos2, Rect, Role, Sense, Ui, Vec2, WidgetInfo, pos2, vec2};

const GAP: f32 = 16.0;
/// Below this width of the bar the states are only symbols with their number.
const STATE_WORDS_FROM: f32 = 480.0;
/// Below this width of the bar the number of cards is missing.
const CARDS_FROM: f32 = 400.0;
const SYMBOL: f32 = 15.0;
const SYMBOL_GAP: f32 = 5.0;

/// The status bar of the canvas.
pub struct StatusBar {
    pub stats: CanvasStats,
    pub is_following: bool,
}

impl StatusBar {
    pub fn show(&self, ui: &mut Ui, look: &Look) -> Option<Action> {
        let bar = ui.max_rect();
        paint_edge(ui, look, bar, false);
        let has_button_words = bar.width() >= NARROW_BAR;
        let inner = bar.shrink2(vec2(side_of(bar.width()), 0.0));
        let (action, buttons_left) = self.show_buttons(ui, look, inner, has_button_words);
        self.show_counts(ui, look, inner.with_max_x(buttons_left - GAP));
        action
    }

    /// `room` ends before the buttons, and so do the numbers of a canvas with thousands of cards.
    fn show_counts(&self, ui: &Ui, look: &Look, room: Rect) {
        let painter = &ui.painter().with_clip_rect(room);
        let middle = room.center().y;
        let width = ui.max_rect().width();
        let has_words = width >= STATE_WORDS_FROM;
        let stats = self.stats;
        let cards = if stats.total == 1 { "card" } else { "cards" };
        let mut spoken = format!("{} {cards}", stats.total);
        let mut left = room.left();
        if width >= CARDS_FROM {
            left += paint_word(painter, pos2(left, middle), &spoken, look.fg2) + GAP;
        }
        for (count, word, color, symbol) in [
            (stats.running, "working", look.working, icon::WORKING),
            (stats.done, "done", look.done, icon::DONE),
            (stats.failed, "failed", look.failed, icon::FAILED),
        ] {
            if count == 0 {
                continue;
            }
            let full = format!("{count} {word}");
            let center = pos2(left + SYMBOL / 2.0, middle).round();
            symbol.paint(painter, center, SYMBOL, color);
            left += SYMBOL + SYMBOL_GAP;
            let short = count.to_string();
            let text = if has_words { &full } else { &short };
            left += paint_word(painter, pos2(left, middle), text, color) + GAP;
            spoken = format!("{spoken}, {full}");
        }
        let counts =
            room.with_max_x((left - GAP).clamp(room.left(), room.right().max(room.left())));
        let mut response = ui.interact(counts, ui.scope_id().with("counts"), Sense::hover());
        if !has_words {
            response = response.on_hover_text(spoken.as_str());
        }
        response.widget_info(|| WidgetInfo::labeled(Role::Label, ui.is_enabled(), spoken.as_str()));
    }

    fn show_buttons(
        &self,
        ui: &mut Ui,
        look: &Look,
        inner: Rect,
        has_words: bool,
    ) -> (Option<Action>, f32) {
        let state = if self.is_following { "on" } else { "off" };
        let auto_fit = format!("Auto-fit {state}");
        let name = format!("Auto-fit the cards to the window, {state}");
        let word = |text| if has_words { text } else { "" };
        let auto_fit = Button::quiet(word(&auto_fit))
            .with_icon(icon::FIT)
            .named(&name)
            .changing("Auto-fit", "Auto-fit off")
            .small();
        let shortcuts = Button::quiet(word("Shortcuts"))
            .with_icon(icon::KEYBOARD)
            .named("Keyboard shortcuts")
            .small();
        let top_right =
            |right: f32, size: Vec2| pos2(right - size.x, inner.center().y - size.y / 2.0);
        let shortcuts_at = top_right(inner.right(), shortcuts.size(ui));
        let auto_fit_at = top_right(shortcuts_at.x - BUTTON_GAP, auto_fit.size(ui));
        // The Tab key visits them in this order.
        let auto_fit = auto_fit.show_at(ui, look, auto_fit_at);
        let shortcuts = shortcuts.show_at(ui, look, shortcuts_at);
        let action = if shortcuts.clicked() {
            Some(Action::Shortcuts)
        } else {
            auto_fit
                .clicked()
                .then_some(Action::AutoFit(!self.is_following))
        };
        (action, auto_fit_at.x)
    }
}

/// Returns its width.
fn paint_word(painter: &Painter, left_middle: Pos2, text: &str, color: Color32) -> f32 {
    let word = layout(painter, text, MEDIUM, color, f32::INFINITY, 1);
    let size = word.size();
    let at = left_middle - vec2(0.0, size.y / 2.0);
    paint_text(painter, at.round(), word);
    size.x
}
