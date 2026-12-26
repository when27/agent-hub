//! The new look of the Harness Hub window, built next to today's until it can replace it (`plan.md`).
//!
//! For now it is a trial with made-up data: the sidebar, three cards and the details panel. Only
//! `harness-hub-ui --new-look` opens it. It reads the same [`HubState`] as today's window.

mod badge;
mod card;
mod controls;
mod demo;
mod icon;
mod panel;
mod samples;
mod sidebar;
#[cfg(test)]
mod tests;
mod theme;

use crate::state::{Chat, HubState, Node, Tree};
use eframe::egui::{self, Color32, Mesh, Pos2, Rect, Shape, Ui, pos2, vec2};
use hub_protocol::ShowMode;
use std::time::Duration;
use theme::Look;

const TITLE: &str =
    "Harness Hub: trial of the new look (T: dark or light, S: samples, 1 2 3: 100, 125, 150%)";
const APP_ID: &str = "harness-hub-new-look";
const WINDOW_SIZE: (f32, f32) = (1240.0, 740.0);
/// Narrow and low windows come with step 3 of the plan.
const MIN_SIZE: (f32, f32) = (720.0, 480.0);
const SIDEBAR_WIDTH: f32 = 224.0;
const PANEL_WIDTH: f32 = 380.0;
/// Between two cards next to each other, and between the architect and its helpers.
const CARD_GAP: f32 = 16.0;
const ROW_GAP: f32 = 48.0;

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
    /// The chat whose cards are on the canvas, by its place in the sidebar.
    open_chat: usize,
    /// The sample sheet, while it covers the canvas.
    samples: Option<samples::Samples>,
}

impl Trial {
    fn new(now_ms: f64) -> Self {
        Self {
            state: demo::made_up_state(now_ms),
            selected: Some(demo::FIRST_SELECTED.to_owned()),
            open_chat: 0,
            samples: None,
        }
    }

    fn show(&mut self, ui: &mut Ui, now_ms: f64) {
        self.handle_keys(ui.ctx());
        let look = Look::of(ui.ctx().theme());
        let frame = egui::Frame::new().fill(look.frame);
        if let Some(samples) = &mut self.samples {
            egui::CentralPanel::default()
                .frame(frame)
                .show(ui, |ui| samples.show(ui, look));
            return;
        }
        let trees = self.state.canvas_trees(ShowMode::All, now_ms);
        let chats = self.state.chats(now_ms);
        let teams = teams(&chats, &trees);
        let programs = self.state.other_programs();
        let mut clicked = None;

        egui::Panel::left("new_look_sidebar")
            .exact_size(SIDEBAR_WIDTH)
            .resizable(false)
            .show_separator_line(false)
            .frame(frame)
            .show(ui, |ui| {
                clicked = sidebar::show(ui, look, &teams, &programs, self.selected.as_deref());
            });
        let shown = teams.iter().enumerate().find_map(|(index, team)| {
            let mut nodes = std::iter::once(team.lead).chain(team.crew.iter().copied());
            let node = nodes.find(|node| Some(node.id.as_str()) == self.selected.as_deref())?;
            Some((index, node))
        });
        if let Some((index, node)) = shown {
            self.open_chat = index;
            let team = &teams[index];
            let call = node.call_id.as_deref().and_then(|id| self.state.call(id));
            let is_closed = egui::Panel::right("new_look_details")
                .default_size(PANEL_WIDTH)
                .size_range(300.0..=560.0)
                .show_separator_line(false)
                .frame(frame)
                .show(ui, |ui| panel::show(ui, look, node, call, team, now_ms))
                .inner;
            if is_closed {
                self.selected = None;
            }
        }
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(look.canvas))
            .show(ui, |ui| {
                paint_light(ui.painter(), ui.max_rect(), look);
                if let Some(team) = teams.get(self.open_chat) {
                    clicked = clicked.take().or(self.show_cards(ui, look, team, now_ms));
                }
            });
        if clicked.is_some() {
            self.selected = clicked;
        }
    }

    /// T switches between dark and light, S shows the samples; 1, 2 and 3 show the window as on a screen with 100, 125
    /// and 150% scaling. They stay letters while something is typed.
    fn handle_keys(&mut self, ctx: &egui::Context) {
        if ctx.text_edit_focused() {
            return;
        }
        let is_pressed = |key| ctx.input(|input| input.key_pressed(key));
        if is_pressed(egui::Key::T) {
            ctx.set_theme(match ctx.theme() {
                egui::Theme::Dark => egui::ThemePreference::Light,
                egui::Theme::Light => egui::ThemePreference::Dark,
            });
        }
        if is_pressed(egui::Key::S) {
            self.samples = match self.samples {
                Some(_) => None,
                None => Some(samples::Samples::default()),
            };
        }
        for (key, scale) in [
            (egui::Key::Num1, 1.0),
            (egui::Key::Num2, 1.25),
            (egui::Key::Num3, 1.5),
        ] {
            if is_pressed(key) {
                ctx.set_pixels_per_point(scale);
            }
        }
    }

    /// The architect of one chat above its helpers. The lines between them come with step 4 of the plan.
    fn show_cards(&self, ui: &mut Ui, look: &Look, team: &Team<'_>, now_ms: f64) -> Option<String> {
        let selected = self.selected.as_deref();
        let card = |node, crew| card::Card {
            node,
            crew,
            selected,
        };
        let lead = card(team.lead, &team.crew[..]);
        let helpers: Vec<_> = team.crew.iter().map(|node| card(node, &[])).collect();
        let lead_size = card::size(ui.painter(), &lead);
        let sizes: Vec<_> = helpers
            .iter()
            .map(|one| card::size(ui.painter(), one))
            .collect();
        let row_width = sizes.iter().map(|size| size.x).sum::<f32>()
            + CARD_GAP * sizes.len().saturating_sub(1) as f32;
        let row_height = sizes.iter().map(|size| size.y).fold(0.0, f32::max);
        let margin = 16.0;
        let content = vec2(
            row_width.max(lead_size.x) + 2.0 * margin,
            lead_size.y + ROW_GAP + row_height + 2.0 * margin,
        );
        egui::ScrollArea::both()
            .auto_shrink(false)
            .show(ui, |ui| {
                let (area, _) =
                    ui.allocate_exact_size(content.max(ui.available_size()), egui::Sense::hover());
                let middle = area.center().x.round();
                let at = pos2(middle - lead_size.x / 2.0, area.top() + margin);
                let mut clicked = card::show(ui, look, at, &lead, now_ms);
                let mut at = pos2(middle - row_width / 2.0, at.y + lead_size.y + ROW_GAP);
                for (helper, size) in helpers.iter().zip(&sizes) {
                    clicked = card::show(ui, look, at, helper, now_ms).or(clicked);
                    at.x += size.x + CARD_GAP;
                }
                clicked
            })
            .inner
    }
}

impl eframe::App for Trial {
    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        self.show(ui, crate::shell::logic::now_unix_ms());
        // The running times count up.
        ui.ctx().request_repaint_after(Duration::from_secs(1));
    }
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

/// One soft light from above the middle: `lit` there, `canvas` at the edges.
fn paint_light(painter: &egui::Painter, area: Rect, look: &Look) {
    const EDGES: u32 = 64;
    let center = pos2(area.center().x, area.top() + area.height() * 0.28);
    let radius = vec2(area.width() * 0.75, area.height() * 0.8);
    let mut mesh = Mesh::default();
    mesh.colored_vertex(center, look.lit);
    for edge in 0..EDGES {
        let angle = edge as f32 / EDGES as f32 * std::f32::consts::TAU;
        let point: Pos2 = center + radius * vec2(angle.cos(), angle.sin());
        mesh.colored_vertex(point, look.canvas);
        mesh.add_triangle(0, edge + 1, (edge + 1) % EDGES + 1);
    }
    painter.add(Shape::mesh(mesh));
}

/// Paints text whose first line starts at `at`.
fn paint_text(painter: &egui::Painter, at: Pos2, galley: std::sync::Arc<egui::Galley>) {
    painter.galley(at, galley, Color32::PLACEHOLDER);
}
