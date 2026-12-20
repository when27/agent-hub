//! The eframe app: event pump, theme, window level, bounds reporting and the panels around the
//! canvas.

use super::inspector::{self, InspectorAction, InspectorState, InspectorTarget};
use super::logic::{self, BoundsOutcome, BoundsReporter, NodeLookup, SettingsTracker, ViewModel};
use super::sidebar::{self, SidebarAction};
use super::style;
use super::toolbar::{self, ToolbarView};
use crate::canvas::{Canvas, CanvasAction, CanvasInput};
use crate::client::{ClientCommand, ClientEvent, ClientHandle, WindowBounds};
use crate::state::{AppliedKind, SyncedState};
use crate::theme::Palette;
use eframe::egui;
use hub_protocol::{ShowMode, StreamMessage, Theme as HubTheme};
use std::time::Duration;

/// How long closing the window waits for queued requests to reach the server.
const EXIT_FLUSH_LIMIT: Duration = Duration::from_secs(1);

pub struct ShellApp {
    client: ClientHandle,
    state: SyncedState,
    settings: SettingsTracker,
    view: ViewModel,
    bounds: BoundsReporter,
    canvas: Canvas,
    inspector: InspectorState,
    node_lookup: NodeLookup,
    /// Starts true so the note only appears after a stream really dropped.
    connected: bool,
    open_failed: Option<String>,
    server_closing: bool,
    close_sent: bool,
    sidebar_visible: bool,
    sidebar_folding: logic::SidebarFolding,
    status_message: Option<String>,
    applied_preference: Option<HubTheme>,
    applied_theme: Option<(HubTheme, egui::Theme)>,
    resolved_theme: egui::Theme,
    applied_always_on_top: Option<bool>,
    /// Always-on-top is only re-applied once the server sent its settings; before that the startup
    /// line is the only source.
    settings_ready: bool,
    pending_inner_size: Option<egui::Vec2>,
    pending_position: Option<egui::Pos2>,
}

impl ShellApp {
    pub fn new(
        client: ClientHandle,
        pending_inner_size: Option<egui::Vec2>,
        pending_position: Option<egui::Pos2>,
        always_on_top: bool,
    ) -> Self {
        Self {
            client,
            state: SyncedState::default(),
            settings: SettingsTracker::default(),
            view: ViewModel::default(),
            bounds: BoundsReporter::default(),
            canvas: Canvas::default(),
            inspector: InspectorState::default(),
            node_lookup: NodeLookup::default(),
            connected: true,
            open_failed: None,
            server_closing: false,
            close_sent: false,
            sidebar_visible: true,
            sidebar_folding: logic::SidebarFolding::default(),
            status_message: None,
            applied_preference: None,
            applied_theme: None,
            resolved_theme: egui::Theme::Dark,
            applied_always_on_top: Some(always_on_top),
            settings_ready: false,
            pending_inner_size,
            pending_position,
        }
    }

    pub(super) fn handle_event(&mut self, event: ClientEvent, now_ms: f64) {
        match event {
            ClientEvent::Connected => {
                self.connected = true;
                self.status_message = None;
            }
            ClientEvent::Disconnected { .. } => {
                self.connected = false;
            }
            ClientEvent::Message(message) => {
                let is_close = matches!(message.as_ref(), StreamMessage::Close);
                let applied = self.state.apply(*message, now_ms);
                if matches!(
                    applied.kind,
                    AppliedKind::Hello | AppliedKind::Settings | AppliedKind::Synced
                ) && !self.state.is_syncing()
                {
                    self.settings_ready = true;
                }
                // Only a message with settings says something about a choice; a ping in between
                // would compare it with the value from before.
                match applied.kind {
                    AppliedKind::Synced => self.settings.on_synced(),
                    AppliedKind::Settings if !self.state.is_syncing() => self.reconcile_show(),
                    _ => {}
                }
                if applied.changed || applied.kind == AppliedKind::Synced {
                    self.view.on_state_changed();
                }
                if is_close || applied.kind == AppliedKind::Close || self.state.visible().closed {
                    self.server_closing = true;
                }
            }
            ClientEvent::Close => {
                self.server_closing = true;
            }
            ClientEvent::OpenFailed(reason) => {
                self.open_failed = Some(reason);
            }
            ClientEvent::SettingSaved { id } => {
                if self.settings.on_saved(id).is_some() {
                    self.status_message = None;
                }
            }
            ClientEvent::SettingFailed { id, message } => {
                if let Some(message) = self.settings.on_failed(id, message) {
                    self.status_message = Some(message);
                }
            }
        }
    }

    fn reconcile_show(&mut self) {
        if let Ok(value) = serde_json::to_value(self.state.visible().settings.show) {
            self.settings.reconcile("show", value);
        }
    }

    /// The Show mode on screen: the latest choice, else what the server says.
    pub(super) fn shown_mode(&self) -> ShowMode {
        self.settings.show(self.state.visible().settings.show)
    }

    pub(super) fn choose_show(&mut self, mode: ShowMode) {
        if mode == self.shown_mode() {
            return;
        }
        let Ok(value) = serde_json::to_value(mode) else {
            return;
        };
        let (id, value) = self.settings.choose("show", value);
        self.status_message = None;
        self.client.send(ClientCommand::SaveSettings {
            id,
            patch: serde_json::json!({ "show": value }),
        });
    }

    fn apply_theme(&mut self, ctx: &egui::Context) {
        let setting = self.state.visible().settings.theme;
        if self.applied_preference != Some(setting) {
            self.applied_preference = Some(setting);
            ctx.set_theme(match setting {
                HubTheme::System => egui::ThemePreference::System,
                HubTheme::Light => egui::ThemePreference::Light,
                HubTheme::Dark => egui::ThemePreference::Dark,
            });
        }
        let resolved = match setting {
            HubTheme::Light => egui::Theme::Light,
            HubTheme::Dark => egui::Theme::Dark,
            HubTheme::System => ctx.theme(),
        };
        self.resolved_theme = resolved;
        let key = (setting, resolved);
        if self.applied_theme != Some(key) {
            self.applied_theme = Some(key);
            style::apply_visuals(ctx, style::palette_for(resolved), resolved);
        }
    }

    fn apply_window_level(&mut self, ctx: &egui::Context) {
        if !self.settings_ready {
            return;
        }
        let want = self.state.visible().settings.always_on_top;
        if self.applied_always_on_top == Some(want) {
            return;
        }
        self.applied_always_on_top = Some(want);
        let level = if want {
            egui::WindowLevel::AlwaysOnTop
        } else {
            egui::WindowLevel::Normal
        };
        ctx.send_viewport_cmd(egui::ViewportCommand::WindowLevel(level));
    }

    fn handle_keys(&mut self, ctx: &egui::Context) {
        let actions = read_keys(ctx);
        if actions.clear_selection {
            self.view.clear_selection();
        }
        if actions.toggle_sidebar {
            self.sidebar_visible = !self.sidebar_visible;
        }
        if actions.fit {
            self.canvas.fit();
        }
        if actions.arrange {
            self.canvas.auto_arrange();
        }
        if actions.zoom_in {
            self.canvas.zoom_by(toolbar::ZOOM_STEP);
        }
        if actions.zoom_out {
            self.canvas.zoom_by(1.0 / toolbar::ZOOM_STEP);
        }
        if actions.reset_zoom {
            self.canvas.reset_zoom();
        }
        if let Some(mode) = actions.show {
            self.choose_show(mode);
        }
    }

    fn tick(&mut self, ctx: &egui::Context) {
        let wall_ms = logic::now_unix_ms();
        let viewport = ctx.input(|input| input.viewport().clone());
        let clock_ms = ctx.input(|input| input.time) * 1000.0;

        while let Ok(event) = self.client.events.try_recv() {
            self.handle_event(event, wall_ms);
        }

        if self.state.visible().closed {
            self.server_closing = true;
        }
        if self.server_closing && !self.close_sent {
            self.close_sent = true;
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
        }

        if let Some(position) = self.pending_position.take() {
            ctx.send_viewport_cmd(egui::ViewportCommand::OuterPosition(position));
        }
        if let Some(size) = self.pending_inner_size.take() {
            ctx.send_viewport_cmd(egui::ViewportCommand::InnerSize(size));
        }

        self.apply_theme(ctx);
        self.apply_window_level(ctx);
        self.handle_keys(ctx);

        if !self.server_closing {
            let observed = observed_bounds(&viewport);
            match self.bounds.observe(observed, clock_ms) {
                BoundsOutcome::Report(bounds) => {
                    self.client.send(ClientCommand::ReportBounds(bounds));
                }
                BoundsOutcome::Wait { after_ms } => {
                    ctx.request_repaint_after(Duration::from_millis(after_ms));
                }
                BoundsOutcome::Idle => {}
            }
        }
    }

    fn draw(&mut self, ui: &mut egui::Ui) {
        if self.sidebar_folding.observe(ui.max_rect().width()) {
            self.sidebar_visible = false;
        }
        let palette = style::palette_for(self.resolved_theme);
        if let Some(reason) = self.open_failed.clone() {
            self.draw_open_failed(ui, palette, &reason);
            return;
        }

        let now_ms = logic::now_unix_ms();
        let show = self.shown_mode();
        self.view.start_frame(self.state.visible(), show, now_ms);

        let mut sidebar_action = SidebarAction::default();
        if self.sidebar_visible {
            let version = self.state.visible().version.clone();
            let running = self.state.visible().running_helpers();
            let chats = self.view.chats();
            egui::Panel::left("sidebar")
                .exact_size(sidebar::SIDEBAR_WIDTH)
                .resizable(false)
                .frame(
                    egui::Frame::new()
                        .fill(palette.surface_subtle)
                        .inner_margin(egui::Margin::symmetric(8, 8)),
                )
                .show(ui, |ui| {
                    sidebar_action = sidebar::show(ui, palette, chats, &version, running);
                });
        }

        let toolbar_view = ToolbarView {
            sidebar_visible: self.sidebar_visible,
            connected: self.connected,
            status_message: self.status_message.as_deref(),
            show,
            zoom_percent: self.canvas.zoom_percent(),
        };
        let toolbar_action = egui::Panel::top("toolbar")
            .exact_size(toolbar::TOOLBAR_HEIGHT)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(palette.surface)
                    .inner_margin(egui::Margin::symmetric(10, 0)),
            )
            .show(ui, |ui| toolbar::show(ui, palette, &toolbar_view))
            .inner;

        let mut inspector_action = InspectorAction::default();
        let selected = self.view.selected().map(str::to_owned);
        if let Some(id) = selected.as_deref() {
            if let Some(call_id) = id.strip_prefix("call:") {
                if let Some(call) = self.state.visible().call(call_id) {
                    let target = InspectorTarget::Helper { id, call };
                    inspector_action =
                        inspector::panel(ui, palette, target, now_ms, &mut self.inspector);
                }
            } else if id.starts_with("session:") {
                let revision = self.view.state_revision();
                let state = self.state.visible();
                if let Some(node) = self.node_lookup.get(state, id, revision, now_ms) {
                    let target = InspectorTarget::Chat { id, node };
                    inspector_action =
                        inspector::panel(ui, palette, target, now_ms, &mut self.inspector);
                }
            }
        } else {
            self.inspector.close();
        }

        let canvas_actions = {
            let canvas_input = CanvasInput {
                trees: self.view.trees(),
                hidden_counts: self.view.hidden_counts(),
                selected: selected.as_deref(),
                palette,
                show_minimap: self.state.visible().settings.minimap,
                now_ms,
            };
            let canvas = &mut self.canvas;
            egui::CentralPanel::default()
                .frame(
                    egui::Frame::new()
                        .fill(palette.bg_canvas)
                        .inner_margin(egui::Margin::ZERO),
                )
                .show(ui, |ui| canvas.show(ui, &canvas_input))
                .inner
        };

        let mut needs_repaint = false;
        for action in canvas_actions {
            match action {
                CanvasAction::Select(id) => self.view.select(id),
                CanvasAction::ToggleCollapse(id) => self.view.toggle_collapse(&id),
            }
            needs_repaint = true;
        }
        if sidebar_action.toggle {
            self.sidebar_visible = !self.sidebar_visible;
            needs_repaint = true;
        }
        if let Some(key) = sidebar_action.center_on {
            self.canvas.center_on_tree(&key);
            needs_repaint = true;
        }
        if toolbar_action.toggle_sidebar {
            self.sidebar_visible = !self.sidebar_visible;
            needs_repaint = true;
        }
        if let Some(mode) = toolbar_action.show
            && mode != show
        {
            self.choose_show(mode);
            needs_repaint = true;
        }
        if toolbar_action.clear_finished {
            self.client.send(ClientCommand::ClearFinished);
        }
        if toolbar_action.auto_arrange {
            self.canvas.auto_arrange();
            needs_repaint = true;
        }
        if toolbar_action.fit {
            self.canvas.fit();
            needs_repaint = true;
        }
        if toolbar_action.zoom_in {
            self.canvas.zoom_by(toolbar::ZOOM_STEP);
            needs_repaint = true;
        }
        if toolbar_action.zoom_out {
            self.canvas.zoom_by(1.0 / toolbar::ZOOM_STEP);
            needs_repaint = true;
        }
        if toolbar_action.reset_zoom {
            self.canvas.reset_zoom();
            needs_repaint = true;
        }
        if inspector_action.close {
            self.view.clear_selection();
            needs_repaint = true;
        }
        if needs_repaint {
            ui.ctx().request_repaint();
        }
    }

    fn draw_open_failed(&mut self, ui: &mut egui::Ui, palette: &Palette, reason: &str) {
        if open_failed_screen(ui, palette, reason) {
            self.server_closing = true;
            self.close_sent = true;
            ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close);
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct KeyActions {
    pub(super) clear_selection: bool,
    pub(super) toggle_sidebar: bool,
    pub(super) fit: bool,
    pub(super) arrange: bool,
    pub(super) zoom_in: bool,
    pub(super) zoom_out: bool,
    pub(super) reset_zoom: bool,
    pub(super) show: Option<ShowMode>,
}

/// Read the keyboard shortcuts for this frame, consuming the keys that match.
pub(super) fn read_keys(ctx: &egui::Context) -> KeyActions {
    let mut actions = KeyActions {
        clear_selection: ctx
            .input_mut(|input| input.consume_key(egui::Modifiers::NONE, egui::Key::Escape)),
        toggle_sidebar: ctx.input_mut(|input| {
            input.consume_shortcut(&egui::KeyboardShortcut::new(
                egui::Modifiers::COMMAND,
                egui::Key::B,
            ))
        }),
        ..KeyActions::default()
    };
    if ctx.text_edit_focused() {
        return actions;
    }
    ctx.input_mut(|input| {
        actions.fit = consume_plain_key(input, egui::Key::F);
        actions.arrange = consume_plain_key(input, egui::Key::A);
        actions.zoom_in = consume_plain_key(input, egui::Key::Plus)
            || consume_plain_key(input, egui::Key::Equals);
        actions.zoom_out = consume_plain_key(input, egui::Key::Minus);
        actions.reset_zoom = consume_plain_key(input, egui::Key::Num0);
        actions.show = if consume_plain_key(input, egui::Key::Num1) {
            Some(ShowMode::Task)
        } else if consume_plain_key(input, egui::Key::Num2) {
            Some(ShowMode::Active)
        } else if consume_plain_key(input, egui::Key::Num3) {
            Some(ShowMode::All)
        } else {
            None
        };
    });
    actions
}

/// Match a plain key press, rejecting Ctrl/Cmd and Alt like the page's shortcut guard. egui's own
/// matcher ignores extra Alt, so the event modifiers are checked directly.
fn consume_plain_key(input: &mut egui::InputState, key: egui::Key) -> bool {
    let mut found = false;
    input.events.retain(|event| {
        let matched = matches!(
            event,
            egui::Event::Key {
                key: event_key,
                pressed: true,
                modifiers,
                ..
            } if *event_key == key
                && !modifiers.alt
                && modifiers.matches_logically(egui::Modifiers::NONE)
        );
        found |= matched;
        !matched
    });
    found
}

/// The centred "could not connect" screen. Returns true when its Close button was clicked.
pub fn open_failed_screen(ui: &mut egui::Ui, palette: &Palette, reason: &str) -> bool {
    let mut close = false;
    egui::CentralPanel::default()
        .frame(
            egui::Frame::new()
                .fill(palette.bg)
                .inner_margin(egui::Margin::same(24)),
        )
        .show(ui, |ui| {
            let available = ui.available_size();
            ui.allocate_ui_with_layout(
                available,
                egui::Layout::top_down(egui::Align::Center),
                |ui| {
                    ui.add_space((available.y * 0.3).max(24.0));
                    ui.add(
                        egui::Label::new(
                            egui::RichText::new("Could not connect to Harness Hub.")
                                .size(15.0)
                                .strong()
                                .color(palette.fg),
                        )
                        .selectable(true),
                    );
                    ui.add_space(8.0);
                    ui.add(
                        egui::Label::new(
                            egui::RichText::new(reason)
                                .size(12.5)
                                .color(palette.fg_muted),
                        )
                        .wrap()
                        .selectable(true),
                    );
                    ui.add_space(16.0);
                    if ui.add(egui::Button::new("Close")).clicked() {
                        close = true;
                    }
                },
            );
        });
    close
}

impl eframe::App for ShellApp {
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.tick(ctx);
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        self.draw(ui);
    }

    fn on_exit(&mut self) {
        if !self.server_closing {
            self.client.finish(EXIT_FLUSH_LIMIT);
        }
    }
}

fn observed_bounds(viewport: &egui::ViewportInfo) -> Option<WindowBounds> {
    if viewport.minimized == Some(true) || viewport.maximized == Some(true) {
        return None;
    }
    let outer = viewport.outer_rect?;
    logic::rounded_bounds(
        f64::from(outer.min.x),
        f64::from(outer.min.y),
        f64::from(outer.width()),
        f64::from(outer.height()),
    )
}
