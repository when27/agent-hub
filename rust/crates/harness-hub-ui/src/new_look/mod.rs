//! The new look of the Harness Hub window, built next to today's until it can replace it (`plan.md`).
//!
//! For now it is a trial with made-up data: the sidebar, the bars, the cards of one chat and the details panel. Only
//! `harness-hub-ui --new-look` opens it. It reads the same [`HubState`] as today's window.

mod badge;
mod bars;
mod canvas;
mod card;
mod controls;
mod demo;
mod icon;
mod panel;
#[cfg(test)]
mod pictures;
mod samples;
mod shortcuts;
mod sidebar;
#[cfg(test)]
mod tests;
mod theme;

use crate::canvas::collect_canvas_stats;
use crate::canvas::filter::{FilterPill, FilterResult};
use crate::shell::sidebar::{Mode, View as Page};
use crate::state::{Chat, HubState, Node, Tree};
use bars::{Action, FilterBar, StatusBar, TopBar};
use eframe::egui::{self, Color32, Pos2, Ui};
use hub_protocol::ShowMode;
use sidebar::Sidebar;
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

/// One chat with its architect and helpers, the way the sidebar and the canvas show it.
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
            Ok(Box::new(Trial::new(crate::shell::logic::now_unix_ms())) as Box<dyn eframe::App>)
        });
        if eframe::run_native(TITLE, options, launch).is_ok() {
            return Ok(());
        }
    }
    Err("Could not open the window.".to_string())
}

fn init(ctx: &egui::Context) {
    crate::shell::style::init(ctx);
    theme::install_fonts(ctx);
    ctx.set_theme(egui::ThemePreference::System);
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        theme::apply_visuals(ctx, theme);
    }
}

struct Trial {
    state: HubState,
    /// The id of the card that the details panel shows.
    selected: Option<String>,
    /// The key of the chat whose cards are on the canvas. The first one stands in for one that is gone.
    open_chat: Option<String>,
    page: Page,
    sidebar: Mode,
    /// Whether the window was too narrow for the full sidebar in the last frame.
    was_narrow: bool,
    query: String,
    filter: FilterPill,
    view: canvas::View,
    /// Moves the keyboard to the search field in the next frame.
    focus_search: bool,
    /// Whether the keyboard was in a text field in the last frame. Escape has already left it when it arrives here.
    was_typing: bool,
    shortcuts: shortcuts::Dialog,
    /// A short answer in the top bar, and when it goes away.
    note: Option<(String, f64)>,
    /// The sample sheet, while it covers the window.
    samples: Option<samples::Samples>,
}

impl Trial {
    fn new(now_ms: f64) -> Self {
        Self {
            state: demo::made_up_state(now_ms),
            selected: Some(demo::FIRST_SELECTED.to_owned()),
            open_chat: None,
            page: Page::Canvas,
            sidebar: Mode::Expanded,
            was_narrow: false,
            query: String::new(),
            filter: FilterPill::All,
            view: canvas::View::new(),
            focus_search: false,
            was_typing: false,
            shortcuts: shortcuts::Dialog::default(),
            note: None,
            samples: None,
        }
    }

    fn show(&mut self, ui: &mut Ui, now_ms: f64) {
        let look = Look::of(ui.ctx().theme());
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
            self.sidebar = match (self.sidebar, is_narrow) {
                (Mode::Expanded, true) => Mode::Icons,
                (Mode::Icons, false) => Mode::Expanded,
                (mode, _) => mode,
            };
        }
    }

    fn show_window(&mut self, ui: &mut Ui, look: &Look, now_ms: f64) {
        let window_width = ui.max_rect().width();
        let chats = self.state.chats(now_ms);
        let all = self.state.canvas_trees(ShowMode::All, now_ms);
        let teams = teams(&chats, &all);
        let is_selected = |node: &&Node| Some(node.id.as_str()) == self.selected.as_deref();
        let chosen = teams.iter().enumerate().find_map(|(index, team)| {
            let mut nodes = std::iter::once(team.lead).chain(team.crew.iter().copied());
            Some((index, nodes.find(is_selected)?))
        });
        if let Some((index, _)) = chosen {
            self.open_chat = Some(teams[index].chat.key.clone());
        } else {
            self.selected = None; // its card is gone
        }
        let is_open = |team: &&Team<'_>| Some(&team.chat.key) == self.open_chat.as_ref();
        let open = teams.iter().find(is_open).or(teams.first());
        let mut shown = self.state.canvas_trees(self.state.settings.show, now_ms);
        shown.retain(|tree| open.is_some_and(|team| team.chat.key == tree.key));

        let from_sidebar = self.show_sidebar(ui, look, &teams);
        let mut action = self.show_top_bar(ui, look, window_width, now_ms);
        let mut clicked = None;
        let mut found = FilterResult::default();
        if self.page == Page::Canvas {
            let asked;
            (asked, found) = self.show_canvas_bars(ui, look, &shown, window_width);
            action = action.or(asked);
            let covers = window_width < COVER_BELOW;
            let is_closed = chosen.is_some_and(|(index, node)| {
                self.show_details(ui, look, node, &teams[index], covers, now_ms)
            });
            if chosen.is_none() || !covers {
                clicked = self.show_canvas(ui, look, &chats, &shown, &found, now_ms);
            }
            if is_closed {
                self.selected = None;
            }
        } else {
            let title = format!("{} isn't in the new look yet", self.page.title());
            let body = "This page comes with a later step. Today's window still has it.";
            egui::CentralPanel::default()
                .frame(egui::Frame::new().fill(look.frame))
                .show(ui, |ui| canvas::show_note(ui, look, &title, body));
        }

        if clicked.is_some() {
            self.selected = clicked;
        }
        if let Some(action) = action {
            self.apply(action, &found);
            ui.ctx().request_repaint();
        }
        if let Some(action) = from_sidebar {
            self.apply_sidebar(action, now_ms);
            ui.ctx().request_repaint();
        }
    }

    fn show_sidebar(
        &self,
        ui: &mut Ui,
        look: &Look,
        teams: &[Team<'_>],
    ) -> Option<sidebar::Action> {
        let width = match self.sidebar {
            Mode::Expanded => sidebar::WIDTH,
            Mode::Icons => sidebar::FOLDED_WIDTH,
            Mode::Hidden => return None,
        };
        let programs = self.state.other_programs();
        let update = self.state.update.as_ref().filter(|update| update.available);
        let sidebar = Sidebar {
            teams,
            programs: &programs,
            processes_state: self.state.processes_state,
            view: self.page,
            selected: self.selected.as_deref(),
            update: update.and_then(|update| update.latest_version.as_deref()),
        };
        egui::Panel::left(("new_look_sidebar", self.sidebar == Mode::Icons))
            .exact_size(width)
            .resizable(false)
            .show_separator_line(false)
            .frame(egui::Frame::new().fill(look.frame))
            .show(ui, |ui| match self.sidebar {
                Mode::Icons => sidebar.show_folded(ui, look),
                _ => sidebar.show(ui, look),
            })
            .inner
    }

    fn show_top_bar(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        window_width: f32,
        now_ms: f64,
    ) -> Option<Action> {
        if self
            .note
            .as_ref()
            .is_some_and(|&(_, until)| until <= now_ms)
        {
            self.note = None;
        }
        let bar = TopBar {
            title: self.page.title(),
            is_canvas: self.page == Page::Canvas,
            has_sidebar_button: self.sidebar != Mode::Expanded,
            preset: self.state.settings.preset,
            show: self.state.settings.show,
            zoom_percent: self.view.zoom_percent(),
            note: self.note.as_ref().map(|(text, _)| text.as_str()),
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
        shown: &[Tree],
        window_width: f32,
    ) -> (Option<Action>, FilterResult) {
        let filter = FilterBar {
            trees: shown,
            query: &mut self.query,
            chosen: self.filter,
            focus_search: std::mem::take(&mut self.focus_search),
            window_width,
        };
        let status = StatusBar {
            stats: collect_canvas_stats(shown),
            is_following: self.view.is_following,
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
        let call = node.call_id.as_deref().and_then(|id| self.state.call(id));
        let frame = egui::Frame::new().fill(look.frame);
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

    fn show_canvas(
        &mut self,
        ui: &mut Ui,
        look: &Look,
        chats: &[Chat],
        shown: &[Tree],
        found: &FilterResult,
        now_ms: f64,
    ) -> Option<String> {
        let status = |view: &canvas::View| (view.zoom_percent(), view.is_following);
        let before = status(&self.view);
        let clicked = egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(look.canvas))
            .show(ui, |ui| {
                canvas::paint_light(ui.painter(), ui.max_rect(), look);
                let selected = self.selected.as_deref();
                match teams(chats, shown).first() {
                    Some(team) => {
                        let view = &mut self.view;
                        canvas::show(ui, look, team, found, selected, view, now_ms)
                    }
                    None => {
                        let body = "Choose All at the top to see everything.";
                        canvas::show_note(ui, look, "Nothing to show right now", body);
                        None
                    }
                }
            })
            .inner;
        if status(&self.view) != before {
            // The bars are there already, with the old values.
            ui.ctx().request_repaint();
        }
        clicked
    }

    fn apply(&mut self, action: Action, found: &FilterResult) {
        match action {
            Action::ShowSidebar => self.sidebar = Mode::Expanded,
            Action::Preset(preset) => self.state.settings.preset = preset,
            Action::Show(show) => {
                self.state.settings.show = show;
                self.view.is_following = true;
            }
            Action::ClearFinished => self.clear_finished(),
            Action::Arrange | Action::Fit => self.view.is_following = true,
            Action::ZoomOut => self.view.zoom_out(),
            Action::ZoomIn => self.view.zoom_in(),
            Action::ResetZoom => self.view.zoom_to(1.0),
            Action::Filter(filter) => self.filter = filter,
            Action::OpenFirstMatch => {
                if let Some(first) = found.ids.first() {
                    self.selected = Some(first.clone());
                }
            }
            Action::AutoFit(is_on) => self.view.is_following = is_on,
            Action::Shortcuts => self.shortcuts.open(),
        }
    }

    fn apply_sidebar(&mut self, action: sidebar::Action, now_ms: f64) {
        match action {
            sidebar::Action::Fold(mode) => self.sidebar = mode,
            sidebar::Action::Open(page) => self.page = page,
            sidebar::Action::Manager => {
                self.tell("The trial doesn't open the manager", now_ms);
            }
            sidebar::Action::Update => self.tell("The trial doesn't install updates", now_ms),
            sidebar::Action::Select(id) => {
                self.page = Page::Canvas;
                self.selected = Some(id);
            }
        }
    }

    fn tell(&mut self, text: &str, now_ms: f64) {
        const SHOWN_FOR_MS: f64 = 4000.0;
        self.note = Some((text.to_owned(), now_ms + SHOWN_FOR_MS));
    }

    /// The helpers that are done leave the canvas. In the real window the hub does this.
    fn clear_finished(&mut self) {
        let trees = self.state.canvas_trees(ShowMode::All, 0.0);
        let finished = trees
            .iter()
            .flat_map(|tree| &tree.nodes)
            .filter(|node| !node.running)
            .filter_map(|node| node.call_id.clone())
            .collect();
        self.state
            .apply(hub_protocol::StreamMessage::Drop(finished), 0.0);
        self.view.is_following = true;
    }

    fn handle_keys(&mut self, ctx: &egui::Context, now_ms: f64) {
        use egui::Key;
        if self.shortcuts.is_open() || egui::Popup::is_any_open(ctx) {
            return;
        }
        const DIGITS: [Key; 4] = [Key::Num0, Key::Num1, Key::Num2, Key::Num3];
        // Ctrl counts as it was when the key went down, not as it is at the end of the frame.
        let pressed = |wanted: Key, with_command: bool| {
            ctx.input(|input| {
                input.events.iter().any(|event| {
                    matches!(event, egui::Event::Key { key, pressed: true, modifiers, .. }
                        if *key == wanted && modifiers.command == with_command && !modifiers.alt
                            && !(modifiers.shift && DIGITS.contains(key)))
                })
            })
        };
        if pressed(Key::B, true) {
            self.sidebar = self.sidebar.next();
        }
        for (key, scale) in [(Key::Num1, 1.0), (Key::Num2, 1.25), (Key::Num3, 1.5)] {
            if pressed(key, true) {
                ctx.set_pixels_per_point(scale);
            }
        }
        let is_pressed = |key| pressed(key, false);
        if is_pressed(Key::Escape) {
            if self.was_typing {
                self.query.clear();
            } else {
                self.selected = None;
            }
        }
        if ctx.text_edit_focused() {
            return;
        }
        if is_pressed(Key::T) {
            ctx.set_theme(match ctx.theme() {
                egui::Theme::Dark => egui::ThemePreference::Light,
                egui::Theme::Light => egui::ThemePreference::Dark,
            });
        }
        if is_pressed(Key::S) {
            self.samples = match self.samples {
                Some(_) => None,
                None => Some(samples::Samples::default()),
            };
        }
        if is_pressed(Key::N) {
            demo::add_helpers(&mut self.state, now_ms);
        }
        if is_pressed(Key::P) {
            self.page = Page::Presets;
        }
        // On some keyboards it only arrives as a letter.
        let is_question =
            |event: &egui::Event| matches!(event, egui::Event::Text(text) if text == "?");
        if is_pressed(Key::Questionmark) || ctx.input(|input| input.events.iter().any(is_question))
        {
            self.apply(Action::Shortcuts, &FilterResult::default());
        }
        if self.page != Page::Canvas || self.samples.is_some() {
            return;
        }
        // The key must not arrive as a letter in the field that it opens.
        let slash = |input: &mut egui::InputState| {
            let is_slash =
                |event: &egui::Event| matches!(event, egui::Event::Text(text) if text == "/");
            let count = input.events.len();
            input.events.retain(|event| !is_slash(event));
            input.events.len() < count
        };
        if ctx.input_mut(slash) {
            self.focus_search = true;
        }
        for (keys, action) in [
            (&[Key::Num0][..], Action::ResetZoom),
            (&[Key::Num1], Action::Show(ShowMode::Task)),
            (&[Key::Num2], Action::Show(ShowMode::Active)),
            (&[Key::Num3], Action::Show(ShowMode::All)),
            (&[Key::F], Action::Fit),
            (&[Key::A], Action::Arrange),
            (&[Key::Plus, Key::Equals], Action::ZoomIn),
            (&[Key::Minus], Action::ZoomOut),
        ] {
            if keys.iter().any(|&key| is_pressed(key)) {
                self.apply(action, &FilterResult::default());
            }
        }
    }
}

impl eframe::App for Trial {
    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        self.show(ui, crate::shell::logic::now_unix_ms());
        // The running times count up.
        ui.ctx().request_repaint_after(Duration::from_secs(1));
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
