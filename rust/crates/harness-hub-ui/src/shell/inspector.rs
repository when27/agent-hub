//! The resizable right panel: details of the selected chat or helper.

use super::logic;
use super::style;
use crate::state::{Call, Item, Node};
use crate::theme::Palette;
use eframe::egui;
use eframe::egui::{Color32, CornerRadius, Layout, Margin, RichText, ScrollArea, Stroke};
use hub_protocol::{EndStatus, ItemKind};
use std::collections::HashSet;
use std::time::Duration;

pub const INSPECTOR_WIDTH: f32 = 380.0;
pub const INSPECTOR_MIN_WIDTH: f32 = 280.0;
pub const INSPECTOR_MAX_WIDTH: f32 = 720.0;
/// Width of the label column, so all values start at the same place.
const LABEL_WIDTH: f32 = 64.0;
/// How often the running time of the shown helper is drawn again.
const ELAPSED_TICK: Duration = Duration::from_secs(1);

/// Longer texts are drawn up to this many characters, with a "Show all" button.
pub const PREVIEW_CHARS: usize = 800;

#[derive(Debug, Default)]
pub struct InspectorAction {
    pub close: bool,
}

pub enum InspectorTarget<'a> {
    Chat { id: &'a str, node: &'a Node },
    Helper { id: &'a str, call: &'a Call },
}

impl InspectorTarget<'_> {
    pub fn id(&self) -> &str {
        match self {
            Self::Chat { id, .. } => id,
            Self::Helper { id, .. } => id,
        }
    }
}

/// Interaction state that outlives a frame.
#[derive(Debug, Default)]
pub struct InspectorState {
    thinking_open: HashSet<String>,
    expanded: HashSet<String>,
    shown: Option<String>,
    /// Bumped on every switch, so each node's scroll areas start fresh at the bottom.
    generation: u64,
}

impl InspectorState {
    fn begin(&mut self, id: &str) {
        if self.shown.as_deref() != Some(id) {
            self.shown = Some(id.to_owned());
            self.expanded.clear();
            self.generation = self.generation.wrapping_add(1);
        }
    }

    /// Nothing is selected any more, so even the same node starts fresh at the bottom next time.
    pub fn close(&mut self) {
        self.shown = None;
    }
}

pub fn panel(
    ui: &mut egui::Ui,
    palette: &Palette,
    target: InspectorTarget<'_>,
    now_ms: f64,
    state: &mut InspectorState,
) -> InspectorAction {
    let id = target.id().to_owned();
    state.begin(&id);
    let mut close = false;
    egui::Panel::right("inspector")
        .resizable(true)
        .default_size(INSPECTOR_WIDTH)
        .min_size(INSPECTOR_MIN_WIDTH)
        .max_size(INSPECTOR_MAX_WIDTH)
        .frame(
            egui::Frame::new()
                .fill(palette.surface)
                .inner_margin(Margin::ZERO),
        )
        .show(ui, |ui| {
            close = contents(ui, palette, &target, now_ms, state);
        });
    InspectorAction { close }
}

fn contents(
    ui: &mut egui::Ui,
    palette: &Palette,
    target: &InspectorTarget<'_>,
    now_ms: f64,
    state: &mut InspectorState,
) -> bool {
    match target {
        InspectorTarget::Chat { node, .. } => {
            let close = header(
                ui,
                palette,
                "architect",
                "The Architect",
                palette.role_architect,
            );
            ui.separator();
            ScrollArea::vertical()
                .id_salt(("inspector_scroll", target.id(), state.generation))
                .auto_shrink([false, false])
                .stick_to_bottom(true)
                .show(ui, |ui| {
                    padded(ui, |ui| chat_contents(ui, palette, node, state));
                });
            close
        }
        InspectorTarget::Helper { call, .. } => {
            let call = *call;
            let role = logic::call_role(call);
            let title = logic::format_call_title(call);
            let close = header(ui, palette, role, &title, style::role_color(palette, role));
            ui.separator();
            ScrollArea::vertical()
                .id_salt(("inspector_scroll", target.id(), state.generation))
                .auto_shrink([false, false])
                .stick_to_bottom(true)
                .show(ui, |ui| {
                    padded(ui, |ui| helper_contents(ui, palette, call, now_ms, state));
                });
            close
        }
    }
}

fn padded(ui: &mut egui::Ui, add_contents: impl FnOnce(&mut egui::Ui)) {
    egui::Frame::new()
        .inner_margin(Margin {
            left: 14,
            right: 14,
            top: 10,
            bottom: 20,
        })
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add_contents(ui);
        });
}

fn header(
    ui: &mut egui::Ui,
    palette: &Palette,
    role: &str,
    title: &str,
    role_color: Color32,
) -> bool {
    let mut close = false;
    egui::Frame::new()
        .inner_margin(Margin {
            left: 14,
            right: 10,
            top: 10,
            bottom: 8,
        })
        .show(ui, |ui| {
            ui.horizontal_top(|ui| {
                let text_width = (ui.available_width() - 64.0).max(60.0);
                ui.allocate_ui_with_layout(
                    egui::vec2(text_width, 0.0),
                    Layout::top_down(egui::Align::Min),
                    |ui| {
                        // Without this the column shrinks to its text and the button moves next to it.
                        ui.set_min_width(text_width);
                        ui.add(
                            egui::Label::new(
                                RichText::new(format!("«{role}»"))
                                    .monospace()
                                    .size(11.0)
                                    .strong()
                                    .color(role_color),
                            )
                            .selectable(false),
                        );
                        ui.add(
                            egui::Label::new(
                                RichText::new(title).size(14.5).strong().color(palette.fg),
                            )
                            .wrap()
                            .selectable(true),
                        );
                    },
                );
                if ui
                    .add(egui::Button::new(RichText::new("Close").size(11.5)))
                    .on_hover_text("Close (Esc)")
                    .clicked()
                {
                    close = true;
                }
            });
        });
    close
}

fn chat_contents(ui: &mut egui::Ui, palette: &Palette, node: &Node, state: &mut InspectorState) {
    meta_row(ui, palette, "Harness", dash(&node.subtitle));
    meta_row(ui, palette, "Model", dash(&node.model));
    meta_row(ui, palette, "Effort", dash(&node.effort));
    let folder = if !node.folder_full.is_empty() {
        &node.folder_full
    } else {
        &node.folder
    };
    meta_row(ui, palette, "Folder", dash(folder));
    meta_row(ui, palette, "Status", dash(&node.status_text));
    let tasks = node.steps.max(0.0).trunc() as i64;
    meta_row(ui, palette, "Tasks", &tasks.to_string());

    if !node.prompt.is_empty() {
        ui.add_space(10.0);
        section_label(ui, palette, "Last prompt");
        text_box(ui, palette.surface_subtle, palette.border, |ui| {
            long_text(
                ui,
                &mut state.expanded,
                format!("session_prompt:{}", node.id),
                &node.prompt,
                12.5,
                palette.fg,
                false,
            );
        });
    }
}

fn helper_contents(
    ui: &mut egui::Ui,
    palette: &Palette,
    call: &Call,
    now_ms: f64,
    state: &mut InspectorState,
) {
    let status = logic::call_status_label(call);
    let elapsed = crate::state::format_elapsed(
        call.info.started,
        call.end.as_ref().map(|end| end.at),
        now_ms,
    );
    meta_row(ui, palette, "Status", status);
    meta_row(ui, palette, "Elapsed", &elapsed);
    if call.end.is_none() {
        // The canvas only keeps time for the nodes it shows, and this one may be scrolled away.
        ui.ctx().request_repaint_after(ELAPSED_TICK);
    }
    meta_row(
        ui,
        palette,
        "Model",
        dash(call.info.model.as_deref().unwrap_or("")),
    );
    meta_row(
        ui,
        palette,
        "Effort",
        dash(call.info.effort.as_deref().unwrap_or("")),
    );
    meta_row(
        ui,
        palette,
        "Access",
        dash(logic::access_label(call.info.read_only)),
    );
    meta_row(ui, palette, "Folder", dash(&call.info.folder));
    ui.add_space(10.0);

    if !call.info.prompt.is_empty() {
        if section_head(ui, palette, "Prompt") {
            ui.ctx().copy_text(call.info.prompt.clone());
        }
        text_box(ui, palette.surface_subtle, palette.border, |ui| {
            long_text(
                ui,
                &mut state.expanded,
                format!("prompt:{}", call.id),
                &call.info.prompt,
                12.5,
                palette.fg,
                false,
            );
        });
        ui.add_space(10.0);
    }

    let hidden_last = logic::has_hidden_last_text(call);
    let shown_items = if hidden_last {
        &call.items[..call.items.len().saturating_sub(1)]
    } else {
        &call.items[..]
    };
    section_label(ui, palette, &format!("Steps ({})", shown_items.len()));
    if shown_items.is_empty() {
        let empty_text = if call.end.is_some() {
            "No steps recorded."
        } else {
            "Waiting for steps…"
        };
        boxed_note(ui, palette, empty_text);
    } else {
        for item in shown_items {
            step(ui, palette, call, item, state);
            ui.add_space(5.0);
        }
    }

    if let Some(end) = &call.end {
        ui.add_space(4.0);
        let failed = !end.error.is_empty() || end.status != EndStatus::Done;
        if !end.answer.is_empty() {
            if section_head(ui, palette, "Answer") {
                ui.ctx().copy_text(end.answer.clone());
            }
            answer_box(ui, palette, state, call, &end.answer);
        } else if failed {
            section_label(ui, palette, logic::end_status_label(end.status));
            let text = if end.error.is_empty() {
                format!("Call {}.", logic::end_status_label(end.status))
            } else {
                end.error.clone()
            };
            text_box(
                ui,
                palette.status_failed_bg,
                palette.status_failed_border,
                |ui| {
                    long_text(
                        ui,
                        &mut state.expanded,
                        format!("end_error:{}", call.id),
                        &text,
                        12.5,
                        palette.status_failed,
                        false,
                    );
                },
            );
        }
    }
}

fn step(
    ui: &mut egui::Ui,
    palette: &Palette,
    call: &Call,
    item: &Item,
    state: &mut InspectorState,
) {
    match item.kind {
        ItemKind::Thinking => thinking_step(ui, palette, call, item, state),
        ItemKind::Tool => tool_step(ui, palette, call, item, state),
        ItemKind::Error => error_step(ui, palette, call, item, state),
        ItemKind::Text => {
            long_text(
                ui,
                &mut state.expanded,
                format!("text:{}:{}", call.id, item.key),
                &item.text,
                12.5,
                palette.fg,
                false,
            );
        }
    }
}

fn thinking_step(
    ui: &mut egui::Ui,
    palette: &Palette,
    call: &Call,
    item: &Item,
    state: &mut InspectorState,
) {
    let key = format!("{}:{}", call.id, item.key);
    let open = state.thinking_open.contains(&key);
    let label = if open {
        "Hide thinking".to_owned()
    } else {
        let line = logic::first_line(&item.text);
        if line.is_empty() {
            "Show thinking".to_owned()
        } else {
            let (short, cut) = logic::preview_chars(line, 96);
            if cut {
                format!("Show thinking · {short}…")
            } else {
                format!("Show thinking · {short}")
            }
        }
    };
    let mut toggle = false;
    egui::Frame::new()
        .fill(palette.surface_subtle)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(4))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let button_width = ui.available_width();
            if ui
                .add(
                    egui::Button::new(RichText::new(&label).size(11.5).color(palette.fg_muted))
                        .frame(false)
                        .min_size(egui::vec2(button_width, 24.0)),
                )
                .on_hover_text("Toggle thinking")
                .clicked()
            {
                toggle = true;
            }
            if open {
                ui.separator();
                egui::Frame::new()
                    .inner_margin(Margin {
                        left: 9,
                        right: 9,
                        top: 6,
                        bottom: 8,
                    })
                    .show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        long_text(
                            ui,
                            &mut state.expanded,
                            format!("thinking:{}:{}", call.id, item.key),
                            &item.text,
                            12.0,
                            palette.fg_muted,
                            false,
                        );
                    });
            }
        });
    if toggle {
        if open {
            state.thinking_open.remove(&key);
        } else {
            state.thinking_open.insert(key);
        }
        ui.ctx().request_repaint();
    }
}

fn tool_step(
    ui: &mut egui::Ui,
    palette: &Palette,
    call: &Call,
    item: &Item,
    state: &mut InspectorState,
) {
    let state_label = logic::tool_state_label(item.state, call.end.is_some());
    let failed = state_label == "failed";
    let text_color = if failed {
        palette.status_failed
    } else {
        palette.fg
    };
    let state_color = if failed {
        palette.status_failed
    } else {
        palette.fg_faint
    };
    let detail_color = if failed {
        palette.status_failed
    } else {
        palette.fg_muted
    };
    egui::Frame::new()
        .fill(if failed {
            palette.status_failed_bg
        } else {
            palette.surface
        })
        .stroke(Stroke::new(
            1.0,
            if failed {
                palette.status_failed_border
            } else {
                palette.border
            },
        ))
        .corner_radius(CornerRadius::same(4))
        .inner_margin(Margin::symmetric(8, 5))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                let name = if item.text.is_empty() {
                    "(tool)".to_owned()
                } else {
                    item.text.clone()
                };
                let name_width = (ui.available_width() - 54.0).max(20.0);
                style::truncated_label(
                    ui,
                    RichText::new(name).monospace().size(11.5).color(text_color),
                    name_width,
                    16.0,
                );
                ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.add(
                        egui::Label::new(
                            RichText::new(state_label)
                                .size(10.5)
                                .strong()
                                .color(state_color),
                        )
                        .selectable(false),
                    );
                });
            });
            if !item.detail.is_empty() {
                long_text(
                    ui,
                    &mut state.expanded,
                    format!("detail:{}:{}", call.id, item.key),
                    &item.detail,
                    11.0,
                    detail_color,
                    true,
                );
            }
        });
}

fn error_step(
    ui: &mut egui::Ui,
    palette: &Palette,
    call: &Call,
    item: &Item,
    state: &mut InspectorState,
) {
    let text = if item.detail.is_empty() {
        item.text.clone()
    } else if item.text.is_empty() {
        item.detail.clone()
    } else {
        format!("{}\n{}", item.text, item.detail)
    };
    text_box(
        ui,
        palette.status_failed_bg,
        palette.status_failed_border,
        |ui| {
            long_text(
                ui,
                &mut state.expanded,
                format!("error:{}:{}", call.id, item.key),
                &text,
                12.0,
                palette.status_failed,
                false,
            );
        },
    );
}

fn section_head(ui: &mut egui::Ui, palette: &Palette, title: &str) -> bool {
    let mut copy = false;
    ui.horizontal(|ui| {
        section_label(ui, palette, title);
        ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
            if ui
                .add(egui::Button::new(RichText::new("Copy").size(11.0)).small())
                .on_hover_text("Copy to clipboard")
                .clicked()
            {
                copy = true;
            }
        });
    });
    copy
}

fn section_label(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    ui.add(
        egui::Label::new(
            RichText::new(text.to_uppercase())
                .size(11.0)
                .strong()
                .color(palette.fg_faint),
        )
        .selectable(false),
    );
}

fn meta_row(ui: &mut egui::Ui, palette: &Palette, key: &str, value: &str) {
    ui.horizontal_top(|ui| {
        ui.allocate_ui_with_layout(
            egui::vec2(LABEL_WIDTH, 0.0),
            Layout::top_down(egui::Align::Min),
            |ui| {
                ui.set_min_width(LABEL_WIDTH);
                ui.add(
                    egui::Label::new(RichText::new(key).size(12.0).color(palette.fg_faint))
                        .selectable(false),
                );
            },
        );
        let value_width = ui.available_width().max(24.0);
        ui.allocate_ui_with_layout(
            egui::vec2(value_width, 0.0),
            Layout::top_down(egui::Align::Min),
            |ui| {
                ui.add(
                    egui::Label::new(
                        RichText::new(value)
                            .monospace()
                            .size(11.5)
                            .color(palette.fg),
                    )
                    .wrap()
                    .selectable(true),
                );
            },
        );
    });
}

fn text_box(
    ui: &mut egui::Ui,
    fill: Color32,
    border: Color32,
    add_contents: impl FnOnce(&mut egui::Ui),
) {
    egui::Frame::new()
        .fill(fill)
        .stroke(Stroke::new(1.0, border))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add_contents(ui);
        });
}

fn answer_box(
    ui: &mut egui::Ui,
    palette: &Palette,
    state: &mut InspectorState,
    call: &Call,
    answer: &str,
) {
    let response = egui::Frame::new()
        .fill(palette.surface)
        .stroke(Stroke::new(1.0, palette.border))
        .corner_radius(CornerRadius::same(6))
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            long_text(
                ui,
                &mut state.expanded,
                format!("answer:{}", call.id),
                answer,
                12.5,
                palette.fg,
                false,
            );
        });
    let rect = response.response.rect;
    let bar = egui::Rect::from_min_max(
        rect.left_top(),
        egui::pos2(rect.left() + 3.0, rect.bottom()),
    );
    ui.painter()
        .rect_filled(bar, CornerRadius::same(1), palette.accent);
}

fn boxed_note(ui: &mut egui::Ui, palette: &Palette, text: &str) {
    text_box(ui, palette.surface_subtle, palette.border, |ui| {
        ui.add(
            egui::Label::new(RichText::new(text).size(12.5).color(palette.fg_muted))
                .wrap()
                .selectable(true),
        );
    });
}

fn long_text(
    ui: &mut egui::Ui,
    expanded: &mut HashSet<String>,
    key: String,
    text: &str,
    size: f32,
    color: Color32,
    monospace: bool,
) {
    let total = text.chars().count();
    let is_expanded = expanded.contains(&key);
    let (shown, truncated) = if is_expanded {
        (text, false)
    } else {
        logic::preview_chars(text, PREVIEW_CHARS)
    };
    let mut rich = RichText::new(shown).size(size).color(color);
    if monospace {
        rich = rich.monospace();
    }
    ui.add(egui::Label::new(rich).wrap().selectable(true));
    if truncated {
        if ui
            .add(
                egui::Button::new(
                    RichText::new(format!("Show all ({total} characters)")).size(11.0),
                )
                .small(),
            )
            .clicked()
        {
            expanded.insert(key);
            ui.ctx().request_repaint();
        }
    } else if is_expanded
        && total > PREVIEW_CHARS
        && ui
            .add(egui::Button::new(RichText::new("Show less").size(11.0)).small())
            .clicked()
    {
        expanded.remove(&key);
        ui.ctx().request_repaint();
    }
}

fn dash(value: &str) -> &str {
    if value.is_empty() { "—" } else { value }
}
