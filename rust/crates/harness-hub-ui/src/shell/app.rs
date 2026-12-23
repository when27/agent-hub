//! The eframe app: event pump, theme, window level, bounds reporting and the panels around the
//! canvas.

use super::inspector::{self, InspectorAction, InspectorState, InspectorTarget};
use super::logic::{self, BoundsOutcome, BoundsReporter, SettingsTracker, ViewModel};
use super::sidebar::{self, Mode, SidebarAction, View};
use super::style;
use super::terminal::{self, TerminalView};
use super::toolbar::{self, ToolbarView};
use crate::canvas::{Canvas, CanvasAction, CanvasInput};
use crate::client::Request;
use crate::client::{ClientCommand, ClientEvent, ClientHandle, WindowBounds};
use crate::state::{AppliedKind, SyncedState, summarize_processes};
use crate::theme::Palette;
use eframe::egui;
use hub_protocol::{CanvasSources, ProcessSource, ShowMode, StreamMessage, Theme as HubTheme};
use hub_terminal::TerminalPanel;
use serde_json::{Value, json};
use std::time::Duration;

/// How long closing the window waits for queued requests to reach the server.
const EXIT_FLUSH_LIMIT: Duration = Duration::from_secs(5);

#[derive(Default)]
struct PageData {
    changelog_page: super::changelog::Page,
    settings_page: super::settings::Page,
    presets_page: super::presets::Page,
    settings_revision: u64,
    pipeline_revision: Option<u64>,
    models: Option<Value>,
    pipeline: Option<Value>,
    changelog: Option<Value>,
    loading_models: bool,
    models_error: Option<String>,
    refresh_queued: bool,
    loading_pipeline: bool,
    loading_changelog: bool,
    changelog_error: Option<String>,
    busy: Option<&'static str>,
    manager_pending: bool,
    error: Option<String>,
    presets_error: Option<String>,
}

/// Opt-in UI callback rate. Never run a busy repaint loop during normal use.
pub(super) struct Benchmark {
    start: std::time::Instant,
    first: bool,
    frames: usize,
    synced: Option<std::time::Instant>,
}
impl Benchmark {
    pub(super) fn new(start: std::time::Instant) -> Self {
        Self {
            start,
            first: true,
            frames: 0,
            synced: None,
        }
    }
    fn frame(&mut self, ctx: &egui::Context) {
        if std::mem::take(&mut self.first) {
            eprintln!("first UI pass: {} ms", self.start.elapsed().as_millis());
        }
        let Some(synced) = self.synced else { return };
        if ctx.current_pass_index() != 0 {
            return;
        }
        let elapsed = synced.elapsed().as_secs_f64();
        if elapsed < 5.0 {
            self.frames += 1;
            ctx.request_repaint();
        } else if self.frames != 0 {
            eprintln!("UI frames/s: {:.1}", self.frames as f64 / elapsed);
            self.frames = 0;
        }
    }
}

pub struct ShellApp {
    pub(super) benchmark: Option<Benchmark>,
    client: ClientHandle,
    state: SyncedState,
    settings: SettingsTracker,
    view: ViewModel,
    bounds: BoundsReporter,
    canvas: Canvas,
    inspector: InspectorState,
    navigation: Option<(u64, String)>,
    page_saves: std::collections::HashSet<u64>,
    terminal: Box<dyn TerminalView>,
    terminal_confirm: Option<Request>,
    terminal_confirm_focus: bool,
    /// Starts true so the note only appears after a stream really dropped.
    connected: bool,
    open_failed: Option<String>,
    server_closing: bool,
    close_sent: bool,
    focus_requested: bool,
    shortcuts: super::shortcuts::Dialog,
    sidebar: Mode,
    page: View,
    data: PageData,
    sidebar_folding: logic::SidebarFolding,
    pending_center_on: Option<String>,
    pending_focus_processes: bool,
    status_message: Option<String>,
    active_chat: Option<String>,
    title_running: usize,
    last_normal_bounds: Option<WindowBounds>,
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
            benchmark: None,
            state: SyncedState::default(),
            settings: SettingsTracker::default(),
            view: ViewModel::default(),
            bounds: BoundsReporter::default(),
            canvas: Canvas::default(),
            inspector: InspectorState::default(),
            navigation: None,
            page_saves: Default::default(),
            terminal: Box::new(TerminalPanel::new()),
            terminal_confirm: None,
            terminal_confirm_focus: false,
            connected: true,
            open_failed: None,
            server_closing: false,
            close_sent: false,
            focus_requested: false,
            shortcuts: super::shortcuts::Dialog::default(),
            sidebar: Mode::Expanded,
            page: View::Canvas,
            data: PageData::default(),
            sidebar_folding: logic::SidebarFolding::default(),
            pending_center_on: None,
            pending_focus_processes: false,
            status_message: None,
            active_chat: None,
            title_running: 0,
            last_normal_bounds: None,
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
            ClientEvent::Response { request, result } => self.response(request, result, now_ms),
            ClientEvent::Connected => {
                if let Some(bench) = &self.benchmark {
                    eprintln!("stream connected: {} ms", bench.start.elapsed().as_millis());
                }
                self.connected = true;
                self.status_message = None;
            }
            ClientEvent::Disconnected { .. } => {
                self.connected = false;
            }
            ClientEvent::Message(message) => {
                if matches!(message.as_ref(), StreamMessage::Focus) {
                    self.focus_requested = true;
                    return;
                }
                let is_close = matches!(message.as_ref(), StreamMessage::Close);
                let broadcast_rev = match message.as_ref() {
                    StreamMessage::Settings { rev, .. } => *rev,
                    _ => None,
                };
                let applied = self.state.apply(*message, now_ms);
                if matches!(
                    applied.kind,
                    AppliedKind::Hello | AppliedKind::Settings | AppliedKind::Synced
                ) && !self.state.is_syncing()
                {
                    self.settings_ready = true;
                    self.data.settings_revision += 1;
                }
                if applied.kind == AppliedKind::Hello
                    && matches!(self.data.busy, Some("update") | Some("restart"))
                {
                    self.data.busy = None;
                }
                // Only a message with settings says something about a choice; a ping in between
                // would compare it with the value from before.
                match applied.kind {
                    AppliedKind::Synced => {
                        let visible = self.state.visible();
                        let server_show = visible.settings.show;
                        let server_sources = visible.settings.canvas_sources;
                        let server_rev = visible.settings_rev;
                        self.settings
                            .on_synced(server_show, server_sources, server_rev);
                        if self.data.models.is_none() {
                            self.request(Request::Models(false));
                        }
                        if let Some(bench) = &mut self.benchmark {
                            bench.synced.get_or_insert_with(std::time::Instant::now);
                        }
                    }
                    AppliedKind::Settings if !self.state.is_syncing() => {
                        self.reconcile_settings(broadcast_rev)
                    }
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
            ClientEvent::SettingSaved { id, rev, settings } => {
                let page_saved = self.page_saves.remove(&id);
                let setting_saved = self.settings.on_saved(id, rev).is_some();
                if let Some(settings) = settings {
                    self.apply_settings_answer(settings, rev, now_ms);
                }
                if page_saved || setting_saved {
                    self.status_message = None;
                    self.data.error = None;
                    self.data.presets_error = None;
                }
            }
            ClientEvent::SettingFailed { id, message } => {
                if self.page_saves.remove(&id) {
                    self.save_error(message);
                } else if let Some(message) = self.settings.on_failed(id, message) {
                    self.save_error(message);
                }
            }
        }
    }

    fn save_error(&mut self, message: String) {
        match self.page {
            View::Settings => self.data.error = Some(message),
            View::Presets => self.data.presets_error = Some(message),
            View::Canvas | View::Terminal | View::Changelog => self.status_message = Some(message),
        }
    }

    fn clear_page_save_error(&mut self) {
        match self.page {
            View::Settings => self.data.error = None,
            View::Presets => self.data.presets_error = None,
            View::Canvas | View::Terminal | View::Changelog => {}
        }
    }

    /// Apply `settings` from a `POST /settings` answer like a settings stream message.
    fn apply_settings_answer(&mut self, settings: Value, rev: Option<u64>, now_ms: f64) {
        let applied = self
            .state
            .apply(StreamMessage::Settings { settings, rev }, now_ms);
        if applied.kind == AppliedKind::Settings && !self.state.is_syncing() {
            self.settings_ready = true;
            self.data.settings_revision += 1;
            self.reconcile_settings(rev);
        }
        if applied.changed {
            self.view.on_state_changed();
        }
    }

    fn reconcile_settings(&mut self, rev: Option<u64>) {
        let settings = &self.state.visible().settings;
        if let Ok(value) = serde_json::to_value(settings.show) {
            self.settings.reconcile("show", value, rev);
        }
        if let Ok(value) = serde_json::to_value(settings.canvas_sources) {
            self.settings.reconcile("canvasSources", value, rev);
        }
    }

    /// The Show mode on screen: the latest choice, else what the server says.
    pub(super) fn shown_mode(&self) -> ShowMode {
        self.settings.show(self.state.visible().settings.show)
    }

    pub(super) fn choose_show(&mut self, mode: ShowMode) {
        if mode != self.shown_mode() {
            self.choose_setting("show", serde_json::to_value(mode));
        }
    }

    /// Show the new value at once and save it; a failed save returns to the server's value.
    fn choose_setting(&mut self, key: &'static str, value: serde_json::Result<Value>) {
        let Ok(value) = value else {
            return;
        };
        let (id, value) = self.settings.choose(key, value);
        self.status_message = None;
        self.clear_page_save_error();
        let mut patch = serde_json::Map::new();
        patch.insert(key.to_owned(), value);
        self.client.send(ClientCommand::SaveSettings {
            id,
            patch: Value::Object(patch),
        });
    }

    pub(super) fn shown_canvas_sources(&self) -> CanvasSources {
        self.settings
            .canvas_sources(self.state.visible().settings.canvas_sources)
    }

    pub(super) fn choose_canvas_sources(&mut self, sources: CanvasSources) {
        if sources != self.shown_canvas_sources() {
            self.choose_setting("canvasSources", serde_json::to_value(sources));
        }
    }

    fn save_patch(&mut self, patch: Value) {
        if let Some(show) = patch.get("show").and_then(Value::as_str) {
            self.choose_show(match show {
                "active" => ShowMode::Active,
                "all" => ShowMode::All,
                _ => ShowMode::Task,
            });
            return;
        }
        self.clear_page_save_error();
        // The stream is authoritative for multi-key patches such as Reset all.
        let id = self.settings.patch_id();
        self.page_saves.insert(id);
        self.data.settings_revision += 1;
        self.client.send(ClientCommand::SaveSettings { id, patch });
    }

    fn navigate(&mut self, page: View) {
        self.page = page;
        match page {
            View::Presets => {
                self.request(Request::Pipeline);
                if self.data.models.is_none() {
                    self.request(Request::Models(false));
                }
            }
            View::Changelog if self.data.changelog.is_none() => self.request(Request::Changelog),
            _ => {}
        }
    }

    pub(super) fn request(&mut self, request: Request) {
        if matches!(request, Request::Update | Request::Restart) {
            if self.terminal_confirm.is_some() {
                return;
            }
            if self.terminal.is_running() {
                self.terminal_confirm = Some(request);
                self.terminal_confirm_focus = true;
                return;
            }
        }
        self.send_request(request);
    }

    fn send_request(&mut self, request: Request) {
        let data = &mut self.data;
        match request {
            Request::Models(force) => {
                if data.loading_models {
                    data.refresh_queued |= force;
                    return;
                }
                data.loading_models = true;
                data.models_error = None;
            }
            Request::Pipeline => {
                if data.loading_pipeline {
                    return;
                }
                data.loading_pipeline = true;
                data.pipeline_revision =
                    self.page_saves.is_empty().then_some(data.settings_revision);
            }
            Request::Changelog => {
                if data.loading_changelog {
                    return;
                }
                data.loading_changelog = true;
                data.changelog_error = None;
            }
            Request::Manager => {
                if data.manager_pending {
                    return;
                }
                data.manager_pending = true;
            }
            _ => {
                if data.busy.is_some() {
                    return;
                }
                data.error = None;
                data.busy = Some(match request {
                    Request::Update => "update",
                    Request::Restart => "restart",
                    _ => "check",
                });
            }
        }
        self.status_message = None;
        if matches!(request, Request::Restart | Request::Update) {
            self.flush_bounds();
        }
        self.client.send(ClientCommand::Request(request));
    }

    fn flush_bounds(&mut self) {
        if let Some(bounds) = self.bounds.flush() {
            self.client.send(ClientCommand::ReportBounds(bounds));
        }
    }

    fn response(&mut self, request: Request, result: Result<Value, String>, now_ms: f64) {
        let busy_kind = busy_kind(request);
        let owns_busy = busy_kind.is_some_and(|kind| self.data.busy == Some(kind));
        let data = &mut self.data;
        match request {
            Request::Models(_) => data.loading_models = false,
            Request::Pipeline => data.loading_pipeline = false,
            Request::Changelog => data.loading_changelog = false,
            Request::Manager => data.manager_pending = false,
            _ => {
                if owns_busy {
                    data.busy = None;
                }
            }
        }
        match result {
            Ok(value) => match request {
                Request::Models(_) => {
                    data.models = Some(value);
                    data.models_error = None;
                }
                Request::Pipeline => {
                    // Do not undo an edit or a stream update that arrived during the fetch.
                    if data.pipeline_revision == Some(data.settings_revision)
                        && let Some(object) = value.as_object()
                    {
                        let patch = object
                            .iter()
                            .filter(|(key, _)| key.starts_with("preset"))
                            .map(|(key, value)| (key.clone(), value.clone()))
                            .collect();
                        self.state.apply(
                            StreamMessage::Settings {
                                settings: Value::Object(patch),
                                rev: None,
                            },
                            now_ms,
                        );
                    }
                    data.pipeline = Some(value);
                }
                Request::Changelog => {
                    data.changelog = Some(value);
                    data.changelog_error = None;
                }
                Request::CheckUpdate => {
                    if let Some(msg) =
                        StreamMessage::from_value(&json!({"type":"update","update":value}), now_ms)
                    {
                        self.state.apply(msg, now_ms);
                    }
                }
                Request::Update | Request::Restart => {
                    if owns_busy && value["restarting"] == true {
                        data.busy = Some("restart");
                    }
                }
                Request::Manager => {}
            },
            Err(message) => {
                if matches!(request, Request::Models(_)) {
                    data.models_error = Some(message);
                } else if matches!(request, Request::Changelog) {
                    data.changelog_error = Some(message.clone());
                    self.status_message = Some(message);
                } else if owns_busy {
                    data.error = Some(message);
                    self.page = View::Settings;
                } else if busy_kind.is_none() {
                    self.status_message = Some(message);
                }
            }
        }
        if matches!(request, Request::Models(_)) && std::mem::take(&mut data.refresh_queued) {
            self.request(Request::Models(true));
        }
    }

    #[cfg(test)]
    pub(super) fn models_loading(&self) -> bool {
        self.data.loading_models
    }

    #[cfg(test)]
    pub(super) fn models_error(&self) -> Option<&str> {
        self.data.models_error.as_deref()
    }

    #[cfg(test)]
    pub(super) fn busy(&self) -> Option<&'static str> {
        self.data.busy
    }

    #[cfg(test)]
    pub(super) fn status_message(&self) -> Option<&str> {
        self.status_message.as_deref()
    }

    fn draw_page(&mut self, ui: &mut egui::Ui, palette: &Palette) {
        if self.page == View::Terminal {
            self.draw_terminal_page(ui, palette);
            return;
        }
        let state = self.state.visible();
        let saving = !self.page_saves.is_empty();
        let data = &mut self.data;
        match self.page {
            View::Presets => {
                data.presets_page.set_saving(saving);
                let action = data.presets_page.show(
                    ui,
                    palette,
                    &state.settings,
                    data.models.as_ref(),
                    data.pipeline.as_ref(),
                    data.loading_models,
                    data.loading_pipeline,
                    data.models_error.as_deref(),
                    data.presets_error.as_deref(),
                );
                if let Some(patch) = action.patch {
                    self.save_patch(patch);
                }
                if action.refresh_models {
                    self.request(Request::Models(true));
                }
                if action.refresh_pipeline {
                    self.request(Request::Pipeline);
                }
            }
            View::Settings => {
                use super::settings::Action;
                match data.settings_page.show(
                    ui,
                    palette,
                    &state.settings,
                    state.can_pin,
                    &state.version,
                    &state.agent_apps,
                    state.update.as_ref(),
                    data.busy,
                    data.error.as_deref(),
                ) {
                    Action::None => {}
                    Action::Patch(patch) => self.save_patch(patch),
                    Action::Check => self.request(Request::CheckUpdate),
                    Action::Update => self.request(Request::Update),
                    Action::Restart => self.request(Request::Restart),
                }
            }
            View::Changelog => {
                if let Some(log) = &data.changelog {
                    data.changelog_page.show(ui, palette, log, &state.version);
                } else if data.loading_changelog {
                    ui.spinner();
                    ui.label("Loading changelog…");
                } else {
                    let mut retry = false;
                    ui.horizontal_wrapped(|ui| {
                        if let Some(reason) = data.changelog_error.as_deref() {
                            ui.add(
                                egui::Label::new(
                                    egui::RichText::new(format!(
                                        "Could not load changelog: {reason}"
                                    ))
                                    .color(palette.status_failed),
                                )
                                .wrap(),
                            );
                        }
                        if ui.button("Retry loading changelog").clicked() {
                            retry = true;
                        }
                    });
                    if retry {
                        self.request(Request::Changelog);
                    }
                }
            }
            View::Canvas => {}
            View::Terminal => {}
        }
    }

    fn draw_terminal_page(&mut self, ui: &mut egui::Ui, palette: &Palette) {
        let colors = terminal::colors(palette);
        let terminal = &mut self.terminal;
        egui::Frame::new()
            .fill(colors.background)
            .inner_margin(egui::Margin::symmetric(10, 6))
            .show(ui, |ui| {
                ui.set_min_size(ui.available_size());
                terminal.show(ui, &colors);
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

    pub(super) fn sync_title(&mut self, ctx: &egui::Context) {
        let running = self.state.visible().running_helpers();
        if self.title_running == running {
            return;
        }
        self.title_running = running;
        ctx.send_viewport_cmd(egui::ViewportCommand::Title(window_title(running)));
    }

    fn handle_keys(&mut self, ctx: &egui::Context) {
        if self.terminal_confirm.is_some() {
            return;
        }
        let terminal_focused = self.terminal_has_focus();
        let actions = read_keys_for(ctx, terminal_focused);
        if terminal_focused {
            if actions.terminal {
                self.toggle_terminal();
            }
            return;
        }
        if self.shortcuts.is_open() {
            if actions.clear_selection || actions.shortcuts {
                self.shortcuts.close(ctx);
            }
            return;
        }
        if actions.shortcuts {
            self.shortcuts.open(ctx);
            return;
        }
        if actions.terminal {
            self.toggle_terminal();
            return;
        }
        if actions.clear_selection && !ctx.text_edit_focused() {
            self.view.clear_selection();
        }
        if actions.toggle_sidebar {
            self.sidebar = self.sidebar.next();
        }
        if actions.presets {
            self.navigate(View::Presets);
        }
        if self.page != View::Canvas {
            return;
        }
        if actions.search {
            self.canvas.focus_search();
        }
        if let Some(next) = actions.sibling
            && self.view.selected().is_some()
            && let Some(id) = self.inspector.sibling(next)
        {
            self.view.select(id);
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

    fn toggle_terminal(&mut self) {
        let next = if self.page == View::Terminal {
            View::Canvas
        } else {
            View::Terminal
        };
        self.navigate(next);
    }

    /// The terminal's focus only counts while its page is showing; hidden, it keeps no keyboard.
    fn terminal_has_focus(&self) -> bool {
        self.page == View::Terminal && self.terminal.has_focus()
    }

    fn tick(&mut self, ctx: &egui::Context) {
        let wall_ms = logic::now_unix_ms();
        let viewport = ctx.input(|input| input.viewport().clone());
        let clock_ms = ctx.input(|input| input.time) * 1000.0;

        while let Ok(event) = self.client.events.try_recv() {
            self.handle_event(event, wall_ms);
        }

        if std::mem::take(&mut self.focus_requested) {
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
        }
        if self.state.visible().closed {
            self.server_closing = true;
        }
        if self.server_closing && !self.close_sent {
            self.close_sent = true;
            self.terminal.stop();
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
        self.sync_title(ctx);
        self.handle_keys(ctx);
        // Also while another page is shown: a program stops when nobody reads its output.
        self.terminal.read_output(ctx);

        if !self.server_closing {
            let observed = observed_bounds(&viewport, &mut self.last_normal_bounds);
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
        if viewport.close_requested() {
            self.terminal.stop();
            self.flush_bounds();
            ctx.send_viewport_cmd(egui::ViewportCommand::Visible(false));
        }
    }

    fn draw(&mut self, ui: &mut egui::Ui) {
        let terminal_focused = self.terminal_has_focus();
        self.canvas.set_keys_suppressed(
            self.shortcuts.is_open() || terminal_focused || self.terminal_confirm.is_some(),
        );
        if self.sidebar_folding.observe(ui.max_rect().width()) && self.sidebar == Mode::Expanded {
            self.sidebar = Mode::Icons;
        }
        let palette = style::palette_for(self.resolved_theme);
        if let Some(reason) = self.open_failed.clone() {
            self.draw_open_failed(ui, palette, &reason);
            return;
        }

        let now_ms = logic::now_unix_ms();
        let show = self.shown_mode();
        let sources = self.shown_canvas_sources();
        self.view
            .start_frame_with_sources(self.state.visible(), show, sources, now_ms);
        let pending_center_on = self.pending_center_on.take();
        let pending_focus_processes = std::mem::take(&mut self.pending_focus_processes);

        let mut sidebar_action = SidebarAction::default();
        if self.sidebar != Mode::Hidden {
            let visible = self.state.visible();
            let version = visible.version.clone();
            let running = visible.running_helpers();
            let chats = self.view.chats();
            egui::Panel::left("sidebar")
                .exact_size(if self.sidebar == Mode::Icons {
                    54.0
                } else {
                    sidebar::SIDEBAR_WIDTH
                })
                .resizable(false)
                .frame(
                    egui::Frame::new()
                        .fill(palette.surface_subtle)
                        .inner_margin(egui::Margin::symmetric(8, 8)),
                )
                .show(ui, |ui| {
                    sidebar_action = sidebar::show(
                        ui,
                        palette,
                        chats,
                        &version,
                        running,
                        sidebar::Navigation {
                            mode: self.sidebar,
                            view: self.page,
                            open: visible.open_harnesses.as_deref(),
                            processes: &visible.processes,
                            processes_state: visible.processes_state,
                            update: visible.update.as_ref(),
                            busy: self.data.busy,
                            active_chat: self.active_chat.as_deref(),
                        },
                    );
                });
        }

        let toolbar_view = ToolbarView {
            sidebar_visible: self.sidebar != Mode::Hidden,
            view: self.page,
            preset: self.state.visible().settings.preset,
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

        if sidebar_action.toggle || toolbar_action.toggle_sidebar {
            self.sidebar = self.sidebar.next();
        }
        if let Some(view) = sidebar_action.view {
            self.navigate(view);
        }
        if sidebar_action.update {
            self.request(Request::Update);
        }
        if sidebar_action.manager {
            self.request(Request::Manager);
        }
        if let Some(key) = sidebar_action.center_on {
            self.navigate(View::Canvas);
            self.active_chat = Some(key.clone());
            let current = self.shown_canvas_sources();
            if current.contains(ProcessSource::Mcp) {
                self.canvas.center_on_tree(&key);
            } else {
                self.choose_canvas_sources(current.next(Some(ProcessSource::Mcp), true));
                self.pending_center_on = Some(key);
            }
        }
        if sidebar_action.focus_processes {
            self.navigate(View::Canvas);
            let current = self.shown_canvas_sources();
            let hides_all_processes = {
                let processes = &self.state.visible().processes;
                !processes.is_empty()
                    && !processes
                        .iter()
                        .any(|process| current.contains(process.source))
            };
            if hides_all_processes {
                self.choose_canvas_sources(CanvasSources::ALL);
                self.pending_focus_processes = true;
            } else if !self.canvas.focus_process_lane() {
                self.canvas.fit();
            }
            ui.ctx().request_repaint();
        }
        if let Some(preset) = toolbar_action.preset {
            self.save_patch(json!({"preset":preset}));
        }
        if self.page != View::Canvas {
            if self.page == View::Terminal {
                egui::CentralPanel::default()
                    .frame(
                        egui::Frame::new()
                            .fill(palette.bg)
                            .inner_margin(egui::Margin::ZERO),
                    )
                    .show(ui, |ui| self.draw_page(ui, palette));
            } else {
                egui::CentralPanel::default().show(ui, |ui| self.draw_page(ui, palette));
            }
            return;
        }
        let mut inspector_action = InspectorAction::default();
        let selected = self.view.selected().map(str::to_owned);
        if let Some(id) = selected.as_deref() {
            // Inspector navigation, unlike the canvas, includes filtered and collapsed helpers.
            let key = (self.view.revision(), id.to_owned());
            if self.navigation.as_ref() != Some(&key) {
                if show == ShowMode::All && self.view.hidden_counts().is_empty() {
                    self.inspector
                        .set_navigation(self.state.visible(), self.view.trees(), id);
                } else {
                    self.inspector.set_navigation(
                        self.state.visible(),
                        &self.state.visible().visible_trees(ShowMode::All, now_ms),
                        id,
                    );
                }
                self.navigation = Some(key);
            }
            if let Some(call_id) = id.strip_prefix("call:") {
                if let Some(call) = self.state.visible().call(call_id) {
                    let target = InspectorTarget::Helper { id, call };
                    inspector_action =
                        inspector::panel(ui, palette, target, now_ms, &mut self.inspector);
                }
            } else if id.starts_with("session:")
                && let Some(node) = self
                    .view
                    .trees()
                    .iter()
                    .find(|tree| tree.root_id.as_deref() == Some(id))
                    .and_then(|tree| tree.nodes.iter().find(|node| node.id == id))
            {
                let target = InspectorTarget::Chat { id, node };
                inspector_action =
                    inspector::panel(ui, palette, target, now_ms, &mut self.inspector);
            } else if let Some(process_id) = id.strip_prefix("process:")
                && let Some(process) = self
                    .state
                    .visible()
                    .processes
                    .iter()
                    .find(|process| process.id == process_id)
            {
                let target = InspectorTarget::Process { id, process };
                inspector_action =
                    inspector::panel(ui, palette, target, now_ms, &mut self.inspector);
            }
        } else {
            self.navigation = None;
            self.inspector.close();
        }

        use hub_protocol::PresetId;
        let preset = match self.state.visible().settings.preset {
            Some(PresetId::Low) => "low",
            Some(PresetId::Medium) => "medium",
            Some(PresetId::High) => "high",
            None => "",
        };
        self.canvas.set_status(self.view.stats, preset);
        let process_summary = summarize_processes(
            &self.state.visible().processes,
            self.state.visible().processes_state,
        );
        let canvas_actions = {
            let canvas_input = CanvasInput {
                trees: self.view.trees(),
                hidden_counts: self.view.hidden_counts(),
                selected: selected.as_deref(),
                palette,
                show_minimap: self.state.visible().settings.minimap,
                now_ms,
                canvas_sources: sources,
                process_summary,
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

        if self.canvas.take_shortcuts() {
            self.shortcuts.open(ui.ctx());
        }
        if self.canvas.take_open_presets() {
            self.navigate(View::Presets);
        }
        if let Some(preset) = self.canvas.take_preset() {
            self.save_patch(json!({"preset":preset}));
        }
        let mut needs_repaint = false;
        if let Some(id) = selected.as_deref() {
            if inspector_action.locate {
                self.canvas.locate(id);
                needs_repaint = true;
            }
            if inspector_action.reset_position {
                self.canvas.reset_position(id);
                needs_repaint = true;
            }
        }
        for action in canvas_actions {
            match action {
                CanvasAction::Select(id) => self.view.select(id),
                CanvasAction::ToggleCollapse(id) => self.view.toggle_collapse(&id),
                CanvasAction::ClearSelection => self.view.clear_selection(),
                CanvasAction::SetCanvasSources(next) => {
                    if next != self.shown_canvas_sources() {
                        self.choose_canvas_sources(next);
                        self.canvas.fit_after_change();
                    }
                }
            }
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
        if let Some(id) = inspector_action.select {
            self.view.select(id);
            needs_repaint = true;
        }
        if inspector_action.close {
            self.view.clear_selection();
            needs_repaint = true;
        }
        if let Some(key) = pending_center_on {
            self.canvas.center_on_tree(&key);
            needs_repaint = true;
        }
        if pending_focus_processes {
            if !self.canvas.focus_process_lane() {
                self.canvas.fit();
            }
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
            self.terminal.stop();
            ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close);
        }
    }

    fn confirm_terminal_request(&mut self, proceed: bool) {
        let Some(request) = self.terminal_confirm.take() else {
            return;
        };
        if proceed {
            self.terminal.stop();
            self.send_request(request);
        }
    }

    fn show_terminal_confirm(&mut self, ctx: &egui::Context, palette: &Palette) {
        if self.terminal_confirm.is_none() {
            return;
        }
        let focus = std::mem::take(&mut self.terminal_confirm_focus);
        let mut choice: Option<bool> = None;
        let response = egui::Modal::new(egui::Id::unique("terminal_confirm"))
            .frame(
                egui::Frame::new()
                    .fill(palette.surface)
                    .stroke(egui::Stroke::new(1.0, palette.border_strong))
                    .corner_radius(egui::CornerRadius::same(style::RADIUS))
                    .inner_margin(egui::Margin::same(14)),
            )
            .show(ctx, |ui| {
                ui.set_max_width(420.0);
                ui.add(
                    egui::Label::new(
                        egui::RichText::new(
                            "The terminal is still open. Its programs end when Harness Hub restarts.",
                        )
                        .size(13.0)
                        .color(palette.fg),
                    )
                    .wrap(),
                );
                ui.add_space(8.0);
                ui.horizontal(|ui| {
                    let cancel = ui.add(egui::Button::new("Cancel"));
                    if focus {
                        cancel.request_focus();
                    }
                    let proceed = egui::Button::new(
                        egui::RichText::new("Continue")
                            .strong()
                            .color(palette.accent_fg),
                    )
                    .fill(palette.accent)
                    .stroke(egui::Stroke::new(1.0, palette.accent))
                    .corner_radius(egui::CornerRadius::same(style::RADIUS_SMALL));
                    if ui.add(proceed).clicked() {
                        choice = Some(true);
                    } else if cancel.clicked() {
                        choice = Some(false);
                    }
                });
            });
        let closed = response.should_close();
        if choice == Some(true) {
            self.confirm_terminal_request(true);
        } else if choice == Some(false) || closed {
            self.confirm_terminal_request(false);
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct KeyActions {
    pub(super) search: bool,
    pub(super) sibling: Option<bool>,
    pub(super) presets: bool,
    pub(super) shortcuts: bool,
    pub(super) clear_selection: bool,
    pub(super) toggle_sidebar: bool,
    pub(super) fit: bool,
    pub(super) arrange: bool,
    pub(super) zoom_in: bool,
    pub(super) zoom_out: bool,
    pub(super) reset_zoom: bool,
    pub(super) show: Option<ShowMode>,
    pub(super) terminal: bool,
}

/// Read the keyboard shortcuts for this frame, consuming the keys that match.
pub(super) fn read_keys(ctx: &egui::Context) -> KeyActions {
    let mut actions = KeyActions {
        clear_selection: !ctx.text_edit_focused()
            && ctx.input_mut(|input| input.consume_key(egui::Modifiers::NONE, egui::Key::Escape)),
        toggle_sidebar: ctx.input_mut(|input| {
            input.consume_shortcut(&egui::KeyboardShortcut::new(
                egui::Modifiers::COMMAND,
                egui::Key::B,
            ))
        }),
        terminal: read_terminal_toggle(ctx),
        ..KeyActions::default()
    };
    if ctx.text_edit_focused() {
        return actions;
    }
    ctx.input_mut(|input| {
        actions.shortcuts = consume_plain_key(input, egui::Key::Questionmark)
            || input
                .events
                .iter()
                .any(|event| matches!(event, egui::Event::Text(text) if text == "?"));
        if consume_plain_key(input, egui::Key::OpenBracket) {
            actions.sibling = Some(false);
        } else if consume_plain_key(input, egui::Key::CloseBracket) {
            actions.sibling = Some(true);
        }
        actions.search = !actions.shortcuts && consume_plain_key(input, egui::Key::Slash);
        if actions.search {
            input
                .events
                .retain(|e| !matches!(e,egui::Event::Text(t) if t=="/"));
        }
        actions.presets = consume_plain_key(input, egui::Key::P);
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

fn read_terminal_toggle(ctx: &egui::Context) -> bool {
    ctx.input_mut(|input| {
        input.consume_shortcut(&egui::KeyboardShortcut::new(
            egui::Modifiers::COMMAND,
            egui::Key::Backtick,
        ))
    })
}

/// Read the keyboard shortcuts for this frame, but while the terminal has the keyboard only its own
/// toggle is consumed; every other key must reach the shell.
pub(super) fn read_keys_for(ctx: &egui::Context, terminal_has_focus: bool) -> KeyActions {
    if terminal_has_focus {
        return KeyActions {
            terminal: read_terminal_toggle(ctx),
            ..KeyActions::default()
        };
    }
    read_keys(ctx)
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
                && (!modifiers.shift || !matches!(key, egui::Key::Num0 | egui::Key::Num1 | egui::Key::Num2 | egui::Key::Num3 | egui::Key::OpenBracket | egui::Key::CloseBracket))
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
        if let Some(bench) = &mut self.benchmark {
            bench.frame(ui.ctx());
        }
        if self.shortcuts.is_open() {
            self.shortcuts.show(ui.ctx());
        }
        let palette = style::palette_for(self.resolved_theme);
        self.show_terminal_confirm(ui.ctx(), palette);
    }

    fn on_exit(&mut self) {
        self.terminal.stop();
        if !self.server_closing {
            self.flush_bounds();
            self.client.finish(EXIT_FLUSH_LIMIT);
        }
    }
}

#[cfg(test)]
impl ShellApp {
    pub(super) fn test_tick(&mut self, ctx: &egui::Context) {
        self.tick(ctx);
    }

    pub(super) fn test_frame(&mut self, ui: &mut egui::Ui) {
        self.tick(ui.ctx());
        self.draw(ui);
        if self.shortcuts.is_open() {
            self.shortcuts.show(ui.ctx());
        }
        let palette = style::palette_for(self.resolved_theme);
        self.show_terminal_confirm(ui.ctx(), palette);
    }

    pub(super) fn test_select(&mut self, id: &str) {
        self.view.select(id);
    }

    pub(super) fn test_selected(&self) -> Option<&str> {
        self.view.selected()
    }

    pub(super) fn test_focus_node(&mut self, id: &str) {
        self.canvas.locate(id);
    }

    pub(super) fn test_node_rect(&self, id: &str) -> Option<crate::layout::Rect> {
        self.canvas.position_of(id)
    }

    pub(super) fn test_navigate(&mut self, page: View) {
        self.navigate(page);
    }

    pub(super) fn test_set_terminal(&mut self, terminal: Box<dyn TerminalView>) {
        self.terminal = terminal;
    }

    pub(super) fn test_page(&self) -> View {
        self.page
    }

    pub(super) fn test_terminal_confirm_open(&self) -> bool {
        self.terminal_confirm.is_some()
    }

    pub(super) fn test_canvas_following(&self) -> bool {
        self.canvas.is_following()
    }

    pub(super) fn test_settings(&self) -> &hub_protocol::HubSettings {
        &self.state.visible().settings
    }

    pub(super) fn test_shortcuts_open(&self) -> bool {
        self.shortcuts.is_open()
    }
}

fn busy_kind(request: Request) -> Option<&'static str> {
    match request {
        Request::CheckUpdate => Some("check"),
        Request::Update => Some("update"),
        Request::Restart => Some("restart"),
        _ => None,
    }
}

fn window_title(running: usize) -> String {
    if running > 0 {
        format!("{running} · {}", super::WINDOW_TITLE)
    } else {
        super::WINDOW_TITLE.to_owned()
    }
}

pub(super) fn observed_bounds(
    viewport: &egui::ViewportInfo,
    last_normal: &mut Option<WindowBounds>,
) -> Option<WindowBounds> {
    if viewport.minimized == Some(true) {
        return *last_normal;
    }
    let outer = viewport.outer_rect?;
    let bounds = logic::rounded_bounds(
        f64::from(outer.min.x),
        f64::from(outer.min.y),
        f64::from(outer.width()),
        f64::from(outer.height()),
    )?;
    if viewport.maximized != Some(true) {
        *last_normal = Some(bounds);
    }
    Some(bounds)
}
