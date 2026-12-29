//! The details panel: everything about the selected card or AI program. `model.rs` says what stands there, and the browser
//! has the same panel in `page/new-look/panel.js`.

pub mod model;
mod steps;
#[cfg(test)]
mod tests;

use super::badge::{Corners, crew_badge, role_badge, state_tag};
use super::controls::{Button, focus_ring};
use super::theme::{
    HEADING, Icon, Look, MEDIUM, PANEL_TITLE, SMALL, STRONG, TEXT, TextKind, format, layout,
};
use super::{icon, motion, paint_text};
use crate::state::Call;
use eframe::egui::text::{LayoutJob, TextWrapping};
use eframe::egui::{
    Align, Color32, CornerRadius, CursorIcon, Galley, Id, Label, Layout, Margin, Painter, Pos2,
    Rect, Response, Role, ScrollArea, Sense, Stroke, Ui, UiBuilder, Vec2, WidgetInfo, pos2, vec2,
};
use model::{Content, Fact, Kind, Link, Links};
use std::sync::Arc;

const EDGE_WIDTH: f32 = 1.0;
const HEAD_HEIGHT: f32 = 52.0;
const HEAD_BAR_HEIGHT: f32 = 3.0;
const HEAD_TEXT_X: f32 = 62.0;
const ROLE_Y: f32 = 9.0;
const LINE_Y: f32 = 26.0;
const BADGE_SIZE: f32 = 52.0;
const PROGRAM_ICON: f32 = 24.0;
const HEAD_RIGHT: f32 = 10.0;
const HEAD_GAP: f32 = 12.0;
const BUTTON_GAP: f32 = 2.0;
/// From the top of the head to the middle of its buttons, which leave the second line of text all the width.
const BUTTONS_Y: f32 = 17.0;
/// In a narrower panel, the buttons to other cards get a row below the head.
const BUTTONS_BELOW: f32 = 364.0;
const BUTTON_ROW_HEIGHT: f32 = 30.0;
const SIDE: f32 = 16.0;
const TITLE_TOP: f32 = 14.0;
const TITLE_ROWS: usize = 3;
/// In a lower window, the title gets one line.
const LOW_WINDOW: f32 = 460.0;
const BELOW_TITLE: f32 = 10.0;
const BOTTOM: f32 = 20.0;
const FACTS_GAP: f32 = 16.0;
const FACTS_ROW_GAP: f32 = 9.0;
const SECTION_GAP: f32 = 18.0;
const HEADING_GAP: f32 = 10.0;
const COUNT_GAP: f32 = 6.0;
/// The room beside the word of a small button.
const COPY_SIDE: f32 = 8.0;
const BOX_GAP: f32 = 4.0;
const RADIUS: u8 = 6;
const BOX_PAD: Vec2 = vec2(11.0, 9.0);
const ERROR_EDGE: f32 = 3.0;
/// How far a row's ground reaches beyond its text.
const ROW_INSET: f32 = 8.0;
const LINK_HEIGHT: f32 = 48.0;
const LINK_BADGE: f32 = 22.0;
const LINK_GAP: f32 = 11.0;
/// Closer to the end than this, the newest step counts as in view.
const NEAR_END: f32 = 40.0;
const JUMP_MARGIN: f32 = 12.0;

/// What the user asked for.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Close,
    /// Shows the details of this card or program instead.
    Open(String),
    /// Brings the card into the middle of the canvas.
    Locate,
    /// Gives a moved card its own place back.
    PutBack,
    /// Everything about the card as Markdown.
    CopyAll,
    Copy(String),
}

/// What the panel shows in this frame.
pub struct Facts<'a> {
    pub id: &'a str,
    pub content: &'a Content,
    /// Only for a helper.
    pub call: Option<&'a Call>,
    /// Whether the user moved the card.
    pub is_moved: bool,
    /// The brand icon of the model or agent of the card, when any is known.
    pub provider: Option<super::provider_icons::Provider>,
}

/// What the user did in the panel, until it shows something else.
#[derive(Default)]
pub struct Panel {
    /// What it showed in the last frame.
    shown: Option<String>,
    /// Counts what was shown, so that each time starts with its own place in the scroll area.
    generation: u64,
    steps: steps::View,
    /// Whether it stays at the newest step while more come in.
    follows: bool,
    /// Whether the end is out of view, so that a button leads there.
    is_far_from_end: bool,
    wants_end: bool,
    /// The button to another card that the keyboard just pressed. It may be off or gone for the new card.
    pressed: Option<Id>,
}

impl Panel {
    /// Nothing is shown any more, so even the same card starts afresh next time.
    pub fn close(&mut self) {
        self.shown = None;
        self.steps = steps::View::default();
    }

    /// Escape ends a search first. Returns whether there was one.
    pub fn end_search(&mut self) -> bool {
        self.steps.end_search()
    }

    fn begin(&mut self, facts: &Facts<'_>) {
        let is_running = facts.call.is_some_and(|call| call.end.is_none());
        if self.shown.as_deref() != Some(facts.id) {
            *self = Self {
                shown: Some(facts.id.to_owned()),
                generation: self.generation.wrapping_add(1),
                pressed: self.pressed,
                ..Self::default()
            };
        }
        self.follows |= is_running;
    }

    pub fn show(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> Option<Action> {
        self.begin(facts);
        ui.spacing_mut().item_spacing = Vec2::ZERO;
        let area = ui.max_rect();
        let mut action = self.show_head(ui, look, facts);
        action = show_title(ui, look, facts).or(action);
        let rest = ui.available_rect_before_wrap();
        action = self.show_rest(ui, look, facts).or(action);
        if self.show_jump(ui, look, facts, rest) {
            self.wants_end = true;
            ui.ctx().request_repaint();
        }
        let edge = Rect::from_min_size(area.min, vec2(EDGE_WIDTH, area.height().max(0.0)));
        ui.painter()
            .rect_filled(edge, CornerRadius::ZERO, look.line);
        action
    }

    fn show_head(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> Option<Action> {
        let content = facts.content;
        let width = ui.available_width().max(0.0);
        let is_helper = content.kind == Kind::Helper;
        let is_below = is_helper && width < BUTTONS_BELOW;
        let height = HEAD_HEIGHT + if is_below { BUTTON_ROW_HEIGHT } else { 0.0 };
        let (_, whole) = ui.allocate_space(vec2(width, height));
        let head = Rect::from_min_size(whole.min, vec2(width, HEAD_HEIGHT));
        let painter = ui.painter().with_clip_rect(whole);
        painter.rect_filled(whole, CornerRadius::ZERO, look.raised);
        let bar = Rect::from_min_size(head.min, vec2(width, HEAD_BAR_HEIGHT));
        painter.rect_filled(bar, CornerRadius::ZERO, look.accent_line);
        let badge = Rect::from_min_size(head.min, Vec2::splat(BADGE_SIZE));
        match content.role {
            Some(role) => role_badge(&painter, badge, Corners::TopLeft(0.0), look, role),
            None => icon::WINDOW.paint(&painter, badge.center(), PROGRAM_ICON, look.fg2),
        }

        let mut buttons = Buttons {
            look,
            right: head.right() - HEAD_RIGHT,
            middle: head.top() + BUTTONS_Y,
            clicked: None,
            pressed: None,
            shown: Vec::new(),
        };
        let close = buttons.show(
            ui,
            icon::CLOSE,
            "Close the details (Esc)",
            Some(Action::Close),
        );
        let mut text_right = buttons.right;
        if is_below {
            buttons.right = whole.right() - HEAD_RIGHT;
            buttons.middle = head.bottom() + BUTTON_ROW_HEIGHT / 2.0 - 3.0;
        }
        if is_helper {
            let near = &content.neighbours;
            for (icon, name, id) in [
                (icon::CARET_RIGHT, "Next card (])", &near.next),
                (icon::CARET_LEFT, "Previous card ([)", &near.previous),
                (icon::PARENT, "Open the card above", &near.above),
            ] {
                buttons.show(ui, icon, name, id.clone().map(Action::Open));
            }
        }
        if !is_below {
            text_right = buttons.right;
        }
        if self.pressed.is_some_and(|id| !buttons.shown.contains(&id)) {
            close.request_focus();
        }
        self.pressed = buttons.pressed;
        let clicked = buttons.clicked;

        let text = head.left_top() + vec2(HEAD_TEXT_X, ROLE_Y);
        let right = text_right - HEAD_GAP + BUTTON_GAP;
        let state_at = pos2(right, text.y);
        let state_left = state_tag(
            &painter,
            state_at,
            look,
            content.status,
            &content.word,
            STRONG,
        );
        let role_width = state_left - HEADING_GAP - text.x;
        let role = layout(&painter, content.role_label, STRONG, look.fg, role_width, 1);
        paint_text(&painter, text, role);
        let line_y = head.top() + LINE_Y;
        let mut line_x = text.x;
        let mut line_width = head.right() - SIDE - text.x;
        if let Some(provider) = facts.provider {
            let icon_size = 14.0;
            let icon_rect = Rect::from_min_size(
                pos2(line_x, line_y + (SMALL.line - icon_size) / 2.0),
                Vec2::splat(icon_size),
            );
            super::provider_icons::paint_provider_icon(
                &painter,
                icon_rect,
                provider,
                look.raised,
                look.fg,
            );
            line_x += icon_size + 5.0;
            line_width -= icon_size + 5.0;
        }
        let line = layout(
            &painter,
            &content.line,
            SMALL,
            look.fg3,
            line_width.max(1.0),
            1,
        );
        let is_cut = line.elided;
        paint_text(&painter, pos2(line_x, line_y), line);

        let place = Rect::from_min_max(
            pos2(line_x, line_y),
            pos2(head.right() - SIDE, head.bottom()),
        );
        let spoken = super::badge::joined(&[content.role_label, &content.word, &content.line]);
        let response = ui.interact(place, ui.make_persistent_id("about"), Sense::hover());
        response.widget_info(|| WidgetInfo::labeled(Role::Label, true, &spoken));
        if is_cut {
            response.on_hover_text(&content.line);
        }
        clicked
    }

    /// Everything below the title, which scrolls.
    fn show_rest(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> Option<Action> {
        let wants_end = std::mem::take(&mut self.wants_end);
        // What the user just opened must not slide away, although the text got longer.
        let has_toggled = self.steps.take_toggled();
        let output = ScrollArea::vertical()
            .auto_shrink(false)
            .id_salt(("new_look_details_scroll", self.generation))
            .stick_to_bottom(self.follows && !has_toggled)
            .content_margin(Margin {
                left: SIDE as i8,
                right: SIDE as i8,
                top: BELOW_TITLE as i8,
                bottom: BOTTOM as i8,
            })
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                let action = self.show_parts(ui, look, facts);
                if wants_end {
                    let still = eframe::egui::style::ScrollAnimation::none();
                    ui.scroll_to_cursor_animation(Some(Align::BOTTOM), still);
                }
                action
            });
        let most = (output.content_size.y - output.inner_rect.height()).max(0.0);
        self.is_far_from_end = most - output.state.clamped_offset().y > NEAR_END;
        output.inner
    }

    fn show_parts(&mut self, ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> Option<Action> {
        let content = facts.content;
        let width = ui.available_width().max(0.0);
        let mut action = show_facts(ui, look, width, &content.facts);
        if let Some(text) = &content.text {
            let copy = match content.kind {
                Kind::Chat | Kind::Helper => Some("Copy the prompt"),
                Kind::Program => None,
            };
            action = text_section(ui, look, text.title, copy, &text.text, look.fg).or(action);
        }
        if let Some(call) = facts.call {
            action = self.steps.show(ui, look, call).or(action);
        }
        if let Some(links) = &content.links {
            action = show_links(ui, look, width, links).or(action);
        }
        for (title, copy, text, color) in [
            ("Answer", "Copy the answer", &content.answer, look.fg),
            ("Error", "Copy the error", &content.error, look.failed),
        ] {
            if !text.is_empty() {
                action = text_section(ui, look, title, Some(copy), text, color).or(action);
            }
        }
        action
    }

    /// A button over the end of the panel that leads to the newest step. Returns whether it was pressed.
    fn show_jump(&self, ui: &mut Ui, look: &Look, facts: &Facts<'_>, rest: Rect) -> bool {
        if !self.is_far_from_end || facts.content.kind != Kind::Helper {
            return false;
        }
        let button = Button::plain("Jump to the latest").with_icon(icon::LATEST);
        let size = button.size(ui);
        let at = rest.right_bottom() - size - vec2(SIDE, JUMP_MARGIN);
        let place = Rect::from_min_size(at.round(), size);
        ui.painter()
            .rect_filled(place, CornerRadius::same(RADIUS), look.raised);
        button.on_raised().show_at(ui, look, place.min).clicked()
    }
}

/// The small buttons of the head, from right to left.
struct Buttons<'a> {
    look: &'a Look,
    /// Where the next one ends.
    right: f32,
    middle: f32,
    clicked: Option<Action>,
    /// The one that was clicked, if it had the keyboard.
    pressed: Option<Id>,
    /// Those that can be used.
    shown: Vec<Id>,
}

impl Buttons<'_> {
    /// Without an action it stays in its place but is off.
    fn show(&mut self, ui: &mut Ui, icon: Icon, name: &str, action: Option<Action>) -> Response {
        let button = Button::icon(icon, name).small().on_raised();
        let size = button.size(ui);
        let at = pos2(self.right - size.x, self.middle - size.y / 2.0).round();
        self.right -= size.x + BUTTON_GAP;
        let mut place = UiBuilder::new().max_rect(Rect::from_min_size(at, size));
        if action.is_none() {
            place = place.disabled();
        }
        let mut place = ui.new_child(place.id_salt(name));
        let response = button.show_at(&mut place, self.look, at);
        if action.is_some() {
            self.shown.push(response.id);
            if response.clicked() {
                self.pressed = response.has_focus().then_some(response.id);
                self.clicked = action;
            }
        }
        response
    }
}

fn show_title(ui: &mut Ui, look: &Look, facts: &Facts<'_>) -> Option<Action> {
    let content = facts.content;
    let mut action = None;
    let whole = ui.available_rect_before_wrap();
    let mut right = whole.right() - HEAD_RIGHT;
    let top = whole.top() + TITLE_TOP;
    if content.kind != Kind::Program {
        let mut show = |icon, name: &str, asks| {
            let button = Button::icon(icon, name).small();
            let size = button.size(ui);
            let at = pos2(right - size.x, top - 1.0).round();
            right -= size.x + BUTTON_GAP;
            if button.show_at(ui, look, at).clicked() {
                action = Some(asks);
            }
        };
        let name = "Copy these details as Markdown";
        show(icon::COPY, name, Action::CopyAll);
        let name = "Show this card in the middle";
        show(icon::LOCATE, name, Action::Locate);
        if facts.is_moved {
            let name = "Put this card back where it belongs";
            show(icon::RESET, name, Action::PutBack);
        }
    }
    let is_low = ui.ctx().content_rect().height() < LOW_WINDOW;
    let rows = if is_low { 1 } else { TITLE_ROWS };
    let left = whole.left() + SIDE;
    let width = right - HEADING_GAP - left;
    let title = layout(
        ui.painter(),
        &content.title,
        PANEL_TITLE,
        look.fg,
        width,
        rows,
    );
    let is_cut = title.elided;
    let place = Rect::from_min_size(pos2(left, top), title.size());
    ui.allocate_space(vec2(whole.width(), TITLE_TOP + title.size().y));
    let response = ui.interact(place, ui.make_persistent_id("title"), Sense::hover());
    response.widget_info(|| WidgetInfo::labeled(Role::Heading, true, &content.title));
    if is_cut {
        response.on_hover_text(&content.title);
    }
    paint_text(ui.painter(), place.min.round(), title);
    action
}

fn show_facts(ui: &mut Ui, look: &Look, width: f32, facts: &[Fact]) -> Option<Action> {
    let mut action = None;
    let column_width = ((width - FACTS_GAP) / 2.0).max(0.0);
    for (row_index, pair) in facts.chunks(2).enumerate() {
        if row_index > 0 {
            ui.add_space(FACTS_ROW_GAP);
        }
        let (_, row) = ui.allocate_space(vec2(width, SMALL.line + MEDIUM.line));
        for (column, fact) in pair.iter().enumerate() {
            let left = row.left() + column as f32 * (column_width + FACTS_GAP);
            let place = Rect::from_min_size(pos2(left, row.top()), vec2(column_width, 0.0));
            if show_fact(ui, look, place, fact, (row_index, column)) {
                action = fact.opens.clone().map(Action::Open);
            }
        }
    }
    action
}

/// Returns whether a fact that leads somewhere was clicked. `place` is where it starts and how wide it may be.
fn show_fact(ui: &mut Ui, look: &Look, place: Rect, fact: &Fact, key: (usize, usize)) -> bool {
    let width = place.width();
    let label = layout(ui.painter(), fact.label, SMALL, look.fg3, width, 1);
    let value = layout(ui.painter(), &fact.value, MEDIUM, look.fg, width, 1);
    let at = pos2(place.left(), place.top() + SMALL.line);
    let words = Rect::from_min_size(at, vec2(value.size().x, MEDIUM.line));
    let is_link = fact.opens.is_some();
    let sense = if is_link {
        Sense::click()
    } else {
        Sense::hover()
    };
    let id = ui.make_persistent_id(("fact", key));
    let mut response = ui.interact(words, id, sense);
    let spoken = format!("{}: {}", fact.label, fact.value);
    let role = if is_link { Role::Link } else { Role::Label };
    response.widget_info(|| WidgetInfo::labeled(role, true, &spoken));
    if is_link {
        response = response.on_hover_cursor(CursorIcon::PointingHand);
        let color = motion::hover(&response, look.strong, look.fg);
        let y = words.bottom().round() - 1.5;
        ui.painter()
            .hline(words.x_range(), y, Stroke::new(1.0, color));
        focus_ring(ui, look, &response);
    }
    paint_text(ui.painter(), place.min.round(), label);
    paint_text(ui.painter(), at.round(), value);
    let about = if fact.hint.is_empty() {
        &fact.value
    } else {
        &fact.hint
    };
    response.on_hover_text(about).clicked()
}

/// A title, its text in a box and, with the name `copy`, a button that copies it.
fn text_section(
    ui: &mut Ui,
    look: &Look,
    title: &str,
    copy: Option<&str>,
    text: &str,
    color: Color32,
) -> Option<Action> {
    ui.add_space(SECTION_GAP);
    let is_copied = show_heading(ui, look, title, "", copy);
    ui.add_space(BOX_GAP);
    text_box(ui, look, text, color);
    is_copied.then(|| Action::Copy(text.to_owned()))
}

/// The title of a part, with a number behind it where there is one. Returns whether its Copy button was pressed.
fn show_heading(ui: &mut Ui, look: &Look, title: &str, count: &str, copy: Option<&str>) -> bool {
    let copy = copy.map(|name| {
        let button = Button::quiet("Copy").with_icon(icon::COPY);
        button.small().named(name)
    });
    let clicked = show_heading_with(ui, look, title, count, copy.into_iter().collect());
    clicked.is_some()
}

/// The same with small `buttons`, from right to left. Returns which one was pressed.
fn show_heading_with(
    ui: &mut Ui,
    look: &Look,
    title: &str,
    count: &str,
    buttons: Vec<Button<'_>>,
) -> Option<usize> {
    let width = ui.available_width();
    let (_, row) = ui.allocate_space(vec2(width, HEADING.line));
    let mut clicked = None;
    // The word of the last one ends where the text below does.
    let mut right = row.right() + COPY_SIDE;
    for (index, button) in buttons.into_iter().enumerate() {
        let size = button.size(ui);
        right -= size.x;
        let at = pos2(right, row.center().y - size.y / 2.0);
        if button.show_at(ui, look, at.round()).clicked() {
            clicked = Some(index);
        }
    }

    let painter = ui.painter();
    let heading = layout(painter, title, HEADING, look.fg2, width, 1);
    let place = Rect::from_min_size(row.min, heading.size());
    let count_at = pos2(place.right() + COUNT_GAP, row.top()).round();
    let count_width = right - HEADING_GAP - count_at.x;
    let number = layout(painter, count, HEADING, look.fg3, count_width, 1);
    paint_text(painter, row.min.round(), heading);
    paint_text(painter, count_at, number);
    let spoken = format!("{title} {count}");
    let id = ui.make_persistent_id(("heading", title));
    ui.interact(place, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(Role::Heading, true, spoken.trim()));
    clicked
}

/// Text with its own line breaks, over at most `rows` lines.
fn written(
    painter: &Painter,
    text: &str,
    kind: TextKind,
    color: Color32,
    width: f32,
    rows: usize,
) -> Arc<Galley> {
    let mut job = LayoutJob::single_section(text.to_owned(), format(kind, color));
    job.wrap = TextWrapping {
        max_width: width.max(1.0),
        max_rows: rows,
        ..Default::default()
    };
    painter.layout_job(job)
}

fn text_box(ui: &mut Ui, look: &Look, text: &str, color: Color32) {
    let width = ui.available_width();
    let words = written(
        ui.painter(),
        text,
        TEXT,
        color,
        width - 2.0 * BOX_PAD.x,
        usize::MAX,
    );
    let (_, place) = ui.allocate_space(vec2(width, words.size().y + 2.0 * BOX_PAD.y));
    ui.painter()
        .rect_filled(place, CornerRadius::same(RADIUS), look.inset);
    if color == look.failed {
        let edge = Rect::from_min_size(place.min, vec2(ERROR_EDGE, place.height()));
        let corners = CornerRadius {
            nw: RADIUS,
            sw: RADIUS,
            ..CornerRadius::ZERO
        };
        ui.painter().rect_filled(edge, corners, look.failed);
    }
    show_written(ui, place.min + BOX_PAD, words);
}

/// Text that the user can select, with its first line at `at`. The room for it is taken already.
fn show_written(ui: &mut Ui, at: Pos2, words: Arc<Galley>) {
    let place = Rect::from_min_size(at.round(), words.size());
    let builder = UiBuilder::new()
        .max_rect(place)
        .layout(Layout::top_down(Align::LEFT));
    ui.new_child(builder)
        .add(Label::new(words).selectable(true));
}

/// Other cards, each a click away.
fn show_links(ui: &mut Ui, look: &Look, width: f32, links: &Links) -> Option<Action> {
    ui.add_space(SECTION_GAP);
    let count = match links.rows.len() {
        0 => String::new(),
        count => count.to_string(),
    };
    show_heading(ui, look, links.title, &count, None);
    ui.add_space(BOX_GAP);
    if links.rows.is_empty() {
        super::page::show_text(ui, links.empty, TEXT, look.fg3);
        return None;
    }
    let mut clicked = None;
    for link in &links.rows {
        if show_link(ui, look, width, link) {
            clicked = Some(Action::Open(link.id.clone()));
        }
    }
    clicked
}

fn show_link(ui: &mut Ui, look: &Look, width: f32, link: &Link) -> bool {
    let (_, row) = ui.allocate_space(vec2(width, LINK_HEIGHT));
    let ground = row.expand2(vec2(ROW_INSET, 0.0));
    let id = ui.make_persistent_id(("link", &link.id));
    let response = ui
        .interact(ground, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let spoken = format!("{}, {}, {}", link.title, link.detail, link.word);
    response.widget_info(|| WidgetInfo::labeled(Role::Button, true, &spoken));
    let fill = motion::hover(&response, Color32::TRANSPARENT, look.raised);
    ui.painter()
        .rect_filled(ground, CornerRadius::same(RADIUS), fill);
    focus_ring(ui, look, &response);

    let painter = ui.painter();
    let text_height = STRONG.line + SMALL.line;
    let top = (row.center().y - text_height / 2.0).round();
    let badge_at = pos2(
        row.left(),
        (row.center().y - LINK_BADGE / 2.0 - 1.0).round(),
    );
    let behind = motion::hover(&response, look.frame, look.raised);
    let badge = Rect::from_min_size(badge_at, Vec2::splat(LINK_BADGE));
    crew_badge(painter, badge, look, link.role, link.status, behind, false);
    let word = layout(painter, &link.word, SMALL, look.fg2, f32::INFINITY, 1);
    let word_left = (row.right() - word.size().x).round();
    let word_top = (row.center().y - word.size().y / 2.0).round();
    paint_text(painter, pos2(word_left, word_top), word);
    let left = badge.right() + LINK_GAP;
    let room = word_left - HEADING_GAP - left;
    let title = layout(painter, &link.title, STRONG, look.fg, room, 1);
    let is_cut = title.elided;
    paint_text(painter, pos2(left, top), title);
    let detail = layout(painter, &link.detail, SMALL, look.fg3, room, 1);
    paint_text(painter, pos2(left, top + STRONG.line), detail);
    let is_clicked = response.clicked();
    if is_cut {
        response.on_hover_text(&link.title);
    }
    is_clicked
}

/// A line of the panel's own colour between the symbols of two rows.
fn thin_line(painter: &Painter, look: &Look, x: f32, top: f32, bottom: f32) {
    if bottom > top {
        painter.vline(x, top..=bottom, Stroke::new(1.0, look.line));
    }
}
