//! Keyboard reference shared by the HUD and the question-mark shortcut.
use eframe::egui;

pub(super) const ROWS: &[(&str, &str)] = &[
    ("Focus node search", "/"),
    ("Reset zoom to 100%", "0"),
    ("Show current task helpers", "1"),
    ("Show running helpers", "2"),
    ("Show all helpers", "3"),
    ("Fit tree to view", "F"),
    ("Auto-arrange nodes", "A"),
    ("Zoom in / out", "+  -"),
    ("Open Presets & Pipeline", "P"),
    ("Open Terminal or return to canvas", "Ctrl  `"),
    ("New terminal tab", "Ctrl  Shift  T"),
    (
        "Next / previous terminal tab",
        "Ctrl  Tab  /  Ctrl  Shift  Tab",
    ),
    ("Close terminal tab", "Ctrl  Shift  W"),
    ("Previous / next sibling in inspector", "[  ]"),
    ("Toggle this shortcuts dialog", "?"),
    ("Close dialog, clear search, or close inspector", "Esc"),
    ("Toggle sidebar", "Ctrl  B"),
    ("Move focused node (Shift moves 50px)", "↑  ↓  ←  →"),
    ("Snap node to 20px grid while dragging", "Shift  drag"),
    ("Disable alignment snap while dragging", "Alt  drag"),
    ("Open focused node in inspector", "Enter"),
    (
        "Pin, highlight, update or close a node",
        "right-click  Shift  F10",
    ),
];

/// Open state plus the widget that had focus before the dialog opened.
#[derive(Debug, Default)]
pub struct Dialog {
    open: bool,
    return_focus: Option<egui::Id>,
    focus_close: bool,
}

impl Dialog {
    pub fn is_open(&self) -> bool {
        self.open
    }

    pub fn open(&mut self, ctx: &egui::Context) {
        if self.open {
            return;
        }
        self.open = true;
        self.return_focus = ctx.memory(|memory| memory.focused());
        self.focus_close = true;
    }

    pub fn close(&mut self, ctx: &egui::Context) {
        if !self.open {
            return;
        }
        self.open = false;
        self.focus_close = false;
        if let Some(id) = self.return_focus.take() {
            ctx.memory_mut(|memory| memory.request_focus(id));
        }
    }

    pub fn show(&mut self, ctx: &egui::Context) -> bool {
        if !self.open {
            return false;
        }
        let mut close_id = None;
        let response = egui::Modal::new(egui::Id::unique("shortcuts")).show(ctx, |ui| {
            ui.set_width((ctx.content_rect().width() - 48.0).clamp(200.0, 440.0));
            ui.horizontal(|ui| {
                ui.heading("Keyboard shortcuts");
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    let close = ui.button("Close");
                    if close.clicked() {
                        ui.close();
                    }
                    close_id = Some(close.id);
                });
            });
            ui.separator();
            egui::ScrollArea::vertical()
                .max_height(ctx.content_rect().height() * 0.72)
                .show(ui, |ui| {
                    for &(description, keys) in ROWS {
                        ui.horizontal(|ui| {
                            ui.label(description);
                            ui.with_layout(
                                egui::Layout::right_to_left(egui::Align::Center),
                                |ui| {
                                    ui.monospace(keys);
                                },
                            );
                        });
                    }
                });
        });
        if self.focus_close {
            self.focus_close = false;
            if let Some(id) = close_id {
                ctx.memory_mut(|memory| memory.request_focus(id));
            }
        }
        if response.should_close() {
            self.close(ctx);
            return false;
        }
        true
    }
}
