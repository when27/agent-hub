//! The REA page: Reverse Engineer Anything (REA) status, managed updates, client registrations,
//! optional analysis providers and read-only file identification, with credit to its original creator.
//! The browser has the same page in `page/new-look/rea.js`.

use super::controls::{Button, Field};
use super::page::{self, show_head, show_lead, show_note, show_text, show_text_as};
use super::theme::{
    HEADING, LEAD_TITLE, Look, MEDIUM, MONO, SMALL, STRONG, TEXT, TextKind, layout,
};
use super::{icon, paint_text};
use crate::shell::rea::{IdentifyResult, Rea, client_rows, format_time, provider_rows};
use eframe::egui::{
    self, Color32, CornerRadius, CursorIcon, Frame, Margin, OpenUrl, Rect, Response, Role, Sense,
    Stroke, StrokeKind, Ui, Vec2, WidgetInfo, pos2, vec2,
};
use std::sync::Arc;

const MOST_WIDTH: f32 = 1120.0;
const SECTION_GAP: f32 = 22.0;
const FACT_MIN: f32 = 210.0;
const FACT_GAP: f32 = 10.0;
const FACT_PAD_X: f32 = 12.0;
const FACT_PAD_Y: f32 = 10.0;
const CREDIT_PAD_X: f32 = 18.0;
const CREDIT_PAD_Y: f32 = 16.0;
const CREDIT_ICON: f32 = 46.0;
const CREDIT_GAP: f32 = 14.0;
const VERSION_WIDTH: f32 = 132.0;
const CHECK_SIZE: f32 = 18.0;
const CHECK_GAP: f32 = 8.0;

/// What the page asks the window to do after a frame.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Refresh,
    Install {
        version: String,
        pin: bool,
        auto_update: bool,
    },
    Check,
    Update,
    Rollback,
    Remove,
    Settings {
        version: String,
        pin: bool,
        auto_update: bool,
    },
    Identify(String),
    Copy(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FactState {
    Plain,
    Ok,
    Warn,
    Off,
}

struct FactRow {
    label: &'static str,
    value: String,
    state: FactState,
}

#[derive(Default)]
pub struct Page {
    scroll: page::Scroll,
}

impl Page {
    pub fn show(&mut self, ui: &mut Ui, look: &Look, rea: &mut Rea) -> Option<Action> {
        let mut action = None;
        self.scroll.show(ui, "rea_page", MOST_WIDTH, |ui, _| {
            action = show_body(ui, look, rea);
        });
        action
    }
}

fn show_body(ui: &mut Ui, look: &Look, rea: &mut Rea) -> Option<Action> {
    let width = ui.available_width().max(1.0);
    let mut action = None;
    show_credit(ui, look, rea, width, &mut action);
    ui.add_space(SECTION_GAP);
    show_status(ui, look, rea, width, &mut action);
    ui.add_space(SECTION_GAP);
    show_providers(ui, look, rea, width);
    ui.add_space(SECTION_GAP);
    show_identify(ui, look, rea, width, &mut action);
    action
}

fn speak_rect(ui: &Ui, rect: Rect, text: &str, role: Role, salt: &str) {
    let id = ui.make_persistent_id(("rea-spoken", salt, text));
    ui.interact(rect, id, Sense::hover())
        .widget_info(|| WidgetInfo::labeled(role, true, text));
}

fn inline_text(ui: &mut Ui, text: &str, kind: TextKind, color: Color32) -> Rect {
    let word = layout(ui.painter(), text, kind, color, f32::INFINITY, 1);
    let (rect, _) = ui.allocate_exact_size(word.size(), Sense::hover());
    ui.interact(
        rect,
        ui.make_persistent_id(("rea-inline", text, rect.min.x as i32, rect.min.y as i32)),
        Sense::hover(),
    )
    .widget_info(|| WidgetInfo::labeled(Role::Label, true, text));
    paint_text(ui.painter(), rect.min.round(), word);
    rect
}

fn link(ui: &mut Ui, look: &Look, url: &str) -> Response {
    let word = layout(ui.painter(), url, TEXT, look.accent_line, f32::INFINITY, 1);
    let (rect, response) = ui.allocate_exact_size(word.size(), Sense::click());
    let response = response.on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| WidgetInfo::labeled(Role::Link, true, url));
    paint_text(ui.painter(), rect.min.round(), word);
    if response.hovered() {
        let y = rect.bottom() - 1.0;
        ui.painter().line_segment(
            [pos2(rect.left(), y), pos2(rect.right(), y)],
            Stroke::new(1.0, look.accent_line),
        );
    }
    if response.clicked() {
        ui.ctx().open_url(OpenUrl::new_tab(url));
    }
    response
}

fn show_credit(ui: &mut Ui, look: &Look, rea: &Rea, width: f32, action: &mut Option<Action>) {
    let credit = rea
        .loaded
        .data
        .as_ref()
        .map(|status| status.credit.clone())
        .unwrap_or_default();
    let frame = Frame::new()
        .fill(look.card)
        .stroke(Stroke::new(1.0, look.line))
        .corner_radius(8)
        .inner_margin(Margin::symmetric(CREDIT_PAD_X as i8, CREDIT_PAD_Y as i8));
    frame.show(ui, |ui| {
        ui.set_width((width - 2.0 * CREDIT_PAD_X).max(1.0));
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing = vec2(CREDIT_GAP, 0.0);
            let (badge, _) = ui.allocate_exact_size(Vec2::splat(CREDIT_ICON), Sense::hover());
            ui.painter().rect_filled(badge, 7, look.accent);
            ui.painter().rect_filled(
                Rect::from_min_size(badge.min, vec2(CREDIT_PAD_Y, CREDIT_PAD_Y)),
                0,
                look.card,
            );
            icon::REA_OPEN.paint(ui.painter(), badge.center(), 26.0, look.on_accent);
            let room = (ui.available_width()).max(1.0);
            ui.vertical(|ui| {
                ui.set_width(room);
                ui.spacing_mut().item_spacing.y = 6.0;
                show_text_as(ui, &credit.name, LEAD_TITLE, look.fg, Role::Heading);
                show_text(ui, &credit.line(), TEXT, look.fg2);
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing = vec2(6.0, 4.0);
                    ui.add_space(10.0);
                    inline_text(ui, "GitHub", STRONG, look.fg2);
                    link(ui, look, &credit.repo_url);
                    let copy_repo = Button::plain("Copy")
                        .with_icon(icon::COPY)
                        .small()
                        .named("Copy GitHub URL");
                    if copy_repo
                        .show(ui, look)
                        .on_hover_text("Copy GitHub URL")
                        .clicked()
                    {
                        *action = Some(Action::Copy(credit.repo_url.clone()));
                    }
                    ui.add_space(10.0);
                    inline_text(ui, "npm", STRONG, look.fg2);
                    inline_text(ui, &credit.npm_package, MONO, look.fg);
                    let copy_npm = Button::plain("Copy")
                        .with_icon(icon::COPY)
                        .small()
                        .named("Copy npm package");
                    if copy_npm
                        .show(ui, look)
                        .on_hover_text("Copy npm package")
                        .clicked()
                    {
                        *action = Some(Action::Copy(credit.npm_package.clone()));
                    }
                });
            });
        });
    });
}

fn fact_color(look: &Look, state: FactState) -> Color32 {
    match state {
        FactState::Plain => look.fg,
        FactState::Ok => look.done,
        FactState::Warn => look.warn,
        FactState::Off => look.fg3,
    }
}

fn show_fact_grid(ui: &mut Ui, look: &Look, width: f32, facts: &[FactRow]) {
    let columns = (((width + FACT_GAP) / (FACT_MIN + FACT_GAP)).floor() as usize).clamp(1, 5);
    let cell_width = ((width - (columns as f32 - 1.0) * FACT_GAP) / columns as f32).max(1.0);
    for (index, row) in facts.chunks(columns).enumerate() {
        let cells: Vec<(Arc<egui::Galley>, Arc<egui::Galley>)> = row
            .iter()
            .map(|fact| {
                let inner = cell_width - 2.0 * FACT_PAD_X;
                (
                    layout(ui.painter(), fact.label, SMALL, look.fg3, inner, 1),
                    layout(
                        ui.painter(),
                        &fact.value,
                        STRONG,
                        fact_color(look, fact.state),
                        inner,
                        usize::MAX,
                    ),
                )
            })
            .collect();
        let height = cells
            .iter()
            .map(|(label, value)| 2.0 * FACT_PAD_Y + label.size().y + 3.0 + value.size().y)
            .fold(0.0, f32::max);
        let (_, place) = ui.allocate_space(vec2(width, height));
        for (column, (fact, (label, value))) in row.iter().zip(&cells).enumerate() {
            let left = place.left() + column as f32 * (cell_width + FACT_GAP);
            let cell = Rect::from_min_size(pos2(left, place.top()), vec2(cell_width, height));
            ui.painter().rect(
                cell,
                6,
                look.card,
                Stroke::new(1.0, look.line),
                StrokeKind::Inside,
            );
            let inner_left = cell.left() + FACT_PAD_X;
            let label_rect =
                Rect::from_min_size(pos2(inner_left, cell.top() + FACT_PAD_Y), label.size());
            let value_rect =
                Rect::from_min_size(pos2(inner_left, label_rect.bottom() + 3.0), value.size());
            speak_rect(
                ui,
                label_rect,
                fact.label,
                Role::Label,
                &format!("{}-{}", fact.label, column),
            );
            speak_rect(
                ui,
                value_rect,
                &fact.value,
                Role::Label,
                &format!("{}-{}", fact.label, column),
            );
            paint_text(ui.painter(), label_rect.min.round(), label.clone());
            paint_text(ui.painter(), value_rect.min.round(), value.clone());
        }
        if index + 1 < facts.chunks(columns).len() {
            ui.add_space(FACT_GAP);
        }
    }
}

fn show_status(ui: &mut Ui, look: &Look, rea: &mut Rea, width: f32, action: &mut Option<Action>) {
    let refresh = Button::quiet("Refresh").with_icon(icon::REFRESH);
    let refresh_width = refresh.size(ui).x;
    show_head(ui, look, "Status & managed updates", refresh_width, |ui| {
        ui.add_enabled_ui(!rea.loaded.is_loading, |ui| {
            if refresh
                .show(ui, look)
                .on_hover_text("Read the REA status again")
                .clicked()
            {
                *action = Some(Action::Refresh);
            }
        });
    });

    let note = if let Some(error) = &rea.loaded.error {
        format!("Could not read REA status: {error}")
    } else if rea.loaded.is_loading && rea.loaded.data.is_none() {
        "Reading REA status…".to_owned()
    } else {
        String::new()
    };
    if !note.is_empty() {
        show_text(
            ui,
            &note,
            TEXT,
            if rea.loaded.error.is_some() {
                look.failed
            } else {
                look.fg2
            },
        );
    }

    let data = rea.loaded.data.as_ref();
    let installed = data.is_some_and(|status| status.installed());
    let status_fact = if let Some(active) = data.and_then(|status| status.active_version.as_ref()) {
        (format!("Installed v{active}"), FactState::Ok)
    } else {
        ("Not installed".to_owned(), FactState::Off)
    };
    let managed = match data {
        Some(status) => (
            status.managed_word().to_owned(),
            match status.managed_by.as_str() {
                "hub" => FactState::Ok,
                "user" => FactState::Warn,
                _ => FactState::Off,
            },
        ),
        None => ("None".to_owned(), FactState::Off),
    };
    let previous = data
        .and_then(|status| status.previous_version.as_ref())
        .map(|version| format!("v{version}"))
        .unwrap_or_else(|| "None".to_owned());
    let (node_text, node_state) = match data.and_then(|status| status.node.as_ref()) {
        Some(node) => (
            data.map(|status| status.node_word()).unwrap_or_default(),
            if node.ok {
                FactState::Ok
            } else {
                FactState::Warn
            },
        ),
        None => ("Unknown".to_owned(), FactState::Plain),
    };
    let (auto_text, auto_state) = match data {
        Some(status) => (
            status.auto_update_word().to_owned(),
            if status.pinned_version.is_some() {
                FactState::Plain
            } else if !status.auto_update {
                FactState::Off
            } else {
                FactState::Ok
            },
        ),
        None => ("Daily".to_owned(), FactState::Plain),
    };
    let facts = [
        FactRow {
            label: "Status",
            value: status_fact.0,
            state: status_fact.1,
        },
        FactRow {
            label: "Managed by",
            value: managed.0,
            state: managed.1,
        },
        FactRow {
            label: "Previous version",
            value: previous,
            state: FactState::Plain,
        },
        FactRow {
            label: "Node runtime",
            value: node_text,
            state: node_state,
        },
        FactRow {
            label: "Auto-update",
            value: auto_text,
            state: auto_state,
        },
    ];
    ui.add_space(12.0);
    show_fact_grid(ui, look, width, &facts);

    if let Some(status) = data {
        let review = status.pending_review_text();
        if !review.is_empty() {
            show_notice_colored(ui, look, icon::STOPPED, &review, look.warn);
        }
        if let Some(error) = &status.last_error {
            show_notice_colored(ui, look, icon::FAILED, error, look.failed);
        }
    }
    if let Some(note) = &rea.action_note {
        ui.add_space(6.0);
        show_text(ui, note, TEXT, look.fg2);
    }
    if let Some(error) = &rea.action_error {
        ui.add_space(6.0);
        show_text(ui, error, TEXT, look.failed);
    }

    ui.add_space(14.0);
    let line_top = ui.cursor().min;
    ui.painter().rect_filled(
        Rect::from_min_size(line_top.round(), vec2(width, 1.0)),
        0,
        look.line,
    );
    ui.add_space(14.0);

    let busy = rea.busy.is_some() || rea.loaded.is_loading;
    ui.add_enabled_ui(!busy, |ui| {
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(14.0, 10.0);
            ui.vertical(|ui| {
                ui.spacing_mut().item_spacing.y = 4.0;
                show_text(ui, "Version", SMALL, look.fg2);
                let response = Field::new("REA version", &mut rea.version_input)
                    .hint(crate::shell::rea::DEFAULT_VERSION)
                    .width(VERSION_WIDTH)
                    .show(ui, look);
                if response.changed() {
                    rea.version_edited = true;
                }
            });
            let pin_changed = checkbox(ui, look, &mut rea.pin, "Pin version");
            let auto_changed = checkbox(ui, look, &mut rea.auto_update, "Daily auto-update");
            let _ = (pin_changed, auto_changed);
        });
    });

    let version = rea.version_input.trim().to_owned();
    let busy = rea.busy.is_some() || rea.loaded.is_loading;
    ui.add_space(10.0);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(8.0, 8.0);
        if !installed {
            ui.add_enabled_ui(!busy, |ui| {
                if Button::main("Install")
                    .with_icon(icon::PLUS)
                    .show(ui, look)
                    .on_hover_text("Install this exact REA version")
                    .clicked()
                {
                    *action = Some(Action::Install {
                        version: version.clone(),
                        pin: rea.pin,
                        auto_update: rea.auto_update,
                    });
                }
            });
        }
        if installed {
            ui.add_enabled_ui(!busy, |ui| {
                if Button::main("Update")
                    .with_icon(icon::UPDATE)
                    .show(ui, look)
                    .on_hover_text("Install the newest stable REA version")
                    .clicked()
                {
                    *action = Some(Action::Update);
                }
            });
        }
        ui.add_enabled_ui(!busy && installed, |ui| {
            if Button::plain("Check updates")
                .with_icon(icon::REFRESH)
                .show(ui, look)
                .on_hover_text("Ask npm for the newest stable REA release")
                .clicked()
            {
                *action = Some(Action::Check);
            }
        });
        if let Some(status) = data
            && status.previous_version.is_some()
        {
            ui.add_enabled_ui(!busy, |ui| {
                if Button::plain("Rollback")
                    .with_icon(icon::RESET)
                    .show(ui, look)
                    .on_hover_text("Switch back to the previous REA version")
                    .clicked()
                {
                    *action = Some(Action::Rollback);
                }
            });
        }
        let can_remove = installed
            || data.is_some_and(|status| status.managed_by != "none")
            || data.is_some_and(|status| !status.registrations.is_empty());
        if can_remove {
            ui.add_enabled_ui(!busy, |ui| {
                let button = if rea.remove_armed {
                    Button::warning("Remove for good?").with_icon(icon::TRASH)
                } else {
                    Button::quiet("Remove").with_icon(icon::TRASH)
                };
                if button
                    .show(ui, look)
                    .on_hover_text("Remove REA and the registrations Harness Hub made")
                    .clicked()
                {
                    if rea.remove_armed {
                        rea.remove_armed = false;
                        *action = Some(Action::Remove);
                    } else {
                        rea.remove_armed = true;
                        ui.ctx().request_repaint();
                    }
                }
            });
        }
        ui.add_enabled_ui(!busy, |ui| {
            if Button::plain("Save settings")
                .with_icon(icon::CHECK)
                .show(ui, look)
                .on_hover_text("Save the version, pin and auto-update choices")
                .clicked()
            {
                *action = Some(Action::Settings {
                    version: version.clone(),
                    pin: rea.pin,
                    auto_update: rea.auto_update,
                });
            }
        });
    });
}

fn show_notice_colored(
    ui: &mut Ui,
    look: &Look,
    symbol: super::theme::Icon,
    text: &str,
    color: Color32,
) {
    ui.add_space(8.0);
    let width = ui.available_width();
    let left = 13.0 + 17.0 + 9.0;
    let room = (width - left - 13.0).max(1.0);
    let words = layout(ui.painter(), text, MEDIUM, color, room, usize::MAX);
    let (_, place) = ui.allocate_space(vec2(width, words.size().y + 18.0));
    speak_rect(ui, place, text, Role::Label, "notice");
    ui.painter().rect(
        place,
        6,
        look.card,
        Stroke::new(1.0, color),
        StrokeKind::Inside,
    );
    symbol.paint(
        ui.painter(),
        pos2(place.left() + 13.0 + 17.0 / 2.0, place.center().y),
        17.0,
        color,
    );
    paint_text(
        ui.painter(),
        pos2(
            place.left() + left,
            (place.center().y - words.size().y / 2.0).round(),
        ),
        words,
    );
}

fn checkbox(ui: &mut Ui, look: &Look, value: &mut bool, label: &str) -> bool {
    let width = CHECK_SIZE + CHECK_GAP + layout_outside(ui, label).size().x;
    let (rect, response) =
        ui.allocate_exact_size(vec2(width, CHECK_SIZE.max(18.0)), Sense::click());
    let response = response.on_hover_cursor(CursorIcon::PointingHand);
    response.widget_info(|| WidgetInfo::selected(Role::CheckBox, ui.is_enabled(), *value, label));
    let clicked = response.clicked();
    if clicked && ui.is_enabled() {
        *value = !*value;
        ui.ctx().request_repaint();
    }
    let mark = Rect::from_min_size(
        pos2(rect.left(), rect.center().y - CHECK_SIZE / 2.0),
        Vec2::splat(CHECK_SIZE),
    );
    let is_lit = response.hovered() && ui.is_enabled();
    let (fill, border) = if *value {
        (
            if is_lit {
                look.accent_hover
            } else {
                look.accent
            },
            Stroke::new(1.0, look.accent_line),
        )
    } else {
        (
            look.inset,
            Stroke::new(1.0, if is_lit { look.fg3 } else { look.strong }),
        )
    };
    ui.painter().rect(
        mark,
        CornerRadius::same(4),
        fill,
        border,
        StrokeKind::Inside,
    );
    if *value {
        icon::CHECK.paint(ui.painter(), mark.center().round(), 12.0, look.on_accent);
    }
    let word = layout_outside(ui, label);
    paint_text(
        ui.painter(),
        pos2(
            mark.right() + CHECK_GAP,
            (rect.center().y - word.size().y / 2.0).round(),
        ),
        word,
    );
    clicked
}

fn layout_outside(ui: &Ui, text: &str) -> Arc<egui::Galley> {
    layout(
        ui.painter(),
        text,
        MEDIUM,
        ui.visuals().text_color(),
        f32::INFINITY,
        1,
    )
}

fn pill(ui: &mut Ui, look: &Look, text: &str, state: &str) {
    let color = match state {
        "ok" => look.done,
        "warn" => look.warn,
        _ => look.fg3,
    };
    let word = layout(ui.painter(), text, SMALL, color, f32::INFINITY, 1);
    let size = vec2(word.size().x + 14.0, word.size().y + 2.0);
    let (rect, response) = ui.allocate_exact_size(size, Sense::hover());
    response.widget_info(|| WidgetInfo::labeled(Role::Label, true, text));
    ui.painter().rect_filled(rect, 4, look.inset);
    paint_text(
        ui.painter(),
        pos2(rect.left() + 7.0, rect.center().y - word.size().y / 2.0).round(),
        word,
    );
}

fn show_providers(ui: &mut Ui, look: &Look, rea: &Rea, width: f32) {
    show_head(ui, look, "Registrations & analysis providers", 0.0, |_| ());
    let status = rea.loaded.data.as_ref();
    ui.add_space(12.0);
    show_text_as(ui, "Client registrations", HEADING, look.fg, Role::Heading);
    show_lead(
        ui,
        look,
        "Harness Hub can register REA with DeepSeek Harness, Codex and Claude Code. Existing user-managed servers stay untouched.",
    );
    ui.add_space(4.0);
    for row in client_rows(status) {
        let line_top = ui.cursor().min;
        ui.painter().rect_filled(
            Rect::from_min_size(line_top.round(), vec2(width, 1.0)),
            0,
            look.line,
        );
        ui.add_space(7.0);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(10.0, 4.0);
            inline_text(ui, &row.name, STRONG, look.fg);
            pill(ui, look, row.status, row.state);
        });
        if !row.detail.is_empty() {
            show_text(ui, &row.detail, SMALL, look.fg3);
        }
        ui.add_space(7.0);
    }
    ui.add_space(14.0);
    show_text_as(ui, "Analysis providers", HEADING, look.fg, Role::Heading);
    show_lead(
        ui,
        look,
        "Missing optional providers only disable the tasks that need them. Other REA capabilities keep working.",
    );
    let providers = provider_rows(status);
    if providers.is_empty() {
        show_note(ui, look, "No analysis providers were reported yet.", false);
    } else {
        ui.add_space(4.0);
        for provider in providers {
            let line_top = ui.cursor().min;
            ui.painter().rect_filled(
                Rect::from_min_size(line_top.round(), vec2(width, 1.0)),
                0,
                look.line,
            );
            ui.add_space(7.0);
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = vec2(10.0, 4.0);
                inline_text(ui, &provider.id, STRONG, look.fg);
                pill(ui, look, provider.status, provider.state);
            });
            ui.add_space(7.0);
        }
    }
}

fn show_identify(ui: &mut Ui, look: &Look, rea: &mut Rea, width: f32, action: &mut Option<Action>) {
    show_head(ui, look, "Identify a file (read-only)", 0.0, |_| ());
    show_lead(
        ui,
        look,
        "REA reads the file, hashes it and reports what it is. It never changes the file.",
    );
    let installed = rea
        .loaded
        .data
        .as_ref()
        .is_some_and(|status| status.installed());
    let busy = rea.identify_busy;
    ui.add_space(12.0);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(12.0, 10.0);
        ui.vertical(|ui| {
            ui.spacing_mut().item_spacing.y = 4.0;
            show_text(ui, "File path", SMALL, look.fg2);
            let field_width = (width - 180.0).clamp(180.0, 720.0);
            ui.add_enabled_ui(!busy, |ui| {
                let _ = Field::new("File path to identify", &mut rea.file_path)
                    .hint("C:/work/sample.bin")
                    .width(field_width)
                    .show(ui, look);
            });
        });
        let can_identify = installed && !busy && !rea.file_path.trim().is_empty();
        ui.add_enabled_ui(can_identify, |ui| {
            if Button::main("Identify file")
                .with_icon(icon::SEARCH)
                .show(ui, look)
                .clicked()
            {
                *action = Some(Action::Identify(rea.file_path.trim().to_owned()));
            }
        });
    });
    if !installed {
        show_notice_colored(
            ui,
            look,
            icon::STOPPED,
            "REA is not installed yet. Install it above to identify files. Identification only reads the file and never changes it.",
            look.fg3,
        );
    }
    if let Some(error) = &rea.identify_error {
        ui.add_space(6.0);
        show_text(ui, error, TEXT, look.failed);
    }
    if let Some(result) = &rea.identify {
        show_identify_result(ui, look, result, width, action);
    }
    show_history(ui, look, rea);
}

fn show_identify_result(
    ui: &mut Ui,
    look: &Look,
    result: &IdentifyResult,
    width: f32,
    action: &mut Option<Action>,
) {
    ui.add_space(16.0);
    let frame = Frame::new()
        .fill(look.card)
        .stroke(Stroke::new(1.0, look.line))
        .corner_radius(8)
        .inner_margin(Margin::same(14));
    frame.show(ui, |ui| {
        ui.set_width((width - 28.0).max(1.0));
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(10.0, 6.0);
            inline_text(ui, &result.file_type, HEADING, look.fg);
            if result.cached {
                let word = layout(
                    ui.painter(),
                    "Cached",
                    SMALL,
                    look.on_accent,
                    f32::INFINITY,
                    1,
                );
                let size = vec2(word.size().x + 14.0, word.size().y + 2.0);
                let (rect, response) = ui.allocate_exact_size(size, Sense::hover());
                response.widget_info(|| WidgetInfo::labeled(Role::Label, true, "Cached"));
                ui.painter().rect_filled(rect, 4, look.accent);
                paint_text(
                    ui.painter(),
                    pos2(rect.left() + 7.0, rect.center().y - word.size().y / 2.0).round(),
                    word,
                );
            }
            if !result.file_path.is_empty() {
                inline_text(ui, &result.file_path, MONO, look.fg3);
            }
            if Button::plain("Copy JSON")
                .with_icon(icon::COPY)
                .small()
                .show(ui, look)
                .on_hover_text("Copy this identification result as JSON")
                .clicked()
            {
                *action = Some(Action::Copy(result.json.clone()));
            }
        });
        ui.add_space(10.0);
        result_fact(ui, look, "File type", &result.file_type);
        result_line_shell(ui, look, "SHA-256", |ui| {
            let hash = if result.input_hash.is_empty() {
                "Not available"
            } else {
                &result.input_hash
            };
            let word = layout(ui.painter(), hash, MONO, look.fg, f32::INFINITY, usize::MAX);
            let (rect, response) = ui.allocate_exact_size(word.size(), Sense::hover());
            response.widget_info(|| WidgetInfo::labeled(Role::Label, true, hash));
            paint_text(ui.painter(), rect.min.round(), word);
            let copy = Button::icon(icon::COPY, "Copy SHA-256 hash").small();
            if copy
                .show(ui, look)
                .on_hover_text("Copy SHA-256 hash")
                .clicked()
            {
                *action = Some(Action::Copy(result.input_hash.clone()));
            }
        });
        result_fact(ui, look, "REA & provider versions", &result.versions_text());
        result_group(ui, look, "Observations", &result.observations);
        result_group(ui, look, "Evidence references", &result.evidence);
        result_group(ui, look, "Warnings", &result.warnings);
        result_group(
            ui,
            look,
            "Unresolved questions",
            &result.unresolved_questions,
        );
    });
}

fn result_line_shell(ui: &mut Ui, look: &Look, label: &str, value: impl FnOnce(&mut Ui)) {
    let line_top = ui.cursor().min;
    let width = ui.available_width();
    ui.painter().rect_filled(
        Rect::from_min_size(line_top.round(), vec2(width, 1.0)),
        0,
        look.line,
    );
    ui.add_space(6.0);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing = vec2(10.0, 6.0);
        ui.add_space(4.0);
        let _ = inline_text(ui, label, SMALL, look.fg3);
        ui.add_space(120.0_f32.min(ui.available_width() * 0.25));
        value(ui);
    });
    ui.add_space(6.0);
}

fn result_fact(ui: &mut Ui, look: &Look, label: &str, value: &str) {
    result_line_shell(ui, look, label, |ui| {
        inline_text(ui, value, TEXT, look.fg);
    });
}

fn result_group(ui: &mut Ui, look: &Look, title: &str, items: &[String]) {
    ui.add_space(14.0);
    show_text_as(ui, title, HEADING, look.fg, Role::Heading);
    if items.is_empty() {
        show_note(ui, look, "None reported.", false);
        return;
    }
    ui.add_space(4.0);
    for item in items {
        show_text(ui, &format!("• {item}"), TEXT, look.fg2);
        ui.add_space(3.0);
    }
}

fn show_history(ui: &mut Ui, look: &Look, rea: &Rea) {
    let history = rea.history();
    if history.is_empty() {
        return;
    }
    ui.add_space(16.0);
    show_text_as(
        ui,
        "Recent identifications",
        HEADING,
        look.fg,
        Role::Heading,
    );
    ui.add_space(6.0);
    let width = ui.available_width();
    for entry in history {
        let line_top = ui.cursor().min;
        ui.painter().rect_filled(
            Rect::from_min_size(line_top.round(), vec2(width, 1.0)),
            0,
            look.line,
        );
        ui.add_space(7.0);
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing = vec2(12.0, 4.0);
            inline_text(ui, &entry.file_name, STRONG, look.fg);
            let detail = if !entry.ok {
                if entry.error.is_empty() {
                    "Identification failed.".to_owned()
                } else {
                    entry.error.clone()
                }
            } else {
                let mut parts = vec![if entry.file_type.is_empty() {
                    "unknown".to_owned()
                } else {
                    entry.file_type.clone()
                }];
                parts.push(if entry.cached { "cached" } else { "fresh" }.to_owned());
                if let Some(count) = entry.observation_count {
                    parts.push(format!("{count} observations"));
                }
                if let Some(count) = entry.warning_count
                    && count > 0
                {
                    parts.push(format!("{count} warnings"));
                }
                parts.join(" · ")
            };
            inline_text(
                ui,
                &detail,
                SMALL,
                if entry.ok { look.fg2 } else { look.warn },
            );
            let time = format_time(entry.at);
            if !time.is_empty() {
                inline_text(ui, &time, MONO, look.fg3);
            }
        });
        ui.add_space(7.0);
    }
}
