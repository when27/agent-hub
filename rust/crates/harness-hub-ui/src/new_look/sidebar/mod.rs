//! The sidebar: the mark, the pages, the chats with their crews, the other AI programs and the version.
//!
//! Folded, it keeps an icon for each page and a badge for each chat.

use super::badge::{self, CREW_BADGE, CREW_HEIGHT, Corners};
use super::controls::{Button, HEIGHT, focus_ring};
use super::page::paint_chosen_mark;
use super::theme::{BRAND, HEADING, Icon, Look, MENU, MONO, SMALL, STRONG, layout};
use super::{Team, icon, motion, paint_text};
use crate::canvas::menu_popup::menu_key;
use crate::shell::app::ProgramMenuRequest;
use crate::shell::sidebar::{Mode, View, program_row_id};
use crate::state::{NodeStatus, OtherProgram, other_programs_message};
use eframe::egui::{
    self, Align, Color32, CornerRadius, CursorIcon, Galley, Layout, Painter, Rect, Role, Sense,
    Stroke, StrokeKind, Ui, UiBuilder, WidgetInfo, pos2, vec2,
};
use hub_protocol::{ProcessState, UpdateProgress};
use std::sync::Arc;
use std::time::Duration;

pub const WIDTH: f32 = 224.0;
pub const FOLDED_WIDTH: f32 = 52.0;
const MARK_HEIGHT: f32 = 52.0;
const MARK_SIZE: f32 = 30.0;
const PAGE_ROW_HEIGHT: f32 = 34.0;
const LEAST_PAGE_ROW_HEIGHT: f32 = 18.0;
/// What a low window keeps free below the pages for the chats, the update button and the version.
const BELOW_PAGES: f32 = 340.0;
const ICON_SIZE: f32 = 18.0;
const PAGES_GAP: f32 = 18.0;
const HEADING_GAP: f32 = 8.0;
const BOX_GAP: f32 = 6.0;
const BOX_PADDING_X: f32 = 10.0;
const BOX_PADDING_Y: f32 = 8.0;
const CREW_GAP: f32 = 6.0;
const CREW_MOST: usize = 5;
/// A chat in the folded sidebar.
const FOLDED_ROW_HEIGHT: f32 = 34.0;
const PROGRAM_ROW_HEIGHT: f32 = 30.0;
/// More of them scroll.
const PROGRAMS_MOST: usize = 5;
const FOOTER_BOTTOM_GAP: f32 = 10.0;
const UPDATE_GAP: f32 = 8.0;
pub(crate) const UPDATE_PROGRESS_HEIGHT: f32 = 46.0;
/// The chats keep at least this much room, about two of them; the lower part gives way before.
const LIST_MIN_HEIGHT: f32 = 200.0;
/// The selected outline reaches three points outside a box; the scroll clip leaves room for it.
const LIST_CLIP_INSET: f32 = 4.0;

/// Each page with its icon, and the filled one it has while it is open.
const PAGES: [(View, Icon, Icon); 10] = [
    (View::Canvas, icon::TREE, icon::MARK),
    (View::Presets, icon::USERS, icon::USERS_OPEN),
    (View::Plugins, icon::PUZZLE, icon::PUZZLE_OPEN),
    (View::Skills, icon::SKILLS, icon::SKILLS_OPEN),
    (View::Tools, icon::TOOLS, icon::TOOLS_OPEN),
    (View::Indexes, icon::INDEXES, icon::INDEXES_OPEN),
    (View::Rea, icon::REA, icon::REA_OPEN),
    (View::Terminal, icon::TERMINAL, icon::TERMINAL_OPEN),
    (View::Changelog, icon::SCROLL, icon::SCROLL_OPEN),
    (View::Settings, icon::GEAR, icon::GEAR_OPEN),
];
/// The pages, and the manager, which opens in its own window.
const MENU_ROWS: f32 = PAGES.len() as f32 + 1.0;

/// What the sidebar shows.
pub struct Sidebar<'a> {
    pub teams: &'a [Team<'a>],
    pub programs: &'a [OtherProgram],
    pub processes_state: ProcessState,
    pub view: View,
    /// The id of the card that is selected anywhere in the window.
    pub selected: Option<&'a str>,
    /// The version that can be installed, such as "0.12.0".
    pub update: Option<&'a str>,
    /// Live progress while Agent Hub is updating; replaces the Update button so it cannot be clicked again.
    pub update_progress: Option<UpdateProgress>,
    /// Whether the Update button is disabled (for example while checking for updates or restarting).
    pub update_disabled: bool,
}

/// What was chosen or pressed in the sidebar.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Fold(Mode),
    Open(View),
    Manager,
    Update,
    /// Shows the details of the card or program with this id.
    Select(String),
    /// Opens the right-click menu of a program.
    Menu(ProgramMenuRequest),
}

struct BoxLayout {
    title: Arc<Galley>,
    line: Arc<Galley>,
    line_text: String,
    height: f32,
}

impl Sidebar<'_> {
    pub fn show(&self, ui: &mut Ui, look: &Look) -> (Option<Action>, Rect) {
        let area = ui.max_rect();
        paint_edge(ui, area, look);
        let (folded, drag_rect) = paint_mark(ui, look, area);
        let folded = folded.then_some(Action::Fold(Mode::Icons));
        let opened = show_pages(ui, look, area, self.view, false);

        let chats_heading_top = pages_bottom(area) + PAGES_GAP;
        let chats_top = chats_heading_top + HEADING.line + HEADING_GAP;
        let (lower_top, asked) = self.show_bottom(ui, look, area, chats_top + LIST_MIN_HEIGHT);
        if chats_top <= lower_top {
            let count = Some(self.teams.len());
            paint_heading(ui, look, area, "Chats", count, chats_heading_top);
        }
        let list_bottom = (lower_top - HEADING_GAP).max(chats_top);
        let list = Rect::from_min_max(
            pos2(area.left(), chats_top),
            pos2(area.right(), list_bottom),
        );
        let selected = show_chats(ui, look, self.teams, area, list, self.selected);
        (
            folded.or(opened).or(asked).or(selected.map(Action::Select)),
            drag_rect,
        )
    }

    /// The same in a narrow strip: icons with tooltips.
    pub fn show_folded(&self, ui: &mut Ui, look: &Look) -> (Option<Action>, Rect) {
        let area = ui.max_rect();
        paint_edge(ui, area, look);
        let middle = (area.left() + (area.width() - 1.0) / 2.0).round();
        paint_mark_badge(ui, look, pos2(middle, area.top() + MARK_HEIGHT / 2.0));
        let drag_rect =
            Rect::from_min_max(area.min, pos2(area.right() - 1.0, area.top() + MARK_HEIGHT));
        let opened = show_pages(ui, look, area, self.view, true);

        // In the lowest window the two buttons need all the room below the pages.
        let has_update_slot = self.update_progress.is_some() || self.update.is_some();
        let buttons = if has_update_slot { 2.0 } else { 1.0 } * HEIGHT;
        let gap = (area.bottom() - pages_bottom(area) - buttons).clamp(0.0, FOOTER_BOTTOM_GAP);
        let mut lower_top = area.bottom() - gap;
        let mut place_button = |ui: &mut Ui, button: Button<'_>, enabled: bool| {
            let size = button.size(ui);
            lower_top -= size.y;
            let at = pos2(middle - size.x / 2.0, lower_top);
            if enabled {
                button.show_at(ui, look, at).clicked()
            } else {
                show_disabled_button(ui, look, button, at, size);
                false
            }
        };
        let hide = Button::icon(icon::CARET_LEFT, "Hide the sidebar (Ctrl+B)");
        let hidden = place_button(ui, hide, true).then_some(Action::Fold(Mode::Hidden));
        let updated = if let Some(progress) = &self.update_progress {
            lower_top -= HEIGHT;
            let rect =
                Rect::from_min_size(pos2(middle - HEIGHT / 2.0, lower_top), vec2(HEIGHT, HEIGHT));
            paint_folded_update_progress(ui, look, rect, progress);
            None
        } else {
            self.update.and_then(|version| {
                let name = update_text(version);
                let button = Button::icon(icon::UPDATE, &name);
                place_button(ui, button, !self.update_disabled).then_some(Action::Update)
            })
        };

        let list = Rect::from_min_max(
            pos2(area.left(), pages_bottom(area) + HEADING_GAP),
            pos2(area.right() - 1.0, lower_top - HEADING_GAP),
        );
        let selected = self.show_folded_chats(ui, look, list);
        (
            opened
                .or(hidden)
                .or(updated)
                .or(selected.map(Action::Select)),
            drag_rect,
        )
    }

    /// Each chat as the badge of its architect with the state in the corner.
    fn show_folded_chats(&self, ui: &mut Ui, look: &Look, list: Rect) -> Option<String> {
        if list.width() <= 0.0 || list.height() < FOLDED_ROW_HEIGHT {
            return None; // the edge of a badge would say nothing
        }
        let mut child = ui.new_child(UiBuilder::new().max_rect(list));
        child.shrink_clip_rect(list);
        let area = egui::ScrollArea::vertical()
            .auto_shrink(false)
            .min_scrolled_height(0.0)
            .content_margin(0.0)
            .scroll_bar_visibility(egui::scroll_area::ScrollBarVisibility::AlwaysHidden);
        let output = area.show(&mut child, |ui| {
            ui.spacing_mut().item_spacing.y = 0.0;
            let mut clicked = None;
            for team in self.teams {
                let (_, row) = ui.allocate_space(vec2(list.width(), FOLDED_ROW_HEIGHT));
                let id = ui.scope_id().with(("folded-chat", team.lead.id.as_str()));
                let name = format!("{}, {}", team.lead.title, chat_line(team));
                let response = ui
                    .interact(row, id, Sense::click())
                    .on_hover_cursor(CursorIcon::PointingHand)
                    .on_hover_text(&name);
                let is_selected = self.selected == Some(team.lead.id.as_str());
                response.widget_info(|| {
                    WidgetInfo::selected(Role::Button, true, is_selected, name.as_str())
                });
                let badge =
                    Rect::from_center_size(row.center().round(), vec2(CREW_BADGE, CREW_BADGE));
                badge::crew_badge(
                    ui.painter(),
                    badge,
                    look,
                    team.lead.role,
                    team.chat.status,
                    look.frame,
                    is_selected || response.has_focus(),
                );
                if response.clicked() {
                    clicked = Some(team.lead.id.clone());
                }
            }
            clicked
        });
        output.inner
    }

    /// The other AI programs and the version. Returns where they begin. In a low window it leaves out what would reach
    /// above `highest`.
    fn show_bottom(
        &self,
        ui: &mut Ui,
        look: &Look,
        area: Rect,
        highest: f32,
    ) -> (f32, Option<Action>) {
        let version_text = concat!("Version ", env!("CARGO_PKG_VERSION"));
        let version = layout(
            ui.painter(),
            version_text,
            SMALL,
            look.fg3,
            f32::INFINITY,
            1,
        );
        let mut top = (area.bottom() - FOOTER_BOTTOM_GAP - version.size().y).round();
        let mut action = None;
        if let Some(progress) = &self.update_progress {
            let mut show_version = true;
            let mut card_bottom = top - UPDATE_GAP;
            if card_bottom - UPDATE_PROGRESS_HEIGHT < highest {
                show_version = false;
                card_bottom = area.bottom() - FOOTER_BOTTOM_GAP;
            }
            let card_top = (card_bottom - UPDATE_PROGRESS_HEIGHT).max(highest);
            let card_height = (card_bottom - card_top).max(28.0);
            let rect = Rect::from_min_size(
                pos2(area.left() + 12.0, card_top),
                vec2((area.width() - 24.0).max(40.0), card_height),
            );
            paint_update_progress(ui, look, rect, progress);
            if show_version {
                paint_text(ui.painter(), pos2(area.left() + 12.0, top), version);
            }
            top = rect.top();
        } else if let Some(new_version) = self.update {
            let name = update_text(new_version);
            let button = Button::plain(&name).with_icon(icon::UPDATE);
            let size = button.size(ui);
            let at = pos2(area.left() + 12.0, top - UPDATE_GAP - size.y);
            // An update stays in reach in a low window, too.
            if self.update_disabled {
                show_disabled_button(ui, look, button, at, size);
            } else if button.show_at(ui, look, at).clicked() {
                action = Some(Action::Update);
            }
            paint_text(ui.painter(), pos2(area.left() + 12.0, top), version);
            top = at.y;
        } else if top < highest {
            return (area.bottom(), None);
        } else {
            paint_text(ui.painter(), pos2(area.left() + 12.0, top), version);
        }

        let note = other_programs_message(self.processes_state, self.programs.len());
        let note = layout(ui.painter(), note, SMALL, look.fg3, area.width() - 24.0, 2);
        let rows_height = if self.programs.is_empty() {
            note.size().y
        } else {
            self.programs.len().min(PROGRAMS_MOST) as f32 * PROGRAM_ROW_HEIGHT
        };
        let block_height = HEADING.line + HEADING_GAP + rows_height;
        let heading_top = (top - HEADING_GAP - block_height).round();
        if heading_top < highest {
            return (top, action);
        }
        let count = Some(self.programs.len()).filter(|&count| count > 0);
        paint_heading(ui, look, area, "Other AI programs", count, heading_top);
        let rows_top = heading_top + HEADING.line + HEADING_GAP;
        if self.programs.is_empty() {
            paint_text(ui.painter(), pos2(area.left() + 12.0, rows_top), note);
            return (heading_top, action);
        }
        let list = Rect::from_min_size(
            pos2(area.left(), rows_top),
            vec2(area.width() - 1.0, rows_height),
        );
        let mut child = ui.new_child(UiBuilder::new().max_rect(list).id_salt("programs"));
        child.shrink_clip_rect(list);
        egui::ScrollArea::vertical()
            .auto_shrink(false)
            .min_scrolled_height(0.0)
            .content_margin(0.0)
            .show(&mut child, |ui| {
                ui.spacing_mut().item_spacing.y = 0.0;
                for program in self.programs {
                    let (_, row) = ui.allocate_space(vec2(list.width(), PROGRAM_ROW_HEIGHT));
                    let is_selected = self.selected == Some(program.id.as_str());
                    let asked = show_program_row(ui, look, area, program, row.top(), is_selected);
                    action = asked.or(action.take());
                }
            });
        (heading_top, action)
    }
}

fn update_text(version: &str) -> String {
    format!("Update to {version}")
}

pub(crate) fn progress_label(progress: &UpdateProgress) -> String {
    match progress.percent {
        Some(pct) => format!("{} ({pct}%)", progress.stage),
        None => progress.stage.clone(),
    }
}

fn show_disabled_button(
    ui: &mut Ui,
    look: &Look,
    button: Button<'_>,
    at: egui::Pos2,
    size: egui::Vec2,
) {
    let rect = Rect::from_min_size(at, size);
    let mut child = ui.new_child(UiBuilder::new().max_rect(rect));
    child.disable();
    let _ = button.show_at(&mut child, look, at);
}

fn paint_progress_card(
    ui: &mut Ui,
    look: &Look,
    rect: Rect,
    salt: &str,
    progress: &UpdateProgress,
) {
    let spoken = progress_label(progress);
    let id = ui.make_persistent_id(salt);
    let response = ui.interact(rect, id, Sense::hover()).on_hover_text(&spoken);
    response.widget_info(|| WidgetInfo::labeled(Role::ProgressIndicator, true, &spoken));
    ui.painter().rect(
        rect,
        CornerRadius::same(6),
        look.card,
        Stroke::new(1.0, look.line),
        StrokeKind::Inside,
    );
}

/// Paints a small spinning arc indicator (or steady working icon when reduced motion is on).
fn paint_spinner(ui: &Ui, look: &Look, center: egui::Pos2, radius: f32) {
    let painter = ui.painter();
    if motion::is_reduced(ui.ctx()) {
        icon::WORKING.paint(painter, center.round(), radius * 2.2, look.accent);
        return;
    }
    let time = ui.ctx().input(|input| input.time);
    ui.ctx().request_repaint_after(Duration::from_millis(33));
    painter.circle_stroke(center, radius, Stroke::new(1.5, look.line));
    let start = (time * std::f64::consts::TAU * 1.15) as f32;
    let sweep = std::f32::consts::PI * 0.75;
    let segments = 10;
    let points: Vec<egui::Pos2> = (0..=segments)
        .map(|step| {
            let angle = start + sweep * (step as f32 / segments as f32);
            pos2(
                center.x + radius * angle.cos(),
                center.y + radius * angle.sin(),
            )
        })
        .collect();
    painter.add(egui::Shape::line(points, Stroke::new(1.75, look.accent)));
}

/// Paints the horizontal progress track and fill (determinate or gliding indeterminate).
fn paint_progress_bar(ui: &Ui, look: &Look, track: Rect, percent: Option<u8>) {
    let painter = ui.painter();
    let radius = CornerRadius::same((track.height() / 2.0).round() as u8);
    painter.rect_filled(track, radius, look.inset);
    let width = track.width().max(0.0);
    if width <= 0.0 {
        return;
    }
    let fill = match percent {
        Some(pct) => {
            let frac = f32::from(pct.min(100)) / 100.0;
            let fill_w = if pct == 0 {
                0.0
            } else {
                (width * frac).max(6.0).min(width)
            };
            Rect::from_min_size(track.min, vec2(fill_w, track.height()))
        }
        None => {
            let seg_w = (width * 0.36).max(16.0).min(width);
            if motion::is_reduced(ui.ctx()) {
                Rect::from_center_size(track.center(), vec2(seg_w, track.height()))
            } else {
                let time = ui.ctx().input(|input| input.time);
                ui.ctx().request_repaint_after(Duration::from_millis(33));
                let phase = ((time * 0.75).fract()) as f32;
                let travel = (width - seg_w).max(0.0);
                // Smooth ease-in-out bounce across the track.
                let t = 0.5 - 0.5 * (phase * std::f32::consts::TAU).cos();
                Rect::from_min_size(
                    pos2(track.left() + travel * t, track.top()),
                    vec2(seg_w, track.height()),
                )
            }
        }
    };
    if fill.width() > 0.0 {
        painter.rect_filled(fill, radius, look.accent);
    }
}

/// Non-clickable update progress card with spinner, stage label, percentage and progress bar.
pub(crate) fn paint_update_progress(
    ui: &mut Ui,
    look: &Look,
    rect: Rect,
    progress: &UpdateProgress,
) {
    paint_progress_card(ui, look, rect, "update-progress-card", progress);

    let pad_x = 9.0;
    let top_row_y = rect.top() + 15.0;
    let spinner_radius = 5.5;
    let spinner_center = pos2(rect.left() + pad_x + spinner_radius, top_row_y);
    paint_spinner(ui, look, spinner_center, spinner_radius);

    let pct_galley = progress.percent.map(|pct| {
        let text = format!("{pct}%");
        layout(ui.painter(), &text, MONO, look.fg2, f32::INFINITY, 1)
    });
    let pct_width = pct_galley
        .as_ref()
        .map_or(0.0, |galley| galley.size().x + 6.0);
    let text_left = rect.left() + pad_x + spinner_radius * 2.0 + 7.0;
    let text_width = (rect.right() - pad_x - pct_width - text_left).max(1.0);
    let stage = layout(ui.painter(), &progress.stage, SMALL, look.fg, text_width, 1);
    let stage_y = (top_row_y - stage.size().y / 2.0).round();
    paint_text(ui.painter(), pos2(text_left.round(), stage_y), stage);
    if let Some(galley) = pct_galley {
        let px = (rect.right() - pad_x - galley.size().x).round();
        let py = (top_row_y - galley.size().y / 2.0).round();
        paint_text(ui.painter(), pos2(px, py), galley);
    }

    let bar_rect = Rect::from_min_max(
        pos2(rect.left() + pad_x, rect.bottom() - 12.0),
        pos2(rect.right() - pad_x, rect.bottom() - 7.0),
    );
    paint_progress_bar(ui, look, bar_rect, progress.percent);
}

fn paint_folded_update_progress(ui: &mut Ui, look: &Look, rect: Rect, progress: &UpdateProgress) {
    paint_progress_card(ui, look, rect, "folded-update-progress", progress);
    paint_spinner(ui, look, pos2(rect.center().x, rect.top() + 11.5), 5.0);
    let bar = Rect::from_min_max(
        pos2(rect.left() + 4.0, rect.bottom() - 7.0),
        pos2(rect.right() - 4.0, rect.bottom() - 4.0),
    );
    paint_progress_bar(ui, look, bar, progress.percent);
}

fn pages_bottom(area: Rect) -> f32 {
    area.top() + MARK_HEIGHT + MENU_ROWS * page_row_height(area)
}

/// A low window has lower rows, as `.page-row` in `page/new-look/frame.css`.
fn page_row_height(area: Rect) -> f32 {
    let room = (area.height() - MARK_HEIGHT - BELOW_PAGES) / MENU_ROWS;
    room.floor().clamp(LEAST_PAGE_ROW_HEIGHT, PAGE_ROW_HEIGHT)
}

fn paint_edge(ui: &Ui, area: Rect, look: &Look) {
    let header_bottom = (area.top() + MARK_HEIGHT).min(area.bottom());
    // Continuous horizontal header rule matching the 52-point top bar.
    let bar_rule = Rect::from_min_max(
        pos2(area.left(), header_bottom - 1.0),
        pos2(area.right(), header_bottom),
    );
    ui.painter()
        .rect_filled(bar_rule, CornerRadius::ZERO, look.line);
    // Soft centered vertical hairline inside the header row so brand and toolbar feel unified.
    let middle_y = area.top() + MARK_HEIGHT / 2.0;
    let divider_half = 10.0;
    let header_divider = Rect::from_min_max(
        pos2(
            area.right() - 1.0,
            (middle_y - divider_half).max(area.top()),
        ),
        pos2(area.right(), (middle_y + divider_half).min(header_bottom)),
    );
    ui.painter()
        .rect_filled(header_divider, CornerRadius::ZERO, look.line);
    // Full vertical sidebar border below the header row.
    if area.bottom() > header_bottom {
        let edge = Rect::from_min_max(
            pos2(area.right() - 1.0, header_bottom),
            pos2(area.right(), area.bottom()),
        );
        ui.painter()
            .rect_filled(edge, CornerRadius::ZERO, look.line);
    }
}

fn paint_mark_badge(ui: &Ui, look: &Look, center: egui::Pos2) {
    badge::plate(
        ui.painter(),
        Rect::from_center_size(center, vec2(MARK_SIZE, MARK_SIZE)),
        Corners::All(5.0),
        look.accent,
        icon::MARK,
        look.on_accent,
    );
}

/// The mark, the name and the button that folds the sidebar. Returns whether the fold button was
/// pressed and the draggable brand area to its left.
fn paint_mark(ui: &mut Ui, look: &Look, area: Rect) -> (bool, Rect) {
    let middle_y = area.top() + MARK_HEIGHT / 2.0;
    paint_mark_badge(ui, look, pos2(area.left() + 27.0, middle_y));
    let painter = ui.painter();
    let brand = layout(painter, "Harness Hub", BRAND, look.fg, f32::INFINITY, 1);
    let y = (area.top() + (MARK_HEIGHT - brand.size().y) / 2.0).round();
    paint_text(painter, pos2(area.left() + 52.0, y), brand);
    let fold = Button::icon(icon::SIDEBAR, "Fold the sidebar (Ctrl+B)");
    let size = fold.size(ui);
    let at = pos2(area.right() - 8.0 - size.x, middle_y - size.y / 2.0);
    let clicked = fold.show_at(ui, look, at).clicked();
    let drag_right = (at.x - 4.0).max(area.left());
    let drag_rect = Rect::from_min_max(area.min, pos2(drag_right, area.top() + MARK_HEIGHT));
    (clicked, drag_rect)
}

fn show_pages(ui: &mut Ui, look: &Look, area: Rect, view: View, is_folded: bool) -> Option<Action> {
    let row_left = area.left() + 10.0;
    let row_width = (area.width() - 20.0).max(0.0);
    let row_height = page_row_height(area);
    let manager = (
        "Manage Agent Hub",
        icon::WRENCH,
        icon::WRENCH_OPEN,
        Action::Manager,
    );
    let pages = PAGES.map(|(page, idle, open)| (page.title(), idle, open, Action::Open(page)));
    let mut chosen = None;
    for (index, row) in pages.into_iter().chain([manager]).enumerate() {
        let (name, idle_symbol, open_symbol, action) = row;
        let top = area.top() + MARK_HEIGHT + index as f32 * row_height;
        let row = Rect::from_min_size(pos2(row_left, top), vec2(row_width, row_height));
        let is_current = action == Action::Open(view);
        let id = ui.scope_id().with(("sidebar-page", name));
        let mut response = ui
            .interact(row, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        if is_folded {
            response = response.on_hover_text(name);
        }
        response.widget_info(|| WidgetInfo::selected(Role::Button, true, is_current, name));
        focus_ring(ui, look, &response);
        if response.clicked() {
            chosen = Some(action);
        }
        let painter = ui.painter();
        let (ground, color) = if is_current {
            (look.raised, look.fg)
        } else {
            let ground = motion::hover(&response, Color32::TRANSPARENT, look.raised);
            (ground, motion::hover(&response, look.fg2, look.fg))
        };
        painter.rect_filled(row, CornerRadius::same(6), ground);
        if is_current {
            paint_chosen_mark(painter, look, area.left(), 4.0, row);
        }
        let (symbol, icon_color) = if is_current {
            (open_symbol, look.accent_line)
        } else {
            (idle_symbol, color)
        };
        let center_y = row.center().y.round();
        if is_folded {
            let center = pos2(row.center().x.floor(), center_y);
            symbol.paint(painter, center, ICON_SIZE, icon_color);
            continue;
        }
        let center = pos2(row.left() + 10.0 + ICON_SIZE / 2.0, center_y);
        symbol.paint(painter, center, ICON_SIZE, icon_color);
        let name_left = row.left() + 38.0;
        let name_width = (row.right() - name_left).max(1.0);
        let name = layout(painter, name, MENU, color, name_width, 1);
        let name_y = (row.center().y - name.size().y / 2.0).round();
        paint_text(painter, pos2(name_left, name_y), name);
    }
    chosen
}

fn paint_heading(ui: &Ui, look: &Look, area: Rect, title: &str, count: Option<usize>, top: f32) {
    let painter = ui.painter();
    let y = top.round();
    let heading = layout(painter, title, HEADING, look.fg2, f32::INFINITY, 1);
    paint_text(painter, pos2(area.left() + 12.0, y), heading);
    if let Some(count) = count {
        let count_text = count.to_string();
        let number = layout(painter, &count_text, HEADING, look.fg2, f32::INFINITY, 1);
        let x = (area.right() - 12.0 - number.size().x).round();
        paint_text(painter, pos2(x, y), number);
    }
}

fn show_program_row(
    ui: &Ui,
    look: &Look,
    area: Rect,
    program: &OtherProgram,
    row_top: f32,
    is_selected: bool,
) -> Option<Action> {
    let row = Rect::from_min_size(
        pos2(area.left() + 10.0, row_top),
        vec2((area.width() - 20.0).max(0.0), PROGRAM_ROW_HEIGHT),
    );
    let response = ui
        .interact(row, program_row_id(&program.id), Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand)
        .on_hover_text(program.hint.clone());
    let pid = program.pid.map_or(String::new(), |pid| pid.to_string());
    let spoken = badge::joined(&[&program.name, &pid]);
    response.widget_info(|| WidgetInfo::selected(Role::Button, true, is_selected, &spoken));
    let painter = ui.painter();
    let ground = row.expand2(vec2(0.0, -1.0));
    let fill = motion::hover(&response, Color32::TRANSPARENT, look.raised);
    painter.rect_filled(ground, CornerRadius::same(6), fill);
    if is_selected || response.has_focus() {
        let ring = Stroke::new(2.0, look.accent_line);
        painter.rect_stroke(ground, CornerRadius::same(6), ring, StrokeKind::Inside);
    }
    let center_y = (row_top + PROGRAM_ROW_HEIGHT / 2.0).round();
    let center = pos2(area.left() + 12.0 + ICON_SIZE / 2.0, center_y);
    icon::WINDOW.paint(painter, center, ICON_SIZE, look.fg2);
    let pid_galley = program.pid.map(|pid| {
        let text = pid.to_string();
        layout(painter, &text, MONO, look.fg3, f32::INFINITY, 1)
    });
    let pid_left = pid_galley.as_ref().map_or(area.right() - 12.0, |galley| {
        area.right() - 12.0 - galley.size().x
    });
    if let Some(galley) = pid_galley {
        let at = pos2(pid_left.round(), (center_y - galley.size().y / 2.0).round());
        paint_text(painter, at, galley);
    }
    let name_left = area.left() + 40.0;
    let name_right = if program.pid.is_some() {
        pid_left - HEADING_GAP
    } else {
        area.right() - 12.0
    };
    let name = layout(
        painter,
        &program.name,
        MENU,
        look.fg2,
        (name_right - name_left).max(1.0),
        1,
    );
    let name_y = (center_y - name.size().y / 2.0).round();
    paint_text(painter, pos2(name_left, name_y), name);

    let menu = |pos, from_keyboard| {
        Action::Menu(ProgramMenuRequest {
            id: program.id.clone(),
            pos,
            from_keyboard,
        })
    };
    if response.clicked() {
        Some(Action::Select(program.id.clone()))
    } else if response.secondary_clicked() {
        let pos = response.interact_pointer_pos();
        Some(menu(pos.unwrap_or(row.center()), false))
    } else if response.has_focus() && ui.input(menu_key) {
        Some(menu(pos2(name_left, row.bottom()), true))
    } else {
        None
    }
}

fn show_chats(
    ui: &mut Ui,
    look: &Look,
    teams: &[Team<'_>],
    area: Rect,
    list: Rect,
    selected: Option<&str>,
) -> Option<String> {
    if teams.is_empty() || list.height() <= 0.0 {
        return None;
    }
    let box_width = (area.width() - 20.0).max(0.0);
    let layouts: Vec<BoxLayout> = teams
        .iter()
        .map(|team| layout_chat_box(ui.painter(), look, team, box_width))
        .collect();
    let content_height = layouts.iter().map(|layout| layout.height).sum::<f32>()
        + BOX_GAP * teams.len().saturating_sub(1) as f32;
    let clip = Rect::from_min_max(
        pos2(area.left(), list.top() - LIST_CLIP_INSET),
        pos2(area.right(), list.bottom() + LIST_CLIP_INSET),
    );
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(clip)
            .layout(Layout::top_down(Align::Min)),
    );
    child.shrink_clip_rect(clip);
    let output = egui::ScrollArea::vertical()
        .auto_shrink(false)
        .min_scrolled_height(0.0)
        .content_margin(0.0)
        .show(&mut child, |ui| {
            let origin = ui.max_rect().min;
            let _ = ui.allocate_exact_size(
                vec2(area.width(), content_height + 2.0 * LIST_CLIP_INSET),
                Sense::hover(),
            );
            let mut clicked = None;
            let mut top = origin.y + LIST_CLIP_INSET;
            for (team, layout) in teams.iter().zip(&layouts) {
                let rect = Rect::from_min_size(
                    pos2(area.left() + 10.0, top),
                    vec2(box_width, layout.height),
                );
                if let Some(id) = show_chat_box(ui, look, team, layout, rect, selected) {
                    clicked = Some(id);
                }
                top += layout.height + BOX_GAP;
            }
            clicked
        });
    output.inner
}

fn layout_chat_box(painter: &Painter, look: &Look, team: &Team<'_>, width: f32) -> BoxLayout {
    let inner_width = (width - 2.0 * BOX_PADDING_X).max(1.0);
    let line_text = chat_line(team);
    let title = layout(painter, &team.lead.title, STRONG, look.fg, inner_width, 2);
    let line = layout(painter, &line_text, SMALL, look.fg3, inner_width, 1);
    let crew_height = if team.crew.is_empty() {
        0.0
    } else {
        CREW_GAP + CREW_HEIGHT
    };
    let height = 2.0 * BOX_PADDING_Y + title.size().y + line.size().y + crew_height;
    BoxLayout {
        title,
        line,
        line_text,
        height,
    }
}

fn chat_line(team: &Team<'_>) -> String {
    let status = if team.chat.status == NodeStatus::Working {
        String::new()
    } else {
        team.chat.status_text.to_lowercase()
    };
    badge::joined(&[&team.chat.harness_name, &team.chat.folder, &status])
}

fn show_chat_box(
    ui: &mut Ui,
    look: &Look,
    team: &Team<'_>,
    layout: &BoxLayout,
    rect: Rect,
    selected: Option<&str>,
) -> Option<String> {
    let id = ui.scope_id().with(("sidebar-chat", team.lead.id.as_str()));
    let box_response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let is_hovered = box_response.hovered() || ui.rect_contains_pointer(rect);
    let tone = |plain| motion::tone(ui.ctx(), box_response.id, is_hovered, plain, look.raised);
    let (fill, behind) = if team.chat.running > 0 {
        (look.card, look.card)
    } else {
        (Color32::TRANSPARENT, look.frame)
    };
    let (fill, behind) = (tone(fill), tone(behind));

    let painter = ui.painter();
    painter.rect_filled(rect, CornerRadius::same(6), fill);
    painter.rect_stroke(
        rect,
        CornerRadius::same(6),
        Stroke::new(1.0, look.line),
        StrokeKind::Inside,
    );
    let text_left = rect.left() + BOX_PADDING_X;
    paint_text(
        painter,
        pos2(text_left, rect.top() + BOX_PADDING_Y),
        layout.title.clone(),
    );
    let line_top = rect.top() + BOX_PADDING_Y + layout.title.size().y;
    paint_text(painter, pos2(text_left, line_top), layout.line.clone());

    let is_selected = selected == Some(team.lead.id.as_str());
    if is_selected || box_response.has_focus() {
        painter.rect_stroke(
            rect.expand(1.0),
            CornerRadius::same(7),
            Stroke::new(2.0, look.accent_line),
            StrokeKind::Outside,
        );
    }
    let title = team.lead.title.as_str();
    let line_text = layout.line_text.as_str();
    box_response.widget_info(|| {
        WidgetInfo::selected(
            Role::Button,
            true,
            is_selected,
            format!("{title}, {line_text}"),
        )
    });

    let crew_clicked = if team.crew.is_empty() {
        None
    } else {
        let crew_top = line_top + layout.line.size().y + CREW_GAP;
        badge::crew_strip(
            ui,
            look,
            pos2(text_left, crew_top),
            5.0,
            &team.crew,
            CREW_MOST,
            selected,
            behind,
            "sidebar",
        )
    };
    crew_clicked.or_else(|| box_response.clicked().then(|| team.lead.id.clone()))
}
