//! The new look of the Harness Hub window, built next to today's until it can replace it (`plan.md`).
//!
//! [`Window`] draws the new sidebar, bars, canvas and details around the parts of today's window that show nothing:
//! the connection, the settings and what is selected, pinned or closed. `--window --new-look` opens it with the real
//! hub, and `--new-look` alone opens a trial with made-up data.

pub(crate) mod badge;
mod bars;
pub(crate) mod canvas;
pub(crate) mod card;
mod controls;
mod demo;
mod icon;
mod panel;
#[cfg(test)]
mod pictures;
pub(crate) mod presets;
mod samples;
mod shortcuts;
mod sidebar;
#[cfg(test)]
mod tests;
pub(crate) mod theme;

use crate::canvas::filter::{FilterPill, FilterResult};
use crate::canvas::{Canvas, CanvasAction};
use crate::client::Request;
use crate::shell::app::ShellApp;
use crate::shell::logic::now_unix_ms;
use crate::shell::presets::{PresetTemplate, parse_templates};
use crate::shell::sidebar::{Mode, View as Page};
use crate::shell::toolbar::ZOOM_STEP;
use crate::state::cards::{CLOSED_CARDS_TEXT, CanvasChoice};
use crate::state::{Chat, Node, Tree};
use bars::{Action, FilterBar, StatusBar, TopBar};
use controls::Row;
use eframe::egui::{self, Color32, Pos2, Ui};
use hub_protocol::ShowMode;
use serde_json::json;
use sidebar::Sidebar;
use std::rc::Rc;
use std::time::Duration;
use theme::Look;

const TITLE: &str = "Harness Hub: trial of the new look (T: dark or light, N: more helpers, S: samples, \
    Ctrl+1 2 3: 100, 125, 150%)";
const APP_ID: &str = "harness-hub-new-look";
const WINDOW_SIZE: (f32, f32) = (1240.0, 740.0);
const MIN_SIZE: (f32, f32) = (480.0, 320.0);
/// Below this width of the window the sidebar folds, and the preset switch becomes a list.
const FOLD_BELOW: f32 = 960.0;
/// Below this width of the window the details cover the canvas, and the roles in the filter bar become a list.
const COVER_BELOW: f32 = 820.0;
const PANEL_WIDTH: f32 = 380.0;
const PANEL_MIN_WIDTH: f32 = 300.0;
const PANEL_MAX_WIDTH: f32 = 560.0;
/// What the details leave of the canvas.
const CANVAS_MIN_WIDTH: f32 = 240.0;

/// One chat with its architect and helpers, the way the sidebar and the details show it.
pub struct Team<'a> {
    pub chat: &'a Chat,
    pub lead: &'a Node,
    pub crew: Vec<&'a Node>,
}

/// Show the trial until its window closes.
pub fn run() -> Result<(), String> {
    for &backends in crate::shell::backend_attempts(eframe::wgpu::Backends::from_env().is_some()) {
        let options = eframe::NativeOptions {
            viewport: crate::shell::window_builder(TITLE, APP_ID, WINDOW_SIZE, MIN_SIZE),
            wgpu_options: crate::shell::graphics_options(backends),
            persist_window: false,
            ..Default::default()
        };
        let launch = Box::new(|cc: &eframe::CreationContext<'_>| {
            init(&cc.egui_ctx);
            Ok(Box::new(Window::trial(now_unix_ms())) as Box<dyn eframe::App>)
        });
        if eframe::run_native(TITLE, options, launch).is_ok() {
            return Ok(());
        }
    }
    Err("Could not open the window.".to_string())
}

/// Sets up the fonts and egui's own widgets.
pub(crate) fn init(ctx: &egui::Context) {
    crate::shell::style::init(ctx);
    theme::install_fonts(ctx);
    ctx.set_theme(egui::ThemePreference::System);
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        theme::apply_visuals(ctx, theme);
    }
}

/// Every chat with all of its cards, whatever the canvas shows.
#[derive(Default)]
struct AllChats {
    /// The [`revision`](crate::shell::logic::ViewModel::revision) of the state they were read from.
    revision: Option<u64>,
    chats: Vec<Chat>,
    trees: Vec<Tree>,
}

pub struct Window {
    app: ShellApp,
    all: Rc<AllChats>,
    query: String,
    filter: FilterPill,
    /// Whether the window was too narrow for the full sidebar in the last frame.
    was_narrow: bool,
    /// Moves the keyboard to the search field in the next frame.
    focus_search: bool,
    /// Whether the keyboard was in a text field in the last frame. Escape has already left it when it arrives here.
    was_typing: bool,
    shortcuts: shortcuts::Dialog,
    presets: presets::Page,
    /// Stands in for the hub, in the trial.
    trial: Option<demo::Hub>,
    /// The sample sheet, while it covers the trial's window.
    samples: Option<samples::Samples>,
}

impl Window {
    /// The new look around `app`, which keeps the connection to the hub. The context needs [`init`].
    pub fn new(mut app: ShellApp) -> Self {
        app.canvas = Canvas::in_new_look();
        app.set_visuals = theme::apply_visuals;
        Self {
            app,
            all: Rc::default(),
            query: String::new(),
            filter: FilterPill::All,
            was_narrow: false,
            focus_search: false,
            was_typing: false,
            shortcuts: shortcuts::Dialog::default(),
            presets: presets::Page::default(),
            trial: None,
            samples: None,
        }
    }

    /// The window with made-up chats and no hub behind it.
    fn trial(now_ms: f64) -> Self {
        let (hub, client) = demo::Hub::new();
        let mut window = Self::new(ShellApp::new(client, None, None, false));
        window.trial = Some(hub);
        window.hear(demo::first_messages(now_ms), now_ms);
        window.app.view.select(demo::FIRST_SELECTED);
        window
    }

    /// Takes in messages as if they came from the hub.
    fn hear(&mut self, messages: Vec<hub_protocol::StreamMessage>, now_ms: f64) {
        for message in messages {
            let event = crate::client::ClientEvent::Message(Box::new(message));
            self.app.handle_event(event, now_ms);
        }
    }

    /// What has to happen before a frame, also for a window that nobody sees.
    fn tick(&mut self, ctx: &egui::Context, now_ms: f64) {
        if let Some(hub) = &mut self.trial {
            for answer in hub.answers(self.app.state.visible(), now_ms) {
                self.app.handle_event(answer, now_ms);
            }
        }
        let page = self.app.page;
        self.app.follow_hub(ctx, now_ms);
        // An update that failed opens today's Settings, where its reason is. Here the top bar says it.
        self.app.page = page;
        self.app.errors_to_note(now_ms);
        if self.trial.is_none() {
            self.app.sync_title(ctx);
        }
        self.app.look_after_window(ctx);
    }

    fn show(&mut self, ui: &mut Ui, now_ms: f64) {
        let look = Look::of(ui.ctx().theme());
        if let Some(reason) = self.app.open_failed.clone() {
            self.app.draw_open_failed(ui, &look.palette(), &reason);
            return;
        }
        self.shortcuts.show(ui.ctx(), look);
        self.handle_keys(ui.ctx(), now_ms);
        if let Some(samples) = &mut self.samples {
            let frame = egui::Frame::new().fill(look.frame);
            egui::CentralPanel::default()
                .frame(frame)
                .show(ui, |ui| samples.show(ui, look));
            return;
        }
        self.fold_sidebar(ui.max_rect().width());
        self.show_window(ui, look, now_ms);
        self.was_typing = ui.ctx().text_edit_focused();
    }

    /// Folds the full sidebar once when the window gets narrow, and unfolds one that it folded when there is room again.
    fn fold_sidebar(&mut self, window_width: f32) {
        let is_narrow = window_width < FOLD_BELOW;
        if is_narrow != self.was_narrow {
            self.was_narrow = is_narrow;
            self.app.sidebar = match (self.app.sidebar, is_narrow) {
                (Mode::Expanded, true) => Mode::Icons,
                (Mode::Icons, false) => Mode::Expanded,
                (mode, _) => mode,
            };
        }
    }

    fn read_all_chats(&mut self, now_ms: f64) {
        let revision = Some(self.app.view.revision());
        if self.all.revision != revision {
            let state = self.app.state.visible();
            self.all = Rc::new(AllChats {
                revision,
                chats: state.chats(now_ms),
                trees: state.canvas_trees(ShowMode::All, now_ms),
            });
        }
    }

    fn show_window(&mut self, ui: &mut Ui, look: &Look, now_ms: f64) {
        let window_width = ui.max_rect().width();
        self.read_all_chats(now_ms);
        let all = Rc::clone(&self.all);
        let show = self.app.shown_mode();
        let app = &mut self.app;
        app.view.start_frame(app.state.visible(), show, now_ms);
        app.follow_selection(now_ms);
        let teams = teams(&all.chats, &all.trees);
        let is_selected = |node: &&Node| Some(node.id.as_str()) == app.view.selected();
        let chosen = teams.iter().find_map(|team| {
            let mut nodes = std::iter::once(team.lead).chain(team.crew.iter().copied());
            Some((team, nodes.find(is_selected)?))
        });

        let from_sidebar = self.show_sidebar(ui, look, &teams);
        let templates = match self.app.page {
            Page::Presets => parse_templates(self.app.preset_facts(now_ms).pipeline),
            _ => Vec::new(),
        };
        let mut action = self.show_top_bar(ui, look, window_width, &templates, now_ms);
        let mut found = FilterResult::default();
        if self.app.page == Page::Canvas {
            let asked;
            (asked, found) = self.show_canvas_bars(ui, look, window_width);
            action = action.or(asked);
            let covers = window_width < COVER_BELOW;
            let is_closed = chosen.is_some_and(|(team, node)| {
                self.show_details(ui, look, node, team, covers, now_ms)
            });
            if chosen.is_none() || !covers {
                self.show_canvas(ui, look, found.clone(), now_ms);
            } else {
                self.app.canvas.close_menu(false);
            }
            if is_closed {
                self.app.view.clear_selection();
                ui.ctx().request_repaint();
            }
        } else if self.app.page == Page::Presets {
            let facts = self.app.preset_facts(now_ms);
            let asked = egui::CentralPanel::default()
                .frame(egui::Frame::new().fill(look.frame))
                .show(ui, |ui| self.presets.show(ui, look, &facts))
                .inner;
            self.app.apply_presets_action(asked);
        } else {
            let title = format!("{} isn't in the new look yet", self.app.page.title());
            let body = "This page comes with a later step. Today's window still has it.";
            egui::CentralPanel::default()
                .frame(egui::Frame::new().fill(look.frame))
                .show(ui, |ui| canvas::show_note(ui, look, &title, body, &[]));
        }

        if let Some(action) = action {
            self.apply(action, &found, now_ms);
            ui.ctx().request_repaint();
        }
        if let Some(action) = from_sidebar {
            self.apply_sidebar(action);
            ui.ctx().request_repaint();
        }
    }

    fn show_sidebar(
        &self,
        ui: &mut Ui,
        look: &Look,
        teams: &[Team<'_>],
    ) -> Option<sidebar::Action> {
        let mode = self.app.sidebar;
        let width = match mode {
            Mode::Expanded => sidebar::WIDTH,
            Mode::Icons => sidebar::FOLDED_WIDTH,
            Mode::Hidden => return None,
        };
        let state = self.app.state.visible();
        let update = state.update.as_ref().filter(|update| update.available);
        let sidebar = Sidebar {
            teams,
            programs: self.app.view.programs(),
            processes_state: state.processes_state,
            view: self.app.page,
            selected: self.app.view.selected(),
            update: update.and_then(|update| update.latest_version.as_deref()),
        };
        egui::Panel::left(("new_look_sidebar", mode == Mode::Icons))
            .exact_size(width)
            .resizable(false)
            .show_separator_line(false)
            .frame(egui::Frame::new().fill(look.frame))
            .show(ui, |ui| match mode {
                Mode::Icons => sidebar.show_folded(ui, look),
                _ => sidebar.show(ui, look),
            })
            .inner
    }

    fn show_top_bar(
        &self,
        ui: &mut Ui,
        look: &Look,
        window_width: f32,
        templates: &[PresetTemplate],
        now_ms: f64,
    ) -> Option<Action> {
        let note = self.app.note_now();
        if let Some((_, Some(until_ms))) = note {
            let seconds = (until_ms - now_ms).clamp(0.0, 60_000.0) / 1000.0;
            ui.ctx()
                .request_repaint_after(Duration::from_secs_f64(seconds));
        }
        let settings = &self.app.state.visible().settings;
        let rows: Vec<Row<'_>> = templates
            .iter()
            .map(|template| Row::Explained(&template.title, &template.summary))
            .collect();
        let in_use = templates
            .iter()
            .position(|template| template.is_in_use(settings));
        let bar = TopBar {
            title: self.app.page.title(),
            is_canvas: self.app.page == Page::Canvas,
            has_sidebar_button: self.app.sidebar != Mode::Expanded,
            preset: settings.preset,
            templates: (self.app.page == Page::Presets).then_some((&rows, in_use)),
            show: self.app.shown_mode(),
            zoom_percent: self.app.canvas.zoom_percent(),
            note: note.map(|(text, _)| text),
            window_width,
        };
        show_bar(
            ui,
            look,
            egui::Panel::top("new_look_top_bar"),
            bars::TOP_HEIGHT,
            |ui| bar.show(ui, look),
        )
    }

    fn show_canvas_bars(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        window_width: f32,
    ) -> (Option<Action>, FilterResult) {
        let filter = FilterBar {
            trees: self.app.view.trees(),
            query: &mut self.query,
            chosen: self.filter,
            focus_search: std::mem::take(&mut self.focus_search),
            window_width,
        };
        let status = StatusBar {
            stats: self.app.view.stats,
            is_following: self.app.canvas.is_following(),
        };
        let (filtered, found) = show_bar(
            ui,
            look,
            egui::Panel::top("new_look_filter_bar"),
            bars::FILTER_HEIGHT,
            |ui| filter.show(ui, look),
        );
        let asked = show_bar(
            ui,
            look,
            egui::Panel::bottom("new_look_status_bar"),
            bars::STATUS_HEIGHT,
            |ui| status.show(ui, look),
        );
        (filtered.or(asked), found)
    }

    /// The details of the selected card, beside the canvas or in its place. Returns whether they were closed.
    fn show_details(
        &self,
        ui: &mut Ui,
        look: &Look,
        node: &Node,
        team: &Team<'_>,
        covers: bool,
        now_ms: f64,
    ) -> bool {
        let state = self.app.state.visible();
        let call = node.call_id.as_deref().and_then(|id| state.call(id));
        let frame = egui::Frame::new().fill(look.frame);
        if node.running {
            ui.ctx().request_repaint_after(Duration::from_secs(1)); // its time counts up
        }
        let show = |ui: &mut Ui| panel::show(ui, look, node, call, team, now_ms);
        if covers {
            let covering = egui::CentralPanel::default().frame(frame);
            return covering.show(ui, show).inner;
        }
        let most =
            (ui.available_width() - CANVAS_MIN_WIDTH).clamp(PANEL_MIN_WIDTH, PANEL_MAX_WIDTH);
        egui::Panel::right("new_look_details")
            .default_size(PANEL_WIDTH.min(most))
            .size_range(PANEL_MIN_WIDTH..=most)
            .show_separator_line(false)
            .frame(frame)
            .show(ui, show)
            .inner
    }

    fn show_canvas(&mut self, ui: &mut Ui, look: &Look, found: FilterResult, now_ms: f64) {
        let ctx = ui.ctx().clone();
        let area = ui.available_rect_before_wrap();
        let app = &mut self.app;
        app.canvas.set_filter_result(found);
        app.canvas.set_unfolded(Rc::clone(app.view.unfolded()));
        app.canvas
            .set_keys_suppressed(self.shortcuts.is_open() || egui::Popup::is_any_open(&ctx));
        let status = |canvas: &Canvas| (canvas.zoom_percent(), canvas.is_following());
        let before = status(&app.canvas);
        let selected = app.view.selected().map(str::to_owned);
        let actions = app.show_canvas(ui, &look.palette(), selected.as_deref(), now_ms);
        for action in &actions {
            // A crew badge can stand for a helper that is folded away.
            if let CanvasAction::Select(id) = action {
                app.view.bring_back(id, &self.all.trees);
            }
        }
        let is_changed = app.apply_canvas_actions(actions, &ctx, now_ms);
        if is_changed || status(&app.canvas) != before {
            // The bars are there already, with the old values.
            ctx.request_repaint();
        }
        if app.view.trees().is_empty() {
            let presets = &canvas::EMPTY_PRESETS[..];
            let ((title, body), presets) = if self.all.trees.is_empty() {
                (canvas::NO_CHATS_TEXT, presets)
            } else if !app.view.marks().closed.is_empty() {
                (CLOSED_CARDS_TEXT, &[][..])
            } else {
                (canvas::NOTHING_SHOWN_TEXT, presets)
            };
            let place = egui::UiBuilder::new().max_rect(area);
            let mut place = ui.new_child(place);
            if let Some(preset) = canvas::show_note(&mut place, look, title, body, presets) {
                app.save_patch(json!({ "preset": preset }));
            }
        }
    }

    fn apply(&mut self, action: Action, found: &FilterResult, now_ms: f64) {
        let app = &mut self.app;
        match action {
            Action::ShowSidebar => app.sidebar = Mode::Expanded,
            Action::Preset(preset) => app.save_patch(json!({ "preset": preset })),
            Action::Template(place) => {
                let templates = parse_templates(app.preset_facts(now_ms).pipeline);
                if let Some(template) = templates.into_iter().nth(place) {
                    app.save_patch(template.settings);
                }
            }
            Action::Show(show) => app.choose_show(show),
            Action::ClearFinished => app.apply_canvas_choice(CanvasChoice::Clear, now_ms),
            Action::Arrange => app.apply_canvas_choice(CanvasChoice::Arrange, now_ms),
            Action::Fit => app.canvas.fit(),
            Action::ZoomOut => app.canvas.zoom_by(1.0 / ZOOM_STEP),
            Action::ZoomIn => app.canvas.zoom_by(ZOOM_STEP),
            Action::ResetZoom => app.canvas.reset_zoom(),
            Action::Filter(filter) => self.filter = filter,
            Action::OpenFirstMatch => {
                if let Some(first) = found.ids.first() {
                    app.view.select(first);
                    app.canvas.locate(first);
                }
            }
            Action::AutoFit(is_on) => app.canvas.set_following(is_on),
            Action::Shortcuts => self.shortcuts.open(),
        }
    }

    fn apply_sidebar(&mut self, action: sidebar::Action) {
        let app = &mut self.app;
        match action {
            sidebar::Action::Fold(mode) => app.sidebar = mode,
            sidebar::Action::Open(page) => app.navigate(page),
            sidebar::Action::Manager => app.request(Request::Manager),
            sidebar::Action::Update => app.request(Request::Update),
            sidebar::Action::Select(id) => {
                if app.view.bring_back(&id, &self.all.trees) {
                    app.hide_closed_note();
                }
                app.navigate(Page::Canvas);
                app.view.select(id);
                app.canvas.reveal_selected();
            }
        }
    }

    fn handle_keys(&mut self, ctx: &egui::Context, now_ms: f64) {
        if self.shortcuts.is_open() {
            let keys = self.app.read_window_keys(ctx);
            if keys.is_some_and(|keys| keys.shortcuts) {
                self.shortcuts.close();
                ctx.request_repaint();
            }
            return;
        }
        if egui::Popup::is_any_open(ctx) {
            return;
        }
        if self.samples.is_none() {
            let Some(mut keys) = self.app.read_window_keys(ctx) else {
                return;
            };
            if keys.shortcuts {
                self.shortcuts.open();
                return;
            }
            if keys.clear_selection && self.was_typing {
                self.query.clear();
                keys.clear_selection = false;
            }
            self.focus_search |= std::mem::take(&mut keys.search) && self.app.page == Page::Canvas;
            self.app.apply_keys(ctx, keys);
        }
        if self.trial.is_some() {
            self.handle_trial_keys(ctx, now_ms);
        }
    }

    fn handle_trial_keys(&mut self, ctx: &egui::Context, now_ms: f64) {
        use egui::Key;
        // Ctrl counts as it was when the key went down, not as it is at the end of the frame.
        let pressed = |wanted: Key, with_command: bool| {
            ctx.input(|input| {
                input.events.iter().any(|event| {
                    matches!(event, egui::Event::Key { key, pressed: true, modifiers, .. }
                        if *key == wanted && modifiers.command == with_command && !modifiers.alt)
                })
            })
        };
        for (key, scale) in [(Key::Num1, 1.0), (Key::Num2, 1.25), (Key::Num3, 1.5)] {
            if pressed(key, true) {
                ctx.set_pixels_per_point(scale);
            }
        }
        if ctx.text_edit_focused() {
            return;
        }
        if pressed(Key::T, false) {
            let theme = match ctx.theme() {
                egui::Theme::Dark => "light",
                egui::Theme::Light => "dark",
            };
            self.app.save_patch(json!({ "theme": theme }));
        }
        if pressed(Key::S, false) {
            self.samples = match self.samples {
                Some(_) => None,
                None => Some(samples::Samples::default()),
            };
        }
        if pressed(Key::N, false) {
            let more = demo::more_helpers(self.app.state.visible(), now_ms);
            self.hear(more, now_ms);
        }
    }
}

impl eframe::App for Window {
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.tick(ctx, now_unix_ms());
    }

    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        self.show(ui, now_unix_ms());
    }

    fn on_exit(&mut self) {
        self.app.finish();
    }
}

fn show_bar<R>(
    ui: &mut Ui,
    look: &Look,
    place: egui::Panel,
    height: f32,
    content: impl FnOnce(&mut Ui) -> R,
) -> R {
    place
        .exact_size(height)
        .resizable(false)
        .show_separator_line(false)
        .frame(egui::Frame::new().fill(look.frame))
        .show(ui, content)
        .inner
}

fn teams<'a>(chats: &'a [Chat], trees: &'a [Tree]) -> Vec<Team<'a>> {
    chats
        .iter()
        .filter_map(|chat| {
            let tree = trees.iter().find(|tree| tree.key == chat.key)?;
            let is_lead = |node: &&Node| Some(&node.id) == tree.root_id.as_ref();
            Some(Team {
                chat,
                lead: tree.nodes.iter().find(is_lead)?,
                crew: tree.nodes.iter().filter(|node| !is_lead(node)).collect(),
            })
        })
        .collect()
}

/// Paints text whose first line starts at `at`.
fn paint_text(painter: &egui::Painter, at: Pos2, galley: std::sync::Arc<egui::Galley>) {
    painter.galley(at, galley, Color32::PLACEHOLDER);
}
