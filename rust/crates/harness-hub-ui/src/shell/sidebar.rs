//! The left panel: chats, other AI programs, open harnesses and the helper count.

use crate::canvas::{menu_popup::menu_key, node::draw_source_dot};
use crate::state::{self, Chat, OtherProgram};
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Align, CornerRadius, Layout, RichText, ScrollArea, Sense, UiBuilder};
use hub_protocol::ProcessState;

pub const SIDEBAR_WIDTH: f32 = 236.0;
const PROGRAM_LIST_MAX_HEIGHT: f32 = 172.0;
const PROGRAM_ROW_SPACE: f32 = 2.0;
const PROGRAM_DOT_WIDTH: f32 = 10.0;
/// Room for the heading of the program list, the footer with an update button, and one chat.
const AROUND_PROGRAM_LIST: f32 = 200.0;
const PROGRAM_ROW_GAP: f32 = 4.0;
pub(super) const FOLD_GLYPH: &str = "«";
pub(super) const MANAGER_GLYPH: &str = "↗";
pub(super) const UPDATE_GLYPH: &str = "↑";
/// The sidebar order and the monospace glyphs used in icons-only mode. The bundled monospace font
/// has every one of them.
pub(super) const NAV_VIEWS: [(View, &str); 5] = [
    (View::Canvas, "▦"),
    (View::Presets, "≡"),
    (View::Terminal, "❯"),
    (View::Changelog, "▤"),
    (View::Settings, "⊞"),
];

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Expanded,
    Icons,
    Hidden,
}
impl Mode {
    pub fn next(self) -> Self {
        match self {
            Self::Expanded => Self::Icons,
            Self::Icons => Self::Hidden,
            Self::Hidden => Self::Expanded,
        }
    }
}

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq)]
pub enum View {
    #[default]
    Canvas,
    Presets,
    Terminal,
    Changelog,
    Settings,
}
impl View {
    pub fn title(self) -> &'static str {
        match self {
            Self::Canvas => "Canvas",
            Self::Presets => "Presets & Pipeline",
            Self::Terminal => "Terminal",
            Self::Changelog => "Changelog",
            Self::Settings => "Settings",
        }
    }
}

#[derive(Default)]
pub struct Navigation<'a> {
    pub mode: Mode,
    pub view: View,
    pub open: Option<&'a [String]>,
    pub programs: &'a [OtherProgram],
    pub processes_state: ProcessState,
    pub update: Option<&'a hub_protocol::UpdateStatus>,
    pub busy: Option<&'a str>,
    pub active_chat: Option<&'a str>,
    pub active_program: Option<&'a str>,
}

#[derive(Debug, Default)]
pub struct SidebarAction {
    pub toggle: bool,
    pub view: Option<View>,
    pub update: bool,
    pub manager: bool,
    pub center_on: Option<String>,
    pub open_program: Option<String>,
    pub program_menu: Option<(String, egui::Pos2)>,
    pub program_menu_from_keyboard: bool,
}

pub fn show(
    ui: &mut egui::Ui,
    palette: &Palette,
    chats: &[Chat],
    version: &str,
    helpers_running: usize,
    nav: Navigation<'_>,
) -> SidebarAction {
    let mut action = SidebarAction::default();

    let icons = nav.mode == Mode::Icons;
    if icons {
        action.toggle = ui
            .add(egui::Button::new(glyph_text(FOLD_GLYPH)))
            .on_hover_text("Hide sidebar (Ctrl+B)")
            .clicked();
    } else {
        ui.horizontal(|ui| {
            ui.add(
                egui::Label::new(
                    RichText::new("Harness Hub")
                        .size(13.0)
                        .strong()
                        .color(palette.fg),
                )
                .selectable(false),
            );
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if ui
                    .add(egui::Button::new(RichText::new("Fold").size(11.0)))
                    .on_hover_text("Toggle sidebar (Ctrl+B)")
                    .clicked()
                {
                    action.toggle = true;
                }
            });
        });
    }
    ui.separator();
    for (view, icon) in NAV_VIEWS {
        let label = if icons {
            glyph_text(icon)
        } else {
            RichText::new(view.title())
        };
        if ui
            .selectable_label(nav.view == view, label)
            .on_hover_text(view.title())
            .clicked()
        {
            action.view = Some(view);
        }
    }
    let manager_label = if icons {
        glyph_text(MANAGER_GLYPH)
    } else {
        RichText::new("Manage Agent Hub")
    };
    if ui
        .selectable_label(false, manager_label)
        .on_hover_text("Set up, update and repair Agent Hub in its own window")
        .clicked()
    {
        action.manager = true;
    }
    ui.separator();
    let update = nav.update.filter(|status| status.available);
    if icons {
        compact_icons_programs(ui, palette, nav.programs.len());
    }
    let list_height = nav
        .programs
        .iter()
        .map(|program| row_height(program) + PROGRAM_ROW_SPACE)
        .sum::<f32>()
        .min(PROGRAM_LIST_MAX_HEIGHT);
    if !icons && ui.available_height() < list_height + AROUND_PROGRAM_LIST {
        // In a very low window all of it scrolls together, so that nothing is out of reach.
        ScrollArea::vertical()
            .id_salt("sidebar_low")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                chat_list(ui, palette, chats, nav.active_chat, &mut action);
                programs_and_footer(
                    ui,
                    palette,
                    &nav,
                    update,
                    version,
                    helpers_running,
                    &mut action,
                );
            });
        return action;
    }
    // A panel measures the program list and the footer, so the chat list gets the rest.
    let footer_panel = egui::Panel::bottom("sidebar_footer")
        .resizable(false)
        .show_separator_line(false)
        .frame(egui::Frame::new())
        .show(ui, |ui| {
            programs_and_footer(
                ui,
                palette,
                &nav,
                update,
                version,
                helpers_running,
                &mut action,
            );
        });
    // A panel learns its height from its content one pass late; draw the pass again when it changed.
    let height_id = egui::Id::unique("sidebar_footer_height");
    let height = footer_panel.response.rect.height();
    let previous = ui.ctx().data_mut(|data| {
        let previous = data.get_temp::<f32>(height_id);
        data.insert_temp(height_id, height);
        previous
    });
    if previous != Some(height) {
        ui.ctx().request_discard("sidebar footer height");
    }
    if !icons {
        ScrollArea::vertical()
            .id_salt("sidebar_chats")
            .auto_shrink([false, false])
            .show(ui, |ui| {
                chat_list(ui, palette, chats, nav.active_chat, &mut action);
            });
    }

    action
}

fn chat_list(
    ui: &mut egui::Ui,
    palette: &Palette,
    chats: &[Chat],
    active_chat: Option<&str>,
    action: &mut SidebarAction,
) {
    if chats.is_empty() {
        ui.add(
            egui::Label::new(
                RichText::new("No chats yet")
                    .size(12.0)
                    .color(palette.fg_faint),
            )
            .wrap()
            .selectable(false),
        );
    }
    for chat in chats {
        let active = active_chat == Some(chat.key.as_str());
        if chat_item(ui, palette, chat, active).clicked() {
            action.center_on = Some(chat.key.clone());
        }
        ui.add_space(2.0);
    }
}

fn programs_and_footer(
    ui: &mut egui::Ui,
    palette: &Palette,
    nav: &Navigation<'_>,
    update: Option<&hub_protocol::UpdateStatus>,
    version: &str,
    helpers_running: usize,
    action: &mut SidebarAction,
) {
    if nav.mode == Mode::Expanded {
        ui.separator();
        other_programs_panel(
            ui,
            palette,
            nav.programs,
            nav.processes_state,
            nav.active_program,
            action,
        );
        ui.add_space(8.0);
    }
    footer(ui, palette, nav, update, version, helpers_running, action);
}

/// Helper count, version, open apps and the update button.
fn footer(
    ui: &mut egui::Ui,
    palette: &Palette,
    nav: &Navigation<'_>,
    update: Option<&hub_protocol::UpdateStatus>,
    version: &str,
    helpers_running: usize,
    action: &mut SidebarAction,
) {
    let icons = nav.mode == Mode::Icons;
    if !icons {
        ui.add(
            egui::Label::new(
                RichText::new(format!("{helpers_running} helpers running"))
                    .size(12.0)
                    .color(palette.fg_muted),
            )
            .selectable(false),
        );
        ui.add_space(6.0);
        let version_text = if version.is_empty() {
            "v—".to_owned()
        } else {
            format!("v{version}")
        };
        ui.add(
            egui::Label::new(
                RichText::new(version_text)
                    .monospace()
                    .size(11.0)
                    .color(palette.fg_faint),
            )
            .selectable(false),
        );
        ui.add_space(3.0);
    }
    if !icons && let Some(open) = nav.open {
        let names = open
            .iter()
            .map(|h| hub_protocol::harness_label(h))
            .collect::<Vec<_>>()
            .join(", ");
        let text = format!("Open: {}", if names.is_empty() { "None" } else { &names });
        ui.add(egui::Label::new(text.clone()).truncate())
            .on_hover_text(text);
    }
    if let Some(status) = update {
        let updating = nav.busy == Some("update");
        let label = super::settings::update_button_label(status, updating);
        let disabled = updating || nav.busy == Some("restart");
        let button = egui::Button::new(if icons {
            glyph_text(UPDATE_GLYPH)
        } else {
            RichText::new(&label)
        })
        .fill(ui.visuals().selection.bg_fill);
        action.update = ui
            .add_enabled(!disabled, button)
            .on_hover_text(label)
            .clicked();
    }
}

fn glyph_text(glyph: &str) -> RichText {
    RichText::new(glyph).monospace()
}

fn chat_item(ui: &mut egui::Ui, palette: &Palette, chat: &Chat, active: bool) -> egui::Response {
    let width = ui.available_width();
    let (rect, response) = ui.allocate_exact_size(egui::vec2(width, 42.0), Sense::click());
    row_background(ui, rect, &response, active, palette);

    let inner = rect.shrink2(egui::vec2(8.0, 5.0));
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(inner)
            .layout(Layout::top_down(Align::Min)),
    );
    child.shrink_clip_rect(inner);
    child.spacing_mut().item_spacing = egui::vec2(4.0, 1.0);
    child.spacing_mut().interact_size = egui::vec2(0.0, 14.0);

    child.horizontal(|ui| {
        let (dot_rect, _) = ui.allocate_exact_size(egui::vec2(10.0, 14.0), Sense::hover());
        ui.painter().circle_filled(
            dot_rect.center(),
            3.5,
            super::style::status_color(palette, chat.status),
        );
        let badge_width = if chat.running > 0 { 24.0 } else { 0.0 };
        let name_width = (ui.available_width() - badge_width).max(10.0);
        super::style::truncated_label(
            ui,
            RichText::new(&chat.harness_name)
                .size(12.0)
                .strong()
                .color(palette.fg),
            name_width,
            14.0,
            false,
        );
        if chat.running > 0 {
            ui.add(
                egui::Label::new(
                    RichText::new(chat.running.to_string())
                        .monospace()
                        .size(10.5)
                        .color(palette.accent)
                        .background_color(palette.accent_soft),
                )
                .selectable(false),
            );
        }
    });

    child.horizontal(|ui| {
        let status_width = 62.0;
        let folder_width = (ui.available_width() - status_width).max(10.0);
        super::style::truncated_label(
            ui,
            RichText::new(&chat.folder)
                .monospace()
                .size(10.5)
                .color(palette.fg_faint),
            folder_width,
            14.0,
            false,
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.add(
                egui::Label::new(
                    RichText::new(&chat.status_text)
                        .size(10.5)
                        .color(palette.fg_faint),
                )
                .truncate()
                .selectable(false),
            );
        });
    });

    response
}

fn count_badge(ui: &mut egui::Ui, palette: &Palette, count: usize) {
    let label = ui.add(
        egui::Label::new(
            RichText::new(count.to_string())
                .monospace()
                .size(10.0)
                .color(palette.fg_muted)
                .background_color(palette.surface),
        )
        .selectable(false),
    );
    label.on_hover_text(format!(
        "{count} other AI {}",
        if count == 1 { "program" } else { "programs" }
    ));
}

/// Icons-only mode keeps just the other AI program count.
fn compact_icons_programs(ui: &mut egui::Ui, palette: &Palette, count: usize) {
    if count == 0 {
        return;
    }
    ui.vertical_centered(|ui| {
        count_badge(ui, palette, count);
    });
}

/// The AI programs without a card of a chat or helper they run.
fn other_programs_panel(
    ui: &mut egui::Ui,
    palette: &Palette,
    programs: &[OtherProgram],
    processes_state: ProcessState,
    active_program: Option<&str>,
    action: &mut SidebarAction,
) {
    let count = programs.len();
    ui.horizontal(|ui| {
        ui.add(
            egui::Label::new(
                RichText::new("OTHER AI PROGRAMS")
                    .size(10.5)
                    .strong()
                    .color(palette.fg_faint),
            )
            .selectable(false),
        );
        if count > 0 {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                count_badge(ui, palette, count);
            });
        }
    });
    let message = state::other_programs_message(processes_state, count);
    if !message.is_empty() {
        ui.add(
            egui::Label::new(RichText::new(message).size(11.0).color(palette.fg_faint))
                .wrap()
                .selectable(false),
        );
    }
    if programs.is_empty() {
        return;
    }
    let list_width = ui.available_width().max(1.0);
    ScrollArea::vertical()
        .id_salt("other_programs_list")
        .max_height(PROGRAM_LIST_MAX_HEIGHT)
        // The panel around it takes its height from its content, so the list must not wait for the panel to grow.
        .min_scrolled_height(PROGRAM_LIST_MAX_HEIGHT)
        .auto_shrink([false, true])
        .show(ui, |ui| {
            ui.set_max_width(list_width);
            ui.spacing_mut().item_spacing = egui::vec2(0.0, PROGRAM_ROW_SPACE);
            for program in programs {
                let active = active_program == Some(program.id.as_str());
                let response = program_row(ui, palette, program, active);
                if response.clicked() {
                    action.open_program = Some(program.id.clone());
                }
                if response.secondary_clicked() {
                    let pos = response
                        .interact_pointer_pos()
                        .unwrap_or_else(|| response.rect.center());
                    action.program_menu = Some((program.id.clone(), pos));
                } else if response.has_focus() && ui.input(menu_key) {
                    let pos = egui::pos2(response.rect.left() + 24.0, response.rect.bottom());
                    action.program_menu = Some((program.id.clone(), pos));
                    action.program_menu_from_keyboard = true;
                }
            }
        });
}

pub(super) fn program_row_id(program_id: &str) -> egui::Id {
    egui::Id::unique(("program-row", program_id))
}

/// The background of a row in the sidebar: the chosen one stands out, the one under the pointer a little.
fn row_background(
    ui: &egui::Ui,
    rect: egui::Rect,
    response: &egui::Response,
    active: bool,
    palette: &Palette,
) {
    if active {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(4), palette.surface);
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(4),
            egui::Stroke::new(1.0, palette.border),
            egui::StrokeKind::Inside,
        );
    } else if response.hovered() {
        ui.painter()
            .rect_filled(rect, CornerRadius::same(4), palette.surface_hover);
    }
}

fn row_height(program: &OtherProgram) -> f32 {
    if program.note.is_empty() { 23.0 } else { 37.0 }
}

fn program_row(
    ui: &mut egui::Ui,
    palette: &Palette,
    program: &OtherProgram,
    active: bool,
) -> egui::Response {
    let width = ui.available_width().max(1.0);
    let (rect, _) = ui.allocate_exact_size(egui::vec2(width, row_height(program)), Sense::hover());
    let response = ui.interact(rect, program_row_id(&program.id), Sense::click());
    row_background(ui, rect, &response, active, palette);
    if response.has_focus() {
        ui.painter().rect_stroke(
            rect,
            CornerRadius::same(4),
            egui::Stroke::new(1.0, palette.accent),
            egui::StrokeKind::Inside,
        );
    }

    let inner = rect.shrink2(egui::vec2(6.0, 3.0));
    let mut child = ui.new_child(
        UiBuilder::new()
            .max_rect(inner)
            .layout(Layout::top_down(Align::Min)),
    );
    child.shrink_clip_rect(inner);
    child.spacing_mut().item_spacing = egui::vec2(PROGRAM_ROW_GAP, 1.0);
    child.spacing_mut().interact_size = egui::vec2(0.0, 14.0);

    let pid = program.pid.filter(|&pid| pid > 0);
    let name = RichText::new(&program.name)
        .size(11.0)
        .color(if active || response.hovered() {
            palette.fg
        } else {
            palette.fg_muted
        });
    child.horizontal(|ui| {
        let (dot_rect, _) =
            ui.allocate_exact_size(egui::vec2(PROGRAM_DOT_WIDTH, 14.0), Sense::hover());
        draw_source_dot(
            ui.painter(),
            dot_rect.center(),
            1.0,
            Some(program.source),
            palette,
        );
        if let Some(pid) = pid {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.add(
                    egui::Label::new(
                        RichText::new(pid.to_string())
                            .monospace()
                            .size(10.0)
                            .color(palette.fg_faint),
                    )
                    .selectable(false),
                );
                let name_width = ui.available_width().max(10.0);
                super::style::truncated_label(ui, name.clone(), name_width, 14.0, false);
            });
        } else {
            let name_width = ui.available_width().max(10.0);
            super::style::truncated_label(ui, name.clone(), name_width, 14.0, false);
        }
    });
    if !program.note.is_empty() {
        child.horizontal(|ui| {
            ui.add_space(PROGRAM_DOT_WIDTH + PROGRAM_ROW_GAP);
            let note_width = ui.available_width().max(10.0);
            super::style::truncated_label(
                ui,
                RichText::new(program.note)
                    .size(10.5)
                    .color(palette.fg_faint),
                note_width,
                13.0,
                false,
            );
        });
    }

    let mut accessible = program.name.clone();
    if let Some(pid) = pid {
        accessible.push_str(&format!(", PID {pid}"));
    }
    if !program.note.is_empty() {
        accessible.push_str(", ");
        accessible.push_str(program.note);
    }
    response
        .widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, true, accessible.clone()));
    response.on_hover_text(program.hint.clone())
}
